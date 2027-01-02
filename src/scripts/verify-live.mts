#!/usr/bin/env node
/**
 * One-command live verification after a restart.
 *
 * The acceptance script answers "is this generation live"; this script answers
 * "can the user actually see and change the product": versioned JSON, settings
 * API, board sections, per-turn boards, and the two native entry points that
 * only the client half can provide (those are reported as manual checks because
 * a CLI cannot inspect the browser's slot tree).
 */
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  dashboardBase,
  displayBaseUrl,
  expectedVersion,
  httpGet,
  readPackageManifest,
  resolveBaseUrl,
  sanitizeErrorText,
} from './lib.mts'
import {
  UNREACHABLE_HINT,
  compareReportGeneration,
  snapshotFreshnessProblem,
  snapshotGenerationProblem,
} from '../lib/accept.ts'
import type { Json } from '../lib/types.ts'

const manifest = await readPackageManifest()
const version = expectedVersion(manifest.version)

const resolved = await resolveBaseUrl(process.argv[2])
if (!resolved.baseUrl) {
  console.log('dsh-skill-eval verify: no base URL; pass http://127.0.0.1:<port> or export DSH_WEB_URL')
  process.exit(1)
}
const base = resolved.baseUrl
const dashboard = dashboardBase()
// Hot reload keeps the canonical page route in older hands; the versioned
// alias always belongs to the generation that just started.
const boardPath = `${dashboard}/board/${version}`
const configPath = `${boardPath}/config`
const rows: Array<{
  id: string
  ok: boolean
  detail: string
  manual: boolean
  skipped?: boolean
  unreachable?: boolean
}> = []
const add = (
  id: string,
  ok: boolean,
  detail: string,
  options: { manual?: boolean; skipped?: boolean; unreachable?: boolean } = {},
) =>
  rows.push({
    id,
    ok,
    detail,
    manual: options.manual === true,
    skipped: options.skipped === true,
    unreachable: options.unreachable === true,
  })

function errorDetail(error: unknown): string {
  return sanitizeErrorText(error instanceof Error ? error.message : String(error))
}

function unreachableError(error: unknown): boolean {
  if (error && typeof error === 'object' && (error as { unreachable?: unknown }).unreachable === true) return true
  return /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|network timeout/i.test(errorDetail(error))
}

const get = (pathname: string, expectType: string) => httpGet(base, pathname, { expectType })

// 1. the generation alias and the JSON contract
let report: Json = null
let settingsValues: Json = null
let hostUnreachable = false
try {
  const { body } = await get(`${dashboard}/data/${version}`, 'application/json')
  report = JSON.parse(body)
  const keys = ['scoring', 'skills', 'totals', 'turnLoads', 'edits', 'validity', 'mcpServers', 'runs']
  const missing = keys.filter((key) => !(key in report))
  add(
    'versioned-json',
    missing.length === 0,
    missing.length === 0 ? `data/${version} → JSON with ${keys.length} keys` : `missing ${missing.join(', ')}`,
  )
} catch (error) {
  const unreachable = unreachableError(error)
  if (unreachable) hostUnreachable = true
  add('versioned-json', false, errorDetail(error), { unreachable })
}

// 2. settings API: fields + effective values
try {
  const { body } = await get(`${dashboard}/settings/${version}`, 'application/json')
  const payload = JSON.parse(body)
  settingsValues = payload?.values ?? null
  const fields = Array.isArray(payload.fields) ? payload.fields.length : 0
  const hasWeights = payload.values && typeof payload.values['weights.static'] !== 'undefined'
  add(
    'settings-api',
    fields > 0 && Boolean(hasWeights),
    `${fields} field(s), weights.static=${payload.values?.['weights.static']}`,
  )
} catch (error) {
  add('settings-api', false, errorDetail(error), { unreachable: unreachableError(error) })
}

// 3. the board HTML carries the reporting sections
try {
  let body
  try {
    body = (await get(boardPath, 'text/html')).body
  } catch {
    body = (await get(dashboard, 'text/html')).body
  }
  const sections = ['Next steps', 'What the evidence supports', 'Screened edits', 'config'].filter((needle) =>
    body.includes(needle),
  )
  add('board-sections', sections.length >= 3, `found ${sections.length}/4: ${sections.join(', ')}`)
} catch (error) {
  add('board-sections', false, errorDetail(error), { unreachable: unreachableError(error) })
}

// 4. the settings page renders the fields
try {
  let body
  try {
    body = (await get(configPath, 'text/html')).body
  } catch {
    body = (await get(`${dashboard}/config`, 'text/html')).body
  }
  const fields = ['weights.static', 'thresholds.excellent', 'tokenBudgetPerLoad', 'adviceNoiseFloor'].filter((key) =>
    body.includes(`name="${key}"`),
  )
  add('config-page', fields.length === 4, `found ${fields.length}/4 field(s)`)
} catch (error) {
  add('config-page', false, errorDetail(error), { unreachable: unreachableError(error) })
}

// 5. per-turn boards on disk (only meaningful when the generation is live)
try {
  const dir = report?.dataDir
  if (!dir) throw new Error('report has no dataDir (versioned route is not live yet)')
  const reportsDir = path.join(dir, 'reports')
  let turns: string[] = []
  try {
    turns = (await readdir(path.join(reportsDir, 'turns'))).filter((name) => name.endsWith('.json'))
  } catch {
    turns = []
  }
  if (turns.length === 0) {
    add('turn-boards', true, 'no turn boards yet — load a skill, finish the turn, then re-run', { skipped: true })
  } else {
    add('turn-boards', true, `${turns.length} board(s), newest ${turns.sort().at(-1)}`)
  }
} catch (error) {
  add('turn-boards', false, errorDetail(error), { unreachable: hostUnreachable || unreachableError(error) })
}

