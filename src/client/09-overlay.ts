function ReportOverlay() {
  const state = useStore()
  const { lang, t } = useLang()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const openerRef = useRef<Element | null>(null)

  // Restore keyboard focus to whatever opened the popup, and keep Tab inside
  // the dialog while it is open (it declares aria-modal, so focus must not
  // wander behind the backdrop).
  useEffect(() => {
    if (!state.open) return undefined
    openerRef.current = typeof document !== 'undefined' ? document.activeElement : null
    if (dialogRef.current && typeof dialogRef.current.focus === 'function') {
      dialogRef.current.focus()
    }
    return () => {
      const opener = openerRef.current
      openerRef.current = null
      if (opener && typeof (opener as HTMLElement).focus === 'function') {
        try {
          ;(opener as HTMLElement).focus()
        } catch {
          // the opener may have unmounted
        }
      }
    }
  }, [state.open])

  const trapTab = (event: import('react').KeyboardEvent) => trapDialogFocus(event, dialogRef.current)

  useEffect(() => {
    if (!state.open) return undefined
    acquireReport()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeReport()
    }
    window.addEventListener('keydown', onKey)
    // Keep the numbers moving while a run is in progress. Windows only land
    // at turn end, so a live view shows new loads immediately and their
    // statistics right after the turn settles.
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      load({ force: false })
    }, REFRESH_MS)
    return () => {
      window.removeEventListener('keydown', onKey)
      clearInterval(timer)
      releaseReport()
    }
  }, [state.open])

  const { state: copyState, copy } = useCopyFeedback(() => buildMarkdown(state.data, lang), 1500)

  const data = state.data
  const skills = data && Array.isArray(data.skills) ? data.skills : []
  const totals = (data && data.totals) || {}

  return h(
    Fragment,
    null,
    h('style', { key: 'sev-style' }, STYLES),
    state.open
      ? h(
          'div',
          {
            className: 'sev-backdrop',
            role: 'presentation',
            onMouseDown: (event: import('react').MouseEvent) => {
              if (event.target === event.currentTarget) closeReport()
            },
          },
          h(
            'div',
            {
              className: 'sev-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': t.title,
              ref: dialogRef,
              tabIndex: -1,
              onKeyDown: trapTab,
            },
            h(
              'header',
              { className: 'sev-head' },
              h(
                'div',
                { className: 'sev-head-text' },
                h('div', { className: 'sev-title' }, t.title),
                h('div', { className: 'sev-sub' }, t.subtitle),
                h(TabList, {
                  idPrefix: 'sev-overlay-tab-',
                  controlsId: 'sev-overlay-view',
                  active: state.view,
                  onSelect: setView,
                  t,
                }),
              ),
              h(
                'div',
                { className: 'sev-head-actions' },
                h(
                  'button',
                  { type: 'button', className: 'sev-btn', onClick: () => load(), disabled: state.loading },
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
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'sev-btn sev-btn--icon',
                    onClick: closeReport,
                    'aria-label': t.close,
                    title: t.close,
                  },
                  h(CloseIcon, { size: 14 }),
                ),
              ),
            ),
            h(
              'div',
              {
                className: 'sev-body',
                role: 'tabpanel',
                id: 'sev-overlay-view',
                'aria-labelledby': 'sev-overlay-tab-' + state.view,
              },
              state.loading && !data ? h('div', { className: 'sev-empty' }, t.loading) : null,
              data && !data.scoring
                ? h('div', { className: 'sev-stale' }, h('b', null, t.staleTitle), h('span', null, t.staleHint))
                : null,
              state.error
                ? h(
                    'div',
                    { className: 'sev-error' },
                    t.failed + ': ' + reportErrorText(state.error, t) + ' — ' + DATA_URL,
                  )
                : null,
              state.view === 'skills'
                ? data && data.ranking
                  ? h(
                      'div',
                      { className: 'sev-note' },
                      lang === 'zh' && data.ranking.noteZh ? data.ranking.noteZh : data.ranking.note,
                    )
                  : null
                : null,
              state.view === 'skills'
                ? !state.loading && !state.error && skills.length === 0
                  ? h('div', { className: 'sev-empty' }, t.empty)
                  : skills.map((skill) =>
                      h(SkillCard, {
                        key: skill.skill,
                        skill,
                        t,
                        lang,
                        onTrace: (name) => store.set((current) => ({ ...current, view: 'steps', stepFilter: name })),
                      }),
                    )
                : state.view === 'steps'
                  ? h(StepsView, {
                      data,
                      t,
                      filter: state.stepFilter || '',
                      onFilter: (name) => store.set((current) => ({ ...current, stepFilter: name })),
                    })
                  : state.view === 'runs'
                    ? h(RunsView, { data, t })
                    : state.view === 'mcp'
                      ? h(McpView, { data, t, lang })
                      : h(DevView, { data, t }),
            ),
            h(
              'footer',
              { className: 'sev-foot' },
              h(
                'span',
                null,
                (totals.invocations || 0) + ' ' + t.loads + ' · ' + (totals.skills || 0) + ' ' + t.skillsWord,
              ),
              h(
                'span',
                { className: 'sev-foot-hint' },
                (data && data.scoring
                  ? Object.entries(data.scoring.weightsPercent || {})
                      .map(([key, value]) => key + ' ' + value)
                      .join('/') +
                    ' · A≥' +
                    ((data.scoring.thresholds || {}).excellent ?? 90) +
                    '  —  '
                  : '') +
                  t.footerHint +
                  ' · ' +
                  t.auto,
              ),
              h('span', { className: 'sev-foot-dir' }, (data && data.dataDir) || ''),
            ),
          ),
        )
      : null,
  )
}
