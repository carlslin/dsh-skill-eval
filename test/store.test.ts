import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventStore, foldSamples, withFileLock } from '../src/lib/store.ts'
import { runsOf, turnLoads } from '../src/lib/runs.ts'

async function withStore<T>(
  fn: (store: EventStore, dir: string) => Promise<T>,
  options: ConstructorParameters<typeof EventStore>[1] = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-store-'))
  try {
    return await fn(new EventStore(dir, options), dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a torn tail is closed before the next append, so the new record survives', async () => {
  await withStore(async (store, _dir) => {
    await store.append({ t: 'skill', skill: 'a' })
    // simulate a crash mid-write: the previous process left a partial line
    await appendFile(store.file, '{"t":"skill","skill":"los', 'utf8')
    await store.append({ t: 'window', windowId: 'w1' })
    const records = await store.readAll()
    assert.equal(records.length, 2)
    assert.deepEqual(
      records.map((record) => record.t),
      ['skill', 'window'],
    )
    const raw = await readFile(store.file, 'utf8')
    const lines = raw.split('\n').filter(Boolean)
    // the damaged fragment stays on its own line and readAll skips it; the
    // repaired record after it must be intact
    assert.doesNotThrow(() => JSON.parse(lines.at(-1) ?? ''))
  })
})

test('the event file keeps a bounded newest suffix instead of growing forever', async () => {
  await withStore(
    async (store) => {
      for (let index = 0; index < 60; index += 1)
        await store.append({ t: 'skill', skill: `s${index}`, pad: 'x'.repeat(40) })
      const raw = await readFile(store.file, 'utf8')
      assert.ok(Buffer.byteLength(raw) <= 600, `file stayed bounded (got ${Buffer.byteLength(raw)} bytes)`)
      assert.ok(raw.endsWith('\n'))
      const records = await store.readAll()
      assert.ok(records.length > 1 && records.length < 60)
      assert.equal(records.at(-1)?.skill, 's59')
      // the kept records are a contiguous newest suffix, oldest first
      assert.deepEqual(
        records.map((record) => record.skill),
        Array.from({ length: records.length }, (_, index) => `s${60 - records.length + index}`),
      )
    },
    { maxBytes: 600 },
  )
})

test('the file never exceeds the cap and stays owner-only after rotation', async () => {
  await withStore(
    async (store) => {
      for (let index = 0; index < 40; index += 1) {
        await store.append({ t: 'step', step: index, pad: 'x'.repeat(120) })
        const info = await stat(store.file)
        assert.ok(info.size <= 1000, `after append ${index}: ${info.size} bytes`)
      }
      assert.equal((await stat(store.file)).mode & 0o777, 0o600)
    },
    { maxBytes: 1000 },
  )
})

test('a rotation always leaves half the cap of headroom, edits included', async () => {
  await withStore(
    async (store) => {
      const stepBytes = (index: number) =>
        Buffer.byteLength(JSON.stringify({ t: 'step', step: index, pad: 'x'.repeat(120) })) + 1
      let previous = 0
      const checkSize = async (index: number) => {
        const info = await stat(store.file)
        if (previous > 0 && info.size < previous) {
          assert.ok(info.size <= 500 + stepBytes(index), `rotation left ${info.size} bytes after append ${index}`)
        }
        previous = info.size
      }
      for (let index = 0; index < 30; index += 1) {
        await store.append({ t: 'edit', skill: 'a', seq: index, pad: 'x'.repeat(55) })
        await checkSize(index)
      }
      for (let index = 0; index < 40; index += 1) {
        await store.append({ t: 'step', step: index, pad: 'x'.repeat(120) })
        await checkSize(index)
      }
      const raw = await readFile(store.file, 'utf8')
      const editLines = raw.split('\n').filter((line) => line.includes('"edit"'))
      const editBytes = editLines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
      assert.ok(editBytes <= 250, `edits kept ${editBytes} bytes`)
      const seqs = (await store.readAll()).filter((r) => r.t === 'edit').map((r) => r.seq)
      assert.ok(seqs.length > 0)
      assert.equal(seqs.at(-1), 29)
      assert.deepEqual(
        seqs,
        Array.from({ length: seqs.length }, (_, index) => 29 - seqs.length + 1 + index),
      )
    },
    { maxBytes: 1000 },
  )
})

test('rotation keeps the edit ledger ahead of the newest suffix', async () => {
  await withStore(
    async (store) => {
      await store.append({ t: 'edit', skill: 'a', verdict: 'accept', at: 1 })
      for (let index = 0; index < 40; index += 1) {
        await store.append({ t: 'step', step: index, pad: 'x'.repeat(120) })
      }
      const records = await store.readAll()
      const edits = records.filter((record) => record.t === 'edit')
      assert.equal(edits.length, 1)
      assert.equal(records[0].t, 'edit')
      const steps = records.slice(1).map((record) => record.step)
      assert.ok(steps.length > 0 && steps.length < 40)
      assert.deepEqual(
        steps,
        Array.from({ length: steps.length }, (_, index) => 40 - steps.length + index),
      )
    },
    { maxBytes: 2000 },
  )
})

test('a single record larger than the cap is still kept', async () => {
  await withStore(
    async (store) => {
      await store.append({ t: 'skill', skill: 'huge', pad: 'x'.repeat(400) })
      const records = await store.readAll()
      assert.deepEqual(
        records.map((record) => record.skill),
        ['huge'],
      )
    },
    { maxBytes: 80 },
  )
})

test('a stale lock file is cleared instead of blocking appends', async () => {
  await withStore(async (store) => {
    const lock = `${store.file}.lock`
    await appendFile(lock, 'x', 'utf8')
    const past = new Date(Date.now() - 60_000)
    await utimes(lock, past, past)
    await store.append({ t: 'skill', skill: 'a' })
    assert.equal((await store.readAll()).at(-1)?.skill, 'a')
    await assert.rejects(stat(lock))
  })
})

test('a stale lock is taken over atomically, so a waiter cannot delete a fresh lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-store-steal-'))
  try {
    const a = new EventStore(dir)
    const b = new EventStore(dir)
    const lock = `${a.file}.lock`
    await appendFile(lock, 'x', 'utf8')
    const past = new Date(Date.now() - 60_000)
    await utimes(lock, past, past)
    // both stores see the same dead lock; exactly one may rename it away
    await Promise.all([a.append({ store: 'a' }), b.append({ store: 'b' })])
    const records = await a.readAll()
    assert.equal(records.length, 2)
    await assert.rejects(stat(lock))
    const leftovers = (await readdir(dir)).filter((name) => name.includes('.stale.'))
    assert.deepEqual(leftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a held lock delays an append until it is released', async () => {
  await withStore(async (store) => {
    const lock = `${store.file}.lock`
    await appendFile(lock, 'x', 'utf8')
    let resolvedAt = 0
    const pending = store.append({ t: 'skill', skill: 'a' }).then(() => {
      resolvedAt = Date.now()
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(resolvedAt, 0, 'append completed while the lock was held')
    const releasedAt = Date.now()
    await rm(lock, { force: true })
    await pending
    assert.ok(resolvedAt >= releasedAt)
    assert.equal((await store.readAll()).at(-1)?.skill, 'a')
    await assert.rejects(stat(lock))
  })
})

test('two stores sharing one directory lose no records', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-store-lock-'))
  try {
    const a = new EventStore(dir, { maxBytes: 3000 })
    const b = new EventStore(dir, { maxBytes: 3000 })
    const appendAll = async (store: EventStore, tag: string) => {
      for (let index = 0; index < 60; index += 1) {
        await store.append({ store: tag, seq: index, pad: 'x'.repeat(60) })
        // yield past the lock poll interval so the other store gets its turn
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    await Promise.all([appendAll(a, 'a'), appendAll(b, 'b')])
    const records = await a.readAll()
    for (const tag of ['a', 'b']) {
      const seqs = records.filter((r) => r.store === tag).map((r) => r.seq)
      assert.ok(seqs.length > 0, `store ${tag} kept records`)
      assert.equal(seqs.at(-1), 59)
      assert.deepEqual(
        seqs,
        Array.from({ length: seqs.length }, (_, index) => 59 - seqs.length + 1 + index),
        `store ${tag} has a gap in its surviving records`,
      )
    }
    await assert.rejects(stat(`${a.file}.lock`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a new data directory is owner-only; an existing one keeps its mode', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'sev-store-mode-'))
  try {
    const existing = path.join(root, 'existing')
    await mkdir(existing)
    await chmod(existing, 0o755)
    await appendFile(path.join(existing, 'events.jsonl'), '{"t":"skill","skill":"old"}\n', { mode: 0o644 })
    const store = new EventStore(existing)
    await store.append({ t: 'skill', skill: 'a' })
    assert.equal((await stat(existing)).mode & 0o777, 0o755)
    assert.equal((await stat(store.file)).mode & 0o777, 0o600)
    const nested = path.join(root, 'nested', 'profile')
    const fresh = new EventStore(nested)
    await fresh.append({ t: 'skill', skill: 'b' })
    assert.equal((await stat(nested)).mode & 0o777, 0o700)
    assert.equal((await stat(fresh.file)).mode & 0o777, 0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('append failures are captured without breaking the queue', async () => {
  await withStore(async (store) => {
    const { mkdir, rm: remove } = await import('node:fs/promises')
    await store.append({ t: 'skill', skill: 'a' })
    // a directory in place of the file makes the next append fail
    await remove(store.file, { force: true })
    await mkdir(store.file)
    await store.append({ t: 'skill', skill: 'b' })
    assert.ok(store.failed, 'failure is recorded')
    await remove(store.file, { recursive: true, force: true })
    await store.append({ t: 'skill', skill: 'c' })
    assert.equal(store.failed, null)
    const records = await store.readAll()
    assert.equal(records.at(-1)?.skill, 'c')
  })
})

test('a failed rotation keeps the error and does not wipe a successful append', async () => {
  await withStore(
    async (store) => {
      const seen: string[] = []
      store.onError = (message) => seen.push(message)
      // Seed a small file, then append a record that overflows the cap so
      // rotation runs after the write. A directory at `${file}.tmp` makes
      // writePrivateAtomic fail (rm without recursive).
      await store.append({ t: 'window', at: 1, windowId: 'w0', skill: 'a', filler: 'x'.repeat(80) })
      const before = (await stat(store.file)).size
      const fsMod = await import('node:fs/promises')
      const origRename = fsMod.default.rename
      let failOnce = true
      fsMod.default.rename = (async (...args: Parameters<typeof origRename>) => {
        if (failOnce && String(args[1]) === store.file) {
          failOnce = false
          throw Object.assign(new Error('injected rename failure'), { code: 'EIO' })
        }
        return origRename(...args)
      }) as typeof origRename
      try {
        await store.append({ t: 'window', at: 99, windowId: 'w-new', skill: 'a', filler: 'y'.repeat(900) })
        assert.ok(store.failed, `rotation failure should stay recorded, got ${store.failed}`)
        assert.ok(seen.length > 0, 'onError must fire for a rotation failure')
        const records = await store.readAll()
        assert.equal(records.at(-1)?.windowId, 'w-new')
        const after = (await stat(store.file)).size
        assert.ok(after > 800, `file should still be over the cap after a failed rotate, got ${after}`)
        assert.ok(after > before, 'the new record must remain on disk')
      } finally {
        fsMod.default.rename = origRename
      }
      await store.append({ t: 'window', at: 100, windowId: 'w-ok', skill: 'a', filler: 'z'.repeat(40) })
      assert.equal(store.failed, null)
    },
    { maxBytes: 800 },
  )
})

test('incremental readAll cache matches fresh reads and survives mutation and truncation', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'a', callId: 'c1', ok: true })
    const first = await store.readAll()
    assert.equal(first.length, 1)
    // Mutating the returned array must not corrupt the cached snapshot.
    first.push({ t: 'fake', at: 999 })
    await store.append({ t: 'skill', at: 2, sessionId: 's', skill: 'a', callId: 'c2', ok: true })
    const second = await store.readAll()
    assert.equal(second.length, 2)
    const fresh = new EventStore(store.dir)
    assert.deepEqual(second, await fresh.readAll())
    // External truncation must invalidate the cache.
    await writeFile(store.file, '', 'utf8')
    assert.deepEqual(await store.readAll(), [])
  })
})

test('readAll cache detects a larger in-place rewrite at the same inode', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'old', callId: 'c1', ok: true })
    const first = await store.readAll()
    assert.equal(first.length, 1)
    const newContent =
      [
        JSON.stringify({
          t: 'skill',
          at: 2,
          sessionId: 's',
          skill: 'new-a',
          callId: 'c2',
          ok: true,
          pad: 'x'.repeat(80),
        }),
        JSON.stringify({ t: 'skill', at: 3, sessionId: 's', skill: 'new-b', callId: 'c3', ok: true }),
      ].join('\n') + '\n'
    await writeFile(store.file, newContent, 'utf8')
    const second = await store.readAll()
    const fresh = await new EventStore(store.dir).readAll()
    assert.deepEqual(second, fresh)
    assert.deepEqual(
      second.map((record) => record.skill),
      ['new-a', 'new-b'],
    )
  })
})

