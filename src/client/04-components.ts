// ------------------------------------------------------------- components
const FOCUSABLE_SELECTOR =
  'button,[href],input,select,textarea,summary,audio[controls],video[controls],[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])'

/** Keep Tab / Shift+Tab cycling inside an aria-modal dialog root. */
function trapDialogFocus(event: import('react').KeyboardEvent, root: HTMLElement | null) {
  if (event.key !== 'Tab' || !root) return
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

const REPORT_VIEWS: ReportView[] = ['skills', 'steps', 'runs', 'mcp', 'dev']

/** Shared roving-tabindex tab strip used by both BoardPanel and ReportOverlay. */
function TabList(props: {
  idPrefix: string
  controlsId: string
  active: ReportView
  onSelect: (view: ReportView) => void
  t: Texts
}) {
  const { idPrefix, controlsId, active, onSelect, t } = props
  return h(
    'div',
    { className: 'sev-tabs', role: 'tablist' },
    REPORT_VIEWS.map((view) =>
      h(
        'button',
        {
          key: view,
          type: 'button',
          role: 'tab',
          id: idPrefix + view,
          'aria-controls': controlsId,
          'aria-selected': active === view,
          tabIndex: active === view ? 0 : -1,
          className: 'sev-tab' + (active === view ? ' sev-tab--on' : ''),
          onClick: () => onSelect(view),
          onKeyDown: (event: import('react').KeyboardEvent) => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
            event.preventDefault()
            const index = REPORT_VIEWS.indexOf(view)
            const next =
              REPORT_VIEWS[(index + (event.key === 'ArrowRight' ? 1 : REPORT_VIEWS.length - 1)) % REPORT_VIEWS.length]
            onSelect(next)
            const target = typeof document !== 'undefined' ? document.getElementById(idPrefix + next) : null
            if (target) target.focus()
          },
        },
        t.tabs[view],
      ),
    ),
  )
}

/** Shared clipboard copy feedback state with unmount guard and reset timer cleanup. */
function useCopyFeedback(getText: () => string | null, resetMs = 1500) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  const copy = async () => {
    const text = getText()
    if (text === null) return
    const ok = await copyText(text)
    if (!mounted.current) return
    setState(ok ? 'copied' : 'failed')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), resetMs)
  }
  return { state, copy }
}

function svgIcon(size: number | undefined, children: ReactNode) {
  const s = size || 14
  return h(
    'svg',
    {
      viewBox: '0 0 24 24',
      width: s,
      height: s,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
      style: { display: 'block', flex: 'none' },
    },
    children,
  )
}

function GaugeIcon(props: { size?: number }) {
  const size = props?.size || 16
  return h(
    'svg',
    { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
    h('path', {
      d: 'M4 17a8 8 0 0 1 16 0',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
    }),
    h('path', { d: 'M12 17l4.5-5.5', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
    h('circle', { cx: 12, cy: 17, r: 1.6, fill: 'currentColor' }),
  )
}

function SearchIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('circle', { key: 'c', cx: 11, cy: 11, r: 7 }),
    h('path', { key: 'p', d: 'M20 20l-3.5-3.5' }),
  ])
}

function RefreshIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('path', { key: 'p1', d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
    h('path', { key: 'p2', d: 'M20 4v5h-5' }),
  ])
}

function SlidersIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('path', { key: 'p1', d: 'M4 7h10M18 7h2M4 17h4M12 17h8' }),
    h('circle', { key: 'c1', cx: 16, cy: 7, r: 2 }),
    h('circle', { key: 'c2', cx: 10, cy: 17, r: 2 }),
  ])
}

function CopyIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('rect', { key: 'r', x: 9, y: 9, width: 11, height: 11, rx: 2 }),
    h('path', { key: 'p', d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }),
  ])
}

function CodeIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('path', { key: 'p1', d: 'M8 7l-4 5 4 5' }),
    h('path', { key: 'p2', d: 'M16 7l4 5-4 5' }),
  ])
}

function DownloadIcon(props: { size?: number }) {
  return svgIcon(props?.size || 14, [
    h('path', { key: 'p1', d: 'M12 3v12m0 0l-4-4m4 4l4-4' }),
    h('path', { key: 'p2', d: 'M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }),
  ])
}

function TraceIcon(props: { size?: number }) {
  return svgIcon(props?.size || 13, [h('path', { key: 'p1', d: 'M3 12h4l3-7 4 14 3-7h4' })])
}

function CloseIcon(props: { size?: number }) {
  return svgIcon(props?.size || 15, [h('path', { key: 'p', d: 'M6 6l12 12M18 6L6 18' })])
}

function BoardSkeleton(props: { label: string }) {
  return h(
    'div',
    { className: 'sev-skeleton', role: 'status', 'aria-busy': 'true' },
    h('span', { className: 'sev-sr-only' }, props.label),
    h(
      'div',
      { className: 'sev-skel-card' },
      h(
        'div',
        { className: 'sev-skel-row' },
        h('i', { className: 'sev-skel-line sev-skel-line--w40' }),
        h('i', { className: 'sev-skel-line sev-skel-line--pill' }),
      ),
      h('div', { className: 'sev-skel-dims' }, h('i', null), h('i', null), h('i', null), h('i', null)),
      h('i', { className: 'sev-skel-line sev-skel-line--w80' }),
    ),
    h(
      'div',
      { className: 'sev-skel-card' },
      h(
        'div',
        { className: 'sev-skel-row' },
        h('i', { className: 'sev-skel-line sev-skel-line--w30' }),
        h('i', { className: 'sev-skel-line sev-skel-line--pill' }),
      ),
      h('div', { className: 'sev-skel-dims' }, h('i', null), h('i', null), h('i', null), h('i', null)),
      h('i', { className: 'sev-skel-line sev-skel-line--w60' }),
    ),
  )
}
