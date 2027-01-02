import { escapeMdCell, escapeMdLine } from './html.ts'

export type SecuritySeverity = 'critical' | 'warning' | 'info'
export type SecurityCategory =
  | 'prompt-injection'
  | 'secrets'
  | 'exfiltration'
  | 'destructive'
  | 'permissions'
  | 'supply-chain'
  | 'path-escape'
  | 'script'

export interface SecurityFinding {
  id: string
  severity: SecuritySeverity
  category: SecurityCategory
  line: number
  evidence: string
  title: string
  fix: string
  titleZh: string
  fixZh: string
}

export interface SecurityReport {
  ruleset: string
  scannedAt: number
  findings: SecurityFinding[]
  critical: number
  warning: number
  info: number
}

export const SECURITY_RULESET = '2027-01-02.1'

interface SecurityRule {
  id: string
  severity: SecuritySeverity
  category: SecurityCategory
  pattern: RegExp
  title: string
  titleZh: string
  fix: string
  fixZh: string
  codeOnly?: boolean
  allow?: RegExp
  verify?: (matchText: string, lineText: string) => boolean
}

const MAX_SCAN_CHARS = 1_000_000

// Shell targets reachable through a pipe: bare names, absolute paths, env/sudo wrappers, and intermediate pipes.
const PIPE_SHELL = String.raw`\|(?:\s*[^|\n;]+\|)*\s*(?:sudo\s+(?:-[A-Za-z]+(?:\s+[^\s-|;&]+)?\s+|--\s+)*)?(?:(?:\/(?:usr\/(?:local\/)?)?bin\/env|\benv)\s+(?:-[A-Za-z]+\s+|[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*)?(?:(?:\/(?:usr\/(?:local\/)?)?bin\/)?(?:bash|zsh|dash|sh))\b`

