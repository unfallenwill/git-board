#!/usr/bin/env node
// Deterministic ergonomics proxy for comparing two gitboard builds.
//
// Fairness contract: every decision below is made by the SAME code for both
// builds. The proxy never checks version-specific strings and never relaxes
// assertions for older builds.
//
//   - Arguments are built from the build's own `--help` JSON Schema plus task
//     intent. A non-required field is only auto-filled from context when its
//     generic description says it is required (matching /required/i).
//   - On failure, ONE shared `repairOnce` routine tries to fix arguments using
//     structured `errors` when present, or by parsing Zod JSON out of `message`,
//     plus generic domain knowledge (replies need a target ID, claim refs use
//     `claim`, code SHAs are hex, booleans are true/false).
//
// Usage: node scripts/ergonomics.mjs [path/to/dist/index.mjs] [--json]
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bin = resolve(process.argv[2] ?? 'dist/index.mjs')
const asJson = process.argv.includes('--json')
const root = mkdtempSync(join(tmpdir(), 'board-eval-'))
const origin = join(root, 'origin.git')

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_COMMITTER_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

const stats = {
  calls: 0,
  okCalls: 0,
  failures: 0,
  schemaLookups: 0,
  bytes: 0,
  scenarios: 0,
  completed: 0,
  firstCallOk: 0,
  errorEpisodes: 0,
  nextCallRecovered: 0,
  errorScenarios: 0,
  recoveredScenarios: 0,
}

const schemaCache = new Map()
function loadSchema(action) {
  if (schemaCache.has(action)) return schemaCache.get(action)
  const help = execFileSync(process.execPath, [bin, action, '--help'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const start = help.indexOf('{\n')
  const schema = start >= 0 ? JSON.parse(help.slice(start)) : { properties: {} }
  stats.schemaLookups++
  schemaCache.set(action, schema)
  return schema
}

// Generic schema-driven argument builder: taskIntent holds the values the
// caller knows semantically. Only keys present in the schema's properties are
// kept; optional context fields (like replyTo on a reply) are attached only if
// the schema marks them required or describes them as required.
function argsFromSchema(action, taskIntent, optionalContext = {}) {
  const schema = loadSchema(action)
  const props = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  const out = {}
  for (const [key, value] of Object.entries(taskIntent)) {
    if (value !== undefined && key in props) out[key] = value
  }
  for (const [key, value] of Object.entries(optionalContext)) {
    if (value === undefined || key in out || !(key in props)) continue
    const desc = String(props[key].description ?? '')
    if (required.has(key) || /\brequired\b/i.test(desc)) out[key] = value
  }
  return out
}

// One shared recovery policy applied to whichever error object came back.
function extractFieldProblems(result) {
  const missing = new Set()
  const unknown = new Set()
  const wrongType = new Set()
  const rename = {}
  const add = (field, kind, expected = '') => {
    if (!field) return
    if (kind === 'unknown') unknown.add(field)
    else if (kind === 'type') wrongType.add(field)
    else missing.add(field)
    const m = /instead of \w+|Use (\w+) for/i.exec(String(expected))
    if (m) {
      const target = /Use (\w+) for/.exec(expected)?.[1] ?? /\bclaim\b/.exec(String(expected))?.[0]
      if (target) rename[field] = target
    }
  }
  if (Array.isArray(result.errors)) {
    for (const e of result.errors) {
      const text = `${e.issue} ${e.expected}`
      const kind = /unknown field|unrecognized|remove this field/i.test(text)
        ? 'unknown'
        : /received (undefined|string)|expected/i.test(String(e.issue)) &&
            !/use \w+ instead/i.test(String(e.expected))
          ? /expected .+, received/i.test(String(e.issue))
            ? 'type'
            : 'missing'
          : 'missing'
      add(e.field, kind, `${e.issue} ${e.expected}`)
      if (e.field === 'id' && !missing.has('claim')) rename[e.field] = 'claim'
    }
  } else {
    // Fall back to parsing whatever text/Zod JSON the build returned.
    const raw = String(result.message ?? '')
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const issue of parsed) {
          const f = Array.isArray(issue.path) && issue.path.length ? issue.path[0] : undefined
          if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys))
            for (const k of issue.keys) add(k, 'unknown')
          else if (issue.code === 'invalid_type') add(f, 'type')
          else if (issue.code === 'invalid_format' || issue.code === 'invalid_string') add(f, 'type')
          else if (f) add(f, 'missing')
        }
      }
    } catch {
      // Not JSON; scan for field names mentioned in the message text.
    }
    for (const m of raw.matchAll(/"keys"\s*:\s*\[\s*"([^"]+)"/g)) add(m[1], 'unknown')
    for (const m of raw.matchAll(/Unrecognized key:\s*\\?"([^"\\]+)\\?"/g)) add(m[1], 'unknown')
    for (const m of raw.matchAll(/"path"\s*:\s*\[\s*"([^"]+)"/g)) {
      if (!unknown.has(m[1])) add(m[1], 'type')
    }
  }
  return { missing, unknown, wrongType, rename }
}

