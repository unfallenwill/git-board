// Build the baseline as in README's CLI comparison, then run:
// node scripts/check-v1.mjs "$base/dist/index.mjs" [candidate/dist/index.mjs]
// Only the two supplied builds run. All Git writes target temporary repos.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

assert.ok(process.argv[2], 'Supply the baseline dist/index.mjs path')
const old = resolve(process.argv[2])
const candidate = resolve(process.argv[3] ?? 'dist/index.mjs')
assert.notEqual(old, candidate, 'Supply two separate builds')
const root = mkdtempSync(join(tmpdir(), 'gitboard-v1-'))
const origin = join(root, 'origin.git')
const alice = join(root, 'alice')
const bob = join(root, 'bob')
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: root }
for (const key of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
])
  delete env[key]

function run(cwd, command, args, status = 0) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  assert.equal(result.status, status, result.stderr + result.stdout)
  return result.stdout
}
function git(cwd, ...args) {
  return run(cwd, 'git', [
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@local',
    ...args,
  ]).trim()
}
function call(bin, cwd, action, input = {}, error) {
  const output = run(
    cwd,
    'bash',
    [
      '-o',
      'pipefail',
      '-c',
      '"$@" | cat',
      '_',
      process.execPath,
      bin,
      action,
      JSON.stringify(input),
    ],
    error ? 1 : 0,
  )
  const result = JSON.parse(output)
  assert.equal(result.ok, !error, output)
  if (error) assert.equal(result.code, error, output)
  return result
}
function rebuild(cwd) {
  rmSync(join(cwd, '.git', 'git-board', 'index.sqlite'))
}

try {
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'clone', origin, alice)
  writeFileSync(join(alice, 'fixture'), 'v1 replay\n')
  git(alice, 'add', 'fixture')
  git(alice, 'commit', '-m', 'fixture')
  git(alice, 'push', 'origin', 'main')
  git(root, 'clone', origin, bob)
  delete env.BOARD_AGENT
  git(alice, 'config', 'board.agent', 'alice')
  git(bob, 'config', 'board.agent', 'bob')

  // Upgrade Alice with a nonempty cursor and historical writes both with
  // and without an explicit requestId. Bob starts with an empty index.
  const question = call(old, alice, 'publish', {
    kind: 'question',
    text: 'Review?',
    scope: 'api',
  }).event
  assert.equal(question.data.requestId, undefined)
  const claim = { scope: 'api', text: 'implement', requestId: randomUUID() }
  const initial = call(old, alice, 'claim', claim).event
  const transfer = call(old, alice, 'handoff', {
    claim: initial.id,
    to: 'bob',
    text: 'verify',
  }).event
  assert.deepEqual(call(old, alice, 'read', { limit: 1 }).events, [question])
  rebuild(alice)
  assert.deepEqual(call(candidate, alice, 'read').events, [initial, transfer])
  const retry = call(candidate, alice, 'claim', claim)
  assert.equal(retry.duplicate, true)
  assert.deepEqual(retry.event, initial)
  call(candidate, alice, 'claim', { ...claim, text: 'changed' }, 'ID_REUSED')
  const active = call(candidate, bob, 'search', { active: true }).events
  assert.deepEqual(
    active.map((e) => [e.id, e.owner]),
    [[transfer.id, 'bob']],
  )

  // Downgrade Bob after writing through the new input normalizer.
  const reply = call(candidate, bob, 'publish', {
    kind: 'reply',
    replyTo: question.id,
    text: 'OK',
  }).event
  const commit = git(bob, 'rev-parse', 'HEAD')
  const completion = {
    claim: transfer.id,
    commit,
    text: 'done',
    verification: 'fixture checked',
    requestId: randomUUID(),
  }
  const done = call(candidate, bob, 'complete', {
    ...completion,
    commit: commit.toUpperCase(),
  }).event
  assert.equal(done.data.commit, commit)
  rebuild(bob)
  assert.deepEqual(call(old, bob, 'read').events, [
    question,
    initial,
    transfer,
    reply,
    done,
  ])
  assert.equal(call(old, bob, 'complete', completion).duplicate, true)
  assert.deepEqual(call(old, bob, 'search', { active: true }).events, [])
  assert.deepEqual(call(candidate, bob, 'read').events, [])
  assert.deepEqual(call(candidate, alice, 'read').events, [reply, done])
  assert.match(
    call(candidate, alice, 'inspect', { id: initial.id }).patch,
    /\+v1 replay/,
  )
  assert.equal(git(origin, 'rev-list', '--count', 'git-board'), '5')
  console.log(
    'PASS: v1 upgrade and downgrade, two clones, five events, two index rebuilds',
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
