import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, execFile } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const bin = resolve('dist/index.mjs')
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_COMMITTER_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_EMAIL: 'test@local',
}
function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'board-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  env.HOME = root
  env.XDG_CONFIG_HOME = root
  const origin = join(root, 'project.git'),
    a = join(root, 'alice'),
    b = join(root, 'bob')
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'clone', origin, a)
  writeFileSync(join(a, 'app'), 'ready\n')
  git(a, 'add', 'app')
  git(a, 'commit', '-m', 'start')
  git(a, 'push', 'origin', 'main')
  git(root, 'clone', origin, b)
  return { a, b, origin }
}
function call(
  cwd,
  action,
  data = {},
  ok = true,
  agent = cwd.split('/').at(-1),
) {
  return new Promise((resolve, reject) => {
    execFile(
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
        JSON.stringify(data),
      ],
      { cwd, env: { ...env, BOARD_AGENT: agent ?? undefined } },
      (err, out, stderr) => {
        try {
          const result = JSON.parse(out)
          if (ok !== null) assert.equal(result.ok, ok, out)
          assert.equal(!err, result.ok)
          resolve(result)
        } catch (e) {
          reject(
            new Error(String(err) + String(err?.signal) + out + stderr, {
              cause: e,
            }),
          )
        }
      },
    )
  })
}

test('concurrent claims, transfer, release, completion and reconstruction', async (t) => {
  const { a, b, origin } = fixture(t)
  const scope = 'app'
  const results = await Promise.all(
    [a, b].map((c) => call(c, 'claim', { scope, text: 'edit' }, null)),
  )
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results))
  const [winner, other] = results[0].ok ? [a, b] : [b, a]
  const { id, agent } = results.find((r) => r.ok).event
  const conflict = results.find((r) => !r.ok)
  assert.equal(conflict.code, 'CONFLICT')
  assert.deepEqual(conflict.current, { scope, id, owner: agent })
  assert.equal(
    (await call(other, 'handoff', { claim: id, text: 'release' }, false)).code,
    'STALE_CLAIM',
  )
  const to = other.split('/').at(-1)
  const transfer = await call(winner, 'handoff', {
    claim: id,
    to,
    text: 'take over',
  })
  const claim = transfer.event.id
  assert.equal(
    (await call(other, 'search', { active: true })).events[0].owner,
    to,
  )
  await call(other, 'handoff', { claim, text: 'done with scope' })
  const next = await call(winner, 'claim', { scope, text: 'finish' })
  await call(winner, 'handoff', { claim: id, text: 'old' }, false)
  writeFileSync(join(winner, 'app'), 'updated\n')
  git(winner, 'commit', '-am', 'change')
  const commit = git(winner, 'rev-parse', 'HEAD')
  const data = {
    claim: next.event.id,
    text: 'ready',
    commit,
    verification: 'test passed',
  }
  assert.equal(
    (await call(winner, 'complete', data, false)).code,
    'INVALID_COMMIT',
  )
  git(winner, 'push', 'origin', 'main')
  const done = await call(winner, 'complete', data)
  assert.match(
    (await call(other, 'inspect', { id: done.event.id })).patch,
    /\+updated/,
  )
  assert.equal((await call(other, 'read')).events.length, 5)
  rmSync(join(other, '.git/git-board/index.sqlite'))
  assert.equal((await call(other, 'read')).events.length, 0)
  assert.equal((await call(other, 'search', { scope })).events.length, 5)
  assert.deepEqual((await call(other, 'search', { active: true })).events, [])
  assert.equal(git(origin, 'ls-tree', 'git-board'), '')
  assert.equal(git(origin, 'rev-list', '--count', 'git-board'), '5')
  assert.equal(git(origin, 'rev-parse', 'main'), commit)
})

