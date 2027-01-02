/**
 * Generic bootstrap confidence-interval helpers.
 *
 * The score is a point estimate over a handful of runs, so "88" and "88 ± 9"
 * are very different claims. Resampling the loads (with replacement) and
 * re-scoring gives an honest interval without assuming a distribution.
 *
 * Imports only `./random.ts`, so `score.ts`, `advice.ts`, `report.ts`, and
 * `runs.ts` can all share one resampling and quantile core without cycles.
 */
import { mulberry32 } from './random.ts'
import type { Interval, WindowRecord } from './types.ts'

export interface Interval95 {
  level: number
  low: number
  high: number
  resamples: number
}

const finite = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * Nearest-rank quantile on a sorted numeric array. Math.round() collapses
 * small-n intervals to a single discrete point; ceil keeps 2.5%/97.5% honest.
 */
function nearestRankQuantile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

export function bootstrapCI<T>(
  samples: readonly T[] | null | undefined,
  compute: (draw: T[]) => unknown,
  options: { resamples?: number; seed?: number; level?: number } = {},
): Interval95 | null {
  const resamples = finite(options.resamples, 200)
  const seed = finite(options.seed, 1)
  if (!Array.isArray(samples) || samples.length < 2 || resamples <= 0) return null
  const random = mulberry32(seed)
  const totals: number[] = []
  for (let i = 0; i < resamples; i += 1) {
    const draw: T[] = []
    for (let j = 0; j < samples.length; j += 1) draw.push(samples[Math.floor(random() * samples.length)])
    const value = compute(draw)
    if (typeof value === 'number' && Number.isFinite(value)) totals.push(value)
  }
  // Require at least 2 draws when resamples >= 2 (and 20 when >= 20) so a
  // multi-draw budget collapsing to 1 survivor never yields a zero-width "95% CI".
  if (totals.length === 0 || (resamples >= 2 && totals.length < 2) || (resamples >= 20 && totals.length < 20))
    return null
  totals.sort((a, b) => a - b)
  // Floor the low end and ceil the high end so the interval stays conservative
  // after the 0.1 display rounding below.
  const rawLevel = finite(options.level, 0.95)
  const level = rawLevel > 0 && rawLevel < 1 ? rawLevel : 0.95
  const alpha = (1 - level) / 2
  const low = Math.floor(nearestRankQuantile(totals, alpha) * 10) / 10
  const high = Math.ceil(nearestRankQuantile(totals, 1 - alpha) * 10) / 10
  return {
    level,
    low,
    high,
    resamples: totals.length,
  }
}

/**
 * Bootstrap interval for a call-weighted rate. Advice reports "X% of the tool
 * calls inside the window failed", so its noise floor must resample calls, not
 * the fraction of windows that contain any error: one severe window can
 * otherwise be gated away by nine clean one-call windows.
 */
export function bootstrapCallRate(
  windows: unknown,
  options: { resamples?: number; seed?: number } = {},
): Interval | null {
  const rows: WindowRecord[] = Array.isArray(windows) ? windows.filter(Boolean) : []
  const resamples = finite(options.resamples, 400)
  if (rows.length < 2 || resamples <= 0) return null
  const totalCalls = rows.reduce((sum, w) => sum + (Number(w.toolCalls) || 0), 0)
  const totalErrors = rows.reduce((sum, w) => sum + (Number(w.errors) || 0), 0)
  if (!(totalCalls > 0)) return null
  const random = mulberry32(finite(options.seed, 1))
  const rates: number[] = []
  for (let i = 0; i < resamples; i += 1) {
    let calls = 0
    let errors = 0
    for (let j = 0; j < rows.length; j += 1) {
      const w = rows[Math.floor(random() * rows.length)]
      calls += Number(w.toolCalls) || 0
      errors += Number(w.errors) || 0
    }
    if (calls > 0) rates.push(Math.min(1, Math.max(0, errors / calls)))
  }
  if (rates.length === 0) return null
  rates.sort((a, b) => a - b)
  return {
    mean: Math.min(1, Math.max(0, totalErrors / totalCalls)),
    low: nearestRankQuantile(rates, 0.025),
    high: nearestRankQuantile(rates, 0.975),
    resamples: rates.length,
    windows: rows.length,
    calls: totalCalls,
  }
}

export function bootstrapRate<T>(
  windows: readonly T[] | null | undefined,
  isHit: (row: T) => boolean,
  options: { resamples?: number; seed?: number } = {},
): Interval | null {
  const rows: T[] = Array.isArray(windows) ? windows.filter((row) => row !== null && row !== undefined) : []
  const resamples = finite(options.resamples, 400)
  if (rows.length < 2 || resamples <= 0) return null
  const random = mulberry32(finite(options.seed, 1))
  const rates: number[] = []
  for (let i = 0; i < resamples; i += 1) {
    let hits = 0
    for (let j = 0; j < rows.length; j += 1) if (isHit(rows[Math.floor(random() * rows.length)])) hits += 1
    rates.push(hits / rows.length)
  }
  rates.sort((a, b) => a - b)
  const mean = rows.filter(isHit).length / rows.length
  return {
    mean,
    low: nearestRankQuantile(rates, 0.025),
    high: nearestRankQuantile(rates, 0.975),
    resamples: rates.length,
    windows: rows.length,
  }
}
