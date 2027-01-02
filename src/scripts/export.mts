#!/usr/bin/env node
/**
 * Export the current skill-eval report as JSON or spreadsheet-friendly CSV.
 *
 *   node scripts/export.mjs [--data-dir <dir>] [--format json|csv] [--out <file>]
 *
 * Without --out the document is written to stdout, so it composes with jq and
 * ordinary shell pipelines.
 */
import { stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { toCsv } from '../lib/export.ts'
import { createAnalyzer } from '../lib/report.ts'

function parse(argv: string[]) {
  const out: { dataDir?: string; format: 'json' | 'csv'; out?: string } = { format: 'csv' }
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
    if (arg === '--data-dir') out.dataDir = value()
    else if (arg === '--format') {
      const format = value()
      if (format !== 'json' && format !== 'csv') throw new Error(`invalid --format: ${format} (expected json or csv)`)
      out.format = format
    } else if (arg === '--out') out.out = value()
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: dsh-skill-eval-export [--data-dir <dir>] [--format json|csv] [--out <file>]')
      process.exit(0)
    } else throw new Error('unknown argument: ' + arg)
  }
  return out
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
const analyzer = createAnalyzer({ on: () => () => {} }, options.dataDir ? { dataDir: options.dataDir } : {})
const report = await analyzer.build()
const text = options.format === 'json' ? JSON.stringify(report, null, 2) : toCsv(report)
if (options.out) {
  await writeFile(options.out, text + '\n', 'utf8')
  console.log('wrote ' + options.out + ' (' + report.skills.length + ' skill(s))')
} else {
  process.stdout.write(text + '\n')
}
