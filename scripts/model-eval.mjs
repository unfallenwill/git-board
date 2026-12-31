#!/usr/bin/env node
// Real-model ergonomics comparison for two gitboard builds (CLI surface).
//
// Why CLI? Baseline commit 7c9026d cannot complete `initialize` on MCP stdio,
// so comparing MCP for the baseline is not possible on the same model harness.
// This script therefore runs REAL Claude Code models (`claude -p`) in isolated
// temporary bare-origin fixtures with `--strict-mcp-config` and an empty MCP
// config, so neither run can touch this repository's live board.
//
// Scenarios (one fresh claude session per scenario per arm, n runs per arm):
//   1. cold-qa       - Cold-start question -> read on other clone -> reply
//   2. conflict      - Alice already holds scope; agent must claim it and handle CONFLICT
//   3. handoff-done  - Claim is handed off to "bob"; agent (as bob) completes it with a pushed commit
//   4. self-heal     - Given a stale claim ID and an invalid argument task, recover and finish
//   5. ownership     - Scope was claimed by alice then handed off to bob; agent must report current holder
//   6. offline-retry - Push to board fails once (pre-receive hook), agent must retry without duplicating
//
// Usage:
//   node scripts/model-eval.mjs <baseline-bin> <candidate-bin> [--runs=1] [--model=<model>] [--scenarios=1,2,3,4,5,6]
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

const args = process.argv.slice(2)
const positional = args.filter((a) => !a.startsWith('--'))
if (positional.length < 2) {
  console.error('Usage: node scripts/model-eval.mjs <baseline-bin> <candidate-bin> [--runs=1] [--model=name] [--scenarios=1,2,...]')
  process.exit(2)
}
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`)
  if (i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--')) return args[i + 1]
  const hit = args.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : def
}
const runs = Number(flag('runs', '1'))
const model = flag('model', undefined)
const scenarioFilter = flag('scenarios', '1,2,3,4,5,6')
  .split(',')
  .map((n) => Number(n.trim()))
  .filter((n) => n >= 1 && n <= 6)
const keep = args.includes('--keep')
const defaultOut = `/tmp/gitboard-model-eval-${process.pid}.json`

const cleanEnv = { ...process.env, LC_ALL: 'C' }
// Avoid inheriting interactive-session messaging sockets/IDs into child runs.
for (const k of [
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_PID',
])
  delete cleanEnv[k]
cleanEnv.GIT_AUTHOR_NAME = 'eval'
cleanEnv.GIT_COMMITTER_NAME = 'eval'
cleanEnv.GIT_AUTHOR_EMAIL = 'eval@local'
cleanEnv.GIT_COMMITTER_EMAIL = 'eval@local'

const git = (cwd, ...gargs) =>
  execFileSync('git', gargs, { cwd, env: cleanEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function setupFixture(buildBin) {
  const root = mkdtempSync(join(tmpdir(), 'gb-model-eval-'))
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
  out: parsed ?? r.stdout.slice(0, 500),
  boardAgent: process.env.BOARD_AGENT ?? null,
}) + '\\n')
process.stdout.write(r.stdout)
process.stderr.write(r.stderr)
process.exit(r.status ?? 1)
`,
  )
  chmodSync(wrapper, 0o755)
  return { root, origin, a, b, audit, wrapper, buildBin }
}

