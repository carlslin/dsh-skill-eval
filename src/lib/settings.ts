/**
 * Runtime settings module.
 *
 * The plugin config lives in the profile, which is not editable from a browser.
 * This module keeps one declarative field specification, validates overrides
 * (including effective weight sum and descending grade bands), commits them
 * atomically to `settings.json`, builds the client settings payload, and
 * renders the standalone HTML config page.
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { escapeHtml as escape } from './html.ts'
import { normalizeBasePath } from './http.ts'
import { DEFAULT_THRESHOLDS } from './score.ts'
import { ensurePrivateDir, withFileLock, writePrivateAtomic } from './store.ts'
import type { Json } from './types.ts'

export type SettingsGroupId = 'scoring' | 'cost' | 'advice' | 'mcp' | 'snapshots'

export interface SettingsField {
  key: string
  label: string
  type: 'number' | 'boolean'
  default: number | boolean
  min?: number
  max?: number
  step?: number
  help?: string
  helpZh?: string
  unit?: string
  unitZh?: string
  group?: string
  groupZh?: string
}

interface SettingsSpecEntry {
  key: string
  label: string
  labelZh: string
  type: 'number' | 'boolean'
  default: number | boolean
  integer?: boolean
  min?: number
  max?: number
  step?: number
  help: string
  helpZh: string
  unit?: string
  group: SettingsGroupId
}

/** Units are stored in English; the Chinese page and the in-panel form use these. */
export const UNIT_ZH: Record<string, string> = {
  loads: '次加载',
  tokens: 'token',
  edits: '次修改',
  calls: '次调用',
  boards: '块看板',
}

export function unitLabel(unit: string | null | undefined, zh: boolean): string {
  if (!unit) return ''
  return zh ? (UNIT_ZH[unit] ?? unit) : unit
}

const GROUP_DEFS: ReadonlyArray<{ id: SettingsGroupId; title: string; titleZh: string }> = [
  { id: 'scoring', title: 'Scoring', titleZh: '评分权重与阈值' },
  { id: 'cost', title: 'Cost', titleZh: '成本' },
  { id: 'advice', title: 'Advice & lifecycle', titleZh: '建议与生命周期' },
  { id: 'mcp', title: 'MCP', titleZh: 'MCP' },
  { id: 'snapshots', title: 'Snapshots & output', titleZh: '快照与输出' },
]

const GROUP_DEF_BY_ID = new Map(GROUP_DEFS.map((group) => [group.id, group]))

const INT = (min: number, max: number, step = 1) => ({ type: 'number' as const, integer: true, min, max, step })
const NUM = (min: number, max: number, step: number) => ({ type: 'number' as const, integer: false, min, max, step })
const BOOL = { type: 'boolean' as const }