test('readAll cache detects a same-size in-place rewrite via metadata change', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'old', callId: 'c1', ok: true })
    await store.readAll()
    const original = await readFile(store.file, 'utf8')
    const replacement = original.replace('"old"', '"new"')
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(original))
    await new Promise((resolve) => setTimeout(resolve, 10))
    await writeFile(store.file, replacement, 'utf8')
    const second = await store.readAll()
    assert.equal(second[0]?.skill, 'new')
  })
})

test('readAll reuses parsed records after this store appends without reparsing the file', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'old', callId: 'c1', ok: true })
    const first = await store.readAll()
    assert.equal(first.length, 1)
    const cachedRecord = first[0]
    await store.append({ t: 'skill', at: 2, sessionId: 's', skill: 'newer', callId: 'c2', ok: true })
    let parses = 0
    const json = JSON as unknown as { parse: typeof JSON.parse }
    const originalParse = json.parse
    json.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parses += 1
      return originalParse(...args)
    }) as typeof JSON.parse
    try {
      const second = await store.readAll()
      assert.equal(second.length, 2)
      assert.equal(second[0], cachedRecord, 'existing parsed record is reused')
      assert.equal(second[1]?.skill, 'newer')
      assert.equal(parses, 0, 'reading after an own append does not reparse the file')
    } finally {
      json.parse = originalParse
    }
  })
})

