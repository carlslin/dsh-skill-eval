import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dashboardBase, expectedVersion, httpGet, parseCliArgs, resolveBaseUrl } from '../src/scripts/lib.mts'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function runNode(script: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', path.join(root, script), ...args], {
      cwd: root,
      env: { ...process.env, DSH_WEB_URL: '', DSH_WEB_TOKEN: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

const REPORT = {
  generatedAt: '2026-11-14T12:00:00.000Z',
  dataDir: '/tmp/placeholder',
  totals: { invocations: 1, skills: 1, closed: 1, open: 0, storeError: null },
  scoring: {
    weights: { static: 0.3, reliability: 0.25, effectiveness: 0.3, efficiency: 0.15 },
    weightsPercent: { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 },
    thresholds: { excellent: 90, good: 80, pass: 70 },
    minSamples: 3,
  },
  ranking: { significant: true, note: null, ties: [] },
  mcpServers: [],
  runs: [],
  turnLoads: [],
  edits: [],
  validity: {},
  skills: [
    {
      skill: 'a',
      score: { total: 80, ci: { low: 70, high: 90, resamples: 200 }, grade: 'B', dimensions: {} },
      stats: { tokensPerLoad: 1200 },
    },
  ],
}

async function makeDataDir(valid: boolean): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-cli-data-'))
  if (!valid) return dir
  await mkdir(path.join(dir, 'reports', 'turns'), { recursive: true })
  await writeFile(path.join(dir, 'events.jsonl'), JSON.stringify({ t: 'skill' }) + '\n')
  await writeFile(path.join(dir, 'reports', 'latest.md'), '## Skill execution report\n')
  await writeFile(path.join(dir, 'reports', 'latest.json'), JSON.stringify(REPORT))
  return dir
}

function waitClose(server: http.Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()))
}

test('flags consume their values instead of leaking into the base URL', () => {
  assert.deepEqual(parseCliArgs(['--data-dir', '/tmp/d']), { baseArg: null, values: { '--data-dir': '/tmp/d' } })
  assert.deepEqual(parseCliArgs(['http://127.0.0.1:1', '--data-dir', '/tmp/d']), {
    baseArg: 'http://127.0.0.1:1',
    values: { '--data-dir': '/tmp/d' },
  })
  assert.deepEqual(parseCliArgs(['--data-dir=/tmp/d', 'http://h']), {
    baseArg: 'http://h',
    values: { '--data-dir': '/tmp/d' },
  })
  assert.deepEqual(parseCliArgs(['--release', '--data-dir', '/x']), { baseArg: null, values: { '--data-dir': '/x' } })
})

test('base URL precedence: argument, DSH_WEB_URL, relay bridge', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-'))
  const saved = { DSH_HOME: process.env.DSH_HOME, DSH_WEB_URL: process.env.DSH_WEB_URL }
  try {
    await writeFile(
      path.join(home, 'remote-web-ui-relay-bridge.json'),
      JSON.stringify({ upstream: 'http://127.0.0.1:7777' }),
    )
    process.env.DSH_HOME = home
    delete process.env.DSH_WEB_URL
    assert.deepEqual(await resolveBaseUrl(), { baseUrl: 'http://127.0.0.1:7777', source: 'relay-bridge' })
    process.env.DSH_WEB_URL = 'http://127.0.0.1:8888/'
    assert.deepEqual(await resolveBaseUrl(), { baseUrl: 'http://127.0.0.1:8888', source: 'DSH_WEB_URL' })
    assert.deepEqual(await resolveBaseUrl('http://127.0.0.1:9999'), {
      baseUrl: 'http://127.0.0.1:9999',
      source: 'argument',
    })
  } finally {
    if (saved.DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.DSH_HOME
    if (saved.DSH_WEB_URL === undefined) delete process.env.DSH_WEB_URL
    else process.env.DSH_WEB_URL = saved.DSH_WEB_URL
    await rm(home, { recursive: true, force: true })
  }
})

