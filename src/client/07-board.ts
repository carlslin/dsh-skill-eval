// ------------------------------------------------------------- main panel
// Same placement as the context plugin: a sidebar panel icon + a main panel
// keyed by the same id. This is the board's primary home inside DSH.
function PanelIcon(props: { size?: number; active?: boolean }) {
  const size = props && Number(props.size) > 0 ? Number(props.size) : 18
  const active = props && props.active === true
  return h('span', { style: { display: 'inline-flex', opacity: active ? 1 : 0.72 } }, h(GaugeIcon, { size }))
}

function exportCsvFromReport(data: ReportData | null): void {
  if (!data || !Array.isArray(data.skills)) return
  const headers = ['skill', 'total', 'grade', 'static', 'reliability', 'effectiveness', 'efficiency', 'loads', 'closed']
  const escapeCell = (value: unknown) => {
    if (value === null || value === undefined) return ''
    const text = String(value)
    return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
  }
  const rows = data.skills.map((skill) => {
    const score = skill.score || {}
    const dims = score.dimensions || {}
    const stats = skill.stats || {}
    return [
      skill.skill,
      score.total ?? '',
      score.grade ?? '',
      dims.static ?? '',
      dims.reliability ?? '',
      dims.effectiveness ?? '',
      dims.efficiency ?? '',
      stats.loads ?? 0,
      stats.closed ?? 0,
    ]
      .map(escapeCell)
      .join(',')
  })
  const csv = [headers.join(','), ...rows].join('\n') + '\n'
  try {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'skill-eval-report.csv'
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch {
    // download is best effort
  }
}

function NextStepsCard(props: {
  plans: NonNullable<ReportData['loopPlans']>
  t: Texts
  lang: string
  onFocus: (skill: string) => void
}) {
  const { plans, t, lang, onFocus } = props
  const items = (plans || []).filter((plan) => plan && !plan.empty && plan.skill).slice(0, 3)
  if (items.length === 0) return null
  return h(
    'section',
    { className: 'sev-next-card' },
    h('div', { className: 'sev-next-head' }, h('b', null, t.nextStepsTitle), h('span', null, String(items.length))),
    h(
      'div',
      { className: 'sev-next-list' },
      items.map((plan) => {
        const top = plan.chosen && plan.chosen[0] ? adviceView(plan.chosen[0], lang) : null
        const score = plan.score || {}
        return h(
          'div',
          { className: 'sev-next-row', key: String(plan.skill) },
          h(
            'div',
            { className: 'sev-next-main' },
            h(
              'b',
              null,
              `${plan.skill} · ${fmt(score.total)} ${score.grade || '?'}` +
                (plan.priority?.score != null ? ` · ${t.nextStepsPriority} ${fmt(plan.priority.score)}` : '') +
                (plan.budget != null ? ` · ${t.nextStepsBudget} ${plan.budget}` : ''),
            ),
            top ? h('span', null, top.title) : null,
          ),
          h(
            'button',
            { type: 'button', className: 'sev-trace', onClick: () => onFocus(String(plan.skill)) },
            t.nextStepsView,
          ),
        )
      }),
    ),
  )
}

function ValidityDetails(props: { data: ReportData | null; t: Texts; lang: string }) {
  const { data, t, lang } = props
  const validity = data?.validity
  const edits = (data?.edits || []).slice(0, 8)
  if (!validity && edits.length === 0) return null
  const canSay = lang === 'zh' && validity?.canSayZh ? validity.canSayZh : validity?.canSay || []
  const cannotSay = lang === 'zh' && validity?.cannotSayZh ? validity.cannotSayZh : validity?.cannotSay || []
  return h(
    'details',
    { className: 'sev-panel-details sev-card' },
    h('summary', null, t.validityTitle),
    h(
      'div',
      { className: 'sev-details-grid' },
      canSay.length > 0
        ? h(
            'div',
            { className: 'sev-details-block' },
            h('b', null, t.canSayLabel),
            h(
              'ul',
              null,
              canSay.map((line, idx) => h('li', { key: String(idx) }, line)),
            ),
          )
        : null,
      cannotSay.length > 0
        ? h(
            'div',
            { className: 'sev-details-block' },
            h('b', null, t.cannotSayLabel),
            h(
              'ul',
              null,
              cannotSay.map((line, idx) => h('li', { key: String(idx) }, line)),
            ),
          )
        : null,
      edits.length > 0
        ? h(
            'div',
            { className: 'sev-details-block' },
            h('b', null, t.ledgerLabel),
            h(
              'ul',
              null,
              edits.map((edit, idx) =>
                h(
                  'li',
                  { key: String(edit.at || idx) + '-' + idx },
                  `[${edit.verdict || '?'}] ${edit.skill || ''} · ${edit.dimension || 'static'}` +
                    (edit.hypothesis ? ` — ${String(edit.hypothesis).slice(0, 60)}` : ''),
                ),
              ),
            ),
          )
        : null,
    ),
  )
}

function BoardPanel() {
  const state = useStore()
  const { lang, t } = useLang()
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyJsonTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  const [configOpen, setConfigOpen] = useState(false)
  const configOpenerRef = useRef<Element | null>(null)
  const configDialogRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    acquireReport()
    ensureReport()
    return () => {
      releaseReport()
      mounted.current = false
      if (copyTimer.current) clearTimeout(copyTimer.current)
      if (copyJsonTimer.current) clearTimeout(copyJsonTimer.current)
    }
  }, [])
  // Escape closes the in-panel settings dialog; the web config page stays as a
  // second surface but is unreachable from the desktop shell (window.open is
  // denied there), so the dialog is the entry point that always works.
  useEffect(() => {
    if (!configOpen) return undefined
    if (configDialogRef.current && typeof configDialogRef.current.focus === 'function') {
      configDialogRef.current.focus()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfigOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      const opener = configOpenerRef.current
      configOpenerRef.current = null
      if (opener instanceof HTMLElement) opener.focus()
    }
  }, [configOpen])
  const data = state.data
  const skills = (data && data.skills) || []
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [copyJsonState, setCopyJsonState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const query = state.query || ''
  const onlyActionable = state.onlyActionable === true
  const hideProvisional = state.hideProvisional === true
  const sortBy: SortBy = state.sortBy || 'default'
  const modelFilter = state.modelFilter || ''
  const timeRange: TimeRange = state.timeRange || 'all'
  const chartsCollapsed = state.chartsCollapsed === true
  const showModelMatrix = state.showModelMatrix === true
  const showUnusedCatalog = state.showUnusedCatalog === true
  const copy = async () => {
    // Before the first load there is nothing to hand over; copying empty text
    // and reporting success is worse than a disabled button.
    if (!data) return
    const ok = await copyText(buildMarkdown(data, lang))
    if (!mounted.current) return
    setCopyState(ok ? 'copied' : 'failed')
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopyState('idle'), 1600)
  }
  const copyJson = async () => {
    if (!data) return
    const ok = await copyText(JSON.stringify(data, null, 2))
    if (!mounted.current) return
    setCopyJsonState(ok ? 'copied' : 'failed')
    if (copyJsonTimer.current) clearTimeout(copyJsonTimer.current)
    copyJsonTimer.current = setTimeout(() => setCopyJsonState('idle'), 1600)
  }
  const setRange = (next: TimeRange) => {
    if (next === timeRange) return
    store.set((current) => ({ ...current, timeRange: next }))
    load()
  }
  // The dialog declares aria-modal, so Tab / Shift+Tab must not walk into the board behind it.
  const trapFocus = (event: import('react').KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return
    const root = event.currentTarget
    const focusable = [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
      (node) =>
        node.tabIndex >= 0 &&
        !(node as HTMLButtonElement).disabled &&
        !node.hidden &&
        !node.closest('[hidden]') &&
        (typeof getComputedStyle !== 'function' ||
          (getComputedStyle(node).display !== 'none' && getComputedStyle(node).visibility !== 'hidden')),
    )
    if (focusable.length === 0) {
      event.preventDefault()
      root.focus()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement
    if (!root.contains(active) || active === root) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
      return
    }
    if (event.shiftKey && active === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }
  const actionable = (data && data.validity && data.validity.coverage && data.validity.coverage.actionable) || 0
  const hasFix = (entry: SkillData) =>
    (entry.advice || []).some((item) => item.severity === 'critical' || item.severity === 'warning')
  const fixable = skills.filter(hasFix).length
  const loads = skills.reduce((total, entry) => total + (entry.stats?.loads || 0), 0)
  const scored = skills.map((entry) => entry.score?.total).filter(isNum)
  const average = scored.length > 0 ? scored.reduce((a, b) => a + b, 0) / scored.length : null
  const allModels = [
    ...new Set(skills.flatMap((entry) => Object.keys((entry.stats && entry.stats.models) || {}))),
  ].sort()
  const hasSelectedModel = Boolean(modelFilter && allModels.length >= 2 && allModels.includes(modelFilter))
  const activeModelFilter = hasSelectedModel ? modelFilter : ''
  useEffect(() => {
    if (!data || !modelFilter || hasSelectedModel) return
    store.set((current) => (current.modelFilter === modelFilter ? { ...current, modelFilter: '' } : current))
  }, [data, modelFilter, hasSelectedModel])
  const needle = query.trim().toLowerCase()
  const visibleSkills = skills
    .filter(
      (entry) =>
        (!onlyActionable || hasFix(entry)) &&
        (!hideProvisional || !(entry.score && entry.score.provisional)) &&
        (!activeModelFilter || Boolean(entry.stats && entry.stats.models && activeModelFilter in entry.stats.models)) &&
        (needle.length === 0 ||
          String(entry.skill ?? '')
            .toLowerCase()
            .includes(needle)),
    )
    .slice()
    .sort((a, b) => {
      if (sortBy === 'default') return 0
      if (sortBy === 'score-desc') return (b.score?.total ?? -1) - (a.score?.total ?? -1)
      if (sortBy === 'loads-desc') return (b.stats?.loads ?? 0) - (a.stats?.loads ?? 0)
      if (sortBy === 'recent') return (b.lastAt ?? 0) - (a.lastAt ?? 0)
      if (sortBy === 'tokens-desc') return (b.stats?.tokensPerLoad ?? 0) - (a.stats?.tokensPerLoad ?? 0)
      return (a.score?.total ?? 101) - (b.score?.total ?? 101)
    })
  const updated =
    data && data.generatedAt && Number.isFinite(Date.parse(data.generatedAt))
      ? new Date(data.generatedAt).toLocaleTimeString()
      : null
  const rankingNote =
    data && data.ranking ? (lang === 'zh' && data.ranking.noteZh ? data.ranking.noteZh : data.ranking.note) : null
  return h(
    'div',
    { className: 'sev-panel' },
    h('style', { key: 'sev-panel-style' }, STYLES + '\n' + PANEL_STYLES.join('\n')),
    h(
      'div',
      { className: 'sev-panel-inner' },
      h(
        'div',
        { className: 'sev-head', style: { borderBottom: 'none', padding: '0' } },
        h(
          'div',
          { className: 'sev-head-text' },
          h('div', { className: 'sev-title' }, t.title),
          h(
            'div',
            { className: 'sev-sub' },
            skills.length +
              ' ' +
              t.detailSkills +
              ' · ' +
              actionable +
              ' ' +
              t.detailActionable +
              (updated ? ' · ' + t.updated + ' ' + updated : ''),
          ),
        ),
        h(
          'div',
          { className: 'sev-head-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'sev-btn',
              title: t.rowConfigSummary,
              onClick: () => {
                configOpenerRef.current = typeof document !== 'undefined' ? document.activeElement : null
                setConfigOpen(true)
              },
            },
            h(SlidersIcon, { size: 13 }),
            t.config,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sev-btn',
              onClick: () => {
                load()
                if (timeRange !== 'all') loadTurnReport()
              },
              disabled: state.loading,
            },
            h(RefreshIcon, { size: 13 }),
            t.refresh,
          ),
          h(
            'button',
            { type: 'button', className: 'sev-btn sev-btn--primary', onClick: copy, disabled: !data },
            h(CopyIcon, { size: 13 }),
            h(
              'span',
              { role: 'status', 'aria-live': 'polite' },
              copyState === 'copied' ? t.copied : copyState === 'failed' ? t.copyFailed : t.copy,
            ),
          ),
          h('span', { className: 'sev-actions-sep', 'aria-hidden': 'true' }),
          h(
            'button',
            { type: 'button', className: 'sev-btn sev-btn--ghost', onClick: copyJson, disabled: !data },
            h(CodeIcon, { size: 13 }),
            h(
              'span',
              { role: 'status', 'aria-live': 'polite' },
              copyJsonState === 'copied' ? t.copied : copyJsonState === 'failed' ? t.copyFailed : t.copyJson,
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sev-btn sev-btn--ghost',
              onClick: () => exportCsvFromReport(data),
              disabled: !data || skills.length === 0,
            },
            h(DownloadIcon, { size: 13 }),
            t.exportCsv,
          ),
        ),
      ),
      h(
        'div',
        { className: 'sev-tabs', role: 'tablist' },
        (['skills', 'steps', 'runs', 'mcp', 'dev'] as ReportView[]).map((view) =>
          h(
            'button',
            {
              key: view,
              type: 'button',
              role: 'tab',
              id: 'sev-board-tab-' + view,
              'aria-controls': 'sev-board-view',
              'aria-selected': state.view === view,
              tabIndex: state.view === view ? 0 : -1,
              className: 'sev-tab' + (state.view === view ? ' sev-tab--on' : ''),
              onClick: () => setView(view),
              onKeyDown: (event: import('react').KeyboardEvent) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                event.preventDefault()
                const views: ReportView[] = ['skills', 'steps', 'runs', 'mcp', 'dev']
                const index = views.indexOf(view)
                const next = views[(index + (event.key === 'ArrowRight' ? 1 : views.length - 1)) % views.length]
                setView(next)
                const target = typeof document !== 'undefined' ? document.getElementById('sev-board-tab-' + next) : null
                if (target) target.focus()
              },
            },
            t.tabs[view],
          ),
        ),
      ),
      state.view !== 'steps'
        ? h(
            'div',
            { className: 'sev-kpis' },
            [
              { label: t.kpiSkills, value: String(skills.length), color: undefined },
              { label: t.kpiLoads, value: String(loads), color: undefined },
              {
                label: t.kpiFixable,
                value: String(fixable),
                color: fixable > 0 ? 'var(--dsw-alias-state-warn-primary, #d97706)' : undefined,
              },
              {
                label: t.kpiAvg,
                value: average === null ? '—' : fmt(average),
                color: average === null ? undefined : scoreColor(average),
              },
            ].map((item) =>
              h(
                'div',
                { className: 'sev-kpi', key: item.label },
                h('span', null, item.label),
                h('b', { style: item.color ? { color: item.color } : undefined }, item.value),
              ),
            ),
          )
        : null,
      state.loading && !data ? h(BoardSkeleton, { label: t.loading }) : null,
      state.view === 'skills' && data && (data.loopPlans || []).length > 0
        ? h(NextStepsCard, {
            plans: data.loopPlans || [],
            t,
            lang,
            onFocus: (name) => store.set((current) => ({ ...current, query: name, onlyActionable: false })),
          })
        : null,
      state.view === 'skills' && data
        ? h(
            Fragment,
            null,
            h(
              'div',
              { className: 'sev-charts-head' },
              h('span', { className: 'sev-section-label' }, t.chartsSection),
              h(
                'button',
                {
                  type: 'button',
                  className: 'sev-chip',
                  'aria-expanded': !chartsCollapsed,
                  onClick: () => store.set((current) => ({ ...current, chartsCollapsed: !current.chartsCollapsed })),
                },
                chartsCollapsed ? t.showCharts : t.hideCharts,
              ),
            ),
            chartsCollapsed ? null : h(SkillsCharts, { data, skills, t }),
          )
        : null,
      data && !data.scoring
        ? h('div', { className: 'sev-stale' }, h('b', null, t.staleTitle), h('span', null, t.staleHint))
        : null,
      state.error
        ? h('div', { className: 'sev-error' }, t.failed + ': ' + reportErrorText(state.error, t) + ' — ' + DATA_URL)
        : null,
      data && data.totals && data.totals.storeError
        ? h('div', { className: 'sev-error' }, t.storeError + ': ' + data.totals.storeError)
        : null,
      data && data.dev && data.dev.legacyMigration && skills.length === 0
        ? h(
            'div',
            { className: 'sev-note' },
            t.legacyMigrationHint +
              ' ' +
              (data.dev.legacyMigration.command || 'dsh-skill-eval-migrate --from default') +
              ' (/skill-eval migrate)',
          )
        : null,
      state.view === 'skills' && rankingNote ? h('div', { className: 'sev-note' }, rankingNote) : null,
      state.view === 'skills' &&
        data &&
        data.catalog &&
        ((data.catalog.totalSkills || 0) > 0 ||
          data.catalog.scanStatus === 'failed' ||
          data.catalog.complete === false ||
          data.catalog.discoveryComplete === false)
        ? h(CatalogAuditBar, {
            catalog: data.catalog,
            t,
            expanded: showUnusedCatalog,
            onToggle: () => store.set((current) => ({ ...current, showUnusedCatalog: !current.showUnusedCatalog })),
          })
        : null,
      state.view === 'skills'
        ? h(
            'div',
            { className: 'sev-filterbar' },
            h(
              'div',
              { className: 'sev-search-wrap' },
              h(SearchIcon, { size: 14 }),
              h('input', {
                type: 'search',
                className: 'sev-search',
                value: query,
                placeholder: t.searchPlaceholder,
                'aria-label': t.searchPlaceholder,
                onChange: (event) => {
                  const value = event.target.value
                  store.set((current) => ({ ...current, query: value }))
                },
              }),
            ),
            h(
              'select',
              {
                className: 'sev-select',
                'aria-label': t.sortLabel,
                value: sortBy,
                onChange: (event: import('react').ChangeEvent<HTMLSelectElement>) => {
                  const value = event.target.value as SortBy
                  store.set((current) => ({ ...current, sortBy: value }))
                },
              },
              (['default', 'score-asc', 'score-desc', 'loads-desc', 'recent', 'tokens-desc'] as SortBy[]).map((key) =>
                h('option', { key, value: key }, t.sortOptions[key]),
              ),
            ),
            allModels.length >= 2
              ? h(
                  'select',
                  {
                    className: 'sev-select',
                    'aria-label': t.modelAll,
                    value: activeModelFilter,
                    onChange: (event: import('react').ChangeEvent<HTMLSelectElement>) => {
                      const value = event.target.value
                      store.set((current) => ({ ...current, modelFilter: value }))
                    },
                  },
                  h('option', { value: '' }, t.modelAll),
                  allModels.map((model) => h('option', { key: model, value: model }, model)),
                )
              : null,
            h(
              'div',
              { className: 'sev-seg-group' },
              (['all', '7d', '30d'] as TimeRange[]).map((range) =>
                h(
                  'button',
                  {
                    key: range,
                    type: 'button',
                    className: 'sev-chip' + (timeRange === range ? ' sev-chip--on' : ''),
                    'aria-pressed': timeRange === range,
                    onClick: () => setRange(range),
                  },
                  t.timeRanges[range],
                ),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'sev-chip' + (hideProvisional ? ' sev-chip--on' : ''),
                'aria-pressed': hideProvisional,
                onClick: () => store.set((current) => ({ ...current, hideProvisional: !current.hideProvisional })),
              },
              t.hideProvisional,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'sev-chip' + (onlyActionable ? ' sev-chip--on' : ''),
                'aria-pressed': onlyActionable,
                onClick: () => store.set((current) => ({ ...current, onlyActionable: !current.onlyActionable })),
              },
              t.onlyActionable + ' (' + fixable + ')',
            ),
            allModels.length >= 2
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'sev-chip' + (showModelMatrix ? ' sev-chip--on' : ''),
                    'aria-pressed': showModelMatrix,
                    onClick: () => store.set((current) => ({ ...current, showModelMatrix: !current.showModelMatrix })),
                  },
                  t.modelMatrix + ' (' + allModels.length + ')',
                )
              : null,
          )
        : null,
      state.view === 'skills' && showModelMatrix && allModels.length >= 2
        ? h(ModelMatrixCard, {
            skills: visibleSkills,
            models: (() => {
              const head = allModels.slice(0, 6)
              if (activeModelFilter && !head.includes(activeModelFilter) && allModels.includes(activeModelFilter)) {
                return [...head.slice(0, 5), activeModelFilter]
              }
              return head
            })(),
            totalModels: allModels.length,
            t,
          })
        : null,
      h(
        'div',
        { role: 'tabpanel', id: 'sev-board-view', 'aria-labelledby': 'sev-board-tab-' + state.view },
        state.view === 'skills'
          ? h(
              Fragment,
              null,
              !state.loading && !state.error && skills.length === 0
                ? h('div', { className: 'sev-empty' }, t.empty)
                : visibleSkills.length === 0
                  ? h('div', { className: 'sev-empty' }, t.noMatch)
                  : h(
                      'div',
                      { className: 'sev-card-list' },
                      visibleSkills.map((skill) =>
                        h(SkillCard, {
                          key: skill.skill,
                          skill,
                          t,
                          lang,
                          onTrace: (name) =>
                            store.set((current) => ({
                              ...current,
                              view: 'steps',
                              stepFilter: name,
                              stepSessionFilter: '',
                            })),
                        }),
                      ),
                    ),
              h(ValidityDetails, { data, t, lang }),
            )
          : state.view === 'steps'
            ? h(StepsView, {
                data,
                t,
                filter: state.stepFilter || '',
                onlyIssues: state.stepOnlyIssues === true,
                sessionFilter: state.stepSessionFilter || '',
                onFilter: (name) => store.set((current) => ({ ...current, stepFilter: name })),
                onToggleIssues: () => store.set((current) => ({ ...current, stepOnlyIssues: !current.stepOnlyIssues })),
                onClearSession: () => store.set((current) => ({ ...current, stepSessionFilter: '' })),
              })
            : state.view === 'runs'
              ? h(RunsView, {
                  data,
                  t,
                  onSelectSession: (sessionId) =>
                    store.set((current) => ({
                      ...current,
                      view: 'steps',
                      stepFilter: '',
                      stepSessionFilter: sessionId,
                    })),
                })
              : state.view === 'mcp'
                ? h(McpView, { data, t, lang })
                : h(DevView, { data, t }),
      ),
    ),
    configOpen
      ? h(
          'div',
          {
            className: 'sev-backdrop',
            role: 'presentation',
            onMouseDown: (event: import('react').MouseEvent) => {
              if (event.target === event.currentTarget) setConfigOpen(false)
            },
          },
          h(
            'div',
            {
              className: 'sev-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t.config,
              ref: configDialogRef,
              tabIndex: -1,
              onKeyDown: trapFocus,
            },
            h(
              'header',
              { className: 'sev-head' },
              h(
                'div',
                { className: 'sev-head-text' },
                h('div', { className: 'sev-title' }, t.config),
                h('div', { className: 'sev-sub' }, t.rowConfigSummary),
              ),
              h(
                'div',
                { className: 'sev-head-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'sev-btn sev-btn--icon',
                    onClick: () => setConfigOpen(false),
                    'aria-label': t.close,
                    title: t.close,
                  },
                  h(CloseIcon, { size: 14 }),
                ),
              ),
            ),
            h('div', { className: 'sev-body' }, h(SettingsForm, { webOpen: false, inDialog: true })),
          ),
        )
      : null,
  )
}

