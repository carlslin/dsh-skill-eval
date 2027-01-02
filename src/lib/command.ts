/**
 * `/skill-eval` slash-command dispatch. The keyword table moved out of
 * index.ts so the entry keeps only registration; the handler takes its
 * dependencies explicitly and returns the same `{ kind, text }` shape.
 */
import path from 'node:path'
import { checkInProcessReport } from './accept.ts'
import { migrateProfileData, renderMigrationSummary } from './migrate.ts'
import { acceptanceFiles, renderAcceptance, runReport, type ReportDiagnostics } from './tools.ts'
import { SETTINGS_FILE } from './settings.ts'
import { suggestTriggerCases } from './trigger.ts'
import type { Analyzer } from './report.ts'
import type { Host, Json } from './types.ts'

export interface CommandDeps {
  reportDir?: unknown
  settingsDir: string | null
  settingsKeys: string[]
  manifestUrl: () => URL
  moduleVersion: string | null
  diagnostics: ReportDiagnostics
  onMigrated?: () => void
}

export interface CommandResult {
  kind: 'success' | 'error'
  text: string
}

/** Split `/skill-eval <keyword> [rest]` into its keyword and remainder. */
export function parseSkillEvalInput(rawInput: string): { keyword: string; rest: string; target: string } {
  const target = String(rawInput ?? '').trim()
  const keyword = target.toLowerCase()
  if (keyword.startsWith('history ') || keyword.startsWith('impact ') || keyword.startsWith('reset ')) {
    const view = keyword.split(' ')[0]
    return { keyword: view, rest: target.slice(view.length + 1).trim(), target }
  }
  if (keyword.startsWith('loop ') || keyword.startsWith('loop\t')) {
    return { keyword: 'loop', rest: target.slice(4).trim(), target }
  }
  if (keyword.startsWith('migrate ') || keyword.startsWith('migrate\t')) {
    return { keyword: 'migrate', rest: target.slice(7).trim(), target }
  }
  return { keyword, rest: '', target }
}

