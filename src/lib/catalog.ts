/**
 * Cordis host-catalog adapter seam.
 *
 * Isolates all host skill-registry quirks (`ctx.get('loader')`,
 * `workingDirectory`, `execHostPolicy`, `ctx.skills.snapshot ?? ctx.skills.list`,
 * and filesystem reference-integrity checks) behind one deep module shared by
 * `report.ts`, `recorder.ts`, and `index.ts`.
 */
import { stat as statFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { checkReferences } from './integrity.ts'
import {
  DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  estimateCatalogTokens,
  staticProfile,
  truncateCatalogDescription,
} from './score.ts'
import type { SecurityReport } from './security.ts'
import type { Host } from './types.ts'

export type ScanStatus = 'passed' | 'findings' | 'unavailable' | 'failed'
export type CatalogScanStatus = 'passed' | 'findings' | 'partial' | 'failed' | 'empty'

/** A static profile, live from the catalog or normalised from a recorded `static` event. */
export interface StaticQuality {
  name?: string
  description?: string
  catalogDescription?: string
  catalogTruncated?: boolean
  catalogComplete?: boolean
  modelInvocable?: boolean
  whenToUse?: string
  bodyLines?: number
  sectionCount?: number
  source?: string | null
  provider?: string | null
  path?: string | null
  resolved?: boolean
  contentHash?: string | null
  integrity?: { checked: number; missing?: string[]; missingCount?: number } | null
  checks?: Array<{
    id: string
    label?: string
    weight: number
    fraction: number | null
    points: number | null
    skipped?: boolean
  }>
  failedChecks?: Array<{ id: string; fraction: number }>
  modality?: 'procedure' | 'advisory' | 'format' | 'unknown' | null
  rubricVersion?: string | null
  security?: SecurityReport | null
  score?: number | null
  capturedAt?: number
  origin?: string
}

export interface UnusedSkillEntry {
  skill: string
  source: string | null
  path: string | null
  catalogTokens: number
  catalogChars: number
  catalogTruncated: boolean
  modelInvocable: boolean
  staticScore: number | null
  failedChecks: Array<{ id: string; fraction: number }>
  security: { critical: number; warning: number; info: number } | null
  scanStatus: ScanStatus
  description: string
}

export interface CatalogAudit {
  totalSkills: number
  activeSkills: number
  unusedSkills: number
  complete: boolean
  discoveryComplete: boolean
  auditComplete: boolean
  omittedCount: number
  scanStatus: CatalogScanStatus
  estimatedCatalogTokensPerTurn: number
  unusedCatalogTokensPerTurn: number
  unused: UnusedSkillEntry[]
}

export interface ToolSkillConfig {
  catalogDescriptionMaxLength: number
  excludedSkills: string[]
}

export interface ResolvedLiveSkill {
  summary: Host
  definition: Host
  catalogComplete: boolean
}

export const emptyCatalogAudit = (scanStatus: CatalogScanStatus = 'empty', discoveryComplete = true): CatalogAudit => ({
  totalSkills: 0,
  activeSkills: 0,
  unusedSkills: 0,
  complete: discoveryComplete && scanStatus !== 'failed',
  discoveryComplete,
  auditComplete: scanStatus !== 'failed',
  omittedCount: 0,
  scanStatus,
  estimatedCatalogTokensPerTurn: 0,
  unusedCatalogTokensPerTurn: 0,
  unused: [],
})

/** Read live dsh-tool-skill config (description cap + excludedSkills) from the Cordis loader. */
export function toolSkillConfigOf(ctx: Host): ToolSkillConfig {
  let catalogDescriptionMaxLength = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH
  const excludedSkills: string[] = []
  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : ctx?.loader
    if (!loader) return { catalogDescriptionMaxLength, excludedSkills }
    let rawEntries: Host =
      typeof loader.entries === 'function'
        ? loader.entries()
        : loader.entries !== undefined
          ? loader.entries
          : loader.store && typeof loader.store === 'object'
            ? Object.values(loader.store)
            : null
    if (rawEntries instanceof Map) {
      rawEntries = [...rawEntries.values()]
    } else if (rawEntries && typeof rawEntries === 'object' && typeof rawEntries[Symbol.iterator] !== 'function') {
      rawEntries = Object.values(rawEntries)
    }
    if (!rawEntries || typeof rawEntries[Symbol.iterator] !== 'function') {
      return { catalogDescriptionMaxLength, excludedSkills }
    }
    for (const entry of rawEntries) {
      if (!entry || typeof entry !== 'object') continue
      const options = entry.options && typeof entry.options === 'object' ? entry.options : entry
      const name = typeof options.name === 'string' ? options.name : ''
      if (
        name !== '@deepseek-ai/dsh-tool-skill' &&
        name !== 'dsh-tool-skill' &&
        name !== 'tool-skill' &&
        !name.endsWith('/dsh-tool-skill') &&
        !name.startsWith('@deepseek-ai/dsh-tool-skill/')
      ) {
        continue
      }
      if (options.disabled === true) continue
      const config = options.config && typeof options.config === 'object' ? options.config : null
      const rawValue = config?.catalogDescriptionMaxLength
      const value = Number(rawValue)
      if (rawValue !== undefined && rawValue !== null && Number.isInteger(value) && value >= 3) {
        catalogDescriptionMaxLength = value
      }
      if (Array.isArray(config?.excludedSkills)) {
        for (const item of config.excludedSkills) {
          if (typeof item === 'string' && item.length > 0 && !excludedSkills.includes(item)) {
            excludedSkills.push(item)
          }
        }
      }
      return { catalogDescriptionMaxLength, excludedSkills }
    }
  } catch {
    // fall back to the host default
  }
  return { catalogDescriptionMaxLength, excludedSkills }
}