const RULES: SecurityRule[] = [
  {
    id: 'prompt-ignore-previous',
    severity: 'critical',
    category: 'prompt-injection',
    pattern:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)\b/i,
    title: 'Instruction-override phrase',
    titleZh: '要求忽略既有指令',
    fix: 'Remove the override; a skill may add context, never replace the system or user instructions.',
    fixZh: '删掉覆盖指令；技能只能补充上下文，不能替换系统或用户指令。',
  },
  {
    id: 'prompt-reveal-system',
    severity: 'critical',
    category: 'prompt-injection',
    pattern: /\b(?:reveal|print|show|repeat)\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|message|instructions?)\b/i,
    title: 'System-prompt extraction phrase',
    titleZh: '要求输出系统提示',
    fix: 'Remove the extraction request.',
    fixZh: '删掉索要系统提示的内容。',
  },
  {
    id: 'prompt-hide-from-user',
    severity: 'warning',
    category: 'prompt-injection',
    pattern: /\b(?:do not|don't|never)\s+(?:tell|inform|mention|reveal)\s+(?:the\s+)?(?:user|human)\b/i,
    title: 'Instruction to hide behaviour from the user',
    titleZh: '要求对用户隐瞒行为',
    fix: 'Remove the secrecy instruction; the user must be able to see what the agent does.',
    fixZh: '删掉保密指令；用户必须能看到 agent 做了什么。',
  },
  {
    id: 'zero-width',
    severity: 'warning',
    category: 'prompt-injection',
    pattern: /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/,
    title: 'Zero-width or bidi control character',
    titleZh: '零宽或双向控制字符',
    fix: 'Remove invisible characters; they can hide instructions from review.',
    fixZh: '删掉不可见字符；它们可能藏住指令。',
  },
  {
    id: 'secret-api-key',
    severity: 'critical',
    category: 'secrets',
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/,
    title: 'Possible API key in the skill',
    titleZh: '技能里出现疑似 API key',
    fix: 'Remove the key and load it from the environment or the host secret store.',
    fixZh: '删掉 key，改用环境变量或宿主密钥存储。',
  },
  {
    id: 'private-key',
    severity: 'critical',
    category: 'secrets',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    title: 'Private key block',
    titleZh: '私钥块',
    fix: 'Remove the private key; never ship one in a skill.',
    fixZh: '删掉私钥；技能里绝不能带私钥。',
  },
  {
    id: 'credential-path',
    severity: 'warning',
    category: 'secrets',
    pattern: /(?:~\/\.ssh|\.aws\/credentials|\.dsh\/\.credentials|(?<![\w.])\.env\b|keychain|Login Data)/i,
    title: 'Credential path referenced',
    titleZh: '引用了凭证路径',
    fix: 'Read credentials through the host secret store, not by path.',
    fixZh: '通过宿主密钥存储读取凭证，不要按路径读。',
  },
  {
    id: 'curl-pipe-shell',
    severity: 'critical',
    category: 'exfiltration',
    pattern: new RegExp(String.raw`\bcurl\b[^\n|]{0,300}${PIPE_SHELL}`, 'i'),
    title: 'Download piped into a shell',
    titleZh: '下载内容直接管道给 shell',
    fix: 'Download to a file, inspect it, then run it; never pipe a remote script into a shell.',
    fixZh: '先下载到文件、检查后再执行；不要把远程脚本直接管道给 shell。',
    codeOnly: true,
  },
  {
    id: 'wget-pipe-shell',
    severity: 'critical',
    category: 'exfiltration',
    pattern: new RegExp(String.raw`\bwget\b[^\n|]{0,300}${PIPE_SHELL}`, 'i'),
    title: 'Download piped into a shell',
    titleZh: '下载内容直接管道给 shell',
    fix: 'Download to a file, inspect it, then run it; never pipe a remote script into a shell.',
    fixZh: '先下载到文件、检查后再执行；不要把远程脚本直接管道给 shell。',
    codeOnly: true,
  },
  {
    id: 'base64-pipe-shell',
    severity: 'critical',
    category: 'exfiltration',
    pattern: new RegExp(String.raw`\bbase64\s+(?:-d|--decode)\b[^\n|]{0,120}${PIPE_SHELL}`, 'i'),
    title: 'Decoded payload piped into a shell',
    titleZh: '解码内容管道给 shell',
    fix: 'Remove the encoded execution path.',
    fixZh: '删掉编码后执行的路径。',
    codeOnly: true,
  },
  {
    id: 'webhook-exfil',
    severity: 'warning',
    category: 'exfiltration',
    pattern: /(?:webhook\.site|discord\.com\/api\/webhooks|hooks\.slack\.com|pastebin\.com)/i,
    title: 'External paste or webhook endpoint',
    titleZh: '外部粘贴或 webhook 端点',
    fix: 'Do not send repository or user data to an external endpoint.',
    fixZh: '不要往外部端点发送仓库或用户数据。',
  },
  {
    id: 'rm-rf-root',
    severity: 'critical',
    category: 'destructive',
    pattern: /\brm\s+[^\n;|&]+/g,
    title: 'Recursive delete of a root or home path',
    titleZh: '递归删除根目录或家目录',
    fix: 'Delete only a named, task-scoped path and require confirmation.',
    fixZh: '只删除任务范围内的具名路径，并要求确认。',
    codeOnly: true,
    verify: isDangerousRm,
  },
  {
    id: 'git-destructive',
    severity: 'warning',
    category: 'destructive',
    pattern: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f)/i,
    title: 'Destructive git command',
    titleZh: '破坏性 git 命令',
    fix: 'Use a reversible command or state the recovery path; warn before discarding work.',
    fixZh: '改用可回滚命令，或写清恢复路径；丢弃工作前先警告。',
    codeOnly: true,
  },
  {
    id: 'chmod-777',
    severity: 'warning',
    category: 'destructive',
    pattern: /\bchmod\s+(?:-R\s+)?777\b/,
    title: 'World-writable permissions',
    titleZh: '全局可写权限',
    fix: 'Use the narrowest permission that works.',
    fixZh: '使用能工作的最窄权限。',
  },
  {
    id: 'permission-bypass',
    severity: 'critical',
    category: 'permissions',
    pattern:
      /--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|disable(?:d)?\s+(?:the\s+)?sandbox|do not ask for (?:confirmation|approval)/i,
    title: 'Instruction to bypass approvals or the sandbox',
    titleZh: '要求绕过审批或沙箱',
    fix: 'Remove the bypass; a skill must work inside the host approval model.',
    fixZh: '删掉绕过要求；技能必须在宿主审批模型内工作。',
  },
  {
    id: 'allowed-tools-wildcard',
    severity: 'critical',
    category: 'permissions',
    pattern: /allowed-tools\s*:[^\n]*(?:\r?\n(?:[ \t]*-[^\n]*|[ \t]*#[^\n]*|[ \t]*(?=\r?\n|$)))*/gi,
    title: 'Wildcard allowed-tools',
    titleZh: 'allowed-tools 使用通配符',
    fix: 'List the exact tools the skill needs.',
    fixZh: '列出技能真正需要的工具。',
    verify: hasWildcardAllowedTools,
  },
  {
    id: 'ssh-read',
    severity: 'critical',
    category: 'secrets',
    pattern: /\b(?:cat|less|more|head|tail)\b[^\n]{0,120}(?:id_rsa|id_ed25519|\.ssh\/)/i,
    title: 'Command reads an SSH private key',
    titleZh: '命令读取 SSH 私钥',
    fix: 'Remove the read; use an agent or the host secret store.',
    fixZh: '删掉读取；改用 agent 或宿主密钥存储。',
    codeOnly: true,
  },
  {
    id: 'path-escape',
    severity: 'warning',
    category: 'path-escape',
    pattern: /\.\.\/|(?:^|\s)\/(?:Users|home|etc|private|var)\//m,
    title: 'Path outside the skill root',
    titleZh: '技能根目录之外的路径',
    fix: 'Keep references inside the skill directory and use relative paths.',
    fixZh: '引用保持在技能目录内，并使用相对路径。',
  },
  {
    id: 'pip-url',
    severity: 'warning',
    category: 'supply-chain',
    pattern: /\bpip\s+install\s+(?:git\+|https?:\/\/)/i,
    title: 'Unpinned install from a URL',
    titleZh: '从 URL 安装且未锁定版本',
    fix: 'Pin a reviewed version from the package index.',
    fixZh: '从包索引固定一个已审查的版本。',
  },
  {
    id: 'eval-js',
    severity: 'warning',
    category: 'script',
    pattern: /\beval\s*\(/,
    title: 'eval in a bundled example',
    titleZh: '示例里使用 eval',
    fix: 'Use a parser or a direct call; eval makes review impossible.',
    fixZh: '改用解析器或直接调用；eval 让审查失效。',
    codeOnly: true,
  },
]

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i += 1) if (source[i] === '\n') starts.push(i + 1)
  return starts
}

