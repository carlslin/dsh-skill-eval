#!/usr/bin/env node
/**
 * Post-restart acceptance for dsh-skill-eval.
 *
 *   node scripts/accept.mjs [baseUrl] [--data-dir <dir>]
 *
 * Exit code 0 = every automatic check passed. Checks with nothing to judge yet
 * (no telemetry on a fresh profile) are reported as SKIP, not FAIL. A non-zero
 * exit prints the stale hint only when a generation-shape check failed.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { runAcceptance } from '../lib/accept.ts'
import type { Json } from '../lib/types.ts'
import {
  dashboardBase,
  displayBaseUrl,
  expectedVersion,
  httpGet,
  parseCliArgs,
  readPackageManifest,
  resolveBaseUrl,
  sanitizeErrorText,
} from './lib.mts'

const args = process.argv.slice(2)
const parsedArgs = parseCliArgs(args)
const baseArg = parsedArgs.baseArg
const dataDirOverride = parsedArgs.values['--data-dir'] ? path.resolve(parsedArgs.values['--data-dir']) : null
const resolved = await resolveBaseUrl(baseArg)
const baseUrl = resolved.baseUrl
const manifest = await readPackageManifest()
const currentVersion = expectedVersion(manifest.version)
const version = typeof manifest.version === 'string' ? manifest.version : null

async function findDataDir() {
  if (dataDirOverride) return dataDirOverride
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const root = path.join(home, 'skill-eval')
  let candidates: string[]
  try {
    candidates = await readdir(root)
  } catch {
    return null
  }
  let best: { dir: string; mtimeMs: number } | null = null
  for (const name of candidates) {
    const dir = path.join(root, name)
    try {
      const info = await stat(path.join(dir, 'events.jsonl'))
      if (!best || info.mtimeMs > best.mtimeMs) best = { dir, mtimeMs: info.mtimeMs }
    } catch {
      // no telemetry in this profile yet
    }
  }
  return best ? best.dir : null
}

function unreachable(url: string, raw: unknown) {
  const cause = raw as { code?: string; message?: string } | null | undefined
  const detail = sanitizeErrorText(
    cause && cause.code ? cause.code : cause && cause.message ? cause.message : 'fetch failed',
  )
  const error: Error & { unreachable?: boolean } = new Error(`${sanitizeErrorText(url)} is unreachable (${detail})`)
  error.unreachable = true
  return error
}

function wrapFetchError(url: string, raw: unknown): Error {
  const failure = raw as { unreachable?: unknown; message?: unknown } | null
  const message = sanitizeErrorText(
    raw instanceof Error
      ? raw.message
      : raw && typeof raw === 'object' && typeof failure?.message === 'string'
        ? failure.message
        : String(raw),
  )
  if (message.includes('is unreachable')) {
    const error = new Error(message) as Error & { unreachable?: boolean }
    if (failure?.unreachable === true) error.unreachable = true
    return error
  }
  if (message.includes('→ HTTP') || message.includes('(expected ') || message.includes('invalid JSON')) {
    return new Error(message)
  }
  return unreachable(url, raw)
}

function parseJsonResponse(label: string, body: string): Json {
  try {
    return JSON.parse(body)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`${label} → invalid JSON (${sanitizeErrorText(message)})`, { cause })
  }
}

async function fetchReport(): Promise<Json> {
  if (!baseUrl) throw new Error('no base URL')
  const pathname = `${dashboard}/data`
  const url = `${displayBaseUrl(baseUrl)}${pathname}`
  let body: string
  try {
    body = (await httpGet(baseUrl, pathname, { expectType: 'application/json' })).body
  } catch (cause) {
    throw wrapFetchError(url, cause)
  }
  return parseJsonResponse(url, body)
}

async function fetchVersioned(): Promise<Json> {
  if (!baseUrl) throw new Error('no base URL')
  if (!version) throw new Error('package version is unknown')
  const pathname = `${dashboard}/data/${manifestVersion()}`
  const url = `${displayBaseUrl(baseUrl)}${pathname}`
  let body: string
  try {
    body = (await httpGet(baseUrl, pathname, { expectType: 'application/json' })).body
  } catch (cause) {
    throw wrapFetchError(url, cause)
  }
  return parseJsonResponse(url, body)
}

const dashboard = dashboardBase()

async function fetchConfigPage(): Promise<string> {
  if (!baseUrl) throw new Error('no base URL')
  const versioned = `${dashboard}/board/${manifestVersion()}/config`
  const canonical = `${dashboard}/config`
  try {
    return (await httpGet(baseUrl, versioned, { expectType: 'text/html' })).body
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (message.includes('→ HTTP 404')) {
      try {
        return (await httpGet(baseUrl, canonical, { expectType: 'text/html' })).body
      } catch (fallbackCause) {
        throw wrapFetchError(`${displayBaseUrl(baseUrl)}${canonical}`, fallbackCause)
      }
    }
    throw wrapFetchError(`${displayBaseUrl(baseUrl)}${versioned}`, cause)
  }
}

async function fetchSettingsApi(): Promise<Json> {
  if (!baseUrl) throw new Error('no base URL')
  const versioned = `${dashboard}/settings/${manifestVersion()}`
  const canonical = `${dashboard}/settings`
  try {
    const { body } = await httpGet(baseUrl, versioned, { expectType: 'application/json' })
    try {
      return JSON.parse(body) as Json
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`${displayBaseUrl(baseUrl)}${versioned} → invalid JSON (${sanitizeErrorText(message)})`, {
        cause,
      })
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (message.includes('→ HTTP 404')) {
      try {
        const { body } = await httpGet(baseUrl, canonical, { expectType: 'application/json' })
        try {
          return JSON.parse(body) as Json
        } catch (parseCause) {
          const parseMessage = parseCause instanceof Error ? parseCause.message : String(parseCause)
          throw new Error(
            `${displayBaseUrl(baseUrl)}${canonical} → invalid JSON (${sanitizeErrorText(parseMessage)})`,
            {
              cause: parseCause,
            },
          )
        }
      } catch (fallbackCause) {
        throw wrapFetchError(`${displayBaseUrl(baseUrl)}${canonical}`, fallbackCause)
      }
    }
    throw wrapFetchError(`${displayBaseUrl(baseUrl)}${versioned}`, cause)
  }
}

function manifestVersion() {
  return expectedVersion(currentVersion)
}

async function readFiles() {
  // The served report names the data directory it actually read; prefer it over
  // scanning profiles, which can pick a different profile with a newer mtime.
  let dataDir = dataDirOverride
  if (dataDir) {
    // An explicit --data-dir is a user claim; a typo must fail instead of
    // turning into a silent "no telemetry yet" pass.
    try {
      await stat(dataDir)
    } catch {
      throw new Error(`data directory not found: ${dataDir}`)
    }
  }
  if (!dataDir) {
    try {
      const served = await fetchReport()
      if (served && typeof served.dataDir === 'string' && served.dataDir.length > 0) dataDir = served.dataDir
    } catch {
      // fall back to the profile scan below
    }
  }
  dataDir = dataDir ?? (await findDataDir())
  if (!dataDir) throw new Error('no skill-eval data directory found (has any skill been loaded yet?)')
  const eventsPath = path.join(dataDir, 'events.jsonl')
  const snapshotMarkdownPath = path.join(dataDir, 'reports', 'latest.md')
  const snapshotJsonPath = path.join(dataDir, 'reports', 'latest.json')
  let raw: string | null = null
  try {
    raw = await readFile(eventsPath, 'utf8')
  } catch (error) {
    // A fresh profile has no telemetry file yet; do not turn that into a
    // generation failure. Other read errors still fail the check.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const events: Json[] = []
  if (raw !== null) {
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        events.push(JSON.parse(trimmed))
      } catch {
        // torn write
      }
    }
  }
  const readOptional = async (file: string) => {
    try {
      return await readFile(file, 'utf8')
    } catch {
      return null
    }
  }
  const snapshotText = await readOptional(snapshotMarkdownPath)
  const snapshotJsonText = await readOptional(snapshotJsonPath)
  if (dataDirOverride && raw === null && snapshotText === null && snapshotJsonText === null) {
    throw new Error(`explicit data directory has no skill-eval telemetry or snapshots: ${dataDir}`)
  }
  return {
    eventsPath,
    snapshotMarkdownPath,
    snapshotJsonPath,
    events: raw === null ? null : events,
    snapshotText,
    snapshotJsonText,
  }
}

const report = await runAcceptance({
  baseUrl,
  fetchReport,
  fetchVersioned,
  fetchConfigPage,
  fetchSettingsApi,
  readFiles,
})

if (!baseUrl) {
  console.log('dsh-skill-eval acceptance: no base URL')
  console.log(`  pass one explicitly: node scripts/accept.mjs http://127.0.0.1:<port>`)
  console.log(`  or export DSH_WEB_URL (the GUI port changes on every launch)`)
  process.exit(1)
}

console.log(`dsh-skill-eval acceptance — ${displayBaseUrl(baseUrl)} (from ${resolved.source})`)
for (const item of report.results) {
  const mark = item.skipped ? 'SKIP' : item.ok ? 'PASS' : 'FAIL'
  console.log(`  [${mark}] ${item.id.padEnd(18)} ${item.detail}`)
}
console.log('')
console.log(report.summary)
process.exit(report.ok ? 0 : 1)
