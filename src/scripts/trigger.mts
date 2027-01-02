#!/usr/bin/env node
/**
 * Deterministic trigger audit for skills.
 *
 *   dsh-skill-eval-trigger --cases cases.json [--data-dir <dir>]
 *                          [--catalog catalog.json] [--threshold 1]
 *                          [--format markdown|json] [--out file]
 *
 * Each case is { prompt, expect: "skill-name" | null, name? }. The judge ranks
 * every skill's rendered catalog description against the prompt and reports
 * accuracy/precision/recall plus per-case results. Exit code 1 when any case
 * fails, so it can be used as a CI gate.
 */
import { readFile, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { createAnalyzer } from '../lib/report.ts'
import { judgeTriggers, type TriggerCase, type TriggerSkill } from '../lib/trigger.ts'

interface Options {
  cases: string
  dataDir?: string
  catalog?: string
  threshold: number
  margin: number
  format: 'markdown' | 'json'
  out?: string
}

function parse(argv: string[]): Options {
  const out: Options = { cases: '', threshold: 1, margin: 0.5, format: 'markdown' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = () => {
      const next = argv[i + 1]
      if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
        throw new Error(`${arg} requires a value`)
      }
      i += 1
      return next
    }
    const numberValue = () => {
      const raw = value()
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) throw new Error(`invalid ${arg}: ${raw}`)
      return parsed
    }
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: dsh-skill-eval-trigger --cases <file> [--data-dir <dir>] [--catalog <file>] [--threshold <n>] [--margin <n>] [--format markdown|json] [--out <file>]',
      )
      process.exit(0)
    } else if (arg === '--cases') out.cases = value()
    else if (arg === '--data-dir') out.dataDir = value()
    else if (arg === '--catalog') out.catalog = value()
    else if (arg === '--threshold') out.threshold = numberValue()
    else if (arg === '--margin') out.margin = numberValue()
    else if (arg === '--format') {
      const format = value()
      if (format !== 'json' && format !== 'markdown') {
        throw new Error(`invalid --format: ${format} (expected markdown or json)`)
      }
      out.format = format
    } else if (arg === '--out') out.out = value()
    else throw new Error('unknown argument: ' + arg)
  }
  if (!out.cases) throw new Error('--cases is required')
  return out
}

function parseCases(raw: string): TriggerCase[] {
  const value = JSON.parse(raw) as { cases?: unknown } | unknown[]
  const list = Array.isArray(value) ? value : Array.isArray(value.cases) ? value.cases : []
  if (list.length === 0) throw new Error('cases file has no cases')
  return list.map((item, index) => {
    if (!item || typeof item !== 'object') throw new Error('case ' + index + ' is not an object')
    const record = item as Record<string, unknown>
    if (typeof record.prompt !== 'string' || record.prompt.trim().length === 0) {
      throw new Error('case ' + index + ' has no prompt')
    }
    const expect = record.expect === null || record.expect === undefined ? null : String(record.expect)
    return { prompt: record.prompt.trim(), expect, name: typeof record.name === 'string' ? record.name : undefined }
  })
}

async function catalogFromReport(dataDir: string | undefined): Promise<TriggerSkill[]> {
  const analyzer = createAnalyzer({ on: () => () => {} }, dataDir ? { dataDir } : {})
  const report = await analyzer.build()
  return (report.skills ?? [])
    .map((entry) => {
      const quality = entry.staticQuality
      const description =
        (typeof quality?.catalogDescription === 'string' && quality.catalogDescription.trim()) ||
        (typeof quality?.description === 'string' && quality.description.trim()) ||
        ''
      return { name: entry.skill, description }
    })
    .filter((skill) => skill.description.length > 0)
}

function markdown(audit: ReturnType<typeof judgeTriggers>): string {
  const lines = ['# Trigger audit', '']
  lines.push(
    'cases ' +
      audit.results.length +
      ' · accuracy ' +
      audit.accuracy +
      ' · precision ' +
      String(audit.precision ?? '—') +
      ' · recall ' +
      String(audit.recall ?? '—') +
      ' · threshold ' +
      audit.threshold +
      ' · margin ' +
      audit.margin,
  )
  lines.push('')
  lines.push('| # | prompt | expect | predicted | score | pass |')
  lines.push('|---|---|---|---|---|---|')
  audit.results.forEach((result, index) => {
    const cell = (value: unknown) =>
      String(value ?? '')
        .replace(/\r\n|\r|\n/g, '<br>')
        .replace(/\|/g, '\\|')
    lines.push(
      '| ' +
        (index + 1) +
        ' | ' +
        cell(String(result.prompt).slice(0, 80)) +
        ' | ' +
        cell(result.expect ?? '—') +
        ' | ' +
        cell(result.predicted ?? '—') +
        ' | ' +
        result.score +
        ' | ' +
        (result.pass ? 'PASS' : 'FAIL') +
        ' |',
    )
  })
  return lines.join('\n')
}

const options = parse(process.argv.slice(2))
if (options.dataDir) {
  try {
    const info = await stat(options.dataDir)
    if (!info.isDirectory()) throw new Error(`--data-dir is not a directory: ${options.dataDir}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`--data-dir not found: ${options.dataDir}`, { cause: error })
    }
    throw error
  }
}
const cases = parseCases(await readFile(options.cases, 'utf8'))
const skills = options.catalog
  ? (JSON.parse(await readFile(options.catalog, 'utf8')) as TriggerSkill[])
  : await catalogFromReport(options.dataDir)
if (skills.length === 0) throw new Error('no skills with a description to judge')
const audit = judgeTriggers(cases, skills, { threshold: options.threshold, margin: options.margin })
const text = options.format === 'json' ? JSON.stringify({ ...audit, skills }, null, 2) : markdown(audit)
if (options.out) {
  await writeFile(options.out, text + '\n', 'utf8')
  console.log('wrote ' + options.out)
} else {
  process.stdout.write(text + '\n')
}
process.exitCode = audit.results.every((result) => result.pass) ? 0 : 1