const PANEL_STYLES = [
  '.sev-panel{height:100%;overflow:auto;box-sizing:border-box;padding:20px 24px 32px;color:var(--dsw-alias-label-primary, #18181b);font-size:13px;line-height:1.5;background:var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, #fafafa))}',
  '.sev-panel-inner{width:100%;max-width:1080px;min-width:0;margin:0 auto;display:flex;flex-direction:column;gap:12px}',
  '.sev-panel .sev-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}',
  '.sev-panel .sev-tabs{margin-top:0}',
  '.sev-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--dsw-alias-border-l2, #e4e4e7);border-radius:10px;background:var(--dsw-alias-bg-layer-1, #ffffff);overflow:hidden}',
  '.sev-filterbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:4px 0 0}',
  '.sev-search-wrap{position:relative;flex:1;min-width:180px;display:flex;align-items:center}',
  '.sev-search-wrap svg{position:absolute;left:10px;color:var(--dsw-alias-label-secondary, #52525b);pointer-events:none}',
  '.sev-search{width:100%;height:30px;padding:0 10px 0 30px;border:1px solid var(--dsw-alias-border-l2, #e4e4e7);border-radius:6px;background:var(--dsw-alias-bg-layer-1, #ffffff);color:inherit;font:inherit;font-size:12px;box-sizing:border-box}',
  '.sev-search:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary, #4d6bfe);outline-offset:1px}',
  '@media(max-width:640px){.sev-panel{padding:16px 12px 24px}.sev-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.sev-kpi:nth-child(2){border-right:none}.sev-kpi:nth-child(1),.sev-kpi:nth-child(2){border-bottom:1px solid var(--dsw-alias-border-l1, #e4e4e7)}}',
]

