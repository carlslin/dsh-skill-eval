import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import type {
  McpBucket,
  StoredRecord,
  Tokens,
  WindowApprovals,
  WindowContext,
  WindowFeedback,
  WindowModel,
  WindowOutcomes,
} from './types.ts'

function expandHome(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0) return null
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return path.resolve(p)
}

/** Keep this much of events.jsonl before dropping its oldest half. */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/**
 * Create the telemetry directory owner-only. New directories are created
 * 0700; an existing directory keeps whatever mode the user gave it, and the
 * files inside are written 0600 either way.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
}

/** Cheap guard before paying for a parse: is this line an `edit` record? */
function isEditLine(line: string): boolean {
  if (!line.includes('"edit"')) return false
  try {
    return JSON.parse(line).t === 'edit'
  } catch {
    return false
  }
}

/** Write-and-rename atomically using a unique temp file to avoid cross-process collisions. */
export async function writePrivateAtomic(file: string, content: string): Promise<void> {
  const temp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  try {
    await fs.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

const LOCK_STALE_MS = 10_000
const LOCK_HARD_STALE_MS = 60_000
const LOCK_STEAL_STALE_MS = 5_000
const LOCK_TIMEOUT_MS = 15_000

interface LockRecord {
  pid?: number
  token?: string
  at?: number
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

async function readLockRecord(lockFile: string): Promise<LockRecord | null> {
  try {
    const raw = await fs.readFile(lockFile, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as LockRecord) : null
  } catch {
    return null
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
}

interface StoreFileMeta {
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
}

function fileMetaOf(info: {
  ino: number | bigint
  size: number | bigint
  mtimeMs: number | bigint
  ctimeMs: number | bigint
}): StoreFileMeta {
  return {
    ino: Number(info.ino),
    size: Number(info.size),
    mtimeMs: Number(info.mtimeMs),
    ctimeMs: Number(info.ctimeMs),
  }
}

/**
 * Serialize file mutations across processes using an owner-token lockfile, a
 * heartbeat that keeps legitimately slow holders fresh, and a short-lived
 * takeover mutex (`.steal`) that prevents two waiters from deleting a fresh
 * lock acquired by the winner.
 */
export async function withFileLock<T>(lockFile: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now()
  const token = randomUUID()
  const stealFile = `${lockFile}.steal`
  for (;;) {
    try {
      const fh = await fs.open(lockFile, 'wx', 0o600)
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }) + '\n', 'utf8')
      } finally {
        await fh.close()
      }
      break
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
      const info = await fs.stat(lockFile).catch(() => null)
      const ageMs = info ? Date.now() - info.mtimeMs : 0
      if (info && ageMs > LOCK_STALE_MS) {
        const staleRecord = await readLockRecord(lockFile)
        const stalePid = typeof staleRecord?.pid === 'number' ? staleRecord.pid : 0
        const aliveOther = stalePid > 0 && stalePid !== process.pid && isPidAlive(stalePid)
        // Never steal from a live peer process unless it exceeded the hard ceiling.
        if (!aliveOther || ageMs > LOCK_HARD_STALE_MS) {
          let stealHandle: Awaited<ReturnType<typeof fs.open>> | null = null
          try {
            stealHandle = await fs.open(stealFile, 'wx', 0o600)
          } catch (stealErr) {
            if (errorCode(stealErr) === 'EEXIST') {
              const stealInfo = await fs.stat(stealFile).catch(() => null)
              if (stealInfo && Date.now() - stealInfo.mtimeMs > LOCK_STEAL_STALE_MS) {
                await fs.rm(stealFile, { force: true }).catch(() => {})
              }
            } else {
              throw stealErr
            }
          }
          if (stealHandle) {
            await stealHandle.close()
            try {
              const currentInfo = await fs.stat(lockFile).catch(() => null)
              if (currentInfo && Date.now() - currentInfo.mtimeMs > LOCK_STALE_MS) {
                const currentRecord = await readLockRecord(lockFile)
                const sameToken =
                  typeof staleRecord?.token === 'string' &&
                  staleRecord.token.length > 0 &&
                  currentRecord?.token === staleRecord.token
                const sameLegacy =
                  !staleRecord?.token &&
                  !currentRecord?.token &&
                  currentInfo.ino === info.ino &&
                  currentInfo.mtimeMs === info.mtimeMs
                if (sameToken || sameLegacy) {
                  await fs.rm(lockFile, { force: true })
                }
              }
            } finally {
              await fs.rm(stealFile, { force: true }).catch(() => {})
            }
          }
        }
        if (Date.now() - started > LOCK_TIMEOUT_MS)
          throw new Error('events.jsonl is locked by another process', { cause: error })
        await new Promise((resolve) => setTimeout(resolve, 15))
        continue
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS)
        throw new Error('events.jsonl is locked by another process', { cause: error })
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
  }
  const heartbeat = setInterval(
    () => {
      const now = new Date()
      fs.utimes(lockFile, now, now).catch(() => {})
    },
    Math.floor(LOCK_STALE_MS / 3),
  )
  heartbeat.unref?.()
  try {
    return await fn()
  } finally {
    clearInterval(heartbeat)
    const current = await readLockRecord(lockFile)
    if (current?.token === token) {
      await fs.rm(lockFile, { force: true })
    }
  }
}

/**
 * Drop the oldest records once the file outgrows maxBytes. The cut lands on a
 * line boundary so a reader never sees half a record. `edit` records share the
 * same byte budget but are kept first (up to a quarter of the cap): they are
 * the audit ledger the review budget, board ledger and impact view all read.
 * The trimmed file is at most half the cap, so the next appends do not rotate
 * right away. Note: a single record larger than the cap is still kept, so a
 * poison record retriggers rotation on every append — keep per-record caps
 * (samples/corrections truncation) tight upstream.
 */
async function rotateFile(file: string, maxBytes: number): Promise<void> {
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw error
  }
  const keep = Math.max(1, Math.floor(maxBytes / 2))
  const editBudget = Math.floor(maxBytes / 4)
  const lines = raw.split('\n').filter((line) => line.length > 0)
  const chosen = new Set<number>()
  let bytes = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!isEditLine(lines[i])) continue
    const size = Buffer.byteLength(lines[i]) + 1
    if (bytes + size > editBudget) break
    chosen.add(i)
    bytes += size
  }
  let cut = lines.length
  let suffix = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (chosen.has(i)) continue
    const size = Buffer.byteLength(lines[i]) + 1
    if (suffix > 0 && bytes + size > keep) break
    cut = i
    suffix += 1
    bytes += size
  }
  const kept = lines.filter((_, i) => chosen.has(i) || i >= cut)
  await writePrivateAtomic(file, `${kept.join('\n')}\n`)
}

