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
      if (flagsWithValues.includes(name)) {
        const value = arg.slice(name.length + 1)
        if (!value) throw new Error(`${name} requires a value`)
        values[name] = value
      }
      continue
    }
    if (flagsWithValues.includes(arg)) {
      const value = args[i + 1]
      if (value === undefined || String(value).length === 0 || String(value).startsWith('--')) {
        throw new Error(`${arg} requires a value`)
      }
      values[arg] = String(value)
      i += 1
      continue
    }
    if (arg.startsWith('--')) {
      if (arg === '--release' || arg === '--help' || arg === '-h') continue
      throw new Error(`unknown flag: ${arg}`)
    }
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

interface StoredCookie {
  name: string
  value: string
  path: string
  secure: boolean
  expiresAt: number | null
}

const sessionCookies = new Map<string, StoredCookie[]>()

function defaultCookiePath(handshakePath: string): string {
  if (!handshakePath.startsWith('/')) return '/'
  const index = handshakePath.lastIndexOf('/')
  if (index <= 0) return '/'
  return handshakePath.slice(0, index)
}

function parseSetCookies(headers: Headers, handshakePath: string, now = Date.now()): StoredCookie[] {
  const rawCookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [headers.get('set-cookie')].filter((item): item is string => Boolean(item))
  const byKey = new Map<string, StoredCookie>()
  for (const raw of rawCookies) {
    const parts = String(raw).split(';')
    const pair = (parts.shift() ?? '').trim()
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!name) continue
    let pathAttr: string | null = null
    let secure = false
    let maxAge: number | null = null
    let expiresHeader: number | null = null
    for (const attr of parts) {
      const trimmed = attr.trim()
      if (!trimmed) continue
      const attrEq = trimmed.indexOf('=')
      const key = (attrEq === -1 ? trimmed : trimmed.slice(0, attrEq)).trim().toLowerCase()
      const val = attrEq === -1 ? '' : trimmed.slice(attrEq + 1).trim()
      if (key === 'path' && val.startsWith('/')) pathAttr = val
      else if (key === 'secure') secure = true
      else if (key === 'max-age') {
        if (/^-?\d+$/.test(val)) maxAge = Number(val)
      } else if (key === 'expires') {
        const parsed = Date.parse(val)
        if (Number.isFinite(parsed)) expiresHeader = parsed
      }
    }
    const cookiePath = pathAttr ?? defaultCookiePath(handshakePath)
    const mapKey = `${name}\u0000${cookiePath}`
    let expiresAt: number | null = null
    if (maxAge !== null) expiresAt = now + maxAge * 1000
    else if (expiresHeader !== null) expiresAt = expiresHeader
    if (expiresAt !== null && expiresAt <= now) {
      byKey.delete(mapKey)
      continue
    }
    byKey.set(mapKey, {
      name,
      value,
      path: cookiePath,
      secure,
      expiresAt,
    })
  }
  return [...byKey.values()]
}

function cookiePathMatches(cookiePath: string, requestPath: string): boolean {
  if (cookiePath === '/') return requestPath.startsWith('/')
  if (requestPath === cookiePath) return true
  return requestPath.startsWith(cookiePath.endsWith('/') ? cookiePath : cookiePath + '/')
}

function cookieHeaderFor(cookies: readonly StoredCookie[], target: URL, now = Date.now()): string | null {
  const matching = cookies.filter((cookie) => {
    if (cookie.expiresAt !== null && cookie.expiresAt <= now) return false
    if (cookie.secure && target.protocol !== 'https:') return false
    return cookiePathMatches(cookie.path, target.pathname)
  })
  if (matching.length === 0) return null
  return matching.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
}

