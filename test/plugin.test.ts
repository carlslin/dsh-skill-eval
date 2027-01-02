import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Config, apply, inject, name } from '../src/index.ts'
import { REPORT_PARAMETERS } from '../src/lib/tools.ts'
import type { Fake, Fn } from './helpers.ts'
import { partial } from './helpers.ts'
import type { Report } from '../src/lib/report.ts'

function fakeCtx(extras: Fake = {}) {
  const registered: { tools: Fake[]; commands: Fake[]; routes: Fake[]; sections: Fake[] } = {
    tools: [],
    commands: [],
    routes: [],
    sections: [],
  }
  const disposers: Fake[] = []
  const ctx = {
    on: ((_event: string, _fn: Fn) => () => {}) as (event: string, fn: Fn) => () => void,
    effect(fn: Fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    inject(deps: unknown, callback: Fn) {
      callback(ctx)
      return { then: () => undefined }
    },
    tools: {
      register(definition: Fake) {
        registered.tools.push(definition)
        return () => {
          registered.tools = registered.tools.filter((d) => d !== definition)
        }
      },
    },
    skills: {
      async list() {
        return extras.summaries ?? []
      },
      async get(skillName: string) {
        return (extras.definitions ?? {})[skillName]
      },
    },
    commands: {
      register(definition: Fake) {
        registered.commands.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route: Fake) {
        registered.routes.push(route)
        return () => {}
      },
      getOrigin() {
        return 'http://127.0.0.1:1234'
      },
    },
    systemPrompt: {
      section(section: Fake) {
        registered.sections.push(section)
        return () => {}
      },
    },
    logger: () => ({ info() {} }),
  }
  return { ctx, registered, disposers }
}

async function withDataDir<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-plugin-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('manifest declares the host dependencies cordis can resolve', () => {
  assert.equal(name, 'skill-eval')
  assert.deepEqual(inject, ['tools', 'skills'])
  assert.equal(typeof Config, 'function')
})

test('apply registers the report tool, command, route and prompt section', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir, minSamples: 3, maxAdvice: 2 })

    assert.deepEqual(registered.tools.map((tool) => tool.name).sort(), ['skill_eval_report', 'skill_eval_review'])
    const reportTool = registered.tools.find((tool) => tool.name === 'skill_eval_report')
    assert.equal(reportTool.parameters.type, 'object')
    assert.equal(typeof reportTool.output.render, 'function')

    assert.equal(registered.commands.length, 1)
    assert.equal(registered.commands[0].name, 'skill-eval')

    const exact = registered.routes.filter((r) => r.kind === 'exact').map((r) => r.path)
    const pageRoute = registered.routes.find((r) => r.kind === 'prefix')
    const version = JSON.parse(
      await import('node:fs/promises').then((fs) => fs.readFile(new URL('../package.json', import.meta.url), 'utf8')),
    ).version
    assert.deepEqual(
      exact.sort(),
      [
        `/skill-eval/data/${version}`,
        '/skill-eval/data',
        '/skill-eval',
        '/skill-eval/config',
        `/skill-eval/board/${version}`,
        `/skill-eval/board/${version}/config`,
        `/skill-eval/settings/${version}`,
        '/skill-eval/settings',
      ].sort(),
    )
    assert.equal(pageRoute.path, '/skill-eval')

    assert.equal(registered.sections.length, 1)
    assert.equal(registered.sections[0].name, 'skill-eval:usage')
    assert.match(registered.sections[0].text({}), /skill_eval_report/)
    assert.match(String(reportTool.description), /inside a skill window/i)
  })
})

test('the report tool exposes the security view', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    assert.ok(tool)
    const text = await tool.execute({ view: 'security' })
    assert.match(String(text), /Security scan/)
  })
})

async function seedWindows(dataDir: string, skill = 'pdf-tools', count = 3) {
  const { appendFile, mkdir } = await import('node:fs/promises')
  await mkdir(dataDir, { recursive: true })
  const lines = []
  for (let i = 0; i < count; i += 1) {
    lines.push(
      JSON.stringify({
        t: 'skill',
        at: Date.now(),
        sessionId: 's',
        skill,
        callId: `c${i}`,
        windowId: `s:c${i}`,
        loadMs: 80,
        origin: 'tool',
        turn: 1,
      }),
    )
    lines.push(
      JSON.stringify({
        t: 'window',
        at: Date.now(),
        windowId: `s:c${i}`,
        sessionId: 's',
        skill,
        toolCalls: 3,
        errors: 1,
        errorNames: ['E'],
        corrections: i === 0 ? ['不对'] : [],
        otherSkills: [],
        turnEnded: true,
        truncated: false,
        closeReason: 'user-turn',
      }),
    )
  }
  await appendFile(`${dataDir}/events.jsonl`, lines.join('\n') + '\n')
}

test('the tool answers with an empty-state report instead of failing', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const text = await tool.execute({}, {})
    assert.match(text, /No skill loads recorded yet/)
    const json = await tool.execute({ format: 'json' }, {})
    const parsed = JSON.parse(json)
    assert.equal(parsed.totals.skills, 0)
    assert.equal(Array.isArray(parsed.skills), true)
  })
})

test('an unknown skill name reports what is available', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const text = await registered.tools
      .find((item) => item.name === 'skill_eval_report')
      .execute({ skill: 'missing-skill' }, {})
    assert.match(text, /No evidence recorded for skill/)
  })
})

test('a skill with only a static profile is still reported as having no runtime evidence', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx({
      summaries: [
        {
          name: 'pdf-tools',
          description:
            'Use when the user needs to extract, split, merge or annotate PDF files: read page text, reorder pages, fill forms.',
          whenToUse: 'Any task whose input or output is a .pdf file.',
          source: 'user-dsh',
          invocation: { modelInvocable: true, userInvocable: true },
        },
      ],
      definitions: { 'pdf-tools': { content: '# PDF\n\n## Steps\n\n```bash\nx\n```\n' } },
    })
    apply(ctx, { enabled: true, dataDir, minSamples: 1 })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const text = await tool.execute({ skill: 'pdf-tools' }, {})
    assert.match(text, /No evidence recorded for skill/)
  })
})

test('web route serves html and json', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const route = registered.routes.find((r) => r.kind === 'prefix')

    async function call(url: string) {
      const chunks: string[] = []
      const res = {
        status: 0,
        headers: {} as Record<string, string>,
        writeHead(status: number, headers: Record<string, string>) {
          this.status = status
          this.headers = headers
        },
        end(body: string) {
          chunks.push(body)
        },
      }
      await route.handler({ url }, res)
      return { status: res.status, headers: res.headers, body: chunks.join('') }
    }

    const page = await call('/skill-eval')
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    assert.match(page.body, /<!doctype html>/)

    const data = await call('/skill-eval/data')
    assert.equal(data.status, 200)
    assert.match(data.headers['content-type'], /application\/json/)
    assert.equal(typeof JSON.parse(data.body).totals, 'object')
  })
})

test('the command returns the summary as a success result', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const command = registered.commands[0]
    const result = await command.handler({ rawInput: '', agent: {} })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /Skill execution report/)
  })
})