/**
 * Where telemetry lives. Kept OUTSIDE the session log on purpose: the session
 * log is the harness's source of truth and plugins must not append foreign
 * event types to it. Explicit paths must be absolute and may not be the
 * filesystem root; operator config is trusted, but a typo pointing at `/`
 * must fail loudly instead of chmod/chown-ing the machine.
 */
export interface DataProfileContext {
  name?: unknown
  home?: unknown
}

export function resolveDataDir(
  config: { dataDir?: unknown; profile?: DataProfileContext | null } = {},
  profileContext: DataProfileContext | null = null,
): string {
  const explicit = expandHome(config.dataDir) || expandHome(process.env.DSH_SKILL_EVAL_DIR)
  if (explicit) {
    if (explicit === '/' || explicit === '') throw new Error('skill-eval dataDir must not be the filesystem root')
    return explicit
  }
  const context = profileContext ?? (config.profile && typeof config.profile === 'object' ? config.profile : null)
  const contextHome = expandHome(context?.home)
  const contextName = typeof context?.name === 'string' && context.name.length > 0 ? context.name : null
  const home = contextHome || expandHome(process.env.DSH_HOME) || path.join(os.homedir(), '.dsh')
  const profile = contextName || process.env.DSH_PROFILE || 'default'
  return path.join(home, 'skill-eval', profile)
}

/**
 * Append-only JSONL store. Writes are serialized through one promise chain so
 * concurrent tool results cannot interleave partial lines.
 */
export class EventStore {
  dir: string
  file: string
  queue: Promise<void>
  pending: number
  failed: string | null
  maxBytes: number
  privateFile: boolean
  version: number
  onError?: (message: string) => void

