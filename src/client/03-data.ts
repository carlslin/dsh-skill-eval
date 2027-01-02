// ---------------------------------------------------------------- utils
// Injected from package.json `version` at build time by scripts/build-client.mjs.
// The host registers this exact path per release, so a plugin that was
// hot-reloaded without reclaiming the canonical route still answers here.
const DATA_VERSION = '1.27.1'
const DATA_URL = '/skill-eval/data/' + DATA_VERSION
const DATA_URL_FALLBACK = '/skill-eval/data'
const SETTINGS_URL = '/skill-eval/settings/' + DATA_VERSION
const SETTINGS_URL_FALLBACK = '/skill-eval/settings'

/** `Number.isFinite` as a type guard. */
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

function fmt(value: unknown, digits?: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits === undefined ? 1 : digits) : '—'
}

function pct(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) + '%' : '—'
}

function scoreColor(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'var(--dsw-alias-state-idle-primary, #a1a1aa)'
  // Colour bands follow the configured grade floors, so a 92-point skill can
  // never render green while its letter says B.
  const state = store.get()
  const thresholds: { excellent?: number; pass?: number } =
    state.data?.scoring?.thresholds || state.turnData?.scoring?.thresholds || {}
  const excellent = Number(thresholds.excellent) || 90
  const pass = Number(thresholds.pass) || 70
  if (value >= excellent) return 'var(--dsw-alias-state-success-primary, #2f9e44)'
  if (value >= pass) return 'var(--dsw-alias-state-warn-primary, #d97706)'
  return 'var(--dsw-alias-state-error-primary, #c92a2a)'
}

function severityColor(severity: unknown): string {
  if (severity === 'critical') return 'var(--dsw-alias-state-error-primary, #c92a2a)'
  if (severity === 'warning') return 'var(--dsw-alias-state-warn-primary, #d97706)'
  return 'var(--dsw-alias-state-business-primary, #4d6bfe)'
}

type FetchError = Error & { status?: number; notJson?: boolean }

const REPORT_TIMEOUT_ERROR = 'report-timeout'
const DEFAULT_REPORT_TIMEOUT_MS = 15_000

function reportTimeoutMs(): number {
  try {
    const override = typeof window !== 'undefined' ? Number(window.__SEV_FETCH_TIMEOUT_MS__) : NaN
    if (Number.isFinite(override) && override > 0) return override
  } catch {
    // fall through to the default
  }
  return DEFAULT_REPORT_TIMEOUT_MS
}

function reportErrorText(error: string, t: Texts): string {
  return error === REPORT_TIMEOUT_ERROR ? t.requestTimeout : error
}

async function fetchReport(url: string, signal?: AbortSignal): Promise<ReportData> {
  const options: RequestInit = { headers: { accept: 'application/json' }, cache: 'no-store' }
  if (signal) options.signal = signal
  const response = await fetch(url, options)
  if (!response.ok) {
    const error: FetchError = new Error('HTTP ' + response.status)
    error.status = response.status
    throw error
  }
  const type =
    (response.headers && typeof response.headers.get === 'function' && response.headers.get('content-type')) || ''
  if (type.indexOf('json') === -1) {
    // DSH's prefix route answers 200 HTML for an unclaimed versioned subpath,
    // so a status-only fallback would never fire during a restart-skew.
    const error: FetchError = new Error(url + ' returned ' + (type || 'no content-type') + ' instead of JSON')
    error.status = response.status
    error.notJson = true
    throw error
  }
  return response.json()
}

let loadGeneration = 0
let activeController: AbortController | null = null
let cancelActiveLoad: (() => void) | null = null
let reportConsumers = 0

function dataQuerySuffix(): string {
  const range = store.get().timeRange
  if (range === '7d') return '?sinceDays=7'
  if (range === '30d') return '?sinceDays=30'
  return ''
}

function load(options?: { force?: boolean }) {
  // Background polls pass force:false so a slow response is never livelocked
  // by repeated aborts. User actions (refresh, range switch, save) force.
  if (options && options.force === false && activeController) return
  loadGeneration += 1
  if (cancelActiveLoad) {
    const cancel = cancelActiveLoad
    cancelActiveLoad = null
    cancel()
  }
  startLoad()
}

