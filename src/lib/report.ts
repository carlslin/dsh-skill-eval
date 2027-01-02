import { stat as statFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { EventStore, resolveDataDir, foldSamples } from './store.ts'
import {
  DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  RUBRIC_VERSION,
  aggregate,
  estimateCatalogTokens,
  normalizeWeights,
  resolveThresholds,
  scoreSkill,
  staticProfile,
  truncateCatalogDescription,
} from './score.ts'
export { normalizeWeights, resolveThresholds }
import { EDIT_DIMENSIONS } from './dimensions.ts'
import { bootstrapCI, type Interval95 } from './stats.ts'
import { buildLoopPlans } from './loop.ts'
import type { LoopPlans } from './loop.ts'
import { mcpServers, runsOf, scoreRun, turnLoads, type Run, type RunScore } from './runs.ts'
import { buildAdvice, buildMcpAdvice, topAdvice } from './advice.ts'
import { normalizeSecurityReport, type SecurityReport } from './security.ts'
import { buildValidity } from './validity.ts'
import { buildSteps, summarizeSteps, type Step } from './steps.ts'
import { hashHex, hashSeed } from './random.ts'
import { checkReferences } from './integrity.ts'
import type { FoldedSample } from './store.ts'
import type { Host, StoredRecord, Thresholds, Weights } from './types.ts'

export { bootstrapCI, type Interval95 }
export type { Run, RunScore }
export { mcpServers, runsOf, scoreRun, turnLoads }

/** Settings the analyzer reads; every field is optional and defaulted below. */
export interface AnalyzerConfig {
  dataDir?: string
  weights?: Partial<Weights> | null
  thresholds?: Partial<Thresholds> | null
  minSamples?: number
  cacheReadWeight?: number
  tokenBudgetPerLoad?: number
  ciResamples?: number
  adviceNoiseFloor?: boolean
  pruneMinLoads?: number
  pruneMaxScore?: number
  maxAdvice?: number
  editBudgetMax?: number
  editBudgetMin?: number
  editBudgetHorizon?: number
  noveltyWindow?: number
  mcpErrorRatePercent?: number
  mcpToolErrorRatePercent?: number
  mcpP95Ms?: number
  mcpToolP95Ms?: number
}

interface Rankable {
  skill: string
  score?: { total?: number | null; ci?: { low: number; high: number } | null } | null
}

export interface Ranking {
  significant: boolean | null
  note: string | null
  noteZh?: string
  ties: Array<{ a: string; b: string; aTotal: number; bTotal: number }>
}

/**
 * Two skills whose intervals overlap are not ordered by the data. Reporting a
 * rank without saying that is how a "top fix" list turns into a wild goose
 * chase, so the report carries an explicit ranking note. Overlap alone decides
 * significance — the point-estimate gap only affects the wording, never the
 * verdict.
 */
export function rankingOf(entries: readonly (Rankable | null)[] | null | undefined): Ranking {
  const scored = (entries ?? []).filter(
    (entry): entry is Rankable & { score: { total: number; ci: { low: number; high: number } } } =>
      Boolean(entry && entry.score && entry.score.ci && typeof entry.score.total === 'number'),
  )
  // Fewer than two intervals means nothing was compared; claiming a
  // significant ranking here would be a fabricated statistic.
  if (scored.length < 2)
    return { significant: null, note: 'not enough scored skills with 95% intervals to rank them', ties: [] }
  // Sort defensively: callers normally pre-sort, but significance must not
  // depend on input order. Only adjacent pairs in total-order need checking —
  // non-adjacent overlap always implies an adjacent overlap in between.
  const ordered = [...scored].sort((a, b) => (b.score.total ?? 0) - (a.score.total ?? 0))
  const ties: Ranking['ties'] = []
  for (let i = 1; i < ordered.length; i += 1) {
    const a = ordered[i - 1]
    const b = ordered[i]
    const overlap = a.score.ci.low <= b.score.ci.high && b.score.ci.low <= a.score.ci.high
    if (overlap) ties.push({ a: a.skill, b: b.skill, aTotal: a.score.total, bTotal: b.score.total })
  }
  if (ties.length === 0) return { significant: true, note: null, ties: [] }
  const first = ties[0]
  return {
    significant: false,
    ties,
    note: `rank is not significant: "${first.a}" (${first.aTotal}) and "${first.b}" (${first.bTotal}) have overlapping 95% intervals — treat them as a tie and fix the evidence, not the order`,
    noteZh: `排名不显著：“${first.a}”（${first.aTotal}）与“${first.b}”（${first.bTotal}）的 95% 区间重叠 —— 当作平手，去补证据，不要纠结顺序`,
  }
}

/** @deprecated import via ./dimensions instead; kept for compatibility. */
export { EDIT_DIMENSIONS }

/** Measured effect of the latest reviewed edit on this skill. */
export interface EditImpact {
  at: number
  dimension: string | null
  verdict: string | null
  hypothesis: string | null
  before: { score: number | null; loads: number }
  after: { score: number | null; loads: number }
  delta: number | null
  /** True only when both sides have enough loads and their 95% intervals separate. */
  significant: boolean
  direction: 'improved' | 'regressed' | 'flat' | 'insufficient'
}

/** One reviewed edit's effect against the segment immediately before it. */
export interface EditPoint {
  at: number
  dimension: string | null
  verdict: string | null
  hypothesis: string | null
  before: { score: number | null; loads: number }
  after: { score: number | null; loads: number }
  delta: number | null
}

/**
 * Segment a skill's samples between consecutive edits and report each edit's
 * effect against the segment right before it. This shows whether successive
 * changes are still moving the score, instead of only comparing the latest
 * edit with the entire history.
 */
export function editHistoryOf({
  edits,
  samples,
  score,
}: {
  edits: readonly { at?: unknown; dimension?: unknown; verdict?: unknown; hypothesis?: unknown }[] | null | undefined
  samples: readonly FoldedSample[]
  score: (subset: FoldedSample[]) => number | null
}): EditPoint[] {
  const ordered = (edits ?? [])
    .filter((edit) => edit && Number.isFinite(Number(edit.at)) && edit.verdict !== 'reject')
    .map((edit) => ({ ...edit, at: Number(edit.at) }))
    .sort((a, b) => a.at - b.at)
  const seen = new Set<number>()
  const unique: typeof ordered = []
  for (const edit of ordered) {
    if (seen.has(edit.at)) continue
    seen.add(edit.at)
    unique.push(edit)
  }
  return unique.map((edit, index) => {
    const lower = index === 0 ? -Infinity : unique[index - 1].at
    const upper = unique[index + 1]?.at ?? Infinity
    const beforeSamples = samples.filter((sample) => {
      const at = Number(sample.at)
      return Number.isFinite(at) && at >= lower && at < edit.at
    })
    const afterSamples = samples.filter((sample) => {
      const at = Number(sample.at)
      return Number.isFinite(at) && at >= edit.at && at < upper
    })
    const beforeScore = beforeSamples.length > 0 ? score(beforeSamples) : null
    const afterScore = afterSamples.length > 0 ? score(afterSamples) : null
    const delta =
      typeof beforeScore === 'number' && typeof afterScore === 'number'
        ? Math.round((afterScore - beforeScore) * 10) / 10
        : null
    return {
      at: edit.at,
      dimension: typeof edit.dimension === 'string' ? edit.dimension : null,
      verdict: typeof edit.verdict === 'string' ? edit.verdict : null,
      hypothesis: typeof edit.hypothesis === 'string' ? edit.hypothesis.slice(0, 200) : null,
      before: { score: beforeScore, loads: beforeSamples.length },
      after: { score: afterScore, loads: afterSamples.length },
      delta,
    }
  })
}

/**
 * Split a skill's samples around its latest reviewed edit and compare the
 * before/after total. This is the only honest way to answer "did the edit
 * help?": the edit ledger says what changed, the windows say what happened.
 */
export function editImpactOf({
  edits,
  samples,
  minimum,
  score,
  ci,
}: {
  edits: readonly { at?: unknown; dimension?: unknown; verdict?: unknown; hypothesis?: unknown }[] | null | undefined
  samples: readonly FoldedSample[]
  minimum: number
  score: (subset: FoldedSample[]) => number | null
  ci: (subset: FoldedSample[]) => Interval95 | null
}): EditImpact | null {
  const latest = (edits ?? [])
    .filter((edit) => edit && Number.isFinite(Number(edit.at)) && edit.verdict !== 'reject')
    .sort((a, b) => Number(b.at) - Number(a.at))[0]
  if (!latest) return null
  const at = Number(latest.at)
  const before = samples.filter((sample) => Number.isFinite(Number(sample.at)) && Number(sample.at) < at)
  const after = samples.filter((sample) => Number.isFinite(Number(sample.at)) && Number(sample.at) >= at)
  if (before.length === 0 && after.length === 0) return null
  const beforeScore = before.length > 0 ? score(before) : null
  const afterScore = after.length > 0 ? score(after) : null
  const delta =
    typeof beforeScore === 'number' && typeof afterScore === 'number'
      ? Math.round((afterScore - beforeScore) * 10) / 10
      : null
  let significant = false
  if (before.length >= minimum && after.length >= minimum) {
    const beforeCi = ci(before)
    const afterCi = ci(after)
    significant = Boolean(beforeCi && afterCi && (afterCi.low > beforeCi.high || beforeCi.low > afterCi.high))
  }
  const direction: EditImpact['direction'] = !significant
    ? 'insufficient'
    : delta === null || Math.abs(delta) < 1
      ? 'flat'
      : delta > 0
        ? 'improved'
        : 'regressed'
  return {
    at,
    dimension: typeof latest.dimension === 'string' ? latest.dimension : null,
    verdict: typeof latest.verdict === 'string' ? latest.verdict : null,
    hypothesis: typeof latest.hypothesis === 'string' ? latest.hypothesis.slice(0, 200) : null,
    before: { score: beforeScore, loads: before.length },
    after: { score: afterScore, loads: after.length },
    delta,
    significant,
    direction,
  }
}

/**
 * RRSI's annealed edit budget: early iterations may carry a bundle of edits,
 * later ones shrink to a single attributable change. Here "iteration" is the
 * number of edits this skill already had accepted.
 */
export function annealedBudget(
  accepted: unknown,
  { max = 4, min = 1, horizon = 6 }: { max?: number; min?: number; horizon?: number } = {},
): number {
  const hi = Math.max(1, Math.trunc(max))
  const lo = Math.max(1, Math.min(hi, Math.trunc(min)))
  const steps = Math.max(1, Math.trunc(horizon))
  const progress = Math.min(1, Math.max(0, Number(accepted) || 0) / steps)
  const value = Math.round(hi - (hi - lo) * ((1 - Math.cos(Math.PI * progress)) / 2))
  return Math.max(lo, Math.min(hi, value))
}

/**
 * Directional exploration: if the last edits all targeted one dimension, the
 * next change should exercise a dimension the run has not touched.
 */
export function explorationDirective(
  edits: readonly ({ dimension?: unknown; verdict?: unknown } | null)[] | null | undefined,
  { window = 2 }: { window?: number } = {},
): { stuck: string; suggestion: string; reason: string } | null {
  const recent = (edits ?? []).filter((entry): entry is { dimension: string; verdict?: unknown } =>
    Boolean(
      entry && typeof entry.dimension === 'string' && entry.verdict !== 'reject' && entry.verdict !== 'unreviewed',
    ),
  )
  if (recent.length < Math.max(2, window)) return null
  const tail = recent.slice(-Math.max(2, window))
  const stuck = tail[0].dimension
  if (!tail.every((entry) => entry.dimension === stuck)) return null
  const used = new Map<string, number>()
  for (const entry of recent) used.set(entry.dimension, (used.get(entry.dimension) ?? 0) + 1)
  const suggestion = EDIT_DIMENSIONS.filter((dimension) => dimension !== stuck).sort(
    (a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0),
  )[0]
  return {
    stuck,
    suggestion,
    reason: `last ${tail.length} reviewed edit(s) all targeted "${stuck}"`,
  }
}

/**
 * Display weights as integers that always sum to exactly 100. Independent
 * rounding can show 29+29+29+14=101 for a legal 2/2/2/1 configuration, which
 * then fails the release check; largest-remainder keeps the displayed total
 * honest. Unnormalized or all-zero input is normalized first (zeros stay zero).
 */
export function percentWeights(weights: Record<string, unknown> | null | undefined): Record<string, number> {
  const keys = Object.keys(weights ?? {})
  if (keys.length === 0) return {}
  const raws = keys.map((key) => {
    const n = Number(weights?.[key])
    return Number.isFinite(n) && n > 0 ? n : 0
  })
  const total = raws.reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) return Object.fromEntries(keys.map((key) => [key, 0]))
  // Scale to a 100-point pie first so over/under-weight input still sums to 100.
  const exact = raws.map((value) => (value / total) * 100)
  const base = exact.map((value) => Math.floor(value))
  let remainder = 100 - base.reduce((sum, value) => sum + value, 0)
  const order = exact
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => b.frac - a.frac)
  // remainder is in [0, keys.length) after scaling, so one pass always suffices.
  for (const item of order) {
    if (remainder <= 0) break
    base[item.index] += 1
    remainder -= 1
  }
  return Object.fromEntries(keys.map((key, index) => [key, base[index]]))
}