test('readAll keeps the append fast path safe after a torn external tail', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'a', callId: 'c1', ok: true })
    assert.equal((await store.readAll()).length, 1)
    await appendFile(store.file, '{"t":"skill","skill":"torn', 'utf8')
    await store.append({ t: 'skill', at: 2, sessionId: 's', skill: 'b', callId: 'c2', ok: true })
    const records = await store.readAll()
    const fresh = await new EventStore(store.dir).readAll()
    assert.deepEqual(records, fresh)
    assert.deepEqual(
      records.map((record) => record.skill),
      ['a', 'b'],
    )
  })
})

test('foldSamples excludes loads older than the latest append-only reset marker', () => {
  const folded = foldSamples([
    { t: 'skill', at: 100, sessionId: 's', skill: 'alpha', callId: 'c1', ok: true },
    { t: 'reset', at: 200, skill: 'alpha' },
    { t: 'skill', at: 300, sessionId: 's', skill: 'alpha', callId: 'c2', ok: true },
    { t: 'skill', at: 150, sessionId: 's', skill: 'beta', callId: 'c3', ok: true },
  ])
  const alpha = folded.find((item) => item.skill === 'alpha')
  const beta = folded.find((item) => item.skill === 'beta')
  assert.equal(alpha?.samples.length, 1)
  assert.equal(alpha?.samples[0].at, 300)
  assert.equal(beta?.samples.length, 1)
})