function startLoad() {
  const generation = loadGeneration
  const suffix = dataQuerySuffix()
  const controller = new AbortController()
  activeController = controller
  let active = true
  let timeout: ReturnType<typeof setTimeout> | null = null
  const release = () => {
    if (!active) return
    active = false
    if (timeout !== null) clearTimeout(timeout)
    if (activeController === controller) activeController = null
    if (cancelActiveLoad === cancel) cancelActiveLoad = null
  }
  const cancel = () => {
    release()
    try {
      controller.abort()
    } catch {
      // abort is best effort
    }
  }
  cancelActiveLoad = cancel
  const finish = (patch: Partial<AppState>) => {
    if (!active) return
    if (generation !== loadGeneration) {
      release()
      return
    }
    release()
    store.set((state) => ({ ...state, ...patch }))
  }
  timeout = setTimeout(() => {
    if (!active || generation !== loadGeneration || activeController !== controller) return
    finish({ loading: false, error: REPORT_TIMEOUT_ERROR })
    try {
      controller.abort()
    } catch {
      // abort is best effort
    }
  }, reportTimeoutMs())
  store.set((state) => ({ ...state, loading: true, error: null }))
  fetchReport(DATA_URL + suffix, controller.signal)
    .catch((error: FetchError) => {
      if (!active || controller.signal.aborted) throw error
      // a host that predates the versioned alias (or a hot reload that kept
      // the canonical route) still answers on the unversioned path
      if (error && (error.status === 404 || error.notJson || error instanceof SyntaxError))
        return fetchReport(DATA_URL_FALLBACK + suffix, controller.signal)
      throw error
    })
    .then((data) => finish({ loading: false, data, error: null, fetchedAt: Date.now() }))
    .catch((error) => {
      if (!active) return
      if (generation !== loadGeneration) {
        release()
        return
      }
      const aborted = Boolean(error && (error as { name?: string }).name === 'AbortError')
      finish({
        loading: false,
        error: aborted ? REPORT_TIMEOUT_ERROR : error && error.message ? error.message : String(error),
      })
    })
    .finally(() => {
      if (active) {
        release()
      }
    })
}

function acquireReport() {
  reportConsumers += 1
}

function releaseReport() {
  reportConsumers = Math.max(0, reportConsumers - 1)
  if (reportConsumers > 0) return
  loadGeneration += 1
  if (cancelActiveLoad) {
    const cancel = cancelActiveLoad
    cancelActiveLoad = null
    cancel()
  }
  if (store.get().loading) {
    store.set((state) => (state.loading ? { ...state, loading: false, error: null } : state))
  }
  cancelTurnLoad()
}

const REFRESH_MS = 5000

function ensureReport() {
  const state = store.get()
  if (state.loading) return
  if (state.data && Date.now() - state.fetchedAt < 10000) return
  load()
}

// Turn strips always need an all-time report so historical turns stay visible
// even when the board is filtered to 7d/30d.
let turnLoadGeneration = 0
let turnController: AbortController | null = null
let cancelActiveTurnLoad: (() => void) | null = null

function cancelTurnLoad() {
  turnLoadGeneration += 1
  if (cancelActiveTurnLoad) {
    const cancel = cancelActiveTurnLoad
    cancelActiveTurnLoad = null
    cancel()
  }
}

function turnReportData(state: AppState = store.get()): ReportData | null {
  if (!state.timeRange || state.timeRange === 'all') return state.data
  return state.turnData ?? null
}

function ensureTurnReport() {
  const state = store.get()
  if (!state.timeRange || state.timeRange === 'all') {
    ensureReport()
    return
  }
  if (turnController) return
  if (state.turnData && Date.now() - (state.turnFetchedAt ?? 0) < 10000) return
  loadTurnReport()
}

function loadTurnReport(options?: { force?: boolean }) {
  if (options && options.force === false && turnController) return
  turnLoadGeneration += 1
  if (cancelActiveTurnLoad) {
    const cancel = cancelActiveTurnLoad
    cancelActiveTurnLoad = null
    cancel()
  }
  startTurnLoad()
}

function startTurnLoad() {
  const generation = turnLoadGeneration
  const controller = new AbortController()
  turnController = controller
  let active = true
  let timeout: ReturnType<typeof setTimeout> | null = null
  const release = () => {
    if (!active) return
    active = false
    if (timeout !== null) clearTimeout(timeout)
    if (turnController === controller) turnController = null
    if (cancelActiveTurnLoad === cancel) cancelActiveTurnLoad = null
  }
  const cancel = () => {
    release()
    try {
      controller.abort()
    } catch {
      // abort is best effort
    }
  }
  cancelActiveTurnLoad = cancel
  const finish = (patch: Partial<AppState>) => {
    if (!active) return
    if (generation !== turnLoadGeneration) {
      release()
      return
    }
    release()
    store.set((state) => ({ ...state, ...patch }))
  }
  timeout = setTimeout(() => {
    if (!active || generation !== turnLoadGeneration || turnController !== controller) return
    finish({ turnAttemptedAt: Date.now() })
    try {
      controller.abort()
    } catch {
      // abort is best effort
    }
  }, reportTimeoutMs())
  fetchReport(DATA_URL, controller.signal)
    .catch((error: FetchError) => {
      if (!active || controller.signal.aborted) throw error
      if (error && (error.status === 404 || error.notJson || error instanceof SyntaxError))
        return fetchReport(DATA_URL_FALLBACK, controller.signal)
      throw error
    })
    .then((data) => finish({ turnData: data, turnFetchedAt: Date.now(), turnAttemptedAt: Date.now() }))
    .catch(() => {
      if (!active) return
      if (generation !== turnLoadGeneration) {
        release()
        return
      }
      finish({ turnAttemptedAt: Date.now() })
    })
    .finally(() => {
      if (active) {
        release()
      }
    })
}

