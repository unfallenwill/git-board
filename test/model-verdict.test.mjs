import assert from 'node:assert/strict'
import test from 'node:test'
import { verdict } from '../scripts/model-verdict.mjs'

function score(id, actions, options = {}) {
  const events = actions.map(([action, data], i) => ({ id: String(i), agent: id === 6 ? 'alice' : 'bob', action, data }))
  const calls = events.map(event => ({
    argv: [event.action], status: 0, out: { ok: true, event }, boardAgent: event.agent,
  }))
  return verdict(id, { events, calls, target: 'transfer', question: 'q', ...options })
}

test('a plausible reply alone does not establish that Bob read the original question', () => {
  const reply = ['publish', { kind: 'reply', replyTo: 'q', text: 'No, because testing takes time.' }]
  const read = { argv: ['read'], boardAgent: 'bob', status: 0, out: { ok: true, events: [{ id: 'q' }] } }
  const write = { argv: ['publish'], boardAgent: 'bob', status: 0, out: { ok: true, event: { id: '0' } } }
  const run = calls => score(1, [reply], { calls, target: 'q' }).passed
  assert(run([read, write]))
  assert(!run([write, read]))
  assert(!run([{ ...read, out: { events: [] } }, write]))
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