test('disabled config registers nothing', async () => {
  const { ctx, registered } = fakeCtx()
  apply(ctx, { enabled: false })
  assert.deepEqual(
    [registered.tools.length, registered.commands.length, registered.routes.length, registered.sections.length],
    [0, 0, 0, 0],
  )
})

test('the system-prompt hint can be turned off to drop its per-turn tokens', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir, promptHint: false })
    // The section stays registered so the switch can be flipped live, but its
    // text is empty: zero prompt tokens while disabled.
    assert.equal(registered.sections.length, 1)
    assert.equal(registered.sections[0].text({}), '')
    assert.equal(
      registered.tools.some((tool) => tool.name === 'skill_eval_report'),
      true,
    )
  })
})

test('sub-feature switches are honoured', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, {
      enabled: true,
      dataDir,
      registerTool: false,
      registerReviewTool: false,
      registerCommand: false,
      webDashboard: false,
    })
    assert.deepEqual([registered.tools.length, registered.commands.length, registered.routes.length], [0, 0, 0])
  })
})

test('dashboardPath is configurable and still serves data off its own prefix', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir, dashboardPath: '/skill-metrics' })
    const route = registered.routes.find((r) => r.kind === 'prefix')
    assert.equal(route.path, '/skill-metrics')
    const exact = registered.routes.filter((r) => r.kind === 'exact').map((r) => r.path)
    const version = JSON.parse(
      await import('node:fs/promises').then((fs) => fs.readFile(new URL('../package.json', import.meta.url), 'utf8')),
    ).version
    assert.deepEqual(
      exact.sort(),
      [
        // pages follow dashboardPath; the client bundle's data/settings
        // contract stays under the fixed /skill-eval base, mirrored under the
        // custom base so a moved board keeps exact-route aliases too
        '/skill-metrics',
        '/skill-metrics/config',
        `/skill-metrics/board/${version}`,
        `/skill-metrics/board/${version}/config`,
        '/skill-metrics/data',
        `/skill-metrics/data/${version}`,
        '/skill-metrics/settings',
        `/skill-metrics/settings/${version}`,
        `/skill-eval/data/${version}`,
        '/skill-eval/data',
        `/skill-eval/settings/${version}`,
        '/skill-eval/settings',
      ].sort(),
    )

    const chunks: string[] = []
    const res = {
      writeHead() {},
      end(body: string) {
        chunks.push(body)
      },
    }
    await route.handler({ url: '/skill-metrics/data' }, res)
    assert.equal(typeof JSON.parse(chunks.join('')).totals, 'object')
  })
})

test('a route the host refuses to re-register does not take the plugin down', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    ctx.webServer.register = () => {
      throw new Error('webserver: duplicate prefix route "/skill-eval"')
    }
    apply(ctx, { enabled: true, dataDir })
    // the tools, the command and the prompt section still register
    assert.equal(registered.tools.length, 2)
    assert.equal(registered.commands.length, 1)
    assert.equal(registered.sections.length, 1)
    assert.equal(registered.routes.length, 0)
  })
})

test('the dashboard never renders an unescaped skill name', async () => {
  const { renderHtml } = await import('../src/lib/render.ts')
  const html = renderHtml(
    partial<Report>({
      generatedAt: new Date().toISOString(),
      dataDir: '/tmp',
      totals: { invocations: 1, skills: 1, closed: 0, open: 1, storeError: null },
      skills: [
        {
          skill: '<img src=x onerror=alert(1)>',
          source: 'user-dsh',
          stats: {
            loads: 1,
            closed: 0,
            open: 1,
            loadOkRate: 1,
            errRate: 0,
            correctionRate: 0,
            abandonRate: 0,
            siblingRate: 0,
            avgCalls: 1,
            p50LoadMs: 10,
          },
          staticQuality: null,
          score: { total: 50, grade: 'F', provisional: true, dimensions: {} },
          advice: [],
          topAdvice: [],
        },
      ],
    }),
  )
  assert.equal(html.includes('<img src=x'), false)
  assert.match(html, /&lt;img/)
})

test('a page route the host refuses still leaves the data route serving', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx({ summaries: [] })
    const realRegister = ctx.webServer.register.bind(ctx.webServer)
    ctx.webServer.register = (route) => {
      if (route.kind === 'prefix') throw new Error('webserver: duplicate prefix route "/skill-eval"')
      return realRegister(route)
    }
    apply(ctx, { enabled: true, dataDir })
    const routes = registered.routes
    assert.equal(
      routes.every((route) => route.kind === 'exact'),
      true,
    )
    assert.equal(
      routes.some((route) => route.path === '/skill-eval/data'),
      true,
    )
    assert.equal(
      routes.some((route) => route.path === '/skill-eval/config'),
      true,
    )

    const chunks: string[] = []
    const res = {
      writeHead() {},
      end(body: string) {
        chunks.push(body)
      },
    }
    await routes.find((route) => route.path === '/skill-eval/data').handler({ url: '/skill-eval/data' }, res)
    assert.equal(typeof JSON.parse(chunks.join('')).totals, 'object')
  })
})

test('the tool exposes MCP, runs and standard views', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const mcp = await tool.execute({ view: 'mcp' }, {})
    assert.match(mcp, /MCP servers/)
    const runs = await tool.execute({ view: 'runs' }, {})
    assert.match(runs, /Recent runs/)
    const standard = await tool.execute({ view: 'standard' }, {})
    assert.match(standard, /Grading standard/)
    assert.match(standard, /weights: static/)
    const json = await tool.execute({ view: 'mcp', format: 'json' }, {})
    assert.deepEqual(JSON.parse(json).mcpServers, [])
  })
})

test('the /skill-eval command accepts mcp, runs and standard keywords', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const command = registered.commands[0]
    const mcp = await command.handler({ rawInput: 'mcp', agent: {} })
    assert.equal(mcp.kind, 'success')
    assert.match(mcp.text, /MCP servers/)
    const standard = await command.handler({ rawInput: 'standard', agent: {} })
    assert.match(standard.text, /Grading standard/)
  })
})

test('the inspect provider registers when the registry is available', async () => {
  await withDataDir(async (dataDir) => {
    const registrations: Fake[] = []
    const { ctx } = fakeCtx()
    ;(ctx as Fake).cordisInspect = {
      register(provider: Fake) {
        registrations.push(provider)
        return () => {}
      },
    }
    apply(ctx, { enabled: true, dataDir })
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].manifest.id, 'skill-eval')
    const data = await registrations[0].query('summary', {})
    assert.equal(Array.isArray(data.skills), true)
  })
})

test('/skill-eval accept reports the in-process generation checks', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const result = await registered.commands[0].handler({ rawInput: 'accept', agent: {} })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /In-process acceptance/)
    assert.match(result.text, /plugin-version/)
    assert.match(result.text, /PASS/)
    // with no store files yet the file checks are skipped, not failures
    assert.match(result.text, /SKIP/)
    assert.match(result.text, /PASS \(3 skipped/)
    assert.equal(result.text.includes('FAIL'), false)
  })
})

