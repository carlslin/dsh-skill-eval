/**
 * Non-destructive migration of legacy `$DSH_HOME/skill-eval/default` data into
 * profile-scoped directories (`$DSH_HOME/skill-eval/<profile>`).
 *
 * The source directory is never modified or deleted. Existing targets are
 * backed up first, events are merged with canonical deduplication, settings
 * fill only keys missing from the target, and existing turn boards are kept.
 */
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { normalizeSettings } from './settings.ts'
import { ensurePrivateDir, writePrivateAtomic } from './store.ts'

export interface LegacyMigrationHint {
  fromDir: string
  toDir: string
  fromProfile: string
  toProfile: string
  eventsBytes: number
  hasSettings: boolean
  command: string
}

export interface DedupeResult {
  mergedLines: string[]
  sourceCount: number
  targetCount: number
  addedFromSource: number
  duplicatesSkipped: number
  malformedSkipped: number
}

export interface MigrationOptions {
  fromDir: string
  toDir: string
  dryRun?: boolean
  copySettings?: boolean
  copyTurns?: boolean
  backup?: boolean
}

export interface MigrationResult {
  dryRun: boolean
  fromDir: string
  toDir: string
  backupDir: string | null
  events: {
    source: number
    targetBefore: number
    merged: number
    added: number
    duplicatesSkipped: number
    malformedSkipped: number
  }
  settings: 'copied' | 'merged' | 'skipped' | 'none'
  turnsCopied: number
}

function statSizeSync(filePath: string): number | null {
  try {
    const info = fs.statSync(filePath)
    return info.isFile() ? info.size : null
  } catch {
    return null
  }
}

/**
 * Detect whether a non-default profile has no telemetry yet while the sibling
 * `default` profile holds legacy telemetry or settings. Never throws.
 */