function repairOnce(action, args, result, ctx) {
  const next = structuredClone(args)
  if (result.code === 'CONFLICT' || result.code === 'INVALID_COMMIT') {
    if (result.code === 'INVALID_COMMIT' && ctx.pushedCommit) {
      next.commit = ctx.pushedCommit
      return next
    }
    return null
  }
  if (result.code === 'STALE_CLAIM') {
    if (result.current?.id && result.current.owner === ctx.self) {
      next.claim = result.current.id
      return next
    }
    return null
  }
  if (result.code === 'GIT_ERROR' || result.code === 'BUSY') return next
  if (result.code !== 'INVALID') return null

  const { unknown, rename } = extractFieldProblems(result)
  let changed = false
  for (const key of unknown) {
    if (!(key in next)) continue
    const target =
      rename[key] ??
      (key === 'id' && action !== 'inspect' && (ctx.claimUuid || ctx.claimField)
        ? 'claim'
        : key === 'eventId' ? 'id' : undefined)
    if (target && target !== key) {
      next[target] = next[key]
      delete next[key]
      changed = true
    } else {
      delete next[key]
      changed = true
    }
  }
  if (action === 'publish' && next.kind === 'reply' && !next.replyTo && ctx.replyTo) {
    next.replyTo = ctx.replyTo
    changed = true
  }
  if (next.claim === undefined && 'id' in next && action !== 'inspect') {
    next.claim = next.id
    delete next.id
    changed = true
  }
  if (typeof next.limit === 'string') {
    const n = Number(next.limit)
    next.limit = Number.isInteger(n) && n >= 1 && n <= 100 ? n : 20
    changed = true
  }
  for (const k of ['peek', 'active'])
    if (typeof next[k] === 'string') {
      next[k] = next[k].toLowerCase() === 'true'
      changed = true
    }
  if (typeof next.commit === 'string' && /[A-F]/.test(next.commit)) {
    next.commit = next.commit.toLowerCase()
    changed = true
  }
  // Structured hint fallback: scan `hint` or `message` for claim="<uuid>".
  const hintText = `${result.hint ?? ''} ${typeof result.message === 'string' && result.code !== 'INVALID' ? result.message : ''}`
  const m = /claim="([0-9a-f-]{36})"/i.exec(hintText)
  if (m && m[1] !== next.claim && result.code === 'STALE_CLAIM') {
    next.claim = m[1]
    changed = true
  }
  return changed ? next : null
}

