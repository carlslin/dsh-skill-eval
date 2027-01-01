export type SkillModality = 'procedure' | 'advisory' | 'format' | 'unknown'

export interface ModalityInput {
  name?: string | null
  content?: string | null
  path?: string | null
}

const PROCEDURE_MARKERS = [
  /(?:^|[\s`'"(])(?:scripts|references|assets)\//m,
  /\bmcp__\w+/,
  /```(?:bash|sh|zsh|shell|console|powershell|ps1)\b/i,
  /`(?:Bash|Read|Write|Edit|Glob|Grep|WebFetch|Task)`/,
  /\b(?:use|run|open|invoke|call|execute|launch)\s+(?:the\s+)?(?:bash|terminal)\b/i,
  /\b(?:in|with|via|from)\s+(?:the\s+)?bash\b/i,
  /\b(?:bash|terminal)\s+(?:script|command|shell|session|window|prompt|tool|console)\b/i,
  /`(?:bash|terminal)`/i,
  /\b(?:read|write|edit|glob|grep)\s+tool\b/i,
  /\b(?:run|execute|invoke|call)\s+(?:the\s+)?(?:script|command|tool)s?\b/i,
  /(?:运行|执行|调用).{0,12}?(?:脚本|命令|工具)/,
]
const FORMAT_MARKERS =
  /\b(?:format|style|tone|compress|compression|concise|output|markdown|json|yaml|prose|rewrite|summar)\w*/i
const ADVISORY_MARKERS = /\b(?:advisory|review|assumptions?|checklist|principles?|guidelines?|surgical|behaviou?r)\b/i

/**
 * Decide which runtime heuristics apply to a skill. This is a routing hint,
 * not a quality judgement: unknown deliberately behaves like procedure in
 * score.ts and advice.ts so an unclassifiable skill is never silently
 * exempted from the zero-call checks.
 */
export function classifySkillModality(input: ModalityInput = {}): SkillModality {
  const content = typeof input.content === 'string' ? input.content : ''
  if (content.trim().length === 0) return 'unknown'
  const name = typeof input.name === 'string' ? input.name : ''
  if (PROCEDURE_MARKERS.some((re) => re.test(content))) return 'procedure'
  if (FORMAT_MARKERS.test(name + '\n' + content)) return 'format'
  if (ADVISORY_MARKERS.test(name + '\n' + content)) return 'advisory'
  return 'unknown'
}
