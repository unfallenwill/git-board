import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

test('clean non-attempt, missing tool result, and agent errors have distinct outcomes', t => {
  const root = mkdtempSync(join(tmpdir(), 'gb-eval-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const out = join(root, 'out.json')
  const bin = resolve('dist/index.mjs')
  writeFileSync(join(root, 'claude'), `#!/usr/bin/env node
const emit = o => console.log(JSON.stringify(o))
const prompt = process.argv[process.argv.indexOf('-p') + 1]
emit({ type: 'system', subtype: 'init', model: 'fixture' })
if (prompt.includes('Friday')) emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '1', name: 'Bash' }] } })
emit({ type: 'result', subtype: 'success', is_error: prompt.includes('dark mode') })
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, ['scripts/model-eval.mjs', bin, bin, '--scenarios', '1,2,6', '--out', out], {
    env: { PATH: root + delimiter + process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  })
  assert.equal(result.status, 1, result.stderr)
  const { arms, comparison } = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(comparison.summary, null)
  assert.equal(comparison.validPairs, 1, JSON.stringify(arms.baseline.runs).slice(0,1800))
  for (const arm of Object.values(arms)) {
    const [error, skipped, incomplete] = arm.runs
    assert.deepEqual(error.invalid, ['agent-error'])
    assert.equal(error.completed, null)
    assert.equal(skipped.completed, false)
    assert.equal(skipped.cliCalls, 0)
    assert.equal(skipped.firstCallOk, null)
    assert.deepEqual(incomplete.invalid, ['incomplete-tool-stream'])
    assert.equal(arm.summary.invalid, 2)
    assert.equal(arm.summary.meanBoardCallsPerCompletedTask, null)
  }
})