test('the review tool screens an edit and records it in the ledger', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const review = registered.tools.find((tool) => tool.name === 'skill_eval_review')
    assert.ok(review, 'review tool is not registered')

    const leaked = await review.execute(
      { skill: 'pdf-tools', hypothesis: 'win on the benchmark', diff: 'if task_id == 3 return 42' },
      {},
    )
    assert.match(leaked, /reject/)
    assert.match(leaked, /task-specific-id/)

    const clean = await review.execute(
      {
        skill: 'pdf-tools',
        hypothesis: 'Sharper trigger language should cut corrections; measured over the next 5 loads.',
        diff: '+ ## When to use\n+ Use for .pdf inputs.',
      },
      {},
    )
    assert.match(clean, /accept/)

    const report = await registered.tools
      .find((tool) => tool.name === 'skill_eval_report')
      .execute({ format: 'json' }, {})
    const parsed = JSON.parse(report)
    assert.equal(parsed.edits.length, 2)
    assert.equal(parsed.edits[0].verdict, 'accept')
    assert.equal(parsed.edits[1].verdict, 'reject')
    assert.equal(parsed.edits[1].skill, 'pdf-tools')
    assert.ok(parsed.edits[1].reasons.includes('task-specific-id'))
  })
})

test('the review tool records the targeted dimension for the exploration loop', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const review = registered.tools.find((tool) => tool.name === 'skill_eval_review')
    await review.execute(
      { skill: 'pdf-tools', dimension: 'static', hypothesis: 'sharpen triggers', diff: '+ use when .pdf' },
      {},
    )
    const parsed = JSON.parse(
      await registered.tools.find((tool) => tool.name === 'skill_eval_report').execute({ format: 'json' }, {}),
    )
    assert.equal(parsed.edits[0].dimension, 'static')
    assert.equal(Array.isArray(parsed.skills), true)
  })
})

test('the loop view renders a plan from the live report', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')

    const empty = await tool.execute({ view: 'loop' }, {})
    assert.match(empty, /no skill loads/)

    await seedWindows(dataDir)
    const text = await tool.execute({ view: 'loop' }, {})
    assert.match(text, /## Optimization loop/)
    const skillText = await tool.execute({ view: 'loop', skill: 'pdf-tools' }, {})
    assert.match(skillText, /pdf-tools/)
    const asJson = await tool.execute({ view: 'loop', format: 'json' }, {})
    const plan = JSON.parse(asJson)
    assert.equal(typeof plan.budget, 'number')
    assert.equal(Array.isArray(plan.steps), true)
  })
})

test('the loop view can return every actionable skill at once', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    await seedWindows(dataDir)
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const batch = await tool.execute({ view: 'loop', all: true }, {})
    assert.match(batch, /Optimization loop/)
    const asJson = JSON.parse(await tool.execute({ view: 'loop', all: true, format: 'json' }, {}))
    assert.equal(Array.isArray(asJson.plans), true)
  })
})

test('the validity view reports coverage and refuses to over-claim', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    await seedWindows(dataDir)
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const text = await tool.execute({ view: 'validity' }, {})
    assert.match(text, /## Validity — what the evidence supports/)
    assert.match(text, /Cannot say yet/)
    const json = JSON.parse(await tool.execute({ view: 'validity', format: 'json' }, {}))
    assert.equal(typeof json.coverage.skills, 'number')
    assert.ok(Array.isArray(json.cannotSay))

    // the prompt hint teaches the safe order
    assert.match(registered.sections[0].text({}), /skill_eval_review/)
    assert.match(registered.sections[0].text({}), /view:"loop"/)
    assert.match(registered.sections[0].text({}), /view:"validity"/)
  })
})

test('history and impact views answer the time-aware questions', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    await seedWindows(dataDir, 'pdf-tools', 4)
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')

    const history = await tool.execute({ view: 'history', skill: 'pdf-tools' }, {})
    assert.match(history, /## History — `pdf-tools`/)
    assert.match(history, /trend:/)
    const historyJson = JSON.parse(await tool.execute({ view: 'history', skill: 'pdf-tools', format: 'json' }, {}))
    assert.equal(historyJson.loads.length, 4)

    const needsSkill = await tool.execute({ view: 'impact' }, {})
    assert.match(needsSkill, /needs a skill name/)

    const impact = await tool.execute({ view: 'impact', skill: 'pdf-tools' }, {})
    assert.match(impact, /No screened edit recorded/)
  })
})

function fakeHttp(method: string, urlPath: string, body = '', extraHeaders: Record<string, string> = {}) {
  const listeners: Record<string, Fn> = {}
  const req = {
    method,
    url: urlPath,
    headers: {
      'content-type': 'application/json',
      'x-skill-eval-config': '1',
      host: '127.0.0.1:1234',
      ...extraHeaders,
    },
    on(event: string, handler: Fn) {
      listeners[event] = handler
    },
    destroy() {},
  }
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status: number, headers: Record<string, string> | undefined) {
      this.statusCode = status
      Object.assign(this.headers, headers ?? {})
    },
    end(chunk?: string) {
      this.body += chunk ?? ''
    },
  }
  return {
    req,
    res,
    flush: () => {
      if (listeners.data && body) listeners.data(Buffer.from(body))
      if (listeners.end) listeners.end()
    },
    listeners,
  }
}

async function callPrefixRoute(registered: { routes: Fake[] }, method: string, urlPath: string, body = '') {
  const route = registered.routes.find((item: Fake) => item.kind === 'prefix')
  const { req, res, flush } = fakeHttp(method, urlPath, body)
  const pending = route.handler(req, res)
  flush()
  await pending
  return res
}

test('the configuration page is served and a POST saves working overrides', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })

    const page = await callPrefixRoute(registered, 'GET', '/skill-eval/config')
    assert.equal(page.statusCode, 200)
    assert.match(page.body, /Skill eval · Config/)
    assert.match(page.body, /name="weights.static"/)

    const dashboard = await callPrefixRoute(registered, 'GET', '/skill-eval')
    assert.match(dashboard.body, /⚙ Settings|⚙ 配置/)
    assert.match(dashboard.body, /Next steps/)
    assert.match(dashboard.body, /What the evidence supports/)

    const form = new URLSearchParams({
      'weights.static': '0.5',
      'weights.reliability': '0.2',
      'weights.effectiveness': '0.2',
      'weights.efficiency': '0.1',
      minSamples: '4',
      adviceNoiseFloor: 'on',
    }).toString()
    const saved = await callPrefixRoute(registered, 'POST', '/skill-eval/config', form)
    assert.equal(saved.statusCode, 200)
    assert.match(saved.body, /Saved and applied/)

    const data = JSON.parse((await callPrefixRoute(registered, 'GET', '/skill-eval/data')).body)
    assert.ok(Math.abs(data.scoring.weights.static - 0.5) < 1e-12)
    assert.equal(data.scoring.minSamples, 4)

    const persisted = JSON.parse(
      await import('node:fs/promises').then((fs) => fs.readFile(`${dataDir}/settings.json`, 'utf8')),
    )
    assert.equal(persisted['weights.static'], 0.5)

    const bad = await callPrefixRoute(registered, 'POST', '/skill-eval/config', 'minSamples=0')
    assert.equal(bad.statusCode, 400)
    assert.match(bad.body, /rejected/)
  })
})

