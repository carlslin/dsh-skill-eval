/**
 * HTTP plumbing for the web dashboard, the JSON data route, and the settings
 * routes. Stateless helpers live here so `src/index.ts` only wires them to the
 * analyzer/config; nothing in this module touches settings domain rules.
 */
import type { Host, Json } from './types.ts'

export function statusOf(error: unknown): unknown {
  return error && typeof error === 'object' ? (error as { statusCode?: unknown }).statusCode : undefined
}

/** Validate the dashboard base path; fall back loudly on operator typos. */
export function normalizeBasePath(
  raw: unknown,
  fallback = '/skill-eval',
  onWarn: (message: string) => void = () => {},
): string {
  let base = String(raw || fallback).replace(/\/$/, '')
  if (!base.startsWith('/')) {
    onWarn(`skill-eval dashboardPath must start with '/': ${JSON.stringify(base)} — falling back to ${fallback}`)
    base = fallback
  }
  return base || fallback
}

export function hostnameOf(value: unknown): string {
  try {
    return new URL(String(value).includes('://') ? String(value) : 'http://' + String(value)).hostname.toLowerCase()
  } catch {
    return ''
  }
}

export interface OriginGate {
  rememberOrigin: (webServer: Host) => void
  trustedWrite: (req: Host, options?: { requireHeader?: boolean }) => boolean
  trustedRead: (req: Host) => boolean
}

/**
 * Same-origin fence for plugin routes. Comparing Origin to Host alone does not
 * stop DNS rebinding (both are the attacker's domain after rebinding), so the
 * Host itself must be the server's own origin or a loopback name. Reads carry
 * user correction text, so cross-site reads are rejected too — the panel
 * fetch is same-origin and unaffected.
 */
export function createOriginGate(): OriginGate {
  let serverOrigin: string | null = null
  const allowedWriteHosts = () => {
    const hosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
    const own = serverOrigin ? hostnameOf(serverOrigin) : ''
    if (own) hosts.add(own)
    // Non-loopback reverse-proxy deployments can opt into their public host
    // names without weakening the default DNS-rebinding fence.
    for (const raw of String(process.env.DSH_SKILL_EVAL_ALLOWED_HOSTS ?? '').split(',')) {
      const host = hostnameOf(raw.trim())
      if (host) hosts.add(host)
    }
    return hosts
  }
  return {
    rememberOrigin(webServer: Host) {
      try {
        const value = webServer.getOrigin()
        if (typeof value === 'string' && value) serverOrigin = value
      } catch {
        // keep the loopback fallback
      }
    },
    trustedWrite(req: Host, { requireHeader = false }: { requireHeader?: boolean } = {}) {
      const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
      if (site === 'cross-site') return false
      const host = String(req.headers?.['host'] ?? '')
      if (!allowedWriteHosts().has(hostnameOf(host))) return false
      const origin = req.headers?.origin
      if (origin) {
        try {
          const parsed = new URL(origin)
          if (parsed.host !== host) return false
        } catch {
          return false
        }
      }
      if (requireHeader && req.headers?.['x-skill-eval-config'] !== '1') return false
      return true
    },
    trustedRead(req: Host): boolean {
      const site = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase()
      if (site === 'cross-site') return false
      // A browser request always carries Host; reject a rebound attacker domain
      // there just like trustedWrite does. Header-less helper calls stay allowed.
      const host = req.headers?.['host']
      if (host !== undefined && host !== null && !allowedWriteHosts().has(hostnameOf(host))) return false
      return true
    },
  }
}

export function bodyTooLarge(): Error & { statusCode: number } {
  return Object.assign(new Error('request body too large'), { statusCode: 413 })
}

/** Bounded body reader (64 KB default); rejects oversized streams mid-flight. */
export function readBody(req: Host, limit = 64 * 1024): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const declared = Number(req.headers?.['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(bodyTooLarge())
      return
    }
    let body = ''
    let size = 0
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
      if (typeof req.resume === 'function') req.resume()
    }
    if (typeof req.setEncoding === 'function') req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      if (settled) return
      size += Buffer.byteLength(chunk)
      if (size > limit) {
        fail(bodyTooLarge())
        return
      }
      body += chunk
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(body)
    })
    req.on('error', (error: unknown) => fail(error))
  })
}

/** Read `?lang=` from a raw request URL without needing an origin. */
export function requestLang(req: Host): string | null {
  const raw = typeof req?.url === 'string' ? req.url : ''
  const index = raw.indexOf('?')
  if (index === -1) return null
  try {
    return new URLSearchParams(raw.slice(index + 1)).get('lang')
  } catch {
    return null
  }
}

/** Parse `?sinceDays=N` (0 < N <= 3650) into an epoch-ms lower bound. */
export function parseSinceDays(req: Host, now = Date.now()): number | undefined {
  try {
    const rawUrl = typeof req?.url === 'string' ? req.url : ''
    const qIndex = rawUrl.indexOf('?')
    if (qIndex === -1) return undefined
    const days = Number(new URLSearchParams(rawUrl.slice(qIndex + 1)).get('sinceDays'))
    if (Number.isFinite(days) && days > 0 && days <= 3650) return now - days * 86_400_000
  } catch {
    // ignore malformed query strings
  }
  return undefined
}

/** Parse a settings-route body: JSON first, urlencoded form as fallback. */
export async function readJsonBody(req: Host, read: (req: Host) => Promise<string> = readBody): Promise<Json> {
  const raw = await read(req)
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return Object.fromEntries(new URLSearchParams(raw))
  }
}

export interface WebRouteSpec {
  kind: 'exact' | 'prefix'
  path: string
  label: string
  handler: (req: Host, res: Host, webServer: Host) => unknown
}

/** Register exact/prefix routes on Cordis `webServer` with isolated teardown. */
export function registerWebRoutes(
  ctx: Host,
  routes: readonly WebRouteSpec[],
  onRegistered: (routePath: string) => void,
  onWarn: (message: string) => void,
): void {
  for (const route of routes) {
    ctx.inject(['webServer'], (c: Host) => {
      c.effect(() => {
        let dispose: () => void
        try {
          dispose = c.webServer.register({
            kind: route.kind,
            path: route.path,
            handler: (req: Host, res: Host) => route.handler(req, res, c.webServer),
          })
          onRegistered(route.path)
        } catch (error) {
          onWarn(
            `${route.label} ${route.path} not registered: ${error instanceof Error ? error.message : String(error)}`,
          )
          return () => {}
        }
        return () => {
          try {
            dispose()
          } catch {
            // teardown failures must not escape into the host
          }
        }
      }, `skill-eval: ${route.label}`)
    })
  }
}