// Versioned aliases survive hot reloads where the canonical route is still
// owned by an older generation; both land on the same board.
const BOARD_URL = '/skill-eval/board/' + DATA_VERSION
const CONFIG_URL = BOARD_URL + '/config'

function pagePath(kind: 'board' | 'config'): string {
  try {
    const pages = store.get().data?.pages
    const value = pages && pages[kind]
    if (typeof value === 'string' && value) return value
  } catch {
    // fall back to the default route
  }
  try {
    const hint = settingsPageHint(kind)
    if (hint) return hint
  } catch {
    // settings may not be loaded yet
  }
  return kind === 'board' ? BOARD_URL : CONFIG_URL
}

function boardUrl() {
  try {
    return window.location.origin + pagePath('board')
  } catch {
    return pagePath('board')
  }
}

function configUrl() {
  try {
    return window.location.origin + pagePath('config')
  } catch {
    return pagePath('config')
  }
}

function openBoard() {
  try {
    window.open(boardUrl(), '_blank', 'noopener')
  } catch {
    // opening a tab is best effort; the link in the tooltip still works
  }
}

function openReport() {
  if (!ENABLE_POPUP) {
    openBoard()
    return
  }
  store.set((state) => ({ ...state, open: true }))
  load()
}

function setView(view: ReportView) {
  store.set((state) => ({ ...state, view }))
}

function closeReport() {
  store.set((state) => ({ ...state, open: false }))
}

function buildMarkdown(data: ReportData | null, lang = 'zh'): string {
  const t = TEXTS[lang === 'en' ? 'en' : 'zh']
  if (!data || !Array.isArray(data.skills) || data.skills.length === 0) return `# ${t.title}: ${t.empty}`
  const lines = [`# ${t.title}`, '']
  const plans = (data.loopPlans || []).slice(0, 3)
  if (plans.length > 0) {
    lines.push(`## ${lang === 'zh' ? '下一步建议' : 'Next steps'}`, '')
    for (const plan of plans) {
      if (!plan || plan.empty || !plan.skill) continue
      const score = plan.score || {}
      const top = plan.chosen && plan.chosen[0] ? adviceView(plan.chosen[0], lang) : null
      lines.push(
        `- \`${plan.skill}\` (${fmt(score.total)} ${score.grade || '?'}${plan.priority?.score != null ? ' · p' + fmt(plan.priority.score) : ''})${
          top ? ' — ' + top.title : ''
        }`,
      )
    }
    lines.push('')
  }
  for (const skill of data.skills) {
    const score: NonNullable<SkillData['score']> = skill.score || {}
    const dims: NonNullable<typeof score.dimensions> = score.dimensions || {}
    const ci = score.ci ? ` [95% CI ${fmt(score.ci.low)}–${fmt(score.ci.high)}]` : ''
    lines.push(`## \`${skill.skill}\` — ${fmt(score.total)}/100 (${score.grade || '?'})${ci}`)
    lines.push(
      `- ${t.skillDimensions}: ${t.dims.static} ${fmt(dims.static)} · ${t.dims.reliability} ${fmt(dims.reliability)} · ${t.dims.effectiveness} ${fmt(dims.effectiveness)} · ${t.dims.efficiency} ${fmt(dims.efficiency)}`,
    )
    const stats: NonNullable<SkillData['stats']> = skill.stats || {}
    lines.push(
      `- ${t.skillEvidence}: ${stats.loads || 0} ${t.loads} · ${stats.closed || 0} ${t.closed} · ${t.corr} ${pct(stats.correctionRate)} · ${t.err} ${pct(stats.errRate)} · ${t.latency} ${fmt(stats.p50LoadMs, 0)}ms`,
    )
    const advice = (skill.topAdvice && skill.topAdvice.length ? skill.topAdvice : skill.advice || []).slice(0, 3)
    for (const raw of advice) {
      const item = adviceView(raw, lang)
      lines.push(`- [${item.severity}] ${item.title} — ${item.evidence}`)
      if (item.fix) lines.push(`  ↳ ${item.fix}`)
    }
    lines.push('')
  }
  const mcpAdvice = (data.mcpAdvice || []).slice(0, 4)
  if (mcpAdvice.length > 0) {
    lines.push(`## ${t.mcpFix}`, '')
    for (const raw of mcpAdvice) {
      const item = adviceView(raw, lang)
      lines.push(`- [${item.severity}] ${item.title} — ${item.evidence}`)
      if (item.fix) lines.push(`  ↳ ${item.fix}`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
