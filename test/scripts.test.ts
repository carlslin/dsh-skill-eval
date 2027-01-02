import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const run = promisify(execFile)
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const EXCLUDED = new Set(['.git', 'node_modules', 'src', 'dist', 'test', '.pi'])

/** Copy the package the way npm pack would see it (no sources, no dev dirs). */
async function copyPackage(dir: string) {
  await cp(root, dir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(root, src)
      if (rel === '') return true
      const head = rel.split(path.sep)[0]
      // npm does not pack dot-directories; sockets (e.g. .codegraph) also
      // cannot be copied.
      return !EXCLUDED.has(head) && !head.startsWith('.')
    },
  })
}

async function typescriptFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await typescriptFiles(full)))
    else if (/\.(ts|mts)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('tests import src, and a clone is not documented as installable', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.match(pkg.scripts['build:client'], /^tsc -p tsconfig\.json && node scripts\/build-client\.mjs$/)
  assert.equal(pkg.scripts.test, 'node --experimental-strip-types --test "test/**/*.test.ts"')
  assert.ok(pkg.files.includes('!scripts/build-client.mjs'))
  const offenders: string[] = []
  for (const file of await typescriptFiles(path.join(root, 'test'))) {
    const text = await readFile(file, 'utf8')
    if (/(?:from|import\()\s*['"]\.\.\/(?:lib\/|index\.js|scripts\/)/.test(text)) {
      offenders.push(path.relative(root, file))
    }
  }
  assert.deepEqual(offenders, [])
  const readme = await readFile(path.join(root, 'README.md'), 'utf8')
  const readmeZh = await readFile(path.join(root, 'README.zh.md'), 'utf8')
  assert.match(readme, /npm pack/)
  assert.match(readmeZh, /npm pack/)
  assert.doesNotMatch(readme, /needs no build step/)
  assert.doesNotMatch(readme, /zero-dependency/)
  assert.doesNotMatch(readmeZh, /安装无需构建/)
  assert.doesNotMatch(readmeZh, /零依赖/)
})

test('the packaging doctor exits 0 in a source checkout', async () => {
  const { stdout } = await run(process.execPath, [path.join(root, 'scripts/doctor.mjs')], { cwd: root })
  assert.match(stdout, /^dsh-skill-eval doctor/m)
  assert.match(stdout, /\[PASS\] client-build\s+client\.js matches/)
  assert.match(stdout, /PASS — manifest, patch, client keys and imports agree\./)
})

test('the packaging doctor passes in a packaged install without client/ sources', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-doctor-pack-'))
  try {
    await copyPackage(dir)
    const { stdout } = await run(process.execPath, [path.join(dir, 'scripts/doctor.mjs')], { cwd: dir })
    assert.match(stdout, /\[PASS\] client-build\s+packaged install/)
    assert.match(stdout, /PASS — manifest, patch, client keys and imports agree\./)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the packaging doctor catches a broken package instead of crashing on ENOENT', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-doctor-broken-'))
  try {
    await copyPackage(dir)
    await rm(path.join(dir, 'cordis.patch.yml'))
    await assert.rejects(run(process.execPath, [path.join(dir, 'scripts/doctor.mjs')], { cwd: dir }), (error) => {
      const failure = error as { code?: number; stdout?: string }
      assert.notEqual(failure.code, 0)
      assert.match(String(failure.stdout), /\[FAIL\] bundle-patch/)
      return true
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('httpGet performs ?token= handshake and forwards session cookie', async () => {
  const http = await import('node:http')
  const { httpGet } = await import('../src/scripts/lib.mts')
  let sawCookie = ''
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (reqUrl.searchParams.get('token') === 'secret-tok') {
      res.writeHead(303, { 'set-cookie': 'dsh_sess=abc123; Path=/; HttpOnly', location: '/' })
      res.end()
      return
    }
    sawCookie = String(req.headers.cookie || '')
    if (sawCookie.includes('dsh_sess=abc123')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain' })
    res.end('unauthorized')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    const port = (server.address() as { port: number }).port
    const { body } = await httpGet(`http://127.0.0.1:${port}/?token=secret-tok`, '/skill-eval/data', {
      expectType: 'json',
    })
    assert.equal(body, '{"ok":true}')
    assert.match(sawCookie, /dsh_sess=abc123/)
  } finally {
    server.close()
  }
})

test('doctor requires every shipped bin and its script', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-doctor-bins-'))
  try {
    await mkdir(path.join(dir, 'lib'), { recursive: true })
    await mkdir(path.join(dir, 'scripts'), { recursive: true })
    await mkdir(path.join(dir, 'locale'), { recursive: true })
    await writeFile(path.join(dir, 'index.js'), '')
    await writeFile(
      path.join(dir, 'client.js'),
      "name: 'plugins.bundle.config' key: 'dsh-skill-eval' name: 'sidebar.panellist' name: 'main' '1.0.0'",
    )
    await writeFile(path.join(dir, 'lib', 'x.js'), '')
    await writeFile(path.join(dir, 'cordis.patch.yml'), '- id: skill-eval\n')
    await writeFile(path.join(dir, 'locale', 'en.json'), JSON.stringify({ meta: { title: 't', description: 'd' } }))
    await writeFile(path.join(dir, 'locale', 'zh.json'), JSON.stringify({ meta: { title: 't', description: 'd' } }))
    await writeFile(path.join(dir, 'LICENSE'), 'MIT\n')
    for (const name of ['verify-live.mjs', 'accept.mjs', 'doctor.mjs']) {
      await writeFile(path.join(dir, 'scripts', name), '')
    }
    const doctorSource = await readFile(path.join(root, 'src/scripts/doctor.mts'), 'utf8')
    await writeFile(path.join(dir, 'scripts', 'doctor.mts'), doctorSource)
    const manifest = {
      name: 'dsh-skill-eval',
      version: '1.0.0',
      license: 'MIT',
      exports: { '.': './index.js', './client': './client.js' },
      engines: { dsh: '>=0.2.0' },
      dsh: {
        bundle: { patch: './cordis.patch.yml' },
        client: { platform: 'web' },
      },
      files: [
        'index.js',
        'client.js',
        'lib/**/*.js',
        'cordis.patch.yml',
        'icon.svg',
        'docs/*.md',
        'locale',
        'scripts/*.mjs',
        'README.md',
        'CHANGELOG.md',
        'LICENSE',
      ],
      bin: {
        'dsh-skill-eval-verify': 'scripts/verify-live.mjs',
        'dsh-skill-eval-doctor': 'scripts/doctor.mjs',
        'dsh-skill-eval-accept': 'scripts/accept.mjs',
      } as Record<string, string>,
      scripts: { 'release:check': 'true' },
    }
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
    const runDoctor = () =>
      run(process.execPath, ['--experimental-strip-types', path.join(dir, 'scripts', 'doctor.mts')], { cwd: dir })
    await assert.rejects(runDoctor(), (error: { code?: number; stdout?: string }) => {
      assert.notEqual(error.code, 0)
      assert.match(String(error.stdout), /\[FAIL\] bin-complete/)
      assert.match(String(error.stdout), /dsh-skill-eval-export/)
      assert.match(String(error.stdout), /dsh-skill-eval-trigger/)
      assert.match(String(error.stdout), /dsh-skill-eval-migrate/)
      return true
    })
    manifest.bin['dsh-skill-eval-export'] = 'scripts/export.mjs'
    manifest.bin['dsh-skill-eval-trigger'] = 'scripts/trigger.mjs'
    manifest.bin['dsh-skill-eval-migrate'] = 'scripts/migrate.mjs'
    await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
    await writeFile(path.join(dir, 'scripts', 'export.mjs'), '')
    await writeFile(path.join(dir, 'scripts', 'trigger.mjs'), '')
    await writeFile(path.join(dir, 'scripts', 'migrate.mjs'), '')
    const ok = await runDoctor()
    assert.match(ok.stdout, /\[PASS\] bin-complete/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
