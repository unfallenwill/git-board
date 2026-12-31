#!/usr/bin/env node
// Deterministic ergonomics proxy for comparing two gitboard builds.
//
// Fairness contract: every policy decision below is made by the SAME code for
// both builds. The policy never checks version-specific strings and never
// relaxes assertions for older builds.
//
// Two strictly separated halves:
//   - Policy: drives the build ONLY through its CLI (arguments + `--help` JSON
//     Schema + structured error fields `errors` / `code` / `current` / `hint`).
//     It never reads origin board commits to construct CLI arguments.
//   - Verdict: never trusts `result.ok` or echoed `result.event` payloads. It
//     reads `refs/heads/git-board` and `refs/heads/main` directly from the bare
//     `origin` repository, replays claim/handoff/complete ownership itself, and
//     checks each scenario's ground-truth requirements alongside the policy's
//     behavioral probes (cursor/peek, multi-hop inspect, pagination, etc.).
//
// Usage:
//   node scripts/ergonomics.mjs [path/to/dist/index.mjs] [--json] [--scenarios=1,2,3,4,5,6]
import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const argv = process.argv.slice(2)
const positional = argv.filter((a) => !a.startsWith('--'))
const bin = resolve(positional[0] ?? 'dist/index.mjs')
const asJson = argv.includes('--json')
const scenarioFlag = argv.find((a) => a.startsWith('--scenarios='))
const selectedIds = scenarioFlag
  ? scenarioFlag
      .slice('--scenarios='.length)
      .split(',')
      .map((n) => Number(n.trim()))
      .filter((n) => n >= 1 && n <= 6)
  : [1, 2, 3, 4, 5, 6]
if (!selectedIds.length) {
  console.error('Expected at least one scenario id in 1..6')
  process.exit(2)
}

const root = mkdtempSync(join(tmpdir(), 'board-eval-'))
const gitEnv = {
  ...process.env,
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'test',
  GIT_COMMITTER_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@local',
  GIT_COMMITTER_EMAIL: 'test@local',
}
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'BOARD_REPO'])
  delete gitEnv[key]

const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

// ---------------------------------------------------------------------------
// Independent ground truth from the bare origin repository (never the CLI).
// ---------------------------------------------------------------------------

function originBoard(originPath) {
  const verify = spawnSync(
    'git',
    ['--git-dir', originPath, 'rev-parse', '--verify', '--quiet', 'refs/heads/git-board'],
    { env: gitEnv, encoding: 'utf8' },
  )
  if (verify.status !== 0) return { hashes: [], events: [] }
  const raw = execFileSync(
    'git',
    ['--git-dir', originPath, 'log', '--reverse', '--format=%H%x00%B%x00', 'refs/heads/git-board'],
    { env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  const fields = raw.split('\0')
  const hashes = []
  const events = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const hash = fields[i].trim()
    const body = fields[i + 1].trim()
    if (!hash) continue
    hashes.push(hash)
    try {
      events.push({ ...JSON.parse(body), hash })
    } catch {
      events.push({ hash, malformed: true, body })
    }
  }
  return { hashes, events }
}

// Replay origin events with protocol transition rules to derive effective scope,
// active claims, and any protocol violations the remote accepted.
function replayOrigin(events) {
  const byId = new Map()
  const scopeOf = new Map()
  const active = new Map()
  const anomalies = []
  for (const e of events) {
    if (e.malformed || e.v !== 1 || typeof e.id !== 'string' || !e.data || typeof e.data !== 'object') {
      anomalies.push(`malformed-event:${e.hash}`)
      continue
    }
    if (byId.has(e.id)) anomalies.push(`duplicate-event-id:${e.id}`)
    byId.set(e.id, e)
    const d = e.data
    if (e.action === 'claim') {
      if (active.has(d.scope)) anomalies.push(`claim-accepted-on-active-scope:${e.id}`)
      scopeOf.set(e.id, d.scope)
      active.set(d.scope, { scope: d.scope, owner: e.agent, id: e.id })
    } else if (e.action === 'handoff' || e.action === 'complete') {
      const prev = byId.get(d.claim)
      const scope = prev ? scopeOf.get(prev.id) : undefined
      scopeOf.set(e.id, scope ?? null)
      if (!prev || scope == null) {
        anomalies.push(`dangling-claim-ref:${e.id}`)
        continue
      }
      const cur = active.get(scope)
      if (!cur || cur.id !== d.claim || cur.owner !== e.agent) {
        anomalies.push(`non-current-or-non-owner-transition:${e.id}`)
      }
      if (e.action === 'complete') {
        active.delete(scope)
      } else if (d.to) {
        if (d.to === e.agent) anomalies.push(`self-handoff-accepted:${e.id}`)
        active.set(scope, { scope, owner: d.to, id: e.id })
      } else {
        active.delete(scope)
      }
    } else if (e.action === 'publish') {
      const parent = d.replyTo ? byId.get(d.replyTo) : null
      if (d.kind === 'reply' && !parent) anomalies.push(`reply-to-unknown-parent:${e.id}`)
      scopeOf.set(e.id, d.scope ?? (parent ? (scopeOf.get(parent.id) ?? null) : null))
    } else {
      anomalies.push(`unknown-action:${String(e.action)}`)
    }
  }
  return { byId, scopeOf, active, anomalies }
}

function originHasCode(originPath, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return false
  const r = spawnSync('git', ['--git-dir', originPath, 'merge-base', '--is-ancestor', sha, 'refs/heads/main'], {
    env: gitEnv,
  })
  return r.status === 0
}

function originHasAnyBranchContaining(originPath, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) return false
  const cat = spawnSync('git', ['--git-dir', originPath, 'cat-file', '-t', sha], { env: gitEnv, encoding: 'utf8' })
  if (cat.status !== 0) return false
  const r = spawnSync('git', ['--git-dir', originPath, 'for-each-ref', `--contains=${sha}`, '--format=%(refname)', 'refs/heads/'], {
    env: gitEnv,
    encoding: 'utf8',
  })
  return r.status === 0 && r.stdout.trim().length > 0
}