test('stdio MCP and CLI share a thread, independent cursors and idempotent writes', async (t) => {
  const { a, b } = fixture(t)
  writeFileSync(join(a, 'app'), 'staged')
  git(a, 'add', 'app')
  writeFileSync(join(a, 'app'), 'unstaged')
  const before = git(a, 'diff', '--cached')
  const client = new StdioClientTransport({
    command: 'bash',
    args: ['-c', 'cat | "$@" | cat', '_', process.execPath, bin, 'mcp'],
    cwd: b,
    env: { ...env, BOARD_AGENT: 'bob' },
  })
  await client.start()
  t.after(() => client.close())
  let idCounter = 0
  async function mcp(name, args = {}) {
    const id = ++idCounter
    const response = new Promise((resolve, reject) => {
      client.onerror = reject
      client.onclose = () => reject(Error('Server closed'))
      client.onmessage = (message) => message.id === id && resolve(message)
    })
    await client.send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        name: 'board_' + name,
        arguments: args,
      },
    })
    const { result } = await response
    assert.ok(!result.isError, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }
  const data = { kind: 'question', text: '要改吗？', requestId: randomUUID() }
  const first = await call(a, 'publish', data)
  assert.equal((await call(a, 'publish', data)).duplicate, true)
  assert.equal(
    (await call(a, 'publish', { ...data, text: 'other' }, false)).code,
    'ID_REUSED',
  )
  const id = first.event.id
  assert.equal((await mcp('read', { peek: true })).events[0].id, id)
  const reply = await mcp('publish', {
    kind: 'reply',
    replyTo: id,
    text: '可以',
  })
  assert.equal((await mcp('read', { limit: 1 })).more, true)
  assert.equal((await mcp('read')).events[0].id, reply.event.id)
  assert.equal((await call(a, 'read')).events.length, 2)
  assert.equal((await call(a, 'inspect', { id })).related[0].id, reply.event.id)
  assert.equal((await mcp('search', { query: '可以' })).events.length, 1)
  assert.equal(git(a, 'branch', '--show-current'), 'main')
  assert.equal(git(a, 'diff', '--cached'), before)
  assert.equal(readFileSync(join(a, 'app'), 'utf8'), 'unstaged')
})

test('modern stdio accepts self-contained requests and rejects missing metadata', async (t) => {
  const { a, b } = fixture(t)
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const requests = [
    [
      'tools/call',
      { name: 'board_publish', arguments: { kind: 'finding', text: 'modern' } },
    ],
    ['server/discover', {}],
    ['tools/list', {}],
    ['tools/call', { name: 'board_read', _meta: {} }],
    [
      'server/discover',
      {
        _meta: {
          ...meta,
          'io.modelcontextprotocol/protocolVersion': 'unknown',
        },
      },
    ],
    ['tools/call', { name: 'board_read' }],
    [
      'tools/call',
      {
        name: 'board_publish',
        arguments: { kind: 'reply', text: 'missing parent' },
      },
    ],
  ].map(([method, params], id) =>
    JSON.stringify({
      jsonrpc: '2.0',
      method,
      id,
      params: { _meta: meta, ...params },
    }),
  )
  const file = join(a, 'requests')
  writeFileSync(file, requests.join('\n') + '\n')
  const out = execFileSync(
    'bash',
    ['-c', '"$1" "$2" mcp < requests | cat', '_', process.execPath, bin],
    {
      cwd: a,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, BOARD_AGENT: undefined },
      encoding: 'utf8',
    },
  )
  const replies = out
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
    .sort((a, b) => a.id - b.id)
  assert.equal(replies[0].result.structuredContent.ok, true)
  assert.equal(
    replies[0].result.structuredContent.event.agent,
    git(a, 'config', '--local', 'board.agent'),
  )
  assert.deepEqual(replies[1].result.supportedVersions, ['2026-07-28'])
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.deepEqual(
    replies[1].result._meta['io.modelcontextprotocol/serverInfo'],
    {
      name: pkg.name,
      version: pkg.version,
    },
  )
  assert.equal(replies[1].result.ttlMs, 0)
  assert.equal(replies[1].result.cacheScope, 'private')
  assert.equal(replies[2].result.tools.length, 7)
  assert.equal(replies[3].error.code, -32602)
  assert.equal(replies[4].error.code, -32022)
  assert.equal(replies[5].result.resultType, 'complete')
  assert.equal(replies[5].result.structuredContent.events.length, 1)
  assert.equal(replies[6].result.isError, true)
  await Promise.all(
    [a, b].map((c) => call(c, 'publish', { kind: 'proposal', text: c })),
  )
  const page = await call(b, 'read')
  assert.equal(page.events.length, 3)
  assert.equal(new Set(page.events.map((e) => e.id)).size, 3)
})