function FooterAction(props: { wide?: boolean }) {
  const { t } = useLang()
  const wide = props && props.wide !== false
  return h(
    Fragment,
    null,
    h('style', { key: 'sev-footer-style' }, STYLES),
    h(
      'button',
      {
        type: 'button',
        className: wide ? 'sev-btn' : 'sev-btn sev-btn--icon',
        title: t.open,
        'aria-label': t.open,
        onClick: openReport,
      },
      h(GaugeIcon, { size: 16 }),
      wide ? h('span', null, t.open) : null,
    ),
  )
}

function DimensionBar(props: { label: string; value: number | null | undefined }) {
  const value = props.value
  const width = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0
  return h(
    'div',
    { className: 'sev-dim' },
    h(
      'div',
      { className: 'sev-dim-head' },
      h('span', { className: 'sev-dim-label' }, props.label),
      h('b', null, fmt(value)),
    ),
    h('span', { className: 'sev-dim-track' }, h('i', { style: { width: width + '%', background: scoreColor(value) } })),
  )
}

function evidenceChips(
  skill: SkillData,
  t: Texts,
): Array<{ key: string; label: string; title?: string; tone?: 'good' | 'warn' | 'danger' }> {
  const stats: NonNullable<SkillData['stats']> = skill.stats || {}
  const chips: Array<{ key: string; label: string; title?: string; tone?: 'good' | 'warn' | 'danger' }> = []
  if ((stats.feedbackTotal || 0) > 0) {
    chips.push({
      key: 'feedback',
      label: t.feedback + ' +' + (stats.feedback?.positive || 0) + '/-' + (stats.feedback?.negative || 0),
      title: t.evidenceTips.feedback,
      tone:
        (stats.feedback?.negative || 0) > (stats.feedback?.positive || 0)
          ? 'warn'
          : (stats.feedback?.positive || 0) > 0
            ? 'good'
            : undefined,
    })
  }
  const o = stats.outcomes
  const produced =
    (o?.deliverables || 0) +
    (o?.workspaceChanges || 0) +
    (o?.jobsSettled || 0) +
    (o?.tasksCompleted || 0) +
    (o?.workflowRuns || 0)
  if (produced > 0) {
    chips.push({
      key: 'outcomes',
      label: t.outcomes + ' ' + produced,
      title: t.evidenceTips.outcomes,
      tone: 'good',
    })
  }
  if ((stats.approvals?.asked || 0) > 0 || (stats.approvals?.rejected || 0) > 0) {
    chips.push({
      key: 'approvals',
      label: t.approvals + ' ' + (stats.approvals?.rejected || 0) + '/' + (stats.approvals?.decided || 0),
      title: t.evidenceTips.approvals,
      tone: (stats.approvals?.rejected || 0) > 0 ? 'warn' : undefined,
    })
  }
  if ((stats.compactions || 0) > 0) {
    chips.push({
      key: 'compactions',
      label: t.compactions + ' ' + stats.compactions,
      title: t.evidenceTips.compactions,
      tone: 'warn',
    })
  }
  const modelKeys = Object.keys(stats.models || {})
  if (modelKeys.length > 0)
    chips.push({ key: 'model', label: t.model + ' ' + modelKeys[0], title: t.evidenceTips.model })
  const security = skill.security
  if (security && (security.critical || security.warning)) {
    chips.push({
      key: 'security',
      label: t.security + ' ' + ((security.critical ?? 0) + (security.warning ?? 0)),
      title: t.evidenceTips.security,
      tone: 'danger',
    })
  }
  const impact = skill.editImpact
  if (impact) {
    const deltaValue = typeof impact.delta === 'number' ? impact.delta : null
    const delta = deltaValue === null ? '—' : (deltaValue > 0 ? '+' : '') + fmt(deltaValue)
    const verdict = !impact.significant
      ? t.evidenceNotSig
      : impact.direction === 'improved'
        ? t.evidenceImproved
        : impact.direction === 'regressed'
          ? t.evidenceRegressed
          : ''
    chips.push({
      key: 'edit',
      label:
        t.editImpact + ' ' + fmt(impact.before?.score) + '→' + fmt(impact.after?.score) + ' (' + delta + ')' + verdict,
      title: impact.hypothesis || impact.dimension || t.evidenceTips.edit,
      tone: impact.significant
        ? impact.direction === 'improved'
          ? 'good'
          : impact.direction === 'regressed'
            ? 'danger'
            : undefined
        : undefined,
    })
  }
  const versions = Array.isArray(skill.versions) ? skill.versions : []
  if (versions.length > 1) {
    const prev = versions[versions.length - 2]
    const cur = versions[versions.length - 1]
    const d = typeof cur.delta === 'number' ? (cur.delta > 0 ? '+' : '') + fmt(cur.delta) : null
    const label =
      cur.label +
      ' · ' +
      fmt(prev.score) +
      '→' +
      fmt(cur.score) +
      (d ? ' (' + d + ')' : '') +
      (cur.regressed ? ' · ' + t.versionRegressed : '')
    chips.push({
      key: 'version',
      label,
      title: t.versionsLabel,
      tone: cur.regressed ? 'danger' : typeof cur.delta === 'number' && cur.delta >= 3 ? 'good' : undefined,
    })
  }
  return chips
}

