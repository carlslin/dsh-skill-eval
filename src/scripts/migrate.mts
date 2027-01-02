#!/usr/bin/env node
/**
 * Non-destructive migration CLI for legacy `$DSH_HOME/skill-eval/default` data.
 *
 *   dsh-skill-eval-migrate --from default --to desktop [--dry-run] [--json]
 *   dsh-skill-eval-migrate --from-dir /path/a --to-dir /path/b [--dry-run]
 */
import path from 'node:path'
import process from 'node:process'
import { migrateProfileData, renderMigrationSummary } from '../lib/migrate.ts'
import { resolveDataDir } from '../lib/store.ts'

interface Options {
  from: string
  to?: string
  fromDir?: string
  toDir?: string
  home?: string
  dryRun: boolean
  copySettings: boolean
  copyTurns: boolean
  backup: boolean
  json: boolean
}

function parse(argv: string[]): Options {
  const out: Options = {
    from: 'default',
    dryRun: false,
    copySettings: true,
    copyTurns: true,
    backup: true,
    json: false,
  }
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
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: dsh-skill-eval-migrate [--from <profile>] --to <profile> [--from-dir <dir>] [--to-dir <dir>] [--home <dir>] [--dry-run] [--no-settings] [--no-turns] [--no-backup] [--json]',
      )
      process.exit(0)
    } else if (arg === '--from') out.from = value()
    else if (arg === '--to') out.to = value()
    else if (arg === '--from-dir') out.fromDir = value()
    else if (arg === '--to-dir') out.toDir = value()
    else if (arg === '--home') out.home = value()
    else if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--no-settings') out.copySettings = false
    else if (arg === '--no-turns') out.copyTurns = false
    else if (arg === '--no-backup') out.backup = false
    else if (arg === '--json') out.json = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

const options = parse(process.argv.slice(2))
const toProfile =
  options.to ?? (process.env.DSH_PROFILE && process.env.DSH_PROFILE !== 'default' ? process.env.DSH_PROFILE : undefined)
if (!options.toDir && !toProfile) {
  throw new Error('--to <profile> or --to-dir <dir> is required')
}
const fromDir = options.fromDir
  ? path.resolve(options.fromDir)
  : resolveDataDir({}, { name: options.from, ...(options.home ? { home: options.home } : {}) })
const toDir = options.toDir
  ? path.resolve(options.toDir)
  : resolveDataDir({}, { name: toProfile!, ...(options.home ? { home: options.home } : {}) })

const result = await migrateProfileData({
  fromDir,
  toDir,
  dryRun: options.dryRun,
  copySettings: options.copySettings,
  copyTurns: options.copyTurns,
  backup: options.backup,
})

if (options.json) {
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
} else {
  process.stdout.write(renderMigrationSummary(result) + '\n')
}