export function detectLegacyProfileDataSync(dataDir: string | null | undefined): LegacyMigrationHint | null {
  try {
    if (!dataDir || typeof dataDir !== 'string') return null
    const resolved = path.resolve(dataDir)
    const toProfile = path.basename(resolved)
    if (!toProfile || toProfile === 'default') return null
    const targetBytes = statSizeSync(path.join(resolved, 'events.jsonl'))
    if (targetBytes !== null && targetBytes > 0) return null
    const fromDir = path.join(path.dirname(resolved), 'default')
    const eventsBytes = statSizeSync(path.join(fromDir, 'events.jsonl')) ?? 0
    const hasSettings = statSizeSync(path.join(fromDir, 'settings.json')) !== null
    if (eventsBytes === 0 && !hasSettings) return null
    return {
      fromDir,
      toDir: resolved,
      fromProfile: 'default',
      toProfile,
      eventsBytes,
      hasSettings,
      command: `dsh-skill-eval-migrate --from default --to ${toProfile}`,
    }
  } catch {
    return null
  }
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`)
  return `{${entries.join(',')}}`
}

interface ParsedEntry {
  key: string
  line: string
  at: number | null
  order: number
}

function parseLines(lines: readonly string[], offset: number): { entries: ParsedEntry[]; malformed: number } {
  const entries: ParsedEntry[] = []
  let malformed = 0
  let order = offset
  for (const raw of lines) {
    const trimmed = String(raw ?? '').trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed) as { at?: unknown } | null
      const atNum = parsed && typeof parsed === 'object' ? Number(parsed.at) : NaN
      entries.push({
        key: canonicalize(parsed),
        line: trimmed,
        at: Number.isFinite(atNum) ? atNum : null,
        order: order++,
      })
    } catch {
      malformed += 1
    }
  }
  return { entries, malformed }
}

/**
 * Merge two JSONL record streams without duplicates, preserving chronological
 * order by finite `at` and keeping relative stream order on ties.
 */
export function dedupeJsonlLines(sourceLines: readonly string[], targetLines: readonly string[]): DedupeResult {
  const source = parseLines(sourceLines, 0)
  const target = parseLines(targetLines, source.entries.length)
  const seen = new Set<string>()
  const kept: ParsedEntry[] = []
  let duplicatesSkipped = 0
  for (const entry of target.entries) {
    if (seen.has(entry.key)) {
      duplicatesSkipped += 1
      continue
    }
    seen.add(entry.key)
    kept.push(entry)
  }
  let addedFromSource = 0
  for (const entry of source.entries) {
    if (seen.has(entry.key)) {
      duplicatesSkipped += 1
      continue
    }
    seen.add(entry.key)
    kept.push(entry)
    addedFromSource += 1
  }
  kept.sort((a, b) => {
    const aFinite = a.at !== null
    const bFinite = b.at !== null
    if (aFinite && bFinite && a.at !== b.at) return a.at! - b.at!
    if (aFinite !== bFinite) return aFinite ? -1 : 1
    return a.order - b.order
  })
  return {
    mergedLines: kept.map((entry) => entry.line),
    sourceCount: source.entries.length,
    targetCount: target.entries.length,
    addedFromSource,
    duplicatesSkipped,
    malformedSkipped: source.malformed + target.malformed,
  }
}

async function readOptionalText(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await fsp.stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

function backupSuffix(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

async function makeBackupDir(toDir: string): Promise<string> {
  const base = `${toDir}.bak-${backupSuffix()}`
  let candidate = base
  for (let i = 1; i < 100; i += 1) {
    try {
      await fsp.access(candidate)
      candidate = `${base}-${i}`
    } catch {
      break
    }
  }
  await ensurePrivateDir(candidate)
  return candidate
}

/**
 * Copy/merge legacy telemetry, settings and turn boards from `fromDir` into
 * `toDir`. Strictly non-destructive: `fromDir` is never modified or deleted.
 */
export async function migrateProfileData(options: MigrationOptions): Promise<MigrationResult> {
  const rawFrom = String(options.fromDir ?? '').trim()
  const rawTo = String(options.toDir ?? '').trim()
  if (!rawFrom || !rawTo) throw new Error('both fromDir and toDir are required')
  const fromDir = path.resolve(rawFrom)
  const toDir = path.resolve(rawTo)
  if (fromDir === '/' || toDir === '/') throw new Error('migration directories must not be the filesystem root')
  if (fromDir === toDir) throw new Error('source and target directories must be different')

  let fromInfo: fs.Stats
  try {
    fromInfo = await fsp.stat(fromDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`source directory not found: ${fromDir}`, { cause: error })
    }
    throw error
  }
  if (!fromInfo.isDirectory()) throw new Error(`source is not a directory: ${fromDir}`)

  const fromEventsPath = path.join(fromDir, 'events.jsonl')
  const toEventsPath = path.join(toDir, 'events.jsonl')
  const fromSettingsPath = path.join(fromDir, 'settings.json')
  const toSettingsPath = path.join(toDir, 'settings.json')

  const hasFromEvents = await fileExists(fromEventsPath)
  const hasFromSettings = await fileExists(fromSettingsPath)
  if (!hasFromEvents && !hasFromSettings) {
    throw new Error(`no events.jsonl or settings.json found in ${fromDir}`)
  }

  const dryRun = options.dryRun === true
  const copySettings = options.copySettings !== false
  const copyTurns = options.copyTurns !== false
  const shouldBackup = options.backup !== false

  const hasToEvents = await fileExists(toEventsPath)
  const hasToSettings = await fileExists(toSettingsPath)

  let backupDir: string | null = null
  if (!dryRun && shouldBackup && (hasToEvents || hasToSettings)) {
    backupDir = await makeBackupDir(toDir)
    if (hasToEvents) {
      await fsp.copyFile(toEventsPath, path.join(backupDir, 'events.jsonl'))
      await fsp.chmod(path.join(backupDir, 'events.jsonl'), 0o600)
    }
    if (hasToSettings) {
      await fsp.copyFile(toSettingsPath, path.join(backupDir, 'settings.json'))
      await fsp.chmod(path.join(backupDir, 'settings.json'), 0o600)
    }
  }

  const sourceText = hasFromEvents ? ((await readOptionalText(fromEventsPath)) ?? '') : ''
  const targetText = hasToEvents ? ((await readOptionalText(toEventsPath)) ?? '') : ''
  const deduped = dedupeJsonlLines(sourceText.split('\n'), targetText.split('\n'))

  if (!dryRun && deduped.mergedLines.length > 0) {
    await ensurePrivateDir(toDir)
    await writePrivateAtomic(toEventsPath, `${deduped.mergedLines.join('\n')}\n`)
  }

  let settingsStatus: MigrationResult['settings'] = 'none'
  if (copySettings && hasFromSettings) {
    const fromRaw = JSON.parse((await readOptionalText(fromSettingsPath)) ?? '{}') as Record<string, unknown>
    const fromNormalized = normalizeSettings(fromRaw)
    if (!hasToSettings) {
      settingsStatus = 'copied'
      if (!dryRun) {
        await ensurePrivateDir(toDir)
        await writePrivateAtomic(toSettingsPath, JSON.stringify(fromNormalized.values, null, 2) + '\n')
      }
    } else {
      const toRaw = JSON.parse((await readOptionalText(toSettingsPath)) ?? '{}') as Record<string, unknown>
      const merged: Record<string, unknown> = { ...toRaw }
      let added = false
      for (const [key, value] of Object.entries(fromNormalized.values)) {
        if (!Object.prototype.hasOwnProperty.call(merged, key)) {
          merged[key] = value
          added = true
        }
      }
      if (!added) {
        settingsStatus = 'skipped'
      } else {
        settingsStatus = 'merged'
        const normalizedMerged = normalizeSettings(merged)
        if (!dryRun) {
          await ensurePrivateDir(toDir)
          await writePrivateAtomic(toSettingsPath, JSON.stringify(normalizedMerged.values, null, 2) + '\n')
        }
      }
    }
  }

  let turnsCopied = 0
  if (copyTurns) {
    const fromTurns = path.join(fromDir, 'reports', 'turns')
    const toTurns = path.join(toDir, 'reports', 'turns')
    let names: string[]
    try {
      names = await fsp.readdir(fromTurns)
    } catch {
      names = []
    }
    const candidates = names.filter(
      (name) => (name.endsWith('.json') || name.endsWith('.md')) && !name.includes('.tmp.'),
    )
    for (const name of candidates) {
      const src = path.join(fromTurns, name)
      const dest = path.join(toTurns, name)
      if (await fileExists(dest)) continue
      if (!dryRun) {
        await ensurePrivateDir(toTurns)
        await fsp.copyFile(src, dest)
        await fsp.chmod(dest, 0o600)
      }
      turnsCopied += 1
    }
  }

  return {
    dryRun,
    fromDir,
    toDir,
    backupDir,
    events: {
      source: deduped.sourceCount,
      targetBefore: deduped.targetCount,
      merged: deduped.mergedLines.length,
      added: deduped.addedFromSource,
      duplicatesSkipped: deduped.duplicatesSkipped,
      malformedSkipped: deduped.malformedSkipped,
    },
    settings: settingsStatus,
    turnsCopied,
  }
}

export function renderMigrationSummary(result: MigrationResult): string {
  const mode = result.dryRun ? 'dry-run (no files written)' : 'applied'
  const lines = [
    `## Skill eval migration (${mode})`,
    '',
    `- from: \`${result.fromDir}\` (left untouched)`,
    `- to: \`${result.toDir}\``,
  ]
  if (result.backupDir) lines.push(`- backup: \`${result.backupDir}\``)
  lines.push(
    `- events: ${result.events.added} added, ${result.events.duplicatesSkipped} duplicate(s) skipped, ${result.events.merged} total (source ${result.events.source}, target before ${result.events.targetBefore})`,
  )
  if (result.events.malformedSkipped > 0) {
    lines.push(`- malformed lines skipped: ${result.events.malformedSkipped}`)
  }
  lines.push(`- settings: ${result.settings}`)
  lines.push(`- turn boards copied: ${result.turnsCopied}`)
  return lines.join('\n')
}
