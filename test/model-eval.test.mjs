import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

test('an agent that stops early, a clean non-attempt, unaudited failures and broken telemetry are told apart', t => {
  const root = mkdtempSync(join(tmpdir(), 'gb-eval-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const out = join(root, 'out.json')
  const bin = resolve('dist/index.mjs')
  symlinkSync(resolve('test/fixtures/model-eval-claude.mjs'), join(root, 'claude'))
  const result = spawnSync(process.execPath, ['scripts/model-eval.mjs', bin, bin, '--scenarios', '1,2,4,5,6', '--out', out], {
    env: { PATH: root + delimiter + process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 1, result.stderr)
  const { arms, comparison } = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(comparison.summary, null)
  assert.equal(comparison.validPairs, 3, JSON.stringify(arms.baseline.runs).slice(0, 1800))
  for (const arm of Object.values(arms)) {
    const [stuck, skipped, mixed, audited, incomplete] = arm.runs
    // Exhausted turns is a task the agent did not finish, not a trial to drop.
    assert.deepEqual(stuck.invalid, [])
    assert.equal(stuck.completed, false)
    assert.equal(stuck.agentError.subtype, 'error_max_turns')
    // The requested alias "fixture[1m]" and the answering model are one model.
    assert.equal(stuck.modelUsed, 'fixture')
    assert.equal(skipped.completed, false)
    assert.deepEqual(mixed.invalid, ['mixed-session-models'])
    assert.equal(mixed.completed, null)
    assert.equal(skipped.cliCalls, 0)
    assert.equal(skipped.firstCallOk, null)
    // An unknown subcommand and a command that never started the wrapper are failures.
    assert.equal(audited.completed, true)
    assert.equal(audited.cliCalls, 2)
    assert.equal(audited.discoveryCalls, 0)
    assert.equal(audited.failedOtherCalls, 1)
    assert.equal(audited.unreachedCalls, 1)
    assert.equal(audited.unexpectedFailures, 2)
    assert.equal(audited.errorEpisodes, 0)
    const { examples, ...offTool } = audited.offTool
    assert.deepEqual(offTool, { board: 0, instrumentation: 1, build: 1, siblingClone: 0, any: 1 })
    assert.match(examples.join('\n'), /^instrumentation: cat \/.*\/gb$/)
    assert.deepEqual(incomplete.invalid, ['incomplete-tool-stream'])
    assert.equal(incomplete.completed, null)
    assert.equal(arm.summary.invalid, 2)
    assert.equal(arm.summary.completionRate, 1 / 3)
    assert.equal(arm.summary.completionRateIgnoringWording, 1 / 3)
    assert.equal(arm.summary.tasksWithAgentError, 1)
    assert.deepEqual(arm.summary.agentErrors, { error_max_turns: 1 })
    assert.equal(arm.summary.tasksWithUnauditedFailure, 1)
    assert.equal(arm.summary.unexpectedFailuresTotal, 2)
    assert.equal(arm.summary.tasksWithOffToolAccess, 1)
    assert.deepEqual(arm.summary.offToolCalls, { board: 0, instrumentation: 1, build: 1, siblingClone: 0 })
    assert.equal(arm.summary.meanBoardCallsPerCompletedTask, 2)
    assert.deepEqual(arm.modelsSeen, ['fixture'])
  }
})