test('foldSamples uses append order for reset markers at the same millisecond', () => {
  const folded = foldSamples([
    { t: 'skill', at: 100, sessionId: 's', skill: 'alpha', callId: 'c1', ok: true },
    { t: 'reset', at: 100, skill: 'alpha' },
    { t: 'skill', at: 100, sessionId: 's', skill: 'alpha', callId: 'c2', ok: true },
  ])
  const alpha = folded.find((item) => item.skill === 'alpha')
  assert.equal(alpha?.samples.length, 1)
  assert.equal(alpha?.samples[0].callId, 'c2')

  const olderMarker = foldSamples([
    { t: 'skill', at: 300, sessionId: 's', skill: 'alpha', callId: 'd1', ok: true },
    { t: 'reset', at: 200, skill: 'alpha' },
    { t: 'skill', at: 300, sessionId: 's', skill: 'alpha', callId: 'd2', ok: true },
  ])
  const after = olderMarker.find((item) => item.skill === 'alpha')
  assert.equal(after?.samples.length, 1)
  assert.equal(after?.samples[0].callId, 'd2')
})

test('readAll does not duplicate records when bytes are appended between stat and read', async () => {
  await withStore(async (store) => {
    const lineA = `${JSON.stringify({ t: 'skill', at: 1, sessionId: 's', skill: 'a', callId: 'c1', ok: true })}\n`
    const lineB = `${JSON.stringify({ t: 'skill', at: 2, sessionId: 's', skill: 'a', callId: 'c2', ok: true })}\n`
    await writeFile(store.file, lineA, 'utf8')
    const fsMod = await import('node:fs/promises')
    const origStat = fsMod.default.stat
    let injected = false
    fsMod.default.stat = (async (...args: Parameters<typeof origStat>) => {
      const info = await origStat(...args)
      if (!injected && String(args[0]) === store.file) {
        injected = true
        await fsMod.appendFile(store.file, lineB, 'utf8')
      }
      return info
    }) as typeof origStat
    try {
      const first = await store.readAll()
      const second = await store.readAll()
      assert.equal(second.length, first.length, 'second readAll must not duplicate appended records')
    } finally {
      fsMod.default.stat = origStat
    }
  })
})

