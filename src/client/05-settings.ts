// ------------------------------------------------------------ settings
// Units are localized by the host settings payload (`field.unitZh`).
const unitLabel = (unit: string | undefined, lang: string, unitZh?: string) =>
  !unit ? '' : lang === 'zh' ? unitZh || unit : unit

/** Shipped defaults fallback for older generations whose payload omits field.default. */
const FALLBACK_SETTINGS_DEFAULTS: Record<string, unknown> = {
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

const settingsStore = createStore<{
  loading: boolean
  saving: boolean
  data: SettingsPayload | null
  error: string | null
  savedAt: number
}>({ loading: false, saving: false, data: null, error: null, savedAt: 0 })
const useSettings = () => useSyncExternalStore(settingsStore.subscribe, settingsStore.get, settingsStore.get)

/** Route hint from the settings payload; lets the native config page honor a custom dashboardPath. */
function settingsPageHint(kind: 'board' | 'config'): string | null {
  try {
    const pages = settingsStore.get().data?.pages
    const value = pages && pages[kind]
    return typeof value === 'string' && value ? value : null
  } catch {
    return null
  }
}

// One generation counter for reads and writes: a slow GET must not overwrite
// the values a newer save just persisted. Track activeSaves separately so a
// GET that supersedes a pending POST never deadlocks saving:true forever.
let settingsGeneration = 0
let activeSaves = 0

async function fetchWithSettingsTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    try {
      controller.abort()
    } catch {
      // best effort
    }
  }, reportTimeoutMs())
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchSettingsPayload(url: string): Promise<SettingsPayload> {
  const response = await fetchWithSettingsTimeout(url, { headers: { accept: 'application/json' } })
  const type =
    (response.headers && typeof response.headers.get === 'function' && response.headers.get('content-type')) || ''
  if (!response.ok || type.indexOf('json') === -1) {
    // DSH's stale prefix route answers 200 HTML for an unclaimed subpath, so
    // treat "not JSON" the same as 404 and try the canonical route.
    const error: FetchError = new Error(!response.ok ? 'HTTP ' + response.status : 'host-too-old')
    error.status = response.status
    error.notJson = type.indexOf('json') === -1
    throw error
  }
  return response.json()
}

async function fetchSettings() {
  const generation = (settingsGeneration += 1)
  const update = (patch: Partial<ReturnType<typeof settingsStore.get>>) => {
    if (generation === settingsGeneration) settingsStore.set((state) => ({ ...state, ...patch }))
  }
  update({ loading: true, error: null })
  let data: SettingsPayload
  try {
    data = await fetchSettingsPayload(SETTINGS_URL)
  } catch (raw) {
    const error = raw as FetchError | null
    const retry = error && (error.status === 404 || error.notJson)
    if (!retry) throw error
    try {
      data = await fetchSettingsPayload(SETTINGS_URL_FALLBACK)
    } catch (fallbackError) {
      const caught = fallbackError as FetchError | null
      if (caught && (caught.status === 404 || caught.notJson)) throw new Error('host-too-old', { cause: fallbackError })
      throw fallbackError
    }
  }
  update({ loading: false, data })
  return data
}

type SettingsSavePayload = {
  saved?: boolean
  errors?: Array<{ message?: string }>
  values?: Record<string, unknown>
}

async function postSettingsPayload(
  url: string,
  values: Record<string, unknown>,
): Promise<{ response: Response; payload: SettingsSavePayload }> {
  const response = await fetchWithSettingsTimeout(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-skill-eval-config': '1' },
    body: JSON.stringify(values),
  })
  const type =
    (response.headers && typeof response.headers.get === 'function' && response.headers.get('content-type')) || ''
  // A stale prefix route answers 200 HTML for an unclaimed versioned path, and
  // an older generation answers 404 there; both must retry the canonical route.
  // A JSON 400 is a real validation error and stays on this route.
  if (response.status === 404 || type.indexOf('json') === -1) {
    const error: FetchError = new Error(
      response.status === 404 ? 'HTTP 404' : !response.ok ? 'HTTP ' + response.status : 'host-too-old',
    )
    error.status = response.status
    error.notJson = type.indexOf('json') === -1
    throw error
  }
  return { response, payload: (await response.json()) as SettingsSavePayload }
}