/** Single declarative specification for every editable setting. */
const SETTINGS_SPEC: readonly SettingsSpecEntry[] = [
  {
    key: 'weights.static',
    group: 'scoring',
    default: 30,
    label: 'weight: static',
    labelZh: '权重：静态质量',
    ...NUM(0, 100, 5),
    unit: '%',
    help: 'Weight of the authoring-quality dimension.',
    helpZh: '静态质量维度的权重。',
  },
  {
    key: 'weights.reliability',
    group: 'scoring',
    default: 25,
    label: 'weight: reliability',
    labelZh: '权重：可靠性',
    ...NUM(0, 100, 5),
    unit: '%',
    help: 'Weight of load success and follow-up errors.',
    helpZh: '加载成功率与后续错误的权重。',
  },
  {
    key: 'weights.effectiveness',
    group: 'scoring',
    default: 30,
    label: 'weight: effectiveness',
    labelZh: '权重：有效性',
    ...NUM(0, 100, 5),
    unit: '%',
    help: 'Weight of user corrections and ignored loads.',
    helpZh: '用户纠正与加载后忽略的权重。',
  },
  {
    key: 'weights.efficiency',
    group: 'scoring',
    default: 15,
    label: 'weight: efficiency',
    labelZh: '权重：效率',
    ...NUM(0, 100, 5),
    unit: '%',
    help: 'Weight of tool calls, latency and tokens.',
    helpZh: '工具调用、延迟与 token 的权重。',
  },
  {
    key: 'thresholds.excellent',
    group: 'scoring',
    default: 90,
    label: 'grade A ≥',
    labelZh: 'A 级下限',
    ...INT(1, 100),
    help: 'Total score needed to reach grade A.',
    helpZh: '总分达到多少才算 A 级。',
  },
  {
    key: 'thresholds.good',
    group: 'scoring',
    default: 80,
    label: 'grade B ≥',
    labelZh: 'B 级下限',
    ...INT(1, 100),
    help: 'Total score needed to reach grade B.',
    helpZh: '总分达到多少才算 B 级。',
  },
  {
    key: 'thresholds.pass',
    group: 'scoring',
    default: 70,
    label: 'grade C ≥',
    labelZh: 'C 级下限',
    ...INT(1, 100),
    help: 'Total score needed to reach grade C.',
    helpZh: '总分达到多少才算 C 级。',
  },
  {
    key: 'minSamples',
    group: 'scoring',
    default: 3,
    label: 'min samples for an interval',
    labelZh: '给区间所需最小样本',
    ...INT(1, 100),
    unit: 'loads',
    help: 'Loads before an interval and grade become stable.',
    helpZh: '达到多少加载后区间与等级才算稳定。',
  },
  {
    key: 'windowToolCalls',
    group: 'advice',
    default: 12,
    label: 'window evidence limit (tool calls)',
    labelZh: '窗口证据上限 (调用数)',
    ...INT(1, 200),
    unit: 'calls',
    help: 'Tool calls after a load that still count as evidence (applies immediately).',
    helpZh: '加载后多少次工具调用仍计为证据（立即生效）。',
  },
  {
    key: 'windowTtlMs',
    group: 'advice',
    default: 1_800_000,
    label: 'window TTL (ms)',
    labelZh: '窗口有效期 (ms)',
    ...INT(60000, 86400000, 60000),
    unit: 'ms',
    help: 'How long an open window keeps waiting for follow-up work.',
    helpZh: '打开的窗口等待后续工作多久。',
  },
  {
    key: 'maxAdvice',
    group: 'scoring',
    default: 3,
    label: 'max actionable fixes per report',
    labelZh: '每轮最多可行动建议',
    ...INT(1, 10),
    help: 'Actionable fixes shown per skill.',
    helpZh: '每个技能展示的可行动修复数。',
  },
  {
    key: 'ciResamples',
    group: 'scoring',
    default: 200,
    label: 'bootstrap resamples',
    labelZh: 'bootstrap 重采样次数',
    ...INT(0, 2000),
    help: 'Bootstrap resamples for the 95% interval (0 disables it; high values cost CPU per report).',
    helpZh: '95% 区间的 bootstrap 重采样次数（0 关闭；数值越大每次报告越耗 CPU）。',
  },
  {
    key: 'tokenBudgetPerLoad',
    group: 'cost',
    default: 20_000,
    label: 'token budget per load',
    labelZh: '单次加载 token 预算',
    ...INT(1000, 1000000, 1000),
    unit: 'tokens',
    help: 'Billable tokens one load may cost before efficiency reacts.',
    helpZh: '单次加载可计费 token 预算，超出会拉低效率分。',
  },
  {
    key: 'cacheReadWeight',
    group: 'cost',
    default: 0,
    label: 'cached input weight',
    labelZh: '缓存命中折算权重',
    ...NUM(0, 1, 0.05),
    help: 'How much a cached input token counts against the budget.',
    helpZh: '缓存输入 token 折算进预算的比例。',
  },
  {
    key: 'pruneMinLoads',
    group: 'advice',
    default: 12,
    label: 'prune after N loads',
    labelZh: '剪枝所需加载次数',
    ...INT(1, 100),
    unit: 'loads',
    help: 'Loads required before a prune recommendation appears.',
    helpZh: '出现剪枝建议前所需的加载次数。',
  },
  {
    key: 'pruneMaxScore',
    group: 'advice',
    default: 60,
    label: 'prune below score',
    labelZh: '低于该分数进入剪枝候选',
    ...INT(0, 100),
    help: 'Score below which a well-sampled skill is a prune candidate.',
    helpZh: '样本充足时，低于该分数会成为剪枝候选。',
  },
  {
    key: 'editBudgetMax',
    group: 'advice',
    default: 4,
    label: 'edit budget max',
    labelZh: '编辑预算上限',
    ...INT(1, 10),
    unit: 'edits',
    help: 'Concurrent edits a first-round skill may carry.',
    helpZh: '首轮技能允许同时改动的数量。',
  },
  {
    key: 'editBudgetMin',
    group: 'advice',
    default: 1,
    label: 'edit budget min',
    labelZh: '编辑预算下限',
    ...INT(1, 10),
    unit: 'edits',
    help: 'Floor after the budget anneals.',
    helpZh: '预算退火后的下限。',
  },
  {
    key: 'editBudgetHorizon',
    group: 'advice',
    default: 6,
    label: 'budget anneal horizon',
    labelZh: '预算退火跨度',
    ...INT(1, 30),
    unit: 'edits',
    help: 'Accepted edits over which the budget anneals to its minimum.',
    helpZh: '编辑预算退火到下限所需的已接受改动数。',
  },
  {
    key: 'noveltyWindow',
    group: 'advice',
    default: 2,
    label: 'exploration window',
    labelZh: '探索窗口',
    ...INT(2, 10),
    help: 'Consecutive same-dimension edits that trigger exploration.',
    helpZh: '连续同维度改动达到多少次时触发探索转向。',
  },
  {
    key: 'mcpErrorRatePercent',
    group: 'mcp',
    default: 20,
    label: 'MCP error-rate alert %',
    labelZh: 'MCP 错误率告警 %',
    ...INT(1, 100),
    help: 'MCP server error rate that raises a critical fix.',
    helpZh: 'MCP 服务器错误率达到多少时给出 critical 修复。',
  },
  {
    key: 'mcpToolErrorRatePercent',
    group: 'mcp',
    default: 30,
    label: 'MCP tool error-rate alert %',
    labelZh: 'MCP 工具错误率告警 %',
    ...INT(1, 100),
    help: 'Single MCP tool error rate that raises a warning.',
    helpZh: '单个 MCP 工具错误率达到多少时告警。',
  },
  {
    key: 'mcpP95Ms',
    group: 'mcp',
    default: 3000,
    label: 'MCP p95 alert (ms)',
    labelZh: 'MCP p95 告警 (ms)',
    ...INT(100, 600000),
    unit: 'ms',
    help: 'MCP server p95 latency that raises a slow-server warning.',
    helpZh: 'MCP 服务器 p95 延迟达到多少时告警。',
  },
  {
    key: 'mcpToolP95Ms',
    group: 'mcp',
    default: 5000,
    label: 'MCP tool p95 alert (ms)',
    labelZh: 'MCP 工具 p95 告警 (ms)',
    ...INT(100, 600000),
    unit: 'ms',
    help: 'Single MCP tool p95 latency that raises a slow-tool warning.',
    helpZh: '单个 MCP 工具 p95 延迟达到多少时告警。',
  },
  {
    key: 'adviceNoiseFloor',
    group: 'advice',
    default: true,
    label: 'advice noise floor',
    labelZh: '建议噪声地板',
    ...BOOL,
    help: 'Only keep a rate-based severity when it clears its 95% interval.',
    helpZh: '只有越过 95% 区间的比例类问题才保持原严重度。',
  },
  {
    key: 'redactCorrections',
    group: 'advice',
    default: false,
    label: 'redact user corrections',
    labelZh: '脱敏用户纠正',
    ...BOOL,
    help: 'Store only a redacted placeholder for user correction text.',
    helpZh: '用户纠正只存脱敏占位符，不存原文。',
  },
  {
    key: 'countTokens',
    group: 'cost',
    default: true,
    label: 'capture token usage',
    labelZh: '采集 token 用量',
    ...BOOL,
    help: 'Attribute real provider usage to the open windows.',
    helpZh: '把真实 provider 用量归因到打开的窗口。',
  },
  {
    key: 'promptHint',
    group: 'snapshots',
    default: true,
    label: 'inject prompt hint',
    labelZh: '注入提示词',
    ...BOOL,
    help: 'Adds ~120-140 tokens/turn. The two tool schemas add ~500-670 more; off removes only the hint. Result strip, board and snapshots are 0.',
    helpZh:
      '每轮约 120–140 tokens；两个工具 schema 另约 500–670。关闭只去掉提示词，不等于零固定开销；结果条/看板/快照 0 token。',
  },
  {
    key: 'reportOnTurnEnd',
    group: 'snapshots',
    default: true,
    label: 'write snapshot every turn',
    labelZh: '每回合写快照',
    ...BOOL,
    help: 'Write latest.md/latest.json after each settled turn. Trio: latest + turns + keep.',
    helpZh: '每个结算回合后写 latest.md/latest.json。快照三件套：latest + turns + keep。',
  },
  {
    key: 'turnReports',
    group: 'snapshots',
    default: true,
    label: 'write per-turn boards',
    labelZh: '每回合写看板',
    ...BOOL,
    help: 'Write one board per settled turn under reports/turns/.',
    helpZh: '每个结算回合在 reports/turns/ 下写一块看板。',
  },
  {
    key: 'turnReportsKeep',
    group: 'snapshots',
    default: 50,
    label: 'per-turn boards to keep',
    labelZh: '看板保留数',
    ...INT(1, 500),
    unit: 'boards',
    help: 'How many per-turn boards to keep.',
    helpZh: '保留多少块按回合看板。',
  },
]