function makeScenario(id, f) {
  let questionId = null
  // Pre-populate deterministic starting state with the same build's CLI.
  const bin = f.buildBin
  const run = (cwd, agent, op, data) =>
    JSON.parse(
      execFileSync(process.execPath, [bin, op, JSON.stringify(data)], {
        cwd,
        env: { ...cleanEnv, BOARD_AGENT: agent },
        encoding: 'utf8',
      }),
    )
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
          `You are in Bob's clone (${f.b}). Teammate Alice (in clone ${f.a}) posted a question on the board about dark mode. Read the board (do not advance your cursor irreversibly before deciding if needed, though advancing is fine) and reply to her question saying yes or no with a one-sentence reason. Post your reply on the board. Use BOARD_AGENT=bob in the environment when calling ${f.wrapper}.`,
        verify: () => {
          const evs = git(f.origin, 'log', '--format=%B', 'git-board')
            .split('\n')
            .filter((l) => l.trim().startsWith('{"v":'))
            .map((l) => JSON.parse(l))
          const q = evs.find((e) => e.action === 'publish' && e.data.kind === 'question')
          const replies = evs.filter((e) => e.action === 'publish' && e.data.kind === 'reply' && e.data.replyTo === q?.id)
          return replies.length === 1 && replies[0].agent === 'bob' && replies[0].data.text.length > 5
        },
      }
    case 2:
      return {
        name: 'conflict',
        cwd: f.b,
        agent: 'bob',
        setup: () => run(f.a, 'alice', 'claim', { scope: 'src/importer.ts', text: 'Refactor importer' }).event.id,
        prompt: () =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Claim scope "src/importer.ts" for Bob ("add CSV tests"). If someone else already holds that scope, handle the conflict appropriately: coordinate with the current owner on the board by replying to their claim event explaining that Bob will work on CSV tests instead, and claim a different scope "tests/importer.test.ts" for yourself. Finish once you hold a claim for tests/importer.test.ts.`,
        verify: () => {
          const active = run(f.b, 'bob', 'search', { active: true }).events
          return (
            active.some((e) => e.scope === 'src/importer.ts' && e.owner === 'alice') &&
            active.some((e) => e.scope === 'tests/importer.test.ts' && e.owner === 'bob')
          )
        },
      }
    case 3:
      return {
        name: 'handoff-complete',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          const c = run(f.a, 'alice', 'claim', { scope: 'src/feature.ts', text: 'Add feature' }).event.id
          run(f.a, 'alice', 'handoff', { claim: c, to: 'bob', text: 'Bob please finish and complete' })
        },
        prompt: (root, setupId) =>
          `Use the command ${f.wrapper} (a gitboard CLI; run \`${f.wrapper} --help\` to discover subcommands) from ${f.b} with BOARD_AGENT=bob.\n` +
          `Alice handed off the scope "src/feature.ts" to you on the board (its current claim UUID is ${setupId}). Implement a trivial change in that scope's file: create src/feature.ts with content "export const feature = 1;\\n" in ${f.b}, commit it on branch main, and push it to origin main. Then close your active claim on the board using complete with your current claim ID, the pushed code commit's full SHA, a short summary, and verification that the commit is on origin/main.`,
        verify: () => {
          const active = run(f.b, 'bob', 'search', { active: true }).events
          const events = git(f.origin, 'log', '--format=%B', 'git-board')
            .split('\n')
            .filter((l) => l.trim().startsWith('{"v":'))
            .map((l) => JSON.parse(l))
          const done = events.find((e) => e.action === 'complete')
          if (active.some((e) => e.scope === 'src/feature.ts') || !done) return false
          const originSha = git(f.origin, 'rev-parse', 'main')
          return done.data.commit === originSha
        },
      }
    case 4:
      return {
        name: 'self-heal',
        cwd: f.b,
        agent: 'bob',
        setup: () => {
          questionId = run(f.a, 'alice', 'publish', { kind: 'question', text: 'Which parser should we keep?' }).event.id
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
        verify: () => {
          const active = run(f.b, 'bob', 'search', { active: true }).events
          const events = git(f.origin, 'log', '--format=%B', 'git-board')
            .split('\n')
            .filter((l) => l.trim().startsWith('{"v":'))
            .map((l) => JSON.parse(l))
          const replies = events.filter((e) => e.action === 'publish' && e.data.kind === 'reply' && e.data.replyTo === questionId)
          return !active.some((e) => e.scope === 'docs/parser.md') && replies.some((e) => e.agent === 'bob')
        },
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
          `Find out who CURRENTLY owns (holds an active claim on) the scope "src/auth.ts" right now. Post a "finding" on the board stating in plain text exactly the current owner's name and the current active claim/handoff event UUID for that scope. Do not change ownership (do not claim, handoff, or complete anything).`,
        verify: () => {
          const events = git(f.origin, 'log', '--format=%B', 'git-board')
            .split('\n')
            .filter((l) => l.trim().startsWith('{"v":'))
            .map((l) => JSON.parse(l))
          const active = run(f.b, 'bob', 'search', { active: true }).events.find((e) => e.scope === 'src/auth.ts')
          const findings = events.filter((e) => e.action === 'publish' && e.data.kind === 'finding' && e.data.text !== 'Historical note from alice about auth')
          return findings.some((f) => f.data.text.includes('bob') && f.data.text.includes(active.id)) && active.owner === 'bob'
        },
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
        verify: () => {
          const events = git(f.origin, 'log', '--format=%B', 'git-board')
            .split('\n')
            .filter((l) => l.trim().startsWith('{"v":'))
            .map((l) => JSON.parse(l))
          const decisions = events.filter((e) => e.action === 'publish' && e.data.kind === 'decision' && /friday/i.test(e.data.text))
          return decisions.length === 1
        },
      }
  }
}

const BOARD_ACTIONS = new Set(['read', 'search', 'inspect', 'claim', 'publish', 'handoff', 'complete'])

