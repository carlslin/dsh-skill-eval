import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventStore, foldSamples, resolveDataDir } from '../src/lib/store.ts'
import { createRecorder, messageText } from '../src/lib/recorder.ts'
import type { Fn } from './helpers.ts'
import type { Fake } from './helpers.ts'

function fakeCtx() {
  const handlers = new Map<string, Fn[]>()
  return {
    on(name: string, fn: Fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {
        handlers.set(
          name,
          (handlers.get(name) ?? []).filter((h) => h !== fn),
        )
      }
    },
    emit(name: string, ...args: unknown[]) {
      for (const fn of handlers.get(name) ?? []) fn(...args)
      return undefined
    },
  }
}

async function tempStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-test-'))
  return { dir, store: new EventStore(dir) }
}

const agent = { id: 'session-1' }

function toolResult(
  ctx: ReturnType<typeof fakeCtx>,
  name: string,
  args: unknown,
  { isError = false, error }: { isError?: boolean; error?: string } = {},
) {
  ctx.emit(
    'tools/result',
    { callId: `call-${Math.random().toString(36).slice(2)}`, name, arguments: args, agent },
    isError
      ? { isError: true, error: { message: error ?? 'boom', info: { name: 'ToolError' } }, content: [] }
      : { isError: false, value: null, content: [] },
  )
}

function sessionEvent(ctx: ReturnType<typeof fakeCtx>, type: string, data: unknown, sessionId = 'session-1') {
  ctx.emit('session/event', { id: sessionId }, { type, data })
}

// Static capture resolves the catalog asynchronously, so drain both the
// microtask queue and the store's serialized write chain.
async function settle(store: EventStore) {
  // Recorder writes are fire-and-forget, so wait for the queue to quiesce
  // instead of assuming a fixed number of microtask turns.
  let previous = -1
  let stable = 0
  for (let i = 0; i < 40; i += 1) {
    await store.queue
    await new Promise((resolve) => setTimeout(resolve, 5))
    const records = await store.readAll()
    if (records.length === previous) {
      stable += 1
      if (stable >= 2) return records
    } else {
      stable = 0
    }
    previous = records.length
  }
  return store.readAll()
}

test('messageText handles string, block array and missing shapes', () => {
  assert.equal(messageText({ content: 'hi' }), 'hi')
  assert.equal(
    messageText({
      content: [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
    }),
    'a\nb',
  )
  assert.equal(messageText({ text: 'plain' }), 'plain')
  assert.equal(messageText(undefined), '')
  assert.equal(messageText({ content: [{ type: 'image' }] }), '')
})

test('resolveDataDir honours explicit config, env override and the home default', () => {
  const prevDir = process.env.DSH_SKILL_EVAL_DIR
  const prevHome = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/tmp/fake-home'
    process.env.DSH_PROFILE = 'desktop'
    delete process.env.DSH_SKILL_EVAL_DIR
    assert.equal(resolveDataDir({}), '/tmp/fake-home/skill-eval/desktop')
    assert.equal(resolveDataDir({ dataDir: '~/custom' }).endsWith('/custom'), true)
    process.env.DSH_SKILL_EVAL_DIR = '/tmp/from-env'
    assert.equal(resolveDataDir({}), '/tmp/from-env')
  } finally {
    if (prevDir === undefined) delete process.env.DSH_SKILL_EVAL_DIR
    else process.env.DSH_SKILL_EVAL_DIR = prevDir
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  }
})