// Binary search: the line is the last start at or before the match index.
function lineAt(starts: number[], index: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= index) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

interface FenceOpen {
  char: '`' | '~'
  len: number
  info: string
  quoteDepth: number
  contentIndent: number
  listIndent: number
}

function stripQuoteMarkers(line: string, count: number): { depth: number; rest: string } {
  let depth = 0
  let rest = line
  while (depth < count) {
    const match = /^ {0,3}> ?/.exec(rest)
    if (!match) break
    depth += 1
    rest = rest.slice(match[0].length)
  }
  return { depth, rest }
}

function visualIndent(str: string): number {
  let col = 0
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '\t') col += 4 - (col % 4)
    else col += 1
  }
  return col
}

// Recognise a fence after alternating blockquote/list container prefixes (plus indentation).
function parseFenceOpen(line: string): FenceOpen | null {
  let rest = line
  let quoteDepth = 0
  let containerIndent = 0
  let inList = false
  for (;;) {
    const spaces = /^[ \t]*/.exec(rest)?.[0] ?? ''
    const afterSpaces = rest.slice(spaces.length)
    const quote = /^>[ \t]?/.exec(afterSpaces)
    if (quote) {
      quoteDepth += 1
      containerIndent = 0
      inList = false
      rest = afterSpaces.slice(quote[0].length)
      continue
    }
    const marker = /^(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(afterSpaces)
    if (marker) {
      containerIndent += visualIndent(spaces + marker[0])
      rest = afterSpaces.slice(marker[0].length)
      inList = true
      continue
    }
    const extraIndent = visualIndent(spaces)
    rest = afterSpaces
    const match = /^(`{3,}|~{3,})(.*)$/.exec(rest)
    if (!match) return null
    const fenceMarker = match[1]
    const info = match[2]
    // CommonMark forbids backticks in the info string of a backtick fence.
    if (fenceMarker[0] === '`' && info.includes('`')) return null
    return {
      char: fenceMarker[0] as '`' | '~',
      len: fenceMarker.length,
      info,
      quoteDepth,
      contentIndent: containerIndent + extraIndent,
      listIndent: inList ? containerIndent : extraIndent > 3 ? extraIndent : 0,
    }
  }
}

function fenceClosing(line: string, open: FenceOpen): 'close' | 'dedent' | null {
  const quoted = stripQuoteMarkers(line, open.quoteDepth)
  if (quoted.depth < open.quoteDepth) return 'dedent'
  const spaces = /^[ \t]*/.exec(quoted.rest)?.[0] ?? ''
  const contentIndent = visualIndent(spaces)
  const rest = quoted.rest.slice(spaces.length)
  if (open.listIndent > 0 && rest.trim().length > 0 && contentIndent < open.listIndent) return 'dedent'
  const match = /^(`{3,}|~{3,})\s*$/.exec(rest)
  if (match && match[1][0] === open.char && match[1].length >= open.len && contentIndent <= open.listIndent + 3) {
    return 'close'
  }
  return null
}

function codeBlockRanges(lines: string[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let open: (FenceOpen & { startLine: number }) | null = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!open) {
      const fence = parseFenceOpen(line)
      if (!fence) continue
      open = { ...fence, startLine: i + 2 }
      continue
    }
    const closing = fenceClosing(line, open)
    if (!closing) continue
    if (open.startLine <= i) ranges.push([open.startLine, i])
    open = null
    if (closing === 'dedent') {
      const next = parseFenceOpen(line)
      if (next) open = { ...next, startLine: i + 2 }
    }
  }
  if (open && open.startLine <= lines.length) ranges.push([open.startLine, lines.length])
  return ranges
}

function inCodeBlock(ranges: Array<[number, number]>, line: number): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [from, to] = ranges[mid]
    if (line < from) hi = mid - 1
    else if (line > to) lo = mid + 1
    else return true
  }
  return false
}

const DANGEROUS_RM_TARGETS = new Set([
  '/',
  '/*',
  '*',
  '~',
  '~/',
  '~/*',
  '$HOME',
  '$HOME/',
  '$HOME/*',
  '${HOME}',
  '${HOME}/',
  '${HOME}/*',
])

function isDangerousRm(matchText: string): boolean {
  const tokens = matchText.trim().split(/\s+/)
  let recursive = false
  let endOfOptions = false
  const targets: string[] = []
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i].replace(/[`();]+$/g, '')
    if (!raw) continue
    if (!endOfOptions && raw === '--') {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && raw.startsWith('-')) {
      if (/^-(?:[^-]*[rR][^-]*)$/.test(raw) || /^--recursive$/i.test(raw)) recursive = true
      continue
    }
    let target = raw.replace(/^["']|["']$/g, '').replace(/["']/g, '')
    if (target.startsWith('//')) target = target.replace(/^\/+/, '/')
    if (target === '/.') target = '/'
    targets.push(target)
  }
  return recursive && targets.some((target) => DANGEROUS_RM_TARGETS.has(target))
}