test('a rewritten history fails closed, preserving local consumption state', async (t) => {
  const { a, b, origin } = fixture(t)
  await call(a, 'publish', { kind: 'proposal', text: 'original' })
  await call(b, 'read')
  const cursor = join(b, '.git/git-board/bob.cursor')
  const before = readFileSync(cursor, 'utf8')
  git(
    origin,
    'update-ref',
    'refs/heads/git-board',
    git(origin, 'rev-parse', 'main'),
  )
  const failure = await call(
    b,
    'publish',
    { kind: 'decision', text: 'must fail' },
    false,
  )
  assert.equal(failure.code, 'HISTORY_CHANGED')
  assert.match(failure.hint, /Do not .*index\.sqlite/i)
  assert.equal(readFileSync(cursor, 'utf8'), before)
  assert.equal(
    git(origin, 'rev-parse', 'git-board'),
    git(origin, 'rev-parse', 'main'),
  )
})

test('a rejected push never creates a local claim', async (t) => {
  const { a, origin } = fixture(t)
  const hook = join(origin, 'hooks/pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const data = { scope: 'src', text: 'claim' }
  const rejected = await call(a, 'claim', data, false)
  assert.equal(rejected.code, 'GIT_ERROR')
  assert.deepEqual((await call(a, 'search', { active: true })).events, [])
  rmSync(hook)
  await call(a, 'claim', data)
  assert.equal(git(origin, 'rev-list', '--count', 'git-board'), '1')
})

test('first use persists one UUID per clone, even across concurrent processes', async (t) => {
  const { a, b, origin } = fixture(t)
  writeFileSync(join(env.HOME, '.gitconfig'), '[board]\n agent = global-name\n')
  const nested = join(a, 'nested')
  mkdirSync(nested)
  const publish = (cwd, text) =>
    call(cwd, 'publish', { kind: 'finding', text }, true, null)
  const results = await Promise.all([publish(a, 'one'), publish(nested, 'two')])
  const id = git(a, 'config', '--local', '--get-all', 'board.agent')
  assert.match(
    id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )
  for (const result of results) assert.equal(result.event.agent, id)
  assert.equal(git(origin, 'log', '-1', '--format=%an', 'git-board'), id)
  assert.equal((await call(nested, 'read', {}, true, null)).events.length, 2)
  rmSync(join(a, '.git/git-board/index.sqlite'))
  assert.equal((await call(a, 'read', {}, true, null)).events.length, 0)
  const linked = join(env.HOME, 'linked')
  git(a, 'worktree', 'add', '--detach', linked, 'HEAD')
  assert.equal((await call(linked, 'read', {}, true, null)).events.length, 0)
  const other = await publish(b, 'three')
  assert.notEqual(other.event.agent, id)
  assert.equal(other.event.agent, git(b, 'config', '--local', 'board.agent'))
  assert.notEqual(other.event.agent, 'global-name')
})

test('explicit identities take precedence without changing local config', async (t) => {
  const { a } = fixture(t)
  const message = { kind: 'question', text: 'Who is here?' }
  const config = join(a, '.git/config')
  const before = readFileSync(config, 'utf8')
  assert.equal((await call(a, 'publish', message)).event.agent, 'alice')
  assert.equal(readFileSync(config, 'utf8'), before)
  git(a, 'config', '--local', 'board.agent', 'local-user')
  assert.equal(
    (await call(a, 'publish', message, true, null)).event.agent,
    'local-user',
  )
  assert.equal((await call(a, 'publish', message)).event.agent, 'alice')
  assert.equal(git(a, 'config', '--local', 'board.agent'), 'local-user')
})

test('SDK handshake, self-describing tools and full claim context without duplicate patches', async (t) => {
  const { a, b } = fixture(t)
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: 'bash',
      args: ['-c', 'cat | "$@" | cat', '_', process.execPath, bin, 'mcp'],
      cwd: b,
      env: { ...env, BOARD_AGENT: 'bob' },
    }),
  )
  t.after(() => client.close())
  const { tools } = await client.listTools()
  assert.equal(tools.length, 7)
  for (const tool of tools) {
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
        tool.name.slice(6),
        '--help',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    for (const [key, field] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(field.description, tool.name + '.' + key)
      assert.ok(help.includes(JSON.stringify(field.description)))
    }
  }
  const invoke = (name, args) =>
    client.callTool({ name: 'board_' + name, arguments: args })
  const scope = 'parser'
  const first = (await call(a, 'claim', { scope, text: 'work' })).event
  const transfer = (
    await call(a, 'handoff', { claim: first.id, to: 'bob', text: 'continue' })
  ).event
  const page = (await invoke('search', { scope, limit: '1' })).structuredContent
  assert.equal(page.more, true)
  const history = (await invoke('search', { scope, active: 'false' }))
    .structuredContent
  assert.equal(history.more, false)
  assert.equal(history.events[1].owner, 'bob')
  assert.equal(history.events[1].claimId, transfer.id)
  assert.equal(history.events[1].agent, 'alice')
  for (const query of ['text', 'claim'])
    assert.deepEqual(
      (await invoke('search', { query })).structuredContent.events,
      [],
    )
  const patchText = 'payload'.repeat(10000)
  writeFileSync(join(a, 'app'), patchText)
  git(a, 'commit', '-am', 'large')
  git(a, 'push', 'origin', 'main')
  const commit = git(a, 'rev-parse', 'HEAD')
  const data = {
    text: 'done',
    verification: 'checked',
    commit: commit.toUpperCase(),
    requestId: randomUUID(),
  }
  const invalid = await invoke('complete', { ...data, id: transfer.id })
  assert.ok(invalid.isError)
  assert.ok(
    invalid.structuredContent.errors.some(
      (e) => e.field === 'id' && e.expected.includes('claim'),
    ),
  )
  const done = (await invoke('complete', { ...data, claim: transfer.id }))
    .structuredContent
  assert.equal(done.event.data.commit, commit)
  assert.equal(
    (await call(b, 'complete', { ...data, commit, claim: transfer.id }))
      .duplicate,
    true,
  )
  const result = await invoke('inspect', { id: first.id })
  const { patch, truncated, related, current } = result.structuredContent
  assert.equal(current, null)
  assert.equal(truncated, true)
  assert.equal(patch.length, 64000)
  assert.deepEqual(
    related.map((e) => e.parentId),
    [first.id, transfer.id],
  )
  assert.doesNotMatch(result.content[0].text, /payload/)
  assert.equal(
    (await call(a, 'search', { query: 'CHECKED' })).events[0].id,
    done.event.id,
  )
})

