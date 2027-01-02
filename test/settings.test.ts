import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  applySettings,
  buildSettingsPayload,
  commitSettings,
  effectiveWeightError,
  FIELD_ZH,
  loadSettings,
  loadSettingsSync,
  normalizeSettings,
  parseFormSettings,
  readSetting,
  renderConfigHtml,
  saveSettings,
  updateSettings,
  SETTINGS_FIELDS,
  SETTINGS_GROUPS,
  UNIT_ZH,
  unitLabel,
} from '../src/lib/settings.ts'
import { withFileLock } from '../src/lib/store.ts'

test('submitted values are validated against the field bounds', () => {
  const { values, errors } = normalizeSettings({
    'weights.static': '0.4',
    'weights.reliability': '0.2',
    'weights.effectiveness': '0.25',
    'weights.efficiency': '0.15',
    minSamples: '4',
    adviceNoiseFloor: 'on',
    countTokens: 'off',
    unknownKey: 'x',
  })
  assert.deepEqual(errors, [])
  assert.equal(values.minSamples, 4)
  assert.equal(values.adviceNoiseFloor, true)
  assert.equal(values.countTokens, false)
  assert.equal('unknownKey' in values, false)

  const bounds = normalizeSettings({ 'thresholds.excellent': '0', mcpErrorRatePercent: '0', mcpP95Ms: '50' })
  assert.equal(bounds.errors.length, 3)
  const bad = normalizeSettings({ minSamples: '0', ciResamples: 'many', promptHint: 'on' })
  assert.equal(bad.errors.length, 2)
  assert.deepEqual(bad.errors.map((error) => error.key).sort(), ['ciResamples', 'minSamples'])
})

test('every field ships its group metadata for the client form', () => {
  for (const field of SETTINGS_FIELDS) {
    assert.ok(field.group && field.groupZh, `${field.key} has group titles`)
  }
})

test('every setting belongs to exactly one form group', () => {
  const grouped = SETTINGS_GROUPS.flatMap((group) => group.keys)
  assert.deepEqual([...grouped].sort(), SETTINGS_FIELDS.map((field) => field.key).sort())
  assert.equal(new Set(grouped).size, grouped.length)
})