function severityBadgeLabel(severity: unknown, t: Texts): string {
  if (severity === 'critical') return t.severityLabels.critical
  if (severity === 'warning') return t.severityLabels.warning
  return t.severityLabels.info
}

const SkillCard = memo(function SkillCard(props: {
  skill: SkillData
  t: Texts
  lang?: string
  onTrace?: (skill: string) => void
}) {
  const skill = props.skill
  const t = props.t
  const lang = props.lang || 'zh'
  const score: NonNullable<SkillData['score']> = skill.score || {}
  const dims: NonNullable<typeof score.dimensions> = score.dimensions || {}
  const stats: NonNullable<SkillData['stats']> = skill.stats || {}
  const advice = (skill.topAdvice && skill.topAdvice.length ? skill.topAdvice : skill.advice || []).slice(0, 3)
  const statItems: Array<{ key: string; label: string; value: string; tone?: 'warn' | 'danger' }> = [
    { key: 'loads', label: t.loads, value: String(stats.loads || 0) },
    { key: 'closed', label: t.closed, value: String(stats.closed || 0) },
    {
      key: 'corr',
      label: t.corr,
      value: pct(stats.correctionRate),
      tone: (stats.correctionRate || 0) > 0.25 ? 'danger' : (stats.correctionRate || 0) > 0 ? 'warn' : undefined,
    },
    {
      key: 'err',
      label: t.err,
      value: pct(stats.errRate),
      tone: (stats.errRate || 0) > 0.25 ? 'danger' : (stats.errRate || 0) > 0 ? 'warn' : undefined,
    },
    { key: 'lat', label: t.latency, value: fmt(stats.p50LoadMs, 0) + 'ms' },
  ]
  if (typeof stats.tokensPerLoad === 'number') {
    statItems.push({ key: 'tok', label: t.tokPerLoad, value: '≈' + stats.tokensPerLoad.toLocaleString() })
  }
  return h(
    'article',
    { className: 'sev-card' },
    h(
      'div',
      { className: 'sev-card-head' },
      h(
        'div',
        { className: 'sev-card-title-group' },
        h('div', { className: 'sev-name' }, skill.skill),
        score.provisional ? h('span', { className: 'sev-provisional' }, t.provisional) : null,
        score.ci
          ? h(
              'span',
              { className: 'sev-ci' },
              '95% CI ' + fmt(score.ci.low) + ' – ' + fmt(score.ci.high) + ' · n=' + (score.samples || 0),
            )
          : null,
      ),
      h(
        'div',
        { className: 'sev-card-right' },
        h(TrendSparkline, { trend: skill.trend, t }),
        h(
          'div',
          { className: 'sev-score-pill' },
          h('div', { className: 'sev-grade', style: { color: scoreColor(score.total) } }, score.grade || '?'),
          h('div', { className: 'sev-total', style: { color: scoreColor(score.total) } }, fmt(score.total)),
        ),
        h(CopySkillIssuesButton, { skill, t, lang }),
        h(
          'button',
          {
            type: 'button',
            className: 'sev-trace',
            title: t.stepTrace,
            'aria-label': t.stepTrace + ': ' + skill.skill,
            onClick: () => props.onTrace && props.onTrace(String(skill.skill)),
          },
          h(TraceIcon, { size: 12 }),
          t.stepTrace,
        ),
      ),
    ),
    h(
      'div',
      { className: 'sev-dims' },
      h(DimensionBar, { label: t.dims.static, value: dims.static }),
      h(DimensionBar, { label: t.dims.reliability, value: dims.reliability }),
      h(DimensionBar, { label: t.dims.effectiveness, value: dims.effectiveness }),
      h(DimensionBar, { label: t.dims.efficiency, value: dims.efficiency }),
    ),
    h(
      'div',
      { className: 'sev-meta' },
      statItems.map((item) =>
        h(
          'span',
          { key: item.key, className: 'sev-stat' + (item.tone ? ' sev-stat--' + item.tone : '') },
          h('b', null, item.value),
          ' ' + item.label,
        ),
      ),
    ),
    (() => {
      const chips = evidenceChips(skill, t)
      return chips.length
        ? h(
            'div',
            { className: 'sev-evidence' },
            chips.map((chip) =>
              h(
                'span',
                {
                  key: chip.key,
                  className: 'sev-chip' + (chip.tone ? ' sev-chip--' + chip.tone : ''),
                  title: chip.title,
                },
                chip.label,
              ),
            ),
          )
        : null
    })(),
    advice.length
      ? h(
          'ul',
          { className: 'sev-advice' },
          advice.map((raw, index) => {
            const item = adviceView(raw, lang)
            const sev = item.severity === 'critical' ? 'critical' : item.severity === 'warning' ? 'warning' : 'info'
            return h(
              'li',
              { key: item.id || String(index), style: { borderLeftColor: severityColor(sev) } },
              h(
                'div',
                { className: 'sev-advice-top' },
                h('span', { className: 'sev-sev-badge sev-sev-badge--' + sev }, severityBadgeLabel(sev, t)),
                h('b', null, item.title),
                h(CopyIssueButton, { item, target: t.issueSkill + ' `' + skill.skill + '`', t }),
              ),
              h('span', null, item.evidence),
              h('em', null, '↳ ' + item.fix),
            )
          }),
        )
      : h('div', { className: 'sev-meta' }, t.noAdvice),
    (() => {
      const moreAdvice = (skill.advice || []).slice(3)
      const failedChecks = (skill.staticQuality?.checks || []).filter(
        (check) => !check.skipped && (check.fraction ?? 0) < 1,
      )
      const editHistory = skill.editHistory || []
      const versions = Array.isArray(skill.versions) ? skill.versions : []
      const breakdown = (skill.modelBreakdown || []).filter(Boolean)
      const hasDetails =
        moreAdvice.length > 0 ||
        failedChecks.length > 0 ||
        editHistory.length > 0 ||
        versions.length > 1 ||
        breakdown.length > 1
      if (!hasDetails) return null
      return h(
        'details',
        { className: 'sev-card-details' },
        h('summary', null, t.detailsMore),
        h(
          'div',
          { className: 'sev-details-grid' },
          failedChecks.length > 0
            ? h(
                'div',
                { className: 'sev-details-block' },
                h('b', null, t.staticChecksLabel),
                h(
                  'ul',
                  null,
                  failedChecks.map((check) =>
                    h(
                      'li',
                      { key: String(check.id) },
                      `${check.label || check.id} (${fmt(check.points)}/${fmt(check.weight, 0)})`,
                    ),
                  ),
                ),
              )
            : null,
          editHistory.length > 0
            ? h(
                'div',
                { className: 'sev-details-block' },
                h('b', null, t.editHistoryLabel),
                h(
                  'ul',
                  null,
                  editHistory.map((point, index) => {
                    const d = typeof point.delta === 'number' ? (point.delta > 0 ? '+' : '') + fmt(point.delta) : '—'
                    return h(
                      'li',
                      { key: String(point.at || index) },
                      `${fmt(point.before?.score)} (${point.before?.loads || 0}) → ${fmt(point.after?.score)} (${point.after?.loads || 0}) Δ ${d}` +
                        (point.dimension ? ` · ${point.dimension}` : ''),
                    )
                  }),
                ),
              )
            : null,
          versions.length > 1
            ? h(
                'div',
                { className: 'sev-details-block' },
                h('b', null, t.versionsLabel),
                h(
                  'ul',
                  null,
                  versions.map((ver, index) => {
                    const tag = ver.hash ? ` [${String(ver.hash).slice(0, 6)}]` : ''
                    const scoreText =
                      ver.score === null || ver.score === undefined ? '—' : `${fmt(ver.score)} ${ver.grade || ''}`
                    const d = typeof ver.delta === 'number' ? ` (${ver.delta > 0 ? '+' : ''}${fmt(ver.delta)})` : ''
                    return h(
                      'li',
                      { key: String(ver.label || index) + '-' + index },
                      `${ver.label}${tag}: ${scoreText}${d} · ${ver.loads || 0} ${t.loads} · ${t.err} ${pct(ver.errRate)}` +
                        (ver.regressed ? ` · ${t.versionRegressed}` : ''),
                    )
                  }),
                ),
              )
            : null,
          breakdown.length > 1
            ? h(
                'div',
                { className: 'sev-details-block' },
                h('b', null, t.modelBreakdownLabel),
                h(
                  'ul',
                  null,
                  breakdown.map((row) =>
                    h(
                      'li',
                      { key: String(row.model) },
                      `${row.model}: ${fmt(row.score)} ${row.grade || '?'} · ${row.loads || 0} ${t.loads} · ${t.err} ${pct(row.errRate)}`,
                    ),
                  ),
                ),
              )
            : null,
          moreAdvice.length > 0
            ? h(
                'div',
                { className: 'sev-details-block' },
                h('b', null, t.moreAdviceLabel),
                h(
                  'ul',
                  null,
                  moreAdvice.map((raw, index) => {
                    const item = adviceView(raw, lang)
                    return h('li', { key: item.id || String(index) }, `[${item.severity}] ${item.title}`)
                  }),
                ),
              )
            : null,
        ),
      )
    })(),
  )
})