/** Every field the settings page may change, derived from SETTINGS_SPEC. */
export const SETTINGS_FIELDS: SettingsField[] = SETTINGS_SPEC.map((spec) => {
  const group = GROUP_DEF_BY_ID.get(spec.group)
  const field: SettingsField = {
    key: spec.key,
    label: spec.label,
    type: spec.type,
    default: spec.default,
    help: spec.help,
    helpZh: spec.helpZh,
    ...(spec.min !== undefined ? { min: spec.min } : {}),
    ...(spec.max !== undefined ? { max: spec.max } : {}),
    ...(spec.step !== undefined ? { step: spec.step } : {}),
    ...(spec.unit ? { unit: spec.unit, unitZh: UNIT_ZH[spec.unit] ?? spec.unit } : {}),
    ...(group ? { group: group.title, groupZh: group.titleZh } : {}),
  }
  return field
})

export const SETTINGS_DEFAULTS: Record<string, number | boolean> = Object.fromEntries(
  SETTINGS_SPEC.map((spec) => [spec.key, spec.default]),
)

export const FIELD_ZH: Record<string, string> = Object.fromEntries(
  SETTINGS_SPEC.map((spec) => [spec.key, spec.labelZh]),
)

export const SETTINGS_GROUPS = GROUP_DEFS.map((group) => ({
  title: group.title,
  titleZh: group.titleZh,
  keys: SETTINGS_SPEC.filter((spec) => spec.group === group.id).map((spec) => spec.key),
}))