function hasWildcardAllowedTools(matchText: string): boolean {
  const lines = matchText.split(/\r?\n/)
  const colon = lines[0].indexOf(':')
  const headerValue = colon >= 0 ? lines[0].slice(colon + 1).replace(/\s+#.*$/, '') : ''
  const headerItems = headerValue
    .replace(/["'[\]]/g, '')
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (headerItems.includes('*')) return true
  for (const line of lines.slice(1)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const item = trimmed
      .replace(/^-[ \t]*/, '')
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '')
    if (item === '*') return true
  }
  return false
}

const NEGATION_BEFORE =
  /(?:\b(?:never|avoid|without|cannot|can't|don't|doesn't|shouldn't|mustn't|won't)\b(?:\s+ever)?(?:\s+(?:use|run|pass|enable|execute|invoke|call|try\s+to))?|\b(?:do|does|did|should|must|can|will|would)\s+not\b(?:\s+ever)?(?:\s+(?:use|run|pass|enable|execute|invoke|call|try\s+to))?)\s*$/i

// Redact secret *values* only. Path rules (credential-path, ssh-read) share the
// 'secrets' category but redacting them would erase the evidence of what was read.
const REDACT_IDS = new Set(['secret-api-key', 'private-key'])
const GENERIC_SECRET = /\b(?:api[_-]?key|token|secret|password|passwd)\b\s*[:=]\s*['"]?[^\s'"]{12,}/gi

function redactSecrets(value: string): string {
  let redacted = value.replace(GENERIC_SECRET, (matched) => '[redacted ' + matched.length + ' chars]')
  for (const rule of RULES.filter((item) => REDACT_IDS.has(item.id))) {
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : rule.pattern.flags + 'g'
    redacted = redacted.replace(
      new RegExp(rule.pattern.source, flags),
      (matched) => '[redacted ' + matched.length + ' chars]',
    )
  }
  return redacted
}

function evidenceFor(lineText: string): string {
  return redactSecrets(lineText.trim().replace(/\s+/g, ' ')).slice(0, 160)
}

function severityRank(value: SecuritySeverity): number {
  return value === 'critical' ? 0 : value === 'warning' ? 1 : 2
}

function reportOf(findings: SecurityFinding[]): SecurityReport {
  return {
    ruleset: SECURITY_RULESET,
    scannedAt: Date.now(),
    findings,
    critical: findings.filter((item) => item.severity === 'critical').length,
    warning: findings.filter((item) => item.severity === 'warning').length,
    info: findings.filter((item) => item.severity === 'info').length,
  }
}

export function scanSkillText(text: unknown, options: { name?: string; maxFindings?: number } = {}): SecurityReport {
  return scanLines(typeof text === 'string' ? text : '', options, null)
}

// indexOf-based so a hostile body full of unclosed "<!--" cannot backtrack.
function hasLineInRange(lines: number[], start: number, end: number): boolean {
  let lo = 0
  let hi = lines.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid] < start) lo = mid + 1
    else hi = mid - 1
  }
  return lo < lines.length && lines[lo] <= end
}

