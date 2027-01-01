/** Shared plumbing for the terminal check scripts (accept / verify). */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { pickBaseUrl } from '../lib/accept.ts'
import type { Json } from '../lib/types.ts'

/** Read the package manifest from either a source checkout (src/scripts) or the built scripts dir. */
export async function readPackageManifest(): Promise<Json> {
  const candidates = [new URL('../package.json', import.meta.url), new URL('../../package.json', import.meta.url)]
  let lastError: unknown = null
  for (const candidate of candidates) {
    try {
      return JSON.parse(await readFile(candidate, 'utf8'))
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('could not read package.json')
}

/** The relay bridge the desktop app writes; missing/unreadable means "none". */
export async function readBridge(): Promise<Json> {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  try {
    return JSON.parse(await readFile(path.join(home, 'remote-web-ui-relay-bridge.json'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * Parse CLI arguments for the terminal checks: flags that take a value must
 * consume their value instead of leaking it into the positional base URL.
 * Returns { baseArg, values } where values is keyed by the flag name.
 */
export function parseCliArgs(
  argv: unknown,
  flagsWithValues = ['--data-dir'],
): { baseArg: string | null; values: Record<string, string> } {
  const args: unknown[] = Array.isArray(argv) ? argv : []
  let baseArg: string | null = null
  const values: Record<string, string> = {}
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i])
    if (arg === '--') {
      const next = args[i + 1]
      if (next !== undefined && baseArg === null) baseArg = String(next)
      break
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const name = arg.slice(0, arg.indexOf('='))
      if (flagsWithValues.includes(name)) values[name] = arg.slice(name.length + 1)
      continue
    }
    if (flagsWithValues.includes(arg)) {
      const value = args[i + 1]
      if (value !== undefined) {
        values[arg] = String(value)
        i += 1
      }
      continue
    }
    if (arg.startsWith('--')) continue
    if (baseArg === null) baseArg = arg
  }
  return { baseArg, values }
}

/** Base URL precedence: explicit argument > DSH_WEB_URL > relay bridge. */
export async function resolveBaseUrl(explicit?: unknown) {
  return pickBaseUrl(explicit, process.env.DSH_WEB_URL, await readBridge())
}

/** Dashboard base path (`DSH_SKILL_EVAL_BASE` overrides the default). */
export function dashboardBase(): string {
  return (process.env.DSH_SKILL_EVAL_BASE || '/skill-eval').replace(/\/$/, '')
}

/** Version that the check scripts expect the host to serve. */
export function expectedVersion(fallback: string): string {
  return process.env.DSH_SKILL_EVAL_VERSION || fallback
}

/** Strip query string and hash before printing a base URL (never leak ?token=). */
export function displayBaseUrl(base: string): string {
  try {
    const parsed = new URL(base)
    return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')}`
  } catch {
    return base.replace(/[?#].*$/, '')
  }
}

/** Remove token query values from arbitrary error/diagnostic text. */
export function sanitizeErrorText(text: unknown): string {
  return String(text ?? '').replace(/([?&]token=)[^&#\s)"'<>]*/gi, '$1<redacted>')
}

const sessionCookies = new Map<string, string>()

async function authCookieFor(base: string, timeoutMs: number): Promise<{ cleanBase: string; cookie: string | null }> {
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return { cleanBase: base, cookie: null }
  }
  const cleanBase = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')}`
  const existing = sessionCookies.get(parsed.origin)
  if (existing) return { cleanBase, cookie: existing }
  const token = parsed.searchParams.get('token') || process.env.DSH_WEB_TOKEN || ''
  if (!token) return { cleanBase, cookie: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const handshakeUrl = `${cleanBase}/?token=${encodeURIComponent(token)}`
    const response = await fetch(handshakeUrl, { redirect: 'manual', signal: controller.signal })
    const rawCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter((item): item is string => Boolean(item))
    const cookie = rawCookies
      .map((item) => item.split(';')[0])
      .filter(Boolean)
      .join('; ')
    if (cookie) {
      sessionCookies.set(parsed.origin, cookie)
      return { cleanBase, cookie }
    }
  } catch {
    // fall through without cookie; the subsequent GET will report the HTTP error
  } finally {
    clearTimeout(timer)
  }
  return { cleanBase, cookie: null }
}

/**
 * GET with a timeout and a content-type assertion. Returns `{body, type}` and
 * throws an error whose message names the URL, like the old inline helpers.
 * If `base` carries `?token=...` (DSH 0.4.x auth), exchanges it once for a
 * session cookie and reuses that cookie for the same origin.
 */
export async function httpGet(
  base: string,
  pathname: string,
  { expectType, timeoutMs = 5000 }: { expectType?: string; timeoutMs?: number } = {},
): Promise<{ body: string; type: string }> {
  const { cleanBase, cookie } = await authCookieFor(base, timeoutMs)
  const url = cleanBase + pathname
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = cookie ? { cookie } : {}
    let response: Response
    try {
      response = await fetch(url, { headers, signal: controller.signal })
    } catch (cause) {
      const raw = cause as { code?: unknown; message?: unknown; name?: unknown } | null
      const detail = sanitizeErrorText(
        raw && typeof raw.code === 'string' && raw.code
          ? raw.code
          : raw && typeof raw.message === 'string'
            ? raw.message
            : 'fetch failed',
      )
      const message = `${sanitizeErrorText(url)} is unreachable (${detail})`
      const error = new Error(message) as Error & { unreachable?: boolean }
      if (!/Failed to parse URL|Invalid URL/i.test(detail)) error.unreachable = true
      throw error
    }
    const body = await response.text()
    const type = response.headers.get('content-type') || ''
    if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`)
    if (expectType && type.indexOf(expectType) === -1) {
      throw new Error(`${url} → ${type || 'no content-type'} (expected ${expectType})`)
    }
    return { body, type }
  } finally {
    clearTimeout(timer)
  }
}
