import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventStore } from '../src/lib/store.ts'
import { renderCatalogMarkdown, renderMcpMarkdown, renderSkillMarkdown } from '../src/lib/render.ts'
import { runReport } from '../src/lib/tools.ts'
import { handleSkillEvalCommand } from '../src/lib/command.ts'
import { createAnalyzer, modelMixOf, percentWeights, rankingOf } from '../src/lib/report.ts'
import { resolveLiveSkill, resolveSkillLookupAttempts, toolSkillConfigOf } from '../src/lib/catalog.ts'
import { bootstrapCI } from '../src/lib/stats.ts'
import { mcpServers, runsOf } from '../src/lib/runs.ts'
import type { Fake, Fn } from './helpers.ts'
import {
  estimateCatalogTokens,
  normalizeWeights,
  resolveThresholds,
  staticProfile,
  type SkillSummary,
} from '../src/lib/score.ts'
import { partial } from './helpers.ts'

const SKILLS = [
  {
    name: 'pdf-tools',
    description:
      'Use when the user needs to extract, split, merge or annotate PDF files: read page text, reorder pages, fill forms, export images.',
    whenToUse: 'Any task whose input or output is a .pdf file.',
    source: 'user-dsh',
    provider: 'filesystem',
    invocation: { modelInvocable: true, userInvocable: true },
  },
]

const DEFS: Record<string, { content: string }> = {
  'pdf-tools': {
    content: `# PDF

## When to use
Use for PDFs.

## Steps
1. Run \`scripts/inspect.py\`.

\`\`\`bash
python scripts/inspect.py a.pdf
\`\`\`

See references/forms.md for forms.
`,
  },
}