test('the settings API reads and writes overrides for the native config page', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    assert.ok(route, 'settings route is not registered')

    const call = async (method: string, body = '') => {
      const { req, res, flush } = fakeHttp(method, '/skill-eval/settings', body)
      const pending = route.handler(req, res)
      flush()
      await pending
      return res
    }

    const read = await call('GET')
    assert.equal(read.statusCode, 200)
    const payload = JSON.parse(read.body)
    assert.equal(Array.isArray(payload.fields), true)
    assert.ok(payload.fields.some((field: Fake) => field.key === 'weights.static'))
    assert.equal(payload.values['weights.static'], 30)

    const write = await call('POST', JSON.stringify({ minSamples: 5, 'weights.static': 35 }))
    assert.equal(write.statusCode, 200)
    const saved = JSON.parse(write.body)
    assert.equal(saved.saved, true)
    assert.equal(saved.values.minSamples, 5)
    assert.equal(saved.values['weights.static'], 35)

    const data = JSON.parse((await callPrefixRoute(registered, 'GET', '/skill-eval/data')).body)
    assert.equal(data.scoring.minSamples, 5)
    // the report normalises weights; 0.35/1.05 rounds to 33%
    assert.equal(data.scoring.weightsPercent.static, 33)

    const invalid = await call('POST', JSON.stringify({ minSamples: 0 }))
    assert.equal(invalid.statusCode, 400)
    assert.equal(JSON.parse(invalid.body).saved, false)

    // form-encoded bodies are accepted too (the HTML page posts this way)
    const form = await call('POST', 'minSamples=3&adviceNoiseFloor=on')
    assert.equal(form.statusCode, 200)
    assert.equal(JSON.parse(form.body).values.minSamples, 3)
  })
})

test('settings writes are same-origin fenced, including DNS rebinding', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    const call = async (headers: Record<string, string>) => {
      const { req, res, flush } = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ minSamples: 5 }), headers)
      const pending = route.handler(req, res)
      flush()
      await pending
      return res
    }

    const crossSite = await call({ origin: 'http://evil.example', host: '127.0.0.1:1234' })
    assert.equal(crossSite.statusCode, 403)
    const missingHeader = await call({ 'x-skill-eval-config': undefined as unknown as string })
    assert.equal(missingHeader.statusCode, 403)
    // DNS rebinding: Origin and Host are both the attacker's own domain.
    const rebound = await call({ origin: 'http://evil.example:1234', host: 'evil.example:1234' })
    assert.equal(rebound.statusCode, 403)
    const sameOrigin = await call({ origin: 'http://127.0.0.1:1234' })
    assert.equal(sameOrigin.statusCode, 200)
  })
})

test('settings reads are same-origin fenced, including DNS rebinding', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const api = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    const page = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/config')
    const call = async (route: Fake, headers: Record<string, string>) => {
      const { req, res, flush } = fakeHttp('GET', route.path, '', headers)
      const pending = route.handler(req, res)
      flush()
      await pending
      return res
    }
    const evil = { host: 'evil.example:1234', 'sec-fetch-site': 'same-origin' }
    assert.equal((await call(api, evil)).statusCode, 403)
    assert.equal((await call(page, evil)).statusCode, 403)
    assert.equal((await call(api, { host: '127.0.0.1:1234' })).statusCode, 200)
    assert.equal((await call(page, { host: '127.0.0.1:1234' })).statusCode, 200)
  })
})

test('settings writes reject oversized bodies before and during the stream', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')

    const declared = fakeHttp('POST', '/skill-eval/settings', '', { 'content-length': String(70 * 1024) })
    const first = route.handler(declared.req, declared.res)
    declared.flush()
    await first
    assert.equal(declared.res.statusCode, 413)

    const streamed = fakeHttp('POST', '/skill-eval/settings', 'x'.repeat(70 * 1024))
    const second = route.handler(streamed.req, streamed.res)
    streamed.flush()
    await second
    assert.equal(streamed.res.statusCode, 413)
  })
})

test('the versioned page posts its config form to the versioned route', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const versionedConfig = registered.routes.find(
      (item) => item.kind === 'exact' && /^\/skill-eval\/board\/\d+\.\d+\.\d+\/config$/.test(item.path),
    )
    assert.ok(versionedConfig, 'versioned config route is registered')
    const versionBase = versionedConfig.path.replace(/\/config$/, '')
    const { req, res, flush } = fakeHttp('GET', versionedConfig.path)
    const pending = versionedConfig.handler(req, res)
    flush()
    await pending
    assert.equal(res.statusCode, 200)
    assert.match(res.body, new RegExp('action="' + versionBase + '/config"'))

    const versionedBoard = registered.routes.find((item) => item.kind === 'exact' && item.path === versionBase)
    assert.ok(versionedBoard, 'versioned board route is registered')
    const page = await (async () => {
      const http = fakeHttp('GET', versionBase)
      const pendingPage = versionedBoard.handler(http.req, http.res)
      http.flush()
      await pendingPage
      return http.res
    })()
    assert.equal(page.statusCode, 200)
    assert.match(page.body, new RegExp('href="' + versionBase + '/config"'))
  })
})

test('the dev view reports generation, store health and registered seats', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    ;(ctx as Fake).cordisInspect = { register: () => () => {} }
    apply(ctx, { enabled: true, dataDir })
    await seedWindows(dataDir)
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const text = await tool.execute({ view: 'dev' }, {})
    assert.match(text, /## Developer diagnostics/)
    const dev = JSON.parse(await tool.execute({ view: 'dev', format: 'json' }, {}))
    assert.equal(dev.versions.skew, false)
    assert.ok(dev.routes.some((route: string) => route.includes('/settings')))
    assert.ok(dev.tools.includes('skill_eval_report'))
    assert.ok(dev.tools.includes('skill_eval_review'))
    assert.equal(dev.inspectProvider, 'skill-eval')
    assert.equal(dev.store.counts.skill >= 1, true)
    assert.equal(typeof dev.config.weights.static, 'number')
  })
})

test('the turns view lists per-turn boards written by the snapshot', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const empty = await tool.execute({ view: 'turns' }, {})
    assert.match(empty, /No per-turn board written yet/)

    const turnsDir = `${dataDir}/reports/turns`
    const { mkdir, writeFile } = await import('node:fs/promises')
    await mkdir(turnsDir, { recursive: true })
    await writeFile(
      `${turnsDir}/session-1-t2.json`,
      JSON.stringify({
        turnLoads: [{ sessionId: 'session-1', turn: 2 }],
        skills: [{ skill: 'pdf-tools' }],
        totals: {},
      }),
    )
    const text = await tool.execute({ view: 'turns' }, {})
    assert.match(text, /session-1-t2/)
    const asJson = JSON.parse(await tool.execute({ view: 'turns', format: 'json' }, {}))
    assert.equal(asJson.turns.length, 1)
    assert.equal(asJson.turns[0].turn, 2)
  })
})

