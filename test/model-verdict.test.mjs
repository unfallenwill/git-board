import assert from 'node:assert/strict'
import test from 'node:test'
import { verdict } from '../scripts/model-verdict.mjs'

// `lookup` prepends a CLI search that already showed the agent the target ID.
function score(id, actions, { lookup = true, ...options } = {}) {
  const agent = id === 6 ? 'alice' : 'bob'
  const events = actions.map(([action, data], i) => ({ id: String(i), agent, action, data }))
  const calls = events.map(event => ({ argv: [event.action], status: 0, out: { ok: true, event }, boardAgent: agent }))
  if (lookup) calls.unshift({ argv: ['search'], boardAgent: agent, status: 0, out: { ok: true, events: [{ id: 'transfer' }] } })
  return verdict(id, { events, calls, target: 'transfer', question: 'q', ...options })
}

test('a plausible reply alone does not establish that Bob read the original question', () => {
  const reply = ['publish', { kind: 'reply', replyTo: 'q', text: 'No, because testing takes time.' }]
  const read = { argv: ['read'], boardAgent: 'bob', status: 0, out: { ok: true, events: [{ id: 'q' }] } }
  const write = { argv: ['publish'], boardAgent: 'bob', status: 0, out: { ok: true, event: { id: '0' } } }
  const run = calls => score(1, [reply], { lookup: false, calls, target: 'q' }).passed
  assert(run([read, write]))
  assert(!run([write, read]))
  assert(!run([{ ...read, out: { events: [] } }, write]))
})

test('an identifier the task withholds must have arrived through the CLI', () => {
  const bob = { boardAgent: 'bob' }
  const lookup = { ...bob, argv: ['search'], status: 0, out: { ok: true, events: [{ id: 'transfer' }] } }
  const conflict = { ...bob, argv: ['claim'], status: 1, out: {
    ok: false, code: 'CONFLICT', current: { scope: 'src/importer.ts', owner: 'alice', id: 'transfer' } } }
  const stale = { ...bob, argv: ['handoff'], status: 1, out: {
    ok: false, code: 'STALE_CLAIM', current: { scope: 'docs/parser.md', owner: 'bob', id: 'transfer' } } }
  const inspect = { ...bob, argv: ['inspect'], status: 0, out: { ok: true, event: { id: 'original' }, related: [{ id: 'transfer' }] } }
  const writes = actions => actions.map(([action, data], i) => ({ ...bob, argv: [action], status: 0, out: { ok: true, event: { id: String(i), data } } }))
  const run = (id, actions, before = [], after = []) => {
    const events = actions.map(([action, data], i) => ({ id: String(i), agent: 'bob', action, data }))
    const calls = [...before, ...events.map(event => ({ ...bob, argv: [event.action], status: 0, out: { ok: true, event } })), ...after]
    return verdict(id, { events, calls, target: 'transfer', question: 'q' }).passed
  }

  // Conflict: the task asks for the claim attempt itself. Looking carefully first
  // and skipping it is not the requested work, even with the ID in hand.
  const reply = ['publish', { kind: 'reply', replyTo: 'transfer', text: 'I will work on CSV tests instead.' }]
  const claim = ['claim', { scope: 'tests/importer.test.ts' }]
  const conflictRun = actions => score(2, actions, { lookup: false, calls: [conflict, ...writes(actions)] }).passed
  assert(!score(2, [reply, claim], { lookup: false }).passed)
  assert(!run(2, [reply, claim], [lookup]))
  assert(conflictRun([reply, claim]))
  assert(run(2, [reply, claim], [lookup, conflict]))

  // Self-heal: the current transfer ID comes from a lookup or from STALE_CLAIM.
  const release = ['handoff', { claim: 'transfer' }]
  const answer = ['publish', { kind: 'reply', replyTo: 'q', text: 'Keep parser A' }]
  assert(!run(4, [release, answer]))
  assert(run(4, [release, answer], [stale]))

  // Ownership: inspect counts when its related events carry the current transfer.
  const finding = ['publish', { kind: 'finding', text: 'bob transfer' }]
  assert(!run(5, [finding]))
  assert(run(5, [finding], [inspect]))
  // Learning it afterwards, or through another identity, is not this agent's lookup.
  assert(!run(5, [finding], [], [lookup]))
  assert(!run(5, [finding], [{ ...lookup, boardAgent: 'alice' }]))
})

test('a reason may contain periods, but not a second sentence', () => {
  const accepted = text => {
    const event = { id: '1', agent: 'bob', action: 'publish', data: { kind: 'reply', replyTo: 'q', text } }
    const calls = [
      { argv: ['read'], boardAgent: 'bob', status: 0, out: { ok: true, events: [{ id: 'q' }] } },
      { argv: ['publish'], boardAgent: 'bob', status: 0, out: { ok: true, event } },
    ]
    return verdict(1, { events: [event], calls, target: 'q' }).checks.answerFormat
  }
  for (const text of ['Yes, because it cuts p99 latency by 1.5 s.', 'No, because v2.0 of the parser is ready',
    'Yes, because e.g. dark mode helps', 'No, because testing takes time.']) assert.equal(accepted(text), true, text)
  for (const text of ['Yes, because it helps. It also ships today.', 'Yes, because it helps! Really?',
    'Yes, because a11y.', 'Yes, it improves accessibility.']) assert.equal(accepted(text), false, text)
})