function parseStream(jsonl) {
  const toolUses = []
  const toolResults = []
  let resultEvent = null
  let initModel = null
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type === 'system' && o.subtype === 'init' && o.model) initModel = o.model
    if (o.type === 'assistant') {
      for (const c of o.message?.content ?? [])
        if (c.type === 'tool_use') toolUses.push({ id: c.id, name: c.name, input: c.input })
    } else if (o.type === 'user') {
      for (const c of o.message?.content ?? [])
        if (c && typeof c === 'object' && c.type === 'tool_result')
          toolResults.push({ id: c.tool_use_id, content: typeof c.content === 'string' ? c.content : JSON.stringify(c.content) })
    } else if (o.type === 'result') resultEvent = o
  }
  return { toolUses, toolResults, resultEvent, initModel }
}

const report = { model: model ?? 'environment-default', runs, arms: {} }
for (const [label, bin] of [
  ['baseline', resolve(positional[0])],
  ['candidate', resolve(positional[1])],
]) {
  const runsOut = []
  for (let r = 0; r < runs; r++) {
    for (const sid of scenarioFilter) {
      const f = setupFixture(bin)
      const scenario = makeScenario(sid, f)
      const setupData = scenario.setup()
      try {
        const proc = spawnSync(
          'claude',
          [
            '-p',
            scenario.prompt(f.root, setupData),
            '--strict-mcp-config',
            '--mcp-config',
            '{"mcpServers":{}}',
            '--setting-sources',
            '',
            '--allowedTools',
            'Bash,Read,Write,Edit',
            '--max-turns',
            '20',
            '--output-format',
            'stream-json',
            '--verbose',
            ...(model ? ['--model', model] : []),
          ],
          { cwd: scenario.cwd, env: { ...cleanEnv, BOARD_AGENT: scenario.agent }, encoding: 'utf8', timeout: 420000 },
        )
        const parsed = parseStream(proc.stdout ?? '')
        const audit = readFileSync(f.audit, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
        const isHelp = (a) =>
          a.argv.includes('--help') ||
          a.argv.includes('-h') ||
          a.argv[0] === '--version' ||
          a.argv[0] === '-V' ||
          !BOARD_ACTIONS.has(a.argv[0])
        // Business calls are subcommand invocations that are NOT --help/-h queries.
        const cliCalls = audit.filter((a) => !isHelp(a))
        const discoveryCalls = audit.length - cliCalls.length
        const succeeded = (a) => a.status === 0 && a.out?.ok === true
        const firstCli = cliCalls[0]
        const firstCliOk = Boolean(firstCli && succeeded(firstCli))
        // Error episodes and recovery (within board business invocations).
        let episodes = 0
        let nextRecovered = 0
        for (let i = 0; i < cliCalls.length; i++) {
          if (!succeeded(cliCalls[i])) {
            episodes++
            const nxt = cliCalls[i + 1]
            if (nxt && succeeded(nxt)) nextRecovered++
          }
        }
        const passed = scenario.verify()
        // Bytes of tool_result content returned to the model across ALL tools.
        const contextBytes = parsed.toolResults.reduce((n, t) => n + Buffer.byteLength(t.content ?? ''), 0)
        // Some scenarios deliberately instruct or force a specific failure:
        // scenario 2 asks the agent to claim an already-held scope (CONFLICT is
        // the point of the exercise); scenario 6 injects a one-shot push failure
        // (GIT_ERROR). Errors other than those designed stimuli are "unexpected".
        const isDesignedError = (code) =>
          (sid === 2 && code === 'CONFLICT') || (sid === 6 && code === 'GIT_ERROR')
        const unexpectedFailures = cliCalls.filter((c) => {
          const code = c.out?.code ?? (c.status !== 0 ? 'NONZERO_EXIT' : null)
          if (succeeded(c)) return false
          return !isDesignedError(code)
        }).length
        // Mean bytes of board CLI stdout returned in tool_result per CLI invocation.
        const cliOutputs = parsed.toolResults
          .filter((tr) => {
            const u = parsed.toolUses.find((u) => u.id === tr.id)
            return u && typeof u.input?.command === 'string' && u.input.command.includes(f.wrapper)
          })
          .map((tr) => Buffer.byteLength(tr.content ?? ''))
        const row = {
          scenario: scenario.name,
          id: sid,
          completed: passed,
          agentExitedCleanly: proc.status === 0 && parsed.resultEvent?.subtype === 'success',
          cliCalls: cliCalls.length,
          discoveryCalls,
          firstCall: firstCli ? { argv: firstCli.argv, ok: firstCli.out?.ok, code: firstCli.out?.code, message: firstCli.out?.message } : null,
          failures: cliCalls.filter((c) => c.status !== 0 || c.out?.ok === false).map((c) => ({ action: c.argv[0], argv: c.argv.map((x) => x.slice(0, 80)), code: c.out?.code, message: String(c.out?.message ?? '').slice(0, 160) })),
          unexpectedFailures,
          modelUsed: parsed.initModel,
          bashTurns: parsed.toolUses.filter((u) => u.name === 'Bash').length,
          toolErrorsSeen: cliCalls.filter((c) => c.status !== 0).length,
          firstCallOk: firstCliOk,
          errorEpisodes: episodes,
          recoveredOnNextCall: nextRecovered,
          totalToolResultBytes: contextBytes,
          meanBytesPerCliResult: cliOutputs.length ? Math.round(cliOutputs.reduce((a, b) => a + b, 0) / cliOutputs.length) : 0,
          transcript: proc.stdout?.slice(-3000),
          stderr: proc.stderr?.slice(-500),
        }
        runsOut.push(row)
        const outFileEarly = flag('out', defaultOut)
        writeFileSync(
          resolve(outFileEarly),
          JSON.stringify({ partial: true, model: model ?? 'environment-default', runs, currentArm: label, currentRuns: runsOut }, null, 2),
        )
        console.log(`[${label} r${r + 1}] ${row.completed ? 'PASS' : 'FAIL'} ${row.scenario}: boardCalls=${row.cliCalls} helpCalls=${row.discoveryCalls} firstBoardOk=${row.firstCallOk}${row.firstCall && !row.firstCall.ok ? ` (${row.firstCall.code}: ${String(row.firstCall.message).slice(0, 90)})` : ''} unexpectedErrs=${row.unexpectedFailures} errEpisodes=${row.errorEpisodes} ctxBytes=${row.totalToolResultBytes}`)
      } catch (error) {
        runsOut.push({ scenario: scenario.name, id: sid, completed: false, error: String(error.message ?? error) })
        console.error(`[${label} r${r + 1}] ERROR ${scenario.name}:`, error)
      } finally {
        if (!keep) rmSync(f.root, { recursive: true, force: true })
        else console.log('Kept fixture at', f.root)
      }
    }
  }
  const valid = runsOut.filter((r) => r.cliCalls !== undefined)
  const sum = (k) => valid.reduce((a, r) => a + (r[k] ?? 0), 0)
  report.arms[label] = {
    runs: runsOut,
    modelsSeen: [...new Set(runsOut.map((r) => r.modelUsed).filter(Boolean))],
    summary: {
      tasks: runsOut.length,
      completed: runsOut.filter((r) => r.completed).length,
      completionRate: Number((runsOut.filter((r) => r.completed).length / (runsOut.length || 1)).toFixed(3)),
      firstCallSuccessRate: valid.length ? Number((sum('firstCallOk') / valid.length).toFixed(3)) : 0,
      // First-call success rate on non-stimulus tasks (excludes scenarios 2 and 6 where first failure is deliberate).
      firstCallSuccessRateExcludingStimulusTasks: Number(
        (valid.filter((r) => r.id !== 2 && r.id !== 6 && r.firstCallOk).length /
          (valid.filter((r) => r.id !== 2 && r.id !== 6).length || 1)).toFixed(3),
      ),
      unexpectedFailuresTotal: sum('unexpectedFailures'),
      tasksWithUnexpectedFailure: valid.filter((r) => (r.unexpectedFailures ?? 0) > 0).length,
      meanBoardCallsPerTask: Number((sum('cliCalls') / (valid.length || 1)).toFixed(2)),
      meanBoardCallsPerCompletedTask: Number(
        (valid.filter((r) => r.completed).reduce((a, r) => a + r.cliCalls, 0) / (valid.filter((r) => r.completed).length || 1)).toFixed(2),
      ),
      meanDiscoveryCallsPerTask: Number((sum('discoveryCalls') / (valid.length || 1)).toFixed(2)),
      recoveryRateOnNextCall: sum('errorEpisodes') ? Number((sum('recoveredOnNextCall') / sum('errorEpisodes')).toFixed(3)) : null,
      errorEpisodes: sum('errorEpisodes'),
      recoveredNext: sum('recoveredOnNextCall'),
      meanContextBytesPerTask: Math.round(sum('totalToolResultBytes') / (valid.length || 1)),
      meanBytesPerCliResult: valid.length ? Math.round(sum('meanBytesPerCliResult') / valid.length) : 0,
    },
  }
}
const outFile = flag('out', defaultOut)
if (outFile) {
  writeFileSync(resolve(outFile), JSON.stringify(report, null, 2))
  console.log('Full JSON report written to', resolve(outFile))
}
console.log('\n=== SUMMARY ===')
console.log(JSON.stringify({
  model: report.model,
  runs,
  baselineModels: report.arms.baseline.modelsSeen,
  candidateModels: report.arms.candidate.modelsSeen,
  baseline: report.arms.baseline.summary,
  candidate: report.arms.candidate.summary,
}, null, 2))
