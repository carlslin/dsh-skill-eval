/**
 * Post-restart acceptance checks.
 *
 * A profile plugin only loads at host boot, so after installing or upgrading
 * `dsh-skill-eval` the running page can keep serving a previous generation.
 * This module answers "did the current generation actually load?" from outside
 * the process: the JSON route, the snapshot files and the recorded telemetry.
 */

import type { Json } from './types.ts'

export interface CheckResult {
  id: string
  ok: boolean
  detail: string
  /** Nothing to judge yet (for example no telemetry); neither pass nor fail. */
  skipped?: boolean
  unreachable?: boolean
}

export const REQUIRED_REPORT_KEYS = ['scoring', 'mcpServers', 'runs', 'skills', 'totals']
export const REQUIRED_SCORING_KEYS = ['weights', 'weightsPercent', 'thresholds', 'minSamples']
export const STALE_HINT =
  'the running host still serves an older plugin generation: quit and reopen DeepSeek Harness once'
export const UNREACHABLE_HINT =
  'cannot reach the harness host: pass the current base URL as an argument or export DSH_WEB_URL (the GUI port changes on every launch)'

function sortedObjectKeys(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : []
}

function reportShapeParts(payload: Json) {
  const scoring = payload && typeof payload === 'object' ? payload.scoring : null
  const skills = Array.isArray(payload?.skills) ? payload.skills : []
  const skillShapes = [
    ...new Set(
      skills
        .filter((entry: Json) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .map((entry: Json) =>
          JSON.stringify({
            keys: sortedObjectKeys(entry),
            score: sortedObjectKeys(entry.score),
            stats: sortedObjectKeys(entry.stats),
          }),
        ),
    ),
  ].sort()
  return {
    valid: Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)),
    top: sortedObjectKeys(payload).join(','),
    scoringKeys: sortedObjectKeys(scoring).join(','),
    weightsPercentKeys: sortedObjectKeys(scoring?.weightsPercent).join(','),
    thresholdsKeys: sortedObjectKeys(scoring?.thresholds).join(','),
    rubricVersion: scoring && typeof scoring === 'object' ? (scoring.rubricVersion ?? null) : null,
    totalsKeys: sortedObjectKeys(payload?.totals).join(','),
    validityKeys: sortedObjectKeys(payload?.validity).join(','),
    rankingKeys: sortedObjectKeys(payload?.ranking).join(','),
    skillShapes,
  }
}

/** Compare two route payloads by keys/shape and generation markers (not data values). */
export function compareReportGeneration(a: Json, b: Json): { same: boolean; detail: string } {
  const first = reportShapeParts(a)
  const second = reportShapeParts(b)
  if (!first.valid || !second.valid) return { same: false, detail: 'one route did not return a JSON object' }
  const differences: string[] = []
  if (first.top !== second.top) differences.push('top-level keys')
  if (
    first.scoringKeys !== second.scoringKeys ||
    first.weightsPercentKeys !== second.weightsPercentKeys ||
    first.thresholdsKeys !== second.thresholdsKeys
  ) {
    differences.push('scoring shape')
  }
  if (first.rubricVersion !== second.rubricVersion) differences.push('scoring.rubricVersion')
  if (first.totalsKeys !== second.totalsKeys) differences.push('totals shape')
  if (first.validityKeys !== second.validityKeys) differences.push('validity shape')
  if (first.rankingKeys !== second.rankingKeys) differences.push('ranking shape')
  if (
    first.skillShapes.length > 0 &&
    second.skillShapes.length > 0 &&
    first.skillShapes.join('|') !== second.skillShapes.join('|')
  ) {
    differences.push('skill entry shape')
  }
  return differences.length === 0
    ? { same: true, detail: 'keys and generation fields agree' }
    : { same: false, detail: differences.join(', ') + ' differ' }
}