  constructor(dir: string, options: { maxBytes?: unknown } = {}) {
    this.dir = dir
    this.file = path.join(dir, 'events.jsonl')
    this.queue = Promise.resolve()
    this.pending = 0
    this.failed = null
    const cap = Number(options.maxBytes)
    this.maxBytes = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : DEFAULT_MAX_BYTES
    this.privateFile = false
    // Bumped on every successful append; the analyzer uses it to invalidate a
    // cached report without re-reading the whole store on every request.
    this.version = 0
    this.rotating = null
    this.cache = null
  }

  private rotating: Promise<boolean> | null
  private cache: {
    ino: number
    size: number
    mtimeMs: number
    ctimeMs: number
    records: StoredRecord[]
  } | null

  /**
   * Extend the cached parse after this store's own append while the file lock
   * is still held. The metadata of the pre-append stat must match the cache
   * exactly, and the post-append size must differ by exactly the appended
   * bytes; otherwise the cache is left for readAll to validate/reparse.
   */
  private rememberOwnAppend(before: StoreFileMeta, after: StoreFileMeta, line: string): void {
    const cache = this.cache
    if (!cache) return
    if (
      cache.ino !== before.ino ||
      cache.size !== before.size ||
      cache.mtimeMs !== before.mtimeMs ||
      cache.ctimeMs !== before.ctimeMs
    ) {
      this.cache = null
      return
    }
    if (after.ino !== before.ino) {
      this.cache = null
      return
    }
    if (after.size !== before.size + Buffer.byteLength(line + '\n', 'utf8')) {
      this.cache = null
      return
    }
    let record: StoredRecord
    try {
      record = JSON.parse(line) as StoredRecord
    } catch {
      this.cache = null
      return
    }
    cache.records.push(record)
    cache.size = after.size
    cache.mtimeMs = after.mtimeMs
    cache.ctimeMs = after.ctimeMs
  }

  /**
   * Bound the file outside the append lock so a slow multi-MB rewrite never
   * blocks the next append's critical section. Concurrent overflows coalesce
   * onto one rotation; the size is re-checked under the rotation lock, so a
   * file that shrunk (or vanished) concurrently is left alone.
   */
  private coalescedRotate(): Promise<boolean> {
    const current = this.rotating
    if (current) return current
    const file = this.file
    const maxBytes = this.maxBytes
    const pending: Promise<boolean> = withFileLock(`${file}.lock`, async () => {
      let size: number
      try {
        size = (await fs.stat(file)).size
      } catch {
        return
      }
      if (size > maxBytes) {
        await rotateFile(file, maxBytes)
        this.cache = null
      }
    }).then(
      () => {
        if (this.rotating === pending) this.rotating = null
        return true
      },
      (error: unknown) => {
        this.reportFailure(error)
        if (this.rotating === pending) this.rotating = null
        return false
      },
    )
    this.rotating = pending
    return pending
  }