async function saveSettings(values: Record<string, unknown>): Promise<boolean> {
  // Invalidate any in-flight GET; its snapshot predates this save.
  const generation = (settingsGeneration += 1)
  activeSaves += 1
  const isCurrent = () => generation === settingsGeneration
  settingsStore.set((state) => ({ ...state, saving: true, error: null, savedAt: 0 }))
  try {
    let result: { response: Response; payload: SettingsSavePayload }
    try {
      result = await postSettingsPayload(SETTINGS_URL, values)
    } catch (raw) {
      const error = raw as FetchError | null
      if (!error || (error.status !== 404 && !error.notJson)) throw error
      result = await postSettingsPayload(SETTINGS_URL_FALLBACK, values)
    }
    const { response, payload } = result
    if (!isCurrent()) return false
    if (!response.ok || payload.saved !== true) {
      settingsStore.set((state) => ({
        ...state,
        saving: activeSaves > 1,
        savedAt: 0,
        error: payload.errors?.[0]?.message ?? 'HTTP ' + response.status,
      }))
      return false
    }
    settingsStore.set((state) => ({
      ...state,
      saving: activeSaves > 1,
      data: { ...(state.data ?? {}), values: payload.values },
      savedAt: Date.now(),
    }))
    // Re-score the board and turn strip with the newly saved configuration.
    load()
    if (store.get().timeRange && store.get().timeRange !== 'all') loadTurnReport()
    return true
  } catch (error) {
    if (!isCurrent()) return false
    settingsStore.set((state) => ({
      ...state,
      saving: activeSaves > 1,
      savedAt: 0,
      error: error instanceof Error ? error.message : String(error),
    }))
    return false
  } finally {
    activeSaves = Math.max(0, activeSaves - 1)
    if (activeSaves === 0) {
      settingsStore.set((state) => (state.saving ? { ...state, saving: false } : state))
    }
  }
}

