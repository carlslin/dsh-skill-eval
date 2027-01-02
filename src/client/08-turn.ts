function scoreOf(data: ReportData | null, skill: string) {
  const entry = ((data && data.skills) || []).find((item) => item.skill === skill)
  return entry ? entry.score || {} : null
}

/**
 * The completed-turn strip: it reads the durable per-turn skill loads from
 * the report and renders only under turns that actually loaded a skill.
 */
// The slot owner supplies `useChat` as a prop. Split it into two wrapper
// components so the hook is never called conditionally: React compares the
// returned element type, so a host that stops passing the hook remounts the
// plain wrapper instead of changing this component's hook count.
/** Slot props from `conversation.chat.turnTail`; the host owns their shape. */
interface TurnSlotProps {
  sessionId?: string
  turn?: ClientCtx
  useChat?: (select: (snapshot: ClientCtx) => unknown) => unknown
  nodesSnapshot?: ClientCtx
}

function TurnSkillCard(props: TurnSlotProps) {
  return typeof props.useChat === 'function'
    ? h(TurnSkillCardWithChat, props as Parameters<typeof TurnSkillCardWithChat>[0])
    : h(TurnSkillCardPlain, { ...props })
}

function TurnSkillCardWithChat(props: TurnSlotProps & { useChat: NonNullable<TurnSlotProps['useChat']> }) {
  const nodesSnapshot = props.useChat((snapshot) => snapshot.nodes)
  return h(TurnSkillCardBody, { ...props, nodesSnapshot })
}

function TurnSkillCardPlain(props: TurnSlotProps) {
  return h(TurnSkillCardBody, props)
}

function turnNumberOf(turn: ClientCtx): number | null {
  if (!turn) return null
  if (typeof turn.turn === 'number') return turn.turn
  if (typeof turn.number === 'number') return turn.number
  if (typeof turn.index === 'number') return turn.index
  return null
}