// 6. the report contract itself: both aliases agree and the numbers are sane
try {
  const canonical = JSON.parse((await get(`${dashboard}/data`, 'application/json')).body)
  const versioned = JSON.parse((await get(`${dashboard}/data/${version}`, 'application/json')).body)
  const sameLoads = canonical.totals?.invocations === versioned.totals?.invocations
  const comparison = compareReportGeneration(versioned, canonical)
  const sameShape = comparison.same
  const percent = Object.values(versioned.scoring?.weightsPercent ?? {}) as number[]
  const sum = percent.reduce((a, b) => a + b, 0)
  const withCi = (versioned.skills ?? []).filter((skill: Json) => skill.score?.ci).length
  const scored = (versioned.skills ?? []).length
  const ok = sameLoads && sameShape && percent.length === 4 && sum === 100
  add(
    'report-contract',
    ok,
    `canonical=versioned:${sameLoads}, shape:${sameShape}, weights sum ${sum}, ${withCi}/${scored} skill(s) with a 95% interval`,
  )
} catch (error) {
  add('report-contract', false, errorDetail(error), { unreachable: hostUnreachable || unreachableError(error) })
}

// 7. snapshots on disk for the data dir the host reports
if (settingsValues && settingsValues.reportOnTurnEnd === false) {
  add('latest-snapshot', true, 'snapshots disabled (reportOnTurnEnd=false)', { skipped: true })
} else if (!report) {
  add('latest-snapshot', true, 'skipped because versioned report was unavailable', {
    skipped: true,
    unreachable: hostUnreachable,
  })
} else {
  const snapshotPath = path.join(report.dataDir ?? '/nonexistent', 'reports', 'latest.json')
  let raw: string | null = null
  let readError: unknown = null
  try {
    raw = await readFile(snapshotPath, 'utf8')
  } catch (error) {
    readError = error
  }
  if (raw === null) {
    const missingFile = Boolean(
      readError && typeof readError === 'object' && (readError as NodeJS.ErrnoException).code === 'ENOENT',
    )
    const skills = Array.isArray(report?.skills) ? report.skills : []
    const invocations = Number(report?.totals?.invocations ?? 0)
    if (missingFile && skills.length === 0 && invocations === 0) {
      add('latest-snapshot', true, 'no snapshot yet — load a skill and re-run', { skipped: true })
    } else {
      add('latest-snapshot', false, missingFile ? `${snapshotPath} missing` : errorDetail(readError))
    }
  } else {
    try {
      const snapshot = JSON.parse(raw)
      const generation = snapshotGenerationProblem(snapshot)
      if (generation) {
        add('latest-snapshot', false, `${snapshotPath}: ${generation}`)
      } else {
        const freshness = snapshotFreshnessProblem(snapshot, report)
        if (freshness) {
          add('latest-snapshot', false, `${snapshotPath}: ${freshness}`)
        } else {
          add(
            'latest-snapshot',
            true,
            `${snapshotPath}: ${(snapshot.skills ?? []).length} skill(s), ${(snapshot.runs ?? []).length} run(s)`,
          )
        }
      }
    } catch (error) {
      add('latest-snapshot', false, `${snapshotPath}: ${errorDetail(error)}`)
    }
  }
}

// manual checks the CLI cannot perform
add(
  'manual:native-seats',
  true,
  'open the sidebar Skill eval panel icon (board) and Settings → Plugins → dsh-skill-eval (bundle config)',
  { manual: true },
)
add('manual:turn-strip', true, 'load a skill in a turn; its result strip shows score, next fix and edit history', {
  manual: true,
})

const failed = rows.filter((row) => !row.ok && !row.manual)
const unreachable = failed.filter((row) => row.unreachable)
const onlyUnreachable = failed.length > 0 && unreachable.length > 0 && failed.every((row) => row.unreachable === true)
console.log(`dsh-skill-eval verify — ${displayBaseUrl(base)} (version ${version})`)
for (const row of rows) {
  const state = row.manual ? 'INFO' : row.skipped ? 'SKIP' : row.ok ? 'PASS' : 'FAIL'
  console.log(`  [${state}] ${row.id.padEnd(18)} ${row.detail}`)
}
console.log('')
if (failed.length > 0) {
  if (onlyUnreachable) {
    console.log(`UNREACHABLE (${failed.length}) — ${UNREACHABLE_HINT}`)
  } else {
    const stale = failed.some((row) =>
      /text\/html|HTTP 404|route missing|older plugin generation|shape:false|predates the current boards/i.test(
        row.detail,
      ),
    )
    console.log(
      `FAIL (${failed.length}) — ${stale ? 'restart DeepSeek Harness if versioned-json reports text/html.' : 'check the failed rows above.'}`,
    )
  }
  process.exit(1)
}
const checks = rows.filter((row) => !row.manual).length
const skipped = rows.filter((row) => row.skipped).length
const manual = rows.filter((row) => row.manual).length
console.log(
  `PASS — the running host serves this generation and the product surfaces are reachable (${checks} check(s)${skipped > 0 ? `, ${skipped} skipped` : ''}, ${manual} manual).`,
)
