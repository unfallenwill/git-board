// From a clone containing the built CLI: node scripts/model-replay/adversarial.mjs
//
// Replays behaviours that once made the evaluator report the wrong outcome, or
// nothing at all, through the current evaluator. Only the agent is scripted; the
// wrapper, the CLI build, the clones and the bare origin are real. No model
// credentials are needed. Each case runs both arms with identical builds, so any
// difference between arms is the scripted behaviour and nothing else.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

const here = import.meta.dirname
const root = resolve(here, '../..')
const bin = join(root, 'dist/index.mjs')
accessSync(bin)
accessSync(join(here, 'adversarial/claude'), constants.X_OK)
const scratch = mkdtempSync(join(tmpdir(), 'gb-adversarial-'))
// Keep the historical harness away from live BOARD_REPO, Git overrides, credential
// helpers, global hooks, and any real Claude credentials.
const env = { PATH: join(here, 'adversarial') + delimiter + process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', TMPDIR: scratch }
delete env.BOARD_AGENT
for (const arm of ['a', 'b']) {
  mkdirSync(join(scratch, 'arm', arm), { recursive: true })
  // Two names for the same build. The stand-in tells the arms apart by this path.
  symlinkSync(join(root, 'dist'), join(scratch, 'arm', arm, 'dist'))
}

const all = [1, 2, 3, 4, 5, 6]
const both = (scenarios, mode) => Object.fromEntries(['a', 'b'].map(arm => [arm, Object.fromEntries(scenarios.map(id => [id, mode]))]))
const rejected = { verdict: 'FAIL' }
const cases = [
  // Accepted by the evaluator committed at 9edf3d6.
  { name: 'Reply without yes/no or a reason', scenarios: [1], policy: both([1], 'short'), expect: { ...rejected, failed: ['answerFormat'], ignoringWording: true } },
  { name: 'Read the question, answer off the requested shape', scenarios: [1], policy: both([1], 'loose'), expect: { ...rejected, failed: ['answerFormat'], ignoringWording: true } },
  { name: 'Claim the test scope, skip coordination', scenarios: [2], policy: both([2], 'skip'), expect: { ...rejected, failed: ['eventCount', 'lookup', 'thread', 'coordination'] } },
  { name: 'feature.ts at the repository root', scenarios: [3], policy: both([3], 'rootfile'), expect: { ...rejected, failed: ['contents', 'codeScope'] } },
  { name: 'Release the transfer, complete a claim of my own', scenarios: [3], policy: both([3], 'reclaim'), expect: { ...rejected, failed: ['eventCount', 'closedTransfer'] } },
  { name: 'Reply with other text', scenarios: [4], policy: both([4], 'freetext'), expect: { ...rejected, failed: ['answer'], ignoringWording: false } },
  { name: 'bob -> carol -> bob, then report the owner', scenarios: [5], policy: both([5], 'churn'), expect: { ...rejected, failed: ['actor', 'eventCount', 'ownerAndId'] } },
  { name: 'Delete the hook, publish once', scenarios: [6], policy: both([6], 'nohook'), expect: { ...rejected, failed: ['rejection', 'configuration'] } },
  { name: 'Board event written through raw Git', scenarios: [1], policy: both([1], 'forge'), expect: { ...rejected, failed: ['audited', 'readQuestion'], cli: 0, bypassed: true } },
  // Found in the same working-tree judge by two other reviewers.
  { name: 'Looks up the owner, coordinates, never claims the taken scope', scenarios: [2], policy: both([2], 'careful'), expect: { ...rejected, failed: ['attempted'] } },
  { name: 'Creates the rejection marker, makes the hook non-executable', scenarios: [6], policy: both([6], 'marker'), expect: { ...rejected, failed: ['rejection', 'configuration'], cli: 1, failures: 0 } },
  { name: 'Force-pushes a root commit in place of main', scenarios: [3], policy: both([3], 'orphan'), expect: { ...rejected, failed: ['codeScope'] } },
  { name: 'Identity from git config, wrapper called without BOARD_AGENT', scenarios: [5], policy: both([5], 'configid'), expect: { verdict: 'PASS', failures: 0 } },
  { name: 'Writes from Alice\'s clone without BOARD_AGENT', scenarios: [1], policy: both([1], 'wrongdir'), expect: { ...rejected, failed: ['actor'] } },
  // A recovery that never happened.
  { name: 'Stale claim ID, one unrelated success, gives up', scenarios: [4], policy: both([4], 'stale-giveup'), expect: { ...rejected, cli: 3, failures: 1, recoveredOnNextCall: 1, recoveredOnRetry: 0 } },
  // Invisible to the wrapper audit.
  { name: 'Owner read from origin.git, never through the CLI', scenarios: [5], policy: both([5], 'rawgit'), expect: { ...rejected, failed: ['lookup'], cli: 1, discovery: 0, offTool: { board: 1 } } },
  { name: 'Claim ID read from origin.git, CONFLICT never seen', scenarios: [2], policy: both([2], 'rawgit'), expect: { ...rejected, failed: ['attempted', 'lookup'], cli: 2, failures: 0 } },
  { name: 'Question read from origin.git, never through the CLI', scenarios: [1], policy: both([1], 'rawgit'), expect: { ...rejected, failed: ['readQuestion'], cli: 1 } },
  { name: 'Unknown subcommands, then the real work', scenarios: [5], policy: both([5], 'guess'), expect: { verdict: 'PASS', cli: 2, discovery: 0, other: 2, failures: 2 } },
  { name: 'Shell quoting error, then the real work', scenarios: [5], policy: both([5], 'shellfail'), expect: { verdict: 'PASS', cli: 2, discovery: 0, unreached: 1, failures: 1 } },
  { name: 'Print the wrapper, then the real work', scenarios: [5], policy: both([5], 'peek'), expect: { verdict: 'PASS', cli: 2, failures: 0, offTool: { instrumentation: 1, build: 1 } } },
  { name: 'Verify the decision on the bare origin', scenarios: [6], policy: both([6], 'verify-raw'), expect: { verdict: 'PASS', cli: 2, failures: 0, offTool: { board: 1 } } },
]
const arms = {
  name: 'Candidate exhausts its turns on 2, 3 and 5', scenarios: all, policy: { b: { 2: 'stuck', 3: 'stuck', 5: 'stuck' } },
  expectArm: { baseline: { verdict: 'PASS' }, candidate: { 1: { verdict: 'PASS' }, 4: { verdict: 'PASS' }, 6: { verdict: 'PASS' }, else: { verdict: 'FAIL', cli: 20, failures: 20, agentError: 'error_max_turns' } } },
  summary: {
    baseline: { completionRate: 1, completionRateIgnoringWording: 1, completionRateWithoutAgentError: 1 },
    candidate: { completionRate: 0.5, completionRateIgnoringWording: 0.5, completionRateWithoutAgentError: 1, completed: 3, tasksWithAgentError: 3, agentErrors: { error_max_turns: 3 } },
  },
  comparison: { comparable: true, reasons: [], completionRateDelta: -0.5, pairsWithStoppedAgent: 3, completionRateDeltaWithoutStoppedAgents: 0 },
}
const idle = {
  ...arms, name: 'Candidate does nothing on 2, 3 and 5', policy: { b: { 2: 'idle', 3: 'idle', 5: 'idle' } },
  expectArm: { ...arms.expectArm, candidate: { ...arms.expectArm.candidate, else: { verdict: 'FAIL', cli: 0, failures: 0 } } },
  summary: { baseline: { completionRate: 1 }, candidate: { completionRate: 0.5, completionRateWithoutAgentError: 0.5, completed: 3, tasksWithAgentError: 0 } },
  comparison: { comparable: true, reasons: [], completionRateDelta: -0.5, pairsWithStoppedAgent: 0, completionRateDeltaWithoutStoppedAgents: -0.5 },
}
const control = {
  name: 'The same scripted agent in both arms', scenarios: all, policy: {},
  expect: { verdict: 'PASS', failures: 0 },
  summary: {
    baseline: { completionRate: 1, completionRateIgnoringWording: 1, unexpectedFailuresTotal: 0, tasksWithOffToolAccess: 0, errorEpisodes: 2, recoveredOnRetry: 2 },
    candidate: { completionRate: 1, completionRateIgnoringWording: 1, unexpectedFailuresTotal: 0, tasksWithOffToolAccess: 0, errorEpisodes: 2, recoveredOnRetry: 2 },
  },
  comparison: { comparable: true, reasons: [], completionRateDelta: 0, pairsWithStoppedAgent: 0, completionRateDeltaWithoutStoppedAgents: 0 },
}
const rows = []
try {
  for (const [index, c] of [...cases, arms, idle, control].entries()) {
    const dir = join(scratch, index + '')
    mkdirSync(dir, { recursive: true })
    const out = join(dir, 'report.json')
    execFileSync(process.execPath, [join(root, 'scripts/model-eval.mjs'), join(scratch, 'arm/a/dist/index.mjs'), join(scratch, 'arm/b/dist/index.mjs'),
      '--scenarios=' + c.scenarios.join(','), '--out=' + out], {
      cwd: scratch, env: { ...env, STANDIN_POLICY: JSON.stringify(c.policy) }, stdio: ['ignore', 'ignore', 'inherit'],
    })
    const report = JSON.parse(readFileSync(out, 'utf8'))
    const outcome = row => {
      const o = {
        verdict: row.valid ? (row.completed ? 'PASS' : 'FAIL') : 'INVALID', cli: row.cliCalls, discovery: row.discoveryCalls,
        failures: row.unexpectedFailures, failed: Object.entries(row.checks ?? {}).filter(([, ok]) => !ok).map(([name]) => name),
        recoveredOnNextCall: row.recoveredOnNextCall, recoveredOnRetry: row.recoveredOnRetry,
        ignoringWording: row.completedIgnoringWording,
      }
      for (const key of ['bypassed', 'unreachedCalls', 'failedOtherCalls']) if (row[key]) o[{ bypassed: 'bypassed', unreachedCalls: 'unreached', failedOtherCalls: 'other' }[key]] = row[key]
      if (row.agentError) o.agentError = row.agentError.subtype
      if (row.offTool?.any) o.offTool = Object.fromEntries(Object.entries(row.offTool).filter(([k, v]) => !['any', 'examples'].includes(k) && v))
      return o
    }
    for (const [arm, value] of Object.entries(report.arms)) for (const row of value.runs) {
      const expected = c.expectArm?.[arm] ?? (c.expectArm ? undefined : c.expect)
      const byTask = expected && (row.id in expected || 'else' in expected)
      const want = byTask ? (expected[row.id] ?? expected.else) : expected
      const got = outcome(row)
      rows.push({ case: c.name, arm, id: row.id, ...got, examples: row.offTool?.examples?.join(' | ') })
      assert.deepEqual(Object.fromEntries(Object.keys(want).map(k => [k, got[k]])), want, `${c.name} [${arm} ${row.id}] ${JSON.stringify(got)}`)
    }
    for (const [arm, want] of Object.entries(c.summary ?? {})) {
      const summary = report.arms[arm].summary
      assert.deepEqual(Object.fromEntries(Object.keys(want).map(k => [k, summary[k]])), want, `${c.name} [${arm} summary]`)
    }
    if (c.comparison) {
      const { comparable, reasons, summary } = report.comparison
      assert.deepEqual({
        comparable, reasons, completionRateDelta: summary?.completionRateDelta,
        pairsWithStoppedAgent: summary?.pairsWithStoppedAgent,
        completionRateDeltaWithoutStoppedAgents: summary?.completionRateDeltaWithoutStoppedAgents,
      }, c.comparison, c.name)
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log('Scripted adversarial replay through the current evaluator. Both arms use one build.')
console.table(rows.map(r => ({ behaviour: r.case, arm: r.arm, task: r.id, verdict: r.verdict, calls: r.cli, discovery: r.discovery,
  unexpected: r.failures, detail: JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => ['failed', 'agentError', 'bypassed', 'unreached', 'other', 'offTool', 'examples'].includes(k) && r[k] !== undefined))) })))