test('resolveDataDir prefers an explicit profile context over host env', () => {
  const prevDir = process.env.DSH_SKILL_EVAL_DIR
  const prevHome = process.env.DSH_HOME
  const prevProfile = process.env.DSH_PROFILE
  try {
    process.env.DSH_HOME = '/tmp/env-home'
    process.env.DSH_PROFILE = 'env-profile'
    delete process.env.DSH_SKILL_EVAL_DIR
    assert.equal(resolveDataDir({}, { name: 'desktop', home: '/tmp/ctx-home' }), '/tmp/ctx-home/skill-eval/desktop')
    assert.equal(
      resolveDataDir({ dataDir: '/tmp/explicit' }, { name: 'desktop', home: '/tmp/ctx-home' }),
      '/tmp/explicit',
    )
    // A partial context falls back to env only for the missing side.
    assert.equal(resolveDataDir({}, { name: 'desktop' }), '/tmp/env-home/skill-eval/desktop')
    assert.equal(resolveDataDir({}, { home: '/tmp/ctx-home' }), '/tmp/ctx-home/skill-eval/env-profile')
    // No context preserves the existing env behavior.
    assert.equal(resolveDataDir({}), '/tmp/env-home/skill-eval/env-profile')
  } finally {
    if (prevDir === undefined) delete process.env.DSH_SKILL_EVAL_DIR
    else process.env.DSH_SKILL_EVAL_DIR = prevDir
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    if (prevProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = prevProfile
  }
})

test('store round-trips records and survives a torn line', async () => {
  const { dir, store } = await tempStore()
  try {
    await store.append({ t: 'skill', skill: 'a' })
    await store.append({ t: 'window', windowId: 'w1' })
    const { appendFile } = await import('node:fs/promises')
    await appendFile(path.join(dir, 'events.jsonl'), '{"t":"skill","ski\n')
    const records = await store.readAll()
    assert.deepEqual(
      records.map((r) => r.t),
      ['skill', 'window'],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('foldSamples attaches the latest window record to each load', async () => {
  const { dir, store } = await tempStore()
  try {
    await store.append({ t: 'skill', at: 1, skill: 'pdf', windowId: 'w1' })
    await store.append({ t: 'window', at: 2, windowId: 'w1', toolCalls: 5, corrections: [] })
    await store.append({ t: 'window', at: 3, windowId: 'w1', toolCalls: 5, corrections: ['不对'] })
    await store.append({ t: 'skill', at: 4, skill: 'pdf', windowId: 'w2' })
    const folded = foldSamples(await store.readAll())
    assert.equal(folded.length, 1)
    assert.equal(folded[0].skill, 'pdf')
    assert.equal(folded[0].samples.length, 2)
    assert.deepEqual(folded[0].samples[0].window?.corrections, ['不对'])
    assert.equal(folded[0].samples[1].window, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('foldSamples collapses a duplicated /skill-name invocation after a reload', () => {
  const records = [
    { t: 'skill', at: 1, sessionId: 's', callId: 'm1', skill: 'a', ok: true, via: 'invocation', windowId: 's:m1' },
    { t: 'skill', at: 2, sessionId: 's', callId: 'm1', skill: 'a', ok: true, via: 'invocation', windowId: 's:m1' },
    { t: 'skill', at: 3, sessionId: 's', callId: 'c2', skill: 'a', ok: true, windowId: 's:c2' },
  ]
  const folded = foldSamples(records)
  assert.equal(folded.length, 1)
  assert.equal(folded[0].samples.length, 2)
  assert.equal(folded[0].samples.filter((sample) => sample.via === 'invocation').length, 1)
})

test('recorder captures a load, its window, the turn end and the follow-up correction', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    const skillCall = { callId: 'c1', name: 'skill', arguments: { name: 'pdf-tools' }, agent }
    ctx.emit('tools/pre-execute', skillCall, () => 'next')
    ctx.emit('tools/result', skillCall, { isError: false, value: {}, content: [] })
    toolResult(ctx, 'read', { path: '/tmp/a' })
    toolResult(ctx, 'bash', { command: 'x' }, { isError: true, error: 'not found' })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })

    let records = await settle(store)
    assert.equal(records.filter((r) => r.t === 'skill').length, 1)
    const atTurnEnd = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(atTurnEnd)
    assert.equal(atTurnEnd.toolCalls, 2)
    assert.equal(atTurnEnd.errors, 1)
    assert.deepEqual(atTurnEnd.errorNames, ['ToolError'])
    assert.equal(atTurnEnd.turnEnded, true)
    assert.equal(atTurnEnd.closeReason, 'turn-end')

    ctx.emit('agent/inbox/claimed', { agent, turn: 2, message: { content: '不对，页眉没删掉' } })
    records = await settle(store)
    const final = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(final)
    assert.equal(final.closeReason, 'user-turn')
    assert.deepEqual(final.corrections, ['不对，页眉没删掉'])
    assert.equal(final.windowId, atTurnEnd.windowId)

    const folded = foldSamples(records)
    assert.equal(folded[0].samples[0].window?.corrections.length, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a second load supersedes the first window and records the sibling', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    toolResult(ctx, 'read', {})
    toolResult(ctx, 'skill', { name: 'beta' })
    const records = await settle(store)
    const first = records.filter((r) => r.t === 'window')[0]
    assert.ok(first)
    assert.equal(first.skill, 'alpha')
    assert.equal(first.closeReason, 'superseded')
    assert.deepEqual(first.otherSkills, ['beta'])
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('window counting stops at the configured limit and marks truncation', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 3 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    for (let i = 0; i < 10; i += 1) toolResult(ctx, 'read', {})
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const w = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(w)
    assert.equal(w.toolCalls, 3)
    assert.equal(w.truncated, true)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale window is not blamed on a much later user message', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    await new Promise((r) => setTimeout(r, 5))
    const realNow = Date.now
    Date.now = () => realNow() + 10 * 60_000
    try {
      ctx.emit('agent/inbox/claimed', { agent, turn: 2, message: { content: '不对' } })
    } finally {
      Date.now = realNow
    }
    const records = await settle(store)
    const w = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(w)
    assert.equal(w.closeReason, 'stale')
    assert.deepEqual(w.corrections, [])
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failing skill load is recorded with its error and opens no window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'ghost' }, { isError: true, error: 'ENOENT: SKILL.md' })
    // A failed load must not leave an in-memory window that turn-stopping or
    // dispose later persists as evidence.
    ctx.emit('agent/turn-stopping', { agent })
    const records = await settle(store)
    const skill = records.find((r) => r.t === 'skill')
    assert.ok(skill)
    assert.equal(skill.ok, false)
    assert.match(skill.error ?? '', /ENOENT/)
    assert.equal(records.filter((r) => r.t === 'window').length, 0)
    await recorder.dispose()
    const after = await store.readAll()
    assert.equal(after.filter((r) => r.t === 'window').length, 0)
    assert.equal(after.filter((r) => r.t === 'skill').length, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failing skill load does not supersede the previous skill window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] }, () => 'next')
    toolResult(ctx, 'skill', { name: 'alpha' })
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 2, messages: [] }, () => 'next')
    toolResult(ctx, 'skill', { name: 'ghost' }, { isError: true, error: 'ENOENT: SKILL.md' })
    ctx.emit('agent/turn-stopping', { agent })
    const records = await settle(store)
    const windows = records.filter((r) => r.t === 'window')
    assert.equal(windows.length, 1)
    assert.equal(windows[0].skill, 'alpha')
    assert.equal(windows[0].closeReason, 'turn-end')
    assert.equal(windows[0]?.otherSkills?.includes('ghost'), false)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a successful load captures the static authoring profile for its agent scope', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const seen: [string, string][] = []
  const resolveSkill = async (skillName: string, scopedAgent: { id: string }) => {
    seen.push([skillName, scopedAgent.id])
    return {
      summary: {
        name: 'pdf-tools',
        description:
          'Use when the user needs to extract, split, merge or annotate PDF files: read page text, reorder pages, fill forms.',
        whenToUse: 'Any task whose input or output is a .pdf file.',
        source: 'user-agents',
        provider: 'agents-dir',
      },
      definition: { content: '# PDF tools\n\n## Steps\n\n```bash\nx\n```\n' },
    }
  }
  createRecorder(ctx, { windowToolCalls: 12 }, { store, resolveSkill })
  try {
    const skillCall = { callId: 'c9', name: 'skill', arguments: { name: 'pdf-tools' }, agent }
    ctx.emit('tools/pre-execute', skillCall, () => 'next')
    ctx.emit('tools/result', skillCall, { isError: false, value: { content: '# PDF tools' }, content: [] })
    const records = await settle(store)
    const statics = records.filter((r) => r.t === 'static')
    assert.equal(statics.length, 1)
    assert.deepEqual(seen, [['pdf-tools', 'session-1']])
    assert.equal(statics[0].skill, 'pdf-tools')
    assert.equal(statics[0].source, 'user-agents')
    const stat = statics[0]?.static as Fake
    assert.ok(Number(stat.score) > 0)
    assert.equal(stat.resolved, true)
    assert.equal(stat.checks.length, 12)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed load records no static profile', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  let called = 0
  createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async () => {
        called += 1
        return null
      },
    },
  )
  try {
    const skillCall = { callId: 'c10', name: 'skill', arguments: { name: 'ghost' }, agent }
    ctx.emit('tools/pre-execute', skillCall, () => 'next')
    ctx.emit('tools/result', skillCall, {
      isError: true,
      error: { message: 'skill "ghost" is unknown or no longer available', info: { name: 'ToolError' } },
      content: [],
    })
    const records = await settle(store)
    assert.equal(records.filter((r) => r.t === 'skill')[0].ok, false)
    assert.equal(records.filter((r) => r.t === 'static').length, 0)
    assert.equal(called, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('two loads inside one loop step stay open as a parallel batch', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 3 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'alpha' })
    toolResult(ctx, 'skill', { name: 'beta' })
    // one piece of follow-up work serves both loads
    toolResult(ctx, 'read', { path: '/tmp/a' })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })

    await recorder.flush()
    const records = await settle(store)
    const windows = records.filter((r) => r.t === 'window')
    assert.equal(windows.length, 2)
    const bySkill = new Map(windows.map((w) => [w.skill, w]))
    assert.deepEqual(bySkill.get('alpha')?.otherSkills, [])
    assert.deepEqual(bySkill.get('beta')?.otherSkills, [])
    assert.equal(bySkill.get('alpha')?.toolCalls, 1)
    assert.equal(bySkill.get('beta')?.toolCalls, 1)
    assert.equal(bySkill.get('alpha')?.step, 3)
    assert.equal(bySkill.get('alpha')?.turnEnded, true)
    assert.equal(bySkill.get('alpha')?.closeReason, 'turn-end')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a load in a later step still counts as switching away', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 3 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'alpha' })
    ctx.emit('agent/pre-step', { agent, turn: 2, step: 4 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'beta' })
    const records = await settle(store)
    const first = records.filter((r) => r.t === 'window')[0]
    assert.ok(first)
    assert.equal(first.closeReason, 'superseded')
    assert.deepEqual(first.otherSkills, ['beta'])
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent sessions keep independent windows (workflow subagents)', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  const childA = { id: 'child-a' }
  const childB = { id: 'child-b' }
  try {
    ctx.emit('agent/pre-step', { agent: childA, turn: 1, step: 1 }, () => 'next')
    ctx.emit('agent/pre-step', { agent: childB, turn: 1, step: 1 }, () => 'next')
    ctx.emit(
      'tools/result',
      { callId: 'a1', name: 'skill', arguments: { name: 'alpha' }, agent: childA },
      { isError: false, value: {}, content: [] },
    )
    ctx.emit(
      'tools/result',
      { callId: 'b1', name: 'skill', arguments: { name: 'beta' }, agent: childB },
      { isError: false, value: {}, content: [] },
    )
    ctx.emit(
      'tools/result',
      { callId: 'a2', name: 'read', arguments: {}, agent: childA },
      { isError: false, value: {}, content: [] },
    )
    ctx.emit('agent/turn-stopping', { agent: childA, turn: 1 })
    ctx.emit('agent/turn-stopping', { agent: childB, turn: 1 })
    await recorder.flush()
    const records = await settle(store)
    const skillRecords = records.filter((r) => r.t === 'skill')
    assert.equal(skillRecords.length, 2)
    assert.deepEqual(skillRecords.map((r) => r.sessionId).sort(), ['child-a', 'child-b'])
    const windows = records.filter((r) => r.t === 'window')
    const windowA = windows.find((w) => w.sessionId === 'child-a')
    assert.ok(windowA)
    const windowB = windows.find((w) => w.sessionId === 'child-b')
    assert.ok(windowB)
    assert.equal(windowA.toolCalls, 1)
    assert.equal(windowB.toolCalls, 0)
    assert.equal(windowA.turnEnded, true)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('loop errors and retried model requests land inside the open window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 2 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'alpha' })
    ctx.emit('agent/request-error', { agent, turn: 1, step: 2, provider: 'deepseek' }, () => 'next')
    ctx.emit('agent/error', { agent, turn: 1, step: 2, error: new TypeError('loop exploded') })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const window = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(window)
    assert.equal(window.loopErrors, 1)
    assert.equal(window.llmRetries, 1)
    assert.equal(window.lastLoopError, 'TypeError')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a loop error with no window open is ignored', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/error', { agent, turn: 1, step: 1, error: new Error('early') })
    const records = await settle(store)
    assert.equal(records.length, 0)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

function invocationMessage(name: string, id = 'msg-' + Math.random().toString(36).slice(2)) {
  return {
    id,
    role: 'user',
    source: { kind: 'skill-invocation', name, form: 'instructions' },
    content: [{ type: 'text', text: '<skill_content name="' + name + '">…</skill_content>' }],
  }
}

test('a user-typed /skill-name load is recorded even without a skill tool call', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const seen: [string, string][] = []
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async (skillName, scopedAgent) => {
        seen.push([skillName, scopedAgent.id])
        return {
          summary: {
            name: skillName,
            description:
              'Use when the user asks for the manually invoked thing with enough trigger words to pass the length check.',
            whenToUse: 'Manual invocation.',
            source: 'user-agents',
            provider: 'filesystem',
          },
          definition: { content: '# Manual\n\n## Steps\n\n```bash\nx\n```\n' },
        }
      },
    },
  )
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 1, messages: [] }, () => 'next')
    ctx.emit(
      'agent/pre-step',
      { agent, turn: 1, step: 1, messages: [invocationMessage('manual-skill', 'msg-1')] },
      () => 'next',
    )
    // the same injected message shows up on every later step: must not duplicate
    ctx.emit(
      'agent/pre-step',
      { agent, turn: 1, step: 2, messages: [invocationMessage('manual-skill', 'msg-1')] },
      () => 'next',
    )
    const records = await settle(store)
    const skills = records.filter((r) => r.t === 'skill')
    assert.equal(skills.length, 1)
    assert.equal(skills[0].skill, 'manual-skill')
    assert.equal(skills[0].via, 'invocation')
    assert.equal(skills[0].ok, true)
    assert.equal(skills[0].loadMs, undefined)
    assert.deepEqual(seen, [['manual-skill', 'session-1']])
    const statics = records.filter((r) => r.t === 'static')
    assert.equal(statics.length, 1)
    assert.equal(statics[0].source, 'user-agents')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('ordinary user messages are not mistaken for skill invocations', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit(
      'agent/pre-step',
      {
        agent,
        turn: 1,
        step: 1,
        messages: [
          { id: 'm1', role: 'user', content: [{ type: 'text', text: 'just a question' }] },
          { id: 'm2', role: 'user', source: { kind: 'other' }, content: [] },
        ],
      },
      () => 'next',
    )
    const records = await settle(store)
    assert.equal(records.length, 0)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('MCP tool calls are bucketed per server inside the window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 20 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    const call = (name: string, isError: boolean) => {
      const exec = { callId: 'c-' + Math.random().toString(36).slice(2), name, arguments: {}, agent }
      ctx.emit('tools/pre-execute', exec, () => 'next')
      ctx.emit(
        'tools/result',
        exec,
        isError
          ? { isError: true, error: { message: 'boom', info: { name: 'McpError' } }, content: [] }
          : { isError: false, value: {}, content: [] },
      )
    }
    call('mcp__context7__resolve-library-id', false)
    call('mcp__context7__query-docs', true)
    call('mcp__fetch__fetch', false)
    call('read', false)
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const window = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(window)
    assert.equal(window.toolCalls, 4)
    assert.equal(window.mcp?.context7.calls, 2)
    assert.equal(window.mcp.context7.errors, 1)
    assert.ok(window.mcp)
    assert.equal(window.mcp.context7.tools['resolve-library-id'].calls, 1)
    assert.equal(window.mcp.context7.tools['query-docs'].errors, 1)
    assert.equal(window.mcp.fetch.calls, 1)
    assert.equal(typeof window.mcp.context7.ms, 'number')
    assert.equal(window.mcp.context7.ms >= 0, true)
    assert.equal(window.mcp.context7.samples?.length, 2)
    assert.equal(
      window.mcp.context7.samples?.every((n) => typeof n === 'number' && n >= 0),
      true,
    )
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('mcpOf parses server and tool names and ignores ordinary tools', async () => {
  const { mcpOf } = await import('../src/lib/recorder.ts')
  assert.deepEqual(mcpOf('mcp__context7__query-docs'), { server: 'context7', tool: 'query-docs' })
  assert.deepEqual(mcpOf('mcp__memory'), { server: 'memory', tool: '' })
  assert.equal(mcpOf('bash'), null)
  assert.equal(mcpOf(undefined), null)
})

test('the session origin is recorded so subagent runs can be judged separately', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  const child = { id: 'child-1', session: { header: { origin: 'subagent' } } }
  try {
    ctx.emit('agent/pre-step', { agent: child, turn: 1, step: 1 }, () => 'next')
    ctx.emit(
      'tools/result',
      { callId: 'c1', name: 'skill', arguments: { name: 'alpha' }, agent: child },
      { isError: false, value: {}, content: [] },
    )
    ctx.emit('agent/turn-stopping', { agent: child, turn: 1 })
    const records = await settle(store)
    assert.equal(records.find((r) => r.t === 'skill')?.origin, 'subagent')
    assert.equal(records.find((r) => r.t === 'window')?.origin, 'subagent')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a skill load records the loop turn that produced it', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 4, step: 2 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'alpha' })
    const records = await settle(store)
    assert.equal(records.find((r) => r.t === 'skill')?.turn, 4)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('real provider token usage is attributed to the open window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    const session = { id: 'session-1' }
    ctx.emit('session/event', session, {
      type: 'assistant/message',
      seq: 1,
      time: 1,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 300, outputTokens: 120, cacheReadTokens: 5000, totalTokens: 5420 },
      },
    })
    ctx.emit('session/event', session, {
      type: 'assistant/message',
      seq: 2,
      time: 2,
      data: {
        turn: 1,
        step: 2,
        usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 4000, totalTokens: 4280 },
      },
    })
    // non-assistant events and other sessions are ignored
    ctx.emit('session/event', session, { type: 'tool/result', seq: 3, time: 3, data: {} })
    ctx.emit(
      'session/event',
      { id: 'other' },
      {
        type: 'assistant/message',
        seq: 4,
        time: 4,
        data: { turn: 1, step: 1, usage: { inputTokens: 999, outputTokens: 999 } },
      },
    )
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const window = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(window)
    assert.deepEqual(window.tokens, { input: 500, output: 200, cacheRead: 9000, calls: 2 })
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('per-MCP-tool latency samples are recorded and bounded', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'alpha' })
    const m1 = { callId: 'm1', name: 'mcp__context7__query-docs', arguments: {}, agent }
    ctx.emit('tools/pre-execute', m1, () => 'next')
    ctx.emit('tools/result', m1, { isError: false, content: [] })
    const m2 = { callId: 'm2', name: 'mcp__context7__query-docs', arguments: {}, agent }
    ctx.emit('tools/pre-execute', m2, () => 'next')
    ctx.emit('tools/result', m2, { isError: true, error: { message: 'boom', info: { name: 'McpError' } }, content: [] })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const window = records.filter((r) => r.t === 'window').at(-1)
    assert.ok(window)
    const tool = window.mcp?.context7.tools['query-docs']
    assert.ok(tool)
    assert.equal(tool.calls, 2)
    assert.equal(tool.errors, 1)
    assert.equal(Array.isArray(tool.samples), true)
    assert.equal(tool.samples.length, 2)
    assert.equal(typeof tool.ms, 'number')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('records one per-step telemetry row with calls, errors, skills and tokens', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store, resolveSkill: async () => null })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 1 }, () => 'next')
    toolResult(ctx, 'skill', { name: 'pdf-tools' })
    toolResult(ctx, 'read', { path: 'a' }, { isError: true })
    ctx.emit(
      'session/event',
      { id: 'session-1' },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 } },
      },
    )
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 2 }, () => 'next')
    toolResult(ctx, 'read', { path: 'b' })
    ctx.emit('agent/turn-stopping', { agent })
    const steps = (await settle(store)).filter((record) => record.t === 'step')
    assert.equal(steps.length, 2)
    assert.equal(steps[0].step, 1)
    assert.equal(steps[0].toolCalls, 2)
    assert.equal(steps[0].errors, 1)
    assert.deepEqual(steps[0].skills, ['pdf-tools'])
    const tokens = steps[0]?.tokens as Fake
    assert.equal(tokens.input, 100)
    assert.equal(tokens.calls, 1)
    assert.equal(steps[0].closeReason, 'next-step')
    assert.equal(steps[1].step, 2)
    assert.equal(steps[1].toolCalls, 1)
    assert.equal(steps[1].closeReason, 'turn-end')
    assert.ok(Number(steps[1]?.durationMs) >= 0)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a turn with no skill window still closes its last step at turn end', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store })
  try {
    ctx.emit('agent/pre-step', { agent, turn: 1, step: 1 }, () => 'next')
    toolResult(ctx, 'read', { path: '/tmp/a' })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const steps = (await settle(store)).filter((record) => record.t === 'step')
    assert.equal(steps.length, 1)
    assert.equal(steps[0].closeReason, 'turn-end')
    assert.equal(steps[0].toolCalls, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('editing skill body with identical line count still auto-emits edit boundary using contentHash', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  let body = 'line one\nline two\nline three'
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async (skill: string) => ({
        summary: { name: skill, description: 'Use when testing content hash edits.', source: 'user-dsh' },
        definition: { content: body, path: `/skills/${skill}/SKILL.md` },
        catalogComplete: true,
      }),
    },
  )
  try {
    toolResult(ctx, 'skill', { name: 'hash-skill' })
    await settle(store)
    body = 'line one\nline TWO changed\nline three'
    toolResult(ctx, 'skill', { name: 'hash-skill' })
    const events = await settle(store)
    const statics = events.filter((record) => record.t === 'static' && record.skill === 'hash-skill')
    const edits = events.filter((record) => record.t === 'edit' && record.skill === 'hash-skill')
    assert.equal(statics.length, 2, 'two static snapshots recorded')
    const firstHash = (statics[0].static as Fake).contentHash
    const secondHash = (statics[1].static as Fake).contentHash
    assert.ok(firstHash && secondHash && firstHash !== secondHash, 'contentHash changed')
    assert.equal(edits.length, 1, 'auto-emits edit boundary on contentHash change')
    assert.equal(edits[0].diffHash, secondHash, 'edit diffHash matches new contentHash')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('static record binds windowId and load timestamp even when resolveSkill is async', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async (skill: string) => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return {
          summary: { name: skill, description: 'Use when async.', source: 'user-dsh' },
          definition: { content: 'async body', path: `/skills/${skill}/SKILL.md` },
          catalogComplete: true,
        }
      },
    },
  )
  try {
    toolResult(ctx, 'skill', { name: 'async-skill' })
    await new Promise((resolve) => setTimeout(resolve, 40))
    const events = await settle(store)
    const skillRec = events.find((record) => record.t === 'skill' && record.skill === 'async-skill')
    const staticRec = events.find((record) => record.t === 'static' && record.skill === 'async-skill')
    assert.ok(skillRec && staticRec)
    assert.equal(staticRec.windowId, skillRec.windowId, 'static carries matching windowId')
    assert.equal(staticRec.at, skillRec.at, 'static carries skill load timestamp, not async completion time')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy static fingerprint without contentHash migrates without emitting a fake edit', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  await store.append({
    t: 'static',
    v: 1,
    at: 1000,
    skill: 'migrated-skill',
    static: {
      name: 'migrated-skill',
      catalogDescription: 'Use when migrating.',
      bodyLines: 1,
      sectionCount: 0,
      failedChecks: [],
    },
  })
  await store.queue
  let body = 'body v1'
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async (skill: string) => ({
        summary: { name: skill, description: 'Use when migrating.', source: 'user-dsh' },
        definition: { content: body, path: `/skills/${skill}/SKILL.md` },
        catalogComplete: true,
      }),
    },
  )
  try {
    toolResult(ctx, 'skill', { name: 'migrated-skill' })
    let events = await settle(store)
    assert.equal(
      events.filter((record) => record.t === 'edit' && record.skill === 'migrated-skill').length,
      0,
      'first load after legacy static record must not emit false-positive edit',
    )
    body = 'body v2 changed'
    toolResult(ctx, 'skill', { name: 'migrated-skill' })
    events = await settle(store)
    assert.equal(
      events.filter((record) => record.t === 'edit' && record.skill === 'migrated-skill').length,
      1,
      'subsequent real contentHash change emits edit',
    )
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('feedback on a still-open window after turn end is persisted immediately', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12, windowTtlMs: 60_000 },
    {
      store,
      resolveSkill: async (skill: string) => ({
        summary: { name: skill, description: 'Use when testing.' },
        definition: { content: '# ' + skill },
      }),
    },
  )
  try {
    toolResult(ctx, 'skill', { name: 'pdf' })
    sessionEvent(ctx, 'assistant/message', { message: { id: 'msg-1' } })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    let records = await settle(store)
    const before = records.length
    sessionEvent(ctx, 'feedback/message-put', {
      item: { messageId: 'msg-1', rating: 'positive', category: 'good' },
    })
    records = await settle(store)
    assert.ok(records.length > before, 'rating must append an updated window record immediately')
    let latest = records.filter((record) => record.t === 'window').at(-1) as Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.positive, 1)
    assert.equal(latest.feedback?.categories.good, 1)
    assert.equal(latest.closeReason, 'turn-end', 'an update keeps the persisted close reason')

    const afterPut = records.length
    sessionEvent(ctx, 'feedback/message-delete', { messageId: 'msg-1' })
    records = await settle(store)
    assert.ok(records.length > afterPut, 'deletion must append an updated window record immediately')
    latest = records.filter((record) => record.t === 'window').at(-1) as Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.positive ?? 0, 0)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('late feedback repair preserves earlier ratings and updates all parallel sibling windows', async () => {
  const { dir, store } = await tempStore()
  const resolveSkill = async (skill: string) => ({
    summary: { name: skill, description: 'Use when testing sibling repair.' },
    definition: { content: '# ' + skill },
  })
  const firstCtx = fakeCtx()
  const first = createRecorder(firstCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store, resolveSkill })
  try {
    firstCtx.emit('agent/pre-step', { agent, step: 1, turn: 1, messages: [] }, () => 'next')
    toolResult(firstCtx, 'skill', { name: 'pdf' })
    toolResult(firstCtx, 'skill', { name: 'xlsx' })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-1' } })
    sessionEvent(firstCtx, 'feedback/message-put', {
      item: { messageId: 'msg-1', rating: 'positive', category: 'good' },
    })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-2' } })
    sessionEvent(firstCtx, 'feedback/message-put', {
      item: { messageId: 'msg-2', rating: 'negative', category: 'bad' },
    })
    firstCtx.emit('agent/turn-stopping', { agent, turn: 1 })
    firstCtx.emit('agent/inbox/claimed', {
      agent,
      message: { content: [{ type: 'text', text: 'next' }] },
    })
    await settle(store)
    await first.dispose()

    const secondCtx = fakeCtx()
    const second = createRecorder(secondCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
    try {
      sessionEvent(secondCtx, 'feedback/message-put', {
        item: { messageId: 'msg-2', rating: 'positive', category: 'good' },
      })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const records = await settle(store)
      const latestByWindow = new Map<string, Fake>()
      for (const record of records) {
        if (record.t === 'window' && typeof record.windowId === 'string') {
          latestByWindow.set(record.windowId, record)
        }
      }
      const windows = [...latestByWindow.values()]
      assert.equal(windows.length, 2, 'both sibling windows are present')
      for (const window of windows) {
        assert.equal(window.feedback?.positive, 2, 'msg-1 rating was preserved and msg-2 updated')
        assert.equal(window.feedback?.negative, 0, 'the old negative rating was replaced')
        assert.equal(window.feedback?.categories.good, 2)
        assert.equal(window.feedback?.categories.bad, undefined)
      }
    } finally {
      await second.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('feedback repair keeps redacted notes redacted', async () => {
  const { dir, store } = await tempStore()
  const resolveSkill = async (skill: string) => ({
    summary: { name: skill, description: 'Use when testing redaction.' },
    definition: { content: '# ' + skill },
  })
  const firstCtx = fakeCtx()
  const first = createRecorder(
    firstCtx,
    { windowToolCalls: 12, windowTtlMs: 60_000, redactCorrections: true },
    { store, resolveSkill },
  )
  try {
    toolResult(firstCtx, 'skill', { name: 'pdf' })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-1' } })
    sessionEvent(firstCtx, 'feedback/message-put', {
      item: { messageId: 'msg-1', rating: 'negative', note: 'very secret text' },
    })
    firstCtx.emit('agent/turn-stopping', { agent, turn: 1 })
    firstCtx.emit('agent/inbox/claimed', {
      agent,
      message: { content: [{ type: 'text', text: 'next' }] },
    })
    await settle(store)
    await first.dispose()

    const secondCtx = fakeCtx()
    const second = createRecorder(
      secondCtx,
      { windowToolCalls: 12, windowTtlMs: 60_000, redactCorrections: true },
      { store },
    )
    try {
      sessionEvent(secondCtx, 'feedback/message-put', {
        item: { messageId: 'msg-1', rating: 'negative', note: 'another secret text' },
      })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const records = await settle(store)
      const raw = JSON.stringify(records.filter((record) => record.t === 'window'))
      assert.doesNotMatch(raw, /very secret text/)
      assert.doesNotMatch(raw, /another secret text/)
      const latest = records.filter((record) => record.t === 'window').at(-1) as Fake | undefined
      assert.ok(latest)
      assert.match(String(latest.feedback?.notes?.[0] ?? ''), /redacted/)
    } finally {
      await second.dispose()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy single-message window feedback is replaced exactly and stays redacted', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  await store.append({
    t: 'window',
    v: 1,
    at: 1000,
    windowId: 'legacy-single',
    sessionId: 'session-1',
    skill: 'pdf',
    toolCalls: 1,
    errors: 0,
    errorNames: [],
    corrections: [],
    otherSkills: [],
    turnEnded: true,
    truncated: false,
    messageIds: ['msg-1'],
    feedback: { positive: 1, negative: 0, categories: { good: 1 }, notes: ['old note'] },
    closeReason: 'user-turn',
  })
  await store.queue
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000, redactCorrections: true }, { store })
  try {
    sessionEvent(ctx, 'feedback/message-put', {
      item: { messageId: 'msg-1', rating: 'negative', category: 'bad', note: 'new secret text' },
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    let records = await settle(store)
    let latest = records.filter((record) => record.t === 'window' && record.windowId === 'legacy-single').at(-1) as
      Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.positive, 0, 'old positive rating is replaced, not accumulated')
    assert.equal(latest.feedback?.negative, 1)
    assert.equal(latest.feedback?.categories.bad, 1)
    assert.equal(latest.feedback?.categories.good, undefined, 'old category is replaced')
    assert.equal(latest.feedback?.notes?.length, 1)
    assert.match(String(latest.feedback?.notes?.[0] ?? ''), /redacted/)
    assert.doesNotMatch(JSON.stringify(latest), /new secret text|old note/)
    assert.equal(latest.feedbackItems?.['msg-1']?.rating, 'negative')
    assert.match(String(latest.feedbackItems?.['msg-1']?.note ?? ''), /redacted/)

    sessionEvent(ctx, 'feedback/message-delete', { messageId: 'msg-1' })
    await new Promise((resolve) => setTimeout(resolve, 80))
    records = await settle(store)
    latest = records.filter((record) => record.t === 'window' && record.windowId === 'legacy-single').at(-1) as
      Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.negative ?? 0, 0, 'deletion replaces the legacy rating exactly')
    assert.equal(latest.feedback?.positive ?? 0, 0)
    assert.equal(Object.keys(latest.feedback?.categories ?? {}).length, 0)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('legacy multi-message window migration replaces ambiguous feedback without double counting', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  await store.append({
    t: 'window',
    v: 1,
    at: 1000,
    windowId: 'legacy-multi',
    sessionId: 'session-1',
    skill: 'pdf',
    toolCalls: 1,
    errors: 0,
    errorNames: [],
    corrections: [],
    otherSkills: [],
    turnEnded: true,
    truncated: false,
    messageIds: ['msg-1', 'msg-2'],
    feedback: {
      positive: 1,
      negative: 1,
      categories: { good: 1, bad: 1 },
      notes: ['first note', 'second note'],
    },
    closeReason: 'user-turn',
  })
  await store.queue
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    sessionEvent(ctx, 'feedback/message-put', {
      item: { messageId: 'msg-2', rating: 'positive', category: 'good' },
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    let records = await settle(store)
    let latest = records.filter((record) => record.t === 'window' && record.windowId === 'legacy-multi').at(-1) as
      Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.positive, 1, 'no double count of the updated message')
    assert.equal(latest.feedback?.negative, 0)
    assert.equal(latest.feedback?.categories.good, 1)
    assert.equal(latest.feedback?.categories.bad, undefined)
    assert.equal(latest.feedback?.notes?.length ?? 0, 0, 'ambiguous legacy notes are dropped')

    // Afterwards every message is tracked exactly.
    sessionEvent(ctx, 'feedback/message-put', {
      item: { messageId: 'msg-1', rating: 'negative', category: 'bad' },
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    records = await settle(store)
    latest = records.filter((record) => record.t === 'window' && record.windowId === 'legacy-multi').at(-1) as
      Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedback?.positive, 1)
    assert.equal(latest.feedback?.negative, 1)
    assert.equal(latest.feedback?.categories.good, 1)
    assert.equal(latest.feedback?.categories.bad, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('out-of-order async static resolves do not regress the fingerprint or duplicate edits', async () => {
  const realNow = Date.now
  let clock = 1_000_000
  Date.now = () => clock
  const { dir, store } = await tempStore()
  try {
    const seedCtx = fakeCtx()
    const seed = createRecorder(
      seedCtx,
      { windowToolCalls: 12 },
      {
        store,
        resolveSkill: async (skill: string) => ({
          summary: { name: skill, description: 'Use when racing.' },
          definition: { content: 'v0' },
        }),
      },
    )
    toolResult(seedCtx, 'skill', { name: 'race' })
    await settle(store)
    await seed.dispose()

    const ctx = fakeCtx()
    let calls = 0
    const gate: { release?: () => void } = {}
    const resolveSkill = (skill: string) => {
      calls += 1
      const result = {
        summary: { name: skill, description: 'Use when racing.' },
        definition: { content: calls === 1 ? 'v1' : 'v2' },
      }
      if (calls === 1) {
        return new Promise<typeof result>((resolve) => {
          gate.release = () => resolve(result)
        })
      }
      return Promise.resolve(result)
    }
    const recorder = createRecorder(ctx, { windowToolCalls: 12 }, { store, resolveSkill })
    try {
      clock = 2_000_000
      toolResult(ctx, 'skill', { name: 'race' })
      clock = 2_001_000
      toolResult(ctx, 'skill', { name: 'race' })
      await settle(store)
      gate.release?.()
      await settle(store)
      let edits = (await store.readAll()).filter((record) => record.t === 'edit' && record.skill === 'race')
      assert.deepEqual(
        edits.map((record) => record.at),
        [2_001_000],
        'the stale older resolve must not emit or regress the edit ledger',
      )
      clock = 2_700_000
      toolResult(ctx, 'skill', { name: 'race' })
      edits = (await settle(store)).filter((record) => record.t === 'edit' && record.skill === 'race')
      assert.deepEqual(
        edits.map((record) => record.at),
        [2_001_000],
        'loading the same v2 again must not emit a duplicate edit',
      )
    } finally {
      await recorder.dispose()
    }
  } finally {
    Date.now = realNow
    await rm(dir, { recursive: true, force: true })
  }
})

test('manual /skill-name invocation window joins with its skill record in foldSamples', async () => {
  const { foldSamples } = await import('../src/lib/store.ts')
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    ctx.emit(
      'agent/pre-step',
      {
        agent,
        turn: 1,
        step: 1,
        messages: [
          {
            id: 'inv-msg-1',
            source: { kind: 'skill-invocation', name: 'my-skill' },
            content: [{ type: 'text', text: '# My Skill' }],
          },
        ],
      },
      () => undefined,
    )
    toolResult(ctx, 'bash', { command: 'echo ok' }, { isError: false })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const folded = foldSamples(records)
    const group = folded.find((g) => g.skill === 'my-skill')
    assert.ok(group, 'folded samples must include /skill-name invocation')
    assert.equal(group.samples[0].window?.toolCalls, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('feedbackSession.notes survive restart on a multi-message window with no prior message ratings', async () => {
  const { dir, store } = await tempStore()
  const firstCtx = fakeCtx()
  const first = createRecorder(firstCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    toolResult(firstCtx, 'skill', { name: 'pdf' }, { isError: false })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-1' } }, agent.id)
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-2' } }, agent.id)
    sessionEvent(firstCtx, 'feedback/record', { text: 'keep this session note', category: 'ux' }, agent.id)
    firstCtx.emit('agent/turn-stopping', { agent, turn: 1 })
    firstCtx.emit('agent/inbox/claimed', { agent, message: { content: [{ type: 'text', text: 'next' }] } })
    await settle(store)
  } finally {
    await first.dispose()
  }

  const secondCtx = fakeCtx()
  const second = createRecorder(secondCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    sessionEvent(
      secondCtx,
      'feedback/message-put',
      { item: { messageId: 'msg-1', rating: 'positive', note: 'good reply' } },
      agent.id,
    )
    await second.flush()
    const records = await settle(store)
    const latest = records.filter((r) => r.t === 'window' && r.sessionId === agent.id).at(-1) as Fake | undefined
    assert.ok(latest)
    assert.ok(
      (latest.feedbackSession?.notes ?? []).includes('keep this session note'),
      `expected session note preserved, got ${JSON.stringify(latest.feedbackSession)}`,
    )
  } finally {
    await second.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('retired windows from session A do not intercept feedback for session B', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    const agentA = { id: 'session-A', session: { header: { origin: 'user' } } }
    const agentB = { id: 'session-B', session: { header: { origin: 'user' } } }
    ctx.emit(
      'tools/result',
      { callId: 'ca', name: 'skill', arguments: { name: 'alpha' }, agent: agentA },
      { isError: false, value: null, content: [] },
    )
    sessionEvent(ctx, 'assistant/message', { message: { id: 'shared-msg' } }, agentA.id)
    ctx.emit('agent/turn-stopping', { agent: agentA, turn: 1 })
    ctx.emit('agent/inbox/claimed', { agent: agentA, message: { content: [{ type: 'text', text: 'next' }] } })

    ctx.emit(
      'tools/result',
      { callId: 'cb', name: 'skill', arguments: { name: 'beta' }, agent: agentB },
      { isError: false, value: null, content: [] },
    )
    sessionEvent(ctx, 'assistant/message', { message: { id: 'shared-msg' } }, agentB.id)
    sessionEvent(
      ctx,
      'feedback/message-put',
      { item: { messageId: 'shared-msg', rating: 'positive', category: 'good' } },
      agentB.id,
    )
    ctx.emit('agent/turn-stopping', { agent: agentB, turn: 1 })
    const records = await settle(store)
    const winA = records.filter((r) => r.t === 'window' && r.sessionId === agentA.id).at(-1) as Fake | undefined
    const winB = records.filter((r) => r.t === 'window' && r.sessionId === agentB.id).at(-1) as Fake | undefined
    assert.equal(winA?.feedback?.positive ?? 0, 0, 'session A retired window must not receive session B feedback')
    assert.equal(winB?.feedback?.positive, 1)
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('feedback/record persists immediately on a turn-ended open window', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    toolResult(ctx, 'skill', { name: 'pdf' }, { isError: false })
    ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    let records = await settle(store)
    const before = records.length
    sessionEvent(ctx, 'feedback/record', { text: 'great workflow', category: 'ux' }, agent.id)
    records = await settle(store)
    assert.ok(records.length > before, 'feedback/record must persist immediately after turn-end')
    const latest = records.filter((r) => r.t === 'window').at(-1) as Fake | undefined
    assert.ok((latest?.feedbackSession?.notes ?? []).includes('great workflow'))
    assert.equal(latest?.closeReason, 'turn-end')
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent persisted feedback repairs serialize without losing updates or resurrecting deletes', async () => {
  const { dir, store } = await tempStore()
  const firstCtx = fakeCtx()
  const first = createRecorder(firstCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    toolResult(firstCtx, 'skill', { name: 'pdf' }, { isError: false })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-1' } }, agent.id)
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'msg-2' } }, agent.id)
    firstCtx.emit('agent/turn-stopping', { agent, turn: 1 })
    firstCtx.emit('agent/inbox/claimed', { agent, message: { content: [{ type: 'text', text: 'next' }] } })
    await settle(store)
  } finally {
    await first.dispose()
  }

  const secondCtx = fakeCtx()
  const second = createRecorder(secondCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    // Fire concurrent put(msg-1), put(msg-2), delete(msg-1).
    sessionEvent(secondCtx, 'feedback/message-put', { item: { messageId: 'msg-1', rating: 'positive' } }, agent.id)
    sessionEvent(secondCtx, 'feedback/message-put', { item: { messageId: 'msg-2', rating: 'negative' } }, agent.id)
    sessionEvent(secondCtx, 'feedback/message-delete', { messageId: 'msg-1' }, agent.id)
    await second.flush()
    const records = await settle(store)
    const latest = records.filter((r) => r.t === 'window').at(-1) as Fake | undefined
    assert.ok(latest)
    assert.equal(latest.feedbackItems?.['msg-1'], undefined, 'deleted msg-1 must not be resurrected')
    assert.equal(latest.feedbackItems?.['msg-2']?.rating, 'negative', 'concurrent msg-2 rating must survive')
    assert.equal(latest.feedback?.positive, 0)
    assert.equal(latest.feedback?.negative, 1)
  } finally {
    await second.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('ensureFingerprintSeed ignores rejected edits when seeding lastEditAt', async () => {
  const { dir, store } = await tempStore()
  await store.append({ t: 'edit', at: 5000, skill: 'seeded-skill', verdict: 'reject', dimension: 'static' })
  await store.append({ t: 'static', at: 1000, skill: 'seeded-skill', static: { contentHash: 'hash-v1', score: 80 } })
  await store.queue
  const ctx = fakeCtx()
  const recorder = createRecorder(
    ctx,
    { windowToolCalls: 12 },
    {
      store,
      resolveSkill: async () => ({
        summary: { name: 'seeded-skill', description: 'Use when seeding.' },
        definition: { content: 'new body different hash' },
        catalogComplete: true,
      }),
    },
  )
  try {
    toolResult(ctx, 'skill', { name: 'seeded-skill' }, { isError: false })
    const records = await settle(store)
    const autoEdits = records.filter((r) => r.t === 'edit' && r.skill === 'seeded-skill' && r.verdict !== 'reject')
    assert.equal(
      autoEdits.length,
      1,
      'rejected edit at 5000 must not suppress auto-detected edit after static hash-v1 at 1000',
    )
  } finally {
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('late feedback on a stale-expired window hits retired index without full store.readAll()', async () => {
  const { dir, store } = await tempStore()
  const ctx = fakeCtx()
  const realNow = Date.now
  let clock = 1_000_000
  Date.now = () => clock
  const recorder = createRecorder(ctx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  let readAllCalls = 0
  const origReadAll = store.readAll.bind(store)
  store.readAll = async (...args) => {
    readAllCalls += 1
    return origReadAll(...args)
  }
  try {
    ctx.emit('agent/pre-step', { agent, step: 1, turn: 1, messages: [] }, () => {})
    toolResult(ctx, 'skill', { name: 'stale-skill' }, { isError: false })
    sessionEvent(ctx, 'assistant/message', { messageId: 'msg-stale-1', usage: { inputTokens: 10, outputTokens: 5 } })
    await recorder.flush()
    readAllCalls = 0

    // Advance past windowTtlMs and expire via tools/result
    clock += 120_000
    toolResult(ctx, 'read', { path: 'a.txt' }, { isError: false })
    await recorder.flush()

    // Late feedback arrives for the expired window
    sessionEvent(ctx, 'feedback/message-put', { item: { messageId: 'msg-stale-1', rating: 'positive' } })
    await recorder.flush()

    assert.equal(readAllCalls, 0, 'stale-expired window must be retired in memory, not trigger store.readAll()')
    const records = await origReadAll()
    const matching = records.filter((r) => r.t === 'window' && r.skill === 'stale-skill')
    assert.equal(matching.at(-1)?.feedback?.positive, 1, 'late feedback must persist onto the expired window')
  } finally {
    Date.now = realNow
    await recorder.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('prototype-named message ids persist as own feedback items and survive later updates', async () => {
  const { dir, store } = await tempStore()
  const firstCtx = fakeCtx()
  const first = createRecorder(firstCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    toolResult(firstCtx, 'skill', { name: 'pdf' })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: '__proto__' } })
    sessionEvent(firstCtx, 'assistant/message', { message: { id: 'constructor' } })
    sessionEvent(firstCtx, 'feedback/message-put', {
      item: { messageId: '__proto__', rating: 'negative', category: 'bad', note: 'first' },
    })
    sessionEvent(firstCtx, 'feedback/message-put', {
      item: { messageId: 'constructor', rating: 'positive', category: 'good', note: 'second' },
    })
    firstCtx.emit('agent/turn-stopping', { agent, turn: 1 })
    const records = await settle(store)
    const latest = records.filter((record) => record.t === 'window').at(-1) as Fake | undefined
    assert.ok(latest)
    const items = latest.feedbackItems as Record<string, { rating?: string }>
    assert.equal(Object.prototype.hasOwnProperty.call(items, '__proto__'), true, 'msg id __proto__ must be an own key')
    assert.equal(items['__proto__']?.rating, 'negative')
    assert.equal(items['constructor']?.rating, 'positive')
    assert.equal(latest.feedback?.positive, 1)
    assert.equal(latest.feedback?.negative, 1)
    assert.equal(latest.feedback?.categories.bad, 1)
    assert.equal(latest.feedback?.categories.good, 1)
  } finally {
    await first.dispose()
  }

  const secondCtx = fakeCtx()
  const second = createRecorder(secondCtx, { windowToolCalls: 12, windowTtlMs: 60_000 }, { store })
  try {
    sessionEvent(secondCtx, 'feedback/message-put', {
      item: { messageId: '__proto__', rating: 'positive', category: 'good', note: 'updated' },
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const records = await settle(store)
    const latest = records.filter((record) => record.t === 'window').at(-1) as Fake | undefined
    assert.ok(latest)
    const items = latest.feedbackItems as Record<string, { rating?: string }>
    assert.equal(Object.prototype.hasOwnProperty.call(items, '__proto__'), true)
    assert.equal(items['__proto__']?.rating, 'positive')
    assert.equal(items['constructor']?.rating, 'positive')
    assert.equal(latest.feedback?.positive, 2)
    assert.equal(latest.feedback?.negative ?? 0, 0)
    assert.equal(latest.feedback?.categories.good, 2)
    assert.equal(latest.feedback?.categories.bad, undefined)
  } finally {
    await second.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
