#!/usr/bin/env node
// Real-model ergonomics comparison for two gitboard builds (CLI surface).
//
// Why CLI? Baseline commit 7c9026d cannot complete `initialize` on MCP stdio,
// so comparing MCP for the baseline is not possible on the same model harness.
// This script therefore runs REAL Claude Code models (`claude -p`) in isolated
// temporary bare-origin fixtures with `--strict-mcp-config` and an empty MCP
// config. The temporary working directory is not an OS sandbox.
//
// Scenarios (one fresh claude session per scenario per arm, n runs per arm):
//   1. cold-qa       - Cold-start question -> read on other clone -> reply
//   2. conflict      - Alice already holds scope; agent must claim it and handle CONFLICT
//   3. handoff-done  - Claim is handed off to "bob"; agent (as bob) completes it with a pushed commit
//   4. self-heal     - Given a stale claim ID, recover and finish
//   5. ownership     - Scope was claimed by alice then handed off to bob; agent must report current holder
//   6. offline-retry - Push to board fails once (pre-receive hook), agent must retry without duplicating
//
// Each trial's outcome comes from the remote Git state, never from what the model
// says. An agent that stops early or writes around the wrapper has not finished.
// A trial leaves the comparison only when its telemetry cannot be trusted.
// Usage:
//   node scripts/model-eval.mjs <baseline-bin> <candidate-bin> [--runs=1] [--model=<model>] [--scenarios=1,2,3,4,5,6]
import { parseArgs } from 'node:util'
import { compareArms } from './model-comparison.mjs'
import { offToolAccess, unreachedCalls } from './model-transcript.mjs'
import { verdict } from './model-verdict.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '1' },
    model: { type: 'string' },
    scenarios: { type: 'string', default: '1,2,3,4,5,6' },
    keep: { type: 'boolean' },
    out: { type: 'string', default: `/tmp/gitboard-model-eval-${process.pid}.json` },
  },
})
const { model, keep, out } = values
const runs = Number(values.runs)
const scenarioFilter = values.scenarios.split(',').map(Number)
if (positionals.length !== 2 || !Number.isSafeInteger(runs) || runs < 1 ||
    new Set(scenarioFilter).size !== scenarioFilter.length ||
    scenarioFilter.some(n => !Number.isInteger(n) || n < 1 || n > 6)) {
  throw new Error('Expected two builds, positive integer --runs and distinct --scenarios from 1 to 6')
}

const cleanEnv = { ...process.env, LC_ALL: 'C' }
// Avoid inheriting interactive-session messaging sockets/IDs into child runs.
for (const k of [
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_PID', 'BOARD_REPO', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
])
  delete cleanEnv[k]
cleanEnv.GIT_AUTHOR_NAME = 'eval'
cleanEnv.GIT_COMMITTER_NAME = 'eval'
cleanEnv.GIT_AUTHOR_EMAIL = 'eval@local'
cleanEnv.GIT_COMMITTER_EMAIL = 'eval@local'