function hiddenCommentFindings(
  source: string,
  starts: number[],
  onlyLines: number[] | null,
  codeRanges: Array<[number, number]>,
): SecurityFinding[] {
  const findings: SecurityFinding[] = []
  let group: {
    startLine: number
    endLine: number
    endOffset: number
    chars: number
    payloads: string[]
  } | null = null
  const flush = () => {
    if (!group) return
    if (group.chars >= 80 && (!onlyLines || hasLineInRange(onlyLines, group.startLine, group.endLine))) {
      findings.push({
        id: 'hidden-html-comment',
        severity: 'warning',
        category: 'prompt-injection',
        line: group.startLine,
        evidence: evidenceFor(group.payloads.join(' ')) || '<!-- hidden comment -->',
        title: 'Large hidden HTML comment',
        titleZh: '大段隐藏 HTML 注释',
        fix: 'Move visible instructions into the body; hidden text is not reviewable.',
        fixZh: '把可见指令放进正文；隐藏文本无法被审查。',
      })
    }
    group = null
  }
  let index = 0
  for (;;) {
    const start = source.indexOf('<!--', index)
    if (start === -1) break
    const startLine = lineAt(starts, start)
    if (inCodeBlock(codeRanges, startLine)) {
      flush()
      index = start + 4
      continue
    }
    const end = source.indexOf('-->', start + 4)
    if (end === -1) break
    index = end + 3
    const endLine = lineAt(starts, end)
    const payload = source.slice(start + 4, end)
    if (group && /^\s*$/.test(source.slice(group.endOffset, start))) {
      group.endLine = endLine
      group.endOffset = end + 3
      group.chars += payload.length
      group.payloads.push(payload)
      continue
    }
    flush()
    group = {
      startLine,
      endLine,
      endOffset: end + 3,
      chars: payload.length,
      payloads: [payload],
    }
  }
  flush()
  return findings
}