function TurnSkillCardBody(props: TurnSlotProps) {
  const { sessionId, turn, nodesSnapshot } = props
  const { lang, t } = useLang()
  const state = useStore()
  const turnNumber = turnNumberOf(turn)
  const range = state.timeRange || 'all'

  const retryRef = useRef({ key: '', count: 0 })
  useEffect(() => {
    acquireReport()
    return () => releaseReport()
  }, [])
  useEffect(() => {
    ensureTurnReport()
  }, [sessionId, turnNumber, range])
  // ensureReport() has a 10 s warm-cache window; a turn that settles inside it
  // has no turnLoads row yet and would render nothing forever. Retry twice.
  const status = turn && typeof turn.status === 'string' ? turn.status.toLowerCase() : ''
  const turnInFlight = Boolean(status && /run|stream|pending|activ|progress/.test(status))
  useEffect(() => {
    if (turnNumber === null || turnInFlight) return undefined
    const data = turnReportData(state)
    const attemptedAt = range === 'all' ? state.fetchedAt : (state.turnFetchedAt ?? state.turnAttemptedAt ?? 0)
    if (!data || !Array.isArray(data.turnLoads)) {
      // Only retry an empty all-time snapshot after a fetch attempt; before the
      // first report arrives there is nothing to retry yet.
      if (data || !attemptedAt) return undefined
    } else if (data.turnLoads.some((row) => row.sessionId === sessionId && row.turn === turnNumber)) {
      return undefined
    }
    const key = sessionId + ':' + turnNumber
    if (retryRef.current.key !== key) retryRef.current = { key, count: 0 }
    if (retryRef.current.count >= 2) return undefined
    retryRef.current.count += 1
    const timer = setTimeout(() => {
      const current = store.get().timeRange || 'all'
      if (current === 'all') load({ force: false })
      else loadTurnReport({ force: false })
    }, 1200)
    return () => clearTimeout(timer)
  }, [
    sessionId,
    turn,
    turnNumber,
    turnInFlight,
    state.data,
    state.turnData,
    state.fetchedAt,
    state.turnFetchedAt,
    state.turnAttemptedAt,
    range,
  ])

  if (!turn) return null
  // `status` is 'closed' on current hosts; older/other builds may omit it or
  // use a different word, so only a clearly in-flight turn is skipped.
  if (turnInFlight) return null
  if (turnNumber === null) return null
  const data = turnReportData(state)
  const rows = ((data && data.turnLoads) || []).filter((row) => row.sessionId === sessionId && row.turn === turnNumber)
  if (rows.length === 0) return null

  let toolCalls: number | null = null
  let errors: number | null = null
  if (nodesSnapshot && typeof nodesSnapshot.values === 'function') {
    const inTurn = [...nodesSnapshot.values()].filter(
      (node: ClientCtx) => node && node.location && node.location.turn && node.location.turn.turn === turnNumber,
    )
    toolCalls = inTurn.filter((node: ClientCtx) => node.kind === 'tool-call').length
    // DSH's tool-call node payload is ToolChatData { root: ToolCallBlock }; the
    // error flag lives on the settled root block, not on data.isError.
    errors = inTurn.filter((node: ClientCtx) => node?.kind === 'tool-call' && node.data?.root?.isError === true).length
  }

  const skills = [...new Set(rows.flatMap((row) => row.skills ?? []))]
  const skillEntries = ((data && data.skills) || []).filter((entry) => skills.includes(String(entry.skill)))
  // One next fix per loaded skill: a turn can load several skills, and the
  // strip should surface each skill's own next move instead of a single
  // global winner. Cap at three so the strip stays readable.
  const nextSteps = skillEntries
    .map((entry) => {
      const first = (entry.advice || [])
        .filter((item) => item.severity === 'critical' || item.severity === 'warning')
        .sort((a, b) => (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1))[0]
      return first ? { ...adviceView(first, lang), skill: entry.skill } : null
    })
    .filter((step) => step !== null)
    .slice(0, 3)
  return h(
    Fragment,
    null,
    h('style', { key: 'sev-turn-style' }, STYLES + '\n' + TURN_STYLES),
    h(
      'div',
      { className: 'sev-turn sev-turn-strip' },
      h('span', { className: 'sev-turn-label' }, t.turnLabel),
      ...skills.map((skill) => {
        const score = scoreOf(data, skill)
        return h(
          'span',
          { className: 'sev-turn-chip', key: skill },
          h('b', null, skill),
          score && typeof score.total === 'number'
            ? h('i', { style: { color: scoreColor(score.total) } }, fmt(score.total) + ' ' + (score.grade || ''))
            : null,
        )
      }),
      toolCalls !== null
        ? h(
            'span',
            { className: 'sev-turn-meta' },
            toolCalls + ' ' + t.turnCalls + (errors ? ' · ' + errors + ' ' + t.turnErrors : ''),
          )
        : null,
      ...nextSteps.map((nextStep) =>
        h(
          'span',
          { className: 'sev-turn-next', key: 'next-' + nextStep.skill },
          t.turnNext + ' ',
          h('b', null, nextStep.skill),
          ' · ' +
            ((nextStep.dimension && t.dims[nextStep.dimension as keyof Texts['dims']]) ||
              nextStep.dimension ||
              'static') +
            ' · ' +
            nextStep.title,
        ),
      ),
      h(
        'details',
        { className: 'sev-turn-detail' },
        h('summary', null, t.turnDetail),
        ...skills.map((skill) => {
          const entry = ((data && data.skills) || []).find((item) => item.skill === skill)
          const advice = ((entry && entry.advice) || []).slice(0, 3)
          const history = ((data && data.edits) || []).filter((edit) => edit.skill === skill).slice(0, 3)
          return h(
            'div',
            { className: 'sev-turn-advice', key: 'advice-' + skill },
            h(
              'div',
              { className: 'sev-turn-advice-head' },
              h('b', null, skill),
              entry ? h(CopySkillIssuesButton, { skill: entry, t, lang }) : null,
            ),
            advice.length === 0
              ? h('span', null, t.noTurnAdvice)
              : advice.map((raw, index) => {
                  const item = adviceView(raw, lang)
                  const sev =
                    item.severity === 'critical' ? 'critical' : item.severity === 'warning' ? 'warning' : 'info'
                  return h(
                    'div',
                    { className: 'sev-turn-advice-item', key: item.id || String(index) },
                    h(
                      'div',
                      { className: 'sev-turn-advice-title' },
                      h('span', { className: 'sev-sev-badge sev-sev-badge--' + sev }, severityBadgeLabel(sev, t)),
                      h('span', null, item.title),
                    ),
                    item.fix ? h('em', null, '↳ ' + item.fix) : null,
                  )
                }),
            history.length > 0
              ? h(
                  'div',
                  { className: 'sev-turn-history', key: 'history-' + skill },
                  h('span', null, t.turnHistory + ' '),
                  ...history.map((edit, index) =>
                    h(
                      'span',
                      { key: (edit.at || '') + '-' + index },
                      (edit.verdict === 'accept' ? '✅ ' : edit.verdict === 'reject' ? '🚫 ' : '⚠️ ') +
                        (edit.dimension || 'static') +
                        (edit.hypothesis ? ' · ' + String(edit.hypothesis).slice(0, 60) : ''),
                    ),
                  ),
                )
              : null,
          )
        }),
      ),
    ),
  )
}