test('withFileLock does not delete a replacement lock owned by another holder', async () => {
  await withStore(async (store) => {
    const fsMod = await import('node:fs/promises')
    const lockFile = `${store.file}.lock`
    await withFileLock(lockFile, async () => {
      await fsMod.rm(lockFile, { force: true })
      await writeFile(
        lockFile,
        JSON.stringify({ pid: process.pid, token: 'other-owner', at: Date.now() }) + '\n',
        'utf8',
      )
    })
    const remaining = JSON.parse(await fsMod.readFile(lockFile, 'utf8'))
    assert.equal(remaining.token, 'other-owner', 'releasing original holder must not remove a replacement lockfile')
    await fsMod.rm(lockFile, { force: true })
  })
})

test('readAll detects same-size inode replacement and invalidates cache', async () => {
  await withStore(async (store, dir) => {
    const fsMod = await import('node:fs/promises')
    const line1 = `${JSON.stringify({ t: 'skill', at: 1, sessionId: 's', skill: 'old-a', callId: 'c1', ok: true })}\n`
    const line2 = `${JSON.stringify({ t: 'skill', at: 1, sessionId: 's', skill: 'new-b', callId: 'c1', ok: true })}\n`
    assert.equal(Buffer.byteLength(line1), Buffer.byteLength(line2), 'lines must have identical byte size')
    await writeFile(store.file, line1, 'utf8')
    const first = await store.readAll()
    assert.equal(first[0]?.skill, 'old-a')

    const replacement = path.join(dir, 'replacement.jsonl')
    await writeFile(replacement, line2, 'utf8')
    await fsMod.rename(replacement, store.file)
    const second = await store.readAll()
    assert.equal(second[0]?.skill, 'new-b', 'inode change must invalidate read cache even with identical size')
  })
})

test('rememberOwnAppend clears cache when post-append file metadata disagrees', async () => {
  await withStore(async (store) => {
    await store.append({ t: 'skill', at: 1, sessionId: 's', skill: 'first', callId: 'c1', ok: true })
    assert.equal((await store.readAll()).length, 1)
    // Externally append a record between cache fill and next store.append.
    const external = `${JSON.stringify({ t: 'skill', at: 2, sessionId: 's', skill: 'external', callId: 'c2', ok: true })}\n`
    await appendFile(store.file, external, 'utf8')
    await store.append({ t: 'skill', at: 3, sessionId: 's', skill: 'third', callId: 'c3', ok: true })
    const records = await store.readAll()
    assert.deepEqual(
      records.map((r) => r.skill),
      ['first', 'external', 'third'],
      'post-append mismatch must invalidate cache so external record is not hidden',
    )
  })
})