test('the launcher profile context controls the default data directory', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'skill-eval-profile-'))
  try {
    const { ctx, registered } = fakeCtx()
    ;(ctx as Fake).get = (service: string) => (service === 'profileContext' ? { name: 'desktop', home } : undefined)
    apply(ctx, { enabled: true })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const dev = JSON.parse(await tool.execute({ view: 'dev', format: 'json' }, {}))
    assert.equal(dev.dataDir, path.join(home, 'skill-eval', 'desktop'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('catalog reports use the calling agent scope for the tool and the command', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    const global = [{ name: 'global-only', description: 'Global layer skill.', source: 'user-dsh' }]
    const scoped = [...global, { name: 'agent-only', description: 'Agent layer skill.', source: 'preset' }]
    ;(ctx as Fake).skills = {
      async snapshot(options: { scope?: unknown } = {}) {
        return { skills: options.scope ? scoped : global, complete: true }
      },
      async list(options: { scope?: unknown } = {}) {
        return options.scope ? scoped : global
      },
      async get(name: string) {
        return { content: `# ${name}\n\nBody.`, path: `/skills/${name}/SKILL.md` }
      },
    }
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const unscoped = JSON.parse(await tool.execute({ view: 'catalog', format: 'json' }, {}))
    assert.equal(unscoped.catalog.totalSkills, 1)
    const scopedJson = JSON.parse(await tool.execute({ view: 'catalog', format: 'json' }, { agent: { id: 'agent-1' } }))
    assert.equal(scopedJson.catalog.totalSkills, 2)
    assert.ok(scopedJson.catalog.unused.some((item: { skill: string }) => item.skill === 'agent-only'))
    const command = registered.commands[0]
    const result = await command.handler({ rawInput: 'catalog', agent: { id: 'agent-1' } })
    assert.match(result.text, /agent-only/)
  })
})

test('the board and settings page answer in the requested language', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const configRoute = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/config')
    const pageRoute = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval')
    assert.ok(pageRoute, 'page route missing')

    const call = async (route: Fake, headers: Record<string, string> = {}, urlPath?: string) => {
      const request = { method: 'GET', url: urlPath ?? route.path, headers, on() {} }
      const response: Fake = {
        writeHead() {},
        end(body: string) {
          this.body = body
        },
      }
      await route.handler(request, response)
      return response.body
    }

    assert.match(await call(pageRoute), /Skill execution report/)
    assert.match(await call(pageRoute, { 'accept-language': 'zh-CN,zh;q=0.9' }), /技能执行报告/)
    // explicit query beats the header
    assert.match(await call(pageRoute, { 'accept-language': 'zh-CN' }, '/skill-eval?lang=en'), /Skill execution report/)
    assert.match(await call(configRoute), /Skill eval · Config/)
    assert.match(await call(configRoute, { 'accept-language': 'zh-CN' }), /技能评测 · 配置/)
  })
})

test('a failing report answers 500 without echoing the internal error', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    // a directory where the event file should be makes the reader throw
    await mkdir(`${dataDir}/events.jsonl`)
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/data')
    const { req, res } = fakeHttp('GET', '/skill-eval/data')
    await route.handler(req, res)
    assert.equal(res.statusCode, 500)
    assert.equal(res.body, 'skill-eval data failed')
    assert.doesNotMatch(res.body, /EISDIR|events\.jsonl/)
  })
})

test('the dev view reports saved settings that were rejected', async () => {
  await withDataDir(async (dataDir) => {
    await writeFile(`${dataDir}/settings.json`, JSON.stringify({ windowTtlMs: '30m', minSamples: 5 }))
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const tool = registered.tools.find((item) => item.name === 'skill_eval_report')
    const dev = JSON.parse(await tool.execute({ view: 'dev', format: 'json' }, {}))
    assert.equal(dev.settingsKeys, 1)
    assert.equal(dev.settingsErrors, 1)
    assert.ok(dev.findings.some((item: Fake) => item.code === 'settings-invalid'))
  })
})

test('saved settings.json values are normalized before they are applied', async () => {
  await withDataDir(async (dataDir) => {
    await import('node:fs/promises').then((fs) =>
      fs.writeFile(`${dataDir}/settings.json`, JSON.stringify({ windowTtlMs: '30m', minSamples: 5 })),
    )
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir, windowTtlMs: 30 * 60_000 })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    const { req, res, flush } = fakeHttp('GET', '/skill-eval/settings')
    const pending = route.handler(req, res)
    flush()
    await pending
    const payload = JSON.parse(res.body)
    assert.equal(payload.values.minSamples, 5)
    assert.equal(payload.values.windowTtlMs, 30 * 60_000)
  })
})

test('saved settings win over a profile snapshots object', async () => {
  await withDataDir(async (dataDir) => {
    await writeFile(
      `${dataDir}/settings.json`,
      JSON.stringify({ reportOnTurnEnd: true, turnReports: true, turnReportsKeep: 7 }),
    )
    const { ctx, registered } = fakeCtx()
    apply(ctx, {
      enabled: true,
      dataDir,
      snapshots: { latest: false, turns: false, keep: 2 },
    })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    const { req, res, flush } = fakeHttp('GET', '/skill-eval/settings')
    const pending = route.handler(req, res)
    flush()
    await pending
    const payload = JSON.parse(res.body)
    assert.equal(payload.values.reportOnTurnEnd, true)
    assert.equal(payload.values.turnReports, true)
    assert.equal(payload.values.turnReportsKeep, 7)
  })
})

test('the report tool advertises the security view', () => {
  assert.ok(REPORT_PARAMETERS.properties.view.enum.includes('security'))
})

test('documented token ranges match the registered hint and tool schemas', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    // 3.5-4 chars/token, the same estimate the docs use; 5% slack for rounding.
    const estimate = (text: string) => [text.length / 4, text.length / 3.5]
    const schema = (name: string) => {
      const tool = registered.tools.find((item) => item.name === name)
      return name + tool.description + JSON.stringify(tool.parameters)
    }
    const within = ([lo, hi]: number[], [min, max]: number[], label: string) =>
      assert.ok(
        lo >= min * 0.95 && hi <= max * 1.05,
        `${label}: ~${Math.round(lo)}-${Math.round(hi)} vs documented ${min}-${max}`,
      )
    within(estimate(registered.sections[0].text({})), [120, 140], 'promptHint')
    within(estimate(schema('skill_eval_report')), [300, 400], 'skill_eval_report')
    within(estimate(schema('skill_eval_review')), [200, 270], 'skill_eval_review')
  })
})

test('slash commands support help, reset and trigger-draft', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const cmd = registered.commands.find((item) => item.name === 'skill-eval')
    assert.ok(cmd)

    const help = await cmd.handler({ rawInput: 'help' })
    assert.equal(help.kind, 'success')
    assert.match(help.text, /\/skill-eval reset <skill>/)
    assert.match(help.text, /\/skill-eval trigger-draft/)

    const resetMissing = await cmd.handler({ rawInput: 'reset' })
    assert.equal(resetMissing.kind, 'error')

    const resetOk = await cmd.handler({ rawInput: 'reset pdf-tools' })
    assert.equal(resetOk.kind, 'success')
    assert.match(resetOk.text, /pdf-tools/)

    const draft = await cmd.handler({ rawInput: 'trigger-draft' })
    assert.equal(draft.kind, 'success')
    assert.match(draft.text, /"cases"/)
  })
})

