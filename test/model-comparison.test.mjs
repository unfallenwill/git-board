import test from 'node:test'
import assert from 'node:assert/strict'
import { compareArms } from '../scripts/model-comparison.mjs'

const row = (id, extra = {}) => ({
  id, run: 1, modelUsed: 'foo', completed: true, valid: true,
  cliCalls: 2, discoveryCalls: 1, totalToolResultBytes: 100, bashTurns: 3, ...extra,
})

test('dropping a hard task cannot masquerade as saving calls on successful pairs', () => {
  // Old per-arm means: baseline (2+10)/2=6, candidate 3. In fact the
  // common success takes one more call, and completion falls by 50 points.
  const result = compareArms(
    [row(1), row(2, { cliCalls: 10 })],
    [row(2, { completed: false, cliCalls: 0 }), row(1, { cliCalls: 3, discoveryCalls: 0 })],
  )
  assert.equal(result.comparable, true)
  const s = result.summary
  assert.equal(s.n, 2)
  assert.equal(s.baselineOnly, 1)
  assert.equal(s.bothCompleted, 1)
  assert.equal(s.completionRateDelta, -0.5)
  assert.deepEqual(s.efficiency.cliCalls, { n: 1, baselineMean: 2, candidateMean: 3, meanDelta: 1 })
  assert.equal(s.efficiency.totalWrapperCalls.meanDelta, 0)
  assert.equal(result.byModel[0].byScenario[1].efficiency.cliCalls.meanDelta, null)
})

test('missing, repeated, invalid and cross-model pairs block the headline comparison', () => {
  const result = compareArms(
    [1, 2, 3, 4, 5, 6].map((id) => row(id)),
    [row(1), row(2, { run: 2 }), row(3), row(3), row(4, { valid: false }),
      row(5, { modelUsed: null }), row(6, { modelUsed: 'bar' })],
  )
  assert.equal(result.comparable, false)
  assert.equal(result.summary, null)
  assert.equal(result.totalPairs, 7)
  assert.equal(result.validPairs, 1)
  assert.deepEqual(result.reasons, ['missing', 'duplicate', 'invalid', 'unknown-model', 'model-mismatch'])
  assert.equal(result.byModel[0].n, 1)
  assert.equal(compareArms([], []).summary, null)
})

test('do not pool different models even if individually matched', () => {
  const rows = [row(1), row(1, { run: 2, modelUsed: 'bar' })]
  const result = compareArms(rows, rows)
  assert.deepEqual(result.reasons, ['mixed-models'])
  assert.equal(result.summary, null)
  assert.deepEqual(result.byModel.map((s) => s.n), [1, 1])
})

test('gains, losses and missing telemetry are distinct from zero cost', () => {
  const fail = row(1, { completed: false })
  const s = compareArms(
    [fail, row(2, { completed: false }), row(3), row(4)],
    [row(1), row(2, { completed: false }), row(3, { totalToolResultBytes: null }), row(4, { totalToolResultBytes: 0 })],
  ).summary
  assert.equal(s.candidateOnly, 1)
  assert.equal(s.neither, 1)
  assert.equal(s.completionRateDelta, 0.25)
  assert.equal(s.efficiency.cliCalls.n, 2)
  assert.deepEqual(s.efficiency.totalToolResultBytes, { n: 1, baselineMean: 100, candidateMean: 0, meanDelta: -100 })
})

test('wording and work are told apart in the completion delta', () => {
  // The candidate did every piece of work but phrased one reply differently, and skipped another.
  const done = { completedIgnoringWording: true }
  const s = compareArms(
    [row(1, done), row(2, done), row(3, done)],
    [row(1, { ...done, completed: false }), row(2, done), row(3, { completed: false, completedIgnoringWording: false })],
  ).summary
  assert.equal(s.completionRateDelta, -2 / 3)
  assert.equal(s.completionRateDeltaIgnoringWording, -1 / 3)
})

test('an agent that stopped early is an outcome, and its calls stay out of the costs', () => {
  const stopped = { agentError: { subtype: 'error_max_turns', status: 1, message: '' } }
  // Task 1 was already finished when the budget ran out; task 2 was not.
  const s = compareArms(
    [row(1), row(2), row(3)],
    [row(1, { ...stopped, cliCalls: 40 }), row(2, { completed: false, ...stopped, cliCalls: 12 }), row(3)],
  ).summary
  assert.equal(s.completionRateDelta, -1 / 3)
  assert.equal(s.pairsWithStoppedAgent, 2)
  assert.equal(s.completionRateDeltaWithoutStoppedAgents, 0)
  assert.deepEqual(s.efficiency.cliCalls, { n: 1, baselineMean: 2, candidateMean: 2, meanDelta: 0 })
  assert.equal(compareArms([row(1, stopped)], [row(1)]).summary.completionRateDeltaWithoutStoppedAgents, null)
})