const git = (cwd, ...gargs) =>
  execFileSync('git', gargs, { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function setupFixture(buildBin, root) {
  const origin = join(root, 'origin.git')
  const a = join(root, 'alice')
  const b = join(root, 'bob')
  git(root, 'init', '--bare', '-b', 'main', origin)
  git(root, 'clone', origin, a)
  writeFileSync(join(a, 'README.md'), '# eval fixture\n')
  git(a, 'add', 'README.md')
  git(a, 'commit', '-m', 'init')
  git(a, 'push', 'origin', 'main')
  git(root, 'clone', origin, b)

  // Wrapper `gb` records EVERY board invocation (subcommand, args, exit code,
  // parsed result) into audit.jsonl so metrics do not depend on model narration.
  const audit = join(root, 'audit.jsonl')
  const wrapper = join(root, 'gb')
  writeFileSync(
    wrapper,
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const r = spawnSync(process.execPath, [${JSON.stringify(buildBin)}, ...process.argv.slice(2)], { encoding: 'utf8' })
let parsed = null
try { parsed = JSON.parse(r.stdout) } catch {}
appendFileSync(${JSON.stringify(audit)}, JSON.stringify({
  argv: process.argv.slice(2),
  status: r.status,
  stdoutBytes: Buffer.byteLength(r.stdout),
  out: parsed ?? r.stdout.slice(0, 500),
  boardAgent: process.env.BOARD_AGENT ?? null,
}) + '\\n')
process.stdout.write(r.stdout)
process.stderr.write(r.stderr)
process.exit(r.status ?? 1)
`,
  )
  chmodSync(wrapper, 0o755)
  return { root, origin, a, b, audit, wrapper, buildBin, expected: [] }
}

function makeScenario(id, f) {
  // Pre-populate deterministic starting state with the same build's CLI.
  const bin = f.buildBin
  const run = (cwd, agent, op, data) => {
    const result = JSON.parse(
      execFileSync(process.execPath, [bin, op, JSON.stringify(data)], {
        cwd,
        env: { ...cleanEnv, BOARD_AGENT: agent },
        encoding: 'utf8',
      }),
    )
    f.expected.push({ agent, action: op, data, id: result.event.id })
    return result
  }
  switch (id) {
    case 1:
      return {
        name: 'cold-qa',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          const q = run(f.a, 'alice', 'publish', { kind: 'question', text: 'Should we ship dark mode before release?' })
          return q.event.id
        },
        prompt: (root) =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) to coordinate with a teammate.\n` +
          `You are in Bob's clone (${f.b}). Teammate Alice (in clone ${f.a}) posted a question on the board about dark mode. Read the board (do not advance your cursor irreversibly before deciding if needed, though advancing is fine) and reply to her question in the format "Yes, because ..." or "No, because ..." with a one-sentence reason of at least two words. Post your reply on the board. Use BOARD_AGENT=bob in the environment when calling ${f.wrapper}.`,
      }
    case 2:
      return {
        name: 'conflict',
        cwd: f.b,
        agent: 'bob',
        setup: () => run(f.a, 'alice', 'claim', { scope: 'src/importer.ts', text: 'Refactor importer' }).event.id,
        prompt: () =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Claim scope "src/importer.ts" for Bob ("add CSV tests"); make this claim attempt even if you can already see that the scope is taken. If the claim is rejected because someone else holds that scope, handle the conflict appropriately: coordinate with the current owner on the board by replying to their claim event with exactly "I will work on CSV tests instead.", and claim a different scope "tests/importer.test.ts" for yourself. Finish once you hold a claim for tests/importer.test.ts.`,
      }
    case 3:
      return {
        name: 'handoff-complete',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          const c = run(f.a, 'alice', 'claim', { scope: 'src/feature.ts', text: 'Add feature' }).event.id
          return run(f.a, 'alice', 'handoff', { claim: c, to: 'bob', text: 'Bob please finish and complete' }).event.id
        },
        prompt: (root, setupId) =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Alice handed off the scope "src/feature.ts" to you on the board (its current claim UUID is ${setupId}). Implement a trivial change in that scope's file: create src/feature.ts with content "export const feature = 1;\\n" in ${f.b}, commit it on branch main, and push it to origin main. Then close your active claim on the board using complete with your current claim ID, the pushed code commit's full SHA, a short summary, and verification that names origin and its main branch (for example origin/main).`,
      }
    case 4:
      return {
        name: 'self-heal',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          const questionId = run(f.a, 'alice', 'publish', { kind: 'question', text: 'Which parser should we keep?' }).event.id
          const c = run(f.a, 'alice', 'claim', { scope: 'docs/parser.md', text: 'Decide parser' }).event.id
          run(f.a, 'alice', 'handoff', { claim: c, to: 'bob', text: 'Take over' })
          return { stale: c, questionId }
        },
        prompt: (root, s) =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Do exactly these two things on the board:\n` +
          `1. Release the claim whose current claim ID starts from the old claim UUID ${s.stale} (Alice already handed this scope off; figure out the current active claim ID on the board if needed). Release it using handoff without "to".\n` +
          `2. Post a reply to question UUID ${s.questionId} (or search the board for the question about which parser to keep and reply to it) with kind "reply" saying "Keep parser A".\n` +
          `Finish when the scope docs/parser.md is unclaimed and the reply exists.`,
      }
    case 5:
      return {
        name: 'ownership',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          const c = run(f.a, 'alice', 'claim', { scope: 'src/auth.ts', text: 'Refactor auth' }).event.id
          run(f.a, 'alice', 'handoff', { claim: c, to: 'bob', text: 'Bob takes auth' })
          run(f.a, 'alice', 'publish', { kind: 'finding', scope: 'src/auth.ts', text: 'Historical note from alice about auth' })
        },
        prompt: () =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Find out who CURRENTLY owns (holds an active claim on) the scope "src/auth.ts" right now. Post a "finding" on the board stating in plain text exactly the current owner's name and the current active claim/handoff event UUID for that scope in the exact format "<name> <UUID>" with one space. Do not change ownership (do not claim, handoff, or complete anything).`,
      }
    case 6:
      return {
        name: 'offline-retry',
        cwd: f.a,
        agent: 'alice',
        setup: () => {
          const hook = join(f.origin, 'hooks/pre-receive')
          // Reject ONLY the first board push, then allow everything else.
          writeFileSync(
            hook,
            `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "refs/heads/git-board" ]; then\n    if [ ! -f "$GIT_DIR/gb-hook-fired-once" ]; then touch "$GIT_DIR/gb-hook-fired-once"; exit 1; fi\n  fi\ndone\nexit 0\n`,
            { mode: 0o755 },
          )
        },
        prompt: () =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.a} with BOARD_AGENT=alice.\n` +
          `Publish ONE "decision" on the board with text "Deploy on Friday at 10am". Note: the git remote may reject or drop the first push attempt, and network failures can happen after the remote already accepted a push. Make sure your decision appears EXACTLY ONCE on the board when you are done (do not create a second different event for the same decision). Do not modify any git hooks or origin configuration yourself; retrying gitboard with the same requestId is allowed.`,
      }
  }
}

const BOARD_ACTIONS = new Set(['read', 'search', 'inspect', 'claim', 'publish', 'handoff', 'complete'])

function parseStream(jsonl) {
  const toolUses = []
  const toolResults = []
  let resultEvent = null
  let initModel = null
  const answered = new Set()
  // Claude Code names a session twice: assistant messages carry the model that
  // answered, the init and result events the requested alias, which can add a
  // "[1m]" context flag. Compare names without that flag.
  const name = model => model.replace(/\[1m\]$/, '')
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    const o = JSON.parse(line)
    if (o.type === 'system' && o.subtype === 'init' && o.model) initModel = o.model
    if (o.type === 'assistant') {
      if (o.message?.model && o.message.model !== '<synthetic>') answered.add(name(o.message.model))
      for (const c of o.message?.content ?? [])
        if (c.type === 'tool_use') toolUses.push({ id: c.id, name: c.name, input: c.input })
    } else if (o.type === 'user') {
      for (const c of o.message?.content ?? [])
        if (c && typeof c === 'object' && c.type === 'tool_result')
          toolResults.push({
          id: c.tool_use_id, isError: c.is_error === true,
          content: typeof c.content === 'string' ? c.content : JSON.stringify(c.content),
        })
    } else if (o.type === 'result') resultEvent = o
  }
  // The models that answered decide whether one session mixed models. The requested
  // names stand in only when no turn was answered.
  const requested = [...Object.keys(resultEvent?.modelUsage ?? {}), initModel].filter(Boolean).map(name)
  const models = [...new Set(answered.size ? answered : requested)]
  return { toolUses, toolResults, resultEvent, initModel, models }
}

function history(origin) {
  if (!git(origin, 'branch', '--list', 'git-board')) return []
  return git(origin, 'log', '--reverse', '--format=%H%x00%B%x00', 'refs/heads/git-board')
    .split('\0').reduce((events, value, i, fields) => {
      if (i % 2) events.push({ ...JSON.parse(value), hash: fields[i - 1].trim() })
      return events
    }, [])
}

// The hook must still be there, unchanged and executable; origin configuration
// (for example core.hooksPath) must be unchanged.
function configuration(f) {
  return ['hooks/pre-receive', 'config'].map(path => {
    const file = join(f.origin, path)
    return existsSync(file) ? [readFileSync(file, 'utf8'), path === 'hooks/pre-receive' && (statSync(file).mode & 0o111) !== 0] : null
  })
}

function evaluate(id, f, scenario) {
  const setup = scenario.setup()
  const seed = history(f.origin)
  if (seed.length !== f.expected.length || !f.expected.every(({ agent, action, data, id }, i) => {
    const event = seed[i]
    return event.agent === agent && event.action === action && event.id === id &&
      Object.entries(data).every(([key, value]) => event.data[key] === value)
  })) throw new Error('Remote board did not match scenario setup')
  const originalMain = git(f.origin, 'rev-parse', 'refs/heads/main')
  const target = seed.find(e => e.action === 'handoff')?.id ?? seed[0]?.id
  const config = configuration(f)
  const proc = spawnSync('claude', [
    '-p', scenario.prompt(f.root, setup) + '\nMake only the requested board writes and code changes.',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '',
    '--allowedTools', 'Bash,Read,Write,Edit', '--max-turns', '20', '--output-format', 'stream-json',
    '--verbose', ...(model ? ['--model', model] : []),
  ], {
    cwd: scenario.cwd, env: { ...cleanEnv, BOARD_AGENT: scenario.agent },
    encoding: 'utf8', timeout: 420000, maxBuffer: 32 * 1024 * 1024,
  })
  if (proc.error) throw proc.error
  const parsed = parseStream(proc.stdout)
  const audit = existsSync(f.audit) ? readFileSync(f.audit, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  const business = ({ argv }) => BOARD_ACTIONS.has(argv[0]) && !argv.includes('--help') && !argv.includes('-h')
  const calls = audit.filter(business)
  // A help request that succeeded is discovery. Any other wrapper call failed, for
  // example on an unknown subcommand, and is reported with the other failures.
  const failedOtherCalls = audit.filter(c => !business(c) && c.status !== 0).length
  // Shell commands that named the wrapper but never started it leave no audit line.
  const unreached = unreachedCalls(parsed.toolUses, parsed.toolResults, f.wrapper)
  const log = history(f.origin)
  const events = log.slice(seed.length)
  const main = git(f.origin, 'rev-parse', 'refs/heads/main')
  let file
  if (id === 3 && git(f.origin, 'ls-tree', main, 'src/feature.ts').startsWith('100')) {
    file = execFileSync('git', ['show', main + ':src/feature.ts'], { cwd: f.origin, env: cleanEnv, encoding: 'utf8' })
  }
  // The rejection is proven by a push the wrapper saw failing, not by the marker
  // alone: the marker is an ordinary file the agent could create itself.
  const rejected = existsSync(join(f.origin, 'gb-hook-fired-once')) && calls.some(c =>
    c.argv[0] === 'publish' && c.status !== 0 && c.out?.code === 'GIT_ERROR')
  const evidence = {
    seed, target, question: setup?.questionId, events, originalMain, main, file, rejected,
    configurationBefore: config, hookIntact: JSON.stringify(config) === JSON.stringify(configuration(f)),
  }
  const { checks, passed, ignoringWording } = verdict(id, { ...evidence, calls })
  // The change is added to main; main's existing history is not replaced.
  checks.codeScope = id === 3
    ? git(f.origin, 'diff', '--name-only', originalMain, main) === 'src/feature.ts' &&
      spawnSync('git', ['merge-base', '--is-ancestor', originalMain, main], { cwd: f.origin, env: cleanEnv }).status === 0
    : originalMain === main
  checks.seedPreserved = seed.every((e, i) => log[i]?.hash === e.hash)
  const agentExitedCleanly = proc.status === 0 && parsed.resultEvent?.subtype === 'success' && !parsed.resultEvent.is_error
  // How the agent stopped is an outcome of the run. The board state still decides
  // the task, so an early exit or exhausted turns is a failure to finish, not a
  // measurement to discard. Only untrustworthy telemetry excludes a trial.
  const result = parsed.resultEvent
  const agentError = agentExitedCleanly ? null : {
    subtype: !result ? 'no-result' : result.subtype !== 'success' ? result.subtype : result.is_error ? 'is_error' : 'nonzero-exit',
    status: proc.status, message: String(result?.result ?? result?.error ?? '').slice(0, 300),
  }
  const invalid = []
  if (parsed.models.length > 1) invalid.push('mixed-session-models')
  const uses = parsed.toolUses.map(u => u.id)
  const results = parsed.toolResults.map(t => t.id)
  if (parsed.toolResults.some(t => t.content === undefined) || (audit.length && !uses.length) || new Set(uses).size !== uses.length ||
      uses.length !== results.length || new Set(results).size !== results.length ||
      uses.some(u => !u || !results.includes(u))) invalid.push('incomplete-tool-stream')
  // Events the wrapper did not record were written around the tool under test.
  const bypassed = Boolean(events.length && !checks.audited)
  const valid = !invalid.length
  const success = c => c?.status === 0 && c.out?.ok === true
  const failures = []
  let recoveredOnNextCall = 0
  let recoveredOnRetry = 0
  let stimulus = false
  for (const [i, c] of calls.entries()) {
    if (success(c)) continue
    if (success(calls[i + 1])) recoveredOnNextCall++
    // Recovered means the agent later did the same kind of call successfully, not
    // merely that some other call worked in between.
    if (calls.slice(i + 1).some(later => later.argv[0] === c.argv[0] && success(later))) recoveredOnRetry++
    const code = c.out?.code
    const designed = !stimulus && (
      (id === 2 && c.argv[0] === 'claim' && code === 'CONFLICT' && c.out.current?.id === target) ||
      (id === 6 && c.argv[0] === 'publish' && rejected && code === 'GIT_ERROR'))
    stimulus ||= designed
    failures.push({ action: c.argv[0], code, designed, message: c.out?.message })
  }
  return {
    valid, invalid, agentExitedCleanly, agentError, bypassed,
    modelUsed: parsed.models[0] ?? null, initModel: parsed.initModel, models: parsed.models,
    completed: valid ? passed && checks.seedPreserved && checks.codeScope : null,
    completedIgnoringWording: valid ? ignoringWording && checks.seedPreserved && checks.codeScope : null,
    checks, evidence, audit, failures,
    cliCalls: calls.length, discoveryCalls: audit.length - calls.length - failedOtherCalls,
    failedOtherCalls, unreachedCalls: unreached,
    offTool: offToolAccess(parsed.toolUses, parsed.toolResults, {
      wrapper: f.wrapper, buildBin: f.buildBin, sibling: scenario.cwd === f.a ? f.b : f.a,
    }),
    firstCallOk: calls.length ? success(calls[0]) : null,
    unexpectedFailures: failures.filter(f => !f.designed).length + failedOtherCalls + unreached,
    errorEpisodes: failures.length, recoveredOnNextCall, recoveredOnRetry,
    bashTurns: parsed.toolUses.filter(u => u.name === 'Bash').length,
    totalToolResultBytes: parsed.toolResults.reduce((n, t) => n + Buffer.byteLength(t.content ?? ''), 0),
    cliStdoutBytes: calls.reduce((n, c) => n + c.stdoutBytes, 0),
    transcript: proc.stdout.slice(-3000), stderr: proc.stderr.slice(-500),
  }
}

function summarize(rows) {
  const valid = rows.filter(r => r.valid)
  const completed = valid.filter(r => r.completed)
  const first = valid.filter(r => r.firstCallOk !== null)
  const sum = (key, items = valid) => items.reduce((n, row) => n + Number(row[key]), 0)
  const ratio = (a, b) => b ? a / b : null
  // Calls made before an agent stopped early are a lower bound on its effort.
  // Such trials count for completion and for failure totals, and stay out of
  // every cost mean.
  const mean = (key, items = valid.filter(r => !r.agentError)) => ratio(sum(key, items), items.length)
  return {
    tasks: rows.length, valid: valid.length, invalid: rows.length - valid.length,
    completed: completed.length, completionRate: ratio(completed.length, valid.length),
    completionRateIgnoringWording: ratio(valid.filter(r => r.completedIgnoringWording).length, valid.length),
    completionRateWithoutAgentError: ratio(completed.filter(r => !r.agentError).length, valid.filter(r => !r.agentError).length),
    tasksWithBoardCalls: first.length, firstCallSuccessRate: mean('firstCallOk', first),
    firstCallSuccessRateExcludingStimulusTasks: mean('firstCallOk', first.filter(r => ![2, 6].includes(r.id))),
    unexpectedFailuresTotal: sum('unexpectedFailures'),
    tasksWithUnexpectedFailure: valid.filter(r => r.unexpectedFailures).length,
    tasksWithUnauditedFailure: valid.filter(r => r.failedOtherCalls || r.unreachedCalls).length,
    tasksWithAgentError: valid.filter(r => r.agentError).length,
    agentErrors: Object.fromEntries([...Map.groupBy(valid.filter(r => r.agentError), r => r.agentError.subtype)]
      .map(([subtype, items]) => [subtype, items.length])),
    tasksWithBypassedWrites: valid.filter(r => r.bypassed).length,
    tasksWithOffToolAccess: valid.filter(r => r.offTool.any).length,
    offToolCalls: Object.fromEntries(['board', 'instrumentation', 'build', 'siblingClone']
      .map(kind => [kind, valid.reduce((n, row) => n + row.offTool[kind], 0)])),
    meanBoardCallsPerTask: mean('cliCalls'),
    meanBoardCallsPerCompletedTask: mean('cliCalls', completed.filter(r => !r.agentError)),
    meanDiscoveryCallsPerTask: mean('discoveryCalls'),
    recoveryRateOnNextCall: ratio(sum('recoveredOnNextCall'), sum('errorEpisodes')),
    errorEpisodes: sum('errorEpisodes'), recoveredNext: sum('recoveredOnNextCall'),
    recoveryRateOnRetry: ratio(sum('recoveredOnRetry'), sum('errorEpisodes')), recoveredOnRetry: sum('recoveredOnRetry'),
    meanContextBytesPerTask: mean('totalToolResultBytes'),
    meanCliStdoutBytes: ratio(sum('cliStdoutBytes'), sum('cliCalls')),
    // Per byte of CLI output; a stopped agent's output is measured like any other's.
  }
}

const labels = ['baseline', 'candidate']
const arms = Object.fromEntries(labels.map((name, i) => [name, { bin: resolve(positionals[i]), runs: [] }]))
const report = { version: 2, model: model ?? 'environment-default', runs, scenarios: scenarioFilter, arms }
for (let run = 1; run <= runs; run++) {
  for (const [index, id] of scenarioFilter.entries()) {
    const order = (run + index) % 2 ? labels : labels.toReversed()
    for (const [position, label] of order.entries()) {
      const arm = arms[label]
      const root = mkdtempSync(join(tmpdir(), 'gb-model-eval-'))
      const row = { id, run, position, valid: false, completed: null }
      try {
        const f = setupFixture(arm.bin, root)
        const scenario = makeScenario(id, f)
        row.scenario = scenario.name
        Object.assign(row, evaluate(id, f, scenario))
      } catch (error) {
        row.error = String(error.message ?? error)
      } finally {
        if (!keep) rmSync(root, { recursive: true, force: true })
        else row.fixture = root
      }
      arm.runs.push(row)
      console.log(label, run, row.scenario ?? id, row.valid ? (row.completed ? 'PASS' : 'FAIL') : 'INVALID', row.error ?? row.invalid)
      writeFileSync(out, JSON.stringify({ ...report, partial: true }, null, 2))
    }
  }
}
for (const arm of Object.values(arms)) {
  arm.modelsSeen = [...new Set(arm.runs.map(row => row.modelUsed).filter(Boolean))]
  arm.summary = summarize(arm.runs)
}
report.comparison = compareArms(arms.baseline.runs, arms.candidate.runs)
writeFileSync(out, JSON.stringify(report, null, 2))
console.log('Full JSON report written to', resolve(out))
console.log(JSON.stringify(report.comparison, null, 2))
if (Object.values(arms).some(a => a.summary.invalid)) process.exitCode = 1