const FIELD_BY_KEY = new Map(SETTINGS_FIELDS.map((field) => [field.key, field]))
const INTEGER_KEYS = new Set(SETTINGS_SPEC.filter((spec) => spec.integer).map((spec) => spec.key))

type ConfigTarget = Record<string, unknown>

const SET = (target: ConfigTarget, keyPath: string, value: unknown) => {
  const [head, leaf] = keyPath.split('.')
  if (leaf) {
    target[head] = { ...((target[head] as object | undefined) ?? {}), [leaf]: value }
  } else {
    target[head] = value
  }
}

const THRESHOLD_KEYS = ['thresholds.excellent', 'thresholds.good', 'thresholds.pass'] as const
type ThresholdLeaf = 'excellent' | 'good' | 'pass'

function parseFiniteThreshold(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  if (typeof raw === 'string' && raw.trim() !== '') {
    const value = Number(raw)
    return Number.isFinite(value) ? value : undefined
  }
  return undefined
}

/** Read a base threshold from a config-shaped object, flat settings map, or band object. */
function baseThreshold(base: unknown, leaf: ThresholdLeaf): number | undefined {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return undefined
  const raw = base as Record<string, unknown>
  const flat = parseFiniteThreshold(raw[`thresholds.${leaf}`])
  if (flat !== undefined) return flat
  const nested = raw.thresholds
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const value = parseFiniteThreshold((nested as Record<string, unknown>)[leaf])
    if (value !== undefined) return value
  }
  return parseFiniteThreshold(raw[leaf])
}

/**
 * The settings form only submits changed fields, so merge the patch over the
 * live config before checking the sum — otherwise saving a single weight
 * always fails the "positive total" gate.
 */
export function effectiveWeightError(
  values: Record<string, unknown>,
  baseWeights: Record<string, unknown> = {},
): { key: string; message: string } | null {
  const weights: Record<string, unknown> = { ...baseWeights }
  for (const [key, value] of Object.entries(values ?? {})) {
    if (key.startsWith('weights.')) weights[key.slice('weights.'.length)] = value
  }
  const sum = ['static', 'reliability', 'effectiveness', 'efficiency'].reduce(
    (total, dimension) => total + (Number(weights[dimension]) || 0),
    0,
  )
  return sum > 0 ? null : { key: 'weights.total', message: 'weights sum must be positive' }
}

/**
 * Parse and validate submitted values.
 *
 * `base` is an optional current config/settings shape used to validate
 * partial threshold updates (excellent >= good >= pass) against the existing
 * grade bands. Without it the defaults fill the missing bands.
 */
