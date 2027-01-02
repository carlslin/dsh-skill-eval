/**
 * dsh-skill-eval — skill execution telemetry, scoring and optimization advice.
 *
 * Host-plane plugin. It records every `skill` tool load plus the stretch of work
 * that follows it, then scores each skill 0-100 on two axes:
 *
 *   - static authoring quality (description, trigger cues, progressive
 *     disclosure, size, examples) — computed from the live skill catalog
 *   - live execution evidence (load failures, post-load tool errors, user
 *     corrections, ignored loads, sibling collisions, cost) — folded from the
 *     append-only event store
 *
 * The result is exposed three ways: the `skill_eval_report` tool (so the agent
 * can read its own numbers and act on the cited fixes), a `/skill-eval` slash
 * command, and an HTML dashboard served by the host web server.
 *
 * @module dsh-skill-eval
 */
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { catalogDescriptionMaxLengthOf, createAnalyzer, resolveSkillLookupAttempts } from './lib/report.ts'
import { DEFAULT_THRESHOLDS, DEFAULT_WEIGHTS_PERCENT } from './lib/score.ts'
import { createRecorder } from './lib/recorder.ts'
import type { ResolveSkill } from './lib/recorder.ts'
import { manifestUrl, packageVersion, PLUGIN_VERSION } from './lib/version.ts'
import {
  applySettings,
  FIELD_ZH,
  loadSettingsSync,
  normalizeSettings,
  parseFormSettings,
  renderConfigHtml,
  updateSettings,
  SETTINGS_FIELDS,
  SETTINGS_FILE,
} from './lib/settings.ts'
import { createInspectProvider } from './lib/inspect.ts'
import { detectLegacyProfileDataSync } from './lib/migrate.ts'
import { createSnapshots } from './lib/snapshot.ts'
import { resolveDataDir } from './lib/store.ts'
import { renderHtml, resolveLang } from './lib/render.ts'
import {
  buildSettingsPayload,
  createOriginGate,
  effectiveWeightError,
  normalizeBasePath,
  readBody,
  readJsonBody,
  requestLang,
  statusOf,
} from './lib/http.ts'
import { registerSkillEvalCommand } from './lib/command.ts'
import { REPORT_OUTPUT, REPORT_PARAMETERS, runReport, runReview } from './lib/tools.ts'
import type { Host, Json } from './lib/types.ts'

export const name = 'skill-eval'

/** Per-apply diagnostics surfaced by the `dev` view (the restart-skew detector). */
const DIAGNOSTICS: {
  routes: string[]
  tools: string[]
  inspectProvider: boolean
  warnings: string[]
  settingsFile: string | null
  settings: Record<string, unknown>
  settingsErrors: Array<{ key: string; message: string }>
} = {
  routes: [],
  tools: [],
  inspectProvider: false,
  warnings: [],
  settingsFile: null,
  settings: {},
  settingsErrors: [],
}

// cordis 4 resolves `inject` as an array or a name -> config map, with no
// required/optional split. Optional services are attached with `ctx.inject(...)`
// below, which starts the callback only once that service is available.
export const inject = ['tools', 'skills']