function CatalogAuditBar(props: {
  catalog: NonNullable<ReportData['catalog']>
  t: Texts
  expanded: boolean
  onToggle: () => void
}) {
  const { catalog, t, expanded, onToggle } = props
  const unused = Array.isArray(catalog.unused) ? catalog.unused : []
  const scanFailed = catalog.scanStatus === 'failed'
  const omittedCount = Number(catalog.omittedCount || 0)
  const complete = catalog.complete !== false && !scanFailed
  const discoveryComplete = catalog.discoveryComplete !== false
  const auditComplete = catalog.auditComplete !== false
  const hasState =
    typeof catalog.complete === 'boolean' ||
    typeof catalog.discoveryComplete === 'boolean' ||
    typeof catalog.auditComplete === 'boolean' ||
    typeof catalog.scanStatus === 'string'
  const scanLabel = scanFailed
    ? t.catalogScanFailed
    : catalog.scanStatus === 'partial'
      ? t.catalogScanPartial
      : catalog.scanStatus === 'findings'
        ? t.catalogScanFindings
        : catalog.scanStatus === 'empty'
          ? t.catalogScanEmpty
          : t.catalogScanPassed
  const stateSummaryParts: string[] = []
  if (hasState) {
    if (!complete || catalog.scanStatus === 'partial') {
      stateSummaryParts.push(t.catalogPartial)
      if (!discoveryComplete) stateSummaryParts.push(t.catalogDiscoveryIncomplete)
      if (!auditComplete) stateSummaryParts.push(t.catalogAuditIncomplete)
    } else {
      stateSummaryParts.push(t.catalogComplete)
    }
  }
  const stateSummary = stateSummaryParts.join(' · ')
  const baseSummary = scanFailed
    ? t.catalogScanFailed
    : `${catalog.totalSkills ?? 0} ` +
      t.catalogStats
        .replace('{unused}', String(catalog.unusedSkills ?? unused.length))
        .replace('{total}', Number(catalog.estimatedCatalogTokensPerTurn || 0).toLocaleString())
        .replace('{waste}', Number(catalog.unusedCatalogTokensPerTurn || 0).toLocaleString())
  const summary = stateSummary ? `${baseSummary} · ${stateSummary}` : baseSummary
  const stateRows: Array<[string, string]> = []
  if (hasState) {
    stateRows.push([
      t.catalogDiscovery,
      discoveryComplete ? t.catalogDiscoveryComplete : t.catalogDiscoveryIncompleteValue,
    ])
    stateRows.push([t.catalogAudit, auditComplete ? t.catalogAuditComplete : t.catalogAuditIncompleteValue])
    if (typeof catalog.scanStatus === 'string') stateRows.push([t.catalogScanStatus, scanLabel])
  }
  return h(
    'section',
    { className: 'sev-catalog-bar' },
    h(
      'div',
      { className: 'sev-catalog-head' },
      h(
        'div',
        { className: 'sev-catalog-meta' },
        h('b', null, t.catalogTitle),
        h(
          'span',
          { style: scanFailed ? { color: 'var(--dsw-alias-state-error-primary, #c92a2a)' } : undefined },
          summary,
        ),
      ),
      !scanFailed && unused.length > 0
        ? h(
            'button',
            {
              type: 'button',
              className: 'sev-chip' + (expanded ? ' sev-chip--on' : ''),
              'aria-expanded': expanded,
              onClick: onToggle,
            },
            expanded ? t.catalogUnusedHide : `${t.catalogUnusedToggle} (${catalog.unusedSkills ?? unused.length})`,
          )
        : null,
    ),
    !scanFailed && expanded && unused.length > 0
      ? h(
          Fragment,
          null,
          stateRows.length > 0
            ? h(
                'div',
                { className: 'sev-catalog-state' },
                stateRows.map(([label, value]) => h('span', { key: label }, h('b', null, label + ': '), value)),
              )
            : null,
          h(
            'div',
            { className: 'sev-table sev-table--catalog' },
            h(
              'div',
              { className: 'sev-tr sev-th' },
              t.catalogHead.map((label) => h('span', { key: label }, label)),
            ),
            unused.map((item) => {
              const flags: string[] = []
              if (item.modelInvocable === false) flags.push(t.catalogManualOnly)
              if (item.scanStatus === 'failed') flags.push(t.catalogScanFailed)
              else if (item.scanStatus === 'unavailable') flags.push(t.catalogUnavailable)
              if (item.security && (item.security.critical || 0) > 0)
                flags.push(`${t.security} ${item.security.critical}C`)
              if (item.security && (item.security.warning || 0) > 0)
                flags.push(`${t.security} ${item.security.warning}W`)
              if ((item.failedChecks || []).length > 0) flags.push(`${item.failedChecks?.length} check`)
              const bad = item.scanStatus === 'failed' || (item.security && (item.security.critical || 0) > 0)
              return h(
                'div',
                { className: 'sev-tr', key: String(item.skill) },
                h('span', { className: 'sev-strong', title: item.description || undefined }, item.skill),
                h('span', { className: 'sev-muted' }, item.source || '—'),
                h('span', null, item.modelInvocable === false ? '0' : `≈${item.catalogTokens ?? 0}`),
                h(
                  'span',
                  {
                    style:
                      item.staticScore !== null && item.staticScore !== undefined
                        ? { color: scoreColor(item.staticScore) }
                        : undefined,
                  },
                  item.staticScore === null || item.staticScore === undefined ? '—' : fmt(item.staticScore),
                ),
                h(
                  'span',
                  {
                    className: flags.length > 0 ? undefined : 'sev-muted',
                    style: bad ? { color: 'var(--dsw-alias-state-error-primary, #c92a2a)' } : undefined,
                  },
                  flags.join(' · ') || t.catalogOk,
                ),
              )
            }),
          ),
          omittedCount > 0
            ? h(
                'div',
                { className: 'sev-muted', style: { fontSize: '11.5px' } },
                t.catalogOmitted.replace('{count}', String(omittedCount)),
              )
            : null,
        )
      : null,
  )
}