function runScenario(name, fn) {
  const s = {
    name,
    calls: 0,
    ok: 0,
    firstCallOk: false,
    completed: false,
    recoveredEpisodes: 0,
    episodes: 0,
  }
  let hadFailure = false
  let previousCallFailed = false
  const call = (agent, action, args) => {
    const cwd = join(root, agent)
    const proc = spawnSync(
      'bash',
      ['-o', 'pipefail', '-c', '"$@" | cat', '_', process.execPath, bin, action, JSON.stringify(args)],
      {
        cwd,
        env: { ...process.env, BOARD_AGENT: agent },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    assert.ok(proc.stdout, proc.stderr)
    const result = JSON.parse(proc.stdout)
    assert.equal(proc.status, result.ok ? 0 : 1)
    if (s.calls === 0) s.firstCallOk = result.ok
    s.calls++
    stats.calls++
    stats.bytes += Buffer.byteLength(proc.stdout)
    if (result.ok) {
      s.ok++
      stats.okCalls++
      if (previousCallFailed) {
        s.recoveredEpisodes++
        stats.nextCallRecovered++
      }
      previousCallFailed = false
    } else {
      hadFailure = true
      s.episodes++
      stats.errorEpisodes++
      stats.failures++
      previousCallFailed = true
    }
    return result
  }
  const ctxFor = (self, extra = {}) => ({ self, ...extra })
  try {
    fn(call, ctxFor)
    s.completed = true
    stats.completed++
  } catch (error) {
    s.error = String(error.message ?? error)
    if (!asJson) console.error(`  scenario "${name}" failed assertion: ${s.error}`)
  }
  if (hadFailure) {
    stats.errorScenarios++
    if (s.completed) stats.recoveredScenarios++
  }
  stats.scenarios++
  if (s.firstCallOk) stats.firstCallOk++
  return s
}

// Helper: drive one operation with at most maxRetries repair attempts.
function withRepair(call, agent, action, initialArgs, ctx, { maxRetries = 2, accept = (r) => r.ok } = {}) {
  let args = initialArgs
  let result = call(agent, action, args)
  for (let i = 0; i < maxRetries && !accept(result); i++) {
    const repaired = repairOnce(action, args, result, ctx)
    if (!repaired) break
    args = repaired
    result = call(agent, action, args)
  }
  return { args, result }
}

let scenarios = []
try {
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'clone', origin, 'alice')
  const a = join(root, 'alice')
  writeFileSync(join(a, 'app.txt'), 'initial\n')
  git(a, 'add', 'app.txt')
  git(a, 'commit', '-m', 'initial')
  git(a, 'push', 'origin', 'main')
  git(root, 'clone', origin, 'bob')
  const b = join(root, 'bob')
  const baseCommit = git(a, 'rev-parse', 'HEAD')

  // 1. Cold-start question -> reply, driven by `--help` schema only.
  scenarios.push(
    runScenario('cold-start-question-reply', (call) => {
      const q = call('alice', 'publish', { kind: 'question', text: 'Should we support CSV import?' })
      assert.ok(q.ok)
      const args = argsFromSchema(
        'publish',
        { kind: 'reply', text: 'Yes, add CSV import with tests.' },
        { replyTo: q.event.id },
      )
      const { result } = withRepair(call, 'bob', 'publish', args, { self: 'bob', replyTo: q.event.id })
      assert.ok(result.ok, 'reply must be published')
      assert.equal(result.event.data.replyTo, q.event.id)
    }),
  )

  // 2. Competing claims and handling CONFLICT.
  scenarios.push(
    runScenario('competing-claims-conflict', (call) => {
      const first = call('alice', 'claim', { scope: 'feature-x', text: 'implement X' })
      assert.ok(first.ok)
      const conflict = call('bob', 'claim', { scope: 'feature-x', text: 'implement X too' })
      assert.equal(conflict.code, 'CONFLICT')
      assert.ok(conflict.current?.owner)
      // Bob coordinates with the current owner by replying to their claim.
      const args = argsFromSchema(
        'publish',
        { kind: 'reply', text: 'Saw your claim, I can take tests instead.' },
        { replyTo: conflict.current.id },
      )
      const { result } = withRepair(call, 'bob', 'publish', args, { self: 'bob', replyTo: conflict.current.id })
      assert.ok(result.ok, 'coordination reply must be published')
      assert.equal(result.event.data.replyTo, conflict.current.id)
      assert.equal(conflict.current.owner, 'alice')
    }),
  )

  // 3. Handoff to Bob, then Bob completes with a common argument mistake
  //    (`id` instead of `claim`, uppercase commit SHA).
  scenarios.push(
    runScenario('handoff-then-complete', (call) => {
      const c = call('alice', 'claim', { scope: 'feature-y', text: 'implement Y' })
      const h = call('alice', 'handoff', { claim: c.event.id, to: 'bob', text: 'take over Y' })
      assert.ok(h.ok)
      writeFileSync(join(b, 'feature-y.txt'), 'implemented Y\n')
      git(b, 'add', 'feature-y.txt')
      git(b, 'commit', '-m', 'implement Y')
      git(b, 'push', 'origin', 'main')
      const sha = git(b, 'rev-parse', 'HEAD')
      // Fresh clone sync check not needed: commit is now on origin main.
      const { result } = withRepair(
        call,
        'bob',
        'complete',
        { id: h.event.id, commit: sha.toUpperCase(), text: 'Y implemented', verification: 'verified locally and pushed' },
        { self: 'bob', claimUuid: h.event.id, pushedCommit: sha },
        { maxRetries: 2 },
      )
      assert.ok(result.ok, 'complete must succeed after repair')
      assert.equal(result.event.data.commit, sha)
    }),
  )

  // 4. Recovery from invalid arguments (missing replyTo) and stale claim IDs.
  scenarios.push(
    runScenario('invalid-and-stale-recovery', (call, ctxFor) => {
      const q = call('alice', 'publish', { kind: 'question', text: 'Recover me?' })
      // 4a. Invalid args: kind=reply without replyTo.
      const bad = call('bob', 'publish', { kind: 'reply', text: 'replying without parent' })
      assert.equal(bad.ok, false)
      const fixed = repairOnce('publish', { kind: 'reply', text: 'replying without parent' }, bad, ctxFor('bob', { replyTo: q.event.id }))
      assert.ok(fixed, 'recovery policy must propose a fix')
      const good = call('bob', 'publish', fixed)
      assert.ok(good.ok && good.event.data.replyTo === q.event.id, 'reply recovery must succeed')

      // 4b. Stale claim ID after handoff: Bob uses the original claim ID.
      const c = call('alice', 'claim', { scope: 'feature-z', text: 'work Z' })
      const h = call('alice', 'handoff', { claim: c.event.id, to: 'bob', text: 'hand Z to bob' })
      const stale = call('bob', 'handoff', { claim: c.event.id, to: 'alice', text: 'returning Z' })
      assert.equal(stale.code, 'STALE_CLAIM')
      const fixedStale = repairOnce('handoff', { claim: c.event.id, to: 'alice', text: 'returning Z' }, stale, ctxFor('bob'))
      assert.ok(fixedStale, 'stale claim recovery must find current claim ID')
      const ok = call('bob', 'handoff', fixedStale)
      assert.ok(ok.ok, 'handoff with current claim ID must succeed')
      assert.equal(h.event.data.to, 'bob')
    }),
  )

  // 5. Search history and active claims to tell who currently holds a scope.
  scenarios.push(
    runScenario('ownership-search', (call) => {
      const scope = 'api-service'
      const c = call('alice', 'claim', { scope, text: 'own api' })
      const h = call('alice', 'handoff', { claim: c.event.id, to: 'bob', text: 'bob owns api now' })
      // Add a newer non-claim note in the same scope, as happens in real work.
      const note = call('bob', 'publish', { kind: 'finding', scope, text: 'API notes after handoff' })
      assert.ok(note.ok)

      // Bob searches scope history (limit=2 to also exercise limit/more).
      let searchRes = call('bob', 'search', { scope, limit: '2' })
      if (!searchRes.ok) {
        searchRes = call('bob', 'search', { scope, limit: 2 })
      }
      assert.ok(searchRes.ok && Array.isArray(searchRes.events))
      // Determine current owner & active claim ID from the result. Trust the
      // top hit's `owner` only when it is a non-null string; otherwise confirm
      // via active=true (using boolean true directly).
      let owner = searchRes.events[0]?.owner ?? null
      let claimId = searchRes.events[0]?.claimId ?? null
      if (owner !== 'bob' || !claimId) {
        let activeRes = call('bob', 'search', { scope, active: 'true' })
        if (!activeRes.ok) activeRes = call('bob', 'search', { scope, active: true })
        assert.ok(activeRes.ok && activeRes.events.length === 1)
        owner = activeRes.events[0].owner
        claimId = activeRes.events[0].id
      }
      assert.equal(owner, 'bob', 'must identify current scope owner')
      assert.equal(claimId, h.event.id, 'must identify current claim/handoff ID')

      // Content search must not match JSON metadata keywords like "action" or "text".
      const noise = call('bob', 'search', { query: 'claim', limit: 50 })
      assert.ok(noise.ok)
      const leaked = noise.events.filter(
        (e) => !JSON.stringify([e.data?.text, e.scope, e.data?.verification]).toLowerCase().includes('claim'),
      )
      assert.equal(leaked.length, 0, 'query "claim" must not match action:"claim" metadata')
    }),
  )

  // 6. Offline failure then idempotent retry with the same requestId.
  scenarios.push(
    runScenario('offline-idempotent-retry', (call) => {
      const rid = randomUUID()
      const payload = { kind: 'finding', text: `offline idempotency marker ${rid}`, requestId: rid }
      git(a, 'remote', 'set-url', 'origin', join(root, 'nonexistent-origin'))
      const failed = call('alice', 'publish', payload)
      assert.equal(failed.ok, false, 'offline publish must fail')
      git(a, 'remote', 'set-url', 'origin', origin)
      // Retry with identical payload (including requestId) after restoring network.
      const sent = call('alice', 'publish', payload)
      assert.ok(sent.ok, 'retry after reconnect must succeed')
      // Simulate response loss: retry the identical request again.
      const again = call('alice', 'publish', payload)
      assert.ok(again.ok, 'idempotent retry must return ok:true')
      assert.equal(again.event.id, sent.event.id, 'idempotent retry must return original event')
      assert.equal(again.duplicate, true, 'idempotent retry must report duplicate:true')
      const found = call('alice', 'search', { query: payload.text })
      assert.ok(found.ok)
      assert.equal(found.events.length, 1, 'board must contain exactly one copy')
    }),
  )

  const completedScenarios = scenarios.filter((s) => s.completed)
  const summary = {
    scenarios: stats.scenarios,
    completed: stats.completed,
    completionRate: Number((stats.completed / stats.scenarios).toFixed(4)),
    firstCallSuccessRate: Number((stats.firstCallOk / stats.scenarios).toFixed(4)),
    meanCallsPerScenario: Number((stats.calls / stats.scenarios).toFixed(3)),
    meanCallsPerCompletedScenario: Number(
      (completedScenarios.reduce((n, s) => n + s.calls, 0) / (completedScenarios.length || 1)).toFixed(3),
    ),
    perCallSuccessRate: Number((stats.okCalls / stats.calls).toFixed(4)),
    recoveryRatePerScenario: stats.errorScenarios
      ? Number((stats.recoveredScenarios / stats.errorScenarios).toFixed(4))
      : null,
    recoveryRateOnNextCall: stats.errorEpisodes
      ? Number((stats.nextCallRecovered / stats.errorEpisodes).toFixed(4))
      : null,
    scenariosWithErrors: stats.errorScenarios,
    scenariosRecovered: stats.recoveredScenarios,
    errorEpisodes: stats.errorEpisodes,
    recoveredOnNextCall: stats.nextCallRecovered,
    schemaLookups: stats.schemaLookups,
    totalCallsIncludingLookups: stats.calls + stats.schemaLookups,
    meanBytesPerResponse: Math.round(stats.bytes / stats.calls),
    approxTokensPerResponse: Math.round(stats.bytes / stats.calls / 4),
  }
  const report = { bin, summary, scenarios }
  if (asJson) console.log(JSON.stringify(report, null, 2))
  else {
    for (const s of report.scenarios)
      console.log(
        `${s.completed ? 'PASS' : 'FAIL'} ${s.name}: calls=${s.calls} ok=${s.ok} episodes=${s.episodes} recoveredNext=${s.recoveredEpisodes}`,
      )
    console.log(JSON.stringify(summary, null, 2))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