test('package.json declares engines.dsh at top level and omits client.immediately', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.2.0')
  assert.equal(pkg.dsh?.engines, undefined)
  assert.equal(pkg.dsh?.client?.immediately, undefined)
})

test('agent/pre-step scope listener delegates to next() and ignores child subagents', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const { ctx } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    apply(ctx, { enabled: true, dataDir })
    const list = handlers.get('agent/pre-step') ?? []
    assert.ok(list.length > 0)
    const runChain = (index: number, payload: Fake): unknown => {
      if (index >= list.length) return { kind: 'enter', messages: [] }
      return list[index](payload, () => runChain(index + 1, payload))
    }
    const result = runChain(0, { agent: { id: 's1', session: { header: { origin: 'user' } } } })
    assert.deepEqual(result, { kind: 'enter', messages: [] })
  })
})

test('all ctx.effect disposers invoke the underlying unregister function', async () => {
  await withDataDir(async (dataDir) => {
    const disposed: string[] = []
    const effectCleanups: Array<() => void> = []
    const { ctx } = fakeCtx()
    const origEffect = ctx.effect.bind(ctx)
    ctx.effect = (fn: () => (() => void) | void) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      return origEffect(() => {})
    }
    const origToolRegister = ctx.tools.register.bind(ctx.tools)
    ctx.tools.register = (tool: Fake) => {
      origToolRegister(tool)
      return () => disposed.push(`tool:${tool.name}`)
    }
    const origRouteRegister = ctx.webServer.register.bind(ctx.webServer)
    ctx.webServer.register = (route: Fake) => {
      origRouteRegister(route)
      return () => disposed.push(`route:${route.kind}:${route.path}`)
    }
    const origSection = ctx.systemPrompt.section.bind(ctx.systemPrompt)
    ctx.systemPrompt.section = (sec: Fake) => {
      origSection(sec)
      return () => disposed.push(`section:${sec.name}`)
    }
    apply(ctx, { enabled: true, dataDir })
    for (const cleanup of effectCleanups) cleanup()
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.ok(disposed.includes('tool:skill_eval_review'), 'skill_eval_review disposer must run')
    assert.ok(disposed.includes('section:skill-eval:usage'), 'systemPrompt section disposer must run')
    assert.ok(
      disposed.some((d) => d.startsWith('route:exact:/skill-eval/settings')),
      'settings route disposer must run',
    )
    assert.ok(
      disposed.some((d) => d.startsWith('route:exact:/skill-eval/data')),
      'data route disposer must run',
    )
    assert.ok(
      disposed.some((d) => d === 'route:prefix:/skill-eval'),
      'prefix route disposer must run',
    )
  })
})

test('prefix dashboard route enforces trustedRead against cross-site and rebinding Host', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const prefix = registered.routes.find((item) => item.kind === 'prefix' && item.path === '/skill-eval')
    assert.ok(prefix)
    const { req, res, flush } = fakeHttp('GET', '/skill-eval/', '', {
      host: 'evil.example',
      'sec-fetch-site': 'same-origin',
    })
    const pending = prefix.handler(req, res)
    flush()
    await pending
    assert.equal(res.statusCode, 403)
  })
})

test('saving redactCorrections applies immediately to the live recorder', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const { ctx, registered } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    const emit = (event: string, ...args: Fake[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args, () => undefined)
    }
    apply(ctx, { enabled: true, dataDir, redactCorrections: false })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    const { req, res, flush } = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ redactCorrections: true }))
    const pending = route.handler(req, res)
    flush()
    await pending
    assert.equal(res.statusCode, 200)

    const agent = { id: 'sess-redact', session: { header: { origin: 'user' } } }
    emit(
      'tools/result',
      { agent, name: 'skill', callId: 'c1', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    emit('agent/turn-stopping', { agent, turn: 1 })
    emit('agent/inbox/claimed', {
      agent,
      message: { content: [{ type: 'text', text: 'no, that is wrong secret-phrase-123' }] },
    })
    await new Promise((r) => setTimeout(r, 80))
    const raw = await readFile(`${dataDir}/events.jsonl`, 'utf8')
    assert.equal(
      raw.includes('secret-phrase-123'),
      false,
      'raw correction text must not be written after redaction enabled',
    )
  })
})

test('agent/request-finish error increments llmRetries on open windows', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const { ctx } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    const emit = (event: string, ...args: Fake[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args, () => undefined)
    }
    apply(ctx, { enabled: true, dataDir })
    const agent = { id: 'sess-req-finish', session: { header: { origin: 'user' } } }
    emit(
      'tools/result',
      { agent, name: 'skill', callId: 'c1', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    let delegated = false
    for (const fn of handlers.get('agent/request-finish') ?? []) {
      fn({ agent, reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }, () => {
        delegated = true
        return undefined
      })
    }
    assert.equal(delegated, true)
    emit('agent/turn-stopping', { agent, turn: 1 })
    await new Promise((r) => setTimeout(r, 80))
    const raw = await readFile(`${dataDir}/events.jsonl`, 'utf8')
    const win = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.t === 'window')
      .at(-1)
    assert.equal(win?.llmRetries, 1)
  })
})

test('rememberAgent ignores origin child and agent/disposed clears lastAgent scope', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const seenScopes: unknown[] = []
    const { ctx, registered } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    const skillsApi = ctx.skills as Fake
    skillsApi.snapshot = async (options?: Fake) => {
      seenScopes.push(options?.scope)
      return { skills: [], complete: true }
    }
    const emit = (event: string, ...args: Fake[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args, () => undefined)
    }
    apply(ctx, { enabled: true, dataDir })
    const primary = { id: 'sess-primary', session: { header: { origin: 'user' } } }
    const child = { id: 'sess-child', session: { header: { origin: 'child' } } }
    const dataRoute = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/data')
    assert.ok(dataRoute)

    emit('agent/pre-step', { agent: primary })
    emit('agent/pre-step', { agent: child })
    const r1 = fakeHttp('GET', '/skill-eval/data')
    const p1 = dataRoute.handler(r1.req, r1.res)
    r1.flush()
    await p1
    assert.equal(seenScopes.at(-1), primary, 'child agent must not overwrite primary scope')

    emit('agent/disposed', { agent: primary })
    const r2 = fakeHttp('GET', '/skill-eval/data')
    const p2 = dataRoute.handler(r2.req, r2.res)
    r2.flush()
    await p2
    assert.equal(seenScopes.at(-1), undefined, 'disposed primary agent must clear lastAgent scope')
  })
})

test('agent/request-finish stop does not increment llmRetries', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const { ctx } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    const emit = (event: string, ...args: Fake[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args, () => undefined)
    }
    apply(ctx, { enabled: true, dataDir })
    const agent = { id: 'sess-req-stop', session: { header: { origin: 'user' } } }
    emit(
      'tools/result',
      { agent, name: 'skill', callId: 'c1', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    emit('agent/request-finish', { agent, reason: { kind: 'stop' } })
    emit('agent/turn-stopping', { agent, turn: 1 })
    await new Promise((r) => setTimeout(r, 80))
    const raw = await readFile(`${dataDir}/events.jsonl`, 'utf8')
    const win = raw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.t === 'window')
      .at(-1)
    assert.equal(win?.llmRetries ?? 0, 0)
  })
})