function SettingsForm(props: { webOpen?: boolean; inDialog?: boolean }) {
  const { lang, t } = useLang()
  // The web config page is a second surface; inside the desktop shell
  // window.open is denied, so the in-panel dialog hides the link it cannot honour.
  const webOpen = !props || props.webOpen !== false
  const inDialog = Boolean(props && props.inDialog === true)
  const state = useSettings()
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
  useEffect(() => {
    let alive = true
    // A success banner from a previous mount must not reappear on reopen.
    settingsStore.set((current) => (current.savedAt ? { ...current, savedAt: 0 } : current))
    const expectedGeneration = settingsGeneration + 1
    fetchSettings().catch((error) => {
      if (alive && settingsGeneration === expectedGeneration) {
        settingsStore.set((current) => ({ ...current, loading: false, error: error.message }))
      }
    })
    return () => {
      alive = false
    }
  }, [])
  const data = state.data
  const values: Record<string, unknown> = draft ?? (data && data.values) ?? {}
  const groups = data && data.fields ? groupSettingsFields(data.fields, lang) : []
  const set = (key: string, value: unknown) => setDraft({ ...values, [key]: value })
  const applyPreset = (patch: Record<string, unknown>) => setDraft({ ...values, ...patch })
  const matchesPreset = (patch: Record<string, unknown>) =>
    Object.entries(patch).every(([key, target]) => {
      const current = values[key]
      if (typeof target === 'boolean') return typeof current === 'boolean' && current === target
      const a = Number(current)
      const b = Number(target)
      return Number.isFinite(a) && Number.isFinite(b) && a === b
    })
  const DEFAULT_PRESET: Record<string, unknown> = {
    'weights.static': 30,
    'weights.reliability': 25,
    'weights.effectiveness': 30,
    'weights.efficiency': 15,
    'thresholds.excellent': 90,
    'thresholds.good': 80,
    'thresholds.pass': 70,
    minSamples: 3,
    adviceNoiseFloor: true,
    redactCorrections: false,
    promptHint: true,
  }
  // Each preset is a complete profile over the shared preset fields, so
  // choosing one replaces the others' values instead of layering stale state.
  const FAST_PRESET: Record<string, unknown> = { ...DEFAULT_PRESET, minSamples: 2, adviceNoiseFloor: false }
  const PRIVACY_PRESET: Record<string, unknown> = { ...DEFAULT_PRESET, redactCorrections: true }
  const presetHint = matchesPreset(DEFAULT_PRESET)
    ? t.presetHintDefault
    : matchesPreset(FAST_PRESET)
      ? t.presetHintFast
      : matchesPreset(PRIVACY_PRESET)
        ? t.presetHintPrivacy
        : t.presetHintCustom
  const weightSum = ['static', 'reliability', 'effectiveness', 'efficiency'].reduce(
    (total, key) => total + Math.max(0, Number(values['weights.' + key]) || 0),
    0,
  )
  const weightPreviewText =
    weightSum > 0
      ? ['static', 'reliability', 'effectiveness', 'efficiency']
          .map(
            (key) =>
              t.dims[key as keyof Texts['dims']] +
              ' ' +
              Math.round((Math.max(0, Number(values['weights.' + key]) || 0) / weightSum) * 100) +
              '%',
          )
          .join(' · ')
      : null
  const save = async () => {
    const submitted = values
    const ok = await saveSettings(submitted)
    // Keep edits typed while the POST was in flight instead of discarding them.
    if (ok) setDraft((current) => (current === null || current === submitted ? null : current))
  }
  if (state.loading && !data) {
    return h('div', { className: 'sev-settings' }, h('style', { key: 'sev-settings-style' }, STYLES), t.settingsLoading)
  }
  if (state.error && !data) {
    const restart = state.error === 'host-too-old'
    return h(
      'div',
      { className: 'sev-settings' },
      h('style', { key: 'sev-settings-style' }, STYLES),
      h('div', null, restart ? t.settingsNeedsRestart : t.settingsFailed + ': ' + state.error),
      webOpen
        ? h(
            'button',
            {
              type: 'button',
              className: 'sev-btn',
              onClick: () => window.open(configUrl(), '_blank', 'noopener'),
            },
            t.settingsOpenWeb,
          )
        : null,
    )
  }
  return h(
    'div',
    { className: 'sev-settings' },
    h('style', { key: 'sev-settings-style' }, STYLES),
    inDialog ? null : h('div', { className: 'sev-settings-heading' }, lang === 'zh' ? '评分配置' : 'Scoring settings'),
    inDialog
      ? null
      : h(
          'div',
          { className: 'sev-settings-sub' },
          lang === 'zh'
            ? webOpen
              ? '保存后立即生效；网页配置页提供同一组字段。'
              : '保存后立即生效。'
            : webOpen
              ? 'Saved values apply immediately; the web config page exposes the same fields.'
              : 'Saved values apply immediately.',
        ),
    h(
      'div',
      { className: 'sev-presets' },
      h('span', { className: 'sev-muted' }, t.presetsLabel),
      h(
        'button',
        {
          type: 'button',
          className: 'sev-chip' + (matchesPreset(DEFAULT_PRESET) ? ' sev-chip--on' : ''),
          'aria-pressed': matchesPreset(DEFAULT_PRESET),
          title: t.presetHintDefault,
          disabled: state.saving,
          onClick: () => applyPreset(DEFAULT_PRESET),
        },
        t.presetDefault,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'sev-chip' + (matchesPreset(FAST_PRESET) ? ' sev-chip--on' : ''),
          'aria-pressed': matchesPreset(FAST_PRESET),
          title: t.presetHintFast,
          disabled: state.saving,
          onClick: () => applyPreset(FAST_PRESET),
        },
        t.presetFast,
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'sev-chip' + (matchesPreset(PRIVACY_PRESET) ? ' sev-chip--on' : ''),
          'aria-pressed': matchesPreset(PRIVACY_PRESET),
          title: t.presetHintPrivacy,
          disabled: state.saving,
          onClick: () => applyPreset(PRIVACY_PRESET),
        },
        t.presetPrivacy,
      ),
    ),
    h('div', { className: 'sev-preset-hint' }, presetHint),
    groups.map((group) =>
      h(
        'div',
        { className: 'sev-settings-group', key: group.title },
        h('h4', null, group.title),
        group.fields.some((field) => field.key === 'weights.static') && weightPreviewText
          ? h('div', { className: 'sev-weight-preview' }, t.weightPreview + ': ' + weightPreviewText)
          : null,
        group.fields.map((field) =>
          h(
            'div',
            { className: 'sev-settings-row', key: field.key },
            h(
              'div',
              { className: 'sev-settings-label' },
              h('span', null, lang === 'zh' ? field.labelZh || field.label : field.label),
              (lang === 'zh' ? field.helpZh : field.help)
                ? h('small', null, lang === 'zh' ? field.helpZh : field.help)
                : null,
            ),
            field.type === 'boolean'
              ? h(
                  'label',
                  { className: 'sev-switch' },
                  h('input', {
                    type: 'checkbox',
                    checked: values[field.key] === true,
                    disabled: state.saving,
                    'aria-label': lang === 'zh' ? field.labelZh || field.label : field.label,
                    onChange: (event) => set(field.key, event.currentTarget.checked),
                  }),
                  h('i', { 'aria-hidden': 'true' }),
                )
              : h(
                  'div',
                  { className: 'sev-settings-control' },
                  h('input', {
                    type: 'number',
                    min: field.min,
                    max: field.max,
                    step: field.step,
                    value: (values[field.key] as string | number | undefined) ?? '',
                    disabled: state.saving,
                    'aria-label': lang === 'zh' ? field.labelZh || field.label : field.label,
                    onChange: (event) => set(field.key, event.currentTarget.value),
                  }),
                  field.unit ? h('em', null, unitLabel(field.unit, lang, field.unitZh)) : null,
                ),
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'sev-settings-footer' },
      draft !== null ? h('div', { className: 'sev-unsaved' }, t.unsavedChanges) : null,
      state.savedAt
        ? h('div', { className: 'sev-settings-status', role: 'status', 'aria-live': 'polite' }, t.settingsSaved)
        : null,
      state.error && data ? h('div', { className: 'sev-settings-status sev-error', role: 'alert' }, state.error) : null,
      h(
        'div',
        { className: 'sev-settings-actions' },
        h(
          'button',
          { type: 'button', className: 'sev-btn sev-btn--primary', disabled: state.saving, onClick: save },
          state.saving ? t.settingsSaving : t.settingsSave,
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'sev-btn',
            disabled: state.saving,
            onClick: () => {
              const defaults: Record<string, unknown> = { ...FALLBACK_SETTINGS_DEFAULTS }
              for (const field of data?.fields ?? []) {
                if (field && field.default !== undefined) defaults[field.key] = field.default
              }
              applyPreset(defaults)
            },
          },
          t.resetDefaults,
        ),
        webOpen
          ? h(
              'button',
              {
                type: 'button',
                className: 'sev-btn sev-btn--ghost',
                onClick: () => window.open(configUrl(), '_blank', 'noopener'),
              },
              t.settingsOpenWeb,
            )
          : null,
      ),
    ),
  )
}