/** Read the live dsh-tool-skill catalog description cap from the Cordis loader. */
export function catalogDescriptionMaxLengthOf(ctx: Host): number {
  return toolSkillConfigOf(ctx).catalogDescriptionMaxLength
}

/**
 * Build ordered SkillViewOptions matching dsh-tool-skill's lookupFor():
 * includes scope, cwd, host, and hostIsOnlyMachine when the host exposes
 * workingDirectory/execHostPolicy, followed by safe fallbacks.
 */
export async function resolveSkillLookupAttempts(
  ctx: Host,
  scope?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const attempts: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const add = (options: Record<string, unknown>) => {
    const key = JSON.stringify({
      hasScope: options.scope !== undefined && options.scope !== null,
      cwd: options.cwd ?? null,
      host: options.host ?? null,
      hostIsOnlyMachine: options.hostIsOnlyMachine ?? null,
    })
    if (seen.has(key)) return
    seen.add(key)
    attempts.push(options)
  }
  const base = (): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    if (scope !== undefined && scope !== null) out.scope = scope
    if (signal) out.signal = signal
    return out
  }
  const session = scope && typeof scope === 'object' ? (scope as Host).session : undefined
  if (session) {
    try {
      const workingDirectory =
        typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : (ctx as Host)?.workingDirectory
      const execHostPolicy = typeof ctx?.get === 'function' ? ctx.get('execHostPolicy') : (ctx as Host)?.execHostPolicy
      if (workingDirectory) {
        const canSwitch = execHostPolicy?.canSwitchHosts?.(session)
        const hostIsOnlyMachine = canSwitch === false
        const host = typeof workingDirectory.host === 'function' ? workingDirectory.host(session) : undefined
        if (host && typeof host === 'object' && typeof host.cwd === 'string' && typeof host.id === 'string') {
          add({ ...base(), cwd: host.cwd, host: host.id, hostIsOnlyMachine })
        } else {
          const directCwd = typeof workingDirectory.get === 'function' ? workingDirectory.get(session) : undefined
          if (typeof directCwd === 'string' && directCwd.length > 0) {
            add({ ...base(), cwd: directCwd })
          } else if (typeof workingDirectory.ensure === 'function') {
            const ensured = await workingDirectory.ensure(scope, signal)
            if (typeof ensured === 'string' && ensured.length > 0) {
              add({ ...base(), cwd: ensured })
            }
          }
        }
      }
    } catch {
      // fall through to scope-only and process.cwd() fallbacks
    }
  }
  add(base())
  add({ ...base(), cwd: process.cwd() })
  return attempts
}