/** Validate that a persisted snapshot carries the current report shape. */
export function snapshotGenerationProblem(snapshot: Json): string | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return 'snapshot is not a JSON object'
  const required = ['scoring', 'ranking', 'runs', 'mcpServers']
  const missing = required.filter((key) => !(key in snapshot))
  if (missing.length > 0) return `snapshot lacks ${missing.join(', ')} — this generation predates the current boards`
  if (!Array.isArray(snapshot.skills)) return 'snapshot skills is not an array'
  const totals = snapshot.totals
  if (!totals || typeof totals !== 'object' || typeof totals.invocations !== 'number') {
    return 'snapshot totals block is missing or invalid'
  }
  const scoring = snapshot.scoring
  if (!scoring || typeof scoring !== 'object' || Array.isArray(scoring)) return 'snapshot scoring block is missing'
  const scoringMissing = REQUIRED_SCORING_KEYS.filter((key) => !(key in scoring))
  if (scoringMissing.length > 0) return `snapshot scoring block lacks ${scoringMissing.join(', ')}`
  return null
}

/** Validate that a snapshot is not stale relative to the live report. */
export function snapshotFreshnessProblem(snapshot: Json, live: Json): string | null {
  if (!snapshot || typeof snapshot !== 'object' || !live || typeof live !== 'object') {
    return 'cannot compare snapshot freshness'
  }
  if (typeof snapshot.dataDir === 'string' && typeof live.dataDir === 'string' && snapshot.dataDir !== live.dataDir) {
    return 'snapshot dataDir does not match the live report'
  }
  const snapshotInvocations = snapshot.totals?.invocations
  const liveInvocations = live.totals?.invocations
  if (
    typeof snapshotInvocations === 'number' &&
    typeof liveInvocations === 'number' &&
    snapshotInvocations !== liveInvocations
  ) {
    return `snapshot is stale: ${snapshotInvocations} load(s), live report has ${liveInvocations}`
  }
  const snapshotRubric = snapshot.scoring?.rubricVersion ?? null
  const liveRubric = live.scoring?.rubricVersion ?? null
  if (snapshotRubric !== liveRubric) {
    return `snapshot rubricVersion ${String(snapshotRubric)} does not match live ${String(liveRubric)}`
  }
  if (typeof snapshot.generatedAt === 'string' && snapshot.generatedAt.trim()) {
    const snapshotAt = Date.parse(snapshot.generatedAt)
    if (!Number.isFinite(snapshotAt)) return 'snapshot generatedAt is invalid'
    const liveAt = typeof live.generatedAt === 'string' ? Date.parse(live.generatedAt) : NaN
    if (Number.isFinite(liveAt) && snapshotAt > liveAt + 5000) {
      return 'snapshot generatedAt is newer than the live report'
    }
  }
  return null
}

function isUnreachable(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { unreachable?: unknown }).unreachable === true)
}

function result(id: string, ok: boolean, detail: string): CheckResult {
  return { id, ok, detail }
}

function skippedResult(id: string, detail: string): CheckResult {
  return { id, ok: true, skipped: true, detail }
}

/** Explain why a report cannot carry intervals for otherwise scoreable entries. */
function ciUnavailableReason(payload: Json, entries: readonly Json[]): string | null {
  const scoring = payload && typeof payload === 'object' ? payload.scoring : null
  const resamples = scoring && typeof scoring === 'object' ? Number((scoring as Json).resamples) : NaN
  if (Number.isFinite(resamples) && resamples === 0) return 'intervals disabled (ciResamples = 0)'
  const lines: string[] = []
  const validity = payload && typeof payload === 'object' ? payload.validity : null
  if (validity && typeof validity === 'object') {
    for (const key of ['canSay', 'cannotSay', 'canSayZh', 'cannotSayZh']) {
      const value = (validity as Json)[key]
      if (Array.isArray(value)) for (const line of value) if (typeof line === 'string') lines.push(line)
    }
  }
  const text = lines.join('\n')
  if (/(?:intervals disabled|ciResamples\s*=\s*0|区间计算已关闭)/i.test(text))
    return 'intervals disabled (ciResamples = 0)'
  if (
    entries.length > 0 &&
    entries.every((entry) => {
      if (!entry || typeof entry !== 'object') return false
      const record = entry as Json
      // Run entries bootstrap over closed windows; skill entries bootstrap over loads.
      if (typeof record.closed === 'number' && Number.isFinite(record.closed)) {
        return record.closed < 2
      }
      const rawLoads = record.stats?.loads ?? record.loads
      const loads = Number(rawLoads)
      return Number.isFinite(loads) && loads < 2
    })
  ) {
    return 'not enough samples for a 95% interval'
  }
  return null
}