test('concurrent partial threshold and weight POSTs are serialized without TOCTOU bypass', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const route = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/settings')
    assert.ok(route)

    // Against defaults (90/80/70): setting excellent=82 alone is valid, setting good=85 alone is valid,
    // together 82 < 85 violates thresholds.order.
    const t1 = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ 'thresholds.excellent': 82 }))
    const t2 = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ 'thresholds.good': 85 }))
    const p1 = route.handler(t1.req, t1.res)
    const p2 = route.handler(t2.req, t2.res)
    t1.flush()
    t2.flush()
    await Promise.all([p1, p2])
    const tStatuses = [t1.res.statusCode, t2.res.statusCode].sort()
    assert.deepEqual(tStatuses, [200, 400])
    const rejectedThreshold = t1.res.statusCode === 400 ? JSON.parse(t1.res.body) : JSON.parse(t2.res.body)
    assert.ok(rejectedThreshold.errors.some((e: Fake) => e.key === 'thresholds.order'))

    // Now test concurrent partial weight POSTs driving total weight to 0.
    // First drop two weights to 0 so remaining are effectiveness=30, efficiency=15.
    const seed = fakeHttp(
      'POST',
      '/skill-eval/settings',
      JSON.stringify({ 'weights.static': 0, 'weights.reliability': 0 }),
    )
    const pSeed = route.handler(seed.req, seed.res)
    seed.flush()
    await pSeed
    assert.equal(seed.res.statusCode, 200)

    const w1 = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ 'weights.effectiveness': 0 }))
    const w2 = fakeHttp('POST', '/skill-eval/settings', JSON.stringify({ 'weights.efficiency': 0 }))
    const pw1 = route.handler(w1.req, w1.res)
    const pw2 = route.handler(w2.req, w2.res)
    w1.flush()
    w2.flush()
    await Promise.all([pw1, pw2])
    const wStatuses = [w1.res.statusCode, w2.res.statusCode].sort()
    assert.deepEqual(wStatuses, [200, 400])
    const rejectedWeight = w1.res.statusCode === 400 ? JSON.parse(w1.res.body) : JSON.parse(w2.res.body)
    assert.ok(rejectedWeight.errors.some((e: Fake) => e.key === 'weights.total'))
  })
})

test('startup rejects settings.json with partial-zero weights summing to zero and falls back', async () => {
  await withDataDir(async (dataDir) => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(
      `${dataDir}/settings.json`,
      JSON.stringify({ 'weights.static': 0, 'weights.reliability': 0, 'weights.effectiveness': 0 }),
    )
    const warnings: string[] = []
    const { ctx, registered } = fakeCtx()
    ctx.logger = () => ({ warn: (m: string) => warnings.push(m), info: () => {} })
    // Profile sets efficiency to 0, so combined with saved settings total weight is 0.
    apply(ctx, {
      enabled: true,
      dataDir,
      weights: { static: 30, reliability: 25, effectiveness: 30, efficiency: 0 },
    })
    assert.ok(
      warnings.some((w) => w.includes('weights.total')),
      'expected startup warning for weights.total',
    )
    const settingsRoute = registered.routes.find(
      (item) => item.kind === 'exact' && item.path === '/skill-eval/settings',
    )
    const g = fakeHttp('GET', '/skill-eval/settings')
    const pg = settingsRoute.handler(g.req, g.res)
    g.flush()
    await pg
    const payload = JSON.parse(g.res.body)
    const total =
      payload.values['weights.static'] +
      payload.values['weights.reliability'] +
      payload.values['weights.effectiveness'] +
      payload.values['weights.efficiency']
    assert.ok(total > 0, 'effective weights must remain positive after rejecting zero-sum saved weights')
  })
})