function groupSettingsFields(fields: SettingsFieldData[], lang = 'zh') {
  // The host ships group metadata with every field; the local classifier is
  // only a fallback for an older payload (versioned routes keep old hosts
  // alive after a hot reload).
  const fallbackTitles =
    lang === 'zh'
      ? ['评分权重与阈值', '成本', '建议与生命周期', 'MCP', '输出']
      : ['Scoring', 'Cost', 'Advice & lifecycle', 'MCP', 'Output']
  const fallbackTitle = (field: SettingsFieldData) =>
    field.key.indexOf('weights.') === 0 || field.key.indexOf('thresholds.') === 0
      ? fallbackTitles[0]
      : ['tokenBudgetPerLoad', 'cacheReadWeight', 'countTokens'].includes(field.key)
        ? fallbackTitles[1]
        : ['mcpErrorRatePercent', 'mcpP95Ms'].includes(field.key)
          ? fallbackTitles[3]
          : ['promptHint', 'reportOnTurnEnd'].includes(field.key)
            ? fallbackTitles[4]
            : fallbackTitles[2]
  const groups = new Map<string, SettingsFieldData[]>()
  for (const field of fields) {
    const title = field.group ? (lang === 'zh' ? field.groupZh || field.group : field.group) : fallbackTitle(field)
    const list = groups.get(title) ?? []
    list.push(field)
    groups.set(title, list)
  }
  return [...groups.entries()].map(([title, list]) => ({ title, fields: list }))
}

/** Native seat: this plugin's row in Settings → Plugins gains a configure page. */
function RowConfig(props: { view?: string }) {
  const { t } = useLang()
  const view = props && props.view
  if (view === 'summary') return h('span', null, t.rowConfigSummary)
  return h(SettingsForm, null)
}
