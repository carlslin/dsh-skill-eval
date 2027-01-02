import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  compactTurnSnapshot,
  createSnapshots,
  listTurnReports,
  renderTurnReportsMarkdown,
  turnSlug,
} from '../src/lib/snapshot.ts'
import type { Report } from '../src/lib/report.ts'
import { partial } from './helpers.ts'

const REPORT = partial<Report>({
  generatedAt: '2026-11-14T11:00:00.000Z',
  dataDir: '/tmp/data',
  totals: { invocations: 2, skills: 1, closed: 1, open: 1, storeError: null },
  skills: [
    {
      skill: 'pdf-tools',
      source: 'user-agents',
      stats: {
        loads: 2,
        closed: 1,
        open: 1,
        loadOkRate: 1,
        errRate: 0,
        correctionRate: 0.5,
        abandonRate: 0,
        siblingRate: 0,
        avgCalls: 3,
        p50LoadMs: 800,
      },
      staticQuality: { score: 77 },
      score: {
        total: 88,
        grade: 'B',
        provisional: true,
        dimensions: { static: 77, reliability: 100, effectiveness: 80, efficiency: 95 },
      },
      advice: [
        {
          id: 'user-corrections',
          severity: 'critical',
          dimension: 'effectiveness',
          title: 'The user rejects the result right after the skill runs',
          evidence: '50% of runs were followed by a correcting message',
          fix: 'Tighten the output contract.',
        },
      ],
      topAdvice: [
        {
          id: 'user-corrections',
          severity: 'critical',
          dimension: 'effectiveness',
          title: 'The user rejects the result right after the skill runs',
          evidence: '50% of runs were followed by a correcting message',
          fix: 'Tighten the output contract.',
        },
      ],
    },
  ],
})

function fakeAnalyzer(report: Report = REPORT) {
  const calls = { count: 0 }
  return {
    calls,
    async build() {
      calls.count += 1
      return report
    },
  }
}

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'skill-eval-snap-'))
}