test('settings API round-trips all fields and applies live effects without restart', async () => {
  await withDataDir(async (dataDir) => {
    const handlers = new Map<string, Fn[]>()
    const { ctx, registered } = fakeCtx()
    ctx.on = (event: string, fn: Fn) => {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    }
    const emit = (event: string, ...args: Fake[]) => {
      for (const fn of handlers.get(event) ?? []) fn(...args, () => undefined)
    }
    apply(ctx, { enabled: true, dataDir })
    const settingsRoute = registered.routes.find(
      (item) => item.kind === 'exact' && item.path === '/skill-eval/settings',
    )
    const dataRoute = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/data')
    assert.ok(settingsRoute && dataRoute)

    const postSettings = async (body: Record<string, unknown>) => {
      const h = fakeHttp('POST', '/skill-eval/settings', JSON.stringify(body))
      const p = settingsRoute.handler(h.req, h.res)
      h.flush()
      await p
      return { status: h.res.statusCode, json: JSON.parse(h.res.body) }
    }
    const getSettings = async () => {
      const h = fakeHttp('GET', '/skill-eval/settings')
      const p = settingsRoute.handler(h.req, h.res)
      h.flush()
      await p
      return JSON.parse(h.res.body)
    }
    const getData = async () => {
      const h = fakeHttp('GET', '/skill-eval/data')
      const p = dataRoute.handler(h.req, h.res)
      h.flush()
      await p
      return JSON.parse(h.res.body)
    }

    const fullUpdate = {
      'weights.static': 20,
      'weights.reliability': 30,
      'weights.effectiveness': 35,
      'weights.efficiency': 15,
      'thresholds.excellent': 92,
      'thresholds.good': 82,
      'thresholds.pass': 68,
      minSamples: 5,
      windowToolCalls: 2,
      windowTtlMs: 120000,
      maxAdvice: 4,
      ciResamples: 0,
      tokenBudgetPerLoad: 12000,
      cacheReadWeight: 0.25,
      pruneMinLoads: 8,
      pruneMaxScore: 55,
      editBudgetMax: 5,
      editBudgetMin: 2,
      editBudgetHorizon: 8,
      noveltyWindow: 3,
      mcpErrorRatePercent: 15,
      mcpToolErrorRatePercent: 25,
      mcpP95Ms: 2500,
      mcpToolP95Ms: 4000,
      adviceNoiseFloor: false,
      redactCorrections: true,
      countTokens: false,
      promptHint: false,
      reportOnTurnEnd: false,
      turnReports: false,
      turnReportsKeep: 3,
    }
    const saved = await postSettings(fullUpdate)
    assert.equal(saved.status, 200)
    assert.equal(saved.json.saved, true)

    // Verify GET round-trip and persisted settings.json.
    const roundTrip = await getSettings()
    const persisted = JSON.parse(await readFile(`${dataDir}/settings.json`, 'utf8'))
    for (const [k, v] of Object.entries(fullUpdate)) {
      assert.equal(roundTrip.values[k], v, `GET settings round-trip mismatch for ${k}`)
      assert.equal(persisted[k], v, `settings.json mismatch for ${k}`)
    }

    // Live effect: promptHint: false empties systemPrompt section immediately; re-enabling restores it.
    assert.equal(registered.sections[0].text({}), '')
    await postSettings({ promptHint: true })
    assert.ok(registered.sections[0].text({}).length > 0)
    await postSettings({ promptHint: false })

    // Live effect: ciResamples: 0 and thresholds/weights reflected in /skill-eval/data.
    const report = await getData()
    assert.equal(report.scoring.resamples, 0)
    assert.deepEqual(report.scoring.thresholds, { excellent: 92, good: 82, pass: 68 })
    assert.deepEqual(report.scoring.weights, { static: 0.2, reliability: 0.3, effectiveness: 0.35, efficiency: 0.15 })

    // Live effect: windowToolCalls: 2 caps follow-up tools, countTokens: false suppresses tokens.
    const agent = { id: 'sess-live-cfg', session: { header: { origin: 'user' } } }
    emit(
      'tools/result',
      { agent, name: 'skill', callId: 'c1', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    emit('agent/request-usage', { agent, usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 } })
    for (const idx of [1, 2, 3]) {
      emit(
        'tools/result',
        { agent, name: 'bash', callId: `t${idx}`, arguments: {} },
        { isError: false, content: [{ type: 'text', text: 'ok' }] },
      )
    }
    emit('agent/turn-stopping', { agent, turn: 1 })
    await new Promise((r) => setTimeout(r, 120))
    const events = (await readFile(`${dataDir}/events.jsonl`, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    const win = events.filter((r) => r.t === 'window').at(-1)
    assert.equal(win?.toolCalls, 2, 'windowToolCalls=2 must cap open window immediately')
    assert.deepEqual(
      win?.tokens,
      { input: 0, output: 0, cacheRead: 0, calls: 0 },
      'countTokens=false must suppress token attribution immediately',
    )

    // Live effect: reportOnTurnEnd: false and turnReports: false suppress snapshot files.
    const { access, readdir } = await import('node:fs/promises')
    await assert.rejects(access(`${dataDir}/reports/latest.json`))
    await assert.rejects(access(`${dataDir}/reports/turns`))

    // Live effect: re-enabling turnReports with turnReportsKeep: 1 prunes older turn boards without restart.
    await postSettings({ reportOnTurnEnd: true, turnReports: true, turnReportsKeep: 1 })
    const waitTurnFiles = async (match: (files: string[]) => boolean, label: string) => {
      const deadline = Date.now() + 3500
      while (Date.now() < deadline) {
        try {
          const files = (await readdir(`${dataDir}/reports/turns`)).filter((f) => f.endsWith('.json'))
          if (match(files)) return files
        } catch {
          // directory not created yet
        }
        await new Promise((r) => setTimeout(r, 80))
      }
      throw new Error(`timed out waiting for ${label}`)
    }
    emit('agent/pre-step', { agent, turn: 2, step: 1, messages: [] })
    emit(
      'tools/result',
      { agent, name: 'skill', callId: 'c-keep-1', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    emit('agent/turn-stopping', { agent, turn: 2 })
    await waitTurnFiles((files) => files.some((f) => f.includes('sess-live-cfg-t2')), 'first turn board')

    const agent2 = { id: 'sess-live-cfg-2', session: { header: { origin: 'user' } } }
    emit('agent/pre-step', { agent: agent2, turn: 1, step: 1, messages: [] })
    emit(
      'tools/result',
      { agent: agent2, name: 'skill', callId: 'c-keep-2', arguments: { name: 'pdf-tools' } },
      { isError: false, content: [{ type: 'text', text: '# pdf-tools' }] },
    )
    emit('agent/turn-stopping', { agent: agent2, turn: 1 })
    const turnFiles = await waitTurnFiles(
      (files) => files.some((f) => f.includes('sess-live-cfg-2-t1')),
      'second turn board',
    )
    assert.equal(turnFiles.length, 1, `expected turnReportsKeep=1 to prune older boards, got ${turnFiles.join(', ')}`)
  })
})

test('/skill-eval/config HTML form POST saves valid settings and rejects invalid ones with 400', async () => {
  await withDataDir(async (dataDir) => {
    const { ctx, registered } = fakeCtx()
    apply(ctx, { enabled: true, dataDir })
    const configRoute = registered.routes.find((item) => item.kind === 'exact' && item.path === '/skill-eval/config')
    assert.ok(configRoute)

    const ok = fakeHttp(
      'POST',
      '/skill-eval/config',
      '__full_form=1&minSamples=7&maxAdvice=5&promptHint=on&countTokens=on',
      { 'content-type': 'application/x-www-form-urlencoded' },
    )
    const pOk = configRoute.handler(ok.req, ok.res)
    ok.flush()
    await pOk
    assert.equal(ok.res.statusCode, 200)
    const saved = JSON.parse(await readFile(`${dataDir}/settings.json`, 'utf8'))
    assert.equal(saved.minSamples, 7)
    assert.equal(saved.maxAdvice, 5)
    assert.equal(saved.promptHint, true)
    assert.equal(saved.reportOnTurnEnd, false, 'unchecked checkbox in full form must persist as false')

    const bad = fakeHttp(
      'POST',
      '/skill-eval/config',
      'thresholds.excellent=60&thresholds.good=80&thresholds.pass=70',
      { 'content-type': 'application/x-www-form-urlencoded' },
    )
    const pBad = configRoute.handler(bad.req, bad.res)
    bad.flush()
    await pBad
    assert.equal(bad.res.statusCode, 400)
    assert.match(bad.res.body, /thresholds\.order/)
    const unchanged = JSON.parse(await readFile(`${dataDir}/settings.json`, 'utf8'))
    assert.equal(unchanged.minSamples, 7, 'invalid form POST must not corrupt saved settings')
  })
})

test('separate apply() calls keep isolated per-instance diagnostics', async () => {
  await withDataDir(async (dirA) => {
    await withDataDir(async (dirB) => {
      const a = fakeCtx()
      const b = fakeCtx()
      apply(a.ctx, { enabled: true, dataDir: dirA, webDashboard: true, registerReviewTool: true })
      apply(b.ctx, { enabled: true, dataDir: dirB, webDashboard: false, registerReviewTool: false })

      const toolA = a.registered.tools.find((t) => t.name === 'skill_eval_report')
      const toolB = b.registered.tools.find((t) => t.name === 'skill_eval_report')
      assert.ok(toolA && toolB)

      const devA = JSON.parse(await toolA.execute({ view: 'dev', format: 'json' }))
      const devB = JSON.parse(await toolB.execute({ view: 'dev', format: 'json' }))

      assert.equal(devA.settingsFile, path.join(dirA, 'settings.json'))
      assert.equal(devB.settingsFile, path.join(dirB, 'settings.json'))
      assert.ok(devA.routes.length > 0, 'instance A should report its own registered routes')
      assert.equal(devB.routes.length, 0, 'instance B (webDashboard:false) must not inherit instance A routes')
      assert.ok(devA.tools.includes('skill_eval_review'))
      assert.equal(devB.tools.includes('skill_eval_review'), false, 'instance B must not inherit instance A tools')
    })
  })
})