function fakeCtx() {
  const handlers = new Map<string, Fn[]>()
  return {
    on(name: string, fn: Fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    emit(name: string, ...args: unknown[]) {
      for (const fn of handlers.get(name) ?? []) fn(...args)
    },
    skills: {
      async list(): Promise<SkillSummary[]> {
        return SKILLS
      },
      async get(name: string) {
        return DEFS[name]
      },
    },
  }
}

function record(overrides: Fake = {}) {
  return {
    t: 'skill',
    v: 1,
    at: Date.now(),
    sessionId: 's',
    callId: `c${Math.random()}`,
    skill: 'pdf-tools',
    ok: true,
    ...overrides,
  }
}

test('analyzer joins static profile, runtime evidence and advice', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    for (let i = 0; i < 3; i += 1) {
      const id = `s:c${i}`
      await store.append(record({ callId: `c${i}`, windowId: id }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: id,
        sessionId: 's',
        skill: 'pdf-tools',
        toolCalls: 4,
        errors: 0,
        errorNames: [],
        corrections: i === 0 ? ['不对'] : [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    const ctx = fakeCtx()
    const analyzer = createAnalyzer(ctx, { dataDir: dir, minSamples: 3, maxAdvice: 3 })
    await store.queue
    const report = await analyzer.build()
    assert.equal(report.totals.invocations, 3)
    assert.equal(report.skills.length, 1)
    const entry = report.skills[0]
    assert.ok(entry)
    assert.equal(entry.skill, 'pdf-tools')
    assert.equal(entry.stats.loads, 3)
    assert.equal(entry.stats.closed, 3)
    assert.ok(Number(entry.staticQuality?.score) > 0)
    assert.ok(entry.staticQuality?.resolved)
    assert.ok(Number.isFinite(entry.score.total))
    assert.equal(entry.score.provisional, false)
    assert.ok(entry.advice.some((a) => a.id === 'user-corrections'))
    assert.ok(entry.topAdvice.length <= 3)

    const one = await analyzer.buildOne('pdf-tools')
    assert.ok(one)
    assert.equal(one.skill, 'pdf-tools')
    assert.equal(await analyzer.buildOne('nope'), null)

    // skills/change invalidates the static cache
    analyzer.invalidate()
    const again = await analyzer.buildOne('pdf-tools')
    assert.ok(again)
    assert.ok(Number(again.staticQuality?.score) > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('analyzer reports an unresolved skill without crashing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    await store.append(record({ skill: 'deleted-skill', callId: 'x', windowId: 's:x' }))
    await store.queue
    const ctx = fakeCtx()
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const report = await analyzer.build()
    const entry = report.skills[0]
    assert.equal(entry.skill, 'deleted-skill')
    assert.equal(entry.staticQuality, null)
    assert.ok(entry.advice.some((a) => a.id === 'unresolved-skill'))
    // with no static dimension the remaining weights still normalise
    assert.ok(Number(entry.score.coverage) <= 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the analyzer falls back to the static profile captured at load time', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    await store.append(record({ skill: 'scoped-only', callId: 'a', windowId: 's:a' }))
    await store.append({
      t: 'static',
      v: 1,
      at: Date.now(),
      skill: 'scoped-only',
      source: 'user-agents',
      static: {
        name: 'scoped-only',
        description: 'Use when the user asks for the scoped thing with trigger words.',
        whenToUse: 'Scoped tasks only.',
        content: '# Scoped\n\n## Steps\n\nDo it.\n',
        bodyLines: 6,
        sectionCount: 1,
        source: 'user-agents',
        provider: 'agents-dir',
        resolved: true,
        checks: [],
        score: 84.5,
        failedChecks: [],
      },
    })
    await store.queue

    // The catalog is empty for this name: only the recorded profile can answer.
    const ctx = fakeCtx()
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const entry = await analyzer.buildOne('scoped-only')
    assert.ok(entry)
    assert.ok(entry.staticQuality)
    assert.equal(entry.staticQuality.score, 84.5)
    assert.equal(entry.staticQuality.origin, 'recorded')
    assert.equal(entry.source, 'user-agents')
    assert.ok(entry.score.dimensions.static !== null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the report carries an MCP health board and per-run rows', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    const at = Date.now()
    await store.append(record({ skill: 'pdf-tools', callId: 'c1', windowId: 's:c1', sessionId: 's1', at }))
    await store.append({
      t: 'window',
      at,
      windowId: 's:c1',
      sessionId: 's1',
      skill: 'pdf-tools',
      toolCalls: 3,
      errors: 1,
      errorNames: ['McpError'],
      corrections: [],
      otherSkills: [],
      mcp: {
        context7: {
          calls: 2,
          errors: 1,
          ms: 400,
          samples: [180, 220],
          tools: { 'query-docs': { calls: 2, errors: 1 } },
        },
        fetch: { calls: 1, errors: 0, ms: 900, tools: { fetch: { calls: 1, errors: 0 } } },
      },
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    })
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1 })
    const report = await analyzer.build()

    assert.equal(report.mcpServers.length, 2)
    const context7 = report.mcpServers.find((row) => row.server === 'context7')
    assert.ok(context7)
    assert.equal(context7.calls, 2)
    assert.equal(context7.errors, 1)
    assert.equal(context7.errorRate, 0.5)
    assert.equal(context7.avgMs, 200)
    assert.equal(typeof context7.p50Ms, 'number')
    assert.equal(typeof context7.p95Ms, 'number')
    assert.equal(context7.samples, 2)
    assert.ok(Number(context7.p95Ms) >= Number(context7.p50Ms))
    assert.ok(Number(context7.health) < 100)
    assert.equal(context7.health, 65)
    assert.equal(context7.grade, 'D')
    assert.equal(context7.tools[0].tool, 'query-docs')

    assert.equal(report.runs.length, 1)
    assert.equal(report.runs[0].sessionId, 's1')
    assert.equal(report.runs[0].loads, 1)
    assert.equal(report.runs[0].toolCalls, 3)
    assert.equal(report.runs[0].mcpCalls, 3)
    assert.equal(report.runs[0].mcpErrors, 1)
    // each run is scored on its own dimensions
    const runScore = report.runs[0].score
    assert.ok(runScore)
    assert.equal(typeof runScore.total, 'number')
    assert.ok(['A', 'B', 'C', 'D', 'F'].includes(runScore.grade))
    assert.equal(runScore.confidence, 'medium')
    assert.equal(typeof runScore.dimensions.quality, 'number')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('displayed weights always sum to 100 after rounding', () => {
  const weights = normalizeWeights({ static: 2, reliability: 2, effectiveness: 2, efficiency: 1 })
  const pct = percentWeights(weights)
  assert.equal(
    Object.values(pct).reduce((sum, value) => sum + value, 0),
    100,
  )
  assert.deepEqual(percentWeights(normalizeWeights()), {
    static: 30,
    reliability: 25,
    effectiveness: 30,
    efficiency: 15,
  })
})

test('normalizeWeights accepts relative and percent input', () => {
  const w = normalizeWeights({ static: 30, reliability: 25, effectiveness: 30, efficiency: 15 })
  assert.deepEqual(w, { static: 0.3, reliability: 0.25, effectiveness: 0.3, efficiency: 0.15 })
  const half = normalizeWeights({ static: 1, reliability: 1, effectiveness: 0, efficiency: 0 })
  assert.deepEqual(half, { static: 0.5, reliability: 0.5, effectiveness: 0, efficiency: 0 })
  // all-zero falls back to the defaults instead of dividing by zero
  assert.deepEqual(normalizeWeights({ static: 0, reliability: 0, effectiveness: 0, efficiency: 0 }), {
    static: 0.3,
    reliability: 0.25,
    effectiveness: 0.3,
    efficiency: 0.15,
  })
})

test('thresholds stay ordered even when typed in the wrong order', () => {
  const t = resolveThresholds({ excellent: 70, good: 95, pass: 99 })
  assert.deepEqual(t, { excellent: 99, good: 95, pass: 70 })
  // sorting must preserve the three distinct floors instead of clamping B to C
  assert.deepEqual(resolveThresholds({ excellent: 90, good: 50, pass: 70 }), {
    excellent: 90,
    good: 70,
    pass: 50,
  })
})

test('a user weight change moves the composite in the expected direction', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    const sp = {
      name: 'pdf-tools',
      description: 'Use when the user needs to extract, split, merge or annotate PDF files: read text, fill forms.',
      whenToUse: 'Any .pdf task.',
      source: 'user-dsh',
      provider: 'filesystem',
    }
    const summary = { ...sp }
    const ctx = fakeCtx()
    ctx.skills.list = async () => [partial<SkillSummary>(summary)]
    ctx.skills.get = async () => ({ content: '# PDF\n\n## Steps\n\n```bash\nx\n```\n' })

    for (let i = 0; i < 3; i += 1) {
      await store.append(record({ callId: `c${i}`, windowId: `s:c${i}` }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 's',
        skill: 'pdf-tools',
        toolCalls: 4,
        errors: 0,
        errorNames: [],
        corrections: [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    await store.queue

    const runtimeOnly = createAnalyzer(ctx, {
      dataDir: dir,
      weights: { static: 0, reliability: 50, effectiveness: 50, efficiency: 0 },
    })
    const staticHeavy = createAnalyzer(ctx, {
      dataDir: dir,
      weights: { static: 100, reliability: 0, effectiveness: 0, efficiency: 0 },
    })
    const a = (await runtimeOnly.build()).skills[0]
    const b = (await staticHeavy.build()).skills[0]
    assert.notEqual(a.score.total, b.score.total)
    assert.equal(a.score.dimensions.static, b.score.dimensions.static)
    const report = await runtimeOnly.build()
    assert.deepEqual(report.scoring.weightsPercent, { static: 0, reliability: 50, effectiveness: 50, efficiency: 0 })
    assert.equal(report.scoring.customizable, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('every score carries a confidence label', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    for (let i = 0; i < 10; i += 1) {
      await store.append(record({ callId: `c${i}`, windowId: `s:c${i}` }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 's',
        skill: 'pdf-tools',
        toolCalls: 2,
        errors: 0,
        errorNames: [],
        corrections: [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 })
    const entry = (await analyzer.build()).skills[0]
    assert.equal(entry.score.confidence, 'high')
    assert.equal(entry.score.samples, 10)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the report exposes MCP advice and honours custom MCP thresholds', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    await store.append(record({ callId: 'c1', windowId: 's:c1', sessionId: 's1' }))
    await store.append({
      t: 'window',
      at: Date.now(),
      windowId: 's:c1',
      sessionId: 's1',
      skill: 'pdf-tools',
      toolCalls: 3,
      errors: 0,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      mcp: { context7: { calls: 6, errors: 2, ms: 1200, samples: [200, 200, 200, 200, 200, 200], tools: {} } },
      turnEnded: true,
      truncated: false,
      closeReason: 'user-turn',
    })
    await store.queue
    const loose = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1, mcpErrorRatePercent: 50 }).build()
    assert.deepEqual(loose.mcpAdvice, [])
    const strict = await createAnalyzer(fakeCtx(), {
      dataDir: dir,
      minSamples: 1,
      mcpErrorRatePercent: 10,
    }).build()
    assert.ok(strict.mcpAdvice.some((item) => item.id === 'mcp-server-errors'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bootstrapCI brackets the observed score and is reproducible', () => {
  const values = [60, 70, 80, 90]
  const ci = bootstrapCI(values, (draw) => draw.reduce((a, b) => a + b, 0) / draw.length, { resamples: 300, seed: 7 })
  assert.ok(ci)
  assert.ok(ci.low <= 75 && ci.high >= 75, JSON.stringify(ci))
  const again = bootstrapCI(values, (draw) => draw.reduce((a, b) => a + b, 0) / draw.length, {
    resamples: 300,
    seed: 7,
  })
  assert.deepEqual(ci, again)
  assert.equal(
    bootstrapCI([50], () => 50, { resamples: 10 }),
    null,
  )
  assert.equal(
    bootstrapCI(values, (draw) => draw.reduce((a, b) => a + b, 0) / draw.length, { resamples: 0 }),
    null,
  )
})

test('each scored skill carries a 95% interval over its loads', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    for (let i = 0; i < 6; i += 1) {
      await store.append(record({ callId: `c${i}`, windowId: `s:c${i}` }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 's',
        skill: 'pdf-tools',
        toolCalls: 4,
        errors: i % 2,
        errorNames: i % 2 ? ['E'] : [],
        corrections: [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3, ciResamples: 120 })
    const entry = (await analyzer.build()).skills[0]
    assert.ok(entry.score.ci, 'expected a CI')
    assert.ok(entry.score.ci.low <= Number(entry.score.total))
    assert.ok(entry.score.ci.high >= Number(entry.score.total))
    assert.ok(entry.score.ci.high - entry.score.ci.low < 60, 'CI should be informative, not 0-100')
    assert.equal(entry.score.ci.resamples, 120)

    const disabled = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3, ciResamples: 0 }).build()
    assert.equal(disabled.skills[0].score.ci, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ranking is unknown, not significant, when no intervals exist', () => {
  const ranking = rankingOf([
    { skill: 'a', score: { total: 80, ci: null } },
    { skill: 'b', score: { total: 70, ci: null } },
  ])
  assert.equal(ranking.significant, null)
  assert.match(ranking.note ?? '', /not enough scored skills/)
})

test('ranking warns when two skills have overlapping intervals', () => {
  const entry = (skill: string, total: number, low: number, high: number) => ({
    skill,
    score: { total, ci: { low, high } },
  })
  assert.equal(rankingOf([]).significant, null)
  assert.equal(rankingOf([entry('a', 88, 80, 95)]).significant, null)
  const tie = rankingOf([entry('a', 88, 80, 95), entry('b', 85, 78, 92)])
  assert.equal(tie.significant, false)
  assert.equal(tie.ties.length, 1)
  assert.match(tie.note ?? '', /tie/)
  const clear = rankingOf([entry('a', 95, 92, 98), entry('b', 60, 52, 68)])
  assert.equal(clear.significant, true)
})

test('every run also carries a bootstrap interval over its windows', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    for (let i = 0; i < 4; i += 1) {
      await store.append(record({ callId: `c${i}`, windowId: `s:c${i}`, sessionId: 'run-1' }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 'run-1',
        skill: 'pdf-tools',
        toolCalls: 4,
        errors: i % 2,
        errorNames: i % 2 ? ['E'] : [],
        corrections: [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1, ciResamples: 100 })
    const report = await analyzer.build()
    const run = report.runs[0]
    assert.ok(run.score, 'run has a score')
    assert.ok(run.score.ci, 'expected a run CI')
    assert.ok(run.score.ci.low <= Number(run.score.total) && run.score.ci.high >= Number(run.score.total))
    assert.equal(run.score.ci.resamples, 100)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('turnLoads groups skill loads by the turn that produced them', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    await store.append(record({ skill: 'alpha', callId: 'a1', windowId: 'w1', sessionId: 's1', turn: 3 }))
    await store.append(record({ skill: 'beta', callId: 'b1', windowId: 'w2', sessionId: 's1', turn: 3 }))
    await store.append(record({ skill: 'alpha', callId: 'a2', windowId: 'w3', sessionId: 's1', turn: 4 }))
    await store.append(record({ skill: 'gamma', callId: 'g1', windowId: 'w4', sessionId: 's2', turn: 1 }))
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    assert.equal(report.turnLoads.length, 3)
    const turn3 = report.turnLoads.find((row) => row.sessionId === 's1' && row.turn === 3)
    assert.ok(turn3)
    assert.deepEqual(turn3.skills.sort(), ['alpha', 'beta'])
    const turn4 = report.turnLoads.find((row) => row.sessionId === 's1' && row.turn === 4)
    assert.ok(turn4)
    assert.deepEqual(turn4.skills, ['alpha'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the report anneals the advice budget and emits exploration directives from the ledger', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-report-'))
  try {
    const store = new EventStore(dir)
    for (let i = 0; i < 6; i += 1) {
      await store.append(record({ callId: `c${i}`, windowId: `s:c${i}` }))
      await store.append({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 's',
        skill: 'pdf-tools',
        toolCalls: 4,
        errors: 0,
        errorNames: [],
        corrections: [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      })
    }
    // ledger: 6 accepted edits, all on the same dimension
    for (let i = 0; i < 6; i += 1) {
      await store.append({
        t: 'edit',
        v: 1,
        at: Date.now(),
        skill: 'pdf-tools',
        hypothesis: `h${i}`,
        verdict: 'accept',
        dimension: 'static',
        reasons: [],
      })
    }
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), {
      dataDir: dir,
      minSamples: 1,
      editBudgetMax: 4,
      editBudgetMin: 1,
      editBudgetHorizon: 6,
    })
    const report = await analyzer.build()
    const entry = report.skills[0]
    assert.equal(entry.adviceBudget, 1)
    assert.equal(entry.topAdvice.length <= 1, true)
    assert.ok(entry.exploration)
    assert.equal(entry.exploration.stuck, 'static')
    assert.notEqual(entry.exploration.suggestion, 'static')
    assert.equal(report.edits.length, 6)
    assert.equal(report.edits[0].dimension, 'static')

    const fresh = await createAnalyzer(fakeCtx(), {
      dataDir: dir,
      minSamples: 1,
      editBudgetMax: 4,
      editBudgetMin: 1,
    }).build()
    assert.equal(fresh.skills[0].adviceBudget, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('per-MCP-tool latency reaches the report and the markdown board', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-mcp-'))
  try {
    const store = new EventStore(dir)
    await store.append(record({ callId: 'a', windowId: 's:a' }))
    await store.append({
      t: 'window',
      at: Date.now(),
      windowId: 's:a',
      sessionId: 's',
      skill: 'pdf-tools',
      toolCalls: 3,
      errors: 0,
      errorNames: [],
      corrections: [],
      otherSkills: [],
      turnEnded: true,
      mcp: {
        context7: {
          calls: 3,
          errors: 0,
          ms: 9000,
          samples: [100, 9000, 200],
          tools: { 'query-docs': { calls: 3, errors: 0, ms: 9000, samples: [100, 9000, 200] } },
        },
      },
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1, mcpToolP95Ms: 5000 }).build()
    const server = report.mcpServers[0]
    assert.equal(server.server, 'context7')
    const tool = server.tools[0]
    assert.equal(tool.tool, 'query-docs')
    assert.equal(tool.p50Ms, 200)
    assert.equal(tool.p95Ms, 9000)
    assert.equal(tool.avgMs, 3000)
    assert.ok(report.mcpAdvice.some((item) => item.id === 'mcp-tool-slow'))
    assert.equal(report.mcp.toolP95Ms, 5000)
    const markdown = renderMcpMarkdown(report)
    assert.match(markdown, /Slowest tools \(p95\)/)
    assert.match(markdown, /query-docs.*p95 9000ms/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the markdown MCP view honors the configured tool p95 threshold', () => {
  const row = {
    server: 'srv',
    health: 80,
    grade: 'B',
    calls: 10,
    errors: 0,
    errorRate: 0,
    avgMs: 1000,
    p50Ms: 900,
    p95Ms: 1200,
    samples: 10,
    tools: [{ tool: 'slowtool', calls: 5, errors: 0, errorRate: 0, avgMs: 1500, p50Ms: 1200, p95Ms: 2000 }],
  }
  const tight = renderMcpMarkdown({
    mcpServers: [row],
    mcpAdvice: [],
    mcp: { p95Ms: 3000, errorRatePercent: 20, toolP95Ms: 1000, toolErrorRatePercent: 30 },
  })
  assert.match(tight, /slowtool/)
  const loose = renderMcpMarkdown({
    mcpServers: [row],
    mcpAdvice: [],
    mcp: { p95Ms: 3000, errorRatePercent: 20, toolP95Ms: 5000, toolErrorRatePercent: 30 },
  })
  assert.doesNotMatch(loose, /slowtool/)
  const legacy = renderMcpMarkdown({ mcpServers: [row], mcpAdvice: [] })
  assert.doesNotMatch(legacy, /slowtool/, 'older payloads fall back to the 5000ms default')
})

test('report steps include every step shown in the recent stepTurns window', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-steps-window-'))
  try {
    const store = new EventStore(dir)
    const started = Date.now()
    await store.append({
      t: 'step',
      at: started,
      sessionId: 's',
      turn: 1,
      step: 1,
      toolCalls: 1,
      errors: 0,
      skills: ['orca-computer-use'],
    })
    for (let step = 2; step <= 50; step += 1) {
      await store.append({
        t: 'step',
        at: started + step,
        sessionId: 's',
        turn: 1,
        step,
        toolCalls: 1,
        errors: 0,
        skills: [],
      })
    }
    for (let turn = 2; turn <= 12; turn += 1) {
      for (let step = 1; step <= 40; step += 1) {
        await store.append({
          t: 'step',
          at: started + turn * 100 + step,
          sessionId: 's',
          turn,
          step,
          toolCalls: 1,
          errors: 0,
          skills: [],
        })
      }
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    const keyOf = (step: { sessionId?: string; turn?: number | null; step?: number | null; at?: number | null }) =>
      `${step.sessionId}#${step.turn}#${step.step}#${step.at}`
    const inTurns = new Set(report.stepTurns.flatMap((turn) => (turn.steps || []).map(keyOf)))
    const inSteps = new Set((report.steps || []).map(keyOf))
    for (const key of inTurns) {
      assert.ok(inSteps.has(key), `stepTurns entry ${key} missing from report.steps`)
    }
    const skillSteps = (report.steps || []).filter((step) => (step.skills || []).includes('orca-computer-use'))
    assert.equal(skillSteps.length, 1, 'the skill-bearing step in the 12-turn window must survive the steps payload')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('skipped static checks are not rendered as failures', () => {
  const markdown = renderSkillMarkdown(
    partial<Parameters<typeof renderSkillMarkdown>[0]>({
      skill: 's',
      score: { total: 90, dimensions: {}, samples: 0 },
      stats: { loads: 0, closed: 0, open: 0, models: {}, presets: {}, outcomes: {}, approvals: {}, feedback: {} },
      staticQuality: {
        score: 100,
        bodyLines: 5,
        checks: [{ id: 'sections', label: 'body is sectioned', weight: 10, fraction: null, points: 0, skipped: true }],
      },
      advice: [],
    }),
  )
  assert.doesNotMatch(markdown, /✗ body is sectioned/)
})

test('modelMixOf returns a stable worst-first model list', () => {
  assert.deepEqual(modelMixOf({ 'deepseek/flash': 2, 'deepseek/v4': 5 }), [
    { model: 'deepseek/v4', loads: 5 },
    { model: 'deepseek/flash', loads: 2 },
  ])
  assert.deepEqual(modelMixOf({}), [])
  assert.deepEqual(modelMixOf(null), [])
})

test('an actual old static event builds and renders with normalised new fields', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-old-static-'))
  try {
    const store = new EventStore(dir)
    await store.append({
      t: 'skill',
      v: 1,
      at: Date.now(),
      sessionId: 's',
      callId: 'old-load',
      windowId: 's:old-load',
      skill: 'scoped-only',
      ok: true,
    })
    await store.append({
      t: 'static',
      v: 1,
      at: Date.now(),
      skill: 'scoped-only',
      static: {
        name: 'scoped-only',
        description: 'Use when the user asks for the scoped thing with trigger words.',
        bodyLines: 6,
        sectionCount: 1,
        resolved: true,
        checks: [],
        score: 84.5,
        failedChecks: [],
      },
    })
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir })
    const entry = await analyzer.buildOne('scoped-only')
    assert.ok(entry)
    assert.equal(entry.staticQuality?.score, 84.5)
    assert.equal(entry.staticQuality?.modality, null)
    assert.equal(entry.staticQuality?.security, null)
    assert.equal(entry.security, null)
    assert.deepEqual(entry.modelMix, [])
    assert.match(renderSkillMarkdown(entry), /scoped-only/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('build({ sinceMs }) filters old loads while keeping static/edit records', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-since-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    const oldAt = now - 20 * 86_400_000
    await store.append({
      t: 'skill',
      at: oldAt,
      sessionId: 's',
      skill: 'alpha',
      callId: 'c1',
      ok: true,
      windowId: 's:c1',
    })
    await store.append({
      t: 'window',
      at: oldAt,
      sessionId: 's',
      skill: 'alpha',
      windowId: 's:c1',
      toolCalls: 2,
      errors: 1,
    })
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's',
      skill: 'alpha',
      callId: 'c2',
      ok: true,
      windowId: 's:c2',
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's',
      skill: 'alpha',
      windowId: 's:c2',
      toolCalls: 2,
      errors: 0,
    })
    await store.append({ t: 'edit', at: oldAt, skill: 'alpha', verdict: 'accept', dimension: 'static' })
    await store.queue
    const analyzer = createAnalyzer(fakeCtx(), { dataDir: dir })
    const all = await analyzer.build()
    const recent = await analyzer.build({ sinceMs: now - 7 * 86_400_000 })
    assert.equal(all.skills[0].stats.loads, 2)
    assert.equal(recent.skills[0].stats.loads, 1)
    assert.equal(recent.edits.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('report computes per-model breakdown for multi-model skills', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-models-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's1',
      skill: 'alpha',
      callId: 'c1',
      ok: true,
      windowId: 's1:c1',
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's1',
      skill: 'alpha',
      windowId: 's1:c1',
      toolCalls: 2,
      errors: 0,
      model: { provider: 'deepseek', model: 'v3' },
    })
    await store.append({
      t: 'skill',
      at: now + 1,
      sessionId: 's2',
      skill: 'alpha',
      callId: 'c2',
      ok: true,
      windowId: 's2:c2',
    })
    await store.append({
      t: 'window',
      at: now + 1,
      sessionId: 's2',
      skill: 'alpha',
      windowId: 's2:c2',
      toolCalls: 2,
      errors: 2,
      model: { provider: 'anthropic', model: 'claude' },
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    const breakdown = report.skills[0].modelBreakdown
    assert.equal(breakdown.length, 2)
    const names = breakdown.map((item) => item.model).sort()
    assert.deepEqual(names, ['anthropic/claude', 'deepseek/v3'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('normalizeWeights keeps exact ratios without premature 3-decimal rounding', () => {
  const w = normalizeWeights({ static: 3, reliability: 14, effectiveness: 0, efficiency: 0 })
  assert.equal(w.static, 3 / 17)
  assert.equal(w.reliability, 14 / 17)
  const two = normalizeWeights({ static: 2, reliability: 2, effectiveness: 2, efficiency: 1 })
  assert.ok(Math.abs(two.static + two.reliability + two.effectiveness + two.efficiency - 1) < 1e-12)
})

test('bootstrapCI honours options.level quantiles instead of fixing 95%', () => {
  const samples = Array.from({ length: 40 }, (_, i) => i + 1)
  const ci95 = bootstrapCI(samples, (draw) => draw.reduce((s, v) => s + v, 0) / draw.length, {
    resamples: 400,
    seed: 7,
    level: 0.95,
  })
  const ci50 = bootstrapCI(samples, (draw) => draw.reduce((s, v) => s + v, 0) / draw.length, {
    resamples: 400,
    seed: 7,
    level: 0.5,
  })
  assert.ok(ci95 && ci50)
  assert.equal(ci50.level, 0.5)
  assert.ok(ci50.high - ci50.low < ci95.high - ci95.low, '50% CI must be strictly narrower than 95% CI')
})

test('report.catalog audits all installed skills and token tax without polluting report.skills', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-catalog-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's1',
      skill: 'active-skill',
      callId: 'c1',
      ok: true,
      windowId: 's1:c1',
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's1',
      skill: 'active-skill',
      windowId: 's1:c1',
      toolCalls: 2,
      errors: 0,
    })
    await store.queue
    const catalogSkills = [
      {
        name: 'active-skill',
        description: 'Use when running active tasks.',
        source: 'user-dsh',
        provider: 'filesystem',
        invocation: { modelInvocable: true },
      },
      {
        name: 'zombie-long',
        description:
          'Use when performing a very long detailed multi-step enterprise data workflow that has never actually been triggered in any session yet. '.repeat(
            3,
          ),
        source: 'user-agents',
        provider: 'filesystem',
        invocation: { modelInvocable: true },
      },
      {
        name: 'zombie-short',
        description: 'tiny',
        source: 'builtin',
        provider: 'filesystem',
        invocation: { modelInvocable: true },
      },
      {
        name: 'manual-only',
        description: 'Only invoked manually by user slash command.',
        source: 'user-dsh',
        provider: 'filesystem',
        invocation: { modelInvocable: false },
      },
    ]
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: catalogSkills, complete: true }
        },
        async list() {
          return catalogSkills
        },
        async get(name: string) {
          return { content: `# ${name}\n\nBody text.`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    assert.deepEqual(
      report.skills.map((entry) => entry.skill),
      ['active-skill'],
      'report.skills must still contain only skills with telemetry',
    )
    assert.ok(report.catalog, 'report.catalog exists')
    assert.equal(report.catalog.totalSkills, 4)
    assert.equal(report.catalog.activeSkills, 1)
    assert.equal(report.catalog.unusedSkills, 3)
    assert.equal(report.catalog.complete, true)
    assert.ok(report.catalog.estimatedCatalogTokensPerTurn > report.catalog.unusedCatalogTokensPerTurn)
    assert.ok(report.catalog.unusedCatalogTokensPerTurn > 0)
    assert.equal(report.catalog.unused[0].skill, 'zombie-long', 'unused sorted by catalogTokens desc')
    assert.ok(report.catalog.unused[0].catalogTokens > report.catalog.unused[1].catalogTokens)
    const manual = report.catalog.unused.find((item) => item.skill === 'manual-only')
    assert.equal(manual?.modelInvocable, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('report computes skill.versions across contentHash boundaries and flags regression', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-versions-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 'ver-skill',
      static: {
        name: 'ver-skill',
        description: 'Use when running versioned tasks.',
        contentHash: 'aaaa1111bbbb2222',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t0 + 1000 + i * 1000,
        sessionId: 's1',
        skill: 'ver-skill',
        callId: `v1-${i}`,
        ok: true,
        windowId: `s1:v1-${i}`,
      })
      await store.append({
        t: 'window',
        at: t0 + 1100 + i * 1000,
        sessionId: 's1',
        skill: 'ver-skill',
        windowId: `s1:v1-${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    // New version with different contentHash and worse error rate
    const t1 = t0 + 20_000
    await store.append({
      t: 'static',
      at: t1,
      skill: 'ver-skill',
      static: {
        name: 'ver-skill',
        description: 'Use when running versioned tasks.',
        contentHash: 'cccc3333dddd4444',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t1 + 1000 + i * 1000,
        sessionId: 's2',
        skill: 'ver-skill',
        callId: `v2-${i}`,
        ok: true,
        windowId: `s2:v2-${i}`,
      })
      await store.append({
        t: 'window',
        at: t1 + 1100 + i * 1000,
        sessionId: 's2',
        skill: 'ver-skill',
        windowId: `s2:v2-${i}`,
        toolCalls: 2,
        errors: 2,
        corrections: ['no, wrong'],
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.ok(Array.isArray(versions) && versions.length === 2, 'emits v1 and v2')
    assert.equal(versions[0].label, 'v1')
    assert.equal(versions[0].hash, 'aaaa1111bbbb2222')
    assert.equal(versions[0].loads, 3)
    assert.equal(versions[1].label, 'v2')
    assert.equal(versions[1].hash, 'cccc3333dddd4444')
    assert.equal(versions[1].loads, 3)
    assert.ok(typeof versions[1].delta === 'number' && versions[1].delta < -5)
    assert.equal(versions[1].regressed, true, 'flags regression when both versions have >= minSamples and score drops')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runReport view:"catalog" and /skill-eval catalog expose full catalog audit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-cmd-catalog-'))
  try {
    const catalogSkills = [
      {
        name: 'unused-alpha',
        description: 'Use when auditing unused alpha skills in the workspace.',
        source: 'user-dsh',
        provider: 'filesystem',
        invocation: { modelInvocable: true },
      },
    ]
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: catalogSkills, complete: true }
        },
        async list() {
          return catalogSkills
        },
        async get(name: string) {
          return { content: `# ${name}\n\nDetails.`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const deps = {
      manifestUrl: () => new URL('file:///nonexistent/package.json'),
      moduleVersion: '1.29.1',
      diagnostics: {
        settingsFile: null,
        settings: {},
        settingsErrors: [],
        routes: [],
        tools: [],
        inspectProvider: false,
        warnings: [],
      },
    }
    const md = await runReport(analyzer, { view: 'catalog' }, {}, deps)
    assert.match(md, /Skill catalog audit/)
    assert.match(md, /unused-alpha/)
    const jsonText = await runReport(analyzer, { view: 'catalog', format: 'json' }, {}, deps)
    const parsed = JSON.parse(jsonText)
    assert.equal(parsed.catalog.totalSkills, 1)
    assert.equal(parsed.catalog.unusedSkills, 1)

    const cmd = await handleSkillEvalCommand(analyzer, {}, 'catalog', {
      settingsDir: dir,
      settingsKeys: [],
      ...deps,
    })
    assert.equal(cmd.kind, 'success')
    assert.match(cmd.text, /Skill catalog audit/)
    assert.match(cmd.text, /unused-alpha/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-1: async static timestamp after load binds to single v1 without fake v2', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-p1-1-'))
  try {
    const store = new EventStore(dir)
    await store.append({ t: 'skill', at: 100, sessionId: 's', skill: 'a', callId: 'c1', ok: true, windowId: 's:c1' })
    await store.append({ t: 'window', at: 100, sessionId: 's', skill: 'a', windowId: 's:c1', toolCalls: 1, errors: 0 })
    await store.append({
      t: 'static',
      at: 101,
      windowId: 's:c1',
      skill: 'a',
      static: { name: 'a', contentHash: 'aaaa1111', score: 80, checks: [], failedChecks: [] },
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    assert.equal(report.skills[0].versions.length, 1)
    assert.equal(report.skills[0].versions[0].hash, 'aaaa1111')
    assert.equal(report.skills[0].versions[0].loads, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-2: historical versions score against their own static snapshot, not latest', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-p1-2-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 's',
      static: { name: 's', contentHash: '1111aaaa', score: 100, checks: [], failedChecks: [] },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t0 + i * 100,
        sessionId: 's1',
        skill: 's',
        callId: `a${i}`,
        ok: true,
        windowId: `s1:a${i}`,
      })
      await store.append({
        t: 'window',
        at: t0 + i * 100,
        sessionId: 's1',
        skill: 's',
        windowId: `s1:a${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    const t1 = t0 + 20_000
    await store.append({
      t: 'static',
      at: t1,
      skill: 's',
      static: { name: 's', contentHash: '2222bbbb', score: 0, checks: [], failedChecks: [] },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t1 + i * 100,
        sessionId: 's2',
        skill: 's',
        callId: `b${i}`,
        ok: true,
        windowId: `s2:b${i}`,
      })
      await store.append({
        t: 'window',
        at: t1 + i * 100,
        sessionId: 's2',
        skill: 's',
        windowId: `s2:b${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 }).build()
    const [v1, v2] = report.skills[0].versions
    assert.ok(v1.score !== null && v2.score !== null && v1.score > v2.score, 'v1 uses static 100, v2 uses static 0')
    assert.ok(typeof v2.delta === 'number' && v2.delta < -5)
    assert.equal(v2.regressed, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-7 & P2-02: low-sample version does not mask regression, distinct edits stay split, null ts ignored', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-p1-7-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({ t: 'edit', at: null as unknown as number, skill: 's', diffHash: 'bad00000' })
    await store.append({ t: 'edit', at: '' as unknown as number, skill: 's', diffHash: 'bad00001' })
    await store.append({
      t: 'static',
      at: t0,
      skill: 's',
      static: { name: 's', contentHash: 'h1', score: 90, checks: [], failedChecks: [] },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t0 + i * 10,
        sessionId: 'a',
        skill: 's',
        callId: `a${i}`,
        ok: true,
        windowId: `a:${i}`,
      })
      await store.append({
        t: 'window',
        at: t0 + i * 10,
        sessionId: 'a',
        skill: 's',
        windowId: `a:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    const t1 = t0 + 20_000
    await store.append({
      t: 'static',
      at: t1,
      skill: 's',
      static: { name: 's', contentHash: 'h2', score: 60, checks: [], failedChecks: [] },
    })
    await store.append({ t: 'skill', at: t1 + 10, sessionId: 'b', skill: 's', callId: 'b0', ok: true, windowId: 'b:0' })
    await store.append({
      t: 'window',
      at: t1 + 10,
      sessionId: 'b',
      skill: 's',
      windowId: 'b:0',
      toolCalls: 2,
      errors: 0,
    })
    const t2 = t1 + 5_000
    await store.append({
      t: 'static',
      at: t2,
      skill: 's',
      static: { name: 's', contentHash: 'h3', score: 50, checks: [], failedChecks: [] },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t2 + i * 10,
        sessionId: 'c',
        skill: 's',
        callId: `c${i}`,
        ok: true,
        windowId: `c:${i}`,
      })
      await store.append({
        t: 'window',
        at: t2 + i * 10,
        sessionId: 'c',
        skill: 's',
        windowId: `c:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 3, 'h2 and h3 stay separate despite 5s spacing, null/empty ts ignored')
    assert.equal(versions[2].regressed, true, 'v3 regressed relative to last reliable v1 despite low-sample v2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-3 & P1-4: buildCatalogAudit sorts before truncating, scans snapshot once, and reports failures explicitly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-p1-3-'))
  try {
    const skills = Array.from({ length: 125 }, (_, i) => ({
      name: `unused-${String(i).padStart(3, '0')}`,
      description: i === 124 ? 'VERY LONG DESCRIPTION '.repeat(20) : 'short',
      source: 'user-dsh',
      invocation: { modelInvocable: true },
    }))
    let snapshotCalls = 0
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          snapshotCalls += 1
          return { skills, complete: true }
        },
        async list() {
          return skills
        },
        async get(name: string) {
          if (name === 'unused-124') throw new Error('read failed')
          return { content: `# ${name}`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    assert.equal(snapshotCalls, 1, 'snapshot() called at most once during catalog audit')
    assert.equal(report.catalog.unusedSkills, 125)
    assert.equal(report.catalog.unused.length, 120)
    assert.equal(report.catalog.unused[0].skill, 'unused-124', 'sorted by catalogTokens BEFORE slicing to 120')
    assert.equal(report.catalog.unused[0].scanStatus, 'failed', 'get() failure reports scanStatus failed')
    assert.equal(report.catalog.omittedCount, 5)
    assert.equal(report.catalog.auditComplete, false)
    assert.equal(report.catalog.complete, false)

    // snapshot() failure must report failed status, not complete:true
    const failCtx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          throw new Error('catalog offline')
        },
      },
    }
    const failReport = await createAnalyzer(failCtx, { dataDir: dir }).build()
    assert.equal(failReport.catalog.scanStatus, 'failed')
    assert.equal(failReport.catalog.discoveryComplete, false)
    assert.equal(failReport.catalog.complete, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P1-5: invalidate prevents in-flight stale resolveStatic from poisoning cache', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-p1-5-'))
  try {
    let call = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [{ name: 'x', description: 'Use when testing race.' }], complete: true }
        },
        async get() {
          call += 1
          if (call === 1) {
            await firstGate
            return { content: 'OLD BODY', path: '/x/SKILL.md' }
          }
          return { content: 'NEW BODY', path: '/x/SKILL.md' }
        },
      },
    }
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const p1 = analyzer.resolveStatic('x')
    await new Promise((resolve) => setTimeout(resolve, 10))
    analyzer.invalidate()
    releaseFirst()
    const oldResult = await p1
    const freshResult = await analyzer.resolveStatic('x')
    assert.ok(oldResult?.contentHash && freshResult?.contentHash)
    assert.notEqual(freshResult.contentHash, oldResult.contentHash, 'post-invalidate call must not receive stale cache')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('P2-04: renderCatalogMarkdown escapes markdown image/link syntax in source', () => {
  const md = renderCatalogMarkdown({
    catalog: {
      totalSkills: 1,
      activeSkills: 0,
      unusedSkills: 1,
      complete: true,
      discoveryComplete: true,
      auditComplete: true,
      omittedCount: 0,
      scanStatus: 'passed',
      estimatedCatalogTokensPerTurn: 50,
      unusedCatalogTokensPerTurn: 50,
      unused: [
        {
          skill: 'demo',
          source: '![x](https://example.invalid)',
          path: null,
          catalogTokens: 50,
          catalogChars: 20,
          catalogTruncated: false,
          modelInvocable: true,
          staticScore: 80,
          failedChecks: [],
          security: null,
          scanStatus: 'passed',
          description: 'desc',
        },
      ],
    },
  })
  assert.doesNotMatch(md, /!\[x\]\(/)
})

test('scoped analyzer builds keep catalog, static, and caches isolated per scope', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-scope-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's',
      callId: 'c1',
      windowId: 's:c1',
      skill: 'shared',
      ok: true,
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's',
      skill: 'shared',
      windowId: 's:c1',
      toolCalls: 2,
      errors: 0,
    })
    await store.queue
    const scopeA = { id: 'agent-a' }
    const scopeB = { id: 'agent-b' }
    const globalSkills = [
      { name: 'shared', description: 'Use when global.', source: 'user-dsh', path: '/global/shared/SKILL.md' },
    ]
    const skillsFor = (scope: unknown) =>
      scope === scopeA
        ? [
            { name: 'shared', description: 'Use when agent A.', source: 'agent', path: '/a/shared/SKILL.md' },
            { name: 'agent-only', description: 'Use when agent only.', source: 'agent', path: '/a/only/SKILL.md' },
          ]
        : scope === scopeB
          ? [
              { name: 'shared', description: 'Use when agent B.', source: 'agent', path: '/b/shared/SKILL.md' },
              { name: 'b-only', description: 'Use when agent B only.', source: 'agent', path: '/b/only/SKILL.md' },
            ]
          : globalSkills
    const calls: Array<{ method: string; options?: Record<string, unknown> }> = []
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot(options: Record<string, unknown> = {}) {
          calls.push({ method: 'snapshot', options })
          return { skills: skillsFor(options.scope), complete: true }
        },
        async list(options: Record<string, unknown> = {}) {
          calls.push({ method: 'list', options })
          return skillsFor(options.scope)
        },
        async get(name: string, options: Record<string, unknown> = {}) {
          calls.push({ method: 'get', options })
          const tag = options.scope === scopeA ? 'A' : options.scope === scopeB ? 'B' : 'G'
          return { content: `# ${name}\n\n${tag} body`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const scoped = await analyzer.build({ scope: scopeA })
    assert.equal(scoped.catalog.totalSkills, 2)
    assert.equal(scoped.catalog.activeSkills, 1)
    assert.deepEqual(
      scoped.catalog.unused.map((item) => item.skill),
      ['agent-only'],
    )
    assert.equal(scoped.skills[0].staticQuality?.catalogDescription, 'Use when agent A.')
    assert.equal(scoped.skills[0].staticQuality?.source, 'agent')
    assert.ok(calls.length > 0)
    assert.ok(
      calls.every((call) => call.options?.scope === scopeA),
      'scoped build must pass scope to snapshot/list/get',
    )

    const global = await analyzer.build()
    assert.equal(global.catalog.totalSkills, 1)
    assert.equal(global.skills[0].staticQuality?.catalogDescription, 'Use when global.')
    assert.equal(global.skills[0].staticQuality?.source, 'user-dsh')

    const scopedAgain = await analyzer.build({ scope: scopeA })
    assert.equal(scopedAgain.skills[0].staticQuality?.catalogDescription, 'Use when agent A.')
    const scopedB = await analyzer.build({ scope: scopeB })
    assert.equal(scopedB.skills[0].staticQuality?.catalogDescription, 'Use when agent B.')
    assert.deepEqual(
      scopedB.catalog.unused.map((item) => item.skill),
      ['b-only'],
    )

    const one = await analyzer.buildOne('shared', { scope: scopeA })
    assert.equal(one?.staticQuality?.catalogDescription, 'Use when agent A.')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('catalog audit active/unused classification ignores sinceMs sample filtering', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-range-catalog-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    const oldAt = now - 20 * 86_400_000
    await store.append({
      t: 'skill',
      at: oldAt,
      sessionId: 's',
      callId: 'c1',
      windowId: 's:c1',
      skill: 'used-before',
      ok: true,
    })
    await store.append({
      t: 'window',
      at: oldAt,
      sessionId: 's',
      skill: 'used-before',
      windowId: 's:c1',
      toolCalls: 1,
      errors: 0,
    })
    await store.queue
    const catalogSkills = [
      { name: 'used-before', description: 'Use when using something.', source: 'user-dsh' },
      { name: 'never-used', description: 'Use when never using something.', source: 'user-dsh' },
    ]
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: catalogSkills, complete: true }
        },
        async get(name: string) {
          return { content: `# ${name}\n\nBody.`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const all = await analyzer.build()
    const recent = await analyzer.build({ sinceMs: now - 7 * 86_400_000 })
    assert.equal(all.catalog.activeSkills, 1)
    assert.equal(all.catalog.unusedSkills, 1)
    assert.deepEqual(
      all.catalog.unused.map((item) => item.skill),
      ['never-used'],
    )
    assert.equal(recent.skills.length, 0, 'runtime entries still honor sinceMs')
    assert.equal(recent.catalog.totalSkills, 2)
    assert.equal(recent.catalog.activeSkills, 1, 'all-time telemetry keeps a skill active')
    assert.equal(recent.catalog.unusedSkills, 1)
    assert.deepEqual(
      recent.catalog.unused.map((item) => item.skill),
      ['never-used'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejected review edits do not create skill version boundaries', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-reject-version-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 'reject-s',
      static: {
        name: 'reject-s',
        description: 'Use when testing rejected edits.',
        contentHash: 'h1111111',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t0 + 100 + i,
        sessionId: 'a',
        skill: 'reject-s',
        callId: `a${i}`,
        ok: true,
        windowId: `a:${i}`,
      })
      await store.append({
        t: 'window',
        at: t0 + 100 + i,
        sessionId: 'a',
        skill: 'reject-s',
        windowId: `a:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    const t1 = t0 + 20_000
    await store.append({
      t: 'edit',
      at: t1,
      skill: 'reject-s',
      verdict: 'reject',
      dimension: 'static',
      diffHash: 'deadbeef',
      hypothesis: 'rejected proposal',
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t1 + 100 + i,
        sessionId: 'b',
        skill: 'reject-s',
        callId: `b${i}`,
        ok: true,
        windowId: `b:${i}`,
      })
      await store.append({
        t: 'window',
        at: t1 + 100 + i,
        sessionId: 'b',
        skill: 'reject-s',
        windowId: `b:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 1, 'rejected edit must not split versions')
    assert.equal(versions[0].hash, 'h1111111')
    assert.equal(versions[0].loads, 6)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('accepted review edits still create a version boundary', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-accept-version-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 'accept-s',
      static: {
        name: 'accept-s',
        description: 'Use when testing accepted edits.',
        contentHash: 'h2222222',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t0 + 100 + i,
        sessionId: 'a',
        skill: 'accept-s',
        callId: `a${i}`,
        ok: true,
        windowId: `a:${i}`,
      })
      await store.append({
        t: 'window',
        at: t0 + 100 + i,
        sessionId: 'a',
        skill: 'accept-s',
        windowId: `a:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    const t1 = t0 + 20_000
    await store.append({
      t: 'edit',
      at: t1,
      skill: 'accept-s',
      verdict: 'accept',
      dimension: 'static',
      diffHash: 'cafebabe',
      hypothesis: 'accepted proposal',
    })
    for (let i = 0; i < 3; i += 1) {
      await store.append({
        t: 'skill',
        at: t1 + 100 + i,
        sessionId: 'b',
        skill: 'accept-s',
        callId: `b${i}`,
        ok: true,
        windowId: `b:${i}`,
      })
      await store.append({
        t: 'window',
        at: t1 + 100 + i,
        sessionId: 'b',
        skill: 'accept-s',
        windowId: `b:${i}`,
        toolCalls: 2,
        errors: 0,
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 2)
    assert.deepEqual(
      versions.map((item) => item.hash),
      ['h2222222', 'cafebabe'],
    )
    assert.deepEqual(
      versions.map((item) => item.loads),
      [3, 3],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('A->B->A version windows bind each load to its own hash boundary', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-aba-version-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    const addVersion = async (at: number, hash: string, session: string, errors: number) => {
      await store.append({
        t: 'static',
        at,
        windowId: `${session}:c`,
        skill: 'aba-s',
        static: {
          name: 'aba-s',
          description: 'Use when testing revert versions.',
          contentHash: hash,
          bodyLines: 10,
          sectionCount: 2,
          resolved: true,
          checks: [],
          score: 90,
          failedChecks: [],
        },
      })
      await store.append({
        t: 'skill',
        at,
        sessionId: session,
        skill: 'aba-s',
        callId: 'c',
        ok: true,
        windowId: `${session}:c`,
      })
      await store.append({
        t: 'window',
        at,
        sessionId: session,
        skill: 'aba-s',
        windowId: `${session}:c`,
        toolCalls: 2,
        errors,
      })
    }
    await addVersion(t0, 'aaaa1111', 's0', 0)
    await addVersion(t0 + 10_000, 'bbbb2222', 's1', 2)
    await addVersion(t0 + 20_000, 'aaaa1111', 's2', 0)
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1 }).build()
    const versions = report.skills[0].versions
    assert.deepEqual(
      versions.map((item) => item.hash),
      ['aaaa1111', 'bbbb2222', 'aaaa1111'],
    )
    assert.deepEqual(
      versions.map((item) => item.loads),
      [1, 1, 1],
    )
    assert.deepEqual(
      versions.map((item) => item.errRate),
      [0, 1, 0],
    )
    assert.deepEqual(
      versions.map((item) => item.at),
      [t0, t0 + 10_000, t0 + 20_000],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('catalog audit checks references of unused skills and reports broken references', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-audit-integrity-'))
  try {
    const skillDir = path.join(dir, 'skills', 'broken-ref')
    await mkdir(skillDir, { recursive: true })
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return {
            skills: [
              {
                name: 'broken-ref',
                description: 'Use when auditing broken references in skills.',
                source: 'user-dsh',
                path: path.join(skillDir, 'SKILL.md'),
                resourceBase: { kind: 'directory', path: skillDir },
              },
            ],
            complete: true,
          }
        },
        async get() {
          return {
            content: '# Broken\n\nSee references/missing.md for details.\n',
            path: path.join(skillDir, 'SKILL.md'),
          }
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    assert.equal(report.catalog.totalSkills, 1)
    const entry = report.catalog.unused[0]
    assert.ok(entry)
    const refCheck = entry.failedChecks.find((check) => check.id === 'reference-integrity')
    assert.ok(refCheck, 'broken reference must be recorded as a failed check')
    assert.equal(refCheck.fraction, 0)
    assert.equal(entry.scanStatus, 'findings')
    assert.equal(report.catalog.scanStatus, 'findings')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('catalog description max length is discovered from the loader config and threaded through', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-catalog-cap-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's',
      callId: 'c1',
      windowId: 's:c1',
      skill: 'active-long',
      ok: true,
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's',
      skill: 'active-long',
      windowId: 's:c1',
      toolCalls: 2,
      errors: 0,
    })
    await store.queue
    const description = `Use when ${'x'.repeat(100)} end`
    const loaderConfig = { catalogDescriptionMaxLength: 60 }
    const loader = {
      *entries() {
        yield { options: { name: '@deepseek-ai/dsh-tool-skill', config: loaderConfig } }
      },
    }
    const ctx = {
      on: () => () => {},
      get: (name: string) => (name === 'loader' ? loader : undefined),
      skills: {
        async snapshot() {
          return {
            skills: [
              { name: 'active-long', description, source: 'user-dsh' },
              { name: 'unused-long', description, source: 'user-dsh' },
            ],
            complete: true,
          }
        },
        async get(name: string) {
          return { content: `# ${name}\n\nBody.`, path: `/skills/${name}/SKILL.md` }
        },
      },
    }
    const analyzer = createAnalyzer(ctx, { dataDir: dir })
    const report = await analyzer.build()
    const expected60 = `${description.slice(0, 57)}...`
    assert.equal(expected60.length, 60)
    const active = report.skills[0]
    assert.equal(active.staticQuality?.catalogDescription, expected60)
    assert.equal(active.staticQuality?.catalogTruncated, true)
    assert.ok(active.staticQuality?.failedChecks?.some((check) => check.id === 'catalog-truncated'))
    const unused = report.catalog.unused.find((item) => item.skill === 'unused-long')
    assert.ok(unused)
    assert.equal(unused.description, expected60)
    assert.equal(unused.catalogChars, 60)
    assert.equal(unused.catalogTruncated, true)
    assert.equal(unused.catalogTokens, estimateCatalogTokens('unused-long', expected60))
    assert.equal(
      report.catalog.estimatedCatalogTokensPerTurn,
      estimateCatalogTokens('active-long', expected60) + unused.catalogTokens,
    )

    loaderConfig.catalogDescriptionMaxLength = 80
    const updated = await analyzer.build()
    const expected80 = `${description.slice(0, 77)}...`
    assert.equal(updated.skills[0].staticQuality?.catalogDescription, expected80)
    assert.equal(updated.catalog.unused.find((item) => item.skill === 'unused-long')?.description, expected80)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('catalog description max length falls back to the DSH default 500', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-catalog-cap-fallback-'))
  try {
    const description = `Use when ${'a'.repeat(600)} tail`
    const profile = staticProfile({ name: 'long-skill', description }, { content: '# Body' })
    assert.equal(profile?.catalogDescription.length, 500)
    assert.ok(profile?.catalogDescription.endsWith('...'))
    assert.equal(profile?.catalogTruncated, true)

    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return {
            skills: [{ name: 'long-skill', description, source: 'user-dsh' }],
            complete: true,
          }
        },
        async get() {
          return { content: '# Body', path: '/skills/long-skill/SKILL.md' }
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    const unused = report.catalog.unused[0]
    assert.ok(unused)
    assert.equal(unused.description.length, 500)
    assert.equal(unused.catalogTruncated, true)
    assert.equal(unused.catalogTokens, estimateCatalogTokens('long-skill', unused.description))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy static records without contentHash keep their own version boundaries', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-legacy-versions-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    const addVersion = async (at: number, description: string, score: number, session: string) => {
      await store.append({
        t: 'static',
        at,
        skill: 'legacy-s',
        static: {
          name: 'legacy-s',
          description,
          catalogDescription: description,
          bodyLines: 10,
          sectionCount: 2,
          resolved: true,
          checks: [],
          score,
          failedChecks: [],
        },
      })
      for (let i = 0; i < 3; i += 1) {
        await store.append({
          t: 'skill',
          at: at + 100 + i,
          sessionId: session,
          skill: 'legacy-s',
          callId: `c${i}`,
          ok: true,
          windowId: `${session}:${i}`,
        })
        await store.append({
          t: 'window',
          at: at + 100 + i,
          sessionId: session,
          skill: 'legacy-s',
          windowId: `${session}:${i}`,
          toolCalls: 2,
          errors: 0,
        })
      }
    }
    await addVersion(t0, 'Use when old.', 20, 'a')
    await addVersion(t0 + 20_000, 'Use when new.', 90, 'b')
    await store.queue
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return null
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 2)
    assert.ok(versions[0].hash && versions[1].hash)
    assert.notEqual(versions[0].hash, versions[1].hash)
    assert.equal(versions[0].loads, 3)
    assert.equal(versions[1].loads, 3)
    assert.equal(versions[0].at, t0)
    assert.equal(versions[1].at, t0 + 20_000)
    assert.ok(versions[0].score !== null && versions[1].score !== null)
    assert.ok(versions[1].score > versions[0].score, 'each legacy version uses its own static score')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('upgrade store keeps the legacy version score and separates the post-upgrade version', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-upgrade-versions-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    const addLoads = async (at: number, session: string) => {
      for (let i = 0; i < 3; i += 1) {
        await store.append({
          t: 'skill',
          at: at + 100 + i,
          sessionId: session,
          skill: 'upgrade-s',
          callId: `c${i}`,
          ok: true,
          windowId: `${session}:${i}`,
        })
        await store.append({
          t: 'window',
          at: at + 100 + i,
          sessionId: session,
          skill: 'upgrade-s',
          windowId: `${session}:${i}`,
          toolCalls: 2,
          errors: 0,
        })
      }
    }
    await store.append({
      t: 'static',
      at: t0,
      skill: 'upgrade-s',
      static: {
        name: 'upgrade-s',
        description: 'Use when old.',
        catalogDescription: 'Use when old.',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 20,
        failedChecks: [],
      },
    })
    await addLoads(t0, 'a')
    const t1 = t0 + 20_000
    await store.append({
      t: 'static',
      at: t1,
      skill: 'upgrade-s',
      static: {
        name: 'upgrade-s',
        description: 'Use when new.',
        catalogDescription: 'Use when new.',
        contentHash: 'abcd1234',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    await addLoads(t1, 'b')
    await store.queue
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return null
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 2)
    assert.ok(versions[0].hash)
    assert.equal(versions[1].hash, 'abcd1234')
    assert.equal(versions[0].loads, 3)
    assert.equal(versions[1].loads, 3)
    assert.ok(versions[0].score !== null && versions[1].score !== null)
    assert.ok(versions[1].score > versions[0].score)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy records with embedded content match a migrated contentHash without a fake version', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-legacy-content-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    const description = 'Use when migrating.'
    const whenToUse = 'For tests.'
    const content = 'line one\nline two'
    const migratedHash = staticProfile({ name: 'mig-s', description, whenToUse }, { content })?.contentHash
    assert.ok(migratedHash)
    await store.append({
      t: 'static',
      at: t0,
      skill: 'mig-s',
      static: {
        name: 'mig-s',
        description,
        catalogDescription: description,
        whenToUse,
        content,
        bodyLines: 2,
        sectionCount: 0,
        resolved: true,
        checks: [],
        score: 40,
        failedChecks: [],
      },
    })
    const addLoads = async (at: number, session: string) => {
      for (let i = 0; i < 3; i += 1) {
        await store.append({
          t: 'skill',
          at: at + 100 + i,
          sessionId: session,
          skill: 'mig-s',
          callId: `c${i}`,
          ok: true,
          windowId: `${session}:${i}`,
        })
        await store.append({
          t: 'window',
          at: at + 100 + i,
          sessionId: session,
          skill: 'mig-s',
          windowId: `${session}:${i}`,
          toolCalls: 2,
          errors: 0,
        })
      }
    }
    await addLoads(t0, 'a')
    const t1 = t0 + 20_000
    await store.append({
      t: 'static',
      at: t1,
      skill: 'mig-s',
      static: {
        name: 'mig-s',
        description,
        catalogDescription: description,
        whenToUse,
        contentHash: migratedHash,
        bodyLines: 2,
        sectionCount: 0,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    await addLoads(t1, 'b')
    await store.queue
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return null
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir, minSamples: 3 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions.length, 1)
    assert.equal(versions[0].hash, migratedHash)
    assert.equal(versions[0].loads, 6)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pre-boundary samples score against the earliest static profile, not the latest fallback', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-pre-boundary-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 'pre-s',
      static: {
        name: 'pre-s',
        description: 'Use when earliest.',
        catalogDescription: 'Use when earliest.',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 10,
        failedChecks: [],
      },
    })
    await store.append({
      t: 'static',
      at: t0 + 20_000,
      skill: 'pre-s',
      static: {
        name: 'pre-s',
        description: 'Use when latest.',
        catalogDescription: 'Use when latest.',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 90,
        failedChecks: [],
      },
    })
    await store.append({
      t: 'skill',
      at: 0,
      sessionId: 'pre',
      skill: 'pre-s',
      callId: 'c',
      ok: true,
      windowId: 'pre:c',
    })
    await store.append({
      t: 'window',
      at: 0,
      sessionId: 'pre',
      skill: 'pre-s',
      windowId: 'pre:c',
      toolCalls: 2,
      errors: 0,
    })
    await store.queue
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return null
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir, minSamples: 1 }).build()
    const versions = report.skills[0].versions
    assert.equal(versions[0].loads, 1)
    assert.equal(versions[0].score, 73, 'static 10 + 100 runtime => 73, not latest-static 97')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rejected review edits are excluded from report edit impact and history', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-reject-impact-'))
  try {
    const store = new EventStore(dir)
    const now = 1_700_000_000_000
    for (let i = 0; i < 4; i += 1) {
      await store.append({
        t: 'skill',
        at: now + i * 1000,
        sessionId: 's',
        skill: 'impact-s',
        callId: `c${i}`,
        ok: true,
        windowId: `s:${i}`,
      })
      await store.append({
        t: 'window',
        at: now + i * 1000,
        sessionId: 's',
        skill: 'impact-s',
        windowId: `s:${i}`,
        toolCalls: 2,
        errors: i < 2 ? 1 : 0,
      })
    }
    await store.append({
      t: 'edit',
      at: now + 1500,
      skill: 'impact-s',
      verdict: 'accept',
      dimension: 'reliability',
      hypothesis: 'accepted change',
    })
    await store.append({
      t: 'edit',
      at: now + 3500,
      skill: 'impact-s',
      verdict: 'reject',
      dimension: 'static',
      hypothesis: 'rejected change',
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, minSamples: 1 }).build()
    const entry = report.skills[0]
    assert.equal(entry.editImpact?.at, now + 1500)
    assert.equal(entry.editImpact?.dimension, 'reliability')
    assert.equal(entry.editImpact?.hypothesis, 'accepted change')
    assert.equal(entry.editHistory.length, 1)
    assert.equal(entry.editHistory[0].at, now + 1500)
    assert.equal(entry.editHistory[0].dimension, 'reliability')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('normalized static records preserve integrity.missingCount', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-missing-count-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's',
      callId: 'c1',
      windowId: 's:c1',
      skill: 'capped-s',
      ok: true,
    })
    await store.append({
      t: 'static',
      at: now,
      skill: 'capped-s',
      static: {
        name: 'capped-s',
        description: 'Use when testing integrity caps.',
        catalogDescription: 'Use when testing integrity caps.',
        contentHash: 'cafe1234',
        bodyLines: 10,
        sectionCount: 2,
        resolved: true,
        checks: [],
        score: 80,
        failedChecks: [],
        integrity: {
          checked: 30,
          missing: Array.from({ length: 20 }, (_, index) => `references/file-${index}.md`),
          missingCount: 30,
        },
      },
    })
    await store.queue
    const ctx = {
      on: () => () => {},
      skills: {
        async snapshot() {
          return { skills: [], complete: true }
        },
        async get() {
          return null
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    const integrity = report.skills[0].staticQuality?.integrity
    assert.ok(integrity)
    assert.equal(integrity.missing?.length, 20)
    assert.equal(integrity.missingCount, 30)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('model breakdown includes all models and the unknown bucket consistently with stats.models', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-all-models-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    const models = [
      ...Array.from({ length: 10 }, (_, index) => ({ provider: 'p', model: `m${index}` })),
      { preset: 'default' },
    ]
    for (let i = 0; i < models.length; i += 1) {
      await store.append({
        t: 'skill',
        at: now + i,
        sessionId: `s${i}`,
        skill: 'multi-m',
        callId: `c${i}`,
        ok: true,
        windowId: `s${i}:c${i}`,
      })
      await store.append({
        t: 'window',
        at: now + i,
        sessionId: `s${i}`,
        skill: 'multi-m',
        windowId: `s${i}:c${i}`,
        toolCalls: 2,
        errors: 0,
        model: models[i],
      })
    }
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    const entry = report.skills[0]
    const statModels = Object.keys(entry.stats.models).sort()
    assert.equal(statModels.length, 11)
    assert.ok(statModels.includes('unknown'))
    assert.deepEqual(entry.modelBreakdown.map((row) => row.model).sort(), statModels)
    const unknown = entry.modelBreakdown.find((row) => row.model === 'unknown')
    assert.ok(unknown, 'unknown model bucket must be present in modelBreakdown')
    assert.equal(unknown.loads, 1)
    assert.ok(entry.modelMix.some((row) => row.model === 'unknown'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveSkillLookupAttempts uses workingDirectory.host and execHostPolicy.canSwitchHosts', async () => {
  const ctx = {
    workingDirectory: {
      host: () => ({ cwd: '/workspace', id: 'remote-box' }),
      get: async () => '/workspace',
      ensure: async () => '/ensured',
    },
    execHostPolicy: { canSwitchHosts: () => true },
  }
  const attempts = await resolveSkillLookupAttempts(ctx, { id: 'a1', session: {} })
  assert.ok(attempts.length > 0)
  assert.equal(attempts[0].cwd, '/workspace')
  assert.equal(attempts[0].host, 'remote-box')
  assert.equal(attempts[0].hostIsOnlyMachine, false)

  const fallbackCtx = {
    workingDirectory: {
      get: () => undefined,
      ensure: async () => '/ensured-fallback',
    },
    execHostPolicy: { canSwitchHosts: () => false },
  }
  const fallback = await resolveSkillLookupAttempts(fallbackCtx, { id: 'a2', session: {} })
  assert.ok(fallback.some((a) => a.cwd === '/ensured-fallback'))
})

test('toolSkillConfigOf handles Map entries and excludes excludedSkills from catalog token totals', async () => {
  const loaderEntries = new Map([
    [
      'entry-1',
      {
        options: {
          name: 'dsh-tool-skill',
          config: { catalogDescriptionMaxLength: 200, excludedSkills: ['hidden-skill'] },
        },
      },
    ],
  ])
  const cfg = toolSkillConfigOf({ loader: { entries: loaderEntries } })
  assert.equal(cfg.catalogDescriptionMaxLength, 200)
  assert.ok(cfg.excludedSkills.includes('hidden-skill'))

  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-excluded-'))
  try {
    const ctx = {
      on: () => () => {},
      loader: { entries: loaderEntries },
      skills: {
        async snapshot() {
          return {
            skills: [
              {
                name: 'visible-skill',
                description: 'Visible skill description.',
                invocation: { modelInvocable: true },
              },
              {
                name: 'hidden-skill',
                description: 'Hidden skill description.'.repeat(5),
                invocation: { modelInvocable: true },
              },
            ],
            complete: true,
          }
        },
        async get(name: string) {
          return { content: `# ${name}\n\nbody` }
        },
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    assert.equal(report.catalog?.totalSkills, 2)
    const hidden = report.catalog?.unused.find((s) => s.skill === 'hidden-skill')
    const visible = report.catalog?.unused.find((s) => s.skill === 'visible-skill')
    assert.equal(hidden?.modelInvocable, false, 'excludedSkills must mark skill non-model-invocable')
    assert.equal(visible?.modelInvocable, true)
    assert.equal(
      report.catalog?.estimatedCatalogTokensPerTurn,
      visible?.catalogTokens,
      'excludedSkills must not add to estimatedCatalogTokensPerTurn',
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacyStaticFingerprint ignores security.scannedAt differences', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-legacy-fp-'))
  try {
    const store = new EventStore(dir)
    const t0 = 1_700_000_000_000
    await store.append({
      t: 'static',
      at: t0,
      skill: 'fp-skill',
      static: {
        name: 'fp-skill',
        description: 'Same description.',
        bodyLines: 5,
        sectionCount: 1,
        resolved: true,
        checks: [],
        score: 85,
        failedChecks: [],
        security: { scannedAt: t0, ruleset: 'old', findings: [] },
      },
    })
    await store.append({
      t: 'skill',
      at: t0 + 1000,
      sessionId: 's1',
      skill: 'fp-skill',
      callId: 'c1',
      ok: true,
      windowId: 's1:c1',
    })
    await store.append({
      t: 'static',
      at: t0 + 2000,
      skill: 'fp-skill',
      static: {
        name: 'fp-skill',
        description: 'Same description.',
        bodyLines: 5,
        sectionCount: 1,
        resolved: true,
        checks: [],
        score: 85,
        failedChecks: [],
        security: { scannedAt: t0 + 99999, ruleset: 'old', findings: [] },
      },
    })
    await store.append({
      t: 'skill',
      at: t0 + 3000,
      sessionId: 's1',
      skill: 'fp-skill',
      callId: 'c2',
      ok: true,
      windowId: 's1:c2',
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir }).build()
    const versions = report.skills[0].versions ?? []
    assert.ok(versions.length <= 1, 'scannedAt-only change must not split legacy static into multiple versions')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('report emits scoring.resamples, honors custom mcpServer thresholds, and deduplicates runsOf invocations', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-scoring-runs-'))
  try {
    const store = new EventStore(dir)
    const now = Date.now()
    await store.append({
      t: 'skill',
      at: now,
      sessionId: 's1',
      skill: 'inv-skill',
      callId: 'c1',
      via: 'invocation',
      ok: true,
      windowId: 'inv:s1:c1',
    })
    await store.append({
      t: 'window',
      at: now,
      sessionId: 's1',
      skill: 'inv-skill',
      windowId: 'inv:s1:c1',
      toolCalls: 1,
      errors: 0,
    })
    await store.queue
    const report = await createAnalyzer(fakeCtx(), { dataDir: dir, ciResamples: 42 }).build()
    assert.equal(report.scoring.resamples, 42)

    const servers = mcpServers(
      [
        {
          stats: {
            mcp: {
              srv: {
                calls: 10,
                errors: 1,
                ms: 12000,
                samples: [1200, 1200, 1200, 1200, 1200],
                tools: { t1: { calls: 10, errors: 1, ms: 12000, samples: [1200, 1200] } },
              },
            },
          },
        } as Fake,
      ],
      { mcpErrorRatePercent: 5, mcpP95Ms: 1000, mcpToolErrorRatePercent: 5, mcpToolP95Ms: 1000 } as Fake,
    )
    assert.equal(servers[0]?.server, 'srv')
    assert.ok((servers[0]?.errorRate ?? 0) >= 0.05)

    const runs = runsOf(
      [
        {
          t: 'skill',
          at: now,
          sessionId: 's1',
          skill: 'inv-skill',
          callId: 'c1',
          via: 'invocation',
          ok: true,
          windowId: 'inv:s1:c1',
        },
        {
          t: 'skill',
          at: now + 1,
          sessionId: 's1',
          skill: 'inv-skill',
          callId: 'c1',
          via: 'invocation',
          ok: true,
          windowId: 'inv:s1:c1',
        },
        {
          t: 'window',
          at: now + 2,
          sessionId: 's1',
          skill: 'inv-skill',
          windowId: 'inv:s1:c1',
          toolCalls: 1,
          errors: 0,
        },
      ],
      new Map([['inv-skill', 80]]),
      resolveThresholds({}),
      3,
      200,
    )
    assert.equal(runs.length, 1, 'duplicate via:invocation events must deduplicate in runsOf')
    assert.equal(runs[0]?.loads, 1, 'duplicate via:invocation events must count as 1 load')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveLiveSkill resolves summary, definition, and catalogComplete through Cordis adapter', async () => {
  const ctx = {
    skills: {
      snapshot: async () => ({
        complete: false,
        skills: [{ name: 'demo', description: 'Demo skill', path: '/tmp/demo/SKILL.md' }],
      }),
      get: async (name: string) => (name === 'demo' ? { name: 'demo', content: '# Demo\nbody' } : null),
    },
  }
  const resolved = await resolveLiveSkill(ctx, 'demo')
  assert.ok(resolved)
  assert.equal(resolved.summary.name, 'demo')
  assert.equal(resolved.definition.content, '# Demo\nbody')
  assert.equal(resolved.catalogComplete, false)
  assert.equal(await resolveLiveSkill(ctx, 'missing'), null)
})

test('createAnalyzer treats inactive-context ctx.skills getter throw as failed catalog scan', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-inactive-ctx-'))
  try {
    const ctx = {
      on: () => () => {},
      get skills(): never {
        throw new Error('cannot get required service "skills" in inactive context')
      },
    }
    const report = await createAnalyzer(ctx, { dataDir: dir }).build()
    assert.equal(report.catalog.scanStatus, 'failed')
    assert.equal(report.catalog.complete, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