export interface ModelMixEntry {
  model: string
  loads: number
}

// stats.models counts closed windows per provider/model (score.ts aggregate), not loads;
// the field keeps the name `loads` for the UI, but docs must say "windows".
// aggregate() writes 'unknown' when a window has a model object without ids;
// it stays in the list but never makes a skill "mixed" on its own.
export function modelMixOf(models: Record<string, number> | null | undefined): ModelMixEntry[] {
  return Object.entries(models ?? {})
    .filter(([model, loads]) => model.length > 0 && Number.isFinite(loads) && loads > 0)
    .map(([model, loads]) => ({ model, loads }))
    .sort((a, b) => b.loads - a.loads || a.model.localeCompare(b.model))
}

export type ScanStatus = 'passed' | 'findings' | 'unavailable' | 'failed'
export type CatalogScanStatus = 'passed' | 'findings' | 'partial' | 'failed' | 'empty'

/** A static profile, live from the catalog or normalised from a recorded `static` event. */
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

const emptyCatalogAudit = (scanStatus: CatalogScanStatus = 'empty', discoveryComplete = true): CatalogAudit => ({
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

const isFiniteTs = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function legacyStaticFingerprint(record: StoredRecord, profile: StaticQuality): string {
  const raw = record && record.static && typeof record.static === 'object' ? (record.static as Host) : {}
  if (typeof raw.content === 'string') {
    // Match staticProfile()'s contentHash formula so an old record carrying its
    // body identifies the same version as a post-upgrade record.
    return hashHex(
      JSON.stringify({
        description: typeof raw.description === 'string' ? raw.description : (profile.description ?? ''),
        whenToUse: typeof raw.whenToUse === 'string' ? raw.whenToUse : (profile.whenToUse ?? ''),
        content: raw.content,
      }),
    )
  }
  // Older stores stripped the body; fingerprint every stable field they kept.
  // Exclude ephemeral scan timestamps so unchanged legacy records deduplicate.
  const { capturedAt: _capturedAt, origin: _origin, security, ...stable } = profile
  const stableSecurity =
    security && typeof security === 'object'
      ? (() => {
          const { scannedAt: _scannedAt, ...rest } = security
          return rest
        })()
      : security
  return hashHex(JSON.stringify({ ...stable, security: stableSecurity }))
}

function normalizeStaticRecord(record: StoredRecord): StaticQuality | null {
  if (!record || !record.static || typeof record.static !== 'object' || Array.isArray(record.static)) return null
  const raw = record.static as Host
  const text = (value: unknown) =>
    typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  const num = (value: unknown, fallback = 0) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const check = (entry: Host) =>
    entry && typeof entry === 'object'
      ? {
          ...entry,
          fraction: entry.fraction === null && entry.skipped === true ? null : num(entry.fraction),
          points: num(entry.points),
          weight: num(entry.weight),
        }
      : null
  type Check = { id: string; label?: string; fraction: number | null; points: number; weight: number }
  const isCheck = (entry: Check | null): entry is Check => Boolean(entry)
  const checks = (Array.isArray(raw.checks) ? raw.checks : []).map(check).filter(isCheck)
  const failedChecks = (
    Array.isArray(raw.failedChecks)
      ? raw.failedChecks
      : checks.filter((c: Check) => c.fraction !== null && c.fraction < 1)
  )
    .map(check)
    .filter(isCheck)
  const integrity =
    raw.integrity && typeof raw.integrity === 'object'
      ? {
          checked: num(raw.integrity.checked),
          missing: Array.isArray(raw.integrity.missing)
            ? raw.integrity.missing.filter((item: unknown) => typeof item === 'string')
            : [],
          ...(raw.integrity.missingCount !== undefined &&
          raw.integrity.missingCount !== null &&
          Number.isFinite(Number(raw.integrity.missingCount)) &&
          Number(raw.integrity.missingCount) >= 0
            ? { missingCount: Number(raw.integrity.missingCount) }
            : {}),
        }
      : null
  return {
    name: text(raw.name),
    description: text(raw.description),
    catalogDescription: text(raw.catalogDescription),
    catalogTruncated: raw.catalogTruncated === true,
    catalogComplete: raw.catalogComplete !== false,
    modelInvocable: raw.modelInvocable !== false,
    whenToUse: text(raw.whenToUse),
    bodyLines: num(raw.bodyLines),
    sectionCount: num(raw.sectionCount),
    source: raw.source ?? null,
    provider: raw.provider ?? null,
    path: raw.path ?? null,
    resolved: raw.resolved === true,
    contentHash: typeof raw.contentHash === 'string' && raw.contentHash.length > 0 ? raw.contentHash : null,
    integrity,
    checks,
    modality:
      raw.modality === 'procedure' ||
      raw.modality === 'advisory' ||
      raw.modality === 'format' ||
      raw.modality === 'unknown'
        ? raw.modality
        : null,
    rubricVersion: typeof raw.rubricVersion === 'string' ? raw.rubricVersion : null,
    security: normalizeSecurityReport(raw.security),
    score:
      raw.score !== null && raw.score !== undefined && Number.isFinite(Number(raw.score)) ? Number(raw.score) : null,
    failedChecks,
    capturedAt: record.at,
    origin: 'recorded',
  }
}

export interface SkillVersion {
  label: string
  hash: string | null
  at: number | null
  loads: number
  score: number | null
  grade: string | null
  errRate: number | null
  tokensPerLoad: number | null
  delta: number | null
  regressed: boolean
}

export function skillVersionsOf({
  statics,
  edits,
  samples,
  fallbackStatic,
  score,
  aggregate: agg,
  minSamples = 3,
}: {
  statics: readonly StoredRecord[]
  edits: readonly StoredRecord[]
  samples: readonly FoldedSample[]
  fallbackStatic?: StaticQuality | null
  score: (
    subset: FoldedSample[],
    versionStatic?: StaticQuality | null,
  ) => { total: number | null; grade: string | null }
  aggregate: (subset: FoldedSample[]) => {
    loads: number
    errRate: number | null
    tokensPerLoad: number | null
  }
  minSamples?: number
}): SkillVersion[] {
  if (samples.length === 0) return []
  type Boundary = {
    at: number
    hash: string | null
    source: 'static' | 'edit'
    profile: StaticQuality | null
  }
  const boundaries: Boundary[] = []
  const staticByWindowId = new Map<string, { hash: string; profile: StaticQuality; at: number | null }>()
  let lastHash: string | null = null
  const sortedStatics = [...statics]
    .filter((record) => record && record.static && typeof record.static === 'object')
    .sort((a, b) => (isFiniteTs(a.at) ? a.at : Infinity) - (isFiniteTs(b.at) ? b.at : Infinity))
  for (const record of sortedStatics) {
    const profile = normalizeStaticRecord(record)
    if (!profile) continue
    const hash = profile.contentHash ?? legacyStaticFingerprint(record, profile)
    if (hash && typeof record.windowId === 'string' && record.windowId.length > 0) {
      staticByWindowId.set(record.windowId, { hash, profile, at: isFiniteTs(record.at) ? record.at : null })
    }
    if (!isFiniteTs(record.at)) continue
    if (!hash || hash === lastHash) continue
    lastHash = hash
    boundaries.push({ at: record.at, hash, source: 'static', profile })
  }
  const sortedEdits = [...edits]
    .filter((record) => record && isFiniteTs(record.at) && record.verdict !== 'reject')
    .sort((a, b) => a.at - b.at)
  for (const edit of sortedEdits) {
    const at = edit.at
    const hash = typeof edit.diffHash === 'string' && edit.diffHash.length > 0 ? edit.diffHash : null
    // Only deduplicate an edit against a nearby boundary when hashes agree or one side lacks a hash.
    const dup = boundaries.some((b) => Math.abs(b.at - at) <= 10_000 && (!hash || !b.hash || b.hash === hash))
    if (dup) continue
    boundaries.push({ at, hash, source: 'edit', profile: null })
  }
  boundaries.sort((a, b) => a.at - b.at)
  if (boundaries.length === 0) {
    const stats = agg([...samples])
    const scored = score([...samples], fallbackStatic)
    return [
      {
        label: 'v1',
        hash: fallbackStatic?.contentHash ?? null,
        at: isFiniteTs(samples[0]?.at) ? samples[0].at : null,
        loads: stats.loads,
        score: scored.total,
        grade: scored.grade,
        errRate: stats.errRate,
        tokensPerLoad: stats.tokensPerLoad,
        delta: null,
        regressed: false,
      },
    ]
  }
  // Assign each sample to a boundary index (or -1 for truly pre-boundary samples).
  const buckets = new Map<number, FoldedSample[]>()
  const push = (idx: number, sample: FoldedSample) => {
    const list = buckets.get(idx) ?? []
    list.push(sample)
    buckets.set(idx, list)
  }
  for (const sample of samples) {
    const winId =
      sample.sessionId && sample.callId
        ? sample.via === 'invocation'
          ? `inv:${sample.sessionId}:${sample.callId}`
          : `${sample.sessionId}:${sample.callId}`
        : null
    const boundStatic = winId ? staticByWindowId.get(winId) : undefined
    if (boundStatic) {
      if (!isFiniteTs(sample.at)) {
        const idx = boundaries.findIndex((boundary) => boundary.hash === boundStatic.hash)
        if (idx >= 0) {
          push(idx, sample)
          continue
        }
      } else {
        const boundAt = Math.max(sample.at, boundStatic.at ?? sample.at)
        let matchIdx = -1
        for (let i = 0; i < boundaries.length; i += 1) {
          if (boundaries[i].at > boundAt) break
          if (boundaries[i].hash === boundStatic.hash) matchIdx = i
        }
        if (matchIdx >= 0) {
          push(matchIdx, sample)
          continue
        }
      }
    }
    if (!isFiniteTs(sample.at)) {
      push(boundaries.length - 1, sample)
      continue
    }
    if (sample.at < boundaries[0].at) {
      // Legacy async static captured right after first load folds into boundaries[0].
      if (boundaries[0].source === 'static' && sample.at >= boundaries[0].at - 5_000) {
        push(0, sample)
      } else {
        push(-1, sample)
      }
      continue
    }
    let idx = 0
    for (let i = 0; i < boundaries.length; i += 1) {
      if (sample.at >= boundaries[i].at) idx = i
      else break
    }
    push(idx, sample)
  }
  const segments: Array<{
    hash: string | null
    at: number | null
    profile: StaticQuality | null | undefined
    subset: FoldedSample[]
  }> = []
  const preSamples = buckets.get(-1) ?? []
  if (preSamples.length > 0) {
    const earliestStatic = boundaries.find((boundary) => boundary.source === 'static' && boundary.profile)
    segments.push({
      hash: null,
      at: isFiniteTs(preSamples[0]?.at) ? preSamples[0].at : null,
      profile: earliestStatic?.profile ?? fallbackStatic,
      subset: preSamples,
    })
  }
  for (let i = 0; i < boundaries.length; i += 1) {
    const subset = buckets.get(i) ?? []
    if (subset.length === 0 && i < boundaries.length - 1) continue
    segments.push({
      hash: boundaries[i].hash,
      at: boundaries[i].at,
      profile: boundaries[i].profile ?? fallbackStatic,
      subset,
    })
  }
  const out: SkillVersion[] = []
  let prevScored: SkillVersion | null = null
  let prevReliable: SkillVersion | null = null
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    const stats = agg(seg.subset)
    const scored = seg.subset.length > 0 ? score(seg.subset, seg.profile) : { total: null, grade: null }
    const delta =
      prevScored && typeof prevScored.score === 'number' && typeof scored.total === 'number'
        ? Math.round((scored.total - prevScored.score) * 10) / 10
        : null
    const regressed = Boolean(
      prevReliable &&
      stats.loads >= minSamples &&
      typeof prevReliable.score === 'number' &&
      typeof scored.total === 'number' &&
      scored.total <= prevReliable.score - 5,
    )
    const entry: SkillVersion = {
      label: `v${i + 1}`,
      hash: seg.hash,
      at: seg.at,
      loads: stats.loads,
      score: scored.total,
      grade: scored.grade,
      errRate: stats.errRate,
      tokensPerLoad: stats.tokensPerLoad,
      delta,
      regressed,
    }
    out.push(entry)
    if (typeof entry.score === 'number') {
      prevScored = entry
      if (entry.loads >= minSamples) prevReliable = entry
    }
  }
  return out
}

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

export interface ToolSkillConfig {
  catalogDescriptionMaxLength: number
  excludedSkills: string[]
}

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

/**
 * Ties the append-only store to the live skill catalog.
 *
 * The store is the only durable state; everything here is derived on demand.
 * Static profiles are cached and invalidated on `skills/change`.
 */
export function createAnalyzer(ctx: Host, config: AnalyzerConfig) {
  const store = new EventStore(resolveDataDir(config))
  const staticCache = new Map<string, StaticQuality | null>()
  const inflightStatic = new Map<string, Promise<StaticQuality | null>>()
  const scopeIds = new WeakMap<object, number>()
  let nextScopeId = 1
  let cacheGeneration = 0
  let reportCache: {
    stamp: string
    at: number
    gen: number
    scope: string
    catalogMaxLength: number
    report: Report
  } | null = null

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
    cacheGeneration += 1
    staticCache.clear()
    inflightStatic.clear()
    reportCache = null
  }
  const offSkillsChange = ctx.on('skills/change', invalidate)

  async function resolveReferenceIntegrity(summary: Host, definition: Host) {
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
    if (gen === cacheGeneration && staticCache.has(key)) {
      const cached = staticCache.get(key) ?? null
      return { status: cached ? 'ok' : 'unavailable', profile: cached }
    }
    try {
      const definition = await ctx.skills.get(name, options)
      if (!definition) {
        if (gen === cacheGeneration) staticCache.set(key, null)
        return { status: 'unavailable', profile: null }
      }
      const integrity = await resolveReferenceIntegrity(summary, definition)
      const profile = staticProfile(summary, definition, {
        integrity,
        catalogComplete,
        catalogDescriptionMaxLength: catalogMaxLength,
      })
      if (gen === cacheGeneration) staticCache.set(key, profile)
      return { status: profile ? 'ok' : 'unavailable', profile }
    } catch {
      return { status: 'failed', profile: null }
    }
  }

  /**
   * Prefer the live catalog (fresh after an edit) and fall back to the static
   * profile captured at load time, which is the only path that knows the
   * agent-scoped layer the skill was resolved from.
   */
  async function catalogStatic(
    name: string,
    scope?: unknown,
    catalogMaxLength: number = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  ): Promise<StaticQuality | null | undefined> {
    const gen = cacheGeneration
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
          const snapshot =
            typeof ctx.skills.snapshot === 'function'
              ? await ctx.skills.snapshot(options)
              : { skills: await ctx.skills.list(options), complete: true }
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
      if (gen === cacheGeneration && !sawError) staticCache.set(key, profile)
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
    if (!ctx?.skills) return emptyCatalogAudit('empty', true)
    const excludedSet = new Set(excludedSkills)
    let snapshot: { skills?: Host[]; complete?: boolean } | null = null
    let chosenOptions: Record<string, unknown> = {}
    let sawError = false
    for (const options of await resolveSkillLookupAttempts(ctx, scope)) {
      try {
        snapshot =
          typeof ctx.skills.snapshot === 'function'
            ? await ctx.skills.snapshot(options)
            : typeof ctx.skills.list === 'function'
              ? { skills: await ctx.skills.list(options), complete: true }
              : null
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

  function recordedStatic(records: readonly StoredRecord[], name: string): StaticQuality | null {
    let latest: StoredRecord | null = null
    for (const record of records) {
      if (!record || record.t !== 'static' || record.skill !== name || !record.static) continue
      const curAt = isFiniteTs(record.at) ? record.at : -Infinity
      const bestAt = latest && isFiniteTs(latest.at) ? latest.at : -Infinity
      if (!latest || curAt >= bestAt) latest = record
    }
    return latest ? normalizeStaticRecord(latest) : null
  }

  async function resolveStatic(
    name: string,
    records: readonly StoredRecord[] = [],
    scope?: unknown,
    catalogMaxLength: number = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  ): Promise<StaticQuality | null | undefined> {
    const profile = (await catalogStatic(name, scope, catalogMaxLength)) ?? recordedStatic(records, name)
    if (!profile || typeof profile !== 'object' || !('content' in profile)) return profile
    // old static records embedded the whole body; never surface it again
    const { content: _body, ...rest } = profile
    return rest
  }

  type Report = Awaited<ReturnType<typeof compute>>

  async function build(options: { skill?: string; sinceMs?: number; scope?: unknown } = {}): Promise<Report> {
    // The panel polls and each turn strip asks once; reuse the last report while
    // the store has not changed (EventStore.version) and settings are unchanged.
    const stamp = await store.stamp()
    const gen = cacheGeneration
    const reportScope = scopeKey(options.scope)
    const catalogMaxLength = catalogDescriptionMaxLengthOf(ctx)
    const hasFilter =
      Boolean(options.skill) || (typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs))
    if (
      !hasFilter &&
      reportCache &&
      reportCache.gen === gen &&
      reportCache.scope === reportScope &&
      reportCache.catalogMaxLength === catalogMaxLength &&
      reportCache.stamp === stamp &&
      Date.now() - reportCache.at < 2000
    ) {
      return reportCache.report
    }
    const report = await compute(options, gen, catalogMaxLength)
    if (!hasFilter && gen === cacheGeneration) {
      reportCache = { stamp, at: Date.now(), gen, scope: reportScope, catalogMaxLength, report }
    }
    return report
  }

  async function compute(
    options: { skill?: string; sinceMs?: number; scope?: unknown },
    gen = cacheGeneration,
    catalogMaxLength: number = DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH,
  ) {
    const allRecords = await store.readAll()
    const sinceMs = typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs) ? options.sinceMs : null
    const scope = options.scope
    const records =
      sinceMs === null
        ? allRecords
        : allRecords.filter(
            (record) =>
              record &&
              (record.t === 'edit' ||
                record.t === 'static' ||
                !Number.isFinite(Number(record.at)) ||
                Number(record.at) >= sinceMs),
          )
    const folded = foldSamples(records)
    // The catalog audit describes the installed catalog, so "active" means any
    // all-time telemetry, not only samples inside a sinceMs range window.
    const activeNames = new Set((sinceMs === null ? folded : foldSamples(allRecords)).map((group) => group.skill))
    const weights = normalizeWeights(config.weights)
    const thresholds = resolveThresholds(config.thresholds)
    const minSamples = config.minSamples ?? 3

    const editsChronological = records.filter((record) => record && record.t === 'edit')
    const edits = [...editsChronological].reverse().slice(0, 30)
    const entries = []
    for (const group of folded) {
      if (options.skill && options.skill !== group.skill) continue
      const cacheReadWeight = config.cacheReadWeight ?? 0
      const tokenBudgetPerLoad = config.tokenBudgetPerLoad ?? 20000
      const stats = aggregate(group.samples, { cacheReadWeight })
      const sp = await resolveStatic(group.skill, records, scope, catalogMaxLength)
      // The point estimate and every bootstrap draw must use the same scoring
      // options, or the interval can exclude the score it belongs to.
      const scoreSamples = (samples: FoldedSample[], overrideStatic?: StaticQuality | null) =>
        scoreSkill({
          stats: aggregate(samples, { cacheReadWeight }),
          static: overrideStatic !== undefined ? overrideStatic : sp,
          weights,
          thresholds,
          minSamples,
          tokenBudgetPerLoad,
        })
      const score: ReturnType<typeof scoreSamples> & { ci: Interval95 | null } = {
        ...scoreSamples(group.samples),
        ci: null,
      }
      score.ci = bootstrapCI(group.samples, (draw) => scoreSamples(draw).total, {
        resamples: config.ciResamples ?? 200,
        seed: hashSeed(group.skill),
      })
      // Percentile intervals can exclude the point estimate under skew (mean vs
      // median). Expand defensively so the board never shows "88 ± [90,95]".
      if (score.ci && typeof score.total === 'number') {
        score.ci.low = Math.min(score.ci.low, Math.floor(score.total * 10) / 10)
        score.ci.high = Math.max(score.ci.high, Math.ceil(score.total * 10) / 10)
      }
      // Last few per-load scores for the panel sparkline. One sample is scored
      // with the same options as the aggregate; capped so the payload stays small.
      const trend = group.samples
        .slice(-12)
        .map((sample) => {
          const point = scoreSamples([sample])
          return point.total !== null && Number.isFinite(point.total)
            ? {
                at: Number.isFinite(Number(sample.at)) ? Number(sample.at) : null,
                total: Math.round(point.total * 10) / 10,
              }
            : null
        })
        .filter((point) => point !== null)
      const windows = group.samples.map((sample) => sample.window).filter((window) => window !== null)
      const skillEdits = editsChronological.filter((record) => record.skill === group.skill)
      const scoreSubset = (subset: FoldedSample[]): number | null => {
        const total = scoreSamples(subset).total
        return typeof total === 'number' ? total : null
      }
      const editImpact = editImpactOf({
        edits: skillEdits,
        samples: group.samples,
        minimum: minSamples,
        score: scoreSubset,
        ci: (subset) =>
          bootstrapCI(subset, (draw) => scoreSamples(draw).total, {
            resamples: config.ciResamples ?? 200,
            seed: hashSeed(group.skill + ':edit'),
          }),
      })
      const editHistory = editHistoryOf({ edits: skillEdits, samples: group.samples, score: scoreSubset })
      const skillStatics = records.filter((record) => record && record.t === 'static' && record.skill === group.skill)
      const versions = skillVersionsOf({
        statics: skillStatics,
        edits: skillEdits,
        samples: group.samples,
        fallbackStatic: sp,
        score: scoreSamples,
        aggregate: (subset) => aggregate(subset, { cacheReadWeight }),
        minSamples,
      })
      const advice = buildAdvice({
        stats,
        static: sp,
        score,
        minSamples,
        windows,
        editImpact,
        gating: config.adviceNoiseFloor !== false,
        tokenBudgetPerLoad: config.tokenBudgetPerLoad ?? 20000,
        pruneMinLoads: config.pruneMinLoads ?? 12,
        pruneMaxScore: config.pruneMaxScore ?? 60,
      })
      const accepted = skillEdits.filter((record) => record.verdict === 'accept').length
      const adviceBudget = annealedBudget(accepted, {
        max: config.editBudgetMax ?? 4,
        min: config.editBudgetMin ?? 1,
        horizon: config.editBudgetHorizon ?? 6,
      })
      const exploration = explorationDirective(skillEdits, { window: config.noveltyWindow ?? 2 })
      const modelMix = modelMixOf(stats.models)
      const byModel = new Map<string, FoldedSample[]>()
      for (const sample of group.samples) {
        const m = sample.window?.model
        if (!m) continue
        const key = [m.provider, m.model].filter((x) => typeof x === 'string' && x).join('/') || 'unknown'
        const bucket = byModel.get(key) ?? []
        bucket.push(sample)
        byModel.set(key, bucket)
      }
      const modelBreakdown = [...byModel.entries()]
        .map(([model, subset]) => {
          const mStats = aggregate(subset, { cacheReadWeight })
          const mScore = scoreSamples(subset)
          return {
            model,
            loads: mStats.loads,
            score: mScore.total,
            grade: mScore.grade,
            errRate: mStats.errRate,
            tokensPerLoad: mStats.tokensPerLoad,
          }
        })
        .sort((a, b) => b.loads - a.loads || a.model.localeCompare(b.model))
      entries.push({
        skill: group.skill,
        modelMix,
        mixedModels: modelMix.filter((item) => item.model !== 'unknown').length > 1,
        modelCount: modelMix.length,
        adviceBudget,
        exploration,
        source: sp?.source ?? null,
        firstAt: group.firstAt,
        lastAt: group.lastAt,
        stats,
        staticQuality: sp,
        security: sp?.security ?? null,
        score,
        trend,
        modelBreakdown,
        editImpact,
        editHistory,
        versions,
        advice,
        topAdvice: topAdvice(advice, Math.min(config.maxAdvice ?? 3, adviceBudget)),
      })
    }
    entries.sort((a, b) => (a.score.total ?? 0) - (b.score.total ?? 0))
    const skillScores = new Map(entries.map((entry) => [entry.skill, entry.score.total]))
    const ranking = rankingOf(entries)
    const mcpRows = mcpServers(entries, thresholds)
    const mcpAdvice = buildMcpAdvice(mcpRows, {
      errorRate: typeof config.mcpErrorRatePercent === 'number' ? config.mcpErrorRatePercent / 100 : undefined,
      toolErrorRate:
        typeof config.mcpToolErrorRatePercent === 'number' ? config.mcpToolErrorRatePercent / 100 : undefined,
      p95Ms: typeof config.mcpP95Ms === 'number' ? config.mcpP95Ms : undefined,
      toolP95Ms: typeof config.mcpToolP95Ms === 'number' ? config.mcpToolP95Ms : undefined,
    })

    const stepLog = buildSteps(records, { thresholds, limit: 800 })
    const stepView = summarizeSteps(stepLog, { limit: 12 })
    const seenSteps = new Set<string>()
    const visibleSteps: Step[] = []
    for (const turn of stepView.turns) {
      for (const step of turn.steps) {
        const key = `${step.sessionId}#${step.turn}#${step.step}#${step.at}`
        if (seenSteps.has(key)) continue
        seenSteps.add(key)
        visibleSteps.push(step)
      }
    }
    visibleSteps.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    const catalog = options.skill
      ? emptyCatalogAudit()
      : await buildCatalogAudit(activeNames, gen, scope, catalogMaxLength, toolSkillConfigOf(ctx).excludedSkills)
    const report = {
      generatedAt: new Date().toISOString(),
      dataDir: store.dir,
      mcpServers: mcpRows,
      mcpAdvice,
      catalog,
      // The alert line the board draws on the latency chart must be the same
      // threshold the advice uses, otherwise the chart celebrates a server the
      // advice calls slow (or the reverse). The per-tool thresholds ship too so
      // the markdown report cannot disagree with mcpAdvice.
      mcp: {
        p95Ms: typeof config.mcpP95Ms === 'number' ? config.mcpP95Ms : null,
        errorRatePercent: typeof config.mcpErrorRatePercent === 'number' ? config.mcpErrorRatePercent : null,
        toolP95Ms: typeof config.mcpToolP95Ms === 'number' ? config.mcpToolP95Ms : null,
        toolErrorRatePercent:
          typeof config.mcpToolErrorRatePercent === 'number' ? config.mcpToolErrorRatePercent : null,
      },
      runs: runsOf(records, skillScores, thresholds, minSamples, config.ciResamples ?? 200),
      turnLoads: turnLoads(records),
      steps: visibleSteps,
      stepTurns: stepView.turns,
      stepOverall: stepView.overall,
      edits,
      validity: buildValidity(
        {
          skills: entries,
          edits,
          scoring: { minSamples: config.minSamples ?? 3, resamples: config.ciResamples ?? 200 },
          ranking,
        },
        { minSamples: config.minSamples ?? 3 },
      ),
      ranking,
      scoring: {
        weights,
        weightsPercent: percentWeights(weights),
        thresholds,
        minSamples,
        resamples: config.ciResamples ?? 200,
        rubricVersion: RUBRIC_VERSION,
        editBudgetMax: config.editBudgetMax ?? 4,
        customizable: true,
      },
      totals: {
        invocations: records.filter((r) => r && r.t === 'skill').length,
        skills: entries.length,
        closed: entries.reduce((n, e) => n + e.stats.closed, 0),
        open: entries.reduce((n, e) => n + e.stats.open, 0),
        storeError: store.failed,
      },
      skills: entries,
    }
    // Guided-optimization plans are computed once here (top 3 by expected
    // gain/cost) so the HTML board consumes data instead of invoking the
    // planner itself. The `loop` tool view still builds full plans on demand.
    const loopPlans: LoopPlans = buildLoopPlans(report, { editBudgetMax: config.editBudgetMax ?? 4 }).slice(0, 3)
    return { ...report, loopPlans }
  }

  async function buildOne(name: string, options: { scope?: unknown } = {}): Promise<Report['skills'][number] | null> {
    const report = await build({ ...options, skill: name })
    return report.skills[0] ?? null
  }

  return {
    build,
    buildOne,
    store,
    invalidate,
    resolveStatic,
    dispose() {
      try {
        if (typeof offSkillsChange === 'function') offSkillsChange()
      } catch {
        // best effort teardown
      }
    },
  }
}

export type Analyzer = ReturnType<typeof createAnalyzer>
export type Report = Awaited<ReturnType<Analyzer['build']>>
export type SkillEntry = Report['skills'][number]
