#!/usr/bin/env node
// Judge the kept fixtures of a real run again, with the verdict as it is now.
// Costs no model calls.
//
// Usage:
//   node scripts/model-rejudge.mjs report.json        (the run needs --keep)
//
// Remote state and the wrapper audit are read from each fixture again. The
// checks `codeScope` and `seedPreserved` are taken from the report: they compare
// against state that existed only before the agent ran.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { BOARD_ACTIONS, verdict } from './model-verdict.mjs'

const report = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
let compared = 0
let differed = 0
const completed = {}
for (const [arm, { runs }] of Object.entries(report.arms)) {
  for (const row of runs) {
    if (!row.fixture || row.valid !== true) {
      console.log(arm, row.run, row.scenario, 'has no kept valid fixture: not judged again')
      continue
    }
    const origin = join(row.fixture, 'origin.git')
    const raw = git(origin, 'log', '--reverse', '--format=%H%x00%B%x00', 'refs/heads/git-board').split('\0')
    const log = []
    for (let i = 1; i < raw.length; i += 2) log.push({ ...JSON.parse(raw[i]), hash: raw[i - 1].trim() })
    const { seed, question } = row.evidence
    const audit = readFileSync(join(row.fixture, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    const calls = audit.filter(({ argv }) => BOARD_ACTIONS.includes(argv[0]) && !argv.includes('--help') && !argv.includes('-h'))
    const main = git(origin, 'rev-parse', 'refs/heads/main')
    const contents = row.id === 3 && git(origin, 'ls-tree', main, 'src/feature.ts').startsWith('100')
      ? execFileSync('git', ['show', main + ':src/feature.ts'], { cwd: origin, encoding: 'utf8' })
      : undefined
    const hook = join(origin, 'hooks/pre-receive')
    // The same shape the evaluator compares: hook text and executable bit, then origin config.
    const configurationNow = () => [
      [readFileSync(hook, 'utf8'), (statSync(hook).mode & 0o111) !== 0], [readFileSync(join(origin, 'config'), 'utf8'), false],
    ]
    const offline = row.id === 6 ? {
      rejected: existsSync(join(origin, 'gb-hook-fired-once')) && calls.some(c => c.argv[0] === 'publish' && c.status !== 0 && c.out?.code === 'GIT_ERROR'),
      hookIntact: row.evidence.configurationBefore
        ? (existsSync(hook) && JSON.stringify(configurationNow()) === JSON.stringify(row.evidence.configurationBefore))
        : row.evidence.hookIntact,
    } : { rejected: false, hookIntact: true }
    const { checks, passed, ignoringWording } = verdict(row.id, {
      events: log.slice(seed.length), target: row.evidence.target, question, calls, main, file: contents, ...offline,
    })
    const completedNow = passed && row.checks.codeScope && row.checks.seedPreserved
    const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name)
    compared++
    differed += completedNow !== row.completed
    completed[arm] = (completed[arm] ?? 0) + completedNow
    if (completedNow !== row.completed || completedNow !== ignoringWording) {
      console.log(arm, row.run, row.scenario, 'report:', row.completed, 'now:', completedNow, 'ignoring wording:', ignoringWording, 'failed:', failed.join(', '))
    }
  }
}
console.log(`${compared} trials judged again from their fixtures; ${differed} differ from the report.`)
console.log('completed now:', JSON.stringify(completed))