  private reportFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const first = this.failed === null
    const changed = this.failed !== message
    this.failed = message
    // Report the first failure and every *new* failure mode; identical
    // repeats stay silent so a full disk does not spam the host log.
    if ((first || changed) && typeof this.onError === 'function') {
      try {
        this.onError(message)
      } catch {
        // the logger itself must never break recording
      }
    }
  }

  append(record: unknown): Promise<void> {
    let line: string | undefined
    try {
      line = JSON.stringify(record)
    } catch {
      return Promise.resolve()
    }
    if (typeof line !== 'string') return Promise.resolve()
    this.pending += 1
    this.queue = this.queue
      .then(async () => {
        await ensurePrivateDir(this.dir)
        // Tighten once per process: an existing file may predate the owner-only
        // mode, and appendFile's mode only applies at creation.
        if (!this.privateFile) {
          this.privateFile = true
          try {
            await fs.chmod(this.file, 0o600)
          } catch {
            // missing or foreign-owned file: the append below creates it 0600
          }
        }
        // The torn-tail repair and the append itself are one critical
        // section: a writer in another process must not interleave. Rotation
        // runs after the append under its own coalesced lock (see below), so
        // a slow multi-MB rewrite never blocks the next append.
        await withFileLock(`${this.file}.lock`, async () => {
          const captured: { before: StoreFileMeta | null; hadTrailingNewline: boolean } = {
            before: null,
            hadTrailingNewline: true,
          }
          // A crash can leave a record without its trailing newline. Appending
          // on top of that fragment would glue two records into one unparseable
          // line and silently lose the new record too, so close the tail first.
          try {
            const info = await fs.stat(this.file)
            captured.before = fileMetaOf(info)
            if (info.size > 0) {
              const handle = await fs.open(this.file, 'r')
              try {
                const last = Buffer.alloc(1)
                await handle.read(last, 0, 1, info.size - 1)
                if (last[0] !== 0x0a) {
                  captured.hadTrailingNewline = false
                  await fs.appendFile(this.file, '\n', { encoding: 'utf8', mode: 0o600 })
                }
              } finally {
                await handle.close()
              }
            }
          } catch (error) {
            if (errorCode(error) !== 'ENOENT') throw error
          }
          await fs.appendFile(this.file, line + '\n', { encoding: 'utf8', mode: 0o600 })
          const before = captured.before
          if (!before) {
            this.cache = null
          } else if (!captured.hadTrailingNewline) {
            this.cache = null
          } else {
            try {
              const after = await fs.stat(this.file)
              this.rememberOwnAppend(before, fileMetaOf(after), line)
            } catch {
              this.cache = null
            }
          }
        })
        const rotated = await this.coalescedRotate()
        // The record is already on disk; only clear a prior failure when
        // rotation also succeeded. A failed rotate must not wipe onError.
        if (rotated) this.failed = null
        this.version += 1
      })
      .catch((error) => {
        this.reportFailure(error)
      })
      .finally(() => {
        this.pending = Math.max(0, this.pending - 1)
      })
    return this.queue
  }

  /**
   * Read every parseable record; malformed lines from a crash are skipped.
   * A cache hit requires the inode, size, mtime and ctime to all be unchanged;
   * this store extends the cache for its own appends while holding the file
   * lock. Any other stat change may be an in-place rewrite that ends at a
   * larger size (restore/repair tools keep the inode), so it falls back to a
   * full parse.
   */
  async readAll(): Promise<StoredRecord[]> {
    let handle: Awaited<ReturnType<typeof fs.open>>
    try {
      handle = await fs.open(this.file, 'r')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        this.cache = null
        return []
      }
      throw error
    }
    try {
      const st = await handle.stat()
      const cache = this.cache
      if (
        cache &&
        cache.ino === st.ino &&
        st.size === cache.size &&
        cache.mtimeMs === st.mtimeMs &&
        cache.ctimeMs === st.ctimeMs
      ) {
        return [...cache.records]
      }
      const rawBuf = await handle.readFile()
      const stAfter = await handle.stat()
      const raw = rawBuf.toString('utf8')
      const lines = raw.split('\n')
      const out: StoredRecord[] = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        try {
          out.push(JSON.parse(trimmed))
        } catch {
          // torn write — ignore
        }
      }
      if (stAfter.ino === st.ino && stAfter.size === rawBuf.length) {
        this.cache = {
          ino: stAfter.ino,
          size: rawBuf.length,
          mtimeMs: stAfter.mtimeMs,
          ctimeMs: stAfter.ctimeMs,
          records: out,
        }
      } else {
        this.cache = null
      }
      return [...out]
    } finally {
      await handle.close()
    }
  }

  async size(): Promise<number> {
    try {
      const st = await fs.stat(this.file)
      return st.size
    } catch {
      return 0
    }
  }

  /** Cheap identity of the current file contents for report caching. */
  async stamp(): Promise<string> {
    try {
      const st = await fs.stat(this.file)
      return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
    } catch {
      return 'missing'
    }
  }
}

function finiteNumbers(value: unknown, limit: number): number[] {
  if (!Array.isArray(value)) return []
  const out: number[] = []
  for (const item of value) {
    if (typeof item === 'number' && Number.isFinite(item) && out.length < limit) out.push(item)
  }
  return out
}

type Untrusted = Record<string, unknown>

/**
 * Normalise a persisted MCP bucket tree. A hand-edited or corrupted window
 * record (a null tool entry, a string where an object belongs) must never be
 * able to crash the report surfaces, so every level is type-checked here.
 */