async function authCookieFor(
  base: string,
  timeoutMs: number,
  targetPath = '/',
): Promise<{ cleanBase: string; cookie: string | null }> {
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return { cleanBase: base, cookie: null }
  }
  const cleanBase = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`
  const token = parsed.searchParams.get('token') || process.env.DSH_WEB_TOKEN || ''
  const cacheKey = `${cleanBase}|${token}`
  let target: URL | null
  try {
    target = new URL(cleanBase + targetPath)
  } catch {
    target = null
  }
  const existing = sessionCookies.get(cacheKey)
  if (existing) {
    const header = target ? cookieHeaderFor(existing, target) : null
    if (header) return { cleanBase, cookie: header }
    const now = Date.now()
    const live = existing.some((cookie) => cookie.expiresAt === null || cookie.expiresAt > now)
    if (live) return { cleanBase, cookie: null }
    sessionCookies.delete(cacheKey)
  }
  if (!token) return { cleanBase, cookie: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const handshakeUrl = `${cleanBase}/?token=${encodeURIComponent(token)}`
    const response = await fetch(handshakeUrl, { redirect: 'manual', signal: controller.signal })
    let handshakePath = '/'
    try {
      handshakePath = new URL(handshakeUrl).pathname
    } catch {
      handshakePath = '/'
    }
    const cookies = parseSetCookies(response.headers, handshakePath)
    if (cookies.length > 0) {
      sessionCookies.set(cacheKey, cookies)
      return { cleanBase, cookie: target ? cookieHeaderFor(cookies, target) : null }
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
  const { cleanBase, cookie } = await authCookieFor(base, timeoutMs, pathname)
  const url = cleanBase + pathname
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = cookie ? { cookie } : {}
    let response: Response
    let body: string
    try {
      response = await fetch(url, { headers, signal: controller.signal })
      body = await response.text()
    } catch (cause) {
      const raw = cause as { code?: unknown; message?: unknown; name?: unknown } | null
      const detail = sanitizeErrorText(
        raw && typeof raw.code === 'string' && raw.code
          ? raw.code
          : raw && typeof raw.message === 'string'
            ? raw.message
            : 'fetch failed',
      )
      const invalidUrl = /Failed to parse URL|Invalid URL/i.test(detail)
      const message = invalidUrl
        ? `invalid URL ${sanitizeErrorText(url)} (${detail})`
        : `${sanitizeErrorText(url)} is unreachable (${detail})`
      const error = new Error(message) as Error & { unreachable?: boolean }
      if (!invalidUrl) error.unreachable = true
      throw error
    }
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

export function isUnreachableError(error: unknown): boolean {
  if (error && typeof error === 'object' && (error as { unreachable?: unknown }).unreachable === true) return true
  const message = sanitizeErrorText(error instanceof Error ? error.message : String(error))
  return /is unreachable|fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|network timeout/i.test(message)
}

export function wrapFetchError(url: string, raw: unknown): Error {
  const failure = raw as { unreachable?: unknown; code?: string; message?: unknown } | null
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
  const detail = sanitizeErrorText(
    failure && typeof failure.code === 'string' && failure.code ? failure.code : message || 'fetch failed',
  )
  const error = new Error(`${sanitizeErrorText(url)} is unreachable (${detail})`) as Error & { unreachable?: boolean }
  error.unreachable = true
  return error
}

export function parseJsonResponse(label: string, body: string): Json {
  try {
    return JSON.parse(body)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`${label} → invalid JSON (${sanitizeErrorText(message)})`, { cause })
  }
}

/** GET JSON with optional 404 fallback pathname and normalized error messages. */
export async function httpGetJson(
  base: string,
  pathname: string,
  { fallbackPathname, timeoutMs }: { fallbackPathname?: string; timeoutMs?: number } = {},
): Promise<Json> {
  const tryOne = async (targetPath: string) => {
    const url = `${displayBaseUrl(base)}${targetPath}`
    const { body } = await httpGet(base, targetPath, { expectType: 'application/json', timeoutMs })
    return parseJsonResponse(url, body)
  }
  try {
    return await tryOne(pathname)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (fallbackPathname && message.includes('→ HTTP 404')) {
      try {
        return await tryOne(fallbackPathname)
      } catch (fallbackCause) {
        throw wrapFetchError(`${displayBaseUrl(base)}${fallbackPathname}`, fallbackCause)
      }
    }
    throw wrapFetchError(`${displayBaseUrl(base)}${pathname}`, cause)
  }
}