test('dashboard base and expected version follow their environment overrides', () => {
  const saved = { base: process.env.DSH_SKILL_EVAL_BASE, version: process.env.DSH_SKILL_EVAL_VERSION }
  try {
    delete process.env.DSH_SKILL_EVAL_BASE
    assert.equal(dashboardBase(), '/skill-eval')
    process.env.DSH_SKILL_EVAL_BASE = '/metrics/'
    assert.equal(dashboardBase(), '/metrics')
    delete process.env.DSH_SKILL_EVAL_VERSION
    assert.equal(expectedVersion('1.2.3'), '1.2.3')
    process.env.DSH_SKILL_EVAL_VERSION = '9.9.9'
    assert.equal(expectedVersion('1.2.3'), '9.9.9')
  } finally {
    if (saved.base === undefined) delete process.env.DSH_SKILL_EVAL_BASE
    else process.env.DSH_SKILL_EVAL_BASE = saved.base
    if (saved.version === undefined) delete process.env.DSH_SKILL_EVAL_VERSION
    else process.env.DSH_SKILL_EVAL_VERSION = saved.version
  }
})

test('httpGet asserts status and content type with the URL in the error', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    if (req.url === '/missing') {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  const base = `http://127.0.0.1:${port}`
  try {
    assert.deepEqual(await httpGet(base, '/json', { expectType: 'application/json' }), {
      body: '{"ok":true}',
      type: 'application/json',
    })
    await assert.rejects(httpGet(base, '/page', { expectType: 'application/json' }), /expected application\/json/)
    await assert.rejects(httpGet(base, '/missing', { expectType: 'application/json' }), /HTTP 404/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('httpGet performs the ?token= handshake under the base path prefix', async () => {
  let handshake = false
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/dsh/' && url.searchParams.get('token') === 'abc') {
      handshake = true
      res.writeHead(303, { 'set-cookie': 'dsh_sess=ok; Path=/; HttpOnly', location: '/dsh/' })
      res.end()
      return
    }
    if (url.pathname === '/dsh/skill-eval/data' && String(req.headers.cookie || '').includes('dsh_sess=ok')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  try {
    const { body } = await httpGet(`http://127.0.0.1:${port}/dsh?token=abc`, '/skill-eval/data', {
      expectType: 'application/json',
    })
    assert.equal(body, '{"ok":true}')
    assert.equal(handshake, true)
  } finally {
    await waitClose(server)
  }
})

test('httpGet redacts ?token= from malformed-URL fetch errors', async () => {
  await assert.rejects(httpGet('http://bad host/?token=SECRET123', '/skill-eval/data'), (error: Error) => {
    assert.doesNotMatch(error.message, /SECRET123/)
    assert.match(error.message, /token=/)
    return true
  })
})

test('accept CLI honors dashboard base and version overrides on data routes', async () => {
  const hits: string[] = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    hits.push(url.pathname)
    if (url.pathname.endsWith('/data') || url.pathname.includes('/data/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(REPORT))
      return
    }
    if (url.pathname.includes('/settings')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fields: [{ key: 'weights.static' }], values: { 'weights.static': 0.3 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<input name="weights.static"><input name="minSamples"><input name="adviceNoiseFloor">')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  const dataDir = await makeDataDir(true)
  try {
    const result = await runNode('src/scripts/accept.mts', [`http://127.0.0.1:${port}`, '--data-dir', dataDir], {
      DSH_HOME: home,
      DSH_SKILL_EVAL_BASE: '/metrics',
      DSH_SKILL_EVAL_VERSION: '9.9.9',
    })
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok(hits.includes('/metrics/data'), hits.join(' '))
    assert.ok(hits.includes('/metrics/data/9.9.9'), hits.join(' '))
    assert.equal(
      hits.some((hit) => hit.startsWith('/skill-eval/')),
      false,
      hits.join(' '),
    )
  } finally {
    await waitClose(server)
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('accept CLI reports malformed JSON as a response failure, not unreachable', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname.endsWith('/data') || url.pathname.includes('/data/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{bad')
      return
    }
    if (url.pathname.includes('/settings')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fields: [{ key: 'weights.static' }], values: { 'weights.static': 0.3 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<input name="weights.static"><input name="minSamples"><input name="adviceNoiseFloor">')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  const dataDir = await makeDataDir(true)
  try {
    const result = await runNode('src/scripts/accept.mts', [`http://127.0.0.1:${port}`, '--data-dir', dataDir], {
      DSH_HOME: home,
    })
    assert.notEqual(result.code, 0)
    assert.match(result.stdout, /report-fetch/)
    assert.doesNotMatch(result.stdout, /report-fetch.*unreachable/i)
    assert.doesNotMatch(result.stdout, /UNREACHABLE/)
    assert.doesNotMatch(result.stdout, /predates the versioned alias/)
  } finally {
    await waitClose(server)
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('accept CLI fails for an explicit existing-but-empty data dir', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname.endsWith('/data') || url.pathname.includes('/data/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(REPORT))
      return
    }
    if (url.pathname.includes('/settings')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fields: [{ key: 'weights.static' }], values: { 'weights.static': 0.3 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<input name="weights.static"><input name="minSamples"><input name="adviceNoiseFloor">')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  const dataDir = await makeDataDir(false)
  try {
    const result = await runNode('src/scripts/accept.mts', [`http://127.0.0.1:${port}`, '--data-dir', dataDir], {
      DSH_HOME: home,
    })
    assert.notEqual(result.code, 0)
    assert.match(result.stdout, /\[FAIL\] files/)
    assert.match(result.stdout, /explicit data directory|no skill-eval data/i)
  } finally {
    await waitClose(server)
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('accept CLI preserves the UNREACHABLE hint when file checks also fail', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  try {
    const result = await runNode('src/scripts/accept.mts', ['http://127.0.0.1:1'], { DSH_HOME: home })
    assert.notEqual(result.code, 0)
    assert.match(result.stdout, /UNREACHABLE/)
    assert.match(result.stdout, /DSH_WEB_URL/)
    assert.doesNotMatch(result.stdout, /predates the versioned alias/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('verify-live CLI classifies unreachable hosts and redacts malformed-URL tokens', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  try {
    const dead = await runNode('src/scripts/verify-live.mts', ['http://127.0.0.1:1'], { DSH_HOME: home })
    assert.notEqual(dead.code, 0)
    assert.match(dead.stdout, /UNREACHABLE/)
    assert.doesNotMatch(dead.stdout, /restart DeepSeek Harness/)

    const leak = await runNode('src/scripts/verify-live.mts', ['http://bad host/?token=SECRET123'], {
      DSH_HOME: home,
    })
    assert.notEqual(leak.code, 0)
    assert.match(leak.stdout, /versioned-json/)
    assert.doesNotMatch(leak.stdout + leak.stderr, /SECRET123/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('verify-live report-contract compares route shape, not only invocation counts', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sev-cli-vdata-'))
  await mkdir(path.join(dataDir, 'reports', 'turns'), { recursive: true })
  const NEW = { ...REPORT, dataDir }
  const OLD = {
    dataDir,
    totals: { invocations: 1 },
    scoring: REPORT.scoring,
    skills: [{ skill: 'a', score: { total: 60, ci: { low: 50, high: 70 }, grade: 'D', dimensions: {} } }],
  }
  await writeFile(path.join(dataDir, 'reports', 'latest.json'), JSON.stringify(NEW))
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/skill-eval/data/1.30.2') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(NEW))
      return
    }
    if (url.pathname === '/skill-eval/data') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(OLD))
      return
    }
    if (url.pathname === '/skill-eval/settings/1.30.2') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ fields: [{ key: 'weights.static' }], values: { 'weights.static': 30 } }))
      return
    }
    if (url.pathname === '/skill-eval/board/1.30.2') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html>Next steps What the evidence supports Screened edits config</html>')
      return
    }
    if (url.pathname === '/skill-eval/board/1.30.2/config') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(
        '<input name="weights.static"><input name="thresholds.excellent"><input name="tokenBudgetPerLoad"><input name="adviceNoiseFloor">',
      )
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as import('node:net').AddressInfo
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  try {
    const result = await runNode('src/scripts/verify-live.mts', [`http://127.0.0.1:${port}`], { DSH_HOME: home })
    assert.notEqual(result.code, 0, result.stdout)
    assert.match(result.stdout, /\[FAIL\] report-contract/)
    assert.doesNotMatch(result.stdout, /PASS — the running host/)
  } finally {
    await waitClose(server)
    await rm(home, { recursive: true, force: true })
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('trigger CLI flushes large JSON output before exiting', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-cli-trigger-'))
  const catalog = path.join(dir, 'catalog.json')
  const cases = path.join(dir, 'cases.json')
  const skills = Array.from({ length: 1200 }, (_, index) => ({
    name: 'skill-' + index,
    description: 'Use when handling topic' + index + ' ' + 'x'.repeat(400),
  }))
  await writeFile(catalog, JSON.stringify(skills))
  await writeFile(cases, JSON.stringify([{ prompt: 'no-match-zzz', expect: null }]))
  try {
    const result = await runNode('src/scripts/trigger.mts', [
      '--cases',
      cases,
      '--catalog',
      catalog,
      '--format',
      'json',
    ])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(result.stdout.length > 65536, 'stdout was truncated to ' + result.stdout.length)
    const parsed = JSON.parse(result.stdout)
    assert.equal(parsed.results.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('trigger CLI escapes pipes and newlines in every markdown table cell', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-cli-trigger-md-'))
  const catalog = path.join(dir, 'catalog.json')
  const cases = path.join(dir, 'cases.json')
  await writeFile(catalog, JSON.stringify([{ name: 'alpha', description: 'Use when handling widget requests.' }]))
  await writeFile(
    cases,
    JSON.stringify([
      { prompt: 'widget\nsecond line', expect: 'alpha' },
      { prompt: 'widget', expect: 'a | b' },
    ]),
  )
  try {
    const result = await runNode('src/scripts/trigger.mts', [
      '--cases',
      cases,
      '--catalog',
      catalog,
      '--format',
      'markdown',
    ])
    assert.notEqual(result.code, 0)
    assert.match(result.stdout, /widget<br>second line/)
    assert.match(result.stdout, /a \\\| b/)
    const tableRows = result.stdout.split('\n').filter((line) => line.startsWith('|'))
    assert.equal(tableRows.length, 4, result.stdout)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('trigger CLI rejects missing flag values and invalid formats', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-cli-trigger-args-'))
  const cases = path.join(dir, 'cases.json')
  await writeFile(cases, JSON.stringify([{ prompt: 'no-match-zzz', expect: null }]))
  try {
    const missing = await runNode('src/scripts/trigger.mts', ['--cases', cases, '--catalog'])
    assert.notEqual(missing.code, 0)
    assert.match(missing.stderr + missing.stdout, /--catalog.*requires a value/i)

    const format = await runNode('src/scripts/trigger.mts', ['--cases', cases, '--format', 'xml'])
    assert.notEqual(format.code, 0)
    assert.match(format.stderr + format.stdout, /--format|format/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseCliArgs rejects flags with missing values instead of falling back', () => {
  assert.throws(() => parseCliArgs(['--data-dir']), /--data-dir.*value/i)
  assert.throws(() => parseCliArgs(['http://h', '--data-dir']), /--data-dir.*value/i)
  assert.throws(() => parseCliArgs(['--data-dir', '--release']), /--data-dir.*value/i)
  assert.throws(() => parseCliArgs(['--data-dir=']), /--data-dir.*value/i)
  assert.throws(() => parseCliArgs(['--catalog'], ['--catalog']), /--catalog.*value/i)
  assert.throws(() => parseCliArgs(['--out'], ['--out']), /--out.*value/i)
  assert.throws(() => parseCliArgs(['--url'], ['--url']), /--url.*value/i)
})

test('accept CLI rejects a trailing --data-dir without a value', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
  try {
    const result = await runNode('src/scripts/accept.mts', ['http://127.0.0.1:1', '--data-dir'], { DSH_HOME: home })
    assert.notEqual(result.code, 0)
    assert.match(result.stderr + result.stdout, /--data-dir.*requires a value/i)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('cookie cache is scoped by origin, base path, token, and cookie attributes', async () => {
  // Two base paths on one origin with different tokens must not share cookies.
  let alphaHandshakes = 0
  let betaHandshakes = 0
  const twoPaths = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/alpha/' && url.searchParams.get('token') === 'ta') {
      alphaHandshakes += 1
      res.writeHead(303, { 'set-cookie': 'alpha=1; Path=/alpha; HttpOnly', location: '/alpha/' })
      res.end()
      return
    }
    if (url.pathname === '/beta/' && url.searchParams.get('token') === 'tb') {
      betaHandshakes += 1
      res.writeHead(303, { 'set-cookie': 'beta=1; Path=/beta; HttpOnly', location: '/beta/' })
      res.end()
      return
    }
    const cookie = String(req.headers.cookie || '')
    if (url.pathname === '/alpha/skill-eval/data' && cookie.includes('alpha=1')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    if (url.pathname === '/beta/skill-eval/data' && cookie.includes('beta=1')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise<void>((resolve) => twoPaths.listen(0, '127.0.0.1', resolve))
  const pathsPort = (twoPaths.address() as import('node:net').AddressInfo).port
  try {
    await httpGet(`http://127.0.0.1:${pathsPort}/alpha?token=ta`, '/skill-eval/data', {
      expectType: 'application/json',
    })
    await httpGet(`http://127.0.0.1:${pathsPort}/beta?token=tb`, '/skill-eval/data', {
      expectType: 'application/json',
    })
    assert.equal(alphaHandshakes, 1)
    assert.equal(betaHandshakes, 1)
  } finally {
    await waitClose(twoPaths)
  }

  // Same origin and path with a different token must perform its own handshake.
  let oneHandshakes = 0
  let twoHandshakes = 0
  const tokens = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === 'one') {
      oneHandshakes += 1
      res.writeHead(303, { 'set-cookie': 'sess=one; Path=/; HttpOnly', location: '/' })
      res.end()
      return
    }
    if (url.pathname === '/' && url.searchParams.get('token') === 'two') {
      twoHandshakes += 1
      res.writeHead(303, { 'set-cookie': 'sess=two; Path=/; HttpOnly', location: '/' })
      res.end()
      return
    }
    if (url.pathname === '/data') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(String(req.headers.cookie || ''))
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise<void>((resolve) => tokens.listen(0, '127.0.0.1', resolve))
  const tokenPort = (tokens.address() as import('node:net').AddressInfo).port
  try {
    const first = await httpGet(`http://127.0.0.1:${tokenPort}?token=one`, '/data')
    assert.match(first.body, /sess=one/)
    const second = await httpGet(`http://127.0.0.1:${tokenPort}?token=two`, '/data')
    assert.match(second.body, /sess=two/)
    assert.equal(oneHandshakes, 1)
    assert.equal(twoHandshakes, 1)
  } finally {
    await waitClose(tokens)
  }

  // Path, Secure, and expired cookies are filtered before the request.
  const attrs = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === 'attrs') {
      res.setHeader('set-cookie', [
        'scoped=1; Path=/only; HttpOnly',
        'sec=1; Path=/; Secure; HttpOnly',
        'gone=1; Path=/; Max-Age=0',
      ])
      res.writeHead(303, { location: '/' })
      res.end()
      return
    }
    const cookie = String(req.headers.cookie || '')
    if (url.pathname === '/only/data') {
      if (cookie.includes('scoped=1') && !cookie.includes('sec=') && !cookie.includes('gone=')) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('bad cookie: ' + cookie)
      return
    }
    if (url.pathname === '/other/data') {
      if (!cookie.includes('scoped=') && !cookie.includes('sec=') && !cookie.includes('gone=')) {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('leaked cookie: ' + cookie)
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise<void>((resolve) => attrs.listen(0, '127.0.0.1', resolve))
  const attrsPort = (attrs.address() as import('node:net').AddressInfo).port
  try {
    const scoped = await httpGet(`http://127.0.0.1:${attrsPort}?token=attrs`, '/only/data')
    assert.equal(scoped.body, 'ok')
    const other = await httpGet(`http://127.0.0.1:${attrsPort}?token=attrs`, '/other/data')
    assert.equal(other.body, 'ok')
  } finally {
    await waitClose(attrs)
  }
})

test('verify-live rejects corrupt or stale snapshots, including an empty report', async () => {
  const EMPTY = {
    ...REPORT,
    dataDir: '__DATA_DIR__',
    skills: [],
    runs: [],
    totals: { invocations: 0, skills: 0, closed: 0, open: 0, storeError: null },
  }
  const scenarios = [
    { name: 'corrupt JSON', report: EMPTY, snapshot: '{bad' },
    {
      name: 'old snapshot generation',
      report: EMPTY,
      snapshot: JSON.stringify({ skills: [], totals: { invocations: 0 } }),
    },
    {
      name: 'stale snapshot totals',
      report: { ...REPORT, dataDir: '__DATA_DIR__' },
      snapshot: JSON.stringify({ ...REPORT, dataDir: '__DATA_DIR__', totals: { ...REPORT.totals, invocations: 0 } }),
    },
  ]
  for (const scenario of scenarios) {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'sev-cli-vsnap-'))
    await mkdir(path.join(dataDir, 'reports', 'turns'), { recursive: true })
    const report = JSON.parse(JSON.stringify(scenario.report).replaceAll('__DATA_DIR__', dataDir))
    const snapshot = scenario.snapshot.replaceAll('__DATA_DIR__', dataDir)
    await writeFile(path.join(dataDir, 'reports', 'latest.json'), snapshot)
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.pathname === '/skill-eval/data/1.30.2') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(report))
        return
      }
      if (url.pathname === '/skill-eval/data') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(report))
        return
      }
      if (url.pathname === '/skill-eval/settings/1.30.2') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ fields: [{ key: 'weights.static' }], values: { 'weights.static': 30 } }))
        return
      }
      if (url.pathname === '/skill-eval/board/1.30.2') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<html>Next steps What the evidence supports Screened edits config</html>')
        return
      }
      if (url.pathname === '/skill-eval/board/1.30.2/config') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(
          '<input name="weights.static"><input name="thresholds.excellent"><input name="tokenBudgetPerLoad"><input name="adviceNoiseFloor">',
        )
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as import('node:net').AddressInfo
    const home = await mkdtemp(path.join(tmpdir(), 'sev-cli-home-'))
    try {
      const result = await runNode('src/scripts/verify-live.mts', [`http://127.0.0.1:${port}`], { DSH_HOME: home })
      assert.notEqual(result.code, 0, scenario.name + '\n' + result.stdout)
      assert.match(result.stdout, /\[FAIL\] latest-snapshot/, scenario.name + '\n' + result.stdout)
      assert.doesNotMatch(result.stdout, /\[SKIP\] latest-snapshot/, scenario.name + '\n' + result.stdout)
    } finally {
      await waitClose(server)
      await rm(home, { recursive: true, force: true })
      await rm(dataDir, { recursive: true, force: true })
    }
  }
})

test('parseCliArgs rejects unknown flags instead of consuming the next argument', () => {
  assert.throws(() => parseCliArgs(['--unknown-flag', '/tmp/d']), /unknown flag/i)
})

test('export and trigger reject empty string flag values', async () => {
  const exp = await runNode('src/scripts/export.mts', ['--data-dir', ''])
  assert.notEqual(exp.code, 0)
  assert.match(exp.stderr, /--data-dir requires a value/i)

  const trig = await runNode('src/scripts/trigger.mts', ['--cases', 'cases.json', '--threshold', ''])
  assert.notEqual(trig.code, 0)
  assert.match(trig.stderr, /--threshold requires a value/i)
})

test('trigger rejects a non-existent --data-dir with non-zero exit', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-trig-missing-'))
  try {
    const trig = await runNode('src/scripts/trigger.mts', [
      '--cases',
      'cases.json',
      '--data-dir',
      path.join(home, 'does-not-exist'),
    ])
    assert.notEqual(trig.code, 0)
    assert.match(trig.stderr + trig.stdout, /does not exist|not found|ENOENT|missing/i)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