test('a settle writes markdown and json snapshots without touching the model', async () => {
  const dir = await tempDir()
  try {
    const analyzer = fakeAnalyzer()
    const snapshots = createSnapshots({ analyzer, dir, debounceMs: 1 })
    await snapshots.writeNow()

    const markdown = await readFile(path.join(dir, 'latest.md'), 'utf8')
    const json = JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'))
    assert.match(markdown, /Skill execution report/)
    assert.match(markdown, /pdf-tools/)
    assert.match(markdown, /88\.0/)
    assert.equal(json.skills[0].skill, 'pdf-tools')
    assert.equal((await stat(path.join(dir, 'latest.json'))).mode & 0o777, 0o600)
    assert.equal(analyzer.calls.count, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('several windows settling in one turn collapse into one write', async () => {
  const dir = await tempDir()
  try {
    const analyzer = fakeAnalyzer()
    const snapshots = createSnapshots({ analyzer, dir, debounceMs: 20 })
    snapshots.request()
    snapshots.request()
    snapshots.request()
    await snapshots.dispose()
    assert.equal(analyzer.calls.count, 1)
    const info = await stat(path.join(dir, 'latest.md'))
    assert.ok(info.size > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failing analyzer is logged, not thrown', async () => {
  const dir = await tempDir()
  try {
    const logged: string[] = []
    const snapshots = createSnapshots({
      analyzer: {
        async build() {
          throw new Error('disk on fire')
        },
      },
      dir,
      debounceMs: 1,
      log: (message) => logged.push(message),
    })
    await snapshots.writeNow()
    assert.ok(logged.some((line) => /disk on fire/.test(line)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dispose flushes a pending write', async () => {
  const dir = await tempDir()
  try {
    const analyzer = fakeAnalyzer()
    const snapshots = createSnapshots({ analyzer, dir, debounceMs: 60_000 })
    snapshots.request()
    await snapshots.dispose()
    assert.equal(analyzer.calls.count, 1)
    const markdown = await readFile(path.join(dir, 'latest.md'), 'utf8')
    assert.match(markdown, /pdf-tools/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const TURN_REPORT = partial<Report>({
  ...REPORT,
  turnLoads: [{ sessionId: 'session-abcdef123456', turn: 7, skills: ['pdf-tools'], firstAt: 1, lastAt: 2 }],
})

test('one board is written per settled turn and the turn list reads it back', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  try {
    const snapshots = createSnapshots({
      analyzer: fakeAnalyzer(TURN_REPORT),
      dir,
      debounceMs: 1,
      turnReports: true,
      turnReportsKeep: 5,
    })
    await snapshots.writeNow()
    assert.equal(turnSlug({ sessionId: 'session-abcdef123456', turn: 7 }), 'session-abcdef123456-t7')
    const markdown = await readFile(path.join(dir, 'turns', 'session-abcdef123456-t7.md'), 'utf8')
    assert.match(markdown, /skill/i)
    const rows = await listTurnReports(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].turn, 7)
    assert.equal(rows[0].sessionId, 'session-abcdef123456')
    assert.deepEqual(rows[0].skills, ['pdf-tools'])
    const rendered = renderTurnReportsMarkdown(rows)
    assert.match(rendered, /## Per-turn boards/)
    assert.match(rendered, /session-abcdef123456-t7/)
    assert.match(renderTurnReportsMarkdown([]), /No per-turn board/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a settled turn writes its own board, not the globally newest turn', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  const report = partial<Report>({
    ...REPORT,
    turnLoads: [
      { sessionId: 'session-a', turn: 2, skills: ['pdf-tools'], firstAt: 1, lastAt: 2 },
      { sessionId: 'session-b', turn: 9, skills: ['pdf-tools'], firstAt: 3, lastAt: 4 },
    ],
  })
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(report), dir, debounceMs: 60000, turnReports: true })
    snapshots.request({ sessionId: 'session-a', turn: 2 })
    await snapshots.writeNow()
    const rows = await listTurnReports(dir)
    assert.deepEqual(
      rows.map((row) => [row.sessionId, row.turn]),
      [['session-a', 2]],
    )
    await snapshots.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a settled turn that loaded no skill does not overwrite another board', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  try {
    const snapshots = createSnapshots({
      analyzer: fakeAnalyzer(TURN_REPORT),
      dir,
      debounceMs: 60000,
      turnReports: true,
    })
    snapshots.request({ sessionId: 'session-other', turn: 12 })
    await snapshots.writeNow()
    assert.equal((await listTurnReports(dir)).length, 0)
    assert.match(await readFile(path.join(dir, 'latest.json'), 'utf8'), /pdf-tools/)
    await snapshots.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('per-turn boards are trimmed to the configured count', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  try {
    let turn = 0
    const snapshots = createSnapshots({
      analyzer: {
        async build() {
          turn += 1
          return partial<Report>({ ...TURN_REPORT, turnLoads: [{ sessionId: 's', turn, firstAt: 1, lastAt: 2 }] })
        },
      },
      dir,
      debounceMs: 1,
      turnReports: true,
      turnReportsKeep: 2,
    })
    for (let index = 0; index < 4; index += 1) await snapshots.writeNow()
    const rows = await listTurnReports(dir)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row) => row.turn).sort(), [3, 4])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the per-turn keep count is read live, so a settings change applies without rebuild', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  try {
    let turn = 0
    const cfg = { keep: 4 }
    const snapshots = createSnapshots({
      analyzer: {
        async build() {
          turn += 1
          return partial<Report>({ ...TURN_REPORT, turnLoads: [{ sessionId: 's', turn, firstAt: 1, lastAt: turn }] })
        },
      },
      dir,
      debounceMs: 1,
      turnReports: true,
      turnReportsKeep: () => cfg.keep,
    })
    for (let index = 0; index < 3; index += 1) await snapshots.writeNow()
    assert.equal((await listTurnReports(dir)).length, 3)
    cfg.keep = 1
    await snapshots.writeNow()
    const rows = await listTurnReports(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].turn, 4)
    await snapshots.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('turn reports can be disabled without touching the latest snapshot', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-'))
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(TURN_REPORT), dir, debounceMs: 1, turnReports: false })
    await snapshots.writeNow()
    assert.equal((await listTurnReports(dir)).length, 0)
    const latest = await readFile(path.join(dir, 'latest.json'), 'utf8')
    assert.match(latest, /pdf-tools/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('per-turn json snapshots omit bulky report arrays', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-turns-compact-'))
  const rich = partial<Report>({
    ...TURN_REPORT,
    steps: Array.from({ length: 20 }, (_, i) => ({
      at: i,
      sessionId: 'session-abcdef123456',
      turn: 7,
      step: i,
      durationMs: 100,
      toolCalls: 1,
      errors: 0,
      mcpCalls: 0,
      mcpErrors: 0,
      loopErrors: 0,
      skills: ['pdf-tools'],
      tokens: { input: 10, output: 5, cacheRead: 0, calls: 1 },
      errorNames: [],
      closeReason: 'next-step',
      score: { total: 100, grade: 'A', penalties: [] },
    })),
    runs: [{ sessionId: 'session-abcdef123456', loads: 1, toolCalls: 2, errors: 0, skills: ['pdf-tools'] }],
  })
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(rich), dir, debounceMs: 1, turnReports: true })
    await snapshots.writeNow()
    const rawTurn = await readFile(path.join(dir, 'turns', 'session-abcdef123456-t7.json'), 'utf8')
    const rawLatest = await readFile(path.join(dir, 'latest.json'), 'utf8')
    const parsed = JSON.parse(rawTurn)
    assert.equal(parsed.steps, undefined)
    assert.equal(parsed.runs, undefined)
    assert.equal(parsed.turnLoads, undefined)
    assert.ok(rawTurn.length < rawLatest.length, 'turn snapshot should be smaller than latest.json')
    const direct = compactTurnSnapshot(rich, rich.turnLoads[0])
    assert.equal(direct.skills.length, 1)
    assert.equal(direct.skills[0].skill, 'pdf-tools')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listTurnReports keeps the full session id for long DSH session ids', async () => {
  const dir = await tempDir()
  const sid = 'session-7b60d8df-f87d-4cba-ac79-9445c4b60778'
  const report = partial<Report>({
    ...REPORT,
    turnLoads: [{ sessionId: sid, turn: 7, skills: ['pdf-tools'], firstAt: 1, lastAt: 2 }],
  })
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(report), dir, debounceMs: 1, turnReports: true })
    await snapshots.writeNow()
    const rows = await listTurnReports(dir)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sessionId, sid, 'the compact snapshot carries the untruncated id')
    assert.equal(rows[0].turn, 7)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a concurrent turn request never invents a board for the globally newest turn', async () => {
  const dir = await tempDir()
  const report = partial<Report>({
    ...REPORT,
    turnLoads: [
      { sessionId: 'session-a', turn: 1, skills: ['pdf-tools'], firstAt: 1, lastAt: 10 },
      { sessionId: 'session-d', turn: 2, skills: ['pdf-tools'], firstAt: 5, lastAt: 20 },
    ],
  })
  const gate: { release: (() => void) | null } = { release: null }
  let builds = 0
  const delayed = {
    async build() {
      builds += 1
      if (builds <= 2)
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
      return report
    },
  }
  try {
    const snapshots = createSnapshots({ analyzer: delayed, dir, debounceMs: 5, enabled: false, turnReports: true })
    snapshots.request({ sessionId: 'session-a', turn: 1 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(gate.release, 'first build is running')
    snapshots.request({ sessionId: 'session-none', turn: 9 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    gate.release?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    // The coalesced follow-up (if any) also awaits the delayed analyzer.
    gate.release?.()
    await new Promise((resolve) => setTimeout(resolve, 30))
    const rows = await listTurnReports(dir)
    assert.deepEqual(
      rows.map((row) => [row.sessionId, row.turn]),
      [['session-a', 1]],
    )
    await snapshots.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the per-turn markdown board lists only the skills loaded in that turn', async () => {
  const dir = await tempDir()
  const report = partial<Report>({
    ...REPORT,
    skills: [
      { ...REPORT.skills[0], skill: 'pdf-tools' },
      { ...REPORT.skills[0], skill: 'xlsx-tools' },
    ],
    turnLoads: [{ sessionId: 'session-abcdef123456', turn: 7, skills: ['pdf-tools'], firstAt: 1, lastAt: 2 }],
  })
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(report), dir, debounceMs: 1, turnReports: true })
    await snapshots.writeNow()
    const turnMarkdown = await readFile(path.join(dir, 'turns', 'session-abcdef123456-t7.md'), 'utf8')
    assert.match(turnMarkdown, /pdf-tools/)
    assert.doesNotMatch(turnMarkdown, /xlsx-tools/, 'another turn or history must not leak into the turn board')
    const latest = await readFile(path.join(dir, 'latest.md'), 'utf8')
    assert.match(latest, /xlsx-tools/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('TurnKey.scope forwards scope to analyzer.build', async () => {
  const dir = await tempDir()
  const scopes: unknown[] = []
  const scope = { id: 'agent-scope-1' }
  const analyzer = {
    async build(options?: { scope?: unknown }) {
      scopes.push(options?.scope)
      return REPORT
    },
  }
  try {
    const snapshots = createSnapshots({ analyzer, dir, debounceMs: 5, enabled: true, turnReports: true })
    snapshots.request({ sessionId: 'session-a', turn: 1, scope })
    await new Promise((r) => setTimeout(r, 40))
    await snapshots.dispose()
    assert.ok(scopes.includes(scope), 'TurnKey.scope must be forwarded to analyzer.build')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('renderTurnReportsMarkdown escapes pipe/newline cells and tolerates missing bytes', () => {
  const md = renderTurnReportsMarkdown([
    {
      file: 'turn|1\n.md',
      sessionId: 'sess|a\nb',
      turn: null,
      skills: ['pdf|tools\n'],
      bytes: undefined as unknown as number,
    },
  ])
  assert.doesNotMatch(md, /sess\|a\nb/)
  assert.match(md, /sess｜a b/)
  assert.match(md, /pdf｜tools/)
  assert.match(md, /turn｜1 \.md/)
  assert.match(md, /\|\s*\?\s*\|/)
})

test('listTurnReports preserves turn: null instead of coercing to 0', async () => {
  const dir = await tempDir()
  const report = partial<Report>({
    ...REPORT,
    turnLoads: [{ sessionId: 'session-null-turn', turn: null, skills: ['pdf-tools'], firstAt: 1, lastAt: 2 }],
  })
  try {
    const snapshots = createSnapshots({ analyzer: fakeAnalyzer(report), dir, debounceMs: 1, turnReports: true })
    await snapshots.writeNow()
    const rows = await listTurnReports(dir)
    assert.equal(rows[0]?.turn, null, 'turn: null must stay null, not become 0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('snapshot dispose sets disposed before awaiting running build', async () => {
  const dir = await tempDir()
  let calls = 0
  const gate: { release: (() => void) | null } = { release: null }
  const analyzer = {
    async build() {
      calls += 1
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
      }
      return REPORT
    },
  }
  try {
    const snapshots = createSnapshots({ analyzer, dir, debounceMs: 5, enabled: true, turnReports: false })
    snapshots.request({ sessionId: 's1', turn: 1 })
    await new Promise((r) => setTimeout(r, 20))
    const disposing = snapshots.dispose()
    // Request arriving while dispose is awaiting the in-flight build must be ignored (no scheduled retry).
    snapshots.request({ sessionId: 's2', turn: 2 })
    gate.release?.()
    await disposing
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(calls, 2, 'only the in-flight build and dispose final flush run; s2 request is ignored')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