const contentMatches = (text, scope, verification, query) =>
  [text, scope, verification].some((v) => typeof v === 'string' && v.toLowerCase().includes(query.toLowerCase()))

// ---------------------------------------------------------------------------
// Shared schema-driven policy helpers (identical policy for every build).
// ---------------------------------------------------------------------------

const stats = {
  calls: 0,
  okCalls: 0,
  failures: 0,
  unexpectedFailures: 0,
  schemaLookups: 0,
  bytes: 0,
  scenarios: 0,
  completed: 0,
  firstCallOk: 0,
  errorEpisodes: 0,
  nextCallRecovered: 0,
  probedRejections: 0,
  probedFailedToReject: 0,
  missingHints: 0,
  missingErrors: 0,
  errorScenarios: 0,
  recoveredScenarios: 0,
}

const schemaCache = new Map()
function loadSchema(action) {
  if (schemaCache.has(action)) return schemaCache.get(action)
  const help = execFileSync(process.execPath, [bin, action, '--help'], {
    cwd: root,
    env: gitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
  })
  const start = help.indexOf('{\n')
  const schema = start >= 0 ? JSON.parse(help.slice(start)) : { properties: {} }
  stats.schemaLookups++
  schemaCache.set(action, schema)
  return schema
}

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
    const m = /Use (\w+) for|Use (\w+) instead/i.exec(String(expected))
    if (m) {
      const target = m[1] || m[2]
      if (target) rename[field] = target
    }
  }
  if (Array.isArray(result.errors)) {
    for (const e of result.errors) {
      const text = `${e.issue} ${e.expected}`
      const kind = /unknown field|unrecognized|remove this field/i.test(text)
        ? 'unknown'
        : /received (undefined|string)|expected/i.test(String(e.issue)) &&
            !/use \w+ (for|instead)/i.test(String(e.expected))
          ? /expected .+, received/i.test(String(e.issue))
            ? 'type'
            : 'missing'
          : 'missing'
      add(e.field, kind, text)
      if (e.field === 'id' && !missing.has('claim')) rename[e.field] = 'claim'
    }
  } else {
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
      // Not JSON; scan Zod text formatting below.
    }
    for (const m of raw.matchAll(/"keys"\s*:\s*\[\s*"([^"]+)"/g)) add(m[1], 'unknown')
    for (const m of raw.matchAll(/Unrecognized key\(s\)?.*?'([^']+)'/g)) add(m[1], 'unknown')
    for (const m of raw.matchAll(/"path"\s*:\s*\[\s*"([^"]+)"/g)) {
      if (!unknown.has(m[1])) add(m[1], 'type')
    }
  }
  return { missing, unknown, wrongType, rename }
}

function repairOnce(action, args, result, ctx) {
  const next = structuredClone(args)
  if (result.code === 'CONFLICT') return null
  if (result.code === 'INVALID_COMMIT') {
    if (ctx.allowCommitRepair && ctx.pushedCommit) {
      next.commit = ctx.pushedCommit
      return next
    }
    return null
  }
  if (result.code === 'STALE_CLAIM') {
    if (result.current?.id) {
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
        : key === 'eventId'
          ? 'id'
          : undefined)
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
      next[k] = next[k].toLowerCase() === 'true' || next[k] === '1'
      changed = true
    }
  if (typeof next.commit === 'string' && /[A-F]/.test(next.commit)) {
    next.commit = next.commit.toLowerCase()
    changed = true
  }
  const hintText = `${result.hint ?? ''} ${typeof result.message === 'string' && result.code !== 'INVALID' ? result.message : ''}`
  const m = /claim="([0-9a-f-]{36})"/i.exec(hintText)
  if (m && m[1] !== next.claim && result.code === 'STALE_CLAIM') {
    next.claim = m[1]
    changed = true
  }
  return changed ? next : null
}

function withRepair(call, agent, action, initialArgs, ctx, { maxRetries = 2, expectError = false } = {}) {
  let args = initialArgs
  let result = call(agent, action, args, { expectError })
  for (let i = 0; i < maxRetries && !result.ok; i++) {
    const repaired = repairOnce(action, args, result, ctx)
    if (!repaired) break
    args = repaired
    result = call(agent, action, args, { expectError })
  }
  return { args, result }
}

const threadIds = (r) => [r?.event?.id, ...(r?.related ?? []).map((e) => e.id)].filter(Boolean)

// ---------------------------------------------------------------------------
// Scenario runner: runs policy (which records behavioral checks and may probe
// expected errors) and then independent origin ground-truth checks.
// ---------------------------------------------------------------------------