function ModelMatrixCard(props: { skills: SkillData[]; models: string[]; totalModels: number; t: Texts }) {
  const { skills, models, totalModels, t } = props
  if (skills.length === 0 || models.length < 2) return null
  const hint =
    totalModels > models.length
      ? `${t.modelMatrixHint} · ${t.modelMatrixTruncated
          .replace('{shown}', String(models.length))
          .replace('{total}', String(totalModels))}`
      : t.modelMatrixHint
  return h(
    'section',
    { className: 'sev-card sev-matrix-card' },
    h(
      'header',
      { className: 'sev-card-head', style: { marginBottom: '10px' } },
      h('b', null, t.modelMatrixTitle),
      h('span', null, hint),
    ),
    h(
      'div',
      { className: 'sev-matrix-wrap' },
      h(
        'table',
        { className: 'sev-matrix' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, t.issueSkill),
            models.map((model) => h('th', { key: model }, model)),
          ),
        ),
        h(
          'tbody',
          null,
          skills.map((skill) => {
            const byModel = new Map((skill.modelBreakdown || []).map((row) => [String(row.model), row]))
            return h(
              'tr',
              { key: String(skill.skill) },
              h('td', { className: 'sev-strong' }, skill.skill),
              models.map((model) => {
                const row = byModel.get(model)
                if (!row) return h('td', { key: model, className: 'sev-muted' }, '—')
                return h(
                  'td',
                  { key: model },
                  h(
                    'div',
                    { className: 'sev-matrix-cell' },
                    h('b', { style: { color: scoreColor(row.score) } }, `${row.grade || '?'} ${fmt(row.score)}`),
                    h('small', null, `${row.loads || 0} ${t.loads} · ${pct(row.errRate)}`),
                  ),
                )
              }),
            )
          }),
        ),
      ),
    ),
  )
}

