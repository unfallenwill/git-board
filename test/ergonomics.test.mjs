import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')
const realBin = join(root, 'dist/index.mjs')
const script = join(root, 'scripts/ergonomics.mjs')

function runProxy(bin, scenarios) {
  const r = spawnSync(
    process.execPath,
    [script, bin, '--json', ...(scenarios ? [`--scenarios=${scenarios.join(',')}`] : [])],
    {
      cwd: root,
      env: { ...process.env, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 120000,
    },
  )
  assert.equal(r.status, 0, `ergonomics script failed: ${r.stderr}\n${r.stdout?.slice(0, 800)}`)
  return JSON.parse(r.stdout)
}

// Wrap the real build, replacing behavior for specific calls to simulate
// plausible build defects without recompiling TypeScript.
function makeFaultyWrapper(dir, name, body) {
  const file = join(dir, `${name}.mjs`)
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
const realBin = ${JSON.stringify(realBin)}
const args = process.argv.slice(2)
const op = args[0]
const input = (() => { try { return JSON.parse(args[1] ?? '{}') } catch { return {} } })()
const callReal = (overrideArgs) => spawnSync(process.execPath, [realBin, ...(overrideArgs ?? args)], { encoding: 'utf8', env: process.env })
let r = callReal()
let outText = r.stdout ?? ''
const respond = (obj) => { outText = JSON.stringify(obj) }
${body}
process.stdout.write(outText)
process.stderr.write(r.stderr ?? '')
process.exit(r.status ?? 1)
`,
  )
  chmodSync(file, 0o755)
  return file
}

test('proxy ergonomics passes 6/6 on the current build with zero unexpected failures', () => {
  const report = runProxy(realBin)
  assert.equal(report.summary.scenarios, 6)
  assert.equal(report.summary.completed, 6)
  assert.equal(report.summary.unexpectedFailuresTotal, 0)
  assert.equal(report.summary.probedFailedToRejectTotal, 0)
  assert.equal(report.summary.errorContractComplete, true)
  for (const s of report.scenarios) {
    assert.equal(s.originChecks.originHistoryAppendOnly, true)
    assert.equal(s.originChecks.gtOriginWritesExactlyMatchReportedOkWrites, true)
  }
})

test('proxy ergonomics rejects multi-hop inspect regressions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ergo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = makeFaultyWrapper(
    dir,
    'broken-inspect',
    `
if (op === 'inspect') {
  const r = callReal()
  const o = JSON.parse(r.stdout)
  if (o.ok) { o.related = []; delete o.current }
  respond(o)
}
`,
  )
  const report = runProxy(bin, [5])
  assert.equal(report.summary.completed, 0)
  assert.ok(report.scenarios[0].failedPolicyChecks.includes('inspectOriginalClaimSeesFullChain'))
})

test('proxy ergonomics rejects a CLI that reports ok:true for writes that never reached origin', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ergo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Silent-push-drop on git-board refs only: harness fixture pushes to main are unaffected.
  const gitDir = join(dir, 'bin')
  mkdirSync(gitDir, { recursive: true })
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
  const shimPath = join(gitDir, 'git')
  writeFileSync(
    shimPath,
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
const a = process.argv.slice(2)
if (a.includes('push') && a.some((x) => x.includes('refs/heads/git-board'))) process.exit(0)
const r = spawnSync(${JSON.stringify(realGit)}, a, { stdio: 'inherit', env: process.env })
process.exit(r.status ?? 1)
`,
  )
  chmodSync(shimPath, 0o755)
  // Use a wrapper around node so `git` in PATH is used by the CLI child processes:
  const bin = makeFaultyWrapper(dir, 'noop-push-build', '')
  const r = spawnSync(process.execPath, [script, bin, '--json', '--scenarios=2'], {
    cwd: root,
    env: { ...process.env, PATH: `${gitDir}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
    timeout: 60000,
  })
  assert.equal(r.status, 0, r.stderr)
  const report = JSON.parse(r.stdout)
  const s2 = report.scenarios[0]
  assert.equal(s2.completed, false)
  assert.equal(s2.originChecks.gtOriginWritesExactlyMatchReportedOkWrites, false)
})

test('proxy ergonomics rejects completing an unpushed commit and ignoring limit on search', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ergo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const unpushedBin = makeFaultyWrapper(
    dir,
    'unpushed-accepted',
    `
if (op === 'complete' && input.verification === 'local only') {
  respond({ ok: true, event: { id: '00000000-0000-4000-8000-000000000099', agent: process.env.BOARD_AGENT, action: 'complete', data: input, hash: '0'.repeat(40) } })
}
`,
  )
  const r3 = runProxy(unpushedBin, [3])
  assert.equal(r3.summary.completed, 0)
  assert.ok(r3.scenarios[0].failedPolicyChecks.includes('unpushedCommitRejected'))

  const limitBin = makeFaultyWrapper(
    dir,
    'broken-limit',
    `
if (op === 'search' && input.limit !== undefined) {
  const clean = Object.assign({}, input)
  delete clean.limit
  const r = callReal([op, JSON.stringify(clean)])
  const o = JSON.parse(outText)
  o.more = false
  respond(o)
}
`,
  )
  const r5 = runProxy(limitBin, [5])
  assert.equal(r5.summary.completed, 0)
  assert.ok(r5.scenarios[0].failedPolicyChecks.includes('pageOneRespectsLimitAndMore'))
})

test('proxy ergonomics rejects truncated event text and reversed search order', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ergo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const truncBin = makeFaultyWrapper(
    dir,
    'truncate-text',
    `
if (outText) {
  try {
    const o = JSON.parse(outText)
    const trunc = (e) => { if (e && e.data && e.data.text) e.data.text = e.data.text.slice(0, 20) }
    if (o.event) trunc(o.event)
    if (Array.isArray(o.events)) o.events.forEach(trunc)
    if (Array.isArray(o.related)) o.related.forEach(trunc)
    respond(o)
  } catch {}
}
`,
  )
  const rt = runProxy(truncBin, [5])
  assert.equal(rt.summary.completed, 0)
  assert.ok(rt.scenarios[0].failedOriginChecks.includes('gtReturnedEventsMatchOriginContent'))

  const revBin = makeFaultyWrapper(
    dir,
    'reverse-order',
    `
if (outText) {
  try {
    const o = JSON.parse(outText)
    if (Array.isArray(o.events)) o.events.reverse()
    respond(o)
  } catch {}
}
`,
  )
  const rr = runProxy(revBin, [5])
  assert.equal(rr.summary.completed, 0)
  assert.ok(rr.scenarios[0].failedOriginChecks.includes('gtSearchOrderNewestFirst'))

  // Truncating only verification (not text) is also caught against origin data.
  const verifBin = makeFaultyWrapper(
    dir,
    'truncate-verification',
    `
if (op === 'complete' && outText) {
  try {
    const o = JSON.parse(outText)
    if (o.event && o.event.data && o.event.data.verification) o.event.data.verification = o.event.data.verification.slice(0, 3)
    respond(o)
  } catch {}
}
`,
  )
  const rv = runProxy(verifBin, [3])
  assert.equal(rv.summary.completed, 0)
  assert.ok(rv.scenarios[0].failedOriginChecks.includes('gtEveryReportedWritePersistedOnOrigin'))
})

test('proxy ergonomics reports missing error-contract hints and INVALID errors separately', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ergo-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = makeFaultyWrapper(
    dir,
    'drop-hint-errors',
    `
if (outText) {
  try {
    const o = JSON.parse(outText)
    if (o.ok === false) { delete o.hint; delete o.errors }
    respond(o)
  } catch {}
}
`,
  )
  // Scenario 2 probes a designed CONFLICT and otherwise completes its task cleanly.
  const report = runProxy(bin, [2])
  assert.equal(report.summary.completed, 1)
  assert.equal(report.summary.errorContractComplete, false)
  assert.equal(report.summary.missingHintsTotal, 1)
  assert.equal(report.summary.missingErrorsTotal, 0)
  assert.equal(report.scenarios[0].errorContractComplete, false)

  // Scenario 4 triggers INVALID (missing replyTo / bad args) -> missingErrors > 0 as well.
  const r4 = runProxy(bin, [4])
  assert.ok(r4.summary.missingErrorsTotal >= 1)
  assert.equal(r4.summary.errorContractComplete, false)
})