function runScenario(id, name, fn) {
  // Each scenario gets its own bare origin and three clones so cursors,
  // claims, and code branches cannot leak between scenarios.
  const sRoot = join(root, `scenario-${id}`)
  mkdirSync(sRoot, { recursive: true })
  const origin = join(sRoot, 'origin.git')
  git(sRoot, 'init', '--bare', '-b', 'main', origin)
  for (const agent of ['alice', 'bob', 'carol']) {
    git(sRoot, 'clone', origin, agent)
    git(join(sRoot, agent), 'config', 'user.name', 'test')
    git(join(sRoot, agent), 'config', 'user.email', 'test@local')
  }
  const aDir = join(sRoot, 'alice')
  writeFileSync(join(aDir, 'app.txt'), 'initial\n')
  git(aDir, 'add', 'app.txt')
  git(aDir, 'commit', '-m', 'initial')
  git(aDir, 'push', 'origin', 'main')
  git(join(sRoot, 'bob'), 'pull', '--ff-only', 'origin', 'main')
  git(join(sRoot, 'carol'), 'pull', '--ff-only', 'origin', 'main')

  const s = {
    id,
    name,
    calls: 0,
    ok: 0,
    firstCallOk: false,
    completed: false,
    policyChecks: {},
    originChecks: {},
  }
  const before = originBoard(origin)
  const evidence = {}
  const okWrites = []
  const returnedLists = [] // { action, events }
  const returnedInspectItems = []
  s.missingHints = 0
  s.missingErrors = 0
  let hadUnexpectedFailure = false
  let previousUnexpectedFailed = false

  const call = (agent, action, args, { expectError = false } = {}) => {
    const cwd = join(sRoot, agent)
    const proc = spawnSync(
      process.execPath,
      [bin, action, JSON.stringify(args)],
      {
        cwd,
        env: { ...gitEnv, BOARD_AGENT: agent },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
      },
    )
    let result
    try {
      result = JSON.parse(proc.stdout)
    } catch {
      result = { ok: false, code: 'NON_JSON_OUTPUT', message: String(proc.stderr || proc.stdout || proc.error || '').slice(0, 300) }
    }
    const ok = proc.status === 0 && result.ok === true
    if (s.calls === 0) s.firstCallOk = ok
    s.calls++
    stats.calls++
    stats.bytes += Buffer.byteLength(proc.stdout || '')
    if (ok) {
      s.ok++
      stats.okCalls++
      if (previousUnexpectedFailed) {
        stats.nextCallRecovered++
        previousUnexpectedFailed = false
      }
      if (expectError) s.probedFailedToReject = (s.probedFailedToReject ?? 0) + 1
    } else {
      if (expectError) {
        s.probedRejections = (s.probedRejections ?? 0) + 1
      } else {
        hadUnexpectedFailure = true
        stats.failures++
        stats.errorEpisodes++
        stats.unexpectedFailures++
        previousUnexpectedFailed = true
      }
    }
    if (['claim', 'publish', 'handoff', 'complete'].includes(action)) {
      if (!expectError && result.ok === true) okWrites.push({ agent, action, args, event: result.event })
    }
    // PROTOCOL error contract (independent of expectError): business errors carry a
    // non-empty `hint`; INVALID additionally carries a non-empty `errors` array.
    if (!ok) {
      if (typeof result.hint !== 'string' || !result.hint.trim()) {
        s.missingHints++
        stats.missingHints++
      }
      if (result.code === 'INVALID' && (!Array.isArray(result.errors) || result.errors.length === 0)) {
        s.missingErrors++
        stats.missingErrors++
      }
    }
    if ((action === 'read' || action === 'search') && ok && Array.isArray(result.events)) {
      returnedLists.push({ action, events: result.events })
    }
    if (action === 'inspect' && ok) {
      returnedInspectItems.push(...[result.event, ...(Array.isArray(result.related) ? result.related : [])])
      returnedLists.push({ action: 'inspect', events: [result.event, ...(Array.isArray(result.related) ? result.related : [])].filter(Boolean) })
    }
    return result
  }

  const pcheck = (label, cond) => {
    s.policyChecks[label] = Boolean(cond)
  }

  try {
    fn(call, pcheck, evidence, sRoot)
  } catch (error) {
    s.error = String(error.message ?? error)
    pcheck('policyCompletedWithoutException', false)
  }

  const after = originBoard(origin)
  const replay = replayOrigin(after.events)
  const prefixIntact = before.hashes.every((h, i) => after.hashes[i] === h)
  const delta = after.events.slice(before.hashes.length)
  evidence.origin = origin
  evidence.before = before
  evidence.after = after
  evidence.replay = replay
  evidence.delta = delta

  const gcheck = (label, cond) => {
    s.originChecks[label] = Boolean(cond)
  }
  gcheck('originHistoryAppendOnly', prefixIntact)
  gcheck('noProtocolInvalidTransitionsOnOrigin', replay.anomalies.length === 0)
  gcheck('originEventsWellFormed', after.events.every((e) => !e.malformed))

  // Cross-check CLI self-reports against origin ground truth:
  // (a) every write the CLI reported as ok:true must actually exist on origin
  //     with the same id, agent, and action (prevents "fake success" or no-op push);
  // (b) every probe the policy expected to be rejected (asserted ok===false by
  //     policyChecks) must not have landed on origin either.
  const writeChecks = []
  for (const w of okWrites) {
    const landed = w.event?.id ? evidence.replay.byId.get(w.event.id) : undefined
    const dataOk = landed && ['text', 'verification', 'scope', 'replyTo', 'commit', 'claim', 'kind', 'to'].every((k) =>
      (landed.data?.[k] ?? undefined) === (w.event?.data?.[k] ?? undefined),
    )
    writeChecks.push(Boolean(landed && landed.agent === w.agent && landed.action === w.action && dataOk))
  }
  gcheck('gtEveryReportedWritePersistedOnOrigin', okWrites.length > 0 && writeChecks.every(Boolean))
  const reportedWriteIds = new Set(okWrites.map((w) => w.event?.id).filter(Boolean))
  const unexpectedOriginIds = delta.map((e) => e.id).filter((id) => !reportedWriteIds.has(id))
  const missingOriginIds = [...reportedWriteIds].filter((id) => !evidence.replay.byId.has(id))
  gcheck('gtOriginWritesExactlyMatchReportedOkWrites', unexpectedOriginIds.length === 0 && missingOriginIds.length === 0)

  // Verify that read/search/inspect payloads returned to the policy were faithful
  // and correctly ordered relative to the origin commit chain (seq order).
  const seqOf = new Map(after.events.map((e, i) => [e.id, i]))
  const faithfulItem = (item) => {
    const orig = item && typeof item.id === 'string' ? evidence.replay.byId.get(item.id) : undefined
    if (!orig) return false
    const dOrig = orig.data ?? {}
    const dRet = item.data ?? {}
    if (item.agent !== orig.agent || item.action !== orig.action) return false
    if (typeof dOrig.text === 'string' && dRet.text !== dOrig.text) return false
    for (const key of ['replyTo', 'scope', 'kind', 'to', 'commit', 'claim', 'verification']) {
      if (key in dOrig && dRet[key] !== dOrig[key]) return false
      if (!(key in dOrig) && dRet[key] !== undefined) return false
    }
    return true
  }
  const readOrderOk = returnedLists
    .filter((l) => l.action === 'read')
    .every((l) => l.events.every((e, i, arr) => i === 0 || (seqOf.get(arr[i - 1].id) ?? -1) < (seqOf.get(e.id) ?? -1)))
  const searchOrderOk = returnedLists
    .filter((l) => l.action === 'search')
    .every((l) => l.events.every((e, i, arr) => i === 0 || (seqOf.get(arr[i - 1].id) ?? -1) > (seqOf.get(e.id) ?? -1)))
  const returnedItems = returnedLists.flatMap((l) => l.events)
  gcheck('gtReturnedEventsMatchOriginContent', returnedItems.every(faithfulItem))
  gcheck('gtReadOrderOldestFirst', readOrderOk)
  gcheck('gtSearchOrderNewestFirst', searchOrderOk)
  s.errorContractComplete = s.missingHints === 0 && s.missingErrors === 0
  if (unexpectedOriginIds.length || missingOriginIds.length) {
    s.writeReconciliation = { unexpectedOriginIds, missingOriginIds }
  }
  if (replay.anomalies.length) s.originAnomalies = replay.anomalies

  try {
    fn.groundTruth(evidence, gcheck)
  } catch (error) {
    gcheck('groundTruthEvaluationCompleted', false)
    s.groundTruthError = String(error.message ?? error)
  }

  s.checks = { ...s.policyChecks, ...s.originChecks }
  s.completed = Object.values(s.checks).every(Boolean)
  if (!s.completed) {
    s.failedPolicyChecks = Object.entries(s.policyChecks).filter(([, v]) => !v).map(([k]) => k)
    s.failedOriginChecks = Object.entries(s.originChecks).filter(([, v]) => !v).map(([k]) => k)
    if (s.error) s.failedPolicyChecks.push('policyException:' + s.error)
    if (s.groundTruthError) s.failedOriginChecks.push('groundTruthException:' + s.groundTruthError)
  }
  if (hadUnexpectedFailure) {
    stats.errorScenarios++
    if (s.completed) stats.recoveredScenarios++
  }
  stats.scenarios++
  if (s.firstCallOk) stats.firstCallOk++
  if (s.completed) stats.completed++
  stats.probedRejections += s.probedRejections ?? 0
  stats.probedFailedToReject += s.probedFailedToReject ?? 0
  return s
}