test('reply tree includes ancestors, siblings and inherited scopes', async (t) => {
  const { a, b } = fixture(t)
  const post = async (cwd, args) =>
    (await call(cwd, 'publish', { kind: 'reply', text: 'note', ...args })).event
      .id
  const root = await post(a, { kind: 'question', scope: 'api' })
  const reply = await post(b, { replyTo: root })
  const child = await post(a, { replyTo: reply })
  const sibling = await post(a, { replyTo: root })
  const { event, related } = await call(b, 'inspect', { id: reply })
  assert.equal(event.parentId, root)
  assert.equal(event.scope, 'api')
  assert.deepEqual(
    related.map((e) => [e.id, e.parentId]),
    [
      [root, null],
      [child, reply],
      [sibling, root],
    ],
  )
  assert.equal(
    (await call(b, 'publish', { kind: 'reply', text: 'missing' }, false))
      .errors[0].field,
    'replyTo',
  )
  assert.equal(
    (await call(b, 'read', { peek: 'yes' }, false)).errors[0].field,
    'peek',
  )
})

test('MCP payloads stay valid JSON at any size, slim structuredContent, and give self-healing hints', async (t) => {
  const { a, b } = fixture(t)
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, 'mcp'],
    cwd: a,
    env: { ...env, BOARD_AGENT: 'alice' },
  })
  const client = new Client({ name: 'ergonomics-check', version: '1.0.0' })
  await client.connect(transport)
  t.after(() => client.close())

  const { tools } = await client.listTools()
  const schema = (name) => tools.find((t) => t.name === 'board_' + name).inputSchema.properties
  assert.match(schema('publish').scope.description, /inherits? its parent scope/i)
  assert.match(schema('search').scope.description, /effective scope/i)
  assert.match(schema('inspect').id.description, /event\.id/i)

  // Build a thread whose JSON far exceeds 2048 chars, with requestIds set.
  const q = await call(a, 'publish', { kind: 'question', text: 'Big payload test' })
  for (let i = 0; i < 10; i++) {
    const r = await client.callTool({
      name: 'board_publish',
      arguments: {
        kind: 'reply',
        replyTo: q.event.id,
        text: `Reply ${i}: ` + '详细说明 unicode 与 whitespace 处理 '.repeat(12),
        requestId: randomUUID(),
      },
    })
    assert.equal(r.isError, false, JSON.stringify(r))
    // structuredContent strips data.requestId (identical to event.id) but keeps hash.
    assert.equal('requestId' in r.structuredContent.event.data, false)
    assert.equal(typeof r.structuredContent.event.hash, 'string')
    assert.equal(typeof r.structuredContent.event.data.text, 'string')
    // content[0].text must remain parseable JSON and keep CLI-equivalent fields.
    const parsed = JSON.parse(r.content[0].text)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.event.data.requestId, r.structuredContent.event.id)
  }
  const readMcp = await client.callTool({ name: 'board_read', arguments: { peek: true, limit: 100 } })
  assert.ok(JSON.stringify(readMcp.structuredContent).length > 4000)
  const parsedRead = JSON.parse(readMcp.content[0].text)
  assert.equal(parsedRead.events.length, readMcp.structuredContent.events.length)
  assert.ok(readMcp.structuredContent.events.every((e) => !('requestId' in e.data)))

  // Self-handoff INVALID carries structured errors and hint.
  const claim = (await call(a, 'claim', { scope: 'self-test', text: 'mine' })).event.id
  const selfTo = await client.callTool({
    name: 'board_handoff',
    arguments: { claim, to: 'alice', text: 'to me' },
  })
  assert.equal(selfTo.isError, true)
  assert.equal(selfTo.structuredContent.code, 'INVALID')
  assert.equal(selfTo.structuredContent.errors[0].field, 'to')
  assert.match(selfTo.structuredContent.hint, /omit "to"|release/i)

  // STALE_CLAIM on a released scope explains current=null and how to re-claim.
  const released = await call(a, 'handoff', { claim, text: 'release scope' })
  const stale = await client.callTool({
    name: 'board_handoff',
    arguments: { claim, text: 'stale attempt' },
  })
  assert.equal(stale.structuredContent.code, 'STALE_CLAIM')
  assert.equal(stale.structuredContent.current, null)
  assert.match(stale.structuredContent.hint, /claim/i)
  assert.ok(released.event.id)

  // STALE_CLAIM when another agent tries to operate on my current claim:
  // hint tells them only the current owner can use current.id.
  const claimS2 = (await call(a, 'claim', { scope: 'self-test-2', text: 'other' })).event.id
  const otherStale = await call(b, 'handoff', { claim: claimS2, text: 'not owner' }, false)
  assert.equal(otherStale.code, 'STALE_CLAIM')
  assert.equal(otherStale.current.owner, 'alice')
  assert.equal(otherStale.claim, claimS2)
  assert.match(otherStale.hint, new RegExp(`claim="${claimS2}"`))

  // NOT_FOUND: passing a publish event ID to handoff, and unknown inspect ID.
  const notClaim = await client.callTool({
    name: 'board_complete',
    arguments: { claim: q.event.id, commit: 'a'.repeat(40), text: 'x', verification: 'y' },
  })
  assert.equal(notClaim.structuredContent.code, 'NOT_FOUND')
  assert.match(notClaim.structuredContent.hint, /search/i)
  const noEvent = await client.callTool({
    name: 'board_inspect',
    arguments: { id: randomUUID() },
  })
  assert.equal(noEvent.structuredContent.code, 'NOT_FOUND')
  assert.ok(noEvent.structuredContent.hint)

  // INVALID_COMMIT is distinguishable from INVALID via code and hint.
  const reclaim = (await call(a, 'claim', { scope: 'commit-hint', text: 'c' })).event.id
  const badCommit = await client.callTool({
    name: 'board_complete',
    arguments: { claim: reclaim, commit: 'a'.repeat(40), text: 'x', verification: 'y' },
  })
  assert.equal(badCommit.structuredContent.code, 'INVALID_COMMIT')
  assert.match(badCommit.structuredContent.hint, /push/i)

  const again = (await call(a, 'claim', { scope: 'self-test', text: 're-claimed' })).event.id
  // Inspect any event in a claim chain sees the chain and completion patch.
  writeFileSync(join(a, 'app'), 'chain patch content\n')
  git(a, 'commit', '-am', 'chain change')
  git(a, 'push', 'origin', 'main')
  const sha = git(a, 'rev-parse', 'HEAD')
  const done = await call(a, 'complete', {
    claim: again,
    commit: sha,
    text: 'done',
    verification: 'verified',
  })
  const fromOrig = await client.callTool({ name: 'board_inspect', arguments: { id: again } })
  assert.match(fromOrig.structuredContent.patch, /\+chain patch content/)
  assert.ok(JSON.parse(fromOrig.content[0].text).ok)
  const fromDoneText = JSON.parse(
    (await client.callTool({ name: 'board_inspect', arguments: { id: done.event.id } })).content[0].text,
  )
  assert.match(fromDoneText.patch, /structuredContent\.patch/)
  assert.match(fromDoneText.patch, /gitboard inspect/)
})