export async function handleSkillEvalCommand(
  analyzer: Analyzer,
  cfg: Record<string, unknown>,
  rawInput: string,
  deps: CommandDeps,
  scope?: unknown,
): Promise<CommandResult> {
  try {
    const { keyword, rest, target } = parseSkillEvalInput(rawInput)
    const reportDeps = {
      manifestUrl: deps.manifestUrl,
      moduleVersion: deps.moduleVersion,
      diagnostics: deps.diagnostics,
    }
    const readOptions = scope === undefined ? {} : { scope }
    if (keyword === 'help' || keyword === '-h' || keyword === '--help') {
      return {
        kind: 'success',
        text: [
          '',
          '## /skill-eval commands',
          '',
          '- `/skill-eval` — cross-skill summary report',
          '- `/skill-eval <skill>` — single-skill report',
          '- `/skill-eval loop [skill | all]` — next guided optimization plan',
          '- `/skill-eval mcp` — MCP server health & latency',
          '- `/skill-eval catalog` — full catalog audit & token tax (includes 0-load skills)',
          '- `/skill-eval runs` — recent sessions',
          '- `/skill-eval turns` — per-turn saved boards',
          '- `/skill-eval validity` — evidence coverage & limits',
          '- `/skill-eval history <skill>` — chronological load history',
          '- `/skill-eval impact <skill>` — before/after edit impact',
          '- `/skill-eval trigger-draft` — starter trigger-audit cases JSON',
          '- `/skill-eval reset <skill>` — append a reset marker (excludes older loads from scores)',
          '- `/skill-eval migrate [--dry-run]` — copy/merge legacy `default` profile telemetry into this profile',
          '- `/skill-eval config` — show effective settings',
          '- `/skill-eval dev` — diagnostics & version skew',
          '- `/skill-eval accept` — run in-process acceptance checks',
          '',
        ].join('\n'),
      }
    }
    if (keyword === 'reset') {
      if (!rest) return { kind: 'error', text: 'Usage: /skill-eval reset <skill>' }
      const at = Date.now()
      await analyzer.store.append({ t: 'reset', v: 1, at, skill: rest })
      analyzer.invalidate()
      return {
        kind: 'success',
        text: `\nReset marker recorded for \`${rest}\` at ${new Date(at).toISOString()}. Older loads are excluded from future scores (events.jsonl remains append-only).\n`,
      }
    }
    if (keyword === 'migrate') {
      const tokens = rest ? rest.split(/\s+/).filter(Boolean) : []
      let dryRun = false
      for (const token of tokens) {
        if (token === '--dry-run') dryRun = true
        else return { kind: 'error', text: `Usage: /skill-eval migrate [--dry-run] (unknown argument: ${token})` }
      }
      const toDir = analyzer.store.dir
      if (path.basename(path.resolve(toDir)) === 'default') {
        return { kind: 'error', text: 'Current profile is already `default`; nothing to migrate.' }
      }
      const fromDir = path.join(path.dirname(path.resolve(toDir)), 'default')
      const result = await migrateProfileData({ fromDir, toDir, dryRun })
      if (!dryRun) {
        analyzer.invalidate()
        deps.onMigrated?.()
      }
      return { kind: 'success', text: `\n${renderMigrationSummary(result)}\n` }
    }
    if (keyword === 'trigger-draft') {
      const report = await analyzer.build(readOptions)
      const cases = suggestTriggerCases(report.skills ?? [])
      return {
        kind: 'success',
        text: `\n## Trigger audit draft (${cases.length} case(s))\n\n\`\`\`json\n${JSON.stringify({ cases }, null, 2)}\n\`\`\`\n`,
      }
    }
    if (keyword === 'accept' || keyword === 'doctor') {
      const report = await analyzer.build(readOptions)
      const files = await acceptanceFiles(
        analyzer.store,
        (file: string) => import('node:fs/promises').then((fs) => fs.readFile(file, 'utf8')),
        cfg.reportDir ? String(cfg.reportDir) : path.join(analyzer.store.dir, 'reports'),
      )
      // The in-process command has the live switches in hand; mirror the
      // external CLI's snapshot-disabled SKIP instead of failing on absent files.
      const acceptance = checkInProcessReport(report, {
        version: deps.moduleVersion ?? 'unknown',
        files: { ...files, snapshotsEnabled: cfg.reportOnTurnEnd !== false },
      })
      return { kind: 'success', text: '\n' + renderAcceptance(acceptance) + '\n' }
    }
    if (keyword === 'history' || keyword === 'impact') {
      const text = await runReport(analyzer, { view: keyword, skill: rest }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    if (keyword === 'config') {
      const lines = [
        '## 配置 / effective settings',
        '',
        `override file: \`${path.join(deps.settingsDir ?? '<unknown>', SETTINGS_FILE)}\``,
        '',
      ]
      for (const field of deps.settingsKeys) {
        const value = field
          .split('.')
          .reduce<unknown>((node, key) => (node == null ? undefined : (node as Json)[key]), cfg)
        lines.push(`- \`${field}\`: **${value === undefined ? '—' : String(value)}**`)
      }
      lines.push('', '浏览器里打开 `<dashboardPath>/config` 可直接修改（保存后立即生效）。')
      return { kind: 'success', text: `\n${lines.join('\n')}\n` }
    }
    if (keyword === 'catalog' || keyword === 'unused') {
      const text = await runReport(analyzer, { view: 'catalog' }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    if (keyword === 'turns' || keyword === 'boards') {
      const text = await runReport(analyzer, { view: 'turns' }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    if (keyword === 'dev' || keyword === 'diagnostics') {
      const text = await runReport(analyzer, { view: 'dev' }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    if (keyword === 'validity' || keyword === 'valid') {
      const text = await runReport(analyzer, { view: 'validity' }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    if (keyword === 'loop') {
      if (rest.toLowerCase() === 'all') {
        const text = await runReport(analyzer, { view: 'loop', all: true }, cfg, reportDeps, scope)
        return { kind: 'success', text: `\n${text}\n` }
      }
      const text = await runReport(analyzer, { view: 'loop', skill: rest || undefined }, cfg, reportDeps, scope)
      return { kind: 'success', text: `\n${text}\n` }
    }
    const view = ['mcp', 'runs', 'standard'].includes(keyword) ? keyword : undefined
    const text = await runReport(analyzer, view ? { view } : { skill: target || undefined }, cfg, reportDeps, scope)
    return { kind: 'success', text: `\n${text}\n` }
  } catch (error) {
    return {
      kind: 'error',
      text: `skill-eval failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** Host registration for the slash command (needs ctx for inject/effect). */
export function registerSkillEvalCommand(
  ctx: Host,
  analyzer: Analyzer,
  cfg: Record<string, unknown>,
  getDeps: () => CommandDeps,
  onAgent?: (agent: Host | undefined | null) => void,
): void {
  ctx.inject(['commands'], (c: Host) => {
    c.effect(() => {
      const dispose = c.commands.register({
        name: 'skill-eval',
        description: 'show the skill execution report (scores, grades and cited fixes)',
        input: { hint: '[skill | loop | mcp | runs | validity | reset <skill> | help]' },
        async handler(invocation: Host) {
          onAgent?.(invocation.agent)
          return handleSkillEvalCommand(
            analyzer,
            cfg,
            String(invocation.rawInput ?? '').trim(),
            getDeps(),
            invocation.agent,
          )
        },
      })
      return () => {
        try {
          dispose()
        } catch {
          // teardown failures must not escape into the host
        }
      }
    }, 'skill-eval: command')
  })
}
