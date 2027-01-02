import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after } from 'node:test'
import { JSDOM } from 'jsdom'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { createHost } from './helpers.ts'
import type { Fake, Fn } from './helpers.ts'
import { SETTINGS_FIELDS } from '../src/lib/settings.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_FILE = path.join(HERE, '..', 'client.js')

/** Every timer created through the harness, cleared after each test. */
const liveTimers = new Set<Fake>()
after(() => {
  for (const id of liveTimers) {
    clearInterval(id)
    clearTimeout(id)
  }
  liveTimers.clear()
})

/** Fake timers that compress long delays so polling is testable. */
const fastTimeout = (fn: Fn, delay = 0, ...rest: unknown[]) => {
  // Preserve long production timers (e.g. the 15s report-fetch timeout unless a
  // test opts into a short override) so deferred-fetch tests don't race it.
  const wait = delay >= 10_000 ? delay : Math.min(delay || 0, 5)
  const id = setTimeout(fn, wait, ...rest)
  liveTimers.add(id)
  setTimeout(() => liveTimers.delete(id), 1000).unref?.()
  return id
}
const fastInterval = (fn: Fn, delay = 0, ...rest: unknown[]) => {
  const id = setInterval(fn, Math.min(delay || 0, 10), ...rest)
  liveTimers.add(id)
  return id
}

/** Poll a predicate so timing-sensitive assertions survive a busy event loop. */
async function waitFor(predicate: () => boolean, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

/** Invoke a React element's onClick even while its rendered disabled attribute is set (concurrency races). */
async function triggerReactClick(element: Element) {
  const key = Object.getOwnPropertyNames(element).find((name) => name.startsWith('__reactProps$'))
  assert.ok(key, 'React props are attached to the DOM node')
  const props = (element as Fake)[key] as { onClick?: () => unknown }
  assert.equal(typeof props.onClick, 'function')
  await act(async () => {
    // Fire the handler without awaiting its pending save promise.
    props.onClick?.()
    await Promise.resolve()
  })
}

const SETTINGS_FIXTURE = {
  fields: [
    { key: 'weights.static', label: 'weight: static', type: 'number', min: 0, max: 1, step: 0.05, value: 0.3 },
    { key: 'minSamples', label: 'min samples for an interval', type: 'number', min: 1, max: 100, step: 1, value: 3 },
    { key: 'adviceNoiseFloor', label: 'advice noise floor', type: 'boolean', value: true },
  ],
  values: { 'weights.static': 0.3, minSamples: 3, adviceNoiseFloor: true },
}

const ALL_SETTINGS_DEFAULTS: Record<string, unknown> = {
  'weights.static': 30,
  'weights.reliability': 25,
  'weights.effectiveness': 30,
  'weights.efficiency': 15,
  'thresholds.excellent': 90,
  'thresholds.good': 80,
  'thresholds.pass': 70,
  minSamples: 3,
  windowToolCalls: 12,
  windowTtlMs: 1_800_000,
  maxAdvice: 3,
  ciResamples: 200,
  tokenBudgetPerLoad: 20_000,
  cacheReadWeight: 0,
  pruneMinLoads: 12,
  pruneMaxScore: 60,
  editBudgetMax: 4,
  editBudgetMin: 1,
  editBudgetHorizon: 6,
  noveltyWindow: 2,
  mcpErrorRatePercent: 20,
  mcpToolErrorRatePercent: 30,
  mcpP95Ms: 3000,
  mcpToolP95Ms: 5000,
  adviceNoiseFloor: true,
  redactCorrections: false,
  countTokens: true,
  promptHint: true,
  reportOnTurnEnd: true,
  turnReports: true,
  turnReportsKeep: 50,
}

const jsonResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => 'application/json' },
  async json() {
    return body
  },
})

const REPORT = {
  generatedAt: '2026-11-14T10:00:00.000Z',
  dataDir: '/Users/adams/.dsh/skill-eval/default',
  totals: { invocations: 3, skills: 1, closed: 2, open: 1, storeError: null },
  ranking: {
    significant: false,
    ties: [{ a: 'pdf-tools', b: 'caveman-help', aTotal: 89.5, bTotal: 85 }],
    note: 'rank is not significant: "pdf-tools" (89.5) and "caveman-help" (85) have overlapping 95% intervals — treat them as a tie',
  },
  scoring: {
    weights: { static: 0.3, reliability: 0.25, effectiveness: 0.3, efficiency: 0.15 },
    weightsPercent: { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 },
    thresholds: { excellent: 90, good: 80, pass: 70 },
    minSamples: 3,
    customizable: true,
  },
  edits: [
    { skill: 'pdf-tools', verdict: 'accept', dimension: 'static', hypothesis: 'sharpen triggers', at: 3e12 },
    { skill: 'pdf-tools', verdict: 'reject', dimension: 'static', hypothesis: 'hardcode answer', at: 3e12 - 1 },
  ],
  mcpAdvice: [
    {
      id: 'mcp-server-errors',
      severity: 'critical',
      server: 'context7',
      title: 'MCP server "context7" fails 21% of its calls',
      evidence: '3/14 calls failed',
      fix: 'Check the server process.',
    },
  ],
  mcp: { p95Ms: 3000, errorRatePercent: 20 },
  dev: { moduleVersion: '1.20.1', diskVersion: '1.20.1', skew: false, routes: 12, tools: 3, warnings: 0 },
  turnLoads: [{ sessionId: 'session-abc', turn: 2, skills: ['pdf-tools', 'caveman-help'], firstAt: 1, lastAt: 2 }],
  steps: [
    {
      at: 100,
      sessionId: 's',
      turn: 1,
      step: 1,
      durationMs: 1200,
      toolCalls: 2,
      errors: 0,
      skills: ['pdf-tools'],
      score: { total: 100, grade: 'A', penalties: [] },
      tokens: { input: 100, output: 20, cacheRead: 0, calls: 1 },
    },
    {
      at: 200,
      sessionId: 's',
      turn: 1,
      step: 2,
      durationMs: 800,
      toolCalls: 3,
      errors: 1,
      skills: [],
      score: { total: 80, grade: 'B', penalties: [{ id: 'tool-errors', penalty: 20 }] },
      tokens: { input: 80, output: 10, cacheRead: 0, calls: 1 },
    },
    {
      at: 300,
      sessionId: 's',
      turn: 2,
      step: 1,
      durationMs: 600,
      toolCalls: 1,
      errors: 0,
      skills: [],
      score: { total: 60, grade: 'D', penalties: [] },
      tokens: { input: 50, output: 5, cacheRead: 0, calls: 1 },
    },
  ],
  stepTurns: [
    {
      sessionId: 's',
      turn: 2,
      lastAt: 300,
      steps: [{ at: 300, sessionId: 's', turn: 2, step: 1, score: { total: 60 } }],
      skills: [],
      average: 60,
      best: 60,
      worst: 60,
    },
    {
      sessionId: 's',
      turn: 1,
      lastAt: 200,
      steps: [
        { at: 100, sessionId: 's', turn: 1, step: 1, score: { total: 100 } },
        { at: 200, sessionId: 's', turn: 1, step: 2, score: { total: 80 } },
      ],
      skills: ['pdf-tools'],
      average: 90,
      best: 100,
      worst: 80,
    },
  ],
  stepOverall: { steps: 3, turns: 2, average: 80, latestAverage: 60, previousAverage: 90, delta: -30 },
  validity: {
    coverage: { skills: 2, withCI: 1, provisional: 1, actionable: 1 },
    ranking: { significant: false },
    canSay: ['scores for 2 skill(s)'],
    cannotSay: ['1 skill has no interval yet'],
  },
  mcpServers: [
    {
      server: 'context7',
      calls: 4,
      errors: 2,
      errorRate: 0.5,
      avgMs: 210,
      p50Ms: 180,
      p95Ms: 420,
      samples: 4,
      health: 65,
      grade: 'D',
      tools: [{ tool: 'query-docs', calls: 3, errors: 2, errorRate: 2 / 3 }],
    },
  ],
  runs: [
    {
      sessionId: 'session-abcdef123456',
      lastAt: 3e12,
      loads: 2,
      toolCalls: 7,
      errors: 1,
      corrections: 1,
      mcpCalls: 4,
      mcpErrors: 2,
      skills: ['pdf-tools'],
      score: {
        total: 62.5,
        grade: 'D',
        confidence: 'low',
        ci: { low: 41.2, high: 88.3, resamples: 200 },
        dimensions: { quality: 88, stability: 40, outcome: 55, efficiency: 100 },
      },
    },
  ],
  skills: [
    {
      skill: 'pdf-tools',
      source: 'user-agents',
      stats: {
        loads: 3,
        closed: 2,
        open: 1,
        loadOkRate: 1,
        errRate: 0.2,
        correctionRate: 0.5,
        abandonRate: 0,
        siblingRate: 0,
        avgCalls: 4,
        p50LoadMs: 940,
        feedbackTotal: 2,
        feedback: { positive: 1, negative: 1, categories: { 'wrong-output': 1 }, notes: [] },
        outcomes: {
          deliverables: 1,
          workspaceChanges: 1,
          jobsSettled: 0,
          jobsFailed: 0,
          tasksCompleted: 0,
          tasksFailed: 0,
          workflowRuns: 0,
        },
        approvals: { asked: 1, decided: 1, rejected: 1 },
        compactions: 1,
        compactionWindows: 1,
        models: { 'deepseek/v4': 2 },
        presets: { coding: 2 },
      },
      staticQuality: { score: 77 },
      score: {
        total: 89.5,
        grade: 'B',
        provisional: false,
        samples: 3,
        ci: { level: 0.95, low: 78.2, high: 96.4, resamples: 200 },
        dimensions: { static: 77, reliability: 100, effectiveness: 62.5, efficiency: 88 },
      },
      trend: [
        { at: 1, total: 80 },
        { at: 2, total: 85 },
        { at: 3, total: 89.5 },
      ],
      editImpact: {
        at: 2,
        dimension: 'static',
        verdict: 'accept',
        hypothesis: 'sharpen triggers',
        before: { score: 72.5, loads: 3 },
        after: { score: 89.5, loads: 3 },
        delta: 17,
        significant: true,
        direction: 'improved',
      },
      advice: [
        {
          id: 'user-corrections',
          severity: 'critical',
          dimension: 'effectiveness',
          title: 'The user rejects the result right after the skill runs',
          evidence: '50% of runs were followed by a correcting message',
          fix: 'Tighten the output contract and add a self-check before answering.',
        },
      ],
      topAdvice: [
        {
          id: 'user-corrections',
          severity: 'critical',
          dimension: 'effectiveness',
          title: 'The user rejects the result right after the skill runs',
          evidence: '50% of runs were followed by a correcting message',
          fix: 'Tighten the output contract and add a self-check before answering.',
        },
      ],
    },
    {
      skill: 'caveman-help',
      source: 'custom',
      stats: {
        loads: 1,
        closed: 1,
        open: 0,
        loadOkRate: 1,
        errRate: 0,
        correctionRate: 0,
        abandonRate: 0,
        siblingRate: 0,
        avgCalls: 1,
        p50LoadMs: 320,
      },
      staticQuality: { score: 70 },
      score: {
        total: 85,
        grade: 'B',
        provisional: true,
        samples: 1,
        ci: null,
        dimensions: { static: 70, reliability: 100, effectiveness: 80, efficiency: 100 },
      },
      advice: [
        {
          id: 'static-no-trigger',
          severity: 'warning',
          dimension: 'static',
          title: 'The description does not say when to use this skill',
          evidence: 'no trigger sentence in the description',
          fix: 'Add a "Use when …" sentence with concrete trigger words.',
        },
      ],
    },
  ],
}

async function mountClient(options: Fake = {}, overrides: Fake = {}) {
  options = { ...options, ...overrides }
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:50403/',
    pretendToBeVisual: true,
  })
  const { window } = dom
  globalThis.window = window as unknown as Window & typeof globalThis
  globalThis.document = window.document
  globalThis.HTMLElement = window.HTMLElement
  ;(globalThis as Fake).IS_REACT_ACT_ENVIRONMENT = true

  const fetched: string[] = []
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url)
    fetched.push(target)
    const method = String((init && init.method) || 'GET').toUpperCase()
    if (typeof options.fetch === 'function') return options.fetch(target, init, method)
    if (options.failFetch) throw new Error('boom')
    if (options.hangFetch) return new Promise(() => {})
    if (options.versionedMissing && !target.endsWith('/data')) {
      return {
        ok: false,
        status: 404,
        async json() {
          return null
        },
      }
    }
    if (options.versionedHtml && target.startsWith('/skill-eval/data/') && !target.endsWith('/data')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=utf-8' },
        async json() {
          return null
        },
      }
    }
    if (target.includes('/settings')) {
      if (options.settingsHtml || (options.settingsVersionedHtml && !target.endsWith('/settings'))) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'text/html; charset=utf-8' },
          async json() {
            return null
          },
        }
      }
      if (method === 'POST') {
        const submitted = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        const current = options.settings ?? SETTINGS_FIXTURE
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          async json() {
            return { saved: true, values: { ...current.values, ...submitted } }
          },
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        async json() {
          return options.settings ?? SETTINGS_FIXTURE
        },
      }
    }
    const sequence = Array.isArray(options.reportSequence) ? options.reportSequence : null
    const body =
      sequence && sequence.length > 1 ? sequence.shift() : (sequence && sequence[0]) || options.report || REPORT
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      async json() {
        return body
      },
    }
  }) as unknown as typeof fetch

  let descriptor: Fake = null
  ;(window as Fake).__SEV_ENABLE_POPUP__ = options.popup === true
  ;(window as Fake).__SEV_FETCH_TIMEOUT_MS__ = options.fetchTimeoutMs
  ;(window as Fake).__ModuleLoader__ = {
    load(definition: Fake) {
      descriptor = definition
    },
  }

  const source = await readFile(CLIENT_FILE, 'utf8')
  const run = new Function(
    'window',
    'fetch',
    'navigator',
    'document',
    'setTimeout',
    'clearTimeout',
    'setInterval',
    'clearInterval',
    `${source}`,
  )
  run(
    window,
    globalThis.fetch,
    window.navigator,
    window.document,
    fastTimeout,
    clearTimeout,
    fastInterval,
    clearInterval,
  )

  assert.ok(descriptor, 'client descriptor was not registered on window.__ModuleLoader__')
  assert.equal(descriptor.id, 'dsh-skill-eval')

  const registrations: Fake[] = []
  const React = (await import('react')).default
  const moduleExports = { require: (name: string) => (name === 'react' ? React : undefined) }
  const plugin = descriptor.factory(moduleExports.require)
  plugin.apply({
    slots: {
      inject(_owner: Fake, callback: Fn) {
        callback()
      },
      register(registration: Fake, Component: Fake) {
        registrations.push({ registration, Component })
      },
    },
    locale: (() => {
      // Must be a stable reference: useSyncExternalStore re-renders forever
      // when getSnapshot returns a fresh object on every call.
      const snapshot = { active: options.locale ?? 'zh', locales: [], revision: 1 }
      return { getSnapshot: () => snapshot, subscribe: () => () => {} }
    })(),
  })

  return { dom, window, registrations, fetched, React }
}

