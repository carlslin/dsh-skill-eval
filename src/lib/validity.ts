/**
 * Validity dashboard: what this evidence can and cannot support.
 *
 * The honest part of an evaluator is knowing which claims are measured and
 * which are still guesses. This module derives only statistics that the stored
 * report and ledger actually contain — no extrapolation, no invented metrics.
 */

import { RUBRIC_VERSION } from './score.ts'
import type { Advice, Severity } from './types.ts'

/** The report fields validity reads; kept structural so report.ts can call it while it is still building. */
export interface ValidityInput {
  skills?: Array<{
    skill?: string
    score?: { total?: number | null; ci?: unknown; provisional?: boolean } | null
    advice?: Advice[]
    exploration?: unknown
    modelMix?: Array<{ model?: string; loads?: number }> | null
    staticQuality?: { rubricVersion?: string | null } | null
  } | null>
  edits?: Array<{ verdict?: string; dimension?: unknown; hypothesis?: unknown } | null>
  scoring?: { minSamples?: number; resamples?: number | null } | null
  ranking?: { significant?: boolean | null } | null
  generatedAt?: string | null
  dataDir?: string | null
}

export function buildValidity(report: ValidityInput | null | undefined, options: { minSamples?: number } = {}) {
  const skills = Array.isArray(report?.skills) ? report.skills : []
  const edits = Array.isArray(report?.edits) ? report.edits : []
  const minSamples = options.minSamples ?? report?.scoring?.minSamples ?? 3
  const resamples = report?.scoring?.resamples ?? null

  const withCI = skills.filter((entry) => entry?.score?.ci).length
  const provisional = skills.filter((entry) => entry?.score?.provisional).length
  const withoutCI = skills.filter((entry) => !entry?.score?.ci)
  const noCIProvisional = withoutCI.filter((entry) => entry?.score?.provisional).length
  const noCIOther = withoutCI.length - noCIProvisional
  const ranked = report?.ranking?.significant
  const adviceCounts: Record<Severity, number> = { critical: 0, warning: 0, info: 0 }
  for (const entry of skills) {
    for (const item of entry?.advice ?? []) {
      if (adviceCounts[item.severity] !== undefined) adviceCounts[item.severity] += 1
    }
  }

  const ledger: {
    total: number
    accept: number
    warn: number
    reject: number
    unreviewed: number
    dimensions: Record<string, number>
    withHypothesis: number
  } = {
    total: 0,
    accept: 0,
    warn: 0,
    reject: 0,
    unreviewed: 0,
    dimensions: Object.create(null),
    withHypothesis: 0,
  }
  const VERDICTS = new Set(['accept', 'warn', 'reject'])
  for (const entry of edits) {
    if (entry && entry.verdict && VERDICTS.has(entry.verdict)) {
      ledger[entry.verdict as 'accept' | 'warn' | 'reject'] += 1
      if (typeof entry.dimension === 'string' && entry.dimension) {
        ledger.dimensions[entry.dimension] = (ledger.dimensions[entry.dimension] ?? 0) + 1
      }
      if (entry.hypothesis) ledger.withHypothesis += 1
    } else if (entry?.verdict === 'unreviewed') {
      ledger.unreviewed += 1
    }
  }
  ledger.total = ledger.accept + ledger.warn + ledger.reject

  const explorable = skills.filter((entry) => entry?.exploration).length
  const actionable = skills.filter((entry) =>
    (entry?.advice ?? []).some((item) => item.severity === 'critical' || item.severity === 'warning'),
  ).length

  const canSay: string[] = []
  const cannotSay: string[] = []
  if (skills.length > 0) canSay.push(`scores for ${skills.length} skill(s) from recorded loads`)
  if (withCI > 0) canSay.push(`95% intervals for ${withCI} skill(s) (bootstrap resamples: ${resamples ?? 'unknown'})`)
  if (ranked === false) canSay.push('at least two skills are a statistical tie')
  if (ledger.accept > 0) canSay.push(`${ledger.accept} edit(s) screened and accepted before applying`)
  if (ledger.unreviewed > 0)
    canSay.push(`${ledger.unreviewed} auto-detected edit(s) are unreviewed and reported separately from screened edits`)
  if (withoutCI.length > 0) {
    if (resamples === 0) {
      cannotSay.push(`${withoutCI.length} skill(s) have no interval (intervals disabled: ciResamples = 0)`)
    } else {
      if (noCIProvisional > 0) {
        cannotSay.push(
          `${noCIProvisional} skill(s) have no interval yet (n < ${minSamples}) — their score is provisional`,
        )
      }
      if (noCIOther > 0) {
        cannotSay.push(`${noCIOther} skill(s) have no interval yet (insufficient bootstrap resamples)`)
      }
    }
  }
  if (skills.length < 3) cannotSay.push('too few skills to estimate a ranking or a cross-skill baseline')
  const mixedModels = skills.filter(
    (entry) =>
      (entry?.modelMix?.filter((item) => typeof item?.model === 'string' && item.model !== 'unknown').length ?? 0) > 1,
  ).length
  if (mixedModels > 0) {
    canSay.push('model mix recorded for ' + mixedModels + ' skill(s)')
    cannotSay.push(
      'model-conditional effect: ' +
        mixedModels +
        ' skill(s) mix more than one model; per-model estimates need at least ' +
        minSamples +
        ' loads per model',
    )
  }
  const staleStatic = skills.filter(
    (entry) => entry?.staticQuality && entry.staticQuality.rubricVersion !== RUBRIC_VERSION,
  ).length
  if (staleStatic > 0)
    cannotSay.push(
      staleStatic +
        ' skill(s) show a static score recorded under an older rubric version; reload the skill to re-score it',
    )
  cannotSay.push(
    'net benefit vs. not loading the skill: needs an ablation (same task with the skill off) or a randomized comparison',
  )
  cannotSay.push('attribution of a score change to the model vs. the skill: needs a model-era boundary')
  cannotSay.push(
    'score comparisons across rubric versions: re-baseline after a rubric change instead of comparing the old and new scores',
  )
  cannotSay.push('before/after effect of an edit: needs the same skill measured across the edit boundary')
  cannotSay.push('token cost of a skill the model did not actually load')

  const canSayZh: string[] = []
  const cannotSayZh: string[] = []
  if (skills.length > 0) canSayZh.push(`基于已记录加载的 ${skills.length} 个技能分数`)
  if (withCI > 0) canSayZh.push(`${withCI} 个技能的 95% 区间（bootstrap 重采样：${resamples ?? '未知'}）`)
  if (ranked === false) canSayZh.push('至少两个技能在统计上打平')
  if (ledger.accept > 0) canSayZh.push(`${ledger.accept} 项改动在应用前经过审查并被接受`)
  if (ledger.unreviewed > 0) canSayZh.push(`${ledger.unreviewed} 项自动检测到的改动未经审查，已与已审查的改动分开报告`)
  if (withoutCI.length > 0) {
    if (resamples === 0) {
      cannotSayZh.push(`${withoutCI.length} 个技能没有区间（区间计算已关闭：ciResamples = 0）`)
    } else {
      if (noCIProvisional > 0) {
        cannotSayZh.push(`${noCIProvisional} 个技能还没有区间（样本 < ${minSamples}），分数是临时值`)
      }
      if (noCIOther > 0) {
        cannotSayZh.push(`${noCIOther} 个技能还没有区间（有效 bootstrap 重采样不足）`)
      }
    }
  }
  if (skills.length < 3) cannotSayZh.push('技能太少，无法估计排名或跨技能基线')
  if (mixedModels > 0) {
    canSayZh.push(mixedModels + ' 个技能记录了模型组合')
    cannotSayZh.push(
      '模型条件效果：' + mixedModels + ' 个技能混合了多个模型；每个模型至少需要 ' + minSamples + ' 次加载',
    )
  }
  if (staleStatic > 0) cannotSayZh.push(staleStatic + ' 个技能的静态分来自旧版评分规则；重新加载该技能即可按新规则重算')
  cannotSayZh.push('相对不加载该技能的净收益：需要 ablation（同一任务关掉技能再跑）或随机对照')
  cannotSayZh.push('分数变化归因于模型还是技能：需要模型边界')
  cannotSayZh.push('评分规则版本之间的分数比较：规则变更后要重新建立基线，不要直接比新旧分数')
  cannotSayZh.push('改动前后的效果：需要在改动边界两侧对同一技能测量')
  cannotSayZh.push('模型并未真正加载的技能其 token 成本')

  return {
    generatedAt: report?.generatedAt ?? null,
    dataDir: report?.dataDir ?? null,
    coverage: { skills: skills.length, withCI, provisional, actionable, explorable },
    ranking: {
      significant: ranked === true,
      unknown: ranked === null || ranked === undefined,
      significantReported: ranked !== undefined,
    },
    advice: adviceCounts,
    ledger,
    canSay,
    cannotSay,
    canSayZh,
    cannotSayZh,
  }
}

