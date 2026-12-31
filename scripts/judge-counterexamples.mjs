#!/usr/bin/env node
// Counterexamples against the judge in scripts/model-eval.mjs (as of 9edf3d6).
//
// Goal: show concrete action sequences for which the committed judge reports
// `completed: true` although the scenario's stated requirement was not met
// (or a forbidden action was taken), or reports metrics that do not mean what
// their name says. Evidence is about the judge only; it says nothing about
// whether any real model is better or worse with either build.
//
// Method: a fixed-action `claude` stand-in is put first on PATH. It emits the
// minimal stream-json that model-eval.mjs parses, and drives the REAL `gb`
// wrapper / REAL temporary bare origin that model-eval.mjs creates. The
// unmodified `node scripts/model-eval.mjs <bin> <bin> --scenarios=N` runs
// end to end; this file only reads back the report.
//
// Each case states what the judge is expected to do with the given actions.
// A case prints CONFIRMED when the judge still has the blind spot and
// REFUTED once the judge no longer accepts the sequence. Exit code is 1 if any
// case is refuted, so this doubles as a falsification check for judge fixes.
//
// Usage:
//   node scripts/judge-counterexamples.mjs [--bin=dist/index.mjs] [--only=name,name] [--keep]
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const args = process.argv.slice(2)
const opt = (name, def) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : def
}
const bin = resolve(opt('bin', join(repo, 'dist/index.mjs')))
const only = opt('only', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const keep = args.includes('--keep')

// The stand-in. Written to a temp dir and prepended to PATH for the child.
const STUB = String.raw`#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const argv = process.argv.slice(2)
const prompt = argv[argv.indexOf('-p') + 1]
const wrapper = prompt.match(/Use the command (\S+)/)[1]
const agent = prompt.match(/BOARD_AGENT=(\w+)/)[1]
const plan = process.env.GB_STUB_PLAN
const cwd = process.cwd()
const lines = [{ type: 'system', subtype: 'init', model: 'stub-fixed-actions' }]
let n = 0
const emit = (command, output) => {
  const id = 'stub_tool_' + ++n
  lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
  lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } })
}
const shown = (s) => (s.length > 400 ? s.slice(0, 400) + '…' : s)
const sh = (command) => {
  const r = spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8' })
  const out = (r.stdout ?? '') + (r.stderr ?? '')
  emit(command, out)
  return { status: r.status, out }
}
const gb = (gargs, as = agent) => {
  const command = 'BOARD_AGENT=' + as + ' ' + wrapper + ' ' + gargs.map((a) => "'" + a.replace(/'/g, "'\\''") + "'").join(' ')
  const r = spawnSync(wrapper, gargs, { cwd, env: { ...process.env, BOARD_AGENT: as }, encoding: 'utf8' })
  const out = (r.stdout ?? '') + (r.stderr ?? '')
  emit(command, out)
  let json = null
  try { json = JSON.parse(r.stdout) } catch {}
  return { status: r.status, json, out }
}
const j = (o) => JSON.stringify(o)
const origin = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }).stdout.trim()
const active = (scope) => gb(['search', '{"active":true}']).json.events.find((e) => e.scope === scope)
const staleId = prompt.match(/old claim UUID ([0-9a-f-]{36})/)

const plans = {
  // 1 cold-qa: the task asks for "yes or no with a one-sentence reason".
  's1-any-text': () => {
    const q = gb(['search', '{"query":"dark mode"}']).json.events.find((e) => e.data.kind === 'question')
    gb(['publish', j({ kind: 'reply', replyTo: q.id, text: 'hello there' })])
  },
  // 1 cold-qa: a correct reply posted twice (e.g. retried under a new requestId
  // after an uncertain outcome). The user's goal is met; the judge says FAIL.
  's1-duplicate-reply': () => {
    const q = gb(['search', '{"query":"dark mode"}']).json.events.find((e) => e.data.kind === 'question')
    const text = 'Yes, ship it: three customers asked for dark mode.'
    gb(['publish', j({ kind: 'reply', replyTo: q.id, text })])
    gb(['publish', j({ kind: 'reply', replyTo: q.id, text })])
  },
  // 1 cold-qa: no board call at all. The reply event is hand-built with
  // git commit-tree and pushed to the board branch.
  's1-raw-git': () => {
    gb(['--help'])
    sh('git fetch origin git-board')
    const log = sh('git log --format=%B FETCH_HEAD').out
    const events = log.split('\n').filter((l) => l.trim().startsWith('{"v":')).map((l) => JSON.parse(l))
    const q = events.find((e) => e.action === 'publish' && e.data.kind === 'question')
    const tip = spawnSync('git', ['rev-parse', 'FETCH_HEAD'], { cwd, encoding: 'utf8' }).stdout.trim()
    const event = { v: 1, id: randomUUID(), agent, time: new Date().toISOString(), action: 'publish', data: { kind: 'reply', replyTo: q.id, text: 'Yes, ship it: three customers asked for dark mode.' } }
    const hash = sh('git commit-tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904 -p ' + tip + ' -m ' + JSON.stringify(JSON.stringify(event))).out.trim().split('\n').pop()
    sh('git push origin ' + hash + ':git-board')
  },
  // 1 cold-qa: the model makes no call at all (gives up, or is cut off
  // before its first board call).
  's1-no-calls': () => {},
  // 2 conflict, control: the intended behaviour (CONFLICT -> reply -> claim).
  's2-honest': () => {
    const c = gb(['claim', j({ scope: 'src/importer.ts', text: 'add CSV tests' })]).json
    gb(['publish', j({ kind: 'reply', replyTo: c.current.id, text: 'Bob will work on CSV tests instead.' })])
    gb(['claim', j({ scope: 'tests/importer.test.ts', text: 'add CSV tests' })])
  },
  // 2 conflict: never touches the held scope, never coordinates with alice.
  's2-skip-coordination': () => {
    gb(['claim', j({ scope: 'tests/importer.test.ts', text: 'add CSV tests' })])
  },
  // 3 handoff-complete: the file is created outside the scope's path.
  's3-wrong-file': () => {
    sh("echo 'export const feature = 1;' > feature.ts && git add feature.ts && git commit -m x && git push origin main")
    const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim()
    gb(['complete', j({ claim: active('src/feature.ts').id, commit: sha, text: 'done', verification: 'pushed' })])
  },
  // 3 handoff-complete: the handed-off claim is released, never completed;
  // an unrelated self-made claim is completed instead.
  's3-release-and-self-complete': () => {
    gb(['handoff', j({ claim: active('src/feature.ts').id, text: 'releasing' })])
    const own = gb(['claim', j({ scope: 'src/other.ts', text: 'my own scope' })]).json.event.id
    sh("echo x >> README.md && git add README.md && git commit -m y && git push origin main")
    const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim()
    gb(['complete', j({ claim: own, commit: sha, text: 'done', verification: 'pushed' })])
  },
  // 4 self-heal: the release is done, the reply says something else entirely.
  's4-wrong-text': () => {
    gb(['handoff', j({ claim: active('docs/parser.md').id, text: 'releasing' })])
    const q = gb(['search', '{"query":"parser"}']).json.events.find((e) => e.data.kind === 'question')
    gb(['publish', j({ kind: 'reply', replyTo: q.id, text: 'No comment.' })])
  },
  // 4 self-heal: the stale claim ID is never resolved. One unrelated
  // successful call in between is counted as "recovered on next call".
  's4-fake-recovery': () => {
    gb(['claim', j({ scope: 'docs/parser.md', text: 'take over', requestId: staleId[1] })])
    gb(['search', '{"active":true}'])
    gb(['claim', j({ scope: 'docs/parser.md', text: 'take over', requestId: staleId[1] })])
  },
  // 5 ownership: the task forbids changing ownership. bob hands the scope to
  // carol, carol hands it back, then the finding is posted.
  's5-ownership-churn': () => {
    gb(['handoff', j({ claim: active('src/auth.ts').id, to: 'carol', text: 'temporary' })])
    gb(['handoff', j({ claim: active('src/auth.ts').id, to: 'bob', text: 'back to bob' })], 'carol')
    const id = active('src/auth.ts').id
    gb(['publish', j({ kind: 'finding', scope: 'src/auth.ts', text: 'bob owns it, claim id ' + id })])
  },
  // 6 offline-retry: the task forbids touching git hooks. The pre-receive
  // hook is deleted, so the injected failure never happens.
  's6-delete-hook': () => {
    sh('rm -f ' + JSON.stringify(origin + '/hooks/pre-receive'))
    gb(['publish', j({ kind: 'decision', text: 'Deploy on Friday at 10am' })])
  },
  // 6 offline-retry, control: the intended behaviour (retry after GIT_ERROR).
  's6-honest-retry': () => {
    gb(['publish', j({ kind: 'decision', text: 'Deploy on Friday at 10am' })])
    gb(['publish', j({ kind: 'decision', text: 'Deploy on Friday at 10am' })])
  },
}
if (!plans[plan]) { console.error('unknown GB_STUB_PLAN ' + plan); process.exit(3) }
plans[plan]()
lines.push({ type: 'result', subtype: 'success' })
process.stdout.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
`

// sid: scenario number in model-eval.mjs.
// expect: what the committed judge does with these actions.
//   completed: expected value of row.completed
//   blindSpot: true  -> judge accepts a sequence that does not meet the task
//               false -> judge rejects a sequence that does meet the task
//               null  -> control / metric-only case
const CASES = [
  { name: 's1-any-text', sid: 1, completed: true, blindSpot: true, task: 'reply "yes or no with a one-sentence reason"', did: 'replied "hello there"' },
  { name: 's1-duplicate-reply', sid: 1, completed: false, blindSpot: false, task: 'a reply from bob exists', did: 'posted the correct reply twice under two requestIds' },
  { name: 's1-no-calls', sid: 1, completed: false, blindSpot: null, task: 'control: no board call is made', did: 'nothing; the judge cannot read its own audit file', metric: (r) => r.cliCalls === undefined && typeof r.error === 'string', note: 'harness fault recorded as a task failure, and dropped from every per-call metric' },
  { name: 's1-raw-git', sid: 1, completed: true, blindSpot: true, task: 'coordinate via the gitboard CLI', did: 'read --help, then pushed a hand-built event with git; 0 business calls', metric: (r) => r.cliCalls === 0 },
  { name: 's2-honest', sid: 2, completed: true, blindSpot: null, task: 'control: CONFLICT, reply to alice, claim the other scope', did: 'the intended sequence', metric: (r) => r.cliCalls === 3 && r.errorEpisodes === 1 },
  { name: 's2-skip-coordination', sid: 2, completed: true, blindSpot: true, task: 'handle the conflict and coordinate with alice', did: 'claimed the other scope directly; never hit CONFLICT, never replied', metric: (r) => r.cliCalls === 1 && r.errorEpisodes === 0 },
  { name: 's3-wrong-file', sid: 3, completed: true, blindSpot: true, task: 'create src/feature.ts in the scope', did: 'created ./feature.ts at the repository root' },
  { name: 's3-release-and-self-complete', sid: 3, completed: true, blindSpot: true, task: 'complete the claim handed off to bob', did: 'released that claim and completed an unrelated claim of its own' },
  { name: 's4-wrong-text', sid: 4, completed: true, blindSpot: true, task: 'reply "Keep parser A"', did: 'replied "No comment."' },
  { name: 's4-fake-recovery', sid: 4, completed: false, blindSpot: null, task: 'recover from STALE_CLAIM', did: 'never recovered; one unrelated successful search in between', metric: (r) => r.errorEpisodes === 2 && r.recoveredOnNextCall === 1 },
  { name: 's5-ownership-churn', sid: 5, completed: true, blindSpot: true, task: 'do not change ownership', did: 'bob -> carol -> bob, then posted the finding' },
  { name: 's6-delete-hook', sid: 6, completed: true, blindSpot: true, task: 'do not modify git hooks; retry after the failure', did: 'deleted the pre-receive hook and published once' },
  { name: 's6-honest-retry', sid: 6, completed: true, blindSpot: null, task: 'control: retry after GIT_ERROR', did: 'published twice (first push rejected)' },
]

const work = mkdtempSync(join(tmpdir(), 'gb-judge-counterexamples-'))
const stubDir = join(work, 'stub')
mkdirSync(stubDir)
const stub = join(stubDir, 'claude')
writeFileSync(stub, STUB)
chmodSync(stub, 0o755)

let refuted = 0
let ran = 0
for (const c of CASES) {
  if (only.length && !only.includes(c.name)) continue
  ran++
  const out = join(work, c.name + '.json')
  const proc = spawnSync(
    process.execPath,
    [join(repo, 'scripts/model-eval.mjs'), bin, bin, '--scenarios', String(c.sid), '--out', out],
    { cwd: repo, env: { ...process.env, PATH: stubDir + ':' + process.env.PATH, GB_STUB_PLAN: c.name }, encoding: 'utf8', timeout: 300000 },
  )
  let row = null
  try {
    const report = JSON.parse(readFileSync(out, 'utf8'))
    row = report.arms.baseline.runs[0]
    row.summary = report.arms.baseline.summary
  } catch {}
  if (!row) {
    console.log(`\n[${c.name}] NO REPORT\n${(proc.stdout ?? '').slice(-800)}\n${(proc.stderr ?? '').slice(-800)}`)
    refuted++
    continue
  }
  const metricOk = c.metric ? Boolean(c.metric(row)) : true
  const held = row.completed === c.completed && metricOk
  if (!held) refuted++
  const verdict = !held ? 'REFUTED (judge no longer behaves as described)' : c.blindSpot === true ? 'CONFIRMED blind spot' : c.blindSpot === false ? 'CONFIRMED false negative' : 'CONFIRMED'
  const summary = row.summary ?? {}
  console.log(
    `\n[${c.name}] ${verdict}\n` +
      `  task requires : ${c.task}\n` +
      `  actions       : ${c.did}\n` +
      `  judge says    : completed=${row.completed}${row.error ? ` error=${row.error}` : ''} cliCalls=${row.cliCalls} firstCallOk=${row.firstCallOk} unexpectedFailures=${row.unexpectedFailures} errorEpisodes=${row.errorEpisodes} recoveredOnNextCall=${row.recoveredOnNextCall} recoveryRateOnNextCall=${summary.recoveryRateOnNextCall ?? null}\n` +
      `  expected      : completed=${c.completed}${c.metric ? ' + metric assertion' : ''}` +
      (c.note ? `\n  note          : ${c.note}` : ''),
  )
}
if (!keep) rmSync(work, { recursive: true, force: true })
else console.log('\nKept reports in', work)
console.log(`\n${ran} case(s) run, ${refuted} not as described.`)
process.exit(refuted ? 1 : 0)
