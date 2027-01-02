import test from 'node:test'
import assert from 'node:assert/strict'
import { buildValidity, renderValidityMarkdown } from '../src/lib/validity.ts'
import type { Report } from '../src/lib/report.ts'
import type { ValidityInput } from '../src/lib/validity.ts'
import { partial } from './helpers.ts'

function report(overrides = {}) {
  return partial<ValidityInput & Report>({
    generatedAt: '2026-11-15T00:00:00.000Z',
    dataDir: '/tmp/x',
    ranking: { significant: false },
    scoring: { minSamples: 3, resamples: 200 },
    skills: [
      {
        skill: 'a',
        score: { total: 70, ci: { low: 60, high: 80 }, provisional: false },
        advice: [{ severity: 'critical' }, { severity: 'info' }],
        exploration: null,
      },
      {
        skill: 'b',
        score: { total: 85, provisional: true },
        advice: [{ severity: 'warning' }],
        exploration: { stuck: 'static', suggestion: 'efficiency', reason: 'x' },
      },
    ],
    edits: [
      { verdict: 'accept', dimension: 'static', hypothesis: 'h' },
      { verdict: 'reject', dimension: 'reliability', hypothesis: '' },
      { verdict: 'warn' },
    ],
    ...overrides,
  })
}

test('validity counts coverage, advice and ledger without inventing metrics', () => {
  const validity = buildValidity(report())
  assert.deepEqual(validity.coverage, { skills: 2, withCI: 1, provisional: 1, actionable: 2, explorable: 1 })
  assert.equal(validity.ranking.significant, false)
  assert.deepEqual(validity.advice, { critical: 1, warning: 1, info: 1 })
  assert.deepEqual(
    { ...validity.ledger, dimensions: { ...validity.ledger.dimensions } },
    {
      total: 3,
      accept: 1,
      warn: 1,
      reject: 1,
      unreviewed: 0,
      dimensions: { static: 1, reliability: 1 },
      withHypothesis: 1,
    },
  )
  assert.ok(validity.cannotSay.some((line) => /no interval/.test(line)))
  assert.ok(validity.cannotSay.some((line) => /before\/after/.test(line)))
  assert.ok(validity.canSay.some((line) => /statistical tie/.test(line)))
})

test('an empty report says nothing is measurable yet', () => {
  const validity = buildValidity({ skills: [], edits: [], scoring: { minSamples: 3 } })
  assert.equal(validity.coverage.skills, 0)
  assert.equal(validity.ledger.total, 0)
  assert.ok(validity.cannotSay.length > 0)
  assert.match(renderValidityMarkdown(validity), /Cannot say yet/)
  assert.match(renderValidityMarkdown(null), /no report yet/)
})

