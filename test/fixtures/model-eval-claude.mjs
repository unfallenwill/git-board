#!/usr/bin/env node
// Scripted agent for test/model-eval.test.mjs: the ways a trial can end and the
// failures a wrapper audit cannot see. Commands run through a real shell. Model
// names follow the real stream: turns carry the model that answered, the init and
// result events the requested alias.
import { spawnSync } from 'node:child_process'
const emit = event => console.log(JSON.stringify(event))
const prompt = process.argv[process.argv.indexOf('-p') + 1]
const [, wrapper] = prompt.match(/Use the command (.+?\/gb) /)
emit({ type: 'system', subtype: 'init', model: 'fixture[1m]' })
const turn = (model, command, run) => {
  const id = Math.random().toString(36).slice(2)
  emit({ type: 'assistant', message: { model, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
  if (!run) return
  emit({ type: 'user', message: { content: [{
    type: 'tool_result', tool_use_id: id, is_error: run.status !== 0, content: run.stdout + run.stderr,
  }] } })
  return run
}
const sh = command => turn('fixture', command, spawnSync('sh', ['-c', command], { encoding: 'utf8' }))
const board = (op, data) => JSON.parse(sh(`${wrapper} ${op} '${JSON.stringify(data)}'`).stdout)
if (prompt.includes('src/auth.ts')) {
  sh(`${wrapper} list`)
  // The apostrophe ends the JSON argument: the wrapper is never started.
  sh(`${wrapper} publish '{"kind":"finding","text":"it's here"}'`)
  sh(`cat ${wrapper}`)
  const { events } = board('search', { active: true })
  board('publish', { kind: 'finding', text: 'bob ' + events[0].id })
}
// A result event that is never answered leaves a tool call without a result.
turn('fixture', 'true', prompt.includes('Friday') ? undefined : { status: 0, stdout: '', stderr: '' })
// The model that answers changes between two turns.
if (prompt.includes('docs/parser.md')) turn('fixture-mini', 'true', { status: 0, stdout: '', stderr: '' })
const stuck = prompt.includes('dark mode')
emit({ type: 'result', subtype: stuck ? 'error_max_turns' : 'success', is_error: stuck,
  modelUsage: { 'fixture[1m]': { inputTokens: 1 } } })