export function sanitizeMcp(value: unknown): Record<string, McpBucket> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, McpBucket> = Object.create(null)
  for (const [server, bucket] of Object.entries(value as Record<string, Untrusted | null>)) {
    if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    const tools: McpBucket['tools'] = Object.create(null)
    for (const [tool, stats] of Object.entries((bucket.tools ?? {}) as Record<string, Untrusted | null>)) {
      if (!stats || typeof stats !== 'object' || Array.isArray(stats)) continue
      tools[tool] = {
        calls: Number(stats.calls) || 0,
        errors: Number(stats.errors) || 0,
        ms: Number(stats.ms) || 0,
        samples: finiteNumbers(stats.samples, 20),
      }
    }
    out[server] = {
      calls: Number(bucket.calls) || 0,
      errors: Number(bucket.errors) || 0,
      ms: Number(bucket.ms) || 0,
      samples: finiteNumbers(bucket.samples, 40),
      tools,
    }
  }
  return out
}

const count0 = (value: unknown): number => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function sanitizeFeedback(value: unknown): WindowFeedback | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const categories: Record<string, number> = Object.create(null)
  if (v.categories && typeof v.categories === 'object' && !Array.isArray(v.categories)) {
    for (const [key, raw] of Object.entries(v.categories as Record<string, unknown>)) {
      const n = count0(raw)
      if (n > 0) categories[String(key).slice(0, 40)] = n
    }
  }
  const notes = Array.isArray(v.notes)
    ? v.notes
        .filter((note): note is string => typeof note === 'string')
        .slice(0, 4)
        .map((note) => note.slice(0, 300))
    : []
  const positive = count0(v.positive)
  const negative = count0(v.negative)
  if (positive + negative === 0 && notes.length === 0 && Object.keys(categories).length === 0) return null
  return { positive, negative, categories, notes }
}

function sanitizeOutcomes(value: unknown): WindowOutcomes | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const out: WindowOutcomes = {
    deliverables: count0(v.deliverables),
    workspaceChanges: count0(v.workspaceChanges),
    jobsSettled: count0(v.jobsSettled),
    jobsFailed: count0(v.jobsFailed),
    tasksCompleted: count0(v.tasksCompleted),
    tasksFailed: count0(v.tasksFailed),
    workflowRuns: count0(v.workflowRuns),
  }
  const total = Object.values(out).reduce((a, n) => a + n, 0)
  return total > 0 ? out : null
}

function sanitizeApprovals(value: unknown): WindowApprovals | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const out: WindowApprovals = { asked: count0(v.asked), decided: count0(v.decided), rejected: count0(v.rejected) }
  return out.asked + out.decided + out.rejected > 0 ? out : null
}

function sanitizeContext(value: unknown): WindowContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const out: WindowContext = {
    compactions: count0(v.compactions),
    permissionPreset: typeof v.permissionPreset === 'string' ? v.permissionPreset : null,
    sandboxMode: typeof v.sandboxMode === 'string' ? v.sandboxMode : null,
  }
  return out.compactions > 0 || out.permissionPreset !== null || out.sandboxMode !== null ? out : null
}

function sanitizeModel(value: unknown): WindowModel | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const text = (raw: unknown) => (typeof raw === 'string' && raw.length > 0 ? raw.slice(0, 80) : null)
  const out: WindowModel = {
    provider: text(v.provider),
    model: text(v.model),
    effort: text(v.effort),
    preset: text(v.preset),
  }
  return out.provider || out.model || out.effort || out.preset ? out : null
}

export interface FoldedSample {
  at: number
  sessionId?: string
  callId?: string
  ok: boolean
  turn: number | null
  via: 'invocation' | 'tool'
  loadMs?: number
  error?: string
  window: {
    toolCalls: number
    errors: number
    errorNames: string[]
    mcp: Record<string, McpBucket>
    origin: string | null
    tokens: Partial<Tokens>
    loopErrors: number
    llmRetries: number
    closeReason: string | null
    lastLoopError: string | null
    corrections: string[]
    otherSkills: string[]
    turnEnded: boolean
    truncated: boolean
    messageIds?: string[]
    feedback?: WindowFeedback | null
    outcomes?: WindowOutcomes | null
    approvals?: WindowApprovals | null
    context?: WindowContext | null
    model?: WindowModel | null
    agentName?: string | null
    agentKind?: string | null
  } | null
}