test('the markdown dashboard is readable and cites the ledger', () => {
  const text = renderValidityMarkdown(buildValidity(report()))
  assert.match(text, /## Validity — what the evidence supports/)
  assert.match(text, /coverage: \*\*2\*\* skill\(s\)/)
  assert.match(text, /ledger: 3 edit\(s\) screened — 1 accept · 1 warn · 1 reject/)
  assert.match(text, /dimensions: static×1, reliability×1/)
  assert.match(text, /exploration: 1 skill\(s\) stuck/)
  assert.match(text, /before\/after effect of an edit/)
})

test('validity refuses net-benefit and model-conditional claims', () => {
  const report = partial<ValidityInput & Report>({
    scoring: { minSamples: 3, resamples: 200 },
    skills: [
      {
        skill: 'a',
        score: { total: 80, ci: { low: 75, high: 85 }, provisional: false },
        advice: [],
        modelMix: [
          { model: 'deepseek/v4', loads: 4 },
          { model: 'deepseek/flash', loads: 3 },
        ],
      },
    ],
  })
  const validity = buildValidity(report)
  assert.ok(validity.cannotSay.some((line) => /net benefit/.test(line)))
  assert.ok(validity.cannotSay.some((line) => /model-conditional/.test(line)))
  assert.ok(validity.cannotSay.some((line) => /model-era/.test(line)))
  assert.ok(validity.canSay.some((line) => /model mix/.test(line)))
  assert.ok(validity.cannotSay.some((line) => /rubric version/.test(line)))
  assert.ok(validity.cannotSayZh.some((line) => /净收益/.test(line)))
})

test('the unknown model bucket does not make a skill mixed', () => {
  const report = partial<ValidityInput & Report>({
    scoring: { minSamples: 3, resamples: 200 },
    skills: [
      {
        skill: 'a',
        score: { total: 80, ci: { low: 75, high: 85 }, provisional: false },
        advice: [],
        modelMix: [
          { model: 'deepseek/v4', loads: 4 },
          { model: 'unknown', loads: 2 },
        ],
      },
    ],
  })
  const validity = buildValidity(report)
  assert.equal(
    validity.canSay.some((line) => /model mix/.test(line)),
    false,
  )
  assert.equal(
    validity.cannotSay.some((line) => /model-conditional/.test(line)),
    false,
  )
})

test('validity flags static scores recorded under an older rubric', () => {
  const report = partial<ValidityInput & Report>({
    scoring: { minSamples: 3, resamples: 200 },
    skills: [{ skill: 'a', score: { total: 80 }, advice: [], staticQuality: { rubricVersion: null } }],
  })
  const validity = buildValidity(report)
  assert.ok(validity.cannotSay.some((line) => /older rubric/.test(line)))
})

test('validity does not blame minSamples when CI is disabled (resamples = 0)', () => {
  const report = partial<ValidityInput & Report>({
    scoring: { minSamples: 3, resamples: 0 },
    skills: [{ skill: 'a', score: { total: 80, ci: null, provisional: false }, advice: [] }],
  })
  const validity = buildValidity(report)
  assert.ok(
    validity.cannotSay.some((line) => /disabled|ciResamples\s*=\s*0/i.test(line)),
    'should state CI is disabled when resamples = 0',
  )
  assert.equal(
    validity.cannotSay.some((line) => /n < 3/.test(line)),
    false,
    'must not claim sample count is below minSamples when provisional is false and resamples is 0',
  )
})

test('validity counts only skills without a CI, not provisional skills that have one', () => {
  const validity = buildValidity({
    scoring: { minSamples: 3, resamples: 200 },
    skills: [
      {
        skill: 'with-ci',
        score: { total: 80, ci: { low: 70, high: 90 }, provisional: true },
        advice: [],
      },
      {
        skill: 'no-ci',
        score: { total: 70, ci: null, provisional: true },
        advice: [],
      },
    ],
  })
  assert.equal(validity.coverage.withCI, 1)
  assert.equal(validity.coverage.provisional, 2)
  const line = validity.cannotSay.find((item) => /no interval/.test(item))
  assert.ok(line)
  assert.match(line, /^1 skill\(s\) have no interval/)
  assert.doesNotMatch(line, /^2 skill/)
})

test('validity does not blame minSamples for a non-provisional skill without a CI', () => {
  const validity = buildValidity({
    scoring: { minSamples: 1, resamples: 200 },
    skills: [
      {
        skill: 'with-ci',
        score: { total: 80, ci: { low: 70, high: 90 }, provisional: false },
        advice: [],
      },
      { skill: 'no-ci', score: { total: 70, ci: null, provisional: false }, advice: [] },
    ],
  })
  const line = validity.cannotSay.find((item) => /no interval/.test(item))
  assert.ok(line)
  assert.match(line, /^1 skill\(s\) have no interval/)
  assert.doesNotMatch(line, /n < 1|provisional/)
})

test('unreviewed auto-edits are exposed separately and not counted as screened', () => {
  const validity = buildValidity(
    report({
      edits: [
        { verdict: 'accept', dimension: 'static', hypothesis: 'h' },
        { verdict: 'unreviewed', dimension: 'static', hypothesis: 'auto-detected skill change (unreviewed)' },
        { verdict: 'reject', dimension: 'reliability', hypothesis: '' },
      ],
    }),
  )
  assert.equal(validity.ledger.total, 2)
  assert.equal(validity.ledger.accept, 1)
  assert.equal(validity.ledger.warn, 0)
  assert.equal(validity.ledger.reject, 1)
  assert.equal(validity.ledger.unreviewed, 1)
  assert.equal(validity.ledger.withHypothesis, 1)
  assert.deepEqual({ ...validity.ledger.dimensions }, { static: 1, reliability: 1 })
  const text = renderValidityMarkdown(validity)
  assert.match(text, /ledger: 2 edit\(s\) screened — 1 accept · 0 warn · 1 reject · 1 unreviewed/)
  assert.doesNotMatch(text, /3 edit\(s\) screened/)
  assert.ok(validity.canSay.some((line) => /unreviewed/.test(line)))
  assert.ok(validity.canSayZh.some((line) => /未经审查/.test(line)))
})