function DataTable(props: {
  head: string[]
  rows: ReactNode[][]
  empty: string
  variant?: string
  onRowClick?: (index: number) => void
}) {
  const { head, rows, empty, variant, onRowClick } = props
  if (rows.length === 0) return h('div', { className: 'sev-empty' }, empty)
  return h(
    'div',
    { className: 'sev-table' + (variant ? ' sev-table--' + variant : '') },
    h(
      'div',
      { className: 'sev-tr sev-th' },
      head.map((label) => h('span', { key: label }, label)),
    ),
    rows.map((cells, index) =>
      h(
        'div',
        {
          className: 'sev-tr' + (onRowClick ? ' sev-tr--click' : ''),
          key: String(index),
          role: onRowClick ? 'button' : undefined,
          tabIndex: onRowClick ? 0 : undefined,
          onClick: onRowClick ? () => onRowClick(index) : undefined,
          onKeyDown: onRowClick
            ? (event: import('react').KeyboardEvent) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onRowClick(index)
                }
              }
            : undefined,
        },
        cells.map((cell, cellIndex) =>
          h('span', { key: String(cellIndex), className: cellIndex === 0 ? 'sev-strong' : undefined }, cell),
        ),
      ),
    ),
  )
}

function RunsView(props: { data: ReportData | null; t: Texts; onSelectSession?: (sessionId: string) => void }) {
  const t = props.t
  const runs = (props.data && Array.isArray(props.data.runs) ? props.data.runs : []).slice(0, 12)
  return h(
    'div',
    { className: 'sev-card-list' },
    h(SessionActivityChart, { runs, t, solo: true }),
    h(
      'div',
      { className: 'sev-card' },
      h(
        'header',
        { className: 'sev-card-head', style: { marginBottom: '10px' } },
        h('b', null, t.tabs.runs),
        h('span', null, runs.length + ' ' + t.chartSessionsUnit),
      ),
      h(DataTable, {
        head: t.runsHead,
        empty: t.emptyRuns,
        onRowClick: props.onSelectSession
          ? (index) => {
              const sessionId = runs[index]?.sessionId
              if (sessionId && props.onSelectSession) props.onSelectSession(String(sessionId))
            }
          : undefined,
        rows: runs.map((run) => [
          String(run.sessionId || '').slice(-8),
          h(
            'b',
            { style: { color: scoreColor(run.score && run.score.total) } },
            fmt(run.score && run.score.total) +
              ' ' +
              ((run.score && run.score.grade) || '') +
              (run.score && run.score.ci ? '  [' + fmt(run.score.ci.low) + '–' + fmt(run.score.ci.high) + ']' : ''),
          ),
          String(run.loads || 0),
          String(run.toolCalls || 0),
          String(run.errors || 0),
        ]),
      }),
    ),
  )
}

