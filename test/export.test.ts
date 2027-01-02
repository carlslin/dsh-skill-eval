import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportRows, toCsv } from '../src/lib/export.ts'
import type { Report } from '../src/lib/report.ts'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function runExport(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', path.join(root, 'src/scripts/export.mts'), ...args],
      { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

const REPORT = {
  skills: [
    {
      skill: 'pdf-tools',
      score: {
        total: 88.5,
        grade: 'B',
        dimensions: { static: 82, reliability: 100, effectiveness: 75, efficiency: 90 },
      },
      stats: {
        loads: 4,
        closed: 3,
        feedback: { positive: 2, negative: 1, categories: {}, notes: [] },
        outcomes: { deliverables: 1, workspaceChanges: 1, jobsSettled: 0, tasksCompleted: 0, workflowRuns: 0 },
        approvals: { asked: 1, decided: 1, rejected: 1 },
        compactions: 0,
        models: { 'deepseek/v4': 2 },
      },
      editImpact: { delta: 4.2 },
      editHistory: [{ at: 1 }, { at: 2 }],
      topAdvice: [{ id: 'user-corrections' }],
    },
    {
      skill: 'csv, "quoted"',
      score: { total: 70, grade: 'C', dimensions: {} },
      stats: {
        loads: 1,
        closed: 1,
        feedback: { positive: 0, negative: 0, categories: {}, notes: [] },
        outcomes: {},
        approvals: {},
        compactions: 0,
        models: {},
      },
      topAdvice: [],
    },
  ],
  totals: { invocations: 5, skills: 2, closed: 4 },
} as unknown as Report

test('reportRows flattens skill evidence for export', () => {
  const rows = reportRows(REPORT)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].feedback_positive, 2)
  assert.equal(rows[0].outcomes, 2)
  assert.equal(rows[0].edits, 2)
  assert.equal(rows[0].last_edit_delta, 4.2)
  assert.equal(rows[1].skill, 'csv, "quoted"')
})

test('toCsv escapes commas, quotes and keeps one row per skill', () => {
  const csv = toCsv(REPORT)
  const lines = csv.split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[0], /^skill,total,grade,/)
  assert.match(lines[1], /^pdf-tools,88.5,B,/)
  assert.match(lines[2], /^"csv, ""quoted""",70,C,/)
})

function riskyReport(names: string[]): Report {
  return {
    skills: names.map((skill) => ({
      skill,
      score: { total: 70, grade: 'C', dimensions: {} },
      stats: {
        loads: 1,
        closed: 1,
        feedback: { positive: 0, negative: 0 },
        outcomes: {},
        approvals: {},
        compactions: 0,
        models: {},
      },
      editImpact: null,
      editHistory: [],
      topAdvice: [],
    })),
    totals: { invocations: names.length, skills: names.length, closed: names.length },
  } as unknown as Report
}

test('toCsv neutralizes spreadsheet formula prefixes without mangling numbers', () => {
  const report = riskyReport(['=1+1', '+SUM(A1)', '-2+3', '@cmd', 'safe', '\n=CMD(1)'])
  report.skills[4].editImpact = { delta: -3 } as never
  const lines = toCsv(report).split('\n')
  assert.match(lines[1], /^'=1\+1,70,C,/)
  assert.match(lines[2], /^'\+SUM\(A1\),70,C,/)
  assert.match(lines[3], /^'-2\+3,70,C,/)
  assert.match(lines[4], /^'@cmd,70,C,/)
  assert.match(lines[5], /^safe,70,C,/)
  assert.match(lines[5], /,-3,/)
  assert.match(toCsv(report), /"'\n=CMD\(1\)"/)
})

test('export CLI rejects invalid format, missing flag values, and a nonexistent data dir', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sev-export-cli-'))
  const env = { DSH_HOME: home }
  try {
    const format = await runExport(['--format', 'xml'], env)
    assert.notEqual(format.code, 0)
    assert.match(format.stderr + format.stdout, /format/i)

    const missingDataDir = await runExport(['--data-dir'], env)
    assert.notEqual(missingDataDir.code, 0)
    assert.match(missingDataDir.stderr, /--data-dir/)

    const missingOut = await runExport(['--out'], env)
    assert.notEqual(missingOut.code, 0)
    assert.match(missingOut.stderr, /--out/)

    const nonexistent = await runExport(['--data-dir', path.join(home, 'missing'), '--format', 'json'], env)
    assert.notEqual(nonexistent.code, 0)
    assert.match(nonexistent.stderr + nonexistent.stdout, /not found|does not exist|ENOENT|missing/i)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