/**
 * Fold append-only events into per-skill invocation samples.
 *
 * Record shapes written by the plugin:
 *   { t:'skill', v:1, at, sessionId, callId, skill, ok, loadMs, error?, windowId }
 *   { t:'window', v:1, at, windowId, sessionId, skill, toolCalls, errors,
 *     errorNames[], corrections[], otherSkills[], turnEnded, truncated }
 */
/** Canonical window identifier shared by recorder writes and report joins. */
export function windowIdFor(sessionId: string, callId: unknown, via: 'invocation' | 'tool' = 'tool'): string {
  const id = String(callId ?? '')
  return via === 'invocation' ? `inv:${sessionId}:${id}` : `${sessionId}:${id}`
}

/** Canonical invocation dedupe key shared by foldSamples, turnLoads, and runsOf. */
export function invocationKeyFor(record: { sessionId?: unknown; callId?: unknown }): string {
  return `${record.sessionId ?? ''}|${record.callId ?? ''}`
}

export interface ActiveEventProjection {
  resetIndex: Map<string, number>
  excludedWindowIds: Set<string>
  excludedWindowIdsOnly: Set<string>
  activeLoads: StoredRecord[]
  activeWindows: StoredRecord[]
  activeEvents: StoredRecord[]
  latestWindowById: Map<string, StoredRecord>
  isExcludedLoad: (record: StoredRecord, index: number) => boolean
  isExcludedWindow: (record: StoredRecord, index: number) => boolean
}

/**
 * Single owner of reset-marker exclusion and latest-per-windowId projection
 * across foldSamples, turnLoads, and runsOf. Invocation deduplication stays at
 * each consumer after its own field validation, so an incomplete record never
 * consumes the key of a later valid one.
 */
export function projectActiveEvents(records: readonly StoredRecord[]): ActiveEventProjection {
  // Reset markers are append-only ledger entries: use their position in the
  // record stream, not their timestamp, so a load written earlier in the same
  // millisecond is still excluded while later loads survive.
  const resetIndex = new Map<string, number>()
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.t !== 'reset' || typeof record.skill !== 'string' || !Number.isFinite(Number(record.at))) {
      continue
    }
    resetIndex.set(record.skill, index)
  }

  // Windows belonging to a load that a later reset excludes must stay out even
  // if the window record itself is re-persisted after the reset marker (late
  // feedback or turn-end updates append a newer record for the same windowId).
  const excludedWindowIds = new Set<string>()
  const excludedWindowIdsOnly = new Set<string>()
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.t !== 'skill' || typeof record.skill !== 'string') continue
    const resetAt = resetIndex.get(record.skill)
    if (resetAt === undefined || index >= resetAt) continue
    if (typeof record.windowId === 'string' && record.windowId.length > 0) {
      excludedWindowIds.add(`${record.skill}\u0000${record.windowId}`)
      excludedWindowIdsOnly.add(record.windowId)
    }
  }

  const isExcludedLoad = (record: StoredRecord, index: number): boolean => {
    if (typeof record.skill !== 'string') return false
    const resetAt = resetIndex.get(record.skill)
    return resetAt !== undefined && index < resetAt
  }

  const isExcludedWindow = (record: StoredRecord, index: number): boolean => {
    if (typeof record.windowId === 'string') {
      const excluded =
        typeof record.skill === 'string'
          ? excludedWindowIds.has(`${record.skill}\u0000${record.windowId}`)
          : excludedWindowIdsOnly.has(record.windowId)
      if (excluded) return true
    }
    if (typeof record.skill === 'string') {
      const resetAt = resetIndex.get(record.skill)
      if (resetAt !== undefined && index < resetAt) return true
    }
    return false
  }

  const activeLoads: StoredRecord[] = []
  const activeWindows: StoredRecord[] = []
  const activeEvents: StoredRecord[] = []
  const latestWindowById = new Map<string, StoredRecord>()

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || typeof record !== 'object') continue
    if (record.t === 'skill') {
      if (isExcludedLoad(record, index)) continue
      activeLoads.push(record)
      activeEvents.push(record)
    } else if (record.t === 'window') {
      if (typeof record.windowId === 'string') latestWindowById.set(record.windowId, record)
      if (isExcludedWindow(record, index)) continue
      activeWindows.push(record)
      activeEvents.push(record)
    }
  }

  return {
    resetIndex,
    excludedWindowIds,
    excludedWindowIdsOnly,
    activeLoads,
    activeWindows,
    activeEvents,
    latestWindowById,
    isExcludedLoad,
    isExcludedWindow,
  }
}