/** Pure shape check over a `/skill-eval/data` payload. */
export function checkReportPayload(payload: Json): CheckResult[] {
  const results: CheckResult[] = []
  if (!payload || typeof payload !== 'object') {
    return [result('report-shape', false, 'response is not a JSON object')]
  }
  const missing = REQUIRED_REPORT_KEYS.filter((key) => !(key in payload))
  results.push(
    result(
      'report-shape',
      missing.length === 0,
      missing.length === 0 ? 'has scoring, mcpServers, runs, totals' : `missing ${missing.join(', ')} — ${STALE_HINT}`,
    ),
  )
  const scoring = payload.scoring && typeof payload.scoring === 'object' ? payload.scoring : null
  const scoringMissing = scoring ? REQUIRED_SCORING_KEYS.filter((key) => !(key in scoring)) : REQUIRED_SCORING_KEYS
  results.push(
    result(
      'scoring-block',
      scoringMissing.length === 0,
      scoringMissing.length === 0
        ? `weights ${JSON.stringify(scoring.weightsPercent)} · A≥${scoring.thresholds.excellent}`
        : `missing ${scoringMissing.join(', ')}`,
    ),
  )
  if (scoring && scoring.weightsPercent) {
    const sum = Object.values(scoring.weightsPercent).reduce((a: number, b) => a + Number(b || 0), 0)
    results.push(result('weights-normalised', Math.abs(sum - 100) <= 1, `weights sum to ${sum}`))
  }
  results.push(
    result(
      'mcp-board',
      Array.isArray(payload.mcpServers),
      `mcpServers is an array (${(payload.mcpServers || []).length} row(s))`,
    ),
  )
  results.push(
    result('runs-board', Array.isArray(payload.runs), `runs is an array (${(payload.runs || []).length} row(s))`),
  )
  results.push(
    result(
      'ranking',
      'ranking' in payload,
      'ranking' in payload ? `significant=${payload.ranking?.significant}` : 'missing ranking block',
    ),
  )
  const scored = (payload.skills || []).filter((entry: Json) => entry.score && typeof entry.score.total === 'number')
  const withCi = scored.filter((entry: Json) => entry.score.ci)
  if (scored.length === 0) {
    results.push(result('score-ci', true, 'no scored skills yet'))
  } else if (withCi.length > 0) {
    results.push(result('score-ci', true, `${withCi.length}/${scored.length} scored skill(s) carry a 95% interval`))
  } else {
    const reason = ciUnavailableReason(payload, scored)
    results.push(
      reason
        ? skippedResult('score-ci', `0/${scored.length} scored skill(s) carry a 95% interval — ${reason}`)
        : result('score-ci', false, `0/${scored.length} scored skill(s) carry a 95% interval`),
    )
  }
  return results
}

