import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dedupeJsonlLines, detectLegacyProfileDataSync, migrateProfileData } from '../src/lib/migrate.ts'
import { handleSkillEvalCommand } from '../src/lib/command.ts'
import { createAnalyzer } from '../src/lib/report.ts'

const run = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-migrate-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('detectLegacyProfileDataSync detects populated default sibling for empty non-default profile', async () => {
  await withTempDir(async (base) => {
    const defaultDir = path.join(base, 'default')
    const desktopDir = path.join(base, 'desktop')
    await mkdir(defaultDir, { recursive: true })
    assert.equal(detectLegacyProfileDataSync(defaultDir), null)
    assert.equal(detectLegacyProfileDataSync(desktopDir), null)

    await writeFile(path.join(defaultDir, 'events.jsonl'), '{"t":"skill","at":1,"skill":"a"}\n')
    const hint = detectLegacyProfileDataSync(desktopDir)
    assert.ok(hint)
    assert.equal(hint.fromProfile, 'default')
    assert.equal(hint.toProfile, 'desktop')
    assert.match(hint.command, /dsh-skill-eval-migrate --from default --to desktop/)

    await mkdir(desktopDir, { recursive: true })
    await writeFile(path.join(desktopDir, 'events.jsonl'), '{"t":"skill","at":2,"skill":"b"}\n')
    assert.equal(detectLegacyProfileDataSync(desktopDir), null)
  })
})

test('dedupeJsonlLines deduplicates canonically and preserves chronological order', () => {
  const src = ['{"t":"skill","at":200,"skill":"a"}', '{"at":100,"skill":"a","t":"skill"}', 'bad json line', '']
  const dst = ['{"t":"skill","at":100,"skill":"a"}', '{"t":"skill","at":300,"skill":"b"}']
  const result = dedupeJsonlLines(src, dst)
  assert.equal(result.sourceCount, 2)
  assert.equal(result.targetCount, 2)
  assert.equal(result.addedFromSource, 1)
  assert.equal(result.duplicatesSkipped, 1)
  assert.equal(result.malformedSkipped, 1)
  const parsed = result.mergedLines.map((line) => JSON.parse(line) as { at: number })
  assert.deepEqual(
    parsed.map((item) => item.at),
    [100, 200, 300],
  )
})

