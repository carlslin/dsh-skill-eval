import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHistory, buildImpact, renderHistoryMarkdown, renderImpactMarkdown } from '../src/lib/history.ts'
import { mcpServers, runsOf, turnLoads } from '../src/lib/runs.ts'
import type { StoredRecord } from '../src/lib/types.ts'

const now = 1_700_000_000_000

function records(
  counts: Array<{ calls: number; errors: number; corrections?: number }>,
  failurePattern: number[] = [],
) {
  const list: StoredRecord[] = []
  counts.forEach(({ calls, errors, corrections = 0 }, index) => {
    const at = now + index * 1000
    const windowId = `s:c${index}`
    list.push({
      t: 'skill',
      at,
      sessionId: 's',
      skill: 'pdf-tools',
      callId: `c${index}`,
      windowId,
      ok: true,
      loadMs: 90,
    })
    list.push({
      t: 'window',
      at,
      windowId,
      sessionId: 's',
      skill: 'pdf-tools',
      toolCalls: calls,
      errors,
      errorNames: [],
      corrections: Array.from({ length: corrections }, () => '不对'),
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
      ok: !failurePattern.includes(index),
    })
  })
  return list
}

test('history lists loads chronologically and detects improvement', () => {
  const recs = records([
    { calls: 2, errors: 2, corrections: 1 },
    { calls: 2, errors: 2 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  const history = buildHistory(recs, 'pdf-tools')
  assert.equal(history.loads.length, 4)
  assert.equal(history.loads[0].errors, 2)
  assert.equal(history.trend, 'improving', history.note)
  assert.match(history.note, /100% → 0%/)
  const text = renderHistoryMarkdown(history)
  assert.match(text, /## History — `pdf-tools`/)
  assert.match(text, /\| at \| ok \| calls \| errors \| corrections \| ms \| turn \|/)
  assert.match(renderHistoryMarkdown(buildHistory([], 'x')), /No closed window/)
})

test('history refuses a trend on too few loads', () => {
  const history = buildHistory(
    records([
      { calls: 2, errors: 0 },
      { calls: 2, errors: 1 },
    ]),
    'pdf-tools',
  )
  assert.equal(history.trend, 'not-enough-data')
  assert.match(history.note, /at least 4/)
})

test('impact pairs each screened edit with the loads before and after it', () => {
  const base = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  const editAt = now + 1_500 // between the second and third load
  base.push({
    t: 'edit',
    at: editAt,
    skill: 'pdf-tools',
    verdict: 'accept',
    dimension: 'reliability',
    hypothesis: 'fix paths',
  })
  const impact = buildImpact(base, 'pdf-tools')
  assert.equal(impact.edits, 1)
  const comparison = impact.comparisons[0]
  assert.equal(comparison.before.loads, 2)
  assert.equal(comparison.after.loads, 2)
  assert.equal(comparison.verdict, 'improved')
  assert.equal(comparison.delta, 1)
  assert.match(comparison.note, /100% → 0%/)
  const text = renderImpactMarkdown(impact)
  assert.match(text, /## Edit impact — `pdf-tools`/)
  assert.match(text, /fix paths/)
  assert.match(text, /Judgement rule/)
})

test('impact is inconclusive without two loads on each side', () => {
  const recs = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
  ])
  recs.push({ t: 'edit', at: now + 10_000, skill: 'pdf-tools', verdict: 'warn', dimension: 'static' })
  const impact = buildImpact(recs, 'pdf-tools')
  assert.equal(impact.comparisons[0].verdict, 'inconclusive')
  assert.match(impact.comparisons[0].note, /needs 2 closed loads/)
})

test('impact counts failed loads after an edit as errors, not as clean runs', () => {
  const recs = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
  ])
  recs.push({ t: 'edit', at: now + 10_000, skill: 'pdf-tools', verdict: 'accept', dimension: 'reliability' })
  for (let i = 0; i < 3; i += 1) {
    recs.push({
      t: 'skill',
      at: now + 11_000 + i * 1000,
      sessionId: 's',
      skill: 'pdf-tools',
      callId: `f${i}`,
      ok: false,
      error: 'ENOENT: SKILL.md',
    })
  }
  const comparison = buildImpact(recs, 'pdf-tools').comparisons[0]
  assert.equal(comparison.after.loads, 3)
  assert.equal(comparison.verdict, 'degraded')
})

test('impact with no edits explains the review step', () => {
  assert.match(
    renderImpactMarkdown(buildImpact(records([{ calls: 1, errors: 0 }]), 'pdf-tools')),
    /Use skill_eval_review/,
  )
})

test('impact honours custom minSamples and renders scoreImpact summary', () => {
  const base = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  base.push({
    t: 'edit',
    at: now + 1_500,
    skill: 'pdf-tools',
    verdict: 'accept',
    dimension: 'reliability',
    hypothesis: 'fix paths',
  })
  const impact = buildImpact(base, 'pdf-tools', { minSamples: 3 })
  assert.equal(impact.comparisons[0].verdict, 'inconclusive')
  assert.match(impact.comparisons[0].note, /needs 3 closed loads/)

  const text = renderImpactMarkdown(impact, {
    before: { score: 68.5, loads: 3 },
    after: { score: 89.0, loads: 3 },
    delta: 20.5,
    significant: true,
    direction: 'improved',
    dimension: 'reliability',
    hypothesis: 'fix paths',
  })
  assert.match(text, /### Overall score impact \(latest edit\)/)
  assert.match(text, /68\.5/)
  assert.match(text, /89(\.0)?/)
  assert.match(text, /\+20\.5/)
  assert.match(text, /improved/)
})

test('impact includes a load at exactly the edit timestamp on the after side', () => {
  const recs = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  // The third skill record and its window sit at now + 2_000 (index 4/5).
  const editAt = recs[4].at
  recs.push({
    t: 'edit',
    at: editAt,
    skill: 'pdf-tools',
    verdict: 'accept',
    dimension: 'reliability',
    hypothesis: 'same-millisecond edit',
  })
  const comparison = buildImpact(recs, 'pdf-tools').comparisons[0]
  assert.equal(comparison.before.loads, 2)
  assert.equal(comparison.after.loads, 2, 'the load at edit.at belongs to the after side')
  assert.equal(comparison.verdict, 'improved')
})

test('runsOf excludes pre-reset loads and windows in append order', () => {
  const records: StoredRecord[] = [
    { t: 'skill', at: 100, sessionId: 's', skill: 'a', callId: 'c1', windowId: 'w1', ok: true },
    {
      t: 'window',
      at: 100,
      windowId: 'w1',
      sessionId: 's',
      skill: 'a',
      toolCalls: 5,
      errors: 4,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    },
    { t: 'reset', at: 100, skill: 'a' },
    { t: 'skill', at: 100, sessionId: 's', skill: 'a', callId: 'c2', windowId: 'w2', ok: true },
    {
      t: 'window',
      at: 100,
      windowId: 'w2',
      sessionId: 's',
      skill: 'a',
      toolCalls: 1,
      errors: 0,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    },
    // A late re-persist of the pre-reset window appends after the reset marker.
    {
      t: 'window',
      at: 200,
      windowId: 'w1',
      sessionId: 's',
      skill: 'a',
      toolCalls: 5,
      errors: 4,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    },
  ]
  const run = runsOf(records, new Map([['a', 80]]), { excellent: 90, good: 80, pass: 70 }, 3, 0)[0]
  assert.equal(run.loads, 1)
  assert.equal(run.closed, 1)
  assert.equal(run.toolCalls, 1)
  assert.equal(run.errors, 0)
})

test('mcpServers reports zero average latency for zero-ms tool calls', () => {
  const rows = mcpServers([
    {
      stats: {
        mcp: {
          srv: {
            calls: 1,
            errors: 0,
            ms: 0,
            windows: 1,
            samples: [0],
            tools: { t: { calls: 1, errors: 0, ms: 0, samples: [0] } },
          },
        },
      },
    },
  ])
  assert.equal(rows[0].avgMs, 0)
  assert.equal(rows[0].tools[0].avgMs, 0)
})

test('history orders loads chronologically before comparing halves', () => {
  const chronological = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  // Keep each skill+window pair together, but append them out of time order.
  const order = [3, 0, 2, 1]
  const shuffled: StoredRecord[] = order.flatMap((index) => [chronological[index * 2], chronological[index * 2 + 1]])
  const history = buildHistory(shuffled, 'pdf-tools')
  assert.equal(history.trend, 'improving', history.note)
  assert.deepEqual(
    history.loads.map((load) => load.at),
    [0, 1, 2, 3].map((index) => chronological[index * 2].at),
    'loads are returned in chronological order',
  )
})

test('runsOf bootstrap coerces numeric string window fields instead of concatenating', () => {
  const numeric: StoredRecord[] = [
    { t: 'skill', at: 1, sessionId: 's', skill: 'a', callId: 'c1', windowId: 'w1', ok: true },
    {
      t: 'window',
      at: 2,
      windowId: 'w1',
      sessionId: 's',
      skill: 'a',
      toolCalls: 5,
      errors: 0,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    },
    {
      t: 'window',
      at: 3,
      windowId: 'w2',
      sessionId: 's',
      skill: 'a',
      toolCalls: 5,
      errors: 0,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    },
  ]
  const strings: StoredRecord[] = numeric.map((record) =>
    record.t === 'window' ? { ...record, toolCalls: String(record.toolCalls) as unknown as number } : record,
  )
  const map = new Map([['a', 80]])
  const thresholds = { excellent: 90, good: 80, pass: 70 }
  const expected = runsOf(numeric, map, thresholds, 3, 30)[0]?.score?.ci
  const actual = runsOf(strings, map, thresholds, 3, 30)[0]?.score?.ci
  assert.deepEqual(actual, expected)
})

test('turnLoads excludes loads before a reset marker', () => {
  const records: StoredRecord[] = [
    { t: 'skill', at: 1, sessionId: 's', skill: 'a', callId: 'c1', ok: true, turn: 9 },
    { t: 'reset', at: 2, skill: 'a' },
    { t: 'skill', at: 3, sessionId: 's', skill: 'a', callId: 'c2', ok: true, turn: 10 },
    { t: 'skill', at: 4, sessionId: 's', skill: 'b', callId: 'c3', ok: true, turn: 11 },
  ]
  const loads = turnLoads(records)
  assert.deepEqual(
    loads.map((entry) => entry.turn).sort((a, b) => a - b),
    [10, 11],
  )
})

test('impact ignores rejected review edits', () => {
  const base = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  base.push({
    t: 'edit',
    at: now + 1_500,
    skill: 'pdf-tools',
    verdict: 'accept',
    dimension: 'reliability',
    hypothesis: 'accepted change',
  })
  base.push({
    t: 'edit',
    at: now + 10_000,
    skill: 'pdf-tools',
    verdict: 'reject',
    dimension: 'static',
    hypothesis: 'rejected change',
  })
  const impact = buildImpact(base, 'pdf-tools')
  assert.equal(impact.edits, 1)
  assert.equal(impact.comparisons.length, 1)
  assert.equal(impact.comparisons[0].screened, 'accept')
  assert.equal(impact.comparisons[0].dimension, 'reliability')
  assert.doesNotMatch(renderImpactMarkdown(impact), /rejected change/)

  const onlyRejected = records([
    { calls: 2, errors: 1 },
    { calls: 2, errors: 1 },
    { calls: 2, errors: 0 },
    { calls: 2, errors: 0 },
  ])
  onlyRejected.push({
    t: 'edit',
    at: now + 1_500,
    skill: 'pdf-tools',
    verdict: 'reject',
    dimension: 'static',
  })
  const rejected = buildImpact(onlyRejected, 'pdf-tools')
  assert.equal(rejected.edits, 0)
  assert.equal(rejected.comparisons.length, 0)
  assert.match(renderImpactMarkdown(rejected), /Use skill_eval_review/)
})

test('renderImpactMarkdown escapes pipe and newline characters in comparison fields', () => {
  const md = renderImpactMarkdown({
    skill: 'pdf-tools',
    edits: 1,
    latest: null,
    comparisons: [
      {
        at: 1000,
        edit: 'e1',
        screened: 'accept',
        dimension: 'static|injected\n',
        verdict: 'improved|yes\n',
        hypothesis: 'fix|row\nbreak',
        before: { loads: 3, score: 70 },
        after: { loads: 3, score: 85 },
        delta: 15,
        significant: true,
        direction: 'up',
      },
    ],
  } as never)
  assert.match(md, /static｜injected/)
  assert.match(md, /improved｜yes/)
  assert.match(md, /fix｜row break/)
})