/** File-side checks: snapshot and telemetry live under the profile data dir. */
export function checkFileState({
  eventsPath,
  snapshotMarkdownPath,
  snapshotJsonPath,
  events,
  snapshotText,
  snapshotJsonText,
  snapshotsEnabled,
}: {
  eventsPath?: string
  snapshotMarkdownPath?: string
  snapshotJsonPath?: string
  events?: Json[] | null
  snapshotText?: string | null
  snapshotJsonText?: string | null
  snapshotsEnabled?: boolean
}): CheckResult[] {
  const results: CheckResult[] = []
  const lines: Json[] = Array.isArray(events) ? events : []
  const counts: Record<string, number> = Object.create(null)
  for (const record of lines) {
    const type = record && record.t ? record.t : 'unknown'
    counts[type] = (counts[type] || 0) + 1
  }
  const missingMarkdown = snapshotText === null || snapshotText === undefined
  const missingJson = snapshotJsonText === null || snapshotJsonText === undefined
  if (snapshotsEnabled === false) {
    if (lines.length === 0) {
      results.push(
        skippedResult(
          'telemetry-file',
          `${eventsPath ?? 'events.jsonl'} has no telemetry yet — load a skill and re-run`,
        ),
      )
    } else {
      results.push(result('telemetry-file', true, `${eventsPath}: ${lines.length} record(s) ${JSON.stringify(counts)}`))
    }
    results.push(
      skippedResult('snapshot-markdown', 'snapshots disabled (reportOnTurnEnd=false)'),
      skippedResult('snapshot-json', 'snapshots disabled (reportOnTurnEnd=false)'),
    )
    return results
  }
  if (lines.length === 0 && missingMarkdown && missingJson) {
    // A profile that has never recorded a turn has no store files at all.
    // Nothing is wrong yet: report every store check as SKIP.
    results.push(
      skippedResult('telemetry-file', `${eventsPath ?? 'events.jsonl'} has no telemetry yet — load a skill and re-run`),
      skippedResult(
        'snapshot-markdown',
        `${snapshotMarkdownPath ?? 'reports/latest.md'} has no snapshot yet — load a skill and re-run`,
      ),
      skippedResult(
        'snapshot-json',
        `${snapshotJsonPath ?? 'reports/latest.json'} has no snapshot yet — load a skill and re-run`,
      ),
    )
    return results
  }
  if (lines.length === 0) {
    results.push(
      skippedResult('telemetry-file', `${eventsPath ?? 'events.jsonl'} has no telemetry yet — load a skill and re-run`),
    )
  } else {
    results.push(result('telemetry-file', true, `${eventsPath}: ${lines.length} record(s) ${JSON.stringify(counts)}`))
  }
  results.push(
    result(
      'snapshot-markdown',
      typeof snapshotText === 'string' && snapshotText.includes('Skill execution report'),
      typeof snapshotText === 'string'
        ? `${snapshotMarkdownPath} (${snapshotText.length} bytes)`
        : `${snapshotMarkdownPath} missing`,
    ),
  )
  let parsed: Json = null
  try {
    parsed = typeof snapshotJsonText === 'string' ? JSON.parse(snapshotJsonText) : null
  } catch {
    parsed = null
  }
  results.push(
    result(
      'snapshot-json',
      parsed !== null,
      parsed === null
        ? `${snapshotJsonPath} missing or invalid`
        : `${snapshotJsonPath} has ${(parsed.skills || []).length} skill(s)`,
    ),
  )
  if (parsed) {
    const problem = snapshotGenerationProblem(parsed)
    const modern = ['scoring', 'ranking', 'runs', 'mcpServers'].filter((key) => key in parsed)
    results.push(result('snapshot-generation', problem === null, problem ?? `snapshot carries ${modern.join(', ')}`))
  }
  return results
}