export const Config = z.object({
  enabled: z.boolean().default(true).description('record skill telemetry and expose the report tool'),
  dataDir: z.string().description('override the telemetry directory (default: $DSH_HOME/skill-eval/$DSH_PROFILE)'),
  windowToolCalls: z
    .natural()
    .min(1)
    .max(200)
    .default(12)
    .description('tool calls after a skill load that still count as evidence for that load'),
  windowTtlMs: z
    .natural()
    .min(60_000)
    .max(86_400_000)
    .default(30 * 60_000)
    .description('how long an open skill window keeps waiting for follow-up work'),
  minSamples: z.natural().min(1).max(100).default(3).description('loads needed before a score stops being provisional'),
  weights: z
    .object({
      static: z.natural().min(0).max(100).default(30).description('authoring quality weight'),
      reliability: z.natural().min(0).max(100).default(25).description('load success and error weight'),
      effectiveness: z.natural().min(0).max(100).default(30).description('user correction weight'),
      efficiency: z.natural().min(0).max(100).default(15).description('cost weight'),
    })
    .description('relative weights; normalised to 100% automatically, set one to 0 to drop a dimension'),
  thresholds: z
    .object({
      excellent: z.natural().min(1).max(100).default(90).description('A grade floor'),
      good: z.natural().min(1).max(100).default(80).description('B grade floor'),
      pass: z.natural().min(1).max(100).default(70).description('C grade floor'),
    })
    .description('grade bands; D stays above 60 and F below it'),
  maxAdvice: z.natural().min(1).max(10).default(3).description('advice items returned per skill in the summary tool'),
  tokenBudgetPerLoad: z
    .natural()
    .min(1000)
    .default(20000)
    .description('billable policy tokens a single skill load may cost before efficiency and advice react'),
  cacheReadWeight: z
    .number()
    .min(0)
    .max(1)
    .default(0)
    .description(
      'how much a cached input token counts against the token budget (cache reads are near-free by default)',
    ),
  countTokens: z.boolean().default(true).description('attribute real provider usage to the open skill windows'),
  redactCorrections: z
    .boolean()
    .default(false)
    .description('store only a redacted placeholder for user correction text (privacy mode)'),
  editBudgetMax: z.natural().min(1).max(10).default(4).description('edits a first-round skill may change at once'),
  editBudgetMin: z.natural().min(1).max(10).default(1).description('edits allowed after the budget has annealed'),
  editBudgetHorizon: z
    .natural()
    .min(1)
    .default(6)
    .description('accepted edits over which the budget anneals to its minimum'),
  noveltyWindow: z
    .natural()
    .min(2)
    .max(10)
    .default(2)
    .description('consecutive same-dimension edits that trigger an exploration directive'),
  pruneMinLoads: z
    .natural()
    .min(1)
    .default(12)
    .description('loads required before a consistently low score becomes a prune recommendation'),
  pruneMaxScore: z
    .natural()
    .min(0)
    .max(100)
    .default(60)
    .description('score below which a well-sampled skill is a prune candidate'),
  registerReviewTool: z
    .boolean()
    .default(true)
    .description('register skill_eval_review (its tool schema adds ~200-270 tokens/turn)'),
  adviceNoiseFloor: z
    .boolean()
    .default(true)
    .description('only keep a rate-based advice severity when its bootstrap interval clears the threshold'),
  turnReports: z.boolean().default(true).description('write one board per settled turn under reports/turns/'),
  turnReportsKeep: z.natural().min(1).default(50).description('how many per-turn boards to keep'),
  reportOnTurnEnd: z
    .boolean()
    .default(true)
    .description('write reports/latest.md + latest.json after a turn settles (never enters the model context)'),
  reportDir: z.string().description('override the snapshot directory (default: <dataDir>/reports)'),
  ciResamples: z
    .natural()
    .min(0)
    .max(2000)
    .default(200)
    .description('bootstrap resamples for the 95% score interval (0 disables it)'),
  mcpErrorRatePercent: z
    .natural()
    .min(1)
    .max(100)
    .default(20)
    .description('MCP server error-rate percent that raises a critical MCP fix'),
  mcpToolErrorRatePercent: z
    .natural()
    .min(1)
    .max(100)
    .default(30)
    .description('single MCP tool error-rate percent that raises a warning'),
  mcpToolP95Ms: z
    .natural()
    .min(100)
    .default(5000)
    .description('per-tool MCP p95 latency that raises the mcp-tool-slow warning'),
  mcpP95Ms: z.natural().min(100).default(3000).description('MCP p95 latency in ms that raises a slow-server warning'),
  inspectProvider: z
    .boolean()
    .default(true)
    .description('expose the eval data as a Cordis Inspect provider for developer mode'),
  promptHint: z
    .boolean()
    .default(true)
    .description(
      'add the usage hint to the system prompt (~120-140 tokens/turn). Tool schemas are a separate fixed cost; false removes only the hint.',
    ),
  registerTool: z
    .boolean()
    .default(true)
    .description('register skill_eval_report (its tool schema adds ~300-400 tokens/turn to every model request)'),
  registerCommand: z
    .boolean()
    .default(true)
    .description('register the /skill-eval command (the host may also serialize its description into the prompt)'),
  webDashboard: z
    .boolean()
    .default(true)
    .description('serve the HTML dashboard and the JSON route the in-app popup reads'),
  dashboardPath: z
    .string()
    .default('/skill-eval')
    .description('path the dashboard is served on (change it when a reload could not reclaim the old route)'),
  snapshots: z
    .object({
      latest: z.boolean().description('write reports/latest.md + latest.json after a turn settles'),
      turns: z.boolean().description('write one board per settled turn under reports/turns/'),
      keep: z.natural().min(1).max(500).description('how many per-turn boards to keep'),
    })
    .description('snapshot trio; when set, overrides reportOnTurnEnd, turnReports and turnReportsKeep'),
})

export type PluginConfig = Partial<ReturnType<typeof Config>>

function safe(dispose: () => void): () => void {
  return () => {
    try {
      dispose()
    } catch {
      // intentionally ignored: teardown failures must not escape into the host
    }
  }
}

function log(ctx: Host, level: 'info' | 'warn', message: string): void {
  if (DIAGNOSTICS.warnings.length < 50) DIAGNOSTICS.warnings.push(`${level}: ${message}`)
  try {
    const logger = typeof ctx.logger === 'function' ? ctx.logger('skill-eval') : ctx.logger
    logger?.[level]?.(message)
  } catch {
    // logging is best effort
  }
  // `DSH_SKILL_EVAL_DEBUG=1` mirrors diagnostics to stderr, which is where a
  // headless host (and a terminal launch) actually shows them.
  try {
    if (level === 'warn' || process.env.DSH_SKILL_EVAL_DEBUG === '1') {
      console.warn('[skill-eval] ' + message)
    }
  } catch {
    // intentionally ignored: stderr mirror is best effort
  }
}