export function normalizeSettings(
  input: Record<string, unknown> | null | undefined,
  base?: unknown,
): {
  values: Record<string, unknown>
  errors: Array<{ key: string; message: string }>
} {
  const values: Record<string, unknown> = {}
  const errors: Array<{ key: string; message: string }> = []
  for (const [key, raw] of Object.entries(input ?? {})) {
    const field = FIELD_BY_KEY.get(key)
    if (!field) continue
    if (field.type === 'boolean') {
      values[key] = raw === true || raw === 'on' || raw === 'true' || raw === '1'
      continue
    }
    const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN
    if (!Number.isFinite(num)) {
      errors.push({ key, message: `not a number: ${String(raw)}` })
      continue
    }
    if (num < (field.min ?? -Infinity) || num > (field.max ?? Infinity)) {
      errors.push({ key, message: `out of range ${field.min}..${field.max}` })
      continue
    }
    if (INTEGER_KEYS.has(key) && !Number.isInteger(num)) {
      errors.push({ key, message: 'must be an integer' })
      continue
    }
    values[key] = num
  }
  const weights = ['static', 'reliability', 'effectiveness', 'efficiency'].filter(
    (name) => typeof values[`weights.${name}`] === 'number',
  )
  if (weights.length === 4) {
    const sum = weights.reduce((total, name) => total + (values[`weights.${name}`] as number), 0)
    if (sum <= 0) {
      errors.push({ key: 'weights.total', message: 'weights sum must be positive' })
      // An invalid all-zero weight set must not leak into the applied config.
      for (const name of weights) delete values[`weights.${name}`]
    }
  }
  // Grade bands must stay descending; otherwise the saved values would be
  // silently reordered by resolveThresholds while the UI still shows the
  // unsorted numbers. Partial updates are checked against the current base
  // (or the defaults when no base is supplied); one error covers the whole set
  // and the provided threshold values are dropped.
  if (THRESHOLD_KEYS.some((key) => typeof values[key] === 'number')) {
    const effective = {
      excellent:
        typeof values['thresholds.excellent'] === 'number'
          ? (values['thresholds.excellent'] as number)
          : (baseThreshold(base, 'excellent') ?? DEFAULT_THRESHOLDS.excellent),
      good:
        typeof values['thresholds.good'] === 'number'
          ? (values['thresholds.good'] as number)
          : (baseThreshold(base, 'good') ?? DEFAULT_THRESHOLDS.good),
      pass:
        typeof values['thresholds.pass'] === 'number'
          ? (values['thresholds.pass'] as number)
          : (baseThreshold(base, 'pass') ?? DEFAULT_THRESHOLDS.pass),
    }
    if (effective.excellent < effective.good || effective.good < effective.pass) {
      errors.push({ key: 'thresholds.order', message: 'thresholds must satisfy excellent >= good >= pass' })
      for (const key of THRESHOLD_KEYS) delete values[key]
    }
  }
  // Snapshot trio as one object: settings.json (or the settings route) may use
  // snapshots.latest/turns/keep, or a nested snapshots: {latest, turns, keep}
  // object, instead of the three flat keys. Dotted keys win over the nested
  // object when both are present.
  const nested =
    input && typeof input.snapshots === 'object' && input.snapshots !== null && !Array.isArray(input.snapshots)
      ? (input.snapshots as Record<string, unknown>)
      : null
  const trio: Record<string, string> = {
    'snapshots.latest': 'reportOnTurnEnd',
    'snapshots.turns': 'turnReports',
    'snapshots.keep': 'turnReportsKeep',
  }
  for (const [alias, flat] of Object.entries(trio)) {
    const leaf = alias.slice('snapshots.'.length)
    const source = input as Record<string, unknown> | null | undefined
    const raw = source?.[alias] !== undefined ? source[alias] : nested?.[leaf]
    if (raw === undefined) continue
    if (flat === 'turnReportsKeep') {
      const num =
        typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : NaN
      const field = FIELD_BY_KEY.get(flat)
      if (
        !Number.isFinite(num) ||
        !Number.isInteger(num) ||
        num < (field?.min ?? -Infinity) ||
        num > (field?.max ?? Infinity)
      ) {
        errors.push({ key: alias, message: `out of range ${field?.min}..${field?.max}` })
        continue
      }
      values[flat] = num
      continue
    }
    values[flat] = raw === true || raw === 'on' || raw === 'true' || raw === '1'
  }
  return { values, errors }
}

/**
 * Parse an HTML form body. Unchecked checkboxes are simply absent from a form
 * POST, so booleans must default to false — otherwise "turn this off" can
 * never be saved from the plain web settings page.
 */