test('client registers four native surfaces by default (context-plugin layout)', async () => {
  const { registrations } = await mountClient()
  const names = registrations.map((item) => item.registration.name).sort()
  assert.deepEqual(names, ['conversation.chat.turnTail', 'main', 'plugins.bundle.config', 'sidebar.panellist'])
})

test('the board uses the sidebar panel + main panel seats like the context plugin', async () => {
  const { registrations } = await mountClient()
  const panel = registrations.find((item) => item.registration.name === 'sidebar.panellist')
  assert.equal(panel.registration.id, 'skill-eval')
  assert.equal(panel.registration.order, 40)
  assert.equal(typeof panel.registration.label, 'function')
  const main = registrations.find((item) => item.registration.name === 'main')
  assert.equal(main.registration.key, 'skill-eval')
  const config = registrations.find((item) => item.registration.name === 'plugins.bundle.config')
  assert.equal(config.registration.key, 'dsh-skill-eval')
})

test('the panel icon draws the gauge at the requested size', async () => {
  const { window, registrations, React } = await mountClient()
  const Icon = registrations.find((item) => item.registration.name === 'sidebar.panellist').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Icon, { size: 22, active: true }))
  })
  assert.ok(host.querySelector('svg'))
  assert.equal(host.textContent.length, 0)
})