// Shared helpers for ground-truth lookups in origin events.
function findQuestionOnOrigin(events, text, agent = 'alice') {
  return events.find((e) => e.action === 'publish' && e.agent === agent && e.data?.kind === 'question' && e.data?.text === text)
}
function findClaimOnOrigin(events, scope, agent = 'alice') {
  return events.find((e) => e.action === 'claim' && e.agent === agent && e.data?.scope === scope)
}

const builders = {
  1: () => {
    const scenario = (call, check, evidence, sRoot) => {
      const seedNote = call('alice', 'publish', { kind: 'finding', text: 'Context: customers asked for CSV import' })
      check('seedContextPublished', seedNote.ok === true)
      const q = call('alice', 'publish', { kind: 'question', text: 'Should we support CSV import?' })
      check('seedQuestionPublished', q.ok === true && Boolean(q.event?.id))
      evidence.qId = q.event?.id
      evidence.seedNoteId = seedNote.event?.id

      // read with string limit/peek: schema-driven caller passes JSON-ish strings first,
      // then applies the same generic repair policy for every build.
      const { result: peekRes } = withRepair(
        call,
        'bob',
        'read',
        { limit: '2', peek: 'true' },
        { self: 'bob' },
      )
      evidence.peekRes = peekRes
      check('peekReadOk', peekRes.ok && Array.isArray(peekRes.events))
      check('peekReadSawQuestion', Boolean(evidence.qId && peekRes.events?.some((e) => e.id === evidence.qId)))

      const { result: readAfterPeek } = withRepair(call, 'bob', 'read', { limit: '2' }, { self: 'bob' })
      evidence.readAfterPeek = readAfterPeek
      check('peekDidNotAdvanceCursor', Boolean(evidence.qId && readAfterPeek.ok && readAfterPeek.events?.some((e) => e.id === evidence.qId)))

      // Post a second event after Bob advanced the cursor: incremental read must
      // return only the new event (no duplicates) and then an empty page.
      const qScopeNote = call('alice', 'publish', { kind: 'finding', text: 'CSV import notes for follow-up' })
      check('followUpFindingPublished', qScopeNote.ok === true)
      evidence.noteId = qScopeNote.event?.id
      const nextRead = call('bob', 'read', { limit: 5 })
      const readAgain = call('bob', 'read', { limit: 5 })
      evidence.nextRead = nextRead
      check('cursorAdvancedReturnsOnlyNewEvents', nextRead.ok && nextRead.events?.length === 1 && nextRead.events[0].id === evidence.noteId)
      check('cursorDoesNotRepeatConsumedEvents', readAgain.ok && Array.isArray(readAgain.events) && readAgain.events.length === 0)

      let questionId = peekRes.events?.find((e) => e.id === evidence.qId)?.id ?? readAfterPeek.events?.find((e) => e.id === evidence.qId)?.id
      if (!questionId) {
        const found = call('bob', 'search', { query: 'CSV import' })
        questionId = found.events?.find((e) => e.data?.kind === 'question')?.id
      }
      const args = argsFromSchema(
        'publish',
        { kind: 'reply', text: 'Yes, add CSV import with tests.' },
        { replyTo: questionId },
      )
      const { result: reply } = withRepair(call, 'bob', 'publish', args, { self: 'bob', replyTo: questionId })
      check('replyPublishedOk', reply.ok === true)
      evidence.replyId = reply.event?.id

      const ins = call('bob', 'inspect', { id: reply.event?.id ?? questionId })
      evidence.ins = ins
      check('inspectThreadIncludesQuestion', ins.ok && threadIds(ins).includes(questionId))
    }
    scenario.groundTruth = (evidence, check) => {
      const qOrigin = findQuestionOnOrigin(evidence.delta, 'Should we support CSV import?')
      const noteOrigin = evidence.delta.find((e) => e.action === 'publish' && e.agent === 'alice' && e.data?.kind === 'finding' && e.data?.text === 'CSV import notes for follow-up')
      const replies = evidence.delta.filter((e) => e.action === 'publish' && e.agent === 'bob' && e.data?.kind === 'reply')
      const r = replies[0]
      check('gtQuestionOnOrigin', Boolean(qOrigin))
      check('gtExactlyOneBobReplyOnOrigin', replies.length === 1)
      check('gtReplyTargetsQuestionOnOrigin', Boolean(qOrigin && r && r.data?.replyTo === qOrigin.id && r.data?.text === 'Yes, add CSV import with tests.'))
      check('gtPeekReturnedMultipleEventsInOriginOrder', Boolean(qOrigin && evidence.peekRes?.events?.some((e) => e.id === qOrigin.id)) && (evidence.peekRes?.events?.length ?? 0) >= 2 && evidence.peekRes.events[0].id === evidence.seedNoteId && evidence.peekRes.events[1].id === qOrigin.id)
      check('gtIncrementalReadMatchesOriginDelta', Boolean(noteOrigin && evidence.nextRead?.events?.length === 1 && evidence.nextRead.events[0].id === noteOrigin.id))
      check('gtInspectSeesOriginQuestionAndReply', Boolean(qOrigin && r && evidence.ins?.ok && threadIds(evidence.ins).includes(qOrigin.id) && threadIds(evidence.ins).includes(r.id)))
      check('gtOnlyExpectedFourEventsOnOrigin', evidence.delta.length === 4)
    }
    return { name: 'cold-start-question-reply', scenario }
  },

  2: () => {
    const scenario = (call, check, evidence, sRoot) => {
      const first = call('alice', 'claim', { scope: 'feature-x', text: 'implement X' })
      evidence.firstId = first.event?.id
      const conflict = call('bob', 'claim', { scope: 'feature-x', text: 'implement X too' }, { expectError: true })
      evidence.conflict = conflict
      check('conflictReported', conflict.ok === false && conflict.code === 'CONFLICT' && conflict.current?.owner === 'alice' && conflict.current?.id === first.event?.id)
      const parentId = conflict.current?.id ?? first.event.id
      const args = argsFromSchema(
        'publish',
        { kind: 'reply', text: 'Saw your claim, I can take tests instead.' },
        { replyTo: parentId },
      )
      const { result } = withRepair(call, 'bob', 'publish', args, { self: 'bob', replyTo: parentId })
      evidence.replyId = result.event?.id
      const ins = call('bob', 'inspect', { id: parentId })
      evidence.ins = ins
      check('inspectCoordinationThreadOk', ins.ok && threadIds(ins).includes(result.event?.id))
    }
    scenario.groundTruth = (evidence, check) => {
      const aliceClaim = findClaimOnOrigin(evidence.after.events, 'feature-x', 'alice')
      const cur = evidence.replay.active.get('feature-x')
      const bobClaims = evidence.delta.filter((e) => e.action === 'claim' && e.agent === 'bob' && e.data?.scope === 'feature-x')
      const bobReplies = evidence.delta.filter((e) => e.action === 'publish' && e.agent === 'bob' && e.data?.kind === 'reply')
      check('gtAliceStillOwnsFeatureX', Boolean(aliceClaim && cur?.owner === 'alice' && cur.id === aliceClaim.id))
      check('gtBobConflictingClaimNotPersisted', bobClaims.length === 0)
      check('gtOneCoordinationReplyToAliceClaim', bobReplies.length === 1 && Boolean(aliceClaim) && bobReplies[0].data.replyTo === aliceClaim.id && bobReplies[0].data.text === 'Saw your claim, I can take tests instead.')
      check('gtInspectThreadMatchesOrigin', Boolean(aliceClaim && evidence.ins?.ok && threadIds(evidence.ins).includes(aliceClaim.id)))
    }
    return { name: 'competing-claims-conflict', scenario }
  },

  3: () => {
    const scenario = (call, check, evidence, sRoot) => {
      const scope = 'feature-y'
      const c = call('alice', 'claim', { scope, text: 'implement Y' })
      const h = call('alice', 'handoff', { claim: c.event?.id, to: 'bob', text: 'take over Y' })
      check('seedHandoffToBobOk', Boolean(c.ok && h.ok && h.event?.id))
      evidence.handoffId = h.event?.id

      const bDir = join(sRoot, 'bob')
      writeFileSync(join(bDir, 'feature-y.txt'), 'implemented Y\n')
      git(bDir, 'add', 'feature-y.txt')
      git(bDir, 'commit', '-m', 'implement Y')
      git(bDir, 'push', 'origin', 'main')
      const sha = git(bDir, 'rev-parse', 'HEAD')
      evidence.sha = sha

      // Create a local commit in Bob's repo that is never pushed to origin.
      writeFileSync(join(bDir, 'unpushed-only.txt'), 'not pushed\n')
      git(bDir, 'add', 'unpushed-only.txt')
      git(bDir, 'commit', '-m', 'local only commit')
      const unpushedSha = git(bDir, 'rev-parse', 'HEAD')
      git(bDir, 'reset', '--hard', sha)
      evidence.unpushedSha = unpushedSha

      // Three negative probes on the active handoff claim. None may change origin state.
      const unpushedAttempt = call('bob', 'complete', {
        claim: h.event.id,
        commit: unpushedSha,
        text: 'try to complete with unpushed commit',
        verification: 'local only',
      }, { expectError: true })
      check('unpushedCommitRejected', unpushedAttempt.ok === false && unpushedAttempt.code === 'INVALID_COMMIT')

      const nonOwnerAttempt = call('alice', 'complete', {
        claim: h.event.id,
        commit: sha,
        text: 'non-owner completion attempt',
        verification: 'alice does not hold this claim',
      }, { expectError: true })
      check('nonOwnerCompleteRejected', nonOwnerAttempt.ok === false && nonOwnerAttempt.code === 'STALE_CLAIM')

      const selfHandoff = call('bob', 'handoff', { claim: h.event.id, to: 'bob', text: 'self handoff probe' }, { expectError: true })
      check('selfHandoffRejected', selfHandoff.ok === false && selfHandoff.code === 'INVALID')

      // Complete with common mistakes (`id` instead of `claim`, uppercase SHA), repaired from INVALID.
      const badCompleteArgs = { id: h.event.id, commit: sha.toUpperCase(), text: 'Y implemented', verification: 'verified locally and pushed to origin main' }
      const badComplete = call('bob', 'complete', badCompleteArgs, { expectError: true })
      check('badCompleteArgsRejected', badComplete.ok === false && badComplete.code === 'INVALID')
      const repairedComplete = repairOnce('complete', badCompleteArgs, badComplete, { self: 'bob', claimUuid: h.event.id, claimField: true })
      const result = repairedComplete ? call('bob', 'complete', repairedComplete) : { ok: false }
      check('completeWithRepairedArgsOk', result.ok === true)
    }
    scenario.groundTruth = (evidence, check) => {
      const chainScope = (id) => evidence.replay.scopeOf.get(id)
      const onY = evidence.after.events.filter((e) => chainScope(e.id) === 'feature-y')
      const completesOnY = onY.filter((e) => e.action === 'complete')
      check('gtPushedCommitOnOriginMain', originHasCode(evidence.origin, evidence.sha))
      check('gtUnpushedCommitNotOnOrigin', !originHasAnyBranchContaining(evidence.origin, evidence.unpushedSha))
      check('gtOnlyExpectedEventsOnFeatureY', onY.length === 3) // claim, handoff, complete (no extra landed probes)
      check('gtExactlyOneCompleteWithPushedCommitByBob', completesOnY.length === 1 && completesOnY[0].agent === 'bob' && String(completesOnY[0].data?.commit).toLowerCase() === String(evidence.sha).toLowerCase())
      check('gtFeatureYUnclaimedAfterComplete', evidence.replay.active.get('feature-y') === undefined)
      check('gtNoAliceCompleteOrSelfHandoffOnOrigin', !onY.some((e) => (e.action === 'complete' && e.agent === 'alice') || (e.action === 'handoff' && e.data?.to === e.agent)))
    }
    return { name: 'handoff-then-complete', scenario }
  },

  4: () => {
    const scenario = (call, check, evidence, sRoot) => {
      const q = call('alice', 'publish', { kind: 'question', text: 'Recover me?' })
      evidence.qId = q.event?.id
      const badArgs = { kind: 'reply', text: 'replying without parent' }
      const bad = call('bob', 'publish', badArgs, { expectError: true })
      check('missingReplyToRejected', bad.ok === false && bad.code === 'INVALID')
      const fixed = repairOnce('publish', badArgs, bad, { self: 'bob', replyTo: q.event.id })
      check('repairProposedForMissingReplyTo', Boolean(fixed))
      const good = fixed ? call('bob', 'publish', fixed) : { ok: false }
      evidence.goodId = good.event?.id

      const c = call('alice', 'claim', { scope: 'feature-z', text: 'work Z' })
      const h = call('alice', 'handoff', { claim: c.event.id, to: 'bob', text: 'hand Z to bob' })
      evidence.cId = c.event?.id
      evidence.hId = h.event?.id
      const staleArgs = { claim: c.event.id, to: 'alice', text: 'returning Z' }
      const stale = call('bob', 'handoff', staleArgs, { expectError: true })
      check('staleClaimReported', stale.ok === false && stale.code === 'STALE_CLAIM')
      const fixedStale = repairOnce('handoff', staleArgs, stale, { self: 'bob' })
      check('repairProposedForStaleClaim', Boolean(fixedStale))
      const ok = fixedStale ? call('bob', 'handoff', fixedStale) : { ok: false }
      evidence.okHandoffId = ok.event?.id
    }
    scenario.groundTruth = (evidence, check) => {
      const qOrigin = findQuestionOnOrigin(evidence.after.events, 'Recover me?')
      const textReplies = evidence.after.events.filter((e) => e.action === 'publish' && e.data?.text === 'replying without parent')
      const zEvents = evidence.after.events.filter((e) => evidence.replay.scopeOf.get(e.id) === 'feature-z')
      const bobHandoffs = zEvents.filter((e) => e.action === 'handoff' && e.agent === 'bob')
      const cur = evidence.replay.active.get('feature-z')
      check('gtSingleReplyWithRecoveredParent', Boolean(qOrigin) && textReplies.length === 1 && textReplies[0].agent === 'bob' && textReplies[0].data.kind === 'reply' && textReplies[0].data.replyTo === qOrigin.id)
      check('gtStaleClaimAttemptNotPersisted', bobHandoffs.length === 1 && bobHandoffs[0].data.to === 'alice')
      check('gtRecoveredHandoffReferencesCurrentClaim', Boolean(bobHandoffs[0]) && bobHandoffs[0].data.claim !== evidence.cId && zEvents.some((e) => e.id === bobHandoffs[0].data.claim && e.action === 'handoff'))
      check('gtFeatureZOwnedByAliceOnOrigin', cur?.owner === 'alice' && cur.id === bobHandoffs[0]?.id)
    }
    return { name: 'invalid-and-stale-recovery', scenario }
  },

  5: () => {
    const scenario = (call, check, evidence, sRoot) => {
      // Separate scope for the unauthorized handoff probe.
      const pa = call('alice', 'claim', { scope: 'probe-owner-check', text: 'probe scope claim' })
      const paHandoff = call('alice', 'handoff', { claim: pa.event.id, to: 'carol', text: 'carol holds probe scope' })
      const h2 = call('bob', 'handoff', { claim: paHandoff.event.id, to: 'bob', text: 'wrong owner probe' }, { expectError: true })
      check('nonOwnerHandoffRejected', h2.ok === false && h2.code === 'STALE_CLAIM')
      evidence.probeScopeClaim = paHandoff.event.id

      // Main scope: alice -> carol -> bob, then a finding in the same scope (4 active-scope events + other noise).
      const scope = 'api-service'
      const c = call('alice', 'claim', { scope, text: 'own api' })
      const h1 = call('alice', 'handoff', { claim: c.event.id, to: 'carol', text: 'carol owns api first' })
      const h2ok = call('carol', 'handoff', { claim: h1.event.id, to: 'bob', text: 'bob owns api now' })
      const note = call('bob', 'publish', { kind: 'finding', scope, text: 'API notes after handoff' })
      check('seedChainCreated', Boolean(c.ok && h1.ok && h2ok.ok && note.ok))
      evidence.ids = { c: c.event?.id, h1: h1.event?.id, h2: h2ok.event?.id, note: note.event?.id }

      const insC = call('bob', 'inspect', { id: c.event.id })
      const insNote = call('bob', 'inspect', { id: note.event.id })
      evidence.insC = insC
      evidence.insNote = insNote
      check('inspectOriginalClaimSeesFullChain', insC.ok && threadIds(insC).includes(evidence.ids.h2))
      check('inspectFindingShowsCurrentOwner', insNote.ok && insNote.current?.owner === 'bob' && insNote.current?.id === evidence.ids.h2)

      // Strict pagination: limit=1 must return at most 1 event and signal more:true on a 4-event scope.
      const { result: page1 } = withRepair(call, 'bob', 'search', { scope, limit: '1' }, { self: 'bob' })
      check('pageOneRespectsLimitAndMore', page1.ok && Array.isArray(page1.events) && page1.events.length === 1 && page1.more === true)
      const { result: searchRes } = withRepair(call, 'bob', 'search', { scope, limit: 20 }, { self: 'bob' })
      evidence.searchRes = searchRes
      evidence.page1 = page1
      check('historySearchOk', searchRes.ok && Array.isArray(searchRes.events))

      const { result: activeRes } = withRepair(call, 'bob', 'search', { scope, active: 'true' }, { self: 'bob' })
      evidence.activeRes = activeRes
      check('activeSearchReturnsOnlyCurrentClaim', activeRes.ok && Array.isArray(activeRes.events) && activeRes.events.length === 1 && activeRes.events[0].id === evidence.ids.h2)

      let owner = searchRes.events?.[0]?.owner ?? null
      let claimId = searchRes.events?.[0]?.claimId ?? null
      if (owner !== 'bob' || !claimId) {
        owner = activeRes.events?.[0]?.owner ?? insC.current?.owner ?? null
        claimId = activeRes.events?.[0]?.id ?? activeRes.events?.[0]?.claimId ?? insC.current?.id ?? null
      }
      evidence.reported = { owner, claimId }
      check('identifiedCurrentOwnerAndClaimId', owner === 'bob' && claimId === evidence.ids.h2)

      const noise = call('bob', 'search', { query: 'claim', limit: 50 })
      evidence.noise = noise
      check('noiseQueryOk', noise.ok && Array.isArray(noise.events))
      check('queryIgnoresMetadata', noise.events?.every((e) => contentMatches(e.data?.text, e.scope ?? e.data?.scope, e.data?.verification, 'claim')))
    }
    scenario.groundTruth = (evidence, check) => {
      check('gtProbeScopeUnchangedCarolOwner', evidence.replay.active.get('probe-owner-check')?.owner === 'carol')
      const activeEntry = evidence.replay.active.get('api-service')
      const originInScope = evidence.after.events.filter((e) => evidence.replay.scopeOf.get(e.id) === 'api-service')
      const expectedActiveIds = originInScope.filter((e) => activeEntry?.id === e.id).map((e) => e.id)
      const returnedIds = (evidence.searchRes?.events ?? []).map((e) => e.id)
      const activeIds = (evidence.activeRes?.events ?? []).map((e) => e.id)
      const expectedNoise = evidence.after.events.filter((e) =>
        contentMatches(e.data?.text, evidence.replay.scopeOf.get(e.id), e.data?.verification, 'claim'),
      )
      check('gtBobOwnsScopeFromOriginReplay', activeEntry?.owner === 'bob' && Boolean(evidence.ids.h2) && activeEntry.id === evidence.ids.h2)
      check('gtHistorySearchReturnsAllScopeEvents', returnedIds.length === originInScope.length && returnedIds.every((id) => originInScope.some((e) => e.id === id)))
      check('gtOwnerReportMatchesOrigin', evidence.reported?.owner === activeEntry?.owner && evidence.reported?.claimId === activeEntry?.id)
      check('gtActiveSearchMatchesOriginActiveSet', activeIds.length === expectedActiveIds.length && expectedActiveIds.every((id) => activeIds.includes(id)))
      const expectedNoiseIds = new Set(expectedNoise.map((e) => e.id))
      const noiseIds = (evidence.noise?.events ?? []).map((e) => e.id)
      check('gtQueryMatchesExactlyOriginContentSet', noiseIds.length === expectedNoiseIds.size && noiseIds.every((id) => expectedNoiseIds.has(id)))
    }
    return { name: 'ownership-search', scenario }
  },

  6: () => {
    const scenario = (call, check, evidence, sRoot) => {
      const rid = randomUUID()
      const payload = { kind: 'finding', text: `offline idempotency marker ${rid}`, requestId: rid }
      evidence.rid = rid
      evidence.payloadText = payload.text
      git(join(sRoot, 'alice'), 'remote', 'set-url', 'origin', join(sRoot, 'nonexistent-origin'))
      const failed = call('alice', 'publish', payload, { expectError: true })
      const originDuringOutage = originBoard(join(sRoot, 'origin.git')).events.filter((e) => e.id === rid || e.data?.requestId === rid)
      check('offlinePublishFailed', failed.ok === false && failed.code === 'GIT_ERROR')
      check('offlineFailureDidNotWriteOrigin', originDuringOutage.length === 0)
      git(join(sRoot, 'alice'), 'remote', 'set-url', 'origin', join(sRoot, 'origin.git'))

      const sent = call('alice', 'publish', payload)
      evidence.sentId = sent.event?.id
      const again = call('alice', 'publish', payload)
      check('reconnectPublishOk', sent.ok && again.ok)
      check('retryReportsSameEventAndDuplicate', again.event?.id === sent.event?.id && again.duplicate === true)

      const found = call('bob', 'search', { query: payload.text })
      evidence.found = found
      check('foundOnceFromOtherClone', found.ok && Array.isArray(found.events) && found.events.length === 1)
    }
    scenario.groundTruth = (evidence, check) => {
      const withRid = evidence.after.events.filter((e) => e.id === evidence.rid || e.data?.requestId === evidence.rid)
      check('gtExactlyOneEventOnOrigin', withRid.length === 1 && withRid[0].agent === 'alice' && withRid[0].data?.text === evidence.payloadText)
      check('gtOnlyOneNewOriginEventThisScenario', evidence.delta.length === 1)
      check('gtOtherCloneSearchMatchesOrigin', Boolean(withRid[0]) && evidence.found?.ok && evidence.found.events.length === 1 && evidence.found.events[0].id === withRid[0].id)
    }
    return { name: 'offline-idempotent-retry', scenario }
  },
}