/** Compose the whole acceptance run over injected IO so it stays testable. */
export async function runAcceptance({
  baseUrl,
  fetchReport,
  fetchVersioned,
  fetchConfigPage,
  fetchSettingsApi,
  readFiles,
}: {
  baseUrl?: string | null
  fetchReport?: () => Promise<Json>
  fetchVersioned?: () => Promise<Json>
  fetchConfigPage?: () => Promise<string>
  fetchSettingsApi?: () => Promise<Json>
  readFiles?: () => Promise<Parameters<typeof checkFileState>[0]>
}) {
  const results: CheckResult[] = []
  let canonical: Json = null
  let snapshotsEnabled: boolean | undefined
  if (typeof fetchReport === 'function') {
    try {
      canonical = await fetchReport()
      results.push(...checkReportPayload(canonical))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const entry = result('report-fetch', false, message)
      if (isUnreachable(error) || /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(message)) {
        entry.unreachable = true
      }
      results.push(entry)
    }
  }
  if (typeof fetchVersioned === 'function') {
    try {
      const versioned = await fetchVersioned()
      const bothObjects = Boolean(
        canonical && versioned && typeof canonical === 'object' && typeof versioned === 'object',
      )
      const shape = bothObjects ? compareReportGeneration(versioned, canonical) : { same: true, detail: '' }
      const sameLoads =
        canonical && versioned && canonical.totals
          ? canonical.totals.invocations === versioned.totals?.invocations
          : Boolean(versioned && 'scoring' in versioned)
      const same = Boolean(sameLoads && shape.same)
      results.push(
        result(
          'versioned-route',
          same,
          same
            ? 'the versioned data route answers with the same report'
            : bothObjects && !shape.same
              ? `versioned data route answers with a different generation (${shape.detail})`
              : 'versioned data route answers with a different generation',
        ),
      )
      results.push(...checkVersionedPayload(versioned, canonical))
      if (typeof fetchSettingsApi === 'function') {
        try {
          const settings = await fetchSettingsApi()
          results.push(checkSettingsApi(settings))
          if (
            settings &&
            typeof settings === 'object' &&
            settings.values &&
            typeof settings.values === 'object' &&
            settings.values.reportOnTurnEnd === false
          ) {
            snapshotsEnabled = false
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const entry = result('settings-api', false, message)
          if (isUnreachable(error) || /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|AbortError/i.test(message)) {
            entry.unreachable = true
          }
          results.push(entry)
        }
      }
      if (typeof fetchConfigPage === 'function') {
        try {
          results.push(checkConfigPage(await fetchConfigPage()))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const entry = result('config-page', false, message)
          if (isUnreachable(error) || /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|AbortError/i.test(message)) {
            entry.unreachable = true
          }
          results.push(entry)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const unreachable =
        isUnreachable(error) || /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|AbortError/i.test(message)
      const staleAlias = !unreachable && /(?:\b404\b|not found|route missing|text\/html)/i.test(message)
      const entry = result(
        'versioned-route',
        false,
        staleAlias ? `${message} — the running host predates the versioned alias` : message,
      )
      if (unreachable) entry.unreachable = true
      results.push(entry)
    }
  }
  if (typeof readFiles === 'function') {
    try {
      const files = await readFiles()
      results.push(...checkFileState({ ...files, snapshotsEnabled }))
    } catch (error) {
      results.push(result('files', false, error instanceof Error ? error.message : String(error)))
    }
  }
  results.push(
    result(
      'client-surface',
      true,
      'manual: load a skill in a turn — a result strip should appear under that completed turn (scores, calls/errors, expandable fixes). The popup is opt-in via window.__SEV_ENABLE_POPUP__.',
    ),
  )
  const failed = results.filter((item) => !item.ok)
  const skipped = results.filter((item) => item.skipped)
  const unreachable = results.filter((item) => item.unreachable)
  const nonFileFailures = failed.filter((item) => item.id !== 'files')
  const onlyUnreachable =
    failed.length > 0 && unreachable.length > 0 && nonFileFailures.every((item) => item.unreachable)
  // Only generation-shape failures point at a stale host; a missing data file
  // must not tell the user to restart for nothing.
  const stale = failed.some((item) => {
    if (item.unreachable) return false
    if (['report-shape', 'canonical-route', 'snapshot-generation'].includes(item.id)) return true
    if (item.id === 'versioned-route') {
      return /predates the versioned alias|route missing|text\/html|HTTP 404/i.test(item.detail)
    }
    return item.id === 'report-fetch' && /route missing|text\/html|HTTP 404/i.test(item.detail)
  })
  return {
    baseUrl,
    ok: failed.length === 0,
    results,
    summary:
      failed.length === 0
        ? skipped.length > 0
          ? `PASS (${skipped.length} skipped — no telemetry yet)`
          : 'PASS'
        : onlyUnreachable || unreachable.length === failed.length
          ? `UNREACHABLE (${failed.length}) — ${UNREACHABLE_HINT}`
          : stale
            ? `FAIL (${failed.length}) — ${STALE_HINT}`
            : `FAIL (${failed.length}) — check the failed rows above`,
  }
}

/**
 * In-process acceptance: runs from inside the host (a slash command), so it
 * needs no HTTP hop. It reuses the report shape checks and adds the pieces only
 * the host can read directly: plugin version, run intervals, file generation.
 */
export function checkInProcessReport(
  report: Json,
  options: { version?: unknown; files?: Parameters<typeof checkFileState>[0] | null } = {},
) {
  const results: CheckResult[] = []
  results.push(result('plugin-version', true, String(options.version ?? 'unknown')))
  results.push(...checkReportPayload(report))
  const runs = Array.isArray(report?.runs) ? report.runs : []
  const runsWithCi = runs.filter((run: Json) => run && run.score && run.score.ci)
  if (runs.length === 0) {
    results.push(result('run-ci', true, 'no runs yet'))
  } else if (runsWithCi.length > 0) {
    results.push(result('run-ci', true, `${runsWithCi.length}/${runs.length} run(s) carry an interval`))
  } else {
    const reason = ciUnavailableReason(report, runs)
    results.push(
      reason
        ? skippedResult('run-ci', `0/${runs.length} run(s) carry an interval — ${reason}`)
        : result('run-ci', false, `0/${runs.length} run(s) carry an interval`),
    )
  }
  const files = options.files
  if (files) results.push(...checkFileState(files))
  results.push(
    result(
      'client-surface',
      true,
      'manual: load a skill in a turn — the result strip renders under that completed turn',
    ),
  )
  const failed = results.filter((item) => !item.ok)
  const skipped = results.filter((item) => item.skipped)
  return {
    ok: failed.length === 0,
    results,
    summary:
      failed.length === 0
        ? skipped.length > 0
          ? `PASS (${skipped.length} skipped — no telemetry yet)`
          : 'PASS'
        : `FAIL (${failed.length})`,
  }
}

/** The settings API backs the native plugin-config page. */
export function checkSettingsApi(payload: Json): CheckResult {
  const fields = Array.isArray(payload?.fields) ? payload.fields : []
  const values = payload && typeof payload.values === 'object' ? payload.values : null
  const ok = fields.length > 0 && values !== null && fields.some((field: Json) => field.key === 'weights.static')
  return result(
    'settings-api',
    ok,
    ok
      ? `${fields.length} field(s) served, weights.static=${values['weights.static']}`
      : 'settings API did not return fields/values',
  )
}

/** The settings page must exist, or the board cannot be configured from the browser. */
export function checkConfigPage(html: unknown): CheckResult {
  const required = ['name="weights.static"', 'name="minSamples"', 'name="adviceNoiseFloor"']
  const missing = required.filter((needle) => !String(html ?? '').includes(needle))
  return result(
    'config-page',
    missing.length === 0,
    missing.length === 0 ? 'settings page serves every core field' : `settings page is missing: ${missing.join(', ')}`,
  )
}

/**
 * Checks that can only run against the versioned route: it is the one a hot
 * reload can always reclaim, so it is the honest signal of "current generation".
 */
export function checkVersionedPayload(versioned: Json, canonical: Json): CheckResult[] {
  const results: CheckResult[] = []
  const skills = Array.isArray(versioned?.skills) ? versioned.skills : []
  const tokenAware = skills.some((entry: Json) => entry && entry.stats && 'tokensPerLoad' in entry.stats)
  results.push(
    result(
      'token-accounting',
      skills.length === 0 || tokenAware,
      skills.length === 0
        ? 'no scored skills to inspect'
        : tokenAware
          ? 'skill stats carry tokensPerLoad (1.2.0+)'
          : 'skill stats have no token fields — older generation',
    ),
  )
  const shape = compareReportGeneration(versioned, canonical)
  results.push(
    result(
      'canonical-route',
      shape.same,
      shape.same
        ? 'canonical and versioned routes agree'
        : `canonical route still answers from an older handler (the versioned route is current; a restart fixes the canonical one) — ${shape.detail}`,
    ),
  )
  return results
}

const BRIDGE_MAX_AGE_MS = 24 * 60 * 60 * 1000
const INACTIVE_BRIDGE_STATES = new Set(['idle', 'inactive', 'stopped', 'disconnected', 'offline', 'error', 'failed'])

function bridgeTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function bridgeUsable(bridge: Json): boolean {
  if (!bridge || typeof bridge !== 'object') return false
  const state = typeof bridge.state === 'string' ? bridge.state.toLowerCase() : ''
  if (state && INACTIVE_BRIDGE_STATES.has(state)) return false
  if (bridge.at !== undefined && bridge.at !== null) {
    const at = bridgeTimestamp(bridge.at)
    if (at === null) return false
    if (Date.now() - at > BRIDGE_MAX_AGE_MS) return false
  }
  return true
}

/** Pick the base URL: explicit argument, environment, then a fresh live relay bridge record. */
export function pickBaseUrl(
  explicit: unknown,
  envUrl: unknown,
  bridge: Json,
): { baseUrl: string | null; source: 'argument' | 'DSH_WEB_URL' | 'relay-bridge' | 'none' } {
  const clean = (value: unknown) =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim().replace(/\/$/, '') : null
  const fromArg = clean(explicit)
  if (fromArg) return { baseUrl: fromArg, source: 'argument' }
  const fromEnv = clean(envUrl)
  if (fromEnv) return { baseUrl: fromEnv, source: 'DSH_WEB_URL' }
  if (bridgeUsable(bridge)) {
    const upstream = clean(bridge.upstream)
    if (upstream) return { baseUrl: upstream, source: 'relay-bridge' }
  }
  return { baseUrl: null, source: 'none' }
}
