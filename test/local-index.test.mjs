import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { LocalIndex } from '../src/local-index.ts'
import { parseEvent } from '../src/protocol.ts'

function fixture(t) {
  const index = new LocalIndex(new DatabaseSync(':memory:'), '')
  t.after(() => index.close())
  return index
}

function claim() {
  return parseEvent(
    JSON.stringify({
      v: 1,
      id: randomUUID(),
      agent: 'alice',
      time: new Date().toISOString(),
      action: 'claim',
      data: { scope: 'app', text: 'edit' },
    }),
  )
}

test('an asynchronous transaction failure rolls back the event and its ownership', async (t) => {
  const index = fixture(t)
  const event = claim()
  await assert.rejects(
    index.transaction(async () => {
      index.append('first', event)
      await Promise.resolve()
      throw Error('interrupted')
    }),
    /interrupted/,
  )
  assert.equal(index.lastHash(), undefined)
  assert.deepEqual(index.search({ active: true }).events, [])
  await index.transaction(async () => index.append('second', event))
  assert.equal(index.event(event.id).hash, 'second')
})

test('replay and live validation report the same conflicting owner', (t) => {
  const index = fixture(t)
  const first = claim()
  index.append('first', first)
  const other = { ...claim(), agent: 'bob' }
  const conflict = {
    code: 'CONFLICT',
    details: {
      current: { id: first.id, scope: 'app', owner: 'alice' },
      hint: `Coordinate with current.owner (alice) via publish using replyTo="${first.id}", or claim a different exact scope.`,
    },
  }
  assert.throws(() => index.validate(other), conflict)
  assert.throws(() => index.append('second', other), conflict)
  assert.equal(index.lastHash(), 'first')
})