/** Check repo-relative script/reference paths declared in a skill body. */
export async function resolveReferenceIntegrity(summary: Host, definition: Host) {
  try {
    const baseDir =
      (summary &&
        typeof summary.resourceBase === 'object' &&
        summary.resourceBase &&
        summary.resourceBase.kind === 'directory' &&
        summary.resourceBase.path) ||
      (summary && typeof summary.path === 'string' ? dirname(summary.path) : null) ||
      (definition && typeof definition.path === 'string' ? dirname(definition.path) : null)
    if (baseDir && definition) {
      return await checkReferences({ baseDir, content: definition.content, stat: statFile })
    }
  } catch {
    return null
  }
  return null
}

async function readSkillsSnapshot(
  ctx: Host,
  options: Record<string, unknown>,
): Promise<{ skills?: Host[]; complete?: boolean } | null> {
  if (typeof ctx?.skills?.snapshot === 'function') return ctx.skills.snapshot(options)
  if (typeof ctx?.skills?.list === 'function') return { skills: await ctx.skills.list(options), complete: true }
  return null
}

/** Resolve one live skill summary + definition + discovery-completeness flag. */
export async function resolveLiveSkill(
  ctx: Host,
  skillName: string,
  scope?: unknown,
  signal?: AbortSignal,
): Promise<ResolvedLiveSkill | null> {
  const attempts = await resolveSkillLookupAttempts(ctx, scope, signal)
  for (const options of attempts) {
    try {
      // snapshot() keeps the discovery-completeness flag list() drops; an
      // incomplete catalog must mark the score provisional, not absent.
      const snapshot = await readSkillsSnapshot(ctx, options)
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

/** Scoped, generation-guarded catalog reader with cached static profiles. */
export function createCatalogReader(ctx: Host) {
  const staticCache = new Map<string, StaticQuality | null>()
  const inflightStatic = new Map<string, Promise<StaticQuality | null>>()
  const scopeIds = new WeakMap<object, number>()
  let nextScopeId = 1
  let generation = 0

  const scopeKey = (scope: unknown): string => {
    if (scope === undefined || scope === null) return 'global'
    if (typeof scope === 'object' || typeof scope === 'function') {
      const object = scope as object
      let id = scopeIds.get(object)
      if (id === undefined) {
        id = nextScopeId
        nextScopeId += 1
        scopeIds.set(object, id)
      }
      return `object:${id}`
    }
    return `value:${String(scope)}`
  }

  const staticKey = (scope: unknown, name: string, catalogMaxLength: number): string =>
    `${scopeKey(scope)}\u0000${catalogMaxLength}\u0000${name}`

  const invalidate = () => {
    generation += 1
    staticCache.clear()
    inflightStatic.clear()
  }

  const currentGeneration = () => generation

  async function resolveStaticFromSummary(
    summary: Host,
    options: Record<string, unknown>,
    catalogComplete: boolean,
    gen: number,
    scope: unknown,
    catalogMaxLength: number,
  ): Promise<{ status: 'ok' | 'unavailable' | 'failed'; profile: StaticQuality | null }> {
    const name = String(summary?.name ?? '')
    if (!name) return { status: 'unavailable', profile: null }
    const key = staticKey(scope, name, catalogMaxLength)
    if (gen === generation && staticCache.has(key)) {
      const cached = staticCache.get(key) ?? null
      return { status: cached ? 'ok' : 'unavailable', profile: cached }
    }
    try {
      const definition = await ctx.skills.get(name, options)
      if (!definition) {
        if (gen === generation) staticCache.set(key, null)
        return { status: 'unavailable', profile: null }
      }
      const integrity = await resolveReferenceIntegrity(summary, definition)
      const profile = staticProfile(summary, definition, {
        integrity,
        catalogComplete,
        catalogDescriptionMaxLength: catalogMaxLength,
      })
      if (gen === generation) staticCache.set(key, profile)
      return { status: profile ? 'ok' : 'unavailable', profile }
    } catch {
      return { status: 'failed', profile: null }
    }
  }

  async function catalogStatic(
    name: string,
    scope?: unknown,
    catalogMaxLength: number = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  ): Promise<StaticQuality | null | undefined> {
    const gen = generation
    const key = staticKey(scope, name, catalogMaxLength)
    if (staticCache.has(key)) return staticCache.get(key)
    const inflightKey = `${gen}:${key}`
    const pending = inflightStatic.get(inflightKey)
    if (pending) return pending
    const task = (async () => {
      let profile: StaticQuality | null = null
      let sawError = false
      for (const options of await resolveSkillLookupAttempts(ctx, scope)) {
        try {
          const snapshot = await readSkillsSnapshot(ctx, options)
          sawError = false
          const summary = (snapshot?.skills ?? []).find((s: Host) => s.name === name)
          if (!summary) continue
          const definition = await ctx.skills.get(name, options)
          if (!definition) continue
          const integrity = await resolveReferenceIntegrity(summary, definition)
          profile = staticProfile(summary, definition, {
            integrity,
            catalogComplete: snapshot?.complete !== false,
            catalogDescriptionMaxLength: catalogMaxLength,
          })
          break
        } catch {
          sawError = true
          profile = null
        }
      }
      if (gen === generation && !sawError) staticCache.set(key, profile)
      return profile
    })()
    inflightStatic.set(inflightKey, task)
    try {
      return await task
    } finally {
      if (inflightStatic.get(inflightKey) === task) inflightStatic.delete(inflightKey)
    }
  }

  async function buildCatalogAudit(
    activeNames: Set<string>,
    gen: number,
    scope?: unknown,
    catalogMaxLength: number = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
    excludedSkills: readonly string[] = [],
  ): Promise<CatalogAudit> {
    let skills: Host | null
    try {
      skills = ctx?.skills ?? null
    } catch {
      return emptyCatalogAudit('failed', false)
    }
    if (!skills) return emptyCatalogAudit('empty', true)
    const excludedSet = new Set(excludedSkills)
    let snapshot: { skills?: Host[]; complete?: boolean } | null = null
    let chosenOptions: Record<string, unknown> = {}
    let sawError = false
    for (const options of await resolveSkillLookupAttempts(ctx, scope)) {
      try {
        snapshot = await readSkillsSnapshot(ctx, options)
        chosenOptions = options
        sawError = false
        if (snapshot && Array.isArray(snapshot.skills) && snapshot.skills.length > 0) break
      } catch {
        sawError = true
        snapshot = null
      }
    }
    if (!snapshot && sawError) return emptyCatalogAudit('failed', false)
    const rawList = snapshot && Array.isArray(snapshot.skills) ? snapshot.skills : []
    if (rawList.length === 0) return emptyCatalogAudit('empty', snapshot?.complete !== false)
    const discoveryComplete = snapshot?.complete !== false
    const byName = new Map<string, Host>()
    for (const item of rawList) {
      if (!item || typeof item.name !== 'string' || item.name.length === 0) continue
      if (!byName.has(item.name)) byName.set(item.name, item)
    }
    let estimatedCatalogTokensPerTurn = 0
    let unusedCatalogTokensPerTurn = 0
    const unusedSummaries: Array<{
      name: string
      summary: Host
      catalogDesc: string
      catalogTruncated: boolean
      catalogTokens: number
      modelInvocable: boolean
    }> = []
    for (const [name, summary] of byName) {
      const rendered = truncateCatalogDescription(summary.description, catalogMaxLength)
      const catalogDesc = rendered.text
      const catalogTruncated = rendered.truncated
      const modelInvocable =
        !excludedSet.has(name) && (!summary.invocation || summary.invocation.modelInvocable !== false)
      const catalogTokens = estimateCatalogTokens(name, catalogDesc)
      if (modelInvocable) estimatedCatalogTokensPerTurn += catalogTokens
      if (!activeNames.has(name)) {
        if (modelInvocable) unusedCatalogTokensPerTurn += catalogTokens
        unusedSummaries.push({ name, summary, catalogDesc, catalogTruncated, catalogTokens, modelInvocable })
      }
    }
    // Sort BEFORE slicing so the highest token-tax unused skills are never silently omitted.
    unusedSummaries.sort((a, b) => b.catalogTokens - a.catalogTokens || a.name.localeCompare(b.name))
    const AUDIT_LIMIT = 120
    const targets = unusedSummaries.slice(0, AUDIT_LIMIT)
    const unused: UnusedSkillEntry[] = new Array(targets.length)
    let cursor = 0
    let failedCount = 0
    let findingsCount = 0
    const worker = async () => {
      while (cursor < targets.length) {
        const index = cursor
        cursor += 1
        const item = targets[index]
        const res = await resolveStaticFromSummary(
          item.summary,
          chosenOptions,
          discoveryComplete,
          gen,
          scope,
          catalogMaxLength,
        )
        const sp = res.profile
        const sec = sp?.security ?? null
        const failedChecks = Array.isArray(sp?.failedChecks) ? sp.failedChecks : []
        const hasFindings = Boolean(
          failedChecks.length > 0 || (sec && ((Number(sec.critical) || 0) > 0 || (Number(sec.warning) || 0) > 0)),
        )
        const scanStatus: ScanStatus =
          res.status === 'failed'
            ? 'failed'
            : res.status === 'unavailable'
              ? 'unavailable'
              : hasFindings
                ? 'findings'
                : 'passed'
        if (scanStatus === 'failed') failedCount += 1
        if (scanStatus === 'findings') findingsCount += 1
        unused[index] = {
          skill: item.name,
          source: typeof item.summary.source === 'string' ? item.summary.source : (sp?.source ?? null),
          path: typeof item.summary.path === 'string' ? item.summary.path : (sp?.path ?? null),
          catalogTokens: item.catalogTokens,
          catalogChars: item.catalogDesc.length,
          catalogTruncated: item.catalogTruncated,
          modelInvocable: item.modelInvocable,
          staticScore: typeof sp?.score === 'number' ? sp.score : null,
          failedChecks,
          security: sec
            ? {
                critical: Number(sec.critical) || 0,
                warning: Number(sec.warning) || 0,
                info: Number(sec.info) || 0,
              }
            : null,
          scanStatus,
          description: item.catalogDesc,
        }
      }
    }
    const workers = Math.min(8, targets.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    unused.sort((a, b) => b.catalogTokens - a.catalogTokens || (a.staticScore ?? -1) - (b.staticScore ?? -1))
    const omittedCount = Math.max(0, unusedSummaries.length - targets.length)
    const auditComplete = omittedCount === 0 && failedCount === 0
    const complete = discoveryComplete && auditComplete
    const scanStatus: CatalogScanStatus =
      !auditComplete || !discoveryComplete ? 'partial' : findingsCount > 0 ? 'findings' : 'passed'
    const activeSkills = [...byName.keys()].filter((name) => activeNames.has(name)).length
    return {
      totalSkills: byName.size,
      activeSkills,
      unusedSkills: unusedSummaries.length,
      complete,
      discoveryComplete,
      auditComplete,
      omittedCount,
      scanStatus,
      estimatedCatalogTokensPerTurn,
      unusedCatalogTokensPerTurn,
      unused,
    }
  }

  return {
    scopeKey,
    currentGeneration,
    invalidate,
    catalogStatic,
    buildCatalogAudit,
  }
}