const TURN_STYLES = [
  '.sev-turn.sev-turn-strip{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:10px 0 2px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2, #e4e4e7);border-radius:12px;background:var(--dsw-alias-bg-layer-1, #ffffff);font-size:12px;color:var(--dsw-alias-label-secondary, #52525b);box-shadow:0 1px 2px rgba(0,0,0,.03)}',
  '.sev-turn-label{font-weight:650;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-turn-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border:1px solid var(--dsw-alias-border-l1, #e4e4e7);border-radius:999px;background:var(--dsw-alias-bg-layer-2, #f4f4f5)}',
  '.sev-turn-chip b{font-weight:600;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-turn-chip i{font-style:normal;font-weight:600;font-variant-numeric:tabular-nums}',
  '.sev-turn-meta{font-variant-numeric:tabular-nums}',
  '.sev-turn-next{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;background:var(--dsw-alias-bg-layer-2, #f4f4f5);color:var(--dsw-alias-label-secondary, #52525b);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.sev-turn-next b{font-weight:600;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-turn-history{display:flex;flex-direction:column;gap:3px;margin-top:6px;padding-top:6px;border-top:1px dashed var(--dsw-alias-border-l1, #e4e4e7)}',
  '.sev-turn-history span{opacity:.88}',
  '.sev-settings{display:flex;flex-direction:column;gap:14px;padding:2px 0 8px;font-size:12.5px;max-width:760px}',
  '.sev-settings-heading{font-size:16px;font-weight:700;letter-spacing:-0.015em;color:var(--dsw-alias-label-primary, #18181b);margin-bottom:1px}',
  '.sev-settings-sub{font-size:12.5px;color:var(--dsw-alias-label-secondary, #52525b);margin-top:-8px}',
  '.sev-settings-group{padding:16px 16px;border:1px solid var(--dsw-alias-border-l2, #e4e4e7);border-radius:10px;background:var(--dsw-alias-bg-layer-1, #ffffff)}',
  '.sev-settings-group h4{margin:0 0 8px;font-size:12.5px;font-weight:650;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-settings-row{display:grid;grid-template-columns:minmax(220px,1fr) 176px;align-items:center;gap:14px;padding:10px 0;border-bottom:1px solid color-mix(in srgb, var(--dsw-alias-border-l1, #e4e4e7) 60%, transparent)}',
  '.sev-settings-row:last-child{border-bottom:none;padding-bottom:2px}',
  '.sev-settings-label{display:flex;flex-direction:column;gap:2px;min-width:0}',
  '.sev-settings-label span{font-size:12.5px;font-weight:500;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-settings-label small{font-size:11.5px;color:var(--dsw-alias-label-secondary, #52525b);line-height:1.4}',
  '.sev-settings-control{display:grid;grid-template-columns:108px 60px;align-items:center;gap:8px;justify-content:end}',
  '.sev-settings-control em{font-style:normal;font-size:11.5px;color:var(--dsw-alias-label-secondary, #52525b);text-align:left;white-space:nowrap}',
  '.sev-settings-row input[type=number]{box-sizing:border-box;width:108px;height:30px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2, #d4d4d8);border-radius:6px;font:inherit;font-size:12.5px;background:var(--dsw-alias-bg-layer-1, #ffffff);color:var(--dsw-alias-label-primary, #18181b);text-align:right;font-variant-numeric:tabular-nums}',
  '.sev-settings-row input[type=number]:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary, #4d6bfe);outline-offset:1px}',
  '.sev-switch{position:relative;display:inline-flex;align-items:center;justify-content:flex-end;cursor:pointer}',
  '.sev-switch input{position:absolute;opacity:0;width:1px;height:1px}',
  '.sev-switch i{display:block;width:36px;height:20px;border-radius:999px;background:var(--dsw-alias-border-l2, #d4d4d8);transition:background .15s}',
  '.sev-switch i::after{content:"";display:block;width:16px;height:16px;margin:2px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.18);transition:transform .15s}',
  '.sev-switch input:checked + i{background:var(--dsw-alias-state-business-primary, #4d6bfe)}',
  '.sev-switch input:checked + i::after{transform:translateX(16px)}',
  '.sev-switch input:focus-visible + i{outline:2px solid var(--dsw-alias-state-business-primary, #4d6bfe);outline-offset:2px}',
  '.sev-settings-footer{position:sticky;bottom:-20px;z-index:2;display:flex;flex-direction:column;gap:8px;margin:8px -20px -20px;padding:12px 20px 18px;padding-bottom:18px;border-top:1px solid var(--dsw-alias-border-l2, #e4e4e7);background:var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1, #ffffff))}',
  '.sev-settings-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.sev-settings-status{color:var(--dsw-alias-state-success-primary, #16a34a);font-size:12px;font-weight:500}',
  '.sev-settings-status.sev-error{color:var(--dsw-alias-state-error-primary, #c92a2a)}',
  '.sev-turn-detail{flex-basis:100%;width:100%;margin:4px 0 0;padding-top:6px;border-top:1px dashed var(--dsw-alias-border-l1, #e4e4e7)}',
  '.sev-turn-detail summary{cursor:pointer;color:var(--dsw-alias-state-business-primary, #4d6bfe);font-weight:500}',
  '.sev-turn-detail[open] summary{margin-bottom:6px}',
  '.sev-turn-advice{display:grid;gap:6px;margin:6px 0 0;padding:8px 11px;border-left:2px solid var(--dsw-alias-border-l2, #d4d4d8);border-radius:0 10px 10px 0;background:var(--dsw-alias-bg-layer-2, #f4f4f5)}',
  '.sev-turn-advice + .sev-turn-advice{margin-top:8px}',
  '.sev-turn-advice b{display:block;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-turn-advice-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
  '.sev-turn-advice-item{display:grid;gap:2px}',
  '.sev-turn-advice-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-label-primary, #18181b)}',
  '.sev-turn-advice-item em{font-style:normal;font-size:11.5px;color:var(--dsw-alias-label-secondary, #52525b);padding-left:4px}',
  '@media(max-width:520px){.sev-settings-row{grid-template-columns:1fr;gap:8px}.sev-settings-control{justify-content:start}}',
].join('\n')