test('foldSamples, turnLoads, and runsOf agree on invocation dedupe key and reset exclusion', () => {
  const records = [
    {
      t: 'skill',
      at: 1,
      sessionId: 's1',
      callId: 'c-old',
      skill: 'alpha',
      via: 'invocation',
      turn: 1,
      ok: true,
      windowId: 'inv:s1:c-old',
    },
    { t: 'reset', at: 2, skill: 'alpha' },
    { t: 'window', at: 3, sessionId: 's1', skill: 'alpha', windowId: 'inv:s1:c-old', toolCalls: 2, errors: 0 },
    {
      t: 'skill',
      at: 10,
      sessionId: 's1',
      callId: 'dup-1',
      skill: 'alpha',
      via: 'invocation',
      turn: 2,
      ok: true,
      windowId: 'inv:s1:dup-1',
    },
    {
      t: 'skill',
      at: 11,
      sessionId: 's1',
      callId: 'dup-1',
      skill: 'alpha-alias',
      via: 'invocation',
      turn: 2,
      ok: true,
      windowId: 'inv:s1:dup-1',
    },
    { t: 'window', at: 12, sessionId: 's1', skill: 'alpha', windowId: 'inv:s1:dup-1', toolCalls: 1, errors: 0 },
  ]
  const folded = foldSamples(records)
  const foldedLoads = folded.reduce((sum, g) => sum + g.samples.length, 0)
  const turns = turnLoads(records).sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  const turnSkills = turns.reduce((sum, t) => sum + t.skills.length, 0)
  const runs = runsOf(records, new Map(), { excellent: 90, good: 80, pass: 70 }, 3, 0)

  assert.equal(foldedLoads, 1, 'foldSamples keeps only the first invocation for (sessionId, callId)')
  assert.equal(turnSkills, 1, 'turnLoads agrees with foldSamples on invocation dedupe')
  assert.equal(runs[0]?.loads, 1, 'runsOf must agree with foldSamples on invocation dedupe key')
  assert.equal(runs[0]?.closed, 1, 'runsOf excludes windows belonging to pre-reset loads')
})

test('incomplete invocation records never consume the dedupe key of a later valid record', () => {
  const records = [
    {
      t: 'skill',
      at: 1,
      sessionId: 's1',
      callId: 'm1',
      skill: 'alpha',
      via: 'invocation',
      ok: true,
      windowId: 'inv:s1:m1',
    },
    {
      t: 'skill',
      at: 2,
      sessionId: 's1',
      callId: 'm1',
      skill: 'alpha',
      via: 'invocation',
      turn: 1,
      ok: true,
      windowId: 'inv:s1:m1',
    },
    { t: 'skill', at: 3, sessionId: 's2', callId: 'm2', via: 'invocation', ok: true },
    {
      t: 'skill',
      at: 4,
      sessionId: 's2',
      callId: 'm2',
      skill: 'beta',
      via: 'invocation',
      turn: 2,
      ok: true,
      windowId: 'inv:s2:m2',
    },
  ]

  const turns = turnLoads(records)
    .slice()
    .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  assert.deepEqual(
    turns.map((turn) => [turn.sessionId, turn.turn, turn.skills]),
    [
      ['s1', 1, ['alpha']],
      ['s2', 2, ['beta']],
    ],
    'a record without turn/skill must not shadow the later complete invocation',
  )

  const folded = foldSamples(records)
  const foldedSkills = folded.map((group) => group.skill).sort()
  assert.deepEqual(foldedSkills, ['alpha', 'beta'], 'foldSamples still keeps one valid load per invocation')
})

test('runsOf keeps record-stream order when sessions tie on lastAt', () => {
  const records = [
    { t: 'window', at: 5, sessionId: 's1', skill: 'alpha', windowId: 'w1', toolCalls: 0, errors: 0 },
    { t: 'skill', at: 5, sessionId: 's2', callId: 'c1', skill: 'beta', ok: true, windowId: 'w2' },
  ]
  const runs = runsOf(records, new Map(), { excellent: 90, good: 80, pass: 70 }, 3, 0)
  assert.deepEqual(
    runs.map((run) => run.sessionId),
    ['s1', 's2'],
  )
})
