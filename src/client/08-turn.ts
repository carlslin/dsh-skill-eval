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
    h('style', { key: 'sev-turn-style' }, STYLES),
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