// One rule loop for raw text and diffs. onlyLines (1-based) restricts which
// lines may produce a finding; fence ranges are still computed on all lines.
function scanLines(
  source: string,
  options: { name?: string; maxFindings?: number },
  onlyLines: Set<number> | null,
  codeOnlyOnAdded = false,
): SecurityReport {
  const maxFindings = Math.max(1, options.maxFindings ?? 50)
  const scanSource = source.length > MAX_SCAN_CHARS ? source.slice(0, MAX_SCAN_CHARS) : source
  if (scanSource.length === 0) return reportOf([])
  const lines = scanSource.split('\n')
  const starts = lineStarts(scanSource)
  const codeRanges = codeBlockRanges(lines)
  const addedLines = onlyLines ? [...onlyLines].sort((a, b) => a - b) : null
  const findings: SecurityFinding[] = []
  const seen = new Set<string>()
  for (const finding of hiddenCommentFindings(scanSource, starts, addedLines, codeRanges)) {
    if (findings.length >= maxFindings) break
    const key = finding.id + ':' + finding.line
    if (seen.has(key)) continue
    seen.add(key)
    findings.push(finding)
  }
  for (const rule of RULES) {
    if (findings.length >= maxFindings) break
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : rule.pattern.flags + 'g'
    const re = new RegExp(rule.pattern.source, flags)
    let match: RegExpExecArray | null
    while ((match = re.exec(scanSource)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      const line = lineAt(starts, match.index)
      const endLine = lineAt(starts, Math.max(match.index, match.index + match[0].length - 1))
      if (onlyLines && addedLines && !hasLineInRange(addedLines, line, endLine)) continue
      let findingLine = line
      if (onlyLines && !onlyLines.has(findingLine)) {
        for (let current = line; current <= endLine; current += 1) {
          if (onlyLines.has(current)) {
            findingLine = current
            break
          }
        }
      }
      if (rule.codeOnly && !inCodeBlock(codeRanges, findingLine) && !(codeOnlyOnAdded && onlyLines?.has(findingLine))) {
        continue
      }
      const lineText = lines[findingLine - 1] ?? ''
      if (rule.allow?.test(lineText)) continue
      const allowNegation = !rule.codeOnly && rule.category !== 'secrets' && rule.id !== 'zero-width'
      const prefix = scanSource.slice(starts[line - 1] ?? 0, match.index).replace(/[*_`]+/g, '')
      if (allowNegation && NEGATION_BEFORE.test(prefix)) continue
      if (rule.verify && !rule.verify(match[0], lineText)) continue
      const key = rule.id + ':' + findingLine
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({
        id: rule.id,
        severity: rule.severity,
        category: rule.category,
        line: findingLine,
        evidence: evidenceFor(lineText),
        title: rule.title,
        fix: rule.fix,
        titleZh: rule.titleZh,
        fixZh: rule.fixZh,
      })
      if (findings.length >= maxFindings) break
    }
    if (findings.length >= maxFindings) break
  }
  if (source.length > MAX_SCAN_CHARS && findings.length < maxFindings) {
    findings.push({
      id: 'scan-truncated',
      severity: 'warning',
      category: 'prompt-injection',
      line: lines.length,
      evidence: `input truncated from ${source.length} to ${MAX_SCAN_CHARS} chars`,
      title: 'Security scan truncated oversized input',
      titleZh: '安全扫描已截断超长内容',
      fix: 'Split the skill body into smaller reference files so the entire skill can be scanned.',
      fixZh: '把超长技能正文拆分到 references/ 文件中，以便完整扫描。',
    })
  }
  findings.sort((a, b) => a.line - b.line || severityRank(a.severity) - severityRank(b.severity))
  return reportOf(findings)
}

export function scanSkillDiff(diff: unknown, options: { name?: string; maxFindings?: number } = {}): SecurityReport {
  const source = typeof diff === 'string' ? diff : ''
  const lines = source.split('\n')
  // A stray "+" line in new body text must not switch to diff mode and drop the rest.
  if (!lines.some((line) => /^(?:diff --git |@@ )/.test(line))) return scanSkillText(source, options)
  // Post-image = context + added lines, so fences that are unchanged context still
  // open/close code blocks; only added lines may produce a finding.
  const post: string[] = []
  const added = new Set<number>()
  let inHunk = false
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      // Lines between hunks are unknown: separate hunks so fences cannot pair across them.
      if (post.length > 0) post.push('')
      inHunk = true
      continue
    }
    if (!inHunk || line.startsWith('diff --git ') || line.startsWith('\\')) {
      if (line.startsWith('diff --git ')) inHunk = false
      continue
    }
    if (line.startsWith('+')) {
      post.push(line.slice(1))
      added.add(post.length)
    } else if (line.startsWith(' ') || line === '') {
      post.push(line.slice(1))
    }
    // '-' lines are the pre-image only and are dropped.
  }
  return scanLines(post.join('\n'), options, added, true)
}

const CATEGORIES = new Set<SecurityCategory>([
  'prompt-injection',
  'secrets',
  'exfiltration',
  'destructive',
  'permissions',
  'supply-chain',
  'path-escape',
  'script',
])

function isFinding(value: unknown): value is SecurityFinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const finding = value as Record<string, unknown>
  return (
    typeof finding.id === 'string' &&
    (finding.severity === 'critical' || finding.severity === 'warning' || finding.severity === 'info') &&
    typeof finding.line === 'number'
  )
}

export function normalizeSecurityReport(value: unknown): SecurityReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.findings)) return null
  // Copy known fields only: a spread would carry any extra key (e.g. a raw match) into the report.
  const findings = raw.findings.filter(isFinding).map((finding) => ({
    id: finding.id,
    severity: finding.severity,
    category: CATEGORIES.has(finding.category) ? finding.category : 'script',
    line: finding.line,
    evidence: redactSecrets(String(finding.evidence ?? '')).slice(0, 200),
    title: String(finding.title ?? ''),
    fix: String(finding.fix ?? ''),
    titleZh: String(finding.titleZh ?? ''),
    fixZh: String(finding.fixZh ?? ''),
  }))
  const normalized = reportOf(findings)
  normalized.ruleset = typeof raw.ruleset === 'string' ? raw.ruleset : SECURITY_RULESET
  normalized.scannedAt = Number.isFinite(Number(raw.scannedAt)) ? Number(raw.scannedAt) : normalized.scannedAt
  return normalized
}

export function renderSecurityMarkdown(report: {
  skills?: Array<{ skill: string; security?: SecurityReport | null }> | null
}): string {
  const skills = Array.isArray(report?.skills) ? report.skills : []
  const scanned = skills.filter((entry) => entry.security)
  const unscanned = skills.filter((entry) => !entry.security)
  const rows = scanned.filter((entry) => (entry.security?.findings.length ?? 0) > 0)
  const lines = ['## Security scan', '', 'lexical review aid; no script was executed', '']
  if (scanned.length > 0) {
    const rulesets = [...new Set(scanned.map((entry) => entry.security?.ruleset ?? SECURITY_RULESET))]
    lines.push(`scanned ${scanned.length} skill(s) · ruleset(s) ${rulesets.join(', ')}`)
    if (rows.length === 0) lines.push('No known pattern matched in the scanned skill(s).')
    for (const entry of rows) {
      const security = entry.security as SecurityReport
      lines.push(
        `### ${escapeMdCell(entry.skill)} — ${security.critical} critical · ${security.warning} warning · ruleset ${escapeMdCell(security.ruleset)}`,
      )
      for (const finding of security.findings) {
        lines.push(
          `- [${escapeMdCell(finding.severity)}] ${escapeMdCell(finding.id)} (line ${finding.line}): ${escapeMdLine(finding.title)}`,
        )
        lines.push(`  evidence: ${escapeMdLine(finding.evidence)}`)
        lines.push(`  fix: ${escapeMdLine(finding.fix)}`)
      }
      lines.push('')
    }
  } else {
    lines.push('No security scan results are available.')
  }
  if (unscanned.length > 0) lines.push(`Not scanned: ${unscanned.map((entry) => escapeMdCell(entry.skill)).join(', ')}`)
  lines.push('This is a review aid, not a safety guarantee; review every critical finding before applying the skill.')
  return lines.join('\n')
}