test('migrateProfileData copies cleanly, skips temp files, keeps source untouched, and supports dry-run', async () => {
  await withTempDir(async (base) => {
    const fromDir = path.join(base, 'default')
    const toDir = path.join(base, 'desktop')
    await mkdir(path.join(fromDir, 'reports', 'turns'), { recursive: true })
    await writeFile(
      path.join(fromDir, 'events.jsonl'),
      '{"t":"skill","at":10,"skill":"a"}\n{"t":"skill","at":20,"skill":"b"}\n',
    )
    await writeFile(path.join(fromDir, 'settings.json'), JSON.stringify({ minSamples: 5 }))
    await writeFile(path.join(fromDir, 'reports', 'turns', 's1-t1.json'), '{}')
    await writeFile(path.join(fromDir, 'reports', 'turns', 's1-t1.md'), '# t1')
    await writeFile(path.join(fromDir, 'reports', 'turns', 's1-t1.json.tmp.123'), '')

    const dry = await migrateProfileData({ fromDir, toDir, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.events.added, 2)
    assert.equal(dry.turnsCopied, 2)
    assert.equal(dry.settings, 'copied')
    await assert.rejects(() => access(path.join(toDir, 'events.jsonl')))

    const applied = await migrateProfileData({ fromDir, toDir })
    assert.equal(applied.backupDir, null)
    assert.equal(applied.events.merged, 2)
    assert.equal(applied.settings, 'copied')
    assert.equal(applied.turnsCopied, 2)
    assert.equal((await stat(path.join(toDir, 'events.jsonl'))).mode & 0o777, 0o600)
    await access(path.join(fromDir, 'events.jsonl'))
    await assert.rejects(() => access(path.join(toDir, 'reports', 'turns', 's1-t1.json.tmp.123')))
  })
})

test('migrateProfileData backs up existing target, merges settings, and is idempotent', async () => {
  await withTempDir(async (base) => {
    const fromDir = path.join(base, 'default')
    const toDir = path.join(base, 'desktop')
    await mkdir(fromDir, { recursive: true })
    await mkdir(toDir, { recursive: true })
    await writeFile(
      path.join(fromDir, 'events.jsonl'),
      '{"t":"skill","at":10,"skill":"a"}\n{"t":"skill","at":20,"skill":"b"}\n',
    )
    await writeFile(
      path.join(toDir, 'events.jsonl'),
      '{"t":"skill","at":20,"skill":"b"}\n{"t":"skill","at":30,"skill":"c"}\n',
    )
    await writeFile(path.join(fromDir, 'settings.json'), JSON.stringify({ minSamples: 5, maxAdvice: 4 }))
    await writeFile(path.join(toDir, 'settings.json'), JSON.stringify({ minSamples: 9 }))

    const first = await migrateProfileData({ fromDir, toDir })
    assert.ok(first.backupDir)
    assert.equal(first.events.added, 1)
    assert.equal(first.events.duplicatesSkipped, 1)
    assert.equal(first.events.merged, 3)
    assert.equal(first.settings, 'merged')

    const settings = JSON.parse(await readFile(path.join(toDir, 'settings.json'), 'utf8'))
    assert.equal(settings.minSamples, 9, 'existing target setting wins')
    assert.equal(settings.maxAdvice, 4, 'missing target setting filled from source')

    const second = await migrateProfileData({ fromDir, toDir })
    assert.equal(second.events.added, 0)
    assert.equal(second.events.duplicatesSkipped, 2)
    assert.equal(second.settings, 'skipped')
  })
})

test('migrateProfileData rejects invalid directories', async () => {
  await withTempDir(async (base) => {
    const same = path.join(base, 'same')
    await mkdir(same, { recursive: true })
    await assert.rejects(() => migrateProfileData({ fromDir: same, toDir: same }), /different/)
    await assert.rejects(() => migrateProfileData({ fromDir: '/', toDir: same }), /root/)
    await assert.rejects(() => migrateProfileData({ fromDir: path.join(base, 'missing'), toDir: same }), /not found/)
  })
})

test('migrate CLI supports --home/--from/--to/--dry-run/--json and rejects bad flags', async () => {
  await withTempDir(async (home) => {
    const defaultDir = path.join(home, 'skill-eval', 'default')
    await mkdir(defaultDir, { recursive: true })
    await writeFile(path.join(defaultDir, 'events.jsonl'), '{"t":"skill","at":1,"skill":"x"}\n')
    const { stdout } = await run(process.execPath, [
      '--experimental-strip-types',
      path.join(root, 'src/scripts/migrate.mts'),
      '--home',
      home,
      '--from',
      'default',
      '--to',
      'desktop',
      '--dry-run',
      '--json',
    ])
    const parsed = JSON.parse(stdout)
    assert.equal(parsed.dryRun, true)
    assert.equal(parsed.events.added, 1)

    await assert.rejects(() =>
      run(process.execPath, ['--experimental-strip-types', path.join(root, 'src/scripts/migrate.mts'), '--bogus']),
    )
    await assert.rejects(() =>
      run(process.execPath, ['--experimental-strip-types', path.join(root, 'src/scripts/migrate.mts'), '--to', '']),
    )
  })
})

test('/skill-eval migrate command runs dry-run and real migration and triggers onMigrated', async () => {
  await withTempDir(async (base) => {
    const defaultDir = path.join(base, 'default')
    const desktopDir = path.join(base, 'desktop')
    await mkdir(defaultDir, { recursive: true })
    await writeFile(path.join(defaultDir, 'events.jsonl'), '{"t":"skill","at":1,"skill":"demo"}\n')
    const analyzer = createAnalyzer({ on: () => () => {} }, { dataDir: desktopDir })
    let callbackCount = 0
    const deps = {
      settingsDir: desktopDir,
      settingsKeys: [],
      manifestUrl: () => new URL('../package.json', import.meta.url),
      moduleVersion: '1.30.0',
      diagnostics: {
        routes: [],
        tools: [],
        inspectProvider: false,
        warnings: [],
        settingsFile: null,
        settings: {},
        settingsErrors: [],
      },
      onMigrated: () => {
        callbackCount += 1
      },
    }

    const dry = await handleSkillEvalCommand(analyzer, {}, 'migrate --dry-run', deps)
    assert.equal(dry.kind, 'success')
    assert.match(dry.text, /dry-run/)
    assert.equal(callbackCount, 0)

    const real = await handleSkillEvalCommand(analyzer, {}, 'migrate', deps)
    assert.equal(real.kind, 'success')
    assert.match(real.text, /applied/)
    assert.equal(callbackCount, 1)
    assert.equal((await analyzer.store.readAll()).length, 1)
  })
})
