import test from 'node:test'
import assert from 'node:assert/strict'
import { classifySkillModality } from '../src/lib/modality.ts'

test('a body that names scripts or tools is a procedure', () => {
  assert.equal(
    classifySkillModality({
      name: 'pdf',
      content: 'Run scripts/extract.py, then read references/forms.md with the read tool.',
    }),
    'procedure',
  )
})

test('an output-style body is format', () => {
  assert.equal(
    classifySkillModality({
      name: 'caveman',
      content: 'Compress every answer into caveman style. Keep the output short and direct.',
    }),
    'format',
  )
})

test('a behavioural checklist without tools is advisory', () => {
  assert.equal(
    classifySkillModality({
      name: 'karpathy',
      content: 'State assumptions. Make surgical changes. Define verifiable success criteria.',
    }),
    'advisory',
  )
})

test('ordinary English verbs are not tool names', () => {
  assert.notEqual(
    classifySkillModality({ name: 'notes', content: 'Read the diff before commenting. Write one line per finding.' }),
    'procedure',
  )
})

test('MCP tool ids are procedure', () => {
  assert.equal(
    classifySkillModality({ name: 'api-lookup', content: 'Call `mcp__context7__query-docs` for the exact API.' }),
    'procedure',
  )
})

test('an empty body is unknown', () => {
  assert.equal(classifySkillModality({ name: 'empty', content: ' ' }), 'unknown')
})

test('an ambiguous non-empty body is unknown instead of advisory', () => {
  assert.equal(classifySkillModality({ name: 'misc', content: 'Keep the work focused.' }), 'unknown')
})

test('Chinese command language is procedure', () => {
  // No scripts/ path and no "Bash": this exercises the Chinese marker itself.
  assert.equal(
    classifySkillModality({ name: 'build', content: '先调用检索工具，再运行构建命令，然后检查输出。' }),
    'procedure',
  )
})