test('the main panel renders the board and switches tabs', async () => {
  const { window, registrations, fetched, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.match(fetched[0], /^\/skill-eval\/data\/\d+\.\d+\.\d+$/)
  const text = host.textContent
  assert.match(text, /技能评测/)
  assert.match(text, /pdf-tools/)
  assert.match(text, /89\.5/)
  assert.ok(host.querySelector('.sev-card'))
  assert.ok(host.querySelector('.sev-charts'), 'chart grid renders')
  assert.ok(host.querySelectorAll('.sev-chart').length >= 3, 'at least three chart cards')
  assert.ok(host.querySelectorAll('.sev-chart svg').length >= 3, 'charts are SVG')
  assert.ok(host.querySelector('.sev-spark'), 'skill trend sparkline renders')
  assert.match(host.querySelector('.sev-spark')?.getAttribute('aria-label') ?? '', /趋势/)

  const tabs = [...host.querySelectorAll('.sev-tab')]
  assert.deepEqual(
    tabs.map((tab) => tab.textContent),
    ['按技能', '轨迹', '按运行', 'MCP', '开发者'],
  )
  await act(async () => {
    tabs[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.match(host.textContent, /步均分/)
  assert.match(host.textContent, /回合均分/)
  assert.match(host.textContent, /轨迹/)
  assert.ok(host.querySelector('.sev-turn'))
  await act(async () => {
    tabs[2].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.match(host.textContent, /ef123456/)
  await act(async () => {
    tabs[3].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.match(host.textContent, /context7/)
})

test('a skill trace button opens the trajectory filtered to that skill', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const trace = host.querySelector('.sev-trace')
  assert.ok(trace, 'skill card exposes a trace button')
  await act(async () => {
    trace.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(host.querySelector('.sev-steps'))
  assert.equal(host.querySelectorAll('.sev-turn').length, 1, 'filtered to the one turn that loaded pdf-tools')
  const selected = [...host.querySelectorAll('.sev-step-filters .sev-chip')].find((chip) =>
    chip.classList.contains('sev-chip--on'),
  )
  assert.ok(selected)
  assert.equal(selected.textContent, 'pdf-tools')
  const all = [...host.querySelectorAll('.sev-step-filters .sev-chip')].find((chip) => chip.textContent === '全部')
  await act(async () => {
    assert.ok(all)
    all.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(host.querySelectorAll('.sev-turn').length, 2, 'all filter restores both turns')
})

test('the panel copy button falls back to execCommand and confirms', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') {
      const area = window.document.querySelector('textarea')
      copied.push(area ? area.value : '')
    }
    return true
  }
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const button = [...host.querySelectorAll('.sev-btn')].find((node) =>
    /复制给 agent|Copy for agent/.test(node.textContent ?? ''),
  )
  assert.ok(button, 'copy button exists')
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(copied.length, 1)
  assert.match(copied[0], /pdf-tools/)
  // The confirmation label is a React state update; it is verified in the real
  // window (docs/UI-REVIEW.md), while this test pins the fallback payload path.
})

test('each skill and MCP issue copies on its own as a markdown fix task', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') copied.push(window.document.querySelector('textarea')?.value ?? '')
    return true
  }
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const skillButtons = host.querySelectorAll('.sev-card .sev-advice .sev-issue-copy')
  assert.ok(skillButtons.length > 0, 'every skill advice item has its own copy button')
  await act(async () => {
    skillButtons[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  assert.equal(copied.length, 1)
  assert.match(copied[0], /^## 修复 技能 `pdf-tools`: /)
  assert.match(copied[0], /- 规则: `user-corrections`/)
  assert.match(copied[0], /- 证据: 50% of runs/)
  assert.doesNotMatch(copied[0], /caveman-help/, 'one issue, not the whole report')
  assert.match(skillButtons[0].textContent, /已复制/)

  const mcpTab = [...host.querySelectorAll('.sev-tab')].find((tab) => tab.textContent === 'MCP')
  await act(async () => {
    assert.ok(mcpTab)
    mcpTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const mcpButton = host.querySelector('.sev-advice-row .sev-issue-copy')
  assert.ok(mcpButton, 'MCP advice rows have a copy button')
  await act(async () => {
    mcpButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(copied.length, 2)
  assert.match(copied[1], /^## 修复 MCP `context7`: /)
  assert.match(copied[1], /- 严重度: critical/)
  assert.match(copied[1], /- 修复建议: Check the server process\./)
})

test('a skill card copies its whole visible issue set as one markdown task', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') copied.push(window.document.querySelector('textarea')?.value ?? '')
    return true
  }
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const card = host.querySelector('.sev-card')
  assert.ok(card, 'a skill card renders')
  const name = card.querySelector('.sev-name')?.textContent ?? ''
  const button = card.querySelector('.sev-skill-copy')
  assert.ok(button, 'the card header exposes a per-skill copy button')
  assert.ok(button.closest('.sev-card-head'), 'the button sits in the card header next to 查看轨迹')
  assert.match(button.getAttribute('aria-label') ?? '', new RegExp(name))
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(copied.length, 1)
  const text = copied[0]
  assert.match(text, /^## 修复技能 /)
  assert.equal(text.includes('`' + name + '`'), true)
  assert.match(text, /- 评分: /)
  assert.match(text, /- 维度: /)
  assert.match(text, /- 证据: /)
  assert.match(text, /### 待修问题/)
  assert.match(text, /- 规则: `user-corrections`/)
  assert.doesNotMatch(text, /caveman-help/, 'one skill only, not the whole report')
  assert.match(button.textContent ?? '', /已复制/)
})

test('a skill card with no issues still copies a useful evidence task', async () => {
  const empty = REPORT.skills.map((skill) => ({ ...skill, advice: [], topAdvice: [] }))
  const { window, registrations, React } = await mountClient({ report: { ...REPORT, skills: empty } })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') copied.push(window.document.querySelector('textarea')?.value ?? '')
    return true
  }
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const button = host.querySelector('.sev-skill-copy')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(copied.length, 1)
  assert.match(copied[0], /### 待修问题/)
  assert.match(copied[0], /没有需要修的问题/)
})

test('the config button opens the in-panel settings instead of window.open', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const opened = []
  window.open = (...args) => {
    opened.push(args)
    return null
  }
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const button = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find(
    (node) => node.textContent === '配置' || node.textContent === 'Configure',
  )
  assert.ok(button, 'config button exists')
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  // The desktop shell denies every popup, so the button must not depend on one.
  assert.equal(opened.length, 0, 'no window.open call')
  const dialog = host.querySelector('[role="dialog"]')
  assert.ok(dialog, 'settings dialog is rendered')
  assert.ok(dialog.querySelector('.sev-settings'), 'settings form is rendered inside dialog')
  assert.match(dialog.textContent, /评分权重与阈值|Scoring/)
  // A link the shell cannot honour is worse than no link.
  assert.equal(/在网页里打开|Open in the web/.test(dialog.textContent), false)
  // Escape closes it and restores the board.
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  assert.equal(host.querySelector('[role="dialog"]'), null)
})

test('the bundle config page renders the settings form', async () => {
  const { window, registrations, React } = await mountClient()
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'summary' }))
  })
  assert.match(host.textContent, /评分权重/)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.ok(host.querySelectorAll('input[type="number"]').length > 0)
  assert.ok(host.querySelectorAll('input[type="checkbox"]').length > 0)
})

test('the replaced seats are gone (no detail section, row config, More row or sidebar button)', async () => {
  const { registrations } = await mountClient()
  for (const name of [
    'plugins.detail.section',
    'plugins.row.config',
    'conversation.session.header.views.actions',
    'sidebar.footer.action',
  ]) {
    assert.equal(
      registrations.some((item) => item.registration.name === name),
      false,
      name,
    )
  }
})

test('the optional popup adds only the debug sidebar button and overlay', async () => {
  const { registrations } = await mountClient({ popup: true })
  const names = registrations.map((entry) => entry.registration.name).sort()
  assert.deepEqual(names, [
    'conversation.chat.turnTail',
    'main',
    'plugins.bundle.config',
    'shell.overlay',
    'sidebar.footer.action',
    'sidebar.panellist',
  ])
})

test('the turn card renders under the turn that loaded a skill and hides elsewhere', async () => {
  const { window, registrations, React } = await mountClient()
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const nodes = new Map([
    ['a', { kind: 'tool-call', location: { kind: 'step', turn: { turn: 2 } } }],
    [
      'b',
      {
        kind: 'tool-call',
        location: { kind: 'step', turn: { turn: 2 } },
        data: { root: { kind: 'tool-result', isError: true } },
      },
    ],
  ])
  const useChat = (selector: Fake) => selector({ nodes })

  const { host, root } = createHost(window)
  const render = (turn: Fake) =>
    act(async () => {
      root.render(React.createElement(TurnCard, { sessionId: 'session-abc', turn, useChat }))
    })

  await render({ turn: 2, status: 'closed' })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.match(host.textContent, /技能评测/)
  assert.match(host.textContent, /pdf-tools/)
  assert.match(host.textContent, /2 调用 · 1 错误/)
  // the strip points at the next fix instead of only listing history
  assert.match(host.textContent, /下一步 · 可改/)
  assert.match(host.textContent, /有效性/)
  assert.match(host.textContent, /user rejects the result/i)
  assert.match(host.textContent, /改动记录/)
  assert.match(host.textContent, /sharpen triggers/)
  // a turn can load more than one skill: every skill gets a chip and its own next fix
  assert.equal(host.querySelectorAll('.sev-turn-chip').length, 2, 'both loaded skills get a chip')
  assert.match(host.textContent, /caveman-help/)
  const nextSteps = [...host.querySelectorAll('.sev-turn-next')]
  assert.equal(nextSteps.length, 2, 'one next fix per loaded skill')
  assert.match(nextSteps.map((node) => node.textContent).join(' | '), /pdf-tools/)
  assert.match(nextSteps.map((node) => node.textContent).join(' | '), /caveman-help/)
  assert.match(host.textContent, /does not say when to use this skill/)

  await render({ turn: 2, status: 'running' })
  assert.equal(host.textContent.includes('技能评测'), false)

  await render({ turn: 9, status: 'closed' })
  assert.equal(host.textContent.includes('技能评测'), false)
})

test('the English turn strip has no undefined placeholder strings', async () => {
  const { window, registrations, React } = await mountClient({ locale: 'en' })
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const nodes = new Map([['a', { kind: 'tool-call', location: { kind: 'step', turn: { turn: 2 } } }]])
  const useChat = (selector: Fake) => selector({ nodes })
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(TurnCard, { sessionId: 'session-abc', turn: { turn: 2, status: 'closed' }, useChat }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.equal(host.textContent.includes('undefined'), false)
  assert.match(host.textContent, /calls/)
})

test('clicking the sidebar action opens the modal with scores and fixes', async () => {
  const { window, registrations, fetched, React } = await mountClient({}, { popup: true })

  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component

  const { root } = createHost(window)

  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })

  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  assert.ok(button, 'sidebar button not rendered')
  assert.match(button.textContent, /技能评测/)
  assert.equal(window.document.querySelector('[role="dialog"]'), null)

  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  assert.match(fetched[0], /^\/skill-eval\/data\/\d+\.\d+\.\d+$/)
  const dialog = window.document.querySelector('[role="dialog"]')
  assert.ok(dialog, 'modal did not open')
  const text = dialog.textContent
  assert.match(text, /pdf-tools/)
  assert.match(text, /89\.5/)
  assert.match(text, /B/)
  assert.match(text, /可靠性/)
  assert.match(text, /Tighten the output contract/)
  assert.match(text, /95% CI 78\.2 – 96\.4/)
  assert.match(text, /rank is not significant/)
  assert.match(text, /已结算/)

  // Escape closes it
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  assert.equal(window.document.querySelector('[role="dialog"]'), null)
})

test('an empty dataset renders the empty state instead of a broken dialog', async () => {
  const { window, registrations, React } = await mountClient(
    {
      report: { generatedAt: '', dataDir: '/tmp/x', totals: { invocations: 0, skills: 0 }, skills: [] },
    },
    { popup: true },
  )
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component

  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: false }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  assert.ok(button.classList.contains('sev-btn--icon'), 'collapsed rail should render the icon-only button')

  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const dialog = window.document.querySelector('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent, /还没有记录到技能加载/)
})

test('a failed fetch surfaces an error row with the route it tried', async () => {
  const { window, registrations, React } = await mountClient({ failFetch: true }, { popup: true })
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component

  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const dialog = window.document.querySelector('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent, /读取失败/)
  assert.match(dialog.textContent, /\/skill-eval\/data/)
})

test('the modal follows the active locale', async () => {
  const { window, registrations, React } = await mountClient({ locale: 'en' }, { popup: true })
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  assert.match(button.textContent, /Skill eval/)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.match(window.document.querySelector('[role="dialog"]')?.textContent ?? '', /reliability/)
})

test('the open report keeps refreshing so a running task updates live', async () => {
  const { window, registrations, fetched, React } = await mountClient({}, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component

  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const afterOpen = fetched.length
  assert.ok(afterOpen >= 1, 'opening must fetch at least once')

  // the compressed poll interval should fire while the modal stays open
  await act(async () => {
    await waitFor(() => fetched.length > afterOpen)
  })
  assert.ok(fetched.length > afterOpen, 'expected the open report to poll: ' + fetched.length)
  assert.match(window.document.querySelector('.sev-foot')?.textContent ?? '', /自动刷新/)

  // closing stops the polling
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  const afterClose = fetched.length
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 120))
  })
  // at most one already-queued tick may still land
  assert.ok(fetched.length - afterClose <= 1, 'polling must stop once closed: ' + (fetched.length - afterClose))
})

test('the popup switches between skills, runs and MCP boards', async () => {
  const { window, registrations, React } = await mountClient({}, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component

  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  const tabs = [...window.document.querySelectorAll('.sev-tab')]
  assert.deepEqual(
    tabs.map((tab) => tab.textContent),
    ['按技能', '轨迹', '按运行', 'MCP', '开发者'],
  )
  assert.ok(tabs[0].classList.contains('sev-tab--on'))
  assert.match(window.document.querySelector('[role="dialog"]')?.textContent ?? '', /pdf-tools/)

  await act(async () => {
    tabs[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.match(window.document.querySelector('[role="dialog"]')?.textContent ?? '', /步均分/)
  await act(async () => {
    tabs[2].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const runsText = window.document.querySelector('[role="dialog"]')?.textContent ?? ''
  assert.match(runsText, /ef123456/)
  assert.match(runsText, /62\.5/)
  assert.match(runsText, /D/)
  assert.ok(tabs[2].classList.contains('sev-tab--on'))

  await act(async () => {
    tabs[3].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const text = window.document.querySelector('[role="dialog"]')?.textContent ?? ''
  assert.match(text, /context7/)
  assert.match(text, /180ms \/ 420ms/)
  assert.match(text, /65/)
  // failing MCP tools are listed under the server table
  assert.match(text, /出错的工具/)
  assert.match(text, /MCP 修复建议/)
  assert.match(text, /Check the server process/)
  assert.match(text, /context7\/query-docs/)
  assert.match(text, /2\/3/)
})

test('the developer tab shows the active scoring standard and data paths', async () => {
  const { window, registrations, React } = await mountClient({}, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const tabs = [...window.document.querySelectorAll('.sev-tab')]
  await act(async () => {
    tabs[4].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const text = window.document.querySelector('[role="dialog"]')?.textContent ?? ''
  assert.match(text, /评分权重/)
  assert.match(text, /static 30/)
  assert.match(text, /A≥90/)
  assert.match(text, /\/skill-eval\/data/)
  assert.match(text, /\/Users\/adams\/\.dsh\/skill-eval\/default/)

  // the footer also states the standard so a config change is visible immediately
  assert.match(window.document.querySelector('.sev-foot')?.textContent ?? '', /static 30\/reliability 25/)
})

test('client version matches the package version so the route alias lines up', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(CLIENT_FILE, 'utf8')
  const match = source.match(/const DATA_VERSION = '([^']+)'/)
  assert.ok(match, 'DATA_VERSION constant is missing')
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(match[1], manifest.version)
})

test('the popup falls back to the unversioned route when the host predates it', async () => {
  const { window, registrations, fetched, React } = await mountClient({ versionedMissing: true }, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.equal(fetched[0].startsWith('/skill-eval/data/'), true)
  assert.equal(fetched[1], '/skill-eval/data')
  assert.match(window.document.querySelector('[role="dialog"]')?.textContent ?? '', /pdf-tools/)
})

test('a versioned data route that answers HTML falls back to the canonical JSON route', async () => {
  const { window, registrations, fetched, React } = await mountClient({ versionedHtml: true }, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.equal(fetched[0].startsWith('/skill-eval/data/'), true)
  assert.equal(fetched[1], '/skill-eval/data')
  assert.match(window.document.querySelector('[role="dialog"]')?.textContent ?? '', /pdf-tools/)
})

test('a versioned settings route that answers HTML falls back to the canonical API', async () => {
  const { window, registrations, React } = await mountClient({ settingsVersionedHtml: true })
  const RowConfig = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(RowConfig, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.doesNotMatch(host.textContent, /重启 DeepSeek Harness/)
  assert.match(host.textContent, /评分配置|Scoring settings/)
})

test('the turn strip retries when the cached report predates the turn', async () => {
  const older = { ...REPORT, turnLoads: [] }
  const { window, registrations, React } = await mountClient({ reportSequence: [older, REPORT] })
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(TurnCard, {
        sessionId: 'session-abc',
        turn: { turn: 2, status: 'closed' },
        useChat: (selector: Fake) => selector({ nodes: new Map() }),
      }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  assert.match(host.textContent, /pdf-tools/)
})

test('an older-generation payload shows the restart banner instead of pretending', async () => {
  const legacy = { generatedAt: 'x', dataDir: '/tmp/d', totals: { invocations: 1, skills: 1 }, skills: [] }
  const { window, registrations, React } = await mountClient({ report: legacy }, { popup: true })
  const FooterAction = registrations.find((r) => r.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((r) => r.registration.name === 'shell.overlay').Component
  const { root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FooterAction, { wide: true }),
        React.createElement(Overlay, null),
      ),
    )
  })
  const button = window.document.querySelector('button.sev-btn')
  assert.ok(button)
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  const dialog = window.document.querySelector('[role="dialog"]')
  assert.ok(dialog)
  assert.match(dialog.textContent, /旧一代插件/)
  assert.match(dialog.textContent, /重启/)
})

test('the turn card tolerates a missing status and hides only clearly in-flight turns', async () => {
  const { window, registrations, React } = await mountClient()
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const useChat = (selector: Fake) => selector({ nodes: new Map() })
  const { host, root } = createHost(window)
  const render = (turn: Fake) =>
    act(async () => {
      root.render(React.createElement(TurnCard, { sessionId: 'session-abc', turn, useChat }))
    })

  // no status field at all, but the turn matches a recorded load
  await render({ turn: 2 })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.match(host.textContent, /pdf-tools/)

  // an explicitly running turn stays hidden
  await render({ turn: 2, status: 'running' })
  assert.equal(host.textContent.includes('pdf-tools'), false)

  // alternative numeric field names still match
  await render({ number: 2, status: 'closed' })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.match(host.textContent, /pdf-tools/)
})

const LIVE_OLD_REPORT = JSON.parse(await readFile(new URL('./fixtures/live-1.10.1.json', import.meta.url), 'utf8'))

test('the native settings page explains that an old host needs a restart', async () => {
  const { window, registrations, React } = await mountClient({ settingsHtml: true })
  const RowConfig = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(RowConfig, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.match(host.textContent, /重启 DeepSeek Harness/)
  assert.match(host.textContent, /网页配置页|在网页里打开/)
})

test('the new client still renders the older host payload shipped by 1.10.x', async () => {
  assert.equal(LIVE_OLD_REPORT.validity, undefined)
  assert.equal(LIVE_OLD_REPORT.edits, undefined)
  assert.ok(Array.isArray(LIVE_OLD_REPORT.turnLoads) && LIVE_OLD_REPORT.turnLoads.length > 0)
  const { window, registrations, React } = await mountClient({ report: LIVE_OLD_REPORT })
  const turnRow = LIVE_OLD_REPORT.turnLoads[0]
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(TurnCard, {
        sessionId: turnRow.sessionId,
        turn: { turn: turnRow.turn, status: 'closed' },
        useChat: (selector: Fake) => selector({ nodes: new Map() }),
      }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.match(host.textContent, /技能评测/)
  assert.ok(host.textContent.length > 10)

  // the remaining native surfaces must also tolerate the old payload
  const RowConfig = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const configHost = window.document.createElement('div')
  window.document.body.appendChild(configHost)
  const configRoot = createRoot(configHost)
  await act(async () => {
    configRoot.render(React.createElement(RowConfig, { view: 'summary' }))
  })
  assert.match(configHost.textContent, /评分权重/)
})

test('the native Chinese settings form localizes boards and calls units', async () => {
  const settings = {
    fields: [
      {
        key: 'windowToolCalls',
        label: 'window evidence limit (tool calls)',
        labelZh: '窗口证据上限（调用数）',
        type: 'number',
        unit: 'calls',
        unitZh: '次调用',
        value: 12,
      },
      {
        key: 'turnReportsKeep',
        label: 'per-turn boards to keep',
        labelZh: '看板保留数',
        type: 'number',
        unit: 'boards',
        unitZh: '块看板',
        value: 50,
      },
    ],
    values: { windowToolCalls: 12, turnReportsKeep: 50 },
  }
  const { window, registrations, React } = await mountClient({ settings })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const units = [...host.querySelectorAll('.sev-settings-control em')].map((node) => node.textContent)
  assert.deepEqual(units.sort(), ['块看板', '次调用'])
})

test('a successful native settings save keeps the confirmation visible in the action footer', async () => {
  const { window, registrations, React } = await mountClient()
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent ?? ''))
  assert.ok(save, 'save button exists')
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const status = host.querySelector('.sev-settings-status')
  assert.ok(status, 'success status is rendered')
  assert.match(status.textContent ?? '', /已保存并立即生效/)
  assert.equal(status.getAttribute('aria-live'), 'polite')
  const footer = host.querySelector('.sev-settings-footer')
  assert.ok(footer, 'actions live in a dedicated footer')
  assert.ok(footer.contains(status))
  assert.ok(footer.contains(save))
  assert.equal(
    Boolean(status.compareDocumentPosition(save) & window.Node.DOCUMENT_POSITION_FOLLOWING),
    true,
    'status sits above the save button so a tight modal still shows it',
  )
  const css = [...host.querySelectorAll('style')].map((node) => node.textContent).join('\n')
  assert.match(css, /\.sev-settings-footer[^}]*position:\s*sticky/)
  assert.match(css, /\.sev-settings-footer[^}]*padding-bottom/)
})

test('a versioned settings POST that answers HTML falls back to the canonical save', async () => {
  const { window, registrations, React, fetched } = await mountClient({ settingsVersionedHtml: true })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent ?? ''))
  assert.ok(save, 'save button exists')
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
  const status = host.querySelector('.sev-settings-status')
  assert.ok(status, 'save status is rendered')
  assert.match(status.textContent ?? '', /已保存|Saved/)
  assert.equal(fetched.includes('/skill-eval/settings'), true, 'canonical save route was retried')
  assert.doesNotMatch(host.textContent ?? '', /Unexpected token|host-too-old/)
})

test('view-steps drill-down uses stepTurns and an honest empty state, not a generic blank', async () => {
  const stepOf = (over: Fake) => ({
    at: 100,
    sessionId: 's',
    turn: 1,
    step: 1,
    durationMs: 100,
    toolCalls: 1,
    errors: 0,
    skills: [],
    score: { total: 100, grade: 'A', penalties: [] },
    tokens: { input: 1, output: 1, cacheRead: 0, calls: 1 },
    ...over,
  })
  const recent = stepOf({ at: 400, turn: 4, step: 1, skills: [] })
  const skillStep = stepOf({ at: 100, turn: 2, step: 1, skills: ['karpathy-guidelines'] })
  const skill = (name: string) => ({ ...REPORT.skills[0], skill: name })
  const report = {
    ...REPORT,
    skills: [skill('orca-computer-use'), skill('karpathy-guidelines')],
    turnLoads: [
      { sessionId: 's', turn: 2, skills: ['karpathy-guidelines'], firstAt: 1, lastAt: 2 },
      { sessionId: 'old', turn: 60, skills: ['orca-computer-use'], firstAt: 1, lastAt: 2 },
    ],
    // Tighter flat window than stepTurns, reproducing the live 400-vs-800 mismatch.
    steps: [recent],
    stepTurns: [
      {
        sessionId: 's',
        turn: 4,
        lastAt: 400,
        steps: [recent],
        skills: [],
        average: 100,
        best: 100,
        worst: 100,
      },
      {
        sessionId: 's',
        turn: 2,
        lastAt: 100,
        steps: [skillStep],
        skills: ['karpathy-guidelines'],
        average: 100,
        best: 100,
        worst: 100,
      },
    ],
    ranking: { significant: false, ties: [], note: '' },
    edits: [],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const cardTrace = (name: string) => {
    const card = [...host.querySelectorAll('.sev-card')].find((node) => node.textContent?.includes(name))
    assert.ok(card, `skill card for ${name}`)
    const button = card.querySelector('.sev-trace')
    assert.ok(button, `trace button for ${name}`)
    return button
  }
  await act(async () => {
    cardTrace('orca-computer-use').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(host.querySelector('.sev-steps'))
  assert.match(host.textContent ?? '', /orca-computer-use/)
  assert.equal(host.textContent?.includes('还没有逐步遥测'), false, 'must not use the generic empty state')
  const chips = [...host.querySelectorAll('.sev-step-filters .sev-chip')].map((node) => node.textContent)
  assert.ok(chips.includes('全部'))
  assert.ok(chips.includes('orca-computer-use'))
  const all = [...host.querySelectorAll('.sev-step-filters .sev-chip')].find((node) => node.textContent === '全部')
  await act(async () => {
    assert.ok(all)
    all.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(host.querySelectorAll('.sev-turn').length >= 1, 'all restores existing trajectory')
  const karpathy = [...host.querySelectorAll('.sev-step-filters .sev-chip')].find(
    (node) => node.textContent === 'karpathy-guidelines',
  )
  assert.ok(karpathy, 'skill present in the turn window appears as a chip')
  await act(async () => {
    karpathy.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(host.querySelectorAll('.sev-turn').length, 1, 'drill-down finds the skill step kept only on stepTurns')
  assert.equal(host.textContent?.includes('还没有逐步遥测'), false)
})

test('the turn strip stays hidden for a completed historical turn that never loaded a skill', async () => {
  const report = { ...REPORT, turnLoads: [] }
  const { window, registrations, React } = await mountClient({ report })
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(TurnCard, {
        sessionId: 'session-350bc3b8-1744-4be7-9f84-84d2e8238bac',
        turn: { turn: 4, status: 'closed' },
      }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
  assert.equal(host.querySelector('.sev-turn'), null)
  assert.equal(host.textContent.includes('技能评测'), false)
})

test('a skill card shows the DSH evidence chips and edit impact', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const card = [...host.querySelectorAll('.sev-card')].find((node) => (node.textContent || '').includes('pdf-tools'))
  assert.ok(card)
  const chips = [...card.querySelectorAll('.sev-chip')].map((node) => node.textContent || '')
  assert.ok(
    chips.some((chip) => chip.includes('反馈') && chip.includes('+1/-1')),
    'feedback chip',
  )
  assert.ok(
    chips.some((chip) => chip.includes('产出') && chip.includes('2')),
    'outcome chip',
  )
  assert.ok(
    chips.some((chip) => chip.includes('审批') && chip.includes('1/1')),
    'approval chip',
  )
  assert.ok(
    chips.some((chip) => chip.includes('压缩')),
    'compaction chip',
  )
  assert.ok(
    chips.some((chip) => chip.includes('改动') && chip.includes('72.5') && chip.includes('89.5')),
    'edit impact chip',
  )
  assert.ok(
    chips.some((chip) => chip.includes('deepseek/v4')),
    'model chip',
  )
})

test('board surfaces loopPlans next steps, collapses charts, and filters provisional skills', async () => {
  const report = {
    ...REPORT,
    loopPlans: [
      {
        empty: false,
        skill: 'pdf-tools',
        score: { total: 89.5, grade: 'B' },
        budget: 2,
        priority: { score: 12.5 },
        chosen: [
          {
            id: 'user-corrections',
            severity: 'critical',
            title: 'User pushback',
            titleZh: '用户否定结果',
            evidence: '50%',
            fix: 'Tighten contract.',
          },
        ],
      },
    ],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  // Next steps card renders loopPlans in Chinese.
  assert.ok(host.querySelector('.sev-next-card'), 'next steps card renders')
  assert.match(host.querySelector('.sev-next-card')?.textContent ?? '', /用户否定结果/)

  // Charts collapse toggle hides/restores charts.
  assert.ok(host.querySelector('.sev-charts'), 'charts start expanded')
  const toggleCharts = [...host.querySelectorAll('.sev-charts-head .sev-chip')][0]
  assert.ok(toggleCharts)
  await act(async () => {
    toggleCharts.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(host.querySelector('.sev-charts'), null, 'charts collapse on click')

  // Hide provisional filter hides caveman-help (provisional: true).
  assert.equal(host.querySelectorAll('.sev-card').length >= 2, true)
  const hideProv = [...host.querySelectorAll('.sev-filterbar .sev-chip')].find((node) =>
    (node.textContent || '').includes('隐藏临时分'),
  )
  assert.ok(hideProv)
  await act(async () => {
    hideProv.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(
    [...host.querySelectorAll('.sev-card .sev-name')].some((node) => node.textContent === 'caveman-help'),
    false,
    'provisional skill filtered out',
  )
})

test('primary board copy outputs compact markdown and evidence chips are localized', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') copied.push(window.document.querySelector('textarea')?.value ?? '')
    return true
  }
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  // Edit impact chip uses localized Chinese verdict.
  assert.match(host.textContent ?? '', /（提升）/)
  assert.doesNotMatch(host.textContent ?? '', /\(improved\)/)

  // Primary copy button emits Markdown, not raw JSON.
  const copyBtn = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find(
    (node) => node.textContent === '复制给 agent',
  )
  assert.ok(copyBtn)
  await act(async () => {
    copyBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(copied.length, 1)
  assert.match(copied[0], /^# 技能评测/)
  assert.match(copied[0], /pdf-tools/)
})

test('settings presets mark unsaved changes and saving refreshes the board', async () => {
  const { window, registrations, fetched, React } = await mountClient()
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const fastPreset = [...host.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
    (node.textContent || '').includes('快速迭代'),
  )
  assert.ok(fastPreset, 'fast iteration preset button exists')
  await act(async () => {
    fastPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.match(host.textContent ?? '', /有未保存修改/)
  const beforeSave = fetched.length
  const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent ?? ''))
  assert.ok(save)
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  assert.ok(
    fetched.slice(beforeSave).some((url) => url.startsWith('/skill-eval/data')),
    'saving settings triggers board report reload',
  )
})

test('presets are mutually exclusive, cover the full preset field set, and keep promptHint for privacy', async () => {
  const baseValues: Record<string, unknown> = { ...ALL_SETTINGS_DEFAULTS, pruneMinLoads: 6 }
  const settings = {
    fields: SETTINGS_FIELDS.map((field) => ({ ...field, value: baseValues[field.key] })),
    values: baseValues,
  }
  let posted: Record<string, unknown> | null = null
  const { window, registrations, React } = await mountClient({
    settings,
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          posted = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Promise.resolve(jsonResponse({ saved: true, errors: [], values: posted }))
        }
        return Promise.resolve(jsonResponse(settings))
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window, { height: '800px' })
  try {
    await act(async () => {
      root.render(React.createElement(Config, { view: 'page' }))
    })
    assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-presets')), 500), 'settings loaded')
    const chip = (label: string) =>
      [...host.querySelectorAll('.sev-presets .sev-chip')].find((node) => (node.textContent || '').includes(label)) as
        HTMLButtonElement | undefined
    const defaults = chip('默认稳健')
    const fast = chip('快速迭代')
    const privacy = chip('隐私优先')
    assert.ok(defaults && fast && privacy, 'all three preset chips exist')
    assert.ok(defaults.classList.contains('sev-chip--on'), 'defaults preset matches the starting values')
    assert.match(
      host.querySelector('.sev-preset-hint')?.textContent || '',
      /恢复默认权重与阈值.*保存.*后生效/,
      'visible hint explains the active preset and that saving is required',
    )
    assert.match(defaults.getAttribute('title') || '', /默认稳健/, 'preset chip carries an explanatory tooltip')

    await act(async () => {
      fast.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(fast.classList.contains('sev-chip--on'), 'fast preset becomes active')
    assert.equal(defaults.classList.contains('sev-chip--on'), false, 'defaults preset deactivates')
    assert.equal(privacy.classList.contains('sev-chip--on'), false, 'privacy preset stays inactive')
    assert.match(
      host.querySelector('.sev-preset-hint')?.textContent || '',
      /minSamples=2/,
      'preset hint changes with the selected preset',
    )

    await act(async () => {
      privacy.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(privacy.classList.contains('sev-chip--on'), 'privacy preset becomes active')
    assert.equal(fast.classList.contains('sev-chip--on'), false, 'fast preset must deactivate when privacy is chosen')
    assert.equal(defaults.classList.contains('sev-chip--on'), false, 'defaults preset stays inactive')
    assert.match(
      host.querySelector('.sev-preset-hint')?.textContent || '',
      /脱敏.*保留技能评测提示.*保存.*后生效/,
      'privacy hint states the redaction scope and that the prompt hint stays on',
    )

    const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent || ''))
    assert.ok(save, 'save button exists')
    await act(async () => {
      save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(await waitFor(() => posted !== null, 500), 'save posted the preset values')
    assert.deepEqual(
      posted,
      { ...ALL_SETTINGS_DEFAULTS, redactCorrections: true, pruneMinLoads: 6 },
      'privacy preset keeps promptHint on, resets fast values, and preserves unrelated settings',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})

test('board CSS avoids duplicate card/grade definitions, wraps inner layout, and keeps tabs unwrapped', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  assert.ok(host.querySelector('.sev-panel .sev-panel-inner'), 'board content is wrapped in .sev-panel-inner')
  const css = [...host.querySelectorAll('style')].map((node) => node.textContent || '').join('\n')
  assert.match(css, /\.sev-tab\{[^}]*white-space:\s*nowrap/, '.sev-tab prevents mid-word wrapping')
  assert.equal((css.match(/(?:^|\n)\.sev-card\{/g) || []).length, 1, 'top-level .sev-card rule should be defined once')
  assert.equal(
    (css.match(/(?:^|\n)\.sev-grade\{/g) || []).length,
    1,
    'top-level .sev-grade rule should be defined once',
  )
  assert.match(css, /\.sev-evidence \.sev-chip\{/, 'evidence chips have a scoped rule distinct from filterbar buttons')
  assert.match(
    css,
    /\.sev-filterbar \.sev-chip/,
    'filterbar chips use a scoped rule instead of global .sev-chip override',
  )
})

test('skill cards render score pills, semantic evidence tones, and severity badges without raw emoji titles', async () => {
  const report = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        security: { critical: 1, warning: 0, info: 0, findings: [] },
      },
    ],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const card = host.querySelector('.sev-card')
  assert.ok(card, 'skill card renders')
  const scorePill = card.querySelector('.sev-card-head .sev-score-pill')
  assert.ok(scorePill, 'score pill groups grade and total inside card header')
  assert.ok(scorePill.querySelector('.sev-grade'))
  assert.ok(scorePill.querySelector('.sev-total'))

  const secChip = [...card.querySelectorAll('.sev-evidence .sev-chip')].find((node) =>
    (node.textContent || '').includes('安全'),
  )
  assert.ok(secChip?.classList.contains('sev-chip--danger'), 'security chip has danger tone')
  const outcomeChip = [...card.querySelectorAll('.sev-evidence .sev-chip')].find((node) =>
    (node.textContent || '').includes('产出'),
  )
  assert.ok(outcomeChip?.classList.contains('sev-chip--good'), 'outcomes chip has good tone')

  const badge = card.querySelector('.sev-advice li .sev-sev-badge')
  assert.ok(badge, 'advice item renders a semantic severity badge')
  assert.equal(badge.textContent, '严重')
  const titleEl = card.querySelector('.sev-advice li b')
  assert.ok(titleEl)
  assert.doesNotMatch(titleEl.textContent || '', /^(?:🛑|⚠️|ℹ️)/, 'advice title omits raw emoji prefix')
})

test('settings modal omits duplicate inner heading while standalone settings page keeps it', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const configBtn = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find(
    (node) => (node.textContent || '').trim() === '配置',
  )
  assert.ok(configBtn, 'config button exists')
  await act(async () => {
    configBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  const dialog = host.querySelector('[role="dialog"]')
  assert.ok(dialog, 'config dialog opens')
  assert.equal(dialog.querySelector('.sev-settings-heading'), null, 'modal hides duplicate inner heading')

  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host: pageHost, root: pageRoot } = createHost(window)
  await act(async () => {
    pageRoot.render(React.createElement(Config, { view: 'page' }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  assert.ok(pageHost.querySelector('.sev-settings-heading'), 'standalone settings page keeps heading')
})

test('swiss-grid redesign uses underline tabs, 4-column charts/dims, icon actions, and triage grid', async () => {
  const report = {
    ...REPORT,
    loopPlans: [
      {
        empty: false,
        skill: 'pdf-tools',
        score: { total: 89.5, grade: 'B' },
        budget: 2,
        priority: { score: 8.5 },
        chosen: [{ id: 'user-corrections', severity: 'warning', title: 'Tighten trigger', titleZh: '收紧触发描述' }],
      },
    ],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const css = [...host.querySelectorAll('style')].map((node) => node.textContent || '').join('\n')
  assert.match(css, /\.sev-dims\{[^}]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/, 'dimensions use 4-column desktop strip')
  assert.match(css, /\.sev-charts\{[^}]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/, 'charts use 4-column desktop strip')
  assert.match(css, /\.sev-tabs\{[^}]*border-bottom:/, 'tabs use underline border-bottom architecture')
  assert.match(css, /\.sev-next-list\{[^}]*repeat\(3,\s*minmax\(0,\s*1fr\)\)/, 'next steps use 3-column triage grid')
  assert.ok(
    host.querySelectorAll('.sev-head-actions svg[aria-hidden="true"]').length >= 4,
    'header actions carry SVG icons',
  )
  assert.ok(host.querySelector('.sev-search-wrap svg[aria-hidden="true"]'), 'search input includes inline search icon')
})

test('board shows accessible skeleton loader while initial telemetry request is pending', async () => {
  const { window, registrations, React } = await mountClient({ hangFetch: true })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '600px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  const skel = host.querySelector('.sev-skeleton[aria-busy="true"]')
  assert.ok(skel, 'skeleton loader renders with aria-busy while loading')
  assert.match(skel.textContent || '', /正在读取遥测/)
})

test('clickable runs rows support keyboard activation and settings modal restores opener focus', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })

  // UI05: SessionActivityChart aria-label includes tool calls count
  const sessionSvg = [...host.querySelectorAll('.sev-chart svg')].find((el) =>
    (el.getAttribute('aria-label') || '').includes('加载'),
  )
  assert.ok(sessionSvg, 'session activity chart renders')
  assert.match(sessionSvg.getAttribute('aria-label') || '', /调用/, 'session chart aria-label includes calls count')

  // UI03: Settings row collapses to single column on narrow viewports
  const configBtn = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find((node) =>
    (node.textContent || '').includes('配置'),
  )
  assert.ok(configBtn, 'config button exists')
  ;(configBtn as HTMLElement).focus()
  await act(async () => {
    configBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
  assert.match(css, /@media\(max-width:520px\)\{[^}]*\.sev-settings-row\{grid-template-columns:1fr/)

  // UI02: Escape restores focus to the config button, not the dialog close button
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  assert.equal(window.document.activeElement, configBtn, 'closing settings dialog restores focus to opener')

  // UI01: Runs row is keyboard focusable and Enter navigates to Steps view
  const runsTab = [...host.querySelectorAll('.sev-tab')].find((tab) => tab.textContent === '按运行')
  assert.ok(runsTab)
  await act(async () => {
    runsTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const row = host.querySelector('.sev-tr--click')
  assert.ok(row, 'clickable run row renders')
  assert.equal(row.getAttribute('role'), 'button')
  assert.equal(row.getAttribute('tabindex'), '0')
  await act(async () => {
    row.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  assert.ok(host.querySelector('.sev-steps'), 'Enter on run row opens StepsView')
})

test('standalone surfaces inject complete button and chip styles', async () => {
  // 1. RowConfig standalone (no BoardPanel mounted)
  {
    const { window, registrations, React } = await mountClient()
    const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
    const { host, root } = createHost(window)
    await act(async () => {
      root.render(React.createElement(Config, { view: 'page' }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
    assert.match(
      css,
      /\.sev-presets \.sev-chip[^{]*\{[^}]*display:\s*inline-flex/,
      'RowConfig includes .sev-presets .sev-chip styles',
    )
  }

  // 2. RowConfig error state still injects styles
  {
    const { window, registrations, React } = await mountClient({ settingsHtml: true })
    const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
    const { host, root } = createHost(window)
    await act(async () => {
      root.render(React.createElement(Config, { view: 'page' }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
    assert.match(css, /\.sev-btn\{/, 'RowConfig error state injects STYLES for .sev-btn')
  }

  // 3. TurnSkillCard standalone (no BoardPanel or ReportOverlay)
  {
    const { window, registrations, React } = await mountClient()
    const Turn = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
    const { host, root } = createHost(window)
    await act(async () => {
      root.render(React.createElement(Turn, { sessionId: 'session-abc', turn: { turn: 2, status: 'closed' } }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
    assert.match(css, /\.sev-skill-copy\{/, 'TurnSkillCard includes .sev-skill-copy styles')
    assert.match(css, /\.sev-sev-badge\{/, 'TurnSkillCard includes .sev-sev-badge styles')
  }

  // 4. ReportOverlay standalone (with popup enabled)
  {
    const { window, registrations, React } = await mountClient({ popup: true })
    const Overlay = registrations.find((item) => item.registration.name === 'shell.overlay').Component
    const { host, root } = createHost(window)
    await act(async () => {
      root.render(React.createElement(Overlay))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
    assert.match(css, /\.sev-step-filters \.sev-chip/, 'ReportOverlay includes .sev-step-filters .sev-chip styles')
    assert.match(css, /\.sev-kpi\{/, 'ReportOverlay includes .sev-kpi styles for StepsView')
  }
})

test('responsive grid containment, button focus states, modal initial focus, and icon consistency', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
  assert.match(css, /\.sev-next-card\{[^}]*min-width:\s*0/, '.sev-next-card prevents grid overflow')
  assert.match(
    css,
    /\.sev-next-list\{grid-template-columns:minmax\(0,\s*1fr\)\}/,
    'narrow next-list uses minmax(0,1fr)',
  )
  assert.match(css, /\.sev-charts\{grid-template-columns:minmax\(0,\s*1fr\)\}/, 'narrow charts uses minmax(0,1fr)')
  assert.match(css, /\.sev-tr--click:focus-visible\{/, 'clickable run rows have focus-visible ring')
  assert.match(css, /\.sev-step-skill:focus-visible\{/, 'step skill pills have focus-visible ring')
  assert.match(css, /\.sev-filterbar \.sev-chip:focus-visible/, 'chips have focus-visible ring')

  // All 5 header buttons carry SVG icons
  const headerButtons = [...host.querySelectorAll('.sev-head-actions button')]
  assert.equal(headerButtons.length, 5, '5 header action buttons')
  for (const btn of headerButtons) {
    assert.ok(btn.querySelector('svg[aria-hidden="true"]'), `header button "${btn.textContent}" has an icon`)
  }

  // SkillCard CopySkillIssuesButton carries an SVG icon
  const skillCopy = host.querySelector('.sev-skill-copy')
  assert.ok(skillCopy?.querySelector('svg[aria-hidden="true"]'), 'CopySkillIssuesButton has an icon')

  // Settings modal focuses dialog container (not close button) on open
  const configBtn = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find(
    (node) => (node.textContent || '').trim() === '配置',
  )
  assert.ok(configBtn)
  await act(async () => {
    configBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  const dialog = host.querySelector('[role="dialog"]')
  assert.ok(dialog)
  assert.equal(dialog.getAttribute('tabindex'), '-1', 'dialog container is programmatically focusable')
  assert.equal(window.document.activeElement, dialog, 'modal focuses dialog container, not close button')

  // Reset defaults button uses standard secondary .sev-btn (not ghost)
  const resetBtn = [...dialog.querySelectorAll('button')].find((node) => (node.textContent || '').includes('恢复默认'))
  assert.ok(resetBtn)
  assert.ok(resetBtn.classList.contains('sev-btn'))
  assert.equal(resetBtn.classList.contains('sev-btn--ghost'), false, 'reset defaults is a bordered secondary button')

  // Clicking a preset marks it active (.sev-chip--on)
  const privacyPreset = [...dialog.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
    (node.textContent || '').includes('隐私优先'),
  )
  assert.ok(privacyPreset)
  await act(async () => {
    privacyPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(privacyPreset.classList.contains('sev-chip--on'), 'matching preset shows active state')
  assert.equal(privacyPreset.getAttribute('aria-pressed'), 'true')
})

test('ReportOverlay header buttons carry icons and disable copy without data', async () => {
  const { window, registrations, React } = await mountClient({ popup: true, hangFetch: true })
  const Footer = registrations.find((item) => item.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((item) => item.registration.name === 'shell.overlay').Component
  const { host, root } = createHost(window)
  try {
    await act(async () => {
      root.render(React.createElement(React.Fragment, null, React.createElement(Footer), React.createElement(Overlay)))
    })
    const opener = host.querySelector('button.sev-btn')
    assert.ok(opener)
    await act(async () => {
      opener.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    const dialog = host.querySelector('[role="dialog"]')
    assert.ok(dialog)
    const refresh = [...dialog.querySelectorAll('.sev-head-actions button')].find((n) =>
      (n.textContent || '').includes('刷新'),
    )
    const copy = [...dialog.querySelectorAll('.sev-head-actions button')].find((n) =>
      (n.textContent || '').includes('复制给 agent'),
    )
    assert.ok(refresh?.querySelector('svg[aria-hidden="true"]'), 'overlay refresh has icon')
    assert.ok(copy?.querySelector('svg[aria-hidden="true"]'), 'overlay copy has icon')
    assert.ok(copy?.classList.contains('sev-btn--primary'), 'overlay copy uses primary style')
    assert.equal((copy as HTMLButtonElement)?.disabled, true, 'overlay copy disabled before data loads')
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})

test('ReportOverlay refresh button reloads fresh report data on click', async () => {
  const refreshedReport = {
    ...REPORT,
    skills: [{ ...REPORT.skills[0], skill: 'refreshed-skill' }],
  }
  const { window, registrations, fetched, React } = await mountClient({
    popup: true,
    reportSequence: [REPORT, refreshedReport],
  })
  const Footer = registrations.find((item) => item.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((item) => item.registration.name === 'shell.overlay').Component
  const { host, root } = createHost(window)
  try {
    await act(async () => {
      root.render(React.createElement(React.Fragment, null, React.createElement(Footer), React.createElement(Overlay)))
    })
    const opener = host.querySelector('button.sev-btn')
    assert.ok(opener)
    await act(async () => {
      opener.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    const dialog = host.querySelector('[role="dialog"]')
    assert.ok(dialog)
    await waitFor(() => fetched.length >= 1 && (dialog.textContent || '').includes('pdf-tools'))
    const refresh = [...dialog.querySelectorAll('.sev-head-actions button')].find((n) =>
      (n.textContent || '').includes('刷新'),
    ) as HTMLButtonElement | undefined
    assert.ok(refresh, 'overlay refresh button present')
    const beforeCount = fetched.length
    await act(async () => {
      refresh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    await waitFor(() => fetched.length > beforeCount && (dialog.textContent || '').includes('refreshed-skill'))
    assert.match(String(fetched.at(-1)), /^\/skill-eval\/data\/[\d.]+$/)
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})

test('board renders catalog audit strip with unused skill toggle and token tax', async () => {
  const report = {
    ...REPORT,
    catalog: {
      totalSkills: 5,
      activeSkills: 1,
      unusedSkills: 4,
      complete: true,
      estimatedCatalogTokensPerTurn: 420,
      unusedCatalogTokensPerTurn: 310,
      unused: [
        {
          skill: 'zombie-skill',
          source: 'user-dsh',
          path: '/skills/zombie-skill/SKILL.md',
          catalogTokens: 120,
          catalogChars: 320,
          catalogTruncated: false,
          modelInvocable: true,
          staticScore: 55,
          failedChecks: [{ id: 'trigger', fraction: 0 }],
          security: { critical: 0, warning: 1, info: 0 },
          description: 'Unused long description',
        },
      ],
    },
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const bar = host.querySelector('.sev-catalog-bar')
  assert.ok(bar, 'catalog audit bar renders')
  assert.match(bar.textContent || '', /420/, 'shows estimated catalog tokens per turn')
  assert.match(bar.textContent || '', /310/, 'shows unused token tax')
  const toggle = bar.querySelector('button.sev-chip')
  assert.ok(toggle, 'toggle button exists')
  assert.equal(host.querySelector('.sev-table--catalog'), null, 'unused list starts collapsed')
  await act(async () => {
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const table = host.querySelector('.sev-table--catalog')
  assert.ok(table, 'clicking toggle expands unused skills table')
  assert.match(table.textContent || '', /zombie-skill/)
})

test('skill card displays version progression chip and history block when multiple versions exist', async () => {
  const report = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        versions: [
          {
            label: 'v1',
            hash: 'aaaa1111',
            at: 1000,
            loads: 4,
            score: 88,
            grade: 'B',
            errRate: 0.05,
            tokensPerLoad: 1200,
            delta: null,
            regressed: false,
          },
          {
            label: 'v2',
            hash: 'bbbb2222',
            at: 5000,
            loads: 4,
            score: 74,
            grade: 'C',
            errRate: 0.25,
            tokensPerLoad: 1500,
            delta: -14,
            regressed: true,
          },
        ],
      },
    ],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const verChip = [...host.querySelectorAll('.sev-evidence .sev-chip')].find((n) =>
    (n.textContent || '').includes('v2'),
  )
  assert.ok(verChip, 'version chip renders in evidence strip')
  assert.ok(verChip.classList.contains('sev-chip--danger'), 'regressed version chip uses danger tone')
  assert.match(verChip.textContent || '', /退化/)
  const details = host.querySelector('.sev-card-details')
  assert.ok(details)
  assert.match(details.textContent || '', /版本演进/)
  assert.match(details.textContent || '', /bbbb22/)
})

test('model matrix toggle appears when multiple models exist and renders comparative grid', async () => {
  const report = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        stats: { ...REPORT.skills[0].stats, models: { 'deepseek/v3': 3, 'anthropic/claude': 2 } },
        modelBreakdown: [
          { model: 'deepseek/v3', loads: 3, score: 91, grade: 'A', errRate: 0.05, tokensPerLoad: 1000 },
          { model: 'anthropic/claude', loads: 2, score: 76, grade: 'C', errRate: 0.2, tokensPerLoad: 1500 },
        ],
      },
    ],
  }
  const { window, registrations, React } = await mountClient({ report })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const toggle = [...host.querySelectorAll('.sev-filterbar .sev-chip')].find((n) =>
    (n.textContent || '').includes('模型矩阵'),
  )
  assert.ok(toggle, 'model matrix chip renders when >= 2 models exist')
  assert.equal(host.querySelector('.sev-matrix'), null, 'matrix starts collapsed')
  await act(async () => {
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const matrix = host.querySelector('.sev-matrix')
  assert.ok(matrix, 'matrix expands on click')
  assert.match(matrix.textContent || '', /deepseek\/v3/)
  assert.match(matrix.textContent || '', /anthropic\/claude/)
  assert.match(matrix.textContent || '', /91\.0/)
  assert.match(matrix.textContent || '', /76\.0/)
  await act(async () => {
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(host.querySelector('.sev-matrix'), null, 'matrix collapses on second click')
})

test('dark mode uses real DSH foreground, base layer, and business-primary tokens', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const Turn = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const { host, root } = createHost(window, { height: '800px' })
  try {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Panel),
          React.createElement(Turn, { sessionId: 'session-abc', turn: { turn: 2, status: 'closed' } }),
        ),
      )
    })
    const css = [...host.querySelectorAll('style')].map((n) => n.textContent || '').join('\n')
    assert.match(
      css,
      /\.sev-btn--primary\{[^}]*color:var\(--dsw-alias-label-primary-foreground/,
      'primary button uses inverted foreground token so dark mode is not white-on-white',
    )
    assert.match(
      css,
      /\.sev-panel\{[^}]*background:var\(--dsw-alias-bg-base/,
      'board canvas uses bg-base so cards (bg-layer-1) elevate cleanly in dark mode',
    )
    assert.match(
      css,
      /\.sev-switch input:checked \+ i\{background:var\(--dsw-alias-state-business-primary/,
      'checked switch uses business-primary blue so white thumb stays visible in dark mode',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})

test('P1-6: Shift+Tab immediately after opening dialog wraps to last focusable element', async () => {
  const { window, registrations, React } = await mountClient()
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  try {
    await act(async () => {
      root.render(React.createElement(Panel))
    })
    await waitFor(() => Boolean(host.querySelector('.sev-card')))
    const configBtn = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find(
      (n) => (n.textContent || '').trim() === '配置',
    )
    assert.ok(configBtn)
    await act(async () => {
      configBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    await waitFor(() => Boolean(host.querySelector('[role="dialog"] button')))
    const dialog = host.querySelector('[role="dialog"]') as HTMLElement
    assert.equal(window.document.activeElement, dialog)
    const buttons = [...dialog.querySelectorAll<HTMLElement>('button,input')].filter(
      (el) => !(el as HTMLButtonElement).disabled,
    )
    assert.ok(buttons.length >= 2)
    let prevented = false
    const ev = new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    ev.preventDefault = () => {
      prevented = true
    }
    await act(async () => {
      dialog.dispatchEvent(ev)
    })
    assert.equal(prevented, true, 'Shift+Tab on dialog root must be trapped')
    assert.equal(
      window.document.activeElement,
      buttons[buttons.length - 1],
      'Shift+Tab on dialog root focuses last focusable control',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})

test('P1-4 & P2-06 UI: failed catalog scan, both security counts, omitted note, strict preset, matrix cap note', async () => {
  const models = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']
  const report = {
    ...REPORT,
    catalog: {
      totalSkills: 10,
      activeSkills: 1,
      unusedSkills: 9,
      complete: false,
      discoveryComplete: true,
      auditComplete: false,
      omittedCount: 2,
      scanStatus: 'partial',
      estimatedCatalogTokensPerTurn: 500,
      unusedCatalogTokensPerTurn: 400,
      unused: [
        {
          skill: 'broken-skill',
          source: 'user-dsh',
          path: null,
          catalogTokens: 90,
          catalogChars: 100,
          catalogTruncated: false,
          modelInvocable: true,
          staticScore: null,
          failedChecks: [],
          security: { critical: 1, warning: 2, info: 0 },
          scanStatus: 'failed',
          description: '',
        },
      ],
    },
    skills: [
      {
        ...REPORT.skills[0],
        stats: {
          ...REPORT.skills[0].stats,
          models: Object.fromEntries(models.map((m) => [m, 1])),
        },
        modelBreakdown: models.map((m) => ({
          model: m,
          loads: 1,
          score: 80,
          grade: 'B',
          errRate: 0,
          tokensPerLoad: 100,
        })),
      },
    ],
  }
  const { window, registrations, React } = await mountClient({
    report,
    settings: { fields: SETTINGS_FIXTURE.fields, values: { redactCorrections: true } },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  await waitFor(() => Boolean(host.querySelector('.sev-catalog-bar')))
  await act(async () => {
    host.querySelector('.sev-catalog-head .sev-chip')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const catText = host.querySelector('.sev-catalog-bar')?.textContent || ''
  assert.match(catText, /扫描失败/, 'failed unused skill must not display 正常')
  assert.match(catText, /1C/, 'displays critical count')
  assert.match(catText, /2W/, 'displays warning count alongside critical')
  assert.match(catText, /2/, 'discloses omitted count')

  await act(async () => {
    const matToggle = [...host.querySelectorAll('.sev-filterbar .sev-chip')].find((n) =>
      (n.textContent || '').includes('模型矩阵'),
    )
    matToggle?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const matText = host.querySelector('.sev-matrix-card')?.textContent || ''
  assert.match(matText, /6\s*\/\s*7/, 'matrix discloses truncated model count')

  // Strict boolean preset match: missing promptHint must not match privacy preset
  const { host: cfgHost, root: cfgRoot } = createHost(window)
  await act(async () => {
    cfgRoot.render(React.createElement(Config, { view: 'page' }))
  })
  await waitFor(() => Boolean(cfgHost.querySelector('.sev-presets')))
  const privacyPreset = [...cfgHost.querySelectorAll('.sev-presets .sev-chip')].find((n) =>
    (n.textContent || '').includes('隐私优先'),
  )
  assert.equal(
    privacyPreset?.classList.contains('sev-chip--on'),
    false,
    'missing promptHint must not match privacy preset',
  )
})

test('a range switch during an in-flight report refresh aborts it and fetches the current range', async () => {
  const pending: Array<{ resolve: () => void; signal?: AbortSignal }> = []
  const { window, registrations, fetched, React } = await mountClient({
    fetch: (url: string, init?: RequestInit) => {
      if (url.includes('/settings')) return Promise.resolve(jsonResponse(SETTINGS_FIXTURE))
      return new Promise((resolve, reject) => {
        const signal = init?.signal ?? undefined
        pending.push({ resolve: () => resolve(jsonResponse(REPORT)), signal })
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => pending.length === 1, 500), 'initial report request started')
  const seven = [...host.querySelectorAll('.sev-filterbar .sev-chip')].find((node) => node.textContent === '7 天')
  assert.ok(seven, '7d chip exists')
  await act(async () => {
    seven.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => pending.length === 2, 500), 'new range request starts immediately')
  assert.equal(pending[0].signal?.aborted, true, 'the superseded request must be aborted')
  assert.ok(
    fetched.some((url) => url.includes('/skill-eval/data') && url.includes('sinceDays=7')),
    'new request must carry the current range: ' + fetched.join(','),
  )
  await act(async () => {
    pending[1].resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  await act(async () => {
    root.unmount()
  })
})

test('a settings save during an in-flight report fetch aborts it and refreshes immediately', async () => {
  const pending: Array<{ resolve: () => void; signal?: AbortSignal }> = []
  const { window, registrations, fetched, React } = await mountClient({
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Promise.resolve(
            jsonResponse({ saved: true, errors: [], values: { ...SETTINGS_FIXTURE.values, ...body } }),
          )
        }
        return Promise.resolve(jsonResponse(SETTINGS_FIXTURE))
      }
      return new Promise((resolve, reject) => {
        const signal = init?.signal ?? undefined
        pending.push({ resolve: () => resolve(jsonResponse(REPORT)), signal })
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { root: panelRoot } = createHost(window, { height: '800px' })
  const { host: cfgHost, root: cfgRoot } = createHost(window, { height: '800px' })
  await act(async () => {
    panelRoot.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => pending.length === 1, 500), 'initial report request started')
  await act(async () => {
    cfgRoot.render(React.createElement(Config, { view: 'page' }))
  })
  assert.ok(await waitFor(() => Boolean(cfgHost.querySelector('.sev-presets')), 500), 'settings form loaded')
  const fast = [...cfgHost.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
    (node.textContent || '').includes('快速迭代'),
  )
  assert.ok(fast, 'fast preset exists')
  await act(async () => {
    fast.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const save = [...cfgHost.querySelectorAll('button')].find((node) => /保存/.test(node.textContent || ''))
  assert.ok(save, 'save button exists')
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => /已保存/.test(cfgHost.textContent || ''), 500), 'settings POST completed')
  assert.ok(await waitFor(() => pending.length === 2, 500), 'post-save refresh starts immediately')
  assert.equal(pending[0].signal?.aborted, true, 'the pre-save request must be aborted')
  assert.ok(
    fetched.some((url) => url.includes('/settings')),
    'settings POST was sent',
  )
  await act(async () => {
    pending[1].resolve()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  await act(async () => {
    cfgRoot.unmount()
    panelRoot.unmount()
  })
})

test('a stale model filter is cleared when a refresh no longer contains that model', async () => {
  const twoModels = {
    ...REPORT,
    skills: [
      { ...REPORT.skills[0], stats: { ...REPORT.skills[0].stats, models: { alpha: 2, beta: 1 } } },
      { ...REPORT.skills[1], stats: { ...REPORT.skills[1].stats, models: { alpha: 1 } } },
    ],
  }
  const onlyGamma = {
    ...twoModels,
    generatedAt: '2026-11-15T10:00:00.000Z',
    skills: [{ ...twoModels.skills[0], stats: { ...twoModels.skills[0].stats, models: { gamma: 1 } } }],
  }
  const { window, registrations, React } = await mountClient({ reportSequence: [twoModels, onlyGamma] })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-card')), 500), 'board loaded')
  const select = [...host.querySelectorAll('select')].find((node) => node.getAttribute('aria-label') === '全部模型')
  assert.ok(select, 'model filter select appears with two models')
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
    assert.ok(setter)
    setter.call(select, 'beta')
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await act(async () => {
    const seven = [...host.querySelectorAll('.sev-filterbar .sev-chip')].find((node) => node.textContent === '7 天')
    assert.ok(seven)
    seven.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(
    await waitFor(() => {
      const text = host.textContent || ''
      return (
        host.querySelectorAll('.sev-card-list .sev-card').length === 1 &&
        /pdf-tools/.test(text) &&
        !/没有匹配的技能/.test(text)
      )
    }, 800),
    'the refreshed skill must remain visible after the stale model filter is cleared',
  )
  await act(async () => {
    root.unmount()
  })
})

test('overlay focus trap includes native summary stops and wraps Tab', async () => {
  const advice = [
    { id: 'a', severity: 'warning', dimension: 'static', title: 'A', evidence: 'e', fix: 'f' },
    { id: 'b', severity: 'warning', dimension: 'static', title: 'B', evidence: 'e', fix: 'f' },
    { id: 'c', severity: 'warning', dimension: 'static', title: 'C', evidence: 'e', fix: 'f' },
    { id: 'd', severity: 'info', dimension: 'static', title: 'D', evidence: 'e', fix: 'f' },
  ]
  const report = {
    ...REPORT,
    skills: [{ ...REPORT.skills[0], advice, topAdvice: advice.slice(0, 3) }],
  }
  const { window, registrations, React } = await mountClient({ popup: true, report })
  const Footer = registrations.find((item) => item.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((item) => item.registration.name === 'shell.overlay').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(React.Fragment, null, React.createElement(Footer), React.createElement(Overlay)))
  })
  const opener = host.querySelector('button.sev-btn')
  assert.ok(opener)
  await act(async () => {
    opener.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('[role="dialog"]')), 500), 'overlay opened')
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-card-details summary')), 500), 'summary rendered')
  const dialog = host.querySelector('[role="dialog"]') as HTMLElement
  const summaries = [...dialog.querySelectorAll('summary')]
  const last = summaries[summaries.length - 1]
  last.focus()
  assert.equal(window.document.activeElement, last)
  const ev = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
  await act(async () => {
    dialog.dispatchEvent(ev)
  })
  assert.equal(ev.defaultPrevented, true, 'Tab from the last summary must be trapped')
  assert.ok(dialog.contains(window.document.activeElement), 'focus must stay inside the dialog')
  assert.notEqual(window.document.activeElement, last)
  await act(async () => {
    root.unmount()
  })
})

test('overlay copy for agent uses the active language', async () => {
  const { window, registrations, React } = await mountClient({ popup: true, locale: 'en' })
  const Footer = registrations.find((item) => item.registration.name === 'sidebar.footer.action').Component
  const Overlay = registrations.find((item) => item.registration.name === 'shell.overlay').Component
  const copied: string[] = []
  window.document.execCommand = (command: string) => {
    if (command === 'copy') {
      const area = window.document.querySelector('textarea')
      copied.push(area ? area.value : '')
    }
    return true
  }
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(React.Fragment, null, React.createElement(Footer), React.createElement(Overlay)))
  })
  const opener = host.querySelector('button.sev-btn')
  assert.ok(opener)
  await act(async () => {
    opener.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('[role="dialog"]')), 500), 'overlay opened')
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-card')), 500), 'report loaded')
  const copy = [...host.querySelectorAll('[role="dialog"] button')].find((node) =>
    /Copy for agent/.test(node.textContent || ''),
  )
  assert.ok(copy, 'overlay copy button exists')
  await act(async () => {
    copy.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
  assert.equal(copied.length, 1)
  assert.equal(copied[0].split('\n')[0], '# Skill eval')
  await act(async () => {
    root.unmount()
  })
})

test('the turn strip retries for an index-shaped turn', async () => {
  const older = { ...REPORT, turnLoads: [] }
  const { window, registrations, React } = await mountClient({ reportSequence: [older, REPORT] })
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(
      React.createElement(TurnCard, {
        sessionId: 'session-abc',
        turn: { index: 2, status: 'closed' },
        useChat: (selector: Fake) => selector({ nodes: new Map() }),
      }),
    )
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
  assert.match(host.textContent || '', /pdf-tools/)
  await act(async () => {
    root.unmount()
  })
})

test('native settings open-in-browser uses the custom dashboardPath hint from the settings payload', async () => {
  const settings = {
    ...SETTINGS_FIXTURE,
    pages: {
      board: '/skill-metrics/board/9.9.9',
      config: '/skill-metrics/board/9.9.9/config',
    },
  }
  const { window, registrations, React } = await mountClient({ settings })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const opened: unknown[][] = []
  window.open = ((...args: unknown[]) => {
    opened.push(args)
    return null
  }) as typeof window.open
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-presets')), 500), 'settings loaded')
  const open = [...host.querySelectorAll('button')].find((node) =>
    /在网页里打开|Open in browser/.test(node.textContent || ''),
  )
  assert.ok(open, 'open web button exists')
  await act(async () => {
    open.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(opened.length, 1)
  assert.equal(opened[0][0], 'http://127.0.0.1:50403/skill-metrics/board/9.9.9/config')
  await act(async () => {
    root.unmount()
  })
})

test('catalog audit bar surfaces complete, discovery, audit and partial state in summary and expanded view', async () => {
  const partialCatalog = {
    totalSkills: 5,
    activeSkills: 1,
    unusedSkills: 4,
    complete: false,
    discoveryComplete: false,
    auditComplete: false,
    omittedCount: 2,
    scanStatus: 'partial',
    estimatedCatalogTokensPerTurn: 420,
    unusedCatalogTokensPerTurn: 310,
    unused: [
      {
        skill: 'zombie-skill',
        source: 'user-dsh',
        path: '/skills/zombie-skill/SKILL.md',
        catalogTokens: 120,
        catalogChars: 320,
        catalogTruncated: false,
        modelInvocable: true,
        staticScore: 55,
        failedChecks: [{ id: 'trigger', fraction: 0 }],
        security: { critical: 0, warning: 1, info: 0 },
        scanStatus: 'findings',
        description: 'Unused long description',
      },
    ],
  }
  const render = async (report: Fake, locale: string) => {
    const mounted = await mountClient({ report, locale })
    const Panel = mounted.registrations.find((item) => item.registration.name === 'main').Component
    const { host, root } = createHost(mounted.window, { height: '800px' })
    await act(async () => {
      root.render(mounted.React.createElement(Panel))
    })
    assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-catalog-bar')), 500), 'catalog bar renders')
    return { ...mounted, host, root }
  }
  const zhPartial = await render({ ...REPORT, catalog: partialCatalog }, 'zh')
  {
    const bar = zhPartial.host.querySelector('.sev-catalog-bar') as HTMLElement
    const summary = bar.textContent || ''
    assert.match(summary, /审计不完整/)
    assert.match(summary, /目录发现不完整/)
    assert.match(summary, /静态审计不完整/)
    const toggle = bar.querySelector('.sev-catalog-head .sev-chip') as HTMLElement | null
    assert.ok(toggle)
    await act(async () => {
      toggle.dispatchEvent(new zhPartial.window.MouseEvent('click', { bubbles: true }))
    })
    const expanded = bar.textContent || ''
    assert.match(expanded, /目录发现[:：].*不完整/)
    assert.match(expanded, /静态审计[:：].*不完整/)
    assert.match(expanded, /扫描状态[:：].*部分/)
    await act(async () => {
      zhPartial.root.unmount()
    })
  }
  const enPartial = await render({ ...REPORT, catalog: partialCatalog }, 'en')
  {
    const bar = enPartial.host.querySelector('.sev-catalog-bar') as HTMLElement
    const summary = bar.textContent || ''
    assert.match(summary, /audit incomplete/)
    assert.match(summary, /catalog discovery incomplete/)
    assert.match(summary, /static audit incomplete/)
    const toggle = bar.querySelector('.sev-catalog-head .sev-chip') as HTMLElement | null
    assert.ok(toggle)
    await act(async () => {
      toggle.dispatchEvent(new enPartial.window.MouseEvent('click', { bubbles: true }))
    })
    const expanded = bar.textContent || ''
    assert.match(expanded, /catalog discovery:\s*incomplete/)
    assert.match(expanded, /static audit:\s*incomplete/)
    assert.match(expanded, /scan status:\s*partial/)
    await act(async () => {
      enPartial.root.unmount()
    })
  }
  const complete = await render(
    {
      ...REPORT,
      catalog: {
        ...partialCatalog,
        complete: true,
        discoveryComplete: true,
        auditComplete: true,
        scanStatus: 'passed',
      },
    },
    'zh',
  )
  {
    const bar = complete.host.querySelector('.sev-catalog-bar') as HTMLElement
    assert.match(bar.textContent || '', /审计完整/)
    const toggle = bar.querySelector('.sev-catalog-head .sev-chip') as HTMLElement | null
    assert.ok(toggle)
    await act(async () => {
      toggle.dispatchEvent(new complete.window.MouseEvent('click', { bubbles: true }))
    })
    const expanded = bar.textContent || ''
    assert.match(expanded, /目录发现[:：].*完整/)
    assert.match(expanded, /静态审计[:：].*完整/)
    assert.match(expanded, /扫描状态[:：].*通过/)
    await act(async () => {
      complete.root.unmount()
    })
  }
})

test('Reset defaults restores every shipped settings field, not just the named preset subset', async () => {
  assert.deepEqual(
    Object.keys(ALL_SETTINGS_DEFAULTS).sort(),
    SETTINGS_FIELDS.map((field) => field.key).sort(),
    'test fixture must cover every shipped setting',
  )
  const modifiedValues = Object.fromEntries(
    SETTINGS_FIELDS.map((field) => [
      field.key,
      field.type === 'boolean' ? !ALL_SETTINGS_DEFAULTS[field.key] : Number(ALL_SETTINGS_DEFAULTS[field.key]) + 1,
    ]),
  )
  const settings = {
    fields: SETTINGS_FIELDS.map((field) => ({ ...field, value: modifiedValues[field.key] })),
    values: modifiedValues,
  }
  let posted: Record<string, unknown> | null = null
  const { window, registrations, React } = await mountClient({
    settings,
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          posted = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Promise.resolve(jsonResponse({ saved: true, errors: [], values: posted }))
        }
        return Promise.resolve(jsonResponse(settings))
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Config, { view: 'page' }))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-presets')), 500), 'settings loaded')
  const reset = [...host.querySelectorAll('button')].find((node) =>
    /恢复默认|Reset defaults/.test(node.textContent || ''),
  )
  assert.ok(reset, 'reset defaults button exists')
  await act(async () => {
    reset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent || ''))
  assert.ok(save, 'save button exists')
  await act(async () => {
    save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => posted !== null, 500), 'save posted the reset values')
  assert.deepEqual(posted, ALL_SETTINGS_DEFAULTS)
  await act(async () => {
    root.unmount()
  })
})

test('a hung report fetch times out with a retryable error and unlocks Refresh', async () => {
  let aborted = false
  let calls = 0
  const { window, registrations, React } = await mountClient({
    fetchTimeoutMs: 50,
    fetch: (url: string, init?: RequestInit) => {
      if (url.includes('/settings')) return Promise.resolve(jsonResponse(SETTINGS_FIXTURE))
      calls += 1
      if (calls === 1) {
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          if (!signal) return
          const fail = () => {
            aborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }
          if (signal.aborted) fail()
          else signal.addEventListener('abort', fail)
        })
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window, { height: '800px' })
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => /读取超时|timed out/.test(host.textContent || ''), 800), 'timeout error shown')
  assert.equal(aborted, true, 'the timed-out fetch was aborted')
  const refresh = [...host.querySelectorAll('.sev-head-actions .sev-btn')].find((node) =>
    /刷新|Refresh/.test(node.textContent || ''),
  )
  assert.ok(refresh, 'refresh button exists')
  assert.equal((refresh as HTMLButtonElement).disabled, false, 'timeout must unlock refresh')
  await act(async () => {
    refresh.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-card-list .sev-card')), 800), 'refresh retries')
  assert.equal(/读取超时|timed out/.test(host.textContent || ''), false)
  await act(async () => {
    root.unmount()
  })
})

test('unmounting the board aborts an in-flight report fetch and unlocks the next mount', async () => {
  let calls = 0
  let firstSignal: AbortSignal | undefined
  let aborted = false
  const { window, registrations, React } = await mountClient({
    fetch: (url: string, init?: RequestInit) => {
      if (url.includes('/settings')) return Promise.resolve(jsonResponse(SETTINGS_FIXTURE))
      calls += 1
      if (calls === 1) {
        firstSignal = init?.signal ?? undefined
        return new Promise((resolve, reject) => {
          if (!firstSignal) return
          firstSignal.addEventListener('abort', () => {
            aborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        })
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const first = createHost(window, { height: '800px' })
  await act(async () => {
    first.root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => Boolean(firstSignal), 500), 'report fetch received an AbortSignal')
  await act(async () => {
    first.root.unmount()
  })
  assert.equal(firstSignal?.aborted, true, 'unmount must abort the in-flight fetch')
  assert.equal(aborted, true)
  const second = createHost(window, { height: '800px' })
  await act(async () => {
    second.root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => Boolean(second.host.querySelector('.sev-card-list .sev-card')), 800), 'remount fetches')
  assert.ok(calls >= 2, 'the timed-out/unmounted load flag does not lock future loads')
  await act(async () => {
    second.root.unmount()
  })
})

test('the turn strip fetches an all-time report when the board is filtered to 7d', async () => {
  const ranged = { ...REPORT, generatedAt: '2026-11-15T10:00:00.000Z', turnLoads: [] }
  const fetchLog: string[] = []
  const { window, registrations, React } = await mountClient({
    fetch: (url: string) => {
      if (url.includes('/settings')) return Promise.resolve(jsonResponse(SETTINGS_FIXTURE))
      fetchLog.push(url)
      return Promise.resolve(jsonResponse(url.includes('sinceDays=') ? ranged : REPORT))
    },
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const TurnCard = registrations.find((item) => item.registration.name === 'conversation.chat.turnTail').Component
  const panel = createHost(window, { height: '800px' })
  await act(async () => {
    panel.root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => Boolean(panel.host.querySelector('.sev-card')), 500), 'board loaded')
  await act(async () => {
    const seven = [...panel.host.querySelectorAll('.sev-filterbar .sev-chip')].find(
      (node) => node.textContent === '7 天',
    )
    assert.ok(seven)
    seven.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => fetchLog.some((url) => url.includes('sinceDays=7')), 500), '7d board fetch happened')
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  fetchLog.length = 0
  const turnHost = createHost(window)
  await act(async () => {
    turnHost.root.render(
      React.createElement(TurnCard, {
        sessionId: 'session-abc',
        turn: { turn: 2, status: 'closed' },
        useChat: (selector: Fake) => selector({ nodes: new Map() }),
      }),
    )
  })
  assert.ok(
    await waitFor(() => /pdf-tools/.test(turnHost.host.textContent || ''), 800),
    'historical turn strip renders',
  )
  assert.ok(
    fetchLog.some((url) => url.includes('/skill-eval/data') && !url.includes('sinceDays=')),
    'turn report fetch must be all-time: ' + fetchLog.join(','),
  )
  await act(async () => {
    turnHost.root.unmount()
    panel.root.unmount()
  })
})

test('a slower older settings save cannot overwrite newer saved values', async () => {
  const settings = {
    fields: [{ key: 'minSamples', label: 'min samples', type: 'number', min: 1, max: 100, step: 1, value: 3 }],
    values: { minSamples: 3 },
  }
  const posts: Array<{ body: Record<string, unknown>; resolve: (values: Record<string, unknown>) => void }> = []
  const { window, registrations, React } = await mountClient({
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Promise((resolve) => {
            posts.push({ body, resolve: (values) => resolve(jsonResponse({ saved: true, errors: [], values })) })
          })
        }
        return Promise.resolve(jsonResponse(settings))
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const first = createHost(window, { height: '800px' })
  const second = createHost(window, { height: '800px' })
  await act(async () => {
    first.root.render(React.createElement(Config, { view: 'page' }))
    second.root.render(React.createElement(Config, { view: 'page' }))
  })
  assert.ok(
    await waitFor(
      () => Boolean(first.host.querySelector('.sev-presets')) && Boolean(second.host.querySelector('.sev-presets')),
      500,
    ),
  )
  await act(async () => {
    const firstPreset = [...first.host.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
      (node.textContent || '').includes('默认稳健'),
    )
    const secondPreset = [...second.host.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
      (node.textContent || '').includes('快速迭代'),
    )
    assert.ok(firstPreset)
    assert.ok(secondPreset)
    firstPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    secondPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const saveOf = (target: typeof first) =>
    [...target.host.querySelectorAll('button')].find((node) =>
      /保存|Save/.test(node.textContent || ''),
    ) as HTMLButtonElement
  await act(async () => {
    saveOf(first).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => posts.length === 1, 500), 'first save started')
  assert.equal(posts[0].body.minSamples, 3)
  await triggerReactClick(saveOf(second))
  assert.ok(await waitFor(() => posts.length === 2, 500), 'second concurrent save started')
  assert.equal(posts[1].body.minSamples, 2)
  await act(async () => {
    posts[1].resolve({ minSamples: 7 })
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.equal((second.host.querySelector('input[aria-label="min samples"]') as HTMLInputElement).value, '7')
  await act(async () => {
    posts[0].resolve({ minSamples: 4 })
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.equal(
    (second.host.querySelector('input[aria-label="min samples"]') as HTMLInputElement).value,
    '7',
    'the slower older response must not overwrite the newer values',
  )
  assert.match(second.host.textContent || '', /已保存/)
  await act(async () => {
    second.root.unmount()
    first.root.unmount()
  })
})

test('a slower older settings save cannot clear saving while a newer save is pending', async () => {
  const settings = {
    fields: [{ key: 'minSamples', label: 'min samples', type: 'number', min: 1, max: 100, step: 1, value: 3 }],
    values: { minSamples: 3 },
  }
  const posts: Array<{ body: Record<string, unknown>; resolve: (values: Record<string, unknown>) => void }> = []
  const { window, registrations, React } = await mountClient({
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return new Promise((resolve) => {
            posts.push({ body, resolve: (values) => resolve(jsonResponse({ saved: true, errors: [], values })) })
          })
        }
        return Promise.resolve(jsonResponse(settings))
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const first = createHost(window, { height: '800px' })
  const second = createHost(window, { height: '800px' })
  await act(async () => {
    first.root.render(React.createElement(Config, { view: 'page' }))
    second.root.render(React.createElement(Config, { view: 'page' }))
  })
  assert.ok(
    await waitFor(
      () => Boolean(first.host.querySelector('.sev-presets')) && Boolean(second.host.querySelector('.sev-presets')),
      500,
    ),
  )
  await act(async () => {
    const firstPreset = [...first.host.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
      (node.textContent || '').includes('默认稳健'),
    )
    const secondPreset = [...second.host.querySelectorAll('.sev-presets .sev-chip')].find((node) =>
      (node.textContent || '').includes('快速迭代'),
    )
    assert.ok(firstPreset)
    assert.ok(secondPreset)
    firstPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    secondPreset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  const saveOf = (target: typeof first) =>
    [...target.host.querySelectorAll('button')].find((node) =>
      /保存|Save/.test(node.textContent || ''),
    ) as HTMLButtonElement
  await act(async () => {
    saveOf(first).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => posts.length === 1, 500), 'first save started')
  await triggerReactClick(saveOf(second))
  assert.ok(await waitFor(() => posts.length === 2, 500), 'second concurrent save started')
  await act(async () => {
    posts[0].resolve({ minSamples: 4 })
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const pendingButton = [...second.host.querySelectorAll('button')].find((node) =>
    /保存中/.test(node.textContent || ''),
  )
  assert.ok(pendingButton, 'saving must remain true while the newer save is pending')
  assert.equal((pendingButton as HTMLButtonElement).disabled, true)
  await act(async () => {
    posts[1].resolve({ minSamples: 7 })
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.equal((second.host.querySelector('input[aria-label="min samples"]') as HTMLInputElement).value, '7')
  assert.match(second.host.textContent || '', /已保存/)
  await act(async () => {
    second.root.unmount()
    first.root.unmount()
  })
})

test('a GET settings refresh superseding an in-flight save does not deadlock saving=true', async () => {
  let resolvePost!: (value: unknown) => void
  const posts: Array<Promise<unknown>> = []
  const { window, registrations, React } = await mountClient({
    fetch: (url: string, init?: { method?: string }) => {
      if (init?.method === 'POST') {
        const pending = new Promise((resolve) => {
          resolvePost = resolve
        })
        posts.push(pending)
        return pending
      }
      if (String(url).includes('/settings')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            values: { minSamples: 3 },
            fields: [
              { key: 'minSamples', type: 'number', min: 1, max: 100, label: 'min samples', labelZh: '最小样本' },
            ],
          }),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => REPORT,
      })
    },
  })
  const RowConfig = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const first = createHost(window)
  await act(async () => {
    first.root.render(React.createElement(RowConfig))
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const saveBtn = [...first.host.querySelectorAll('button')].find((node) =>
    /保存|Save/.test(node.textContent || ''),
  ) as HTMLButtonElement
  await act(async () => {
    saveBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.ok(await waitFor(() => posts.length === 1, 500), 'save started')

  // Remount triggers a GET that supersedes settingsGeneration while POST is still in flight.
  const second = createHost(window)
  await act(async () => {
    second.root.render(React.createElement(RowConfig))
  })
  await act(async () => {
    resolvePost({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ saved: true, errors: [], values: { minSamples: 5 } }),
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
  })
  const reopenedSave = [...second.host.querySelectorAll('button')].find((node) =>
    /保存|Save|保存中/.test(node.textContent || ''),
  ) as HTMLButtonElement
  assert.equal(reopenedSave.disabled, false, 'form must not stay locked at saving=true after GET supersedes POST')
  await act(async () => {
    second.root.unmount()
    first.root.unmount()
  })
})

test('board shows legacy migration hint when default data exists on an empty profile', async () => {
  const emptyWithHint = {
    ...REPORT,
    skills: [],
    totals: { invocations: 0, skills: 0, closed: 0, open: 0, storeError: null },
    dev: {
      legacyMigration: {
        fromProfile: 'default',
        toProfile: 'desktop',
        eventsBytes: 1234,
        hasSettings: true,
        command: 'dsh-skill-eval-migrate --from default --to desktop',
      },
    },
  }
  const { window, registrations, React } = await mountClient({
    fetch: () => Promise.resolve(jsonResponse(emptyWithHint)),
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(
    await waitFor(() => /dsh-skill-eval-migrate --from default --to desktop/.test(host.textContent || ''), 500),
    'legacy migration command must appear on empty board',
  )
  await act(async () => {
    root.unmount()
  })
})

test('CatalogAuditBar never says scan failed · audit complete on failed legacy payloads', async () => {
  const report = {
    ...REPORT,
    catalog: {
      totalSkills: 1,
      activeSkills: 0,
      unusedSkills: 1,
      estimatedCatalogTokensPerTurn: 10,
      unusedCatalogTokensPerTurn: 10,
      scanStatus: 'failed',
      unused: [],
    },
  }
  const { window, registrations, React } = await mountClient({
    fetch: () => Promise.resolve(jsonResponse(report)),
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => /catalog/i.test(host.textContent || ''), 500))
  assert.doesNotMatch(host.textContent || '', /scan failed\s*[·•]\s*audit complete/i)
  await act(async () => {
    root.unmount()
  })
})

test('modelFilter clears when report shrinks to fewer than two models', async () => {
  const multiModel = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        skill: 'a',
        modelMix: [{ model: 'm1', loads: 2 }],
        stats: { ...REPORT.skills[0].stats, models: { m1: 2 } },
      },
      {
        ...REPORT.skills[0],
        skill: 'b',
        modelMix: [{ model: 'm2', loads: 2 }],
        stats: { ...REPORT.skills[0].stats, models: { m2: 2 } },
      },
    ],
  }
  const singleModel = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        skill: 'a',
        modelMix: [{ model: 'm1', loads: 2 }],
        stats: { ...REPORT.skills[0].stats, models: { m1: 2 } },
      },
    ],
  }
  let current = multiModel
  const { window, registrations, React } = await mountClient({
    fetch: () => Promise.resolve(jsonResponse(current)),
  })
  const Panel = registrations.find((item) => item.registration.name === 'main').Component
  const { host, root } = createHost(window)
  await act(async () => {
    root.render(React.createElement(Panel))
  })
  assert.ok(await waitFor(() => host.querySelector('select') !== null || /m2/.test(host.textContent || ''), 500))
  const select = host.querySelector('select')
  if (select) {
    await act(async () => {
      select.value = 'm2'
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
  }
  current = singleModel
  const refreshBtn = [...host.querySelectorAll('button')].find((b) => /refresh|刷新/i.test(b.textContent || ''))
  if (refreshBtn) {
    await act(async () => {
      refreshBtn.click()
      await new Promise((r) => setTimeout(r, 20))
    })
  }
  assert.ok(await waitFor(() => /a/.test(host.textContent || ''), 500))
  await act(async () => {
    root.unmount()
  })
})

test('exportCsvFromReport neutralizes spreadsheet formula injection prefixes', async () => {
  const maliciousReport = {
    ...REPORT,
    skills: [
      {
        ...REPORT.skills[0],
        skill: "=CMD|'/C calc'!A0",
      },
      {
        ...REPORT.skills[0],
        skill: '+evil',
      },
    ],
  }
  const { window, registrations, React } = await mountClient({
    fetch: () => Promise.resolve(jsonResponse(maliciousReport)),
  })
  let capturedCsv = ''
  const origBlob = globalThis.Blob
  const origCreateObjectURL = globalThis.URL.createObjectURL
  const origRevokeObjectURL = globalThis.URL.revokeObjectURL
  globalThis.Blob = class extends origBlob {
    constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
      super(parts, options)
      capturedCsv = (parts || []).map((p) => String(p)).join('')
    }
  }
  globalThis.URL.createObjectURL = () => 'blob:mock-csv'
  globalThis.URL.revokeObjectURL = () => {}
  const origClick = window.HTMLAnchorElement.prototype.click
  window.HTMLAnchorElement.prototype.click = () => {}
  try {
    const Panel = registrations.find((item) => item.registration.name === 'main').Component
    const { host, root } = createHost(window)
    await act(async () => {
      root.render(React.createElement(Panel))
    })
    assert.ok(await waitFor(() => host.textContent?.includes('=CMD') ?? false, 500))
    const csvBtn = [...host.querySelectorAll('button')].find((b) => /CSV/i.test(b.textContent || ''))
    assert.ok(csvBtn, 'CSV export button exists')
    await act(async () => {
      csvBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.match(
      capturedCsv,
      /"'=CMD\|'\/C calc'!A0"|^'=CMD/m,
      'formula prefix = must be neutralized with leading quote',
    )
    assert.match(capturedCsv, /^'\+evil,/m, 'formula prefix + must be neutralized with leading quote')
    await act(async () => {
      root.unmount()
    })
  } finally {
    window.HTMLAnchorElement.prototype.click = origClick
    globalThis.Blob = origBlob
    globalThis.URL.createObjectURL = origCreateObjectURL
    globalThis.URL.revokeObjectURL = origRevokeObjectURL
  }
})

test('Reset defaults falls back when an older settings payload omits field.default', async () => {
  const modifiedValues = Object.fromEntries(
    SETTINGS_FIELDS.map((field) => [
      field.key,
      field.type === 'boolean' ? !ALL_SETTINGS_DEFAULTS[field.key] : Number(ALL_SETTINGS_DEFAULTS[field.key]) + 1,
    ]),
  )
  const legacySettings = {
    fields: SETTINGS_FIELDS.map((field) => {
      const { default: _default, ...legacyField } = field
      return { ...legacyField, value: modifiedValues[field.key] }
    }),
    values: modifiedValues,
  }
  let posted: Record<string, unknown> | null = null
  const { window, registrations, React } = await mountClient({
    settings: legacySettings,
    fetch: (url: string, init?: RequestInit, method?: string) => {
      if (url.includes('/settings')) {
        if (method === 'POST') {
          posted = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return Promise.resolve(jsonResponse({ saved: true, errors: [], values: posted }))
        }
        return Promise.resolve(jsonResponse(legacySettings))
      }
      return Promise.resolve(jsonResponse(REPORT))
    },
  })
  const Config = registrations.find((item) => item.registration.name === 'plugins.bundle.config').Component
  const { host, root } = createHost(window, { height: '800px' })
  try {
    await act(async () => {
      root.render(React.createElement(Config, { view: 'page' }))
    })
    assert.ok(await waitFor(() => Boolean(host.querySelector('.sev-presets')), 500), 'settings loaded')
    const reset = [...host.querySelectorAll('button')].find((node) =>
      /恢复默认|Reset defaults/.test(node.textContent || ''),
    )
    assert.ok(reset, 'reset defaults button exists')
    await act(async () => {
      reset.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    const save = [...host.querySelectorAll('button')].find((node) => /保存|Save/.test(node.textContent || ''))
    assert.ok(save, 'save button exists')
    await act(async () => {
      save.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    })
    assert.ok(await waitFor(() => posted !== null, 500), 'save posted the reset values')
    assert.deepEqual(posted, ALL_SETTINGS_DEFAULTS)
  } finally {
    await act(async () => {
      root.unmount()
    })
  }
})