function McpView(props: { data: ReportData | null; t: Texts; lang?: string }) {
  const t = props.t
  const lang = props.lang || 'zh'
  const data: ReportData = props.data || {}
  const servers = Array.isArray(data.mcpServers) ? data.mcpServers : []
  const advice = (Array.isArray(data.mcpAdvice) ? data.mcpAdvice : []).slice(0, 6)
  const failing: Array<{ server?: string; tool?: string; errors?: number; calls?: number }> = []
  for (const row of servers) {
    for (const tool of row.tools || []) {
      if ((tool.errors || 0) > 0) failing.push({ server: row.server, ...tool })
    }
  }
  const calls = servers.reduce((total, row) => total + (row.calls || 0), 0)
  const errors = servers.reduce((total, row) => total + (row.errors || 0), 0)
  // With nothing recorded, a chart card plus an empty table card reads as two
  // broken panels; one honest empty card is the whole state.
  if (servers.length === 0 || calls === 0) {
    return h(
      'div',
      { className: 'sev-card' },
      h('header', { className: 'sev-card-head' }, h('b', null, t.tabs.mcp)),
      h('div', { className: 'sev-empty' }, t.emptyMcp),
    )
  }
  const latency = (row: (typeof servers)[number]) =>
    row.p50Ms === null || row.p50Ms === undefined
      ? '—'
      : fmtMs(row.p50Ms) + ' / ' + (row.p95Ms === null || row.p95Ms === undefined ? '—' : fmtMs(row.p95Ms))
  return h(
    'div',
    { className: 'sev-card-list' },
    h(McpLatencyChart, {
      servers,
      t,
      thresholdMs: data.mcp && data.mcp.p95Ms,
    }),
    h(
      'div',
      { className: 'sev-card' },
      h(
        'header',
        { className: 'sev-card-head', style: { marginBottom: '10px' } },
        h('b', null, t.mcpHead[0]),
        h('span', null, servers.length + ' · ' + calls + ' ' + t.chartCalls + ' · ' + errors + ' ' + t.chartErrors),
      ),
      h(DataTable, {
        variant: 'mcp',
        head: t.mcpHead,
        empty: t.emptyMcp,
        rows: servers.map((row) => [
          row.server,
          h(
            'span',
            { className: 'sev-health' },
            h('i', { className: 'sev-grade', style: { color: scoreColor(row.health) } }, row.grade || '—'),
            fmt(row.health),
          ),
          String(row.calls || 0),
          pct(row.errorRate),
          latency(row),
        ]),
      }),
    ),
    advice.length > 0
      ? h(
          'div',
          { className: 'sev-card' },
          h('header', { className: 'sev-card-head', style: { marginBottom: '8px' } }, h('b', null, t.mcpFix)),
          h(
            'div',
            { className: 'sev-advice-list' },
            advice.map((raw, index) => {
              const item = adviceView(raw, lang)
              const sev = item.severity === 'critical' ? 'critical' : item.severity === 'warning' ? 'warning' : 'info'
              return h(
                'div',
                {
                  className: 'sev-advice-row',
                  key: item.id + '-' + index,
                  style: { borderLeftColor: severityColor(sev) },
                },
                h(
                  'div',
                  { className: 'sev-advice-top' },
                  h('span', { className: 'sev-sev-badge sev-sev-badge--' + sev }, severityBadgeLabel(sev, t)),
                  h('b', null, item.title),
                  h(CopyIssueButton, {
                    item,
                    target: 'MCP `' + (item.tool ? item.server + '/' + item.tool : item.server) + '`',
                    t,
                  }),
                ),
                h('em', null, '↳ ' + item.fix),
              )
            }),
          ),
        )
      : null,
    failing.length > 0
      ? h(
          'div',
          { className: 'sev-card' },
          h('header', { className: 'sev-card-head', style: { marginBottom: '8px' } }, h('b', null, t.mcpFailing)),
          h(
            'div',
            { className: 'sev-advice-list' },
            failing
              .slice(0, 8)
              .map((tool) =>
                h(
                  'div',
                  { className: 'sev-sub-row', key: tool.server + '/' + tool.tool },
                  h('span', null, tool.server + '/' + tool.tool),
                  h('b', null, (tool.errors || 0) + '/' + (tool.calls || 0)),
                ),
              ),
          ),
        )
      : null,
  )
}

function DevView(props: { data: ReportData | null; t: Texts }) {
  const t = props.t
  const data: ReportData = props.data || {}
  const scoring: NonNullable<ReportData['scoring']> = data.scoring || {}
  const totals: NonNullable<ReportData['totals']> = data.totals || {}
  const weights: Record<string, number | undefined> = scoring.weightsPercent || {}
  const th: NonNullable<typeof scoring.thresholds> = scoring.thresholds || {}
  const dev: NonNullable<ReportData['dev']> = data.dev || {}
  const rows = [
    [
      t.devLabels.weights,
      ['static', 'reliability', 'effectiveness', 'efficiency']
        .map((key) => key + ' ' + (weights[key] ?? '—'))
        .join(' · '),
    ],
    [
      t.devLabels.thresholds,
      'A≥' + (th.excellent ?? '—') + ' · B≥' + (th.good ?? '—') + ' · C≥' + (th.pass ?? '—') + ' · D≥60',
    ],
    [t.devLabels.minSamples, String(scoring.minSamples ?? '—')],
    [
      t.devLabels.totals,
      (totals.invocations ?? 0) +
        ' ' +
        t.devLoads +
        ' · ' +
        (totals.closed ?? 0) +
        ' ' +
        t.devClosed +
        ' · ' +
        (totals.open ?? 0) +
        ' ' +
        t.devOpen,
    ],
    [t.devLabels.dataDir, data.dataDir || '—'],
    [t.devLabels.api, DATA_URL],
    [
      t.devLabels.module,
      (dev.moduleVersion ?? '—') + ' / ' + (dev.diskVersion ?? '—') + (dev.skew ? ' ⚠ ' + t.devLabels.skew : ''),
    ],
    [t.devLabels.routes, String(dev.routes ?? '—') + ' · ' + t.devLabels.tools + ' ' + String(dev.tools ?? '—')],
    [t.devLabels.settingsFile, dev.settingsFile || '—'],
    [t.devLabels.warnings, String(dev.warnings ?? 0)],
    [t.devLabels.inspect, dev.inspectProvider ? t.devLabels.ok : '—'],
    [t.devLabels.store, totals.storeError ? String(totals.storeError) : t.devLabels.ok],
    [t.version, DATA_VERSION],
  ]
  return h(
    'div',
    { className: 'sev-card' },
    h('header', { className: 'sev-card-head', style: { marginBottom: '10px' } }, h('b', null, t.tabs.dev)),
    h(
      'div',
      { className: 'sev-kv' },
      rows.map(([label, value]) =>
        h('div', { className: 'sev-kv-row', key: label }, h('span', null, label), h('b', null, String(value))),
      ),
    ),
  )
}