test('settings writes are serialized and atomic', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-settings-'))
  try {
    await Promise.all([saveSettings(dir, { minSamples: 4 }), saveSettings(dir, { maxAdvice: 5 })])
    const raw = await readFile(path.join(dir, 'settings.json'), 'utf8')
    assert.doesNotThrow(() => JSON.parse(raw))
    const values = await loadSettings(dir)
    assert.ok(
      (values.minSamples === 4 && values.maxAdvice === undefined) ||
        (values.maxAdvice === 5 && values.minSamples === undefined),
      'one complete write wins',
    )
    await assert.rejects(access(path.join(dir, 'settings.json.tmp')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent partial updates keep every field', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-settings-'))
  try {
    await updateSettings(dir, { minSamples: 4 })
    await Promise.all([updateSettings(dir, { maxAdvice: 5 }), updateSettings(dir, { pruneMinLoads: 9 })])
    const values = await loadSettings(dir)
    assert.equal(values.minSamples, 4)
    assert.equal(values.maxAdvice, 5)
    assert.equal(values.pruneMinLoads, 9)
    await assert.rejects(access(path.join(dir, 'settings.json.tmp')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an HTML form POST turns absent checkboxes into false, so toggles can be saved', () => {
  const submitted = parseFormSettings('__full_form=1&weights.static=30&adviceNoiseFloor=on&promptHint=on')
  assert.equal(submitted.adviceNoiseFloor, 'on')
  assert.equal(submitted.promptHint, 'on')
  // absent from the form body -> unchecked -> must be persisted as false
  assert.equal(submitted.reportOnTurnEnd, false)
  assert.equal(submitted.countTokens, false)
  const { values, errors } = normalizeSettings(submitted)
  assert.deepEqual(errors, [])
  assert.equal(values.reportOnTurnEnd, false)
  assert.equal(values.adviceNoiseFloor, true)

  // A partial POST (no __full_form marker) must not disable the other toggles.
  const partial = parseFormSettings('weights.static=40')
  assert.equal('countTokens' in partial, false)
  assert.equal('reportOnTurnEnd' in partial, false)
})

test('zero total weights are rejected instead of silently producing NaN scores', () => {
  const { errors } = normalizeSettings({
    'weights.static': '0',
    'weights.reliability': '0',
    'weights.effectiveness': '0',
    'weights.efficiency': '0',
  })
  assert.equal(
    errors.some((error) => error.key === 'weights.total'),
    true,
  )
})

test('an all-zero weight set reports one error and returns no weight values', () => {
  const { values, errors } = normalizeSettings({
    'weights.static': '0',
    'weights.reliability': '0',
    'weights.effectiveness': '0',
    'weights.efficiency': '0',
  })
  assert.deepEqual(
    errors.map((error) => error.key),
    ['weights.total'],
  )
  for (const key of ['weights.static', 'weights.reliability', 'weights.effectiveness', 'weights.efficiency']) {
    assert.equal(key in values, false, key + ' must not be returned for apply')
  }
  const cfg = { weights: { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 } }
  applySettings(cfg, values)
  assert.deepEqual(cfg.weights, { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 })
})

test('out-of-order thresholds are rejected with one error and no threshold values', () => {
  const { values, errors } = normalizeSettings({
    'thresholds.excellent': '70',
    'thresholds.good': '80',
    'thresholds.pass': '90',
  })
  assert.deepEqual(
    errors.map((error) => error.key),
    ['thresholds.order'],
  )
  for (const key of ['thresholds.excellent', 'thresholds.good', 'thresholds.pass']) {
    assert.equal(key in values, false, key + ' must not be returned for apply')
  }
  const partial = normalizeSettings({ 'thresholds.excellent': '70', 'thresholds.good': '80' })
  assert.deepEqual(
    partial.errors.map((error) => error.key),
    ['thresholds.order'],
  )
  assert.deepEqual(
    normalizeSettings({ 'thresholds.excellent': '90', 'thresholds.good': '80', 'thresholds.pass': '70' }).errors,
    [],
  )
})

test('partial threshold updates are validated against the current base thresholds', () => {
  const base = { thresholds: { excellent: 90, good: 80, pass: 70 } }
  const badPass = normalizeSettings({ 'thresholds.pass': '95' }, base)
  assert.deepEqual(
    badPass.errors.map((error) => error.key),
    ['thresholds.order'],
  )
  assert.equal('thresholds.pass' in badPass.values, false)

  const flatBase = { 'thresholds.excellent': 90, 'thresholds.good': 80, 'thresholds.pass': 70 }
  const badGood = normalizeSettings({ 'thresholds.good': '95' }, flatBase)
  assert.deepEqual(
    badGood.errors.map((error) => error.key),
    ['thresholds.order'],
  )
  assert.equal('thresholds.good' in badGood.values, false)

  const good = normalizeSettings({ 'thresholds.pass': '60' }, base)
  assert.deepEqual(good.errors, [])
  assert.equal(good.values['thresholds.pass'], 60)

  const goodPair = normalizeSettings({ 'thresholds.excellent': '85', 'thresholds.good': '75' }, base)
  assert.deepEqual(goodPair.errors, [])
  assert.equal(goodPair.values['thresholds.excellent'], 85)
  assert.equal(goodPair.values['thresholds.good'], 75)

  // Without a base, defaults are the effective thresholds for the missing fields.
  const noBase = normalizeSettings({ 'thresholds.pass': '95' })
  assert.deepEqual(
    noBase.errors.map((error) => error.key),
    ['thresholds.order'],
  )
  assert.equal('thresholds.pass' in noBase.values, false)

  // A config-shaped base with a custom band is honored.
  const customBase = { weights: {}, thresholds: { excellent: 99, good: 96, pass: 70 } }
  const custom = normalizeSettings({ 'thresholds.pass': '95' }, customBase)
  assert.deepEqual(custom.errors, [])
  assert.equal(custom.values['thresholds.pass'], 95)
})

test('normalizeSettings rejects fractional integer schema fields', () => {
  const { values, errors } = normalizeSettings({
    windowTtlMs: 60_000.5,
    'thresholds.excellent': 90.5,
    'thresholds.good': 80.5,
    'thresholds.pass': 70.5,
    tokenBudgetPerLoad: 1000.5,
    pruneMaxScore: 60.5,
    mcpP95Ms: 100.5,
    mcpToolP95Ms: 100.5,
    mcpErrorRatePercent: 20.5,
    mcpToolErrorRatePercent: 30.5,
  })
  assert.deepEqual(errors.map((error) => error.key).sort(), [
    'mcpErrorRatePercent',
    'mcpP95Ms',
    'mcpToolErrorRatePercent',
    'mcpToolP95Ms',
    'pruneMaxScore',
    'thresholds.excellent',
    'thresholds.good',
    'thresholds.pass',
    'tokenBudgetPerLoad',
    'windowTtlMs',
  ])
  assert.deepEqual(values, {})
})

test('overrides save, load (sync and async) and re-apply to a config object', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'skill-eval-settings-'))
  try {
    assert.deepEqual(await loadSettings(dir), {})
    assert.deepEqual(loadSettingsSync(dir), {})
    const file = await saveSettings(dir, { 'weights.static': 0.5, minSamples: 5, adviceNoiseFloor: false })
    assert.match(file, /settings\.json$/)
    assert.deepEqual(await loadSettings(dir), { 'weights.static': 0.5, minSamples: 5, adviceNoiseFloor: false })
    assert.deepEqual(loadSettingsSync(dir), { 'weights.static': 0.5, minSamples: 5, adviceNoiseFloor: false })

    const cfg = {
      weights: { static: 0.3, reliability: 0.25, effectiveness: 0.3, efficiency: 0.15 },
      minSamples: 3,
      adviceNoiseFloor: true,
    }
    applySettings(cfg, loadSettingsSync(dir))
    assert.equal(cfg.weights.static, 0.5)
    assert.equal(cfg.weights.reliability, 0.25)
    assert.equal(cfg.minSamples, 5)
    assert.equal(cfg.adviceNoiseFloor, false)
    assert.equal(readSetting(cfg, 'weights.static'), 0.5)
    assert.equal(readSetting(cfg, 'weights.missing'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a settings save canonicalises snapshot aliases so reload cannot undo it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-settings-alias-'))
  try {
    const file = path.join(dir, 'settings.json')
    await writeFile(file, JSON.stringify({ snapshots: { latest: false, turns: false, keep: 5 } }))
    await updateSettings(dir, { reportOnTurnEnd: true, turnReports: true, turnReportsKeep: 9 })
    const raw = await loadSettings(dir)
    assert.equal(raw.reportOnTurnEnd, true)
    assert.equal(raw.turnReports, true)
    assert.equal(raw.turnReportsKeep, 9)
    assert.equal('snapshots' in raw, false, 'nested alias object is collapsed')
    const cfg: Record<string, unknown> = {}
    applySettings(cfg, normalizeSettings(raw).values)
    assert.equal(cfg.reportOnTurnEnd, true)
    assert.equal(cfg.turnReports, true)
    assert.equal(cfg.turnReportsKeep, 9)

    // A partial save still preserves the sibling values the aliases carried.
    await writeFile(file, JSON.stringify({ 'snapshots.latest': false, 'snapshots.turns': false, 'snapshots.keep': 5 }))
    await updateSettings(dir, { reportOnTurnEnd: true })
    const partial = await loadSettings(dir)
    assert.equal(partial.reportOnTurnEnd, true)
    assert.equal(partial.turnReports, false)
    assert.equal(partial.turnReportsKeep, 5)
    assert.equal('snapshots.latest' in partial, false, 'dotted aliases are collapsed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the configuration page lists every field and reports save state', () => {
  const cfg = {
    weights: { static: 0.3, reliability: 0.25, effectiveness: 0.3, efficiency: 0.15 },
    minSamples: 3,
    adviceNoiseFloor: true,
    tokenBudgetPerLoad: 20000,
  }
  const html = renderConfigHtml({ config: cfg, base: '/skill-eval', lang: 'zh' })
  assert.match(html, /技能评测 · 配置/)
  assert.match(html, /返回看板/)
  for (const field of SETTINGS_FIELDS) assert.ok(html.includes(`name="${field.key}"`), field.key)
  assert.match(html, /name="weights\.static" value="0\.3"/)
  assert.match(html, /name="adviceNoiseFloor" checked/)
  assert.equal(html.includes('已保存并应用'), false)

  const saved = renderConfigHtml({ config: cfg, base: '/skill-eval', lang: 'zh', saved: true })
  assert.match(saved, /已保存并应用/)
  const broken = renderConfigHtml({
    config: cfg,
    base: '/skill-eval',
    lang: 'zh',
    errors: [{ key: 'minSamples', message: 'out of range 1..100' }],
  })
  assert.match(broken, /有 1 个字段未保存/)
  assert.match(broken, /minSamples/)
})

test('saving settings creates the data directory owner-only', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'sev-settings-mode-'))
  try {
    const dir = path.join(root, 'nested', 'profile')
    await saveSettings(dir, { minSamples: 5 })
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.equal((await stat(path.join(dir, 'settings.json'))).mode & 0o777, 0o600)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a leftover settings temp file does not leak its old mode', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-settings-tmp-'))
  try {
    await writeFile(path.join(dir, 'settings.json.tmp'), 'stale', { mode: 0o644 })
    await saveSettings(dir, { minSamples: 5 })
    assert.equal((await stat(path.join(dir, 'settings.json'))).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a cleared numeric field is an error, not a silent zero', () => {
  for (const raw of ['', null]) {
    const { values, errors } = normalizeSettings({ 'weights.static': raw })
    assert.equal('weights.static' in values, false, JSON.stringify(raw))
    assert.ok(
      errors.some((error) => error.key === 'weights.static'),
      JSON.stringify(raw),
    )
  }
  const { values, errors } = normalizeSettings({ 'weights.static': '0' })
  assert.deepEqual(errors, [])
  assert.equal(values['weights.static'], 0)
})

test('Chinese unit labels cover every English unit used by the form, including boards and calls', () => {
  const units = [...new Set(SETTINGS_FIELDS.map((field) => field.unit).filter((unit): unit is string => Boolean(unit)))]
  assert.ok(units.includes('boards'))
  assert.ok(units.includes('calls'))
  // Word units are localized; symbols such as % and ms stay as-is.
  for (const unit of ['loads', 'edits', 'calls', 'boards']) {
    assert.ok(unit in UNIT_ZH, unit)
    assert.notEqual(unitLabel(unit, true), unit, `${unit} must have a Chinese label`)
    assert.equal(unitLabel(unit, true), UNIT_ZH[unit])
  }
  assert.equal(unitLabel('boards', true), '块看板')
  assert.equal(unitLabel('calls', true), '次调用')
  assert.equal(unitLabel('boards', false), 'boards')
})

test('the Chinese settings page localizes boards and calls units', () => {
  const html = renderConfigHtml({ config: {}, base: '/skill-eval', lang: 'zh' })
  assert.match(html, /块看板/)
  assert.match(html, /次调用/)
  assert.doesNotMatch(html, />boards</)
  assert.doesNotMatch(html, />calls</)
})

test('promptHint help states the real fixed cost', () => {
  const field = SETTINGS_FIELDS.find((item) => item.key === 'promptHint')
  assert.ok(field)
  assert.match(String(field.help), /tool schema|tools/i)
  assert.doesNotMatch(String(field.help), /zero fixed/i)
  const html = renderConfigHtml({ config: {}, base: '/skill-eval' })
  assert.match(html, /tool schema/i)
})

test('token overhead summaries use the same totals in every document', async () => {
  for (const file of ['README.md', 'README.zh.md', 'docs/DETAIL.md', 'CHANGELOG.md']) {
    const text = (await readFile(new URL('../' + file, import.meta.url), 'utf8')).replaceAll('–', '-')
    assert.match(text, /620-810/, file + ': default total')
    assert.match(text, /500-670/, file + ': tool-only total')
    assert.doesNotMatch(text, /650-750|600-700|500-650|500-600/, file + ': stale total')
  }
})

test('applySettings keeps percent weights consistent on percent defaults', () => {
  const target = { weights: { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 } }
  applySettings(target, { 'weights.static': 40 })
  assert.deepEqual(target.weights, { static: 40, reliability: 25, effectiveness: 30, efficiency: 15 })
})

test('baseThreshold ignores non-numeric values instead of coercing them to zero', () => {
  for (const invalid of [null, '', '   ', false, []]) {
    const base = { thresholds: { excellent: invalid, good: 80, pass: 70 } }
    // Default excellent is 90; pass=85 must be invalid against good=80, and pass=75 must stay valid
    // against excellent=90 (not coerced to 0).
    const ok = normalizeSettings({ 'thresholds.pass': 75 }, base)
    assert.deepEqual(ok.errors, [], `base=${JSON.stringify(invalid)} should fall back to default 90`)
    assert.equal(ok.values['thresholds.pass'], 75)

    const bad = normalizeSettings({ 'thresholds.pass': 85 }, base)
    assert.deepEqual(
      bad.errors.map((error) => error.key),
      ['thresholds.order'],
      `base=${JSON.stringify(invalid)} should reject pass=85 > good=80`,
    )
  }
})

test('effectiveWeightError rejects all-zero explicit weights and partial-zero merges, allows decimals', () => {
  const allZero = effectiveWeightError(
    { 'weights.static': 0, 'weights.reliability': 0, 'weights.effectiveness': 0, 'weights.efficiency': 0 },
    { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 },
  )
  assert.equal(allZero?.key, 'weights.total')

  const partialZero = effectiveWeightError(
    { 'weights.static': 0 },
    { static: 30, reliability: 0, effectiveness: 0, efficiency: 0 },
  )
  assert.equal(partialZero?.key, 'weights.total')

  const decimals = effectiveWeightError(
    { 'weights.static': 0.4, 'weights.reliability': 0.2, 'weights.effectiveness': 0.25, 'weights.efficiency': 0.15 },
    { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 },
  )
  assert.equal(decimals, null)
})

test('normalizeSettings rejects non-integer values for integer count fields', () => {
  const { errors } = normalizeSettings({ minSamples: 1.5, ciResamples: 19.5 })
  const keys = errors.map((item) => item.key).sort()
  assert.deepEqual(keys, ['ciResamples', 'minSamples'])
})

test('SETTINGS_FIELDS carries canonical defaults and commitSettings validates and persists atomically', async () => {
  for (const field of SETTINGS_FIELDS) {
    assert.notEqual(field.default, undefined, `field ${field.key} must ship a default value`)
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'sev-commit-settings-'))
  try {
    const config: Record<string, unknown> = {
      weights: { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 },
      thresholds: { excellent: 90, good: 80, pass: 70 },
      minSamples: 3,
    }
    const payload = buildSettingsPayload(SETTINGS_FIELDS, FIELD_ZH, config, '1.30.0')
    assert.equal(payload.fields.find((f) => f.key === 'minSamples')?.default, 3)

    let appliedCalls = 0
    const bad = await commitSettings({
      settingsDir: dir,
      input: { 'weights.static': 0, 'weights.reliability': 0, 'weights.effectiveness': 0, 'weights.efficiency': 0 },
      config,
      onApplied: () => {
        appliedCalls += 1
      },
    })
    assert.equal(bad.saved, false)
    assert.equal(appliedCalls, 0)
    assert.equal(bad.errors[0]?.key, 'weights.total')

    const ok = await commitSettings({
      settingsDir: dir,
      input: { minSamples: 6 },
      config,
      onApplied: () => {
        appliedCalls += 1
      },
    })
    assert.equal(ok.saved, true)
    assert.equal(appliedCalls, 1)
    assert.equal(config.minSamples, 6)
    const persisted = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'))
    assert.equal(persisted.minSamples, 6)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings commits for different data directories do not block each other', async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), 'sev-commit-a-'))
  const dirB = await mkdtemp(path.join(tmpdir(), 'sev-commit-b-'))
  let releaseLock!: () => void
  let lockHeld!: () => void
  const held = new Promise<void>((resolve) => {
    releaseLock = resolve
  })
  const locked = new Promise<void>((resolve) => {
    lockHeld = resolve
  })
  const lockTask = withFileLock(path.join(dirA, 'settings.json.lock'), async () => {
    lockHeld()
    await held
  })
  await locked
  const weights = { static: 30, reliability: 25, effectiveness: 30, efficiency: 15 }
  const configA: Record<string, unknown> = { weights, minSamples: 3 }
  const configB: Record<string, unknown> = { weights, minSamples: 3 }
  const commitA = commitSettings({ settingsDir: dirA, input: { minSamples: 4 }, config: configA })
  try {
    await new Promise((resolve) => setTimeout(resolve, 25))
    const resultB = await Promise.race([
      commitSettings({ settingsDir: dirB, input: { minSamples: 5 }, config: configB }),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ])
    if (resultB === 'timeout') assert.fail('a locked data directory must not stall another directory')
    assert.equal(resultB.saved, true)
    assert.equal(configB.minSamples, 5)
  } finally {
    releaseLock()
    await commitA
    await lockTask
    await rm(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    await rm(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
