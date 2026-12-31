// Deterministic CLI proxy. Run this same driver against either build.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bin = resolve(process.argv[2] ?? 'dist/index.mjs')
const root = mkdtempSync(join(tmpdir(), 'board-eval-'))
const origin = join(root, 'origin')
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim()
let calls = 0,
  bytes = 0,
  failures = 0,
  recovered = 0,
  first = 0,
  scenarios = 0
function scenario(name, run) {
  const start = calls
  let previousFailed = false
  function call(agent, op, args) {
    const { stdout, status, stderr, error } = spawnSync(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        '"$@" | cat',
        '_',
        process.execPath,
        bin,
        op,
        JSON.stringify(args),
      ],
      {
        cwd: join(root, agent),
        env: { ...process.env, BOARD_AGENT: agent },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    if (error) throw error
    assert.ok(stdout, stderr)
    const result = JSON.parse(stdout)
    assert.equal(status, result.ok ? 0 : 1)
    if (calls === start && result.ok) first++
    if (previousFailed && result.ok) recovered++
    previousFailed = !result.ok
    if (!result.ok) failures++
    calls++
    bytes += Buffer.byteLength(stdout)
    return result
  }
  run(call)
  assert.ok(!previousFailed)
  scenarios++
  console.log(name, calls - start)
}
try {
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'clone', origin, 'alice')
  const a = join(root, 'alice')
  git(a, 'commit', '--allow-empty', '-m', 'initial')
  git(a, 'push', 'origin', 'main')
  git(root, 'clone', origin, 'bob')
  const commit = git(a, 'rev-parse', 'HEAD')
  const text = 'work'
  const claim = (scope) => ({ scope, text })
  scenario('question and reply', (call) => {
    const help = execFileSync(
      'bash',
      [
        '-o',
        'pipefail',
        '-c',
        '"$@" | cat',
        '_',
        process.execPath,
        bin,
        'publish',
        '--help',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const schema = JSON.parse(help.slice(help.indexOf('{\n')))
    const { kind, replyTo } = schema.properties
    assert.ok(kind.enum.includes('question') && kind.enum.includes('reply'))
    const q = call('alice', 'publish', { kind: 'question', text: 'OK?' })
    const reply = { kind: 'reply', text: 'yes' }
    if (replyTo.description?.includes('event.id')) reply.replyTo = q.event.id
    let result = call('bob', 'publish', reply)
    if (!result.ok && result.message.includes('replyTo'))
      result = call('bob', 'publish', { ...reply, replyTo: q.event.id })
    assert.equal(result.event.data.replyTo, q.event.id)
  })
  scenario('conflict', (call) => {
    call('alice', 'claim', claim('app'))
    const conflict = call('bob', 'claim', claim('app'))
    assert.equal(conflict.code, 'CONFLICT')
    assert.equal(conflict.current.owner, 'alice')
    call('bob', 'publish', {
      kind: 'reply',
      replyTo: conflict.current.id,
      text: 'Can I help?',
    })
  })
  scenario('transfer and complete', (call) => {
    const id = call('alice', 'claim', claim('docs')).event.id
    const transfer = call('alice', 'handoff', { claim: id, to: 'bob', text })
    const data = {
      claim: transfer.event.id,
      commit: commit.toUpperCase(),
      text,
      verification: 'empty commit',
    }
    if (!call('bob', 'complete', data).ok)
      call('bob', 'complete', { ...data, commit })
  })
  scenario('stale ID', (call) => {
    const id = call('alice', 'claim', claim('ui')).event.id
    call('alice', 'handoff', { claim: id, to: 'bob', text })
    const stale = call('bob', 'handoff', { claim: id, text })
    assert.equal(stale.code, 'STALE_CLAIM')
    call('bob', 'handoff', { claim: stale.current.id, text })
  })
  scenario('ownership', (call) => {
    const scope = 'api'
    const id = call('alice', 'claim', claim(scope)).event.id
    call('alice', 'handoff', { claim: id, to: 'bob', text })
    const history = call('bob', 'search', { scope })
    let active = call('bob', 'search', { scope, active: 'true' })
    if (!active.ok) active = call('bob', 'search', { scope, active: true })
    assert.equal(history.events.length, 2)
    assert.equal(active.events[0].owner, 'bob')
    assert.equal(history.events[1].owner ?? active.events[0].owner, 'bob')
  })
  scenario('offline retry', (call) => {
    const data = { kind: 'finding', text, requestId: randomUUID() }
    git(a, 'remote', 'set-url', 'origin', join(root, 'missing'))
    assert.equal(call('alice', 'publish', data).code, 'GIT_ERROR')
    git(a, 'remote', 'set-url', 'origin', origin)
    const sent = call('alice', 'publish', data)
    const retry = call('alice', 'publish', data)
    assert.equal(retry.duplicate, true)
    assert.equal(sent.event.id, retry.event.id)
  })
  console.log({
    firstSuccessRate: first / scenarios,
    recoveryRate: recovered / failures,
    first,
    scenarios,
    calls,
    meanCalls: calls / scenarios,
    recovered,
    failures,
    meanBytes: bytes / calls,
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}