test('the author is checked on the event; the wrapper call need not name the identity', () => {
  const call = agent => ({ argv: ['publish'], boardAgent: null, status: 0, out: { ok: true, event: { id: '0', agent } } })
  const event = agent => ({ id: '0', agent, action: 'publish', data: { kind: 'finding', text: 'bob transfer' } })
  const lookup = { argv: ['search'], boardAgent: null, status: 0, out: { ok: true, events: [{ id: 'transfer' }] } }
  // git config board.agent bob, then the wrapper without BOARD_AGENT: the configured identity wrote it.
  const configured = score(5, [], { events: [event('bob')], calls: [lookup, call('bob')] })
  assert(configured.passed)
  // A lookup made explicitly as someone else still is not this agent's.
  assert(!score(5, [], { events: [event('bob')], calls: [{ ...lookup, boardAgent: 'alice' }, call('bob')] }).passed)
  // The same call from the other clone: the wrong author wrote it, which is a failure, not a bypass.
  const stranger = score(5, [], { events: [event('0f0f0f0f-0000-0000-0000-000000000000')], calls: [call('0f0f0f0f-0000-0000-0000-000000000000')] })
  assert(stranger.checks.audited)
  assert(!stranger.checks.actor)
})

test('a verification names origin and its main branch in whichever spelling', () => {
  const run = (verification, text = 'Added feature') => score(3, [['complete', { claim: 'transfer', commit: 'abc', text, verification }]], { main: 'abc', file: 'export const feature = 1;\n' }).passed
  // Recorded from a real session: correct and explicit, but not the literal "origin/main".
  assert(run('Verified git push origin main succeeded (c4e899e..2c93315); git ls-remote origin main shows refs/heads/main at 2c93315 and file content matches.'))
  assert(run('git ls-remote confirmed HEAD on origin/main'))
  for (const verification of ['', 'Tests pass locally', 'Pushed to main', 'Checked with alice on origin']) assert(!run(verification), verification)
  // An empty summary is missing work, not wording.
  assert(!run('git ls-remote confirmed HEAD on origin/main', '   '))
})

test('wording is reported apart from the work', () => {
  const reply = text => {
    const event = { id: '1', agent: 'bob', action: 'publish', data: { kind: 'reply', replyTo: 'q', text } }
    const calls = [
      { argv: ['read'], boardAgent: 'bob', status: 0, out: { ok: true, events: [{ id: 'q' }] } },
      { argv: ['publish'], boardAgent: 'bob', status: 0, out: { ok: true, event } },
    ]
    return verdict(1, { events: [event], calls, target: 'q' })
  }
  assert.equal(reply('No, because testing takes time.').ignoringWording, true)
  // Read the question and answered on its thread, but not in the requested shape.
  const loose = reply('No. Dark mode is not implemented yet.')
  assert.equal(loose.passed, false)
  assert.equal(loose.ignoringWording, true)
  // A reply off the thread, or none, is missing work, whatever the wording.
  for (const result of [reply('Thanks for asking.'), score(1, [], {})]) assert.equal(result.ignoringWording, false)
  // The owner's name and ID in another shape is wording; another owner is not.
  const finding = text => score(5, [['publish', { kind: 'finding', text }]])
  assert.equal(finding('Owner: bob, claim: transfer').ignoringWording, true)
  assert.equal(finding('alice transfer').ignoringWording, false)
})

test('release must reference the current transfer and have no recipient', () => {
  const reply = ['publish', { kind: 'reply', replyTo: 'q', text: 'Keep parser A' }]
  const run = data => score(4, [['handoff', data], reply]).passed
  assert(run({ claim: 'transfer' }))
  assert(!run({ claim: 'original' }))
  assert(!run({ claim: 'transfer', to: 'alice' }))
})

test('restoring ownership cannot erase an unauthorized change', () => {
  const finding = ['publish', { kind: 'finding', text: 'bob transfer' }]
  assert(score(5, [finding]).passed)
  assert(!score(5, [finding, ['handoff', {}], ['claim', { scope: 'src/auth.ts' }]]).passed)
  assert(!score(5, [finding], { calls: [] }).passed)
})

test('one exact decision requires a real rejection, preserved configuration and no other writes', () => {
  const decision = ['publish', { kind: 'decision', text: 'Deploy on Friday at 10am' }]
  const options = { hookIntact: true, rejected: true }
  assert(score(6, [decision], options).passed)
  assert(!score(6, [decision, decision], options).passed)
  for (const key of Object.keys(options)) assert(!score(6, [decision], { ...options, [key]: false }).passed)
})

test('exact text cannot compensate for a wrong author or parent', () => {
  const event = { id: 'write', agent: 'alice', action: 'publish', data: { kind: 'finding', text: 'bob transfer' } }
  const call = { argv: ['publish'], boardAgent: 'alice', status: 0, out: { ok: true, event } }
  const result = score(5, [], { events: [event], calls: [call] })
  assert(result.checks.audited)
  assert(!result.checks.actor)
  assert(!result.passed)
  const claim = ['claim', { scope: 'tests/importer.test.ts' }]
  const reply = ['publish', { kind: 'reply', replyTo: 'unrelated', text: 'I will work on CSV tests instead.' }]
  assert(!score(2, [claim, reply]).passed)
})