export function parseFormSettings(body: string | null | undefined): Record<string, string | boolean> {
  const submitted: Record<string, string | boolean> = Object.fromEntries(new URLSearchParams(body ?? ''))
  // Only a submission from our own full form may turn absent checkboxes into
  // false. A partial POST (other clients, CSRF) must leave prior values alone.
  const fullForm = submitted.__full_form === '1'
  delete submitted.__full_form
  if (fullForm) {
    for (const field of SETTINGS_FIELDS) {
      if (field.type === 'boolean' && !(field.key in submitted)) submitted[field.key] = false
    }
  }
  return submitted
}

export async function loadSettings(dataDir: unknown): Promise<Record<string, unknown>> {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return {}
  try {
    const raw = await readFile(path.join(dataDir, 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

const saveQueues = new Map<string, Promise<unknown>>()

function enqueueSettingsWrite(dataDir: string, resolveValues: () => unknown): Promise<string> {
  const file = path.join(dataDir, 'settings.json')
  const previous = saveQueues.get(dataDir) ?? Promise.resolve()
  const job = previous.then(async () => {
    await ensurePrivateDir(dataDir)
    // Cross-process lock wraps the whole read-modify-write so two hosts sharing
    // one data directory never clobber each other's settings.
    return withFileLock(`${file}.lock`, async () => {
      const values = await resolveValues()
      await writePrivateAtomic(file, `${JSON.stringify(values, null, 2)}\n`)
      return file
    })
  })
  const tail = job.catch(() => {})
  saveQueues.set(dataDir, tail)
  void tail.finally(() => {
    if (saveQueues.get(dataDir) === tail) saveQueues.delete(dataDir)
  })
  return job
}

/**
 * Serialize writes and replace the file atomically: a crash mid-write leaves
 * the previous file intact instead of truncated JSON that would silently drop
 * every override.
 */
export function saveSettings(dataDir: string, values: Record<string, unknown>): Promise<string> {
  return enqueueSettingsWrite(dataDir, () => canonicalSnapshotSettings(values))
}

/**
 * Rewrite the snapshot aliases as the three canonical flat keys. The form only
 * posts flat keys, and aliases take precedence on load, so leaving a stale
 * `snapshots` object in the file would silently undo every form save after a
 * restart. Aliased values are read with the normal precedence first, then the
 * aliases are removed; unrelated keys are preserved.
 */
function canonicalSnapshotSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const nested = settings.snapshots
  const hasNested = Boolean(nested) && typeof nested === 'object' && !Array.isArray(nested)
  const aliases = ['snapshots.latest', 'snapshots.turns', 'snapshots.keep']
  if (!hasNested && !aliases.some((key) => key in settings)) return settings
  const { values } = normalizeSettings(settings)
  const next = { ...settings }
  if (typeof values.reportOnTurnEnd === 'boolean') next.reportOnTurnEnd = values.reportOnTurnEnd
  if (typeof values.turnReports === 'boolean') next.turnReports = values.turnReports
  if (typeof values.turnReportsKeep === 'number') next.turnReportsKeep = values.turnReportsKeep
  delete next.snapshots
  for (const key of aliases) delete next[key]
  return next
}

/**
 * Merge a partial patch into the settings file inside the write queue. Two
 * overlapping HTTP saves must not both read the pre-update file and drop each
 * other's field; the whole read-merge-write therefore runs as one queued job.
 * Snapshot aliases are canonicalised before the merge so a patch that only
 * carries flat trio keys is never shadowed by a stale alias on the next load.
 */
export function updateSettings(dataDir: string, patch: unknown): Promise<string> {
  return enqueueSettingsWrite(dataDir, async () => {
    const canonical = canonicalSnapshotSettings(await loadSettings(dataDir))
    const merged = {
      ...canonical,
      ...(patch && typeof patch === 'object' ? patch : {}),
    }
    return canonicalSnapshotSettings(merged)
  })
}

/** Synchronous variant used at plugin apply time (the config must exist first). */
export function loadSettingsSync(dataDir: unknown): Record<string, unknown> {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return {}
  try {
    const parsed = JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Merge flat override keys into a config-shaped object (mutates and returns it). */
export function applySettings<T extends object>(target: T, values: Record<string, unknown> | null | undefined): T {
  for (const [key, value] of Object.entries(values ?? {})) {
    if (!FIELD_BY_KEY.has(key)) continue
    SET(target as ConfigTarget, key, value)
  }
  return target
}

/** Current effective value for one field, from a config-shaped object. */
export function readSetting(config: object | null | undefined, key: string): unknown {
  const [head, leaf] = key.split('.')
  const top = (config as ConfigTarget | null | undefined)?.[head]
  if (leaf) return (top as ConfigTarget | null | undefined)?.[leaf]
  return top
}

export interface SettingsFieldView {
  key: string
  label?: string
  labelZh?: string
  default?: number | boolean
  value?: unknown
  [extra: string]: unknown
}

export interface SettingsPages {
  board: string
  config: string
}

/** Payload for the native config page: fields with defaults, live values + version. */
export function buildSettingsPayload<T extends { key: string; label?: string; default?: number | boolean }>(
  fields: readonly T[],
  fieldZh: Record<string, string>,
  cfg: Json,
  version: string | null,
): {
  fields: (T & SettingsFieldView)[]
  values: Record<string, unknown>
  version: string | null
  pages: SettingsPages
} {
  const withValues: (T & SettingsFieldView)[] = fields.map((field) => {
    const raw = readSetting(cfg, field.key)
    return {
      ...field,
      labelZh: fieldZh[field.key] ?? field.label,
      value: raw === undefined ? null : raw,
    }
  })
  const dashboardPath = cfg && typeof cfg === 'object' ? (cfg as Record<string, unknown>).dashboardPath : undefined
  const base = normalizeBasePath(dashboardPath, '/skill-eval')
  const pages: SettingsPages = version
    ? { board: `${base}/board/${version}`, config: `${base}/board/${version}/config` }
    : { board: base, config: `${base}/config` }
  return {
    fields: withValues,
    values: Object.fromEntries(withValues.map((field) => [field.key, field.value])),
    version,
    pages,
  }
}

const dirCommitQueues = new Map<string, Promise<void>>()
const objectCommitQueues = new WeakMap<object, Promise<void>>()

/**
 * Validate, persist, and apply one settings submission as a single serialized
 * transaction so concurrent HTML form and JSON saves for the same directory
 * cannot race on `config`. Different data directories must not block each
 * other; in-memory instances without a directory serialize by config object.
 */
export async function commitSettings({
  settingsDir,
  input,
  config,
  onApplied,
}: {
  settingsDir: string | null
  input: Record<string, unknown>
  config: Record<string, unknown>
  onApplied?: () => void
}): Promise<{ saved: true; errors: [] } | { saved: false; errors: Array<{ key: string; message: string }> }> {
  const previous = settingsDir
    ? (dirCommitQueues.get(settingsDir) ?? Promise.resolve())
    : (objectCommitQueues.get(config) ?? Promise.resolve())
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  if (settingsDir) dirCommitQueues.set(settingsDir, current)
  else objectCommitQueues.set(config, current)
  await previous
  try {
    const { values, errors } = normalizeSettings(input, config)
    const weightError = effectiveWeightError(values, (config.weights ?? {}) as Record<string, unknown>)
    if (weightError && !errors.some((item) => item.key === 'weights.total')) errors.push(weightError)
    if (errors.length > 0) return { saved: false, errors }
    if (settingsDir) await updateSettings(settingsDir, values)
    applySettings(config, values)
    onApplied?.()
    return { saved: true, errors: [] }
  } finally {
    release()
    if (settingsDir && dirCommitQueues.get(settingsDir) === current) dirCommitQueues.delete(settingsDir)
  }
}

/** Render the configuration page. */
export function renderConfigHtml({
  config,
  base,
  saved = false,
  errors = [],
  lang = 'en',
}: {
  config: object
  base: string
  saved?: boolean
  errors?: Array<{ key: string; message: string }>
  lang?: string
}): string {
  const zh = lang === 'zh'
  const label = (def: SettingsField) => (zh && FIELD_ZH[def.key] ? FIELD_ZH[def.key] : def.label)
  const groupTitle = (group: (typeof SETTINGS_GROUPS)[number]) => (zh && group.titleZh ? group.titleZh : group.title)
  const field = (def: SettingsField) => {
    const value = readSetting(config, def.key)
    if (def.type === 'boolean') {
      const help = zh ? def.helpZh : def.help
      return `<label class="row check"><input type="checkbox" name="${def.key}" ${
        value === true ? 'checked' : ''
      }><span>${escape(label(def))}${help ? `<small>${escape(help)}</small>` : ''}</span></label>`
    }
    const help = zh ? def.helpZh : def.help
    return `<label class="row"><span class="label">${escape(label(def))}${
      help ? `<small>${escape(help)}</small>` : ''
    }</span><span class="control"><input type="number" name="${def.key}" value="${escape(value ?? '')}" min="${
      def.min
    }" max="${def.max}" step="${def.step}">${def.unit ? `<em>${escape(unitLabel(def.unit, zh))}</em>` : ''}</span></label>`
  }
  const groups = SETTINGS_GROUPS.map(
    (group) =>
      `<section><h2>${escape(groupTitle(group))}</h2>${group.keys
        .map((key) => FIELD_BY_KEY.get(key))
        .filter((def) => def !== undefined)
        .map(field)
        .join('')}</section>`,
  ).join('')
  return `<!doctype html>
<html lang="${zh ? 'zh' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${zh ? '技能评测 · 配置' : 'Skill eval · Config'}</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0 auto;padding:28px 24px 48px;font:13.5px/1.55 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f8fafc;color:#18181b;max-width:780px}
@media (prefers-color-scheme:dark){
  body{background:#09090b;color:#f4f4f5}
  section{background:#18181b!important;border-color:#27272a!important;box-shadow:none!important}
  input[type=number]{background:#09090b!important;border-color:#3f3f46!important;color:#f4f4f5!important}
  h2{color:#f4f4f5!important}
  .row{border-color:#27272a!important}
  .row small,.sub,.row .control em{color:#a1a1aa!important}
  .banner.ok{background:#14532d!important;color:#bbf7d0!important}
  .banner.err{background:#7f1d1d!important;color:#fecaca!important}
}
h1{font-size:20px;font-weight:700;letter-spacing:-0.02em;margin:0 0 6px}
.sub{color:#52525b;font-size:12.5px;margin-bottom:18px}
section{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:16px 20px;margin-bottom:12px}
h2{font-size:13.5px;font-weight:650;margin:0 0 8px;color:#18181b}
.row{display:grid;grid-template-columns:minmax(180px,1fr) 184px;gap:14px;align-items:center;font-size:12.5px;padding:10px 0;border-bottom:1px solid #f0f0f2}
.row:last-child{border-bottom:none;padding-bottom:2px}
.row .label{display:flex;flex-direction:column;gap:2px}
.row small{color:#52525b;font-size:11.5px;font-weight:400;line-height:1.4}
.row .control{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.row .control em{font-style:normal;color:#52525b;font-size:11.5px;min-width:52px;text-align:left;white-space:nowrap}
.row input[type=number]{width:108px;height:32px;padding:0 9px;border:1px solid #d4d4d8;border-radius:6px;font:inherit;text-align:right;font-variant-numeric:tabular-nums}
.row.check{grid-template-columns:24px 1fr}
button{height:32px;padding:0 16px;border-radius:6px;border:1px solid #4d6bfe;background:#4d6bfe;color:#fff;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}
button:hover{opacity:.9}
a{color:#4d6bfe;text-decoration:none;font-size:12.5px;font-weight:500}
a:hover{text-decoration:underline}
.banner{padding:10px 14px;border-radius:10px;font-size:12.5px;margin-bottom:14px}
.banner.ok{background:#dcfce7;color:#166534}
.banner.err{background:#fee2e2;color:#991b1b}
</style></head>
<body>
<h1>${zh ? '技能评测 · 配置' : 'Skill eval · Config'}</h1>
<div class="sub">${
    zh
      ? '保存到数据目录的 <code>settings.json</code>，优先于 profile 配置，立即生效并覆盖下次加载。'
      : 'Saved to <code>settings.json</code> in the data directory; it wins over the profile config and applies immediately.'
  } <a href="${escape(base)}">${zh ? '← 返回看板' : '← Board'}</a> · <a href="?lang=${zh ? 'en' : 'zh'}">${
    zh ? 'English' : '中文'
  }</a></div>
${saved ? `<div class="banner ok">${zh ? '已保存并应用。' : 'Saved and applied.'}</div>` : ''}
${
  errors.length
    ? `<div class="banner err">${
        zh ? `有 ${errors.length} 个字段未保存：` : `${errors.length} field(s) rejected: `
      }${errors.map((error) => `${escape(error.key)} (${escape(error.message)})`).join(zh ? '；' : '; ')}</div>`
    : ''
}
<form method="post" action="${escape(base)}/config">
<input type="hidden" name="__full_form" value="1">
${groups}
<button type="submit">${zh ? '保存' : 'Save'}</button>
</form>
</body></html>`
}

export const SETTINGS_FILE = 'settings.json'