test('legacy v1 events without new fields replay cleanly and keep exact idempotent comparisons', async (t) => {
  const { a, b, origin } = fixture(t)
  // Simulate a v1 event committed by an older client (no requestId field, or an
  // explicit requestId, and data.scope omitted on a non-reply message).
  const oldId1 = randomUUID()
  const oldId2 = randomUUID()
  const commitTree = git(origin, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', JSON.stringify({
    v: 1,
    id: oldId1,
    agent: 'legacy-alice',
    time: '2026-12-31T10:00:00.000Z',
    action: 'claim',
    data: { scope: 'legacy/scope.ts', text: 'legacy work' },
  }))
  const commitTree2 = git(origin, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-p', commitTree, '-m', JSON.stringify({
    v: 1,
    id: oldId2,
    agent: 'legacy-alice',
    time: '2026-12-31T10:01:00.000Z',
    action: 'publish',
    data: { kind: 'reply', replyTo: oldId1, text: 'legacy note' },
  }))
  git(origin, 'update-ref', 'refs/heads/git-board', commitTree2)

  // New clone (b) replays history without modifying or rejecting legacy data.
  const readB = await call(b, 'read', { limit: '10' })
  assert.equal(readB.events.length, 2)
  assert.deepEqual(readB.events[0].data, { scope: 'legacy/scope.ts', text: 'legacy work' })
  assert.equal(readB.events[1].data.scope, undefined)

  // Force full index rebuild and verify replay + effective scope inheritance.
  rmSync(join(b, '.git/git-board/index.sqlite'))
  assert.equal((await call(b, 'search', { scope: 'legacy/scope.ts' })).events.length, 2)

  // Legacy claim is still owned by legacy-alice and completable by them.
  writeFileSync(join(a, 'app'), 'legacy completion\n')
  git(a, 'commit', '-am', 'legacy change')
  git(a, 'push', 'origin', 'main')
  const sha = git(a, 'rev-parse', 'HEAD')
  const reqId = randomUUID()
  const completeData = { claim: oldId1, commit: sha.toUpperCase(), text: 'done', verification: 'ok', requestId: reqId }
  const first = await call(a, 'complete', completeData, true, 'legacy-alice')
  assert.equal(first.event.data.commit, sha.toLowerCase())
  assert.equal('hash' in first.event && typeof first.event.hash, 'string')
  // Retrying with the exact original caller payload hits idempotency (prior.data normalized identically).
  const retry = await call(a, 'complete', completeData, true, 'legacy-alice')
  assert.equal(retry.duplicate, true)
  assert.equal(retry.event.id, first.event.id)
  assert.equal((await call(b, 'search', { active: true })).events.length, 0)
})