export function foldSamples(records: readonly StoredRecord[]) {
  const { activeLoads, latestWindowById } = projectActiveEvents(records)
  const bySkill = new Map<string, { skill: string; samples: FoldedSample[]; firstAt: number; lastAt: number }>()
  // A hot reload drops the recorder's in-memory invocation dedupe, so the same
  // injected /skill-name message can be recorded twice. Collapse it here after
  // the record is known to carry a usable skill name.
  const seenInvocations = new Set<string>()
  for (const r of activeLoads) {
    if (typeof r.skill !== 'string') continue
    if (r.via === 'invocation') {
      const key = invocationKeyFor(r)
      if (seenInvocations.has(key)) continue
      seenInvocations.add(key)
    }
    const entry = bySkill.get(r.skill) ?? { skill: r.skill, samples: [], firstAt: r.at, lastAt: r.at }
    const window = r.windowId ? latestWindowById.get(r.windowId) : undefined
    // Cross-skill windowId collision (invocation id vs tool callId) must not
    // attach another skill's window: drop the join on mismatch.
    const joined = window && typeof window.skill === 'string' && window.skill !== r.skill ? undefined : window
    entry.samples.push({
      at: r.at,
      sessionId: r.sessionId,
      callId: r.callId,
      ok: r.ok === true,
      turn: typeof r.turn === 'number' ? r.turn : null,
      via: r.via === 'invocation' ? 'invocation' : 'tool',
      loadMs: typeof r.loadMs === 'number' ? r.loadMs : undefined,
      error: r.error,
      window: joined
        ? {
            toolCalls: Number(joined.toolCalls) || 0,
            errors: Number(joined.errors) || 0,
            errorNames: Array.isArray(joined.errorNames)
              ? joined.errorNames.filter((name: unknown) => typeof name === 'string')
              : [],
            mcp: sanitizeMcp(joined.mcp),
            origin: typeof joined.origin === 'string' ? joined.origin : null,
            tokens:
              joined.tokens && typeof joined.tokens === 'object'
                ? joined.tokens
                : { input: 0, output: 0, cacheRead: 0, calls: 0 },
            loopErrors: Number(joined.loopErrors) || 0,
            llmRetries: Number(joined.llmRetries) || 0,
            closeReason: typeof joined.closeReason === 'string' ? joined.closeReason : null,
            lastLoopError: typeof joined.lastLoopError === 'string' ? joined.lastLoopError : null,
            corrections: Array.isArray(joined.corrections) ? joined.corrections : [],
            otherSkills: Array.isArray(joined.otherSkills) ? joined.otherSkills : [],
            turnEnded: joined.turnEnded === true,
            truncated: joined.truncated === true,
            messageIds: Array.isArray(joined.messageIds)
              ? joined.messageIds.filter((id: unknown): id is string => typeof id === 'string').slice(0, 20)
              : [],
            feedback: sanitizeFeedback(joined.feedback),
            outcomes: sanitizeOutcomes(joined.outcomes),
            approvals: sanitizeApprovals(joined.approvals),
            context: sanitizeContext(joined.context),
            model: sanitizeModel(joined.model),
            agentName: typeof joined.agentName === 'string' ? joined.agentName : null,
            agentKind: typeof joined.agentKind === 'string' ? joined.agentKind : null,
          }
        : null,
    })
    entry.firstAt = Math.min(entry.firstAt ?? r.at, r.at)
    entry.lastAt = Math.max(entry.lastAt ?? r.at, r.at)
    bySkill.set(r.skill, entry)
  }
  return [...bySkill.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
}