export function renderValidityMarkdown(validity: ReturnType<typeof buildValidity> | null | undefined): string {
  if (!validity) return '## Validity\n\nno report yet'
  const c = validity.coverage
  const l = validity.ledger
  const lines = [
    '## Validity — what the evidence supports',
    '',
    `coverage: **${c.skills}** skill(s) · **${c.withCI}** with 95% intervals · **${c.provisional}** provisional · **${c.actionable}** with an actionable fix`,
    `ranking: ${
      validity.ranking.unknown
        ? 'not enough evidence (fewer than two 95% intervals)'
        : validity.ranking.significant
          ? '**significant**'
          : 'not significant (intervals overlap)'
    }`,
    `advice: ${validity.advice.critical} critical · ${validity.advice.warning} warning · ${validity.advice.info} info`,
    `ledger: ${l.total} edit(s) screened — ${l.accept} accept · ${l.warn} warn · ${l.reject} reject` +
      (l.unreviewed > 0 ? ` · ${l.unreviewed} unreviewed` : '') +
      (Object.keys(l.dimensions).length > 0
        ? ` · dimensions: ${Object.entries(l.dimensions)
            .map(([key, count]) => `${key}×${count}`)
            .join(', ')}`
        : ''),
    '',
    '### Can say',
    ...validity.canSay.map((item) => `- ${item}`),
    '',
    '### Cannot say yet',
    ...validity.cannotSay.map((item) => `- ${item}`),
  ]
  if (validity.coverage.explorable > 0) {
    lines.push('', `exploration: ${c.explorable} skill(s) stuck on one dimension — see \`/skill-eval loop all\``)
  }
  return lines.join('\n')
}