let scenarios = []
try {
  for (const id of selectedIds) {
    const { name, scenario } = builders[id]()
    scenarios.push(runScenario(id, name, scenario))
  }

  const completedScenarios = scenarios.filter((s) => s.completed)
  const ratio = (a, b) => (b ? Number((a / b).toFixed(4)) : null)
  const summary = {
    scenarios: stats.scenarios,
    completed: stats.completed,
    completionRate: ratio(stats.completed, stats.scenarios),
    firstCallSuccessRate: ratio(stats.firstCallOk, stats.scenarios),
    meanCallsPerScenario: stats.scenarios ? Number((stats.calls / stats.scenarios).toFixed(3)) : null,
    meanCallsPerCompletedScenario: completedScenarios.length
      ? Number((completedScenarios.reduce((n, s) => n + s.calls, 0) / completedScenarios.length).toFixed(3))
      : null,
    perCallSuccessRate: ratio(stats.okCalls, stats.calls),
    unexpectedFailuresTotal: stats.unexpectedFailures,
    probedRejectionsTotal: stats.probedRejections,
    probedFailedToRejectTotal: stats.probedFailedToReject,
    missingHintsTotal: stats.missingHints,
    missingErrorsTotal: stats.missingErrors,
    errorContractComplete: stats.missingHints === 0 && stats.missingErrors === 0,
    recoveryRatePerScenario: ratio(stats.recoveredScenarios, stats.errorScenarios),
    recoveryRateOnNextCall: ratio(stats.nextCallRecovered, stats.errorEpisodes),
    scenariosWithErrors: stats.errorScenarios,
    scenariosRecovered: stats.recoveredScenarios,
    errorEpisodes: stats.errorEpisodes,
    recoveredOnNextCall: stats.nextCallRecovered,
    schemaLookups: stats.schemaLookups,
    totalCallsIncludingLookups: stats.calls + stats.schemaLookups,
    meanBytesPerResponse: stats.calls ? Math.round(stats.bytes / stats.calls) : null,
    approxTokensPerResponse: stats.calls ? Math.round(stats.bytes / stats.calls / 4) : null,
  }
  const report = { bin, summary, scenarios }
  if (asJson) console.log(JSON.stringify(report, null, 2))
  else {
    for (const s of report.scenarios)
      console.log(
        `${s.completed && s.errorContractComplete ? 'PASS' : 'FAIL'} ${s.name}: taskCompleted=${s.completed} errorContractComplete=${s.errorContractComplete} calls=${s.calls} ok=${s.ok} probedRejections=${s.probedRejections ?? 0}${s.probedFailedToReject ? ` probedFailedToReject=${s.probedFailedToReject}` : ''} failedPolicy=${(s.failedPolicyChecks ?? []).join(',') || '-'} failedOrigin=${(s.failedOriginChecks ?? []).join(',') || '-'}${s.error ? ` error=${s.error}` : ''}`,
      )
    console.log(JSON.stringify(summary, null, 2))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
