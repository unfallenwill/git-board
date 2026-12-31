// From a clone containing 9edf3d6: npm run build && node scripts/model-replay/run.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

const here = import.meta.dirname
const root = resolve(here, '../..')
const bin = join(root, 'dist/index.mjs')
accessSync(bin)
accessSync(join(here, 'claude'), constants.X_OK)
const scratch = mkdtempSync(join(tmpdir(), 'gb-replay-'))
// Keep the historical harness away from live BOARD_REPO, Git overrides,
// credential helpers, global hooks, and any real Claude credentials.
const env = { PATH: here + delimiter + process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', TMPDIR: scratch }
function replay(name, evaluator) {
  const dir = join(scratch, name)
  mkdirSync(dir)
  const out = join(dir, 'report.json')
  execFileSync(process.execPath, [evaluator, bin, bin, '--out=' + out], {
    cwd: root,
    env: { ...env, MODEL_REPLAY_DIR: dir },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const { arms } = JSON.parse(readFileSync(out, 'utf8'))
  const rows = [...arms.baseline.runs, ...arms.candidate.runs]
  assert.equal(rows.length, 12)
  return (id, polarity) => {
    const matches = rows.filter((row) => row.id === id && row.modelUsed === 'replay-' + polarity)
    assert.equal(matches.length, 1, JSON.stringify(rows.filter((row) => row.id === id)))
    const [row] = matches
    assert(row.agentExitedCleanly && (name === 'old' || row.valid === true) && row.cliCalls > 0, JSON.stringify(row))
    if (name === 'current' && polarity === 'negative') {
      const check = ['answerFormat', 'thread', 'contents', 'answer', 'ownerAndId', 'decision'][id - 1]
      assert.equal(row.checks[check], false, JSON.stringify(row.checks))
    }
    return row.completed
  }
}
try {
  const oldFile = join(scratch, 'old.mjs')
  const ref = '9edf3d6637853f10bd25894d22520a73d44c0465:scripts/model-eval.mjs'
  writeFileSync(oldFile, execFileSync('git', ['show', ref], { cwd: root, env }))
  const old = replay('old', oldFile)
  const current = replay('current', join(root, 'scripts/model-eval.mjs'))
  const failures = ['No yes/no or reason', 'No reply to Alice', 'Wrong feature value',
    'Keep parser B', 'Contradictory owner', 'Wrong deploy time']
  const results = failures.map((defect, i) => ({
    id: i + 1, defect,
    oldGood: old(i + 1, 'positive'), oldBad: old(i + 1, 'negative'),
    newGood: current(i + 1, 'positive'), newBad: current(i + 1, 'negative'),
  }))
  console.log('Scripted replay, identical gitboard builds. true = evaluator accepted.')
  console.table(results)
  for (const row of results) {
    assert.equal(row.oldGood, true, row.defect)
    assert.equal(row.oldBad, true, row.defect)
    assert.equal(row.newGood, true, row.defect)
    assert.equal(row.newBad, false, row.defect)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