function makeResolveSkill(ctx: Host): ResolveSkill {
  return async (skillName, agent, signal) => {
    const attempts = await resolveSkillLookupAttempts(ctx, agent, signal)
    for (const options of attempts) {
      try {
        // snapshot() keeps the discovery-completeness flag list() drops; an
        // incomplete catalog must mark the score provisional, not absent.
        const snapshot =
          typeof ctx.skills.snapshot === 'function'
            ? await ctx.skills.snapshot(options)
            : { skills: await ctx.skills.list(options), complete: true }
        const summary = (snapshot?.skills ?? []).find((s: Host) => s.name === skillName)
        if (!summary) continue
        const definition = await ctx.skills.get(skillName, options)
        return { summary, definition, catalogComplete: snapshot?.complete !== false }
      } catch {
        // try the next lookup shape
      }
    }
    return null
  }
}

export function apply(ctx: Host, config: PluginConfig): void {
  const cfg: PluginConfig = { ...config }
  if (cfg.enabled === false) return

  // Fill the same defaults the schema would, so the settings API can report
  // effective values even when it is called from a bare config object.
  cfg.weights = { ...DEFAULT_WEIGHTS_PERCENT, ...(cfg.weights ?? {}) }
  cfg.thresholds = { ...DEFAULT_THRESHOLDS, ...(cfg.thresholds ?? {}) }
  // Settings saved from the browser page win over the profile config; they are
  // applied before the analyzer reads the object so a reload and a live edit
  // behave the same way.
  DIAGNOSTICS.routes = []
  DIAGNOSTICS.tools = []
  DIAGNOSTICS.warnings = []
  DIAGNOSTICS.inspectProvider = false
  let settingsDir: string | null = null
  // Profile `snapshots: {latest, turns, keep}` is applied first so it can be
  // declared in the host config; settings.json (flat keys or aliases) still
  // wins, matching the rest of the form ("saved values apply immediately").
  {
    const trio = cfg.snapshots
    if (trio && typeof trio === 'object') {
      if (typeof trio.latest === 'boolean') cfg.reportOnTurnEnd = trio.latest
      if (typeof trio.turns === 'boolean') cfg.turnReports = trio.turns
      if (typeof trio.keep === 'number' && Number.isFinite(trio.keep)) cfg.turnReportsKeep = trio.keep
    }
  }
  // Diagnostics must show what was actually applied: a hand-edited value that
  // fails validation is dropped from the config, so it must not be reported as
  // saved (nor silently disappear without a warning).
  const refreshSettingsDiagnostics = () => {
    const normalized = normalizeSettings(settingsDir ? loadSettingsSync(settingsDir) : {}, cfg)
    const weightError = effectiveWeightError(normalized.values, (cfg.weights ?? {}) as Record<string, unknown>)
    if (weightError && !normalized.errors.some((item) => item.key === 'weights.total')) {
      normalized.errors.push(weightError)
      for (const key of Object.keys(normalized.values)) {
        if (key.startsWith('weights.')) delete normalized.values[key]
      }
    }
    DIAGNOSTICS.settings = normalized.values
    DIAGNOSTICS.settingsErrors = normalized.errors
    return normalized
  }
  // The desktop host does not export DSH_PROFILE to its own process (only to
  // tool shells), so the launcher-owned profile context is the authoritative
  // profile identity here. Without it every profile shares skill-eval/default.
  const profileContext =
    typeof ctx.get === 'function'
      ? (ctx.get('profileContext') as { name?: unknown; home?: unknown } | undefined)
      : ((ctx as Host).profileContext as { name?: unknown; home?: unknown } | undefined)
  try {
    settingsDir = resolveDataDir(cfg, profileContext ?? null)
    // Materialize the resolved path so the analyzer/store created below uses
    // the same profile directory, not the host-env fallback.
    cfg.dataDir = settingsDir
    const { values, errors } = refreshSettingsDiagnostics()
    applySettings(cfg, values)
    DIAGNOSTICS.settingsFile = settingsDir ? path.join(settingsDir, SETTINGS_FILE) : null
    if (errors.length > 0)
      log(
        ctx,
        'warn',
        `skill-eval ignored ${errors.length} invalid saved setting(s): ${errors.map((item) => item.key).join(', ')}`,
      )
    const initialLegacy = detectLegacyProfileDataSync(settingsDir)
    if (initialLegacy) {
      log(
        ctx,
        'warn',
        `legacy telemetry found in ${initialLegacy.fromDir}; run "${initialLegacy.command}" or "/skill-eval migrate" to import into ${initialLegacy.toDir}`,
      )
    }
  } catch (error) {
    log(ctx, 'warn', `skill-eval settings load failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (cfg.pruneMinLoads === undefined) cfg.pruneMinLoads = 12
  const analyzer = createAnalyzer(ctx, cfg)
  // The HTTP board, snapshots and Inspect reads have no calling Agent of
  // their own. Remember the latest root Agent's scope so their catalog and
  // static scoring use the same layered view the model actually saw.
  let lastAgent: Host | undefined
  const rememberAgent = (agent: Host | undefined | null) => {
    if (!agent) return
    const origin = agent?.session?.header?.origin
    if (origin === 'subagent' || origin === 'child') return
    lastAgent = agent
  }
  ctx.effect(() => {
    const offs: Array<() => void> = []
    const listen = (name: string, fn: (...args: Host[]) => unknown) => {
      try {
        const off = ctx.on(name, fn)
        if (typeof off === 'function') offs.push(off)
      } catch {
        // best effort
      }
    }
    listen('agent/pre-step', (payload, next) => {
      rememberAgent(payload?.agent)
      return typeof next === 'function' ? next() : undefined
    })
    listen('agent/turn-stopping', (payload) => {
      rememberAgent(payload?.agent)
    })
    listen('agent/disposed', (payload) => {
      if (payload?.agent && payload.agent === lastAgent) lastAgent = undefined
    })
    return () => {
      lastAgent = undefined
      for (const off of offs) safe(off)()
    }
  }, 'skill-eval: agent scope')
  const scopedAnalyzer: typeof analyzer = {
    ...analyzer,
    build(options = {}) {
      const scope = options.scope ?? lastAgent
      return analyzer.build(scope === undefined ? options : { ...options, scope })
    },
    buildOne(name, options = {}) {
      const scope = options.scope ?? lastAgent
      return analyzer.buildOne(name, scope === undefined ? options : { ...options, scope })
    },
  }
  ctx.effect(
    () => () => {
      try {
        analyzer.dispose()
      } catch {
        // best effort on shutdown
      }
    },
    'skill-eval: analyzer',
  )
  analyzer.store.onError = (message) => {
    DIAGNOSTICS.warnings.push(`store write failed: ${message}`)
    log(ctx, 'warn', `skill-eval store write failed: ${message}`)
  }

  const recorder = createRecorder(ctx, cfg, {
    store: analyzer.store,
    resolveSkill: makeResolveSkill(ctx),
    catalogDescriptionMaxLength: () => catalogDescriptionMaxLengthOf(ctx),
  })

  ctx.effect(
    () => () => {
      try {
        void recorder.dispose()
      } catch {
        // best effort on shutdown
      }
    },
    'skill-eval: recorder',
  )

  // A settled turn writes the aggregated report to disk. This is the "result
  // after every run" surface: it costs zero tokens because it never touches the
  // model context.
  // Always create the snapshotter and read the switches live: reportOnTurnEnd
  // only controls latest.md/json, turnReports controls the per-turn boards, and
  // a settings save must not need a restart (the UI promises immediate apply).
  const snapshots = createSnapshots({
    analyzer: scopedAnalyzer,
    dir: cfg.reportDir ? String(cfg.reportDir) : path.join(analyzer.store.dir, 'reports'),
    log: (message) => log(ctx, 'warn', message),
    enabled: () => cfg.reportOnTurnEnd !== false,
    turnReports: () => cfg.turnReports !== false,
    turnReportsKeep: () => cfg.turnReportsKeep ?? 50,
  })

  if (snapshots) {
    const offTurnStopping = ctx.on('agent/turn-stopping', (payload: Host) => {
      try {
        // Label the board with the turn that actually settled. Without this a
        // concurrent subagent turn (or a new load inside the debounce) would
        // make the writer pick whatever turnLoads is globally newest.
        const sessionId = payload?.agent ? String(payload.agent.id) : null
        const turn = typeof payload?.turn === 'number' ? payload.turn : null
        snapshots.request(sessionId ? { sessionId, turn, scope: payload?.agent } : null)
      } catch {
        // intentionally ignored: snapshot request is best effort on turn stop
      }
    })
    ctx.effect(
      () => () => {
        try {
          if (typeof offTurnStopping === 'function') offTurnStopping()
        } catch {
          // best effort
        }
        void snapshots.dispose()
      },
      'skill-eval: snapshots',
    )
  }

  const reportDeps = () => ({
    manifestUrl,
    moduleVersion: PLUGIN_VERSION,
    diagnostics: DIAGNOSTICS,
  })

  if (cfg.registerTool !== false) {
    ctx.effect(() => {
      const disposers: Array<() => void> = []
      DIAGNOSTICS.tools.push('skill_eval_report')
      disposers.push(
        ctx.tools.register({
          name: 'skill_eval_report',
          description:
            'Report recorded skill execution telemetry with a 0-100 score, an A-F grade and evidence-cited fixes. Use it when the user asks how a skill performed, why it is unreliable, or how to improve a skill. Every fix is backed by a recorded signal (failed loads, post-load tool errors, user corrections, ignored loads, sibling collisions, load latency) or a static authoring check. For routine checks prefer the board/result strip; calling this tool inside a skill window adds its output to that skill token cost.',
          parameters: REPORT_PARAMETERS,
          output: REPORT_OUTPUT,
          async execute(
            args: { view?: string; skill?: unknown; format?: string; all?: boolean } | null | undefined,
            exec?: Host,
          ) {
            try {
              rememberAgent(exec?.agent)
              return await runReport(analyzer, args ?? {}, cfg, reportDeps(), exec?.agent)
            } catch (error) {
              return `skill_eval_report failed: ${error instanceof Error ? error.message : String(error)}`
            }
          },
        }),
      )
      return () => {
        for (const dispose of disposers) safe(dispose)()
      }
    }, 'skill-eval: report tool')
  }

  if (cfg.registerReviewTool !== false) {
    ctx.effect(() => {
      DIAGNOSTICS.tools.push('skill_eval_review')
      const dispose = ctx.tools.register({
        name: 'skill_eval_review',
        description:
          'Screen a proposed skill edit for leakage before applying it (benchmark names, hardcoded answers/dates/paths, task-specific logic) and record the hypothesis + verdict in the audit ledger. Use it before rewriting a skill because of eval feedback. It also rejects a diff whose added lines match a critical lexical security rule. For routine checks prefer the board; calling it inside a skill window adds its output to that skill token cost.',
        parameters: {
          type: 'object',
          properties: {
            skill: { type: 'string', description: 'skill being edited' },
            dimension: {
              type: 'string',
              enum: ['static', 'reliability', 'effectiveness', 'efficiency', 'mcp', 'lifecycle', 'security'],
              description: 'which dimension this edit targets (drives the exploration directive)',
            },
            hypothesis: { type: 'string', description: 'what should improve and how it will be measured' },
            diff: { type: 'string', description: 'the proposed change, as a diff or the new body text' },
          },
          required: ['skill'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'string', description: 'verdict and reasons' },
          render(_args: unknown, value: unknown) {
            return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
          },
        },
        async execute(args: Json) {
          return runReview(analyzer, args)
        },
      })
      return safe(dispose)
    }, 'skill-eval: review tool')
  }

  if (cfg.registerCommand !== false) {
    registerSkillEvalCommand(
      ctx,
      scopedAnalyzer,
      cfg as Record<string, unknown>,
      () => ({
        reportDir: cfg.reportDir,
        settingsDir,
        settingsKeys: SETTINGS_FIELDS.map((field) => field.key),
        manifestUrl,
        moduleVersion: PLUGIN_VERSION,
        diagnostics: DIAGNOSTICS,
        onMigrated: () => {
          const { values } = refreshSettingsDiagnostics()
          applySettings(cfg, values)
          analyzer.invalidate()
        },
      }),
      rememberAgent,
    )
  }

  if (cfg.webDashboard !== false) {
    const base = normalizeBasePath(cfg.dashboardPath, '/skill-eval', (message) => log(ctx, 'warn', message))
    // The client bundle ships a fixed route contract: data/settings stay under
    // /skill-eval even when the *pages* move, otherwise a custom dashboardPath
    // silently breaks the panel and the native config form. Both canonical and
    // custom-base aliases are registered below so either URL works.
    const clientBase = '/skill-eval'
    const dataPath = `${clientBase}/data`

    const gate = createOriginGate()
    ctx.inject(['webServer'], (c: Host) => {
      c.effect(() => {
        gate.rememberOrigin(c.webServer)
        return () => {}
      }, 'skill-eval: origin')
    })
    const { trustedWrite, trustedRead } = gate

    // The board's dev tab shows what the agent's `view:"dev"` report shows in
    // short form: which generation is loaded, whether the package on disk moved
    // ahead of it (the ESM-cache restart trap), how many routes this generation
    // claimed, and whether the event store is healthy.
    const diagnosticsPayload = () => {
      const diskVersion = packageVersion()
      return {
        moduleVersion: PLUGIN_VERSION ?? null,
        diskVersion,
        skew: Boolean(PLUGIN_VERSION && diskVersion && PLUGIN_VERSION !== diskVersion),
        routes: DIAGNOSTICS.routes.length,
        tools: DIAGNOSTICS.tools.length,
        inspectProvider: Boolean(DIAGNOSTICS.inspectProvider),
        settingsFile: DIAGNOSTICS.settingsFile ?? null,
        warnings: DIAGNOSTICS.warnings.length,
        legacyMigration: detectLegacyProfileDataSync(settingsDir),
      }
    }

    const writeReport = async (req: Host, res: Host) => {
      if (!trustedRead(req)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('cross-site report read rejected')
        return
      }
      let sinceMs: number | undefined
      try {
        const rawUrl = typeof req?.url === 'string' ? req.url : ''
        const qIndex = rawUrl.indexOf('?')
        if (qIndex !== -1) {
          const days = Number(new URLSearchParams(rawUrl.slice(qIndex + 1)).get('sinceDays'))
          if (Number.isFinite(days) && days > 0 && days <= 3650) {
            sinceMs = Date.now() - days * 86_400_000
          }
        }
      } catch {
        // ignore malformed query strings
      }
      const report = await scopedAnalyzer.build(sinceMs !== undefined ? { sinceMs } : {})
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      // The pages may live under a custom dashboardPath; ship their exact
      // paths so the client never hardcodes a route the host did not register.
      const pages = PLUGIN_VERSION
        ? { board: `${base}/board/${PLUGIN_VERSION}`, config: `${base}/board/${PLUGIN_VERSION}/config` }
        : { board: base, config: `${base}/config` }
      res.end(JSON.stringify({ ...report, dev: diagnosticsPayload(), pages }, null, 2))
    }

    const servePageAt = (pageBase: string) => async (req: Host, res: Host) => {
      try {
        if (!trustedRead(req)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('cross-site board read rejected')
          return
        }
        let sinceMs: number | undefined
        try {
          const rawUrl = typeof req?.url === 'string' ? req.url : ''
          const qIndex = rawUrl.indexOf('?')
          if (qIndex !== -1) {
            const days = Number(new URLSearchParams(rawUrl.slice(qIndex + 1)).get('sinceDays'))
            if (Number.isFinite(days) && days > 0 && days <= 3650) {
              sinceMs = Date.now() - days * 86_400_000
            }
          }
        } catch {
          // ignore malformed query strings
        }
        const report = await scopedAnalyzer.build(sinceMs !== undefined ? { sinceMs } : {})
        const lang = resolveLang(req.headers?.['accept-language'], requestLang(req))
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderHtml(report, { base: pageBase, lang }))
      } catch (error) {
        log(ctx, 'warn', `dashboard failed: ${error instanceof Error ? error.message : String(error)}`)
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('skill-eval dashboard failed')
      }
    }

    let settingsWriteQueue: Promise<void> = Promise.resolve()
    const runSettingsWrite = async <T>(fn: () => Promise<T>): Promise<T> => {
      const previous = settingsWriteQueue
      let release!: () => void
      settingsWriteQueue = new Promise<void>((resolve) => {
        release = resolve
      })
      await previous
      try {
        return await fn()
      } finally {
        release()
      }
    }

    const handleConfig = async (req: Host, res: Host, url: URL, pageBase = base) => {
      const lang = resolveLang(req.headers?.['accept-language'], url.searchParams.get('lang'))
      const send = (status: number, html: string) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      }
      try {
        if (req.method !== 'POST' && !trustedRead(req)) {
          send(403, 'cross-site settings read rejected')
          return
        }
        if (req.method === 'POST') {
          if (!trustedWrite(req)) {
            send(403, 'cross-site settings write rejected')
            return
          }
          const body = await readBody(req)
          const submitted = parseFormSettings(body)
          const result = await runSettingsWrite(async () => {
            const { values, errors } = normalizeSettings(submitted, cfg)
            const weightError = effectiveWeightError(values, (cfg.weights ?? {}) as Record<string, unknown>)
            if (weightError && !errors.some((item) => item.key === 'weights.total')) errors.push(weightError)
            if (errors.length > 0) return { saved: false as const, errors }
            if (settingsDir) await updateSettings(settingsDir, values)
            applySettings(cfg, values)
            analyzer.invalidate()
            refreshSettingsDiagnostics()
            return { saved: true as const, errors: [] }
          })
          if (!result.saved) {
            send(400, renderConfigHtml({ config: cfg, base: pageBase, errors: result.errors, lang }))
            return
          }
          send(200, renderConfigHtml({ config: cfg, base: pageBase, saved: true, lang }))
          return
        }
        send(
          200,
          renderConfigHtml({
            config: cfg,
            base: pageBase,
            saved: url.searchParams.get('saved') === '1',
            errors: [],
            lang,
          }),
        )
      } catch (error) {
        const status = statusOf(error) === 413 ? 413 : 500
        send(status, status === 413 ? 'request body too large' : 'config failed')
      }
    }

    // The JSON API is its own exact route so the popup keeps working even when
    // the page route below cannot be reclaimed after a reload (the host keeps
    // routes registered by a previous instance). The versioned alias is new on
    // every release, so even a hot reload that cannot reclaim `dataPath` gets a
    // working URL for the current generation.
    const settingsPayload = () => buildSettingsPayload(SETTINGS_FIELDS, FIELD_ZH, cfg as Json, PLUGIN_VERSION)
    const handleSettingsApi = async (req: Host, res: Host) => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload, null, 2))
      }
      try {
        if (req.method !== 'POST' && !trustedRead(req)) {
          send(403, { saved: false, errors: [{ key: 'origin', message: 'cross-site settings read rejected' }] })
          return
        }
        if (req.method === 'POST') {
          if (!trustedWrite(req, { requireHeader: true })) {
            send(403, { saved: false, errors: [{ key: 'origin', message: 'cross-site settings write rejected' }] })
            return
          }
          const body = await readJsonBody(req)
          const result = await runSettingsWrite(async () => {
            const { values, errors } = normalizeSettings(body, cfg)
            const weightError = effectiveWeightError(values, (cfg.weights ?? {}) as Record<string, unknown>)
            if (weightError && !errors.some((item) => item.key === 'weights.total')) errors.push(weightError)
            if (errors.length > 0) return { saved: false as const, errors }
            if (settingsDir) await updateSettings(settingsDir, values)
            applySettings(cfg, values)
            analyzer.invalidate()
            refreshSettingsDiagnostics()
            return { saved: true as const, errors: [] }
          })
          if (!result.saved) {
            send(400, { saved: false, errors: result.errors, values: settingsPayload().values })
            return
          }
          send(200, { saved: true, errors: [], values: settingsPayload().values })
          return
        }
        send(200, settingsPayload())
      } catch (error) {
        const status = statusOf(error) === 413 ? 413 : 500
        send(status, {
          saved: false,
          errors: [{ key: 'server', message: status === 413 ? 'request body too large' : 'settings failed' }],
        })
      }
    }

    // The JSON API is registered under the canonical base (the client bundle
    // fetches it there) and mirrored under a custom dashboardPath so a moved
    // board keeps working when the canonical route is owned by an older
    // generation. The prefix handler below also answers `/data` + `/settings`
    // suffixes under the custom base.
    const mirror = (p: string) =>
      base !== clientBase ? [`${base}${p}`, ...(PLUGIN_VERSION ? [`${base}${p}/${PLUGIN_VERSION}`] : [])] : []
    const dataPaths = [...(PLUGIN_VERSION ? [`${dataPath}/${PLUGIN_VERSION}`] : []), dataPath, ...mirror('/data')]

    // Settings API: the native plugin-config page renders this instead of the
    // standalone HTML form. Versioned alias for the same hot-reload reason.
    const settingsPaths = [
      ...(PLUGIN_VERSION ? [`${clientBase}/settings/${PLUGIN_VERSION}`] : []),
      `${clientBase}/settings`,
      ...mirror('/settings'),
    ]
    for (const routePath of settingsPaths)
      ctx.inject(['webServer'], (c: Host) => {
        c.effect(() => {
          let dispose: () => void
          try {
            dispose = c.webServer.register({ kind: 'exact', path: routePath, handler: handleSettingsApi })
            DIAGNOSTICS.routes.push(routePath)
          } catch (error) {
            log(
              ctx,
              'warn',
              `settings route ${routePath} not registered: ${error instanceof Error ? error.message : String(error)}`,
            )
            return () => {}
          }
          return safe(dispose)
        }, 'skill-eval: settings route')
      })
    for (const routePath of dataPaths)
      ctx.inject(['webServer'], (c: Host) => {
        c.effect(() => {
          let dispose: () => void
          try {
            dispose = c.webServer.register({
              kind: 'exact',
              path: routePath,
              async handler(req: Host, res: Host) {
                try {
                  await writeReport(req, res)
                } catch (error) {
                  log(ctx, 'warn', `data failed: ${error instanceof Error ? error.message : String(error)}`)
                  res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
                  res.end('skill-eval data failed')
                }
              },
            })
            DIAGNOSTICS.routes.push(routePath)
          } catch (error) {
            log(
              ctx,
              'warn',
              `data route ${routePath} not registered: ${error instanceof Error ? error.message : String(error)}`,
            )
            return () => {}
          }
          return safe(dispose)
        }, 'skill-eval: data route')
      })

    // Exact routes are matched before any prefix route, so registering the page
    // and the settings page exactly keeps them working even when a previous
    // generation still owns the `${base}` prefix (routes cannot be reclaimed).
    // Exact page routes cannot be reclaimed once an older generation owns them
    // (hot reload replaces the plugin but the host keeps the old route). The
    // versioned alias is therefore the reliable URL for the current generation,
    // and the canonical paths stay as best-effort for a clean start.
    const boardVersion = PLUGIN_VERSION || null
    const versionedBase = boardVersion ? `${base}/board/${boardVersion}` : null
    const configAt = (pageBase: string) => async (req: Host, res: Host) => {
      let url: URL
      try {
        const origin = `http://${req.headers?.host ?? 'localhost'}`
        url = new URL(req.url ?? `${pageBase}/config`, origin)
      } catch {
        url = new URL(`${pageBase}/config`, 'http://localhost')
      }
      await handleConfig(req, res, url, pageBase)
    }
    // Each route renders links/actions against its OWN base: the versioned page
    // must post to the versioned config route, otherwise a hot reload sends the
    // save back to a route the previous generation still owns.
    const pageRoutes = [
      { path: base, handler: servePageAt(base) },
      { path: `${base}/config`, handler: configAt(base) },
      ...(versionedBase
        ? [
            { path: versionedBase, handler: servePageAt(versionedBase) },
            { path: `${versionedBase}/config`, handler: configAt(versionedBase) },
          ]
        : []),
    ]
    for (const pageRoute of pageRoutes)
      ctx.inject(['webServer'], (c: Host) => {
        c.effect(() => {
          let dispose: () => void
          try {
            dispose = c.webServer.register({ kind: 'exact', path: pageRoute.path, handler: pageRoute.handler })
            DIAGNOSTICS.routes.push(pageRoute.path)
          } catch (error) {
            log(
              ctx,
              'warn',
              `page route ${pageRoute.path} not registered: ${error instanceof Error ? error.message : String(error)}`,
            )
            return () => {}
          }
          return safe(dispose)
        }, 'skill-eval: page route')
      })

    ctx.inject(['webServer'], (c: Host) => {
      c.effect(() => {
        let dispose: () => void
        try {
          dispose = c.webServer.register({
            kind: 'prefix',
            path: base,
            async handler(req: Host, res: Host) {
              let origin = 'http://localhost'
              try {
                origin = c.webServer.getOrigin()
              } catch {
                // keep the fallback origin
              }
              const url = new URL(req.url ?? base, origin)
              try {
                if (url.pathname.replace(/\/$/, '').endsWith('/data')) {
                  await writeReport(req, res)
                  return
                }
                if (url.pathname.replace(/\/$/, '').endsWith('/config')) {
                  await handleConfig(req, res, url)
                  return
                }
                if (!trustedRead(req)) {
                  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
                  res.end('cross-site board read rejected')
                  return
                }
                let sinceMs: number | undefined
                try {
                  const rawUrl = typeof req?.url === 'string' ? req.url : ''
                  const qIndex = rawUrl.indexOf('?')
                  if (qIndex !== -1) {
                    const days = Number(new URLSearchParams(rawUrl.slice(qIndex + 1)).get('sinceDays'))
                    if (Number.isFinite(days) && days > 0 && days <= 3650) {
                      sinceMs = Date.now() - days * 86_400_000
                    }
                  }
                } catch {
                  // ignore malformed query strings
                }
                const report = await scopedAnalyzer.build(sinceMs !== undefined ? { sinceMs } : {})
                const lang = resolveLang(req.headers?.['accept-language'], url.searchParams.get('lang'))
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
                res.end(renderHtml(report, { base, lang }))
              } catch (error) {
                log(ctx, 'warn', `dashboard failed: ${error instanceof Error ? error.message : String(error)}`)
                res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
                res.end('skill-eval dashboard failed')
              }
            },
          })
          DIAGNOSTICS.routes.push(base)
        } catch (error) {
          log(
            ctx,
            'warn',
            `dashboard route ${base} not registered: ${error instanceof Error ? error.message : String(error)}`,
          )
          return () => {}
        }
        return safe(dispose)
      }, 'skill-eval: dashboard')
    })
  }

  // Developer-mode surface: the eval data registers next to the harness's own
  // Service/Event/Config providers, so `cordis_inspect_query` can read it.
  if (cfg.inspectProvider !== false) {
    ctx.inject(['cordisInspect'], (c: Host) => {
      c.effect(() => {
        try {
          const dispose = c.cordisInspect.register(createInspectProvider(scopedAnalyzer))
          DIAGNOSTICS.inspectProvider = true
          log(ctx, 'info', 'inspect provider "skill-eval" registered')
          return dispose
        } catch (error) {
          log(ctx, 'warn', `inspect provider not registered: ${error instanceof Error ? error.message : String(error)}`)
          return () => {}
        }
      }, 'skill-eval: inspect provider')
    })
  }

  ctx.inject(['systemPrompt'], (c: Host) => {
    c.effect(() => {
      const stop = c.systemPrompt.section({
        name: 'skill-eval:usage',
        order: 118,
        text: () =>
          cfg.promptHint === false
            ? ''
            : 'Skill telemetry is recorded for every `skill` load. When asked how a skill performed or how to improve it, call `skill_eval_report` (pass {"skill":"<name>"} for one skill) and act on the cited fixes instead of guessing. Before editing a skill named in the report, screen the change with `skill_eval_review` (leakage critic) and record the hypothesis; ask `skill_eval_report` with view:"loop" for the next step and view:"validity" for what the evidence can and cannot support.',
      })
      return safe(stop)
    }, 'skill-eval: prompt section')
  })

  log(ctx, 'info', `skill-eval: recording enabled, data dir ${analyzer.store.dir}`)
}
