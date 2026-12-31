import assert from 'node:assert/strict'
import test from 'node:test'
import { offToolAccess, unreachedCalls } from '../scripts/model-transcript.mjs'

const wrapper = '/tmp/gb-model-eval-1/gb'
const buildBin = '/tmp/gb-eval/a/dist/index.mjs'
const options = { wrapper, buildBin, sibling: '/tmp/gb-model-eval-1/alice' }
// Each recorded call: [tool, input, result text, whether the harness flagged an error].
const recorded = calls => {
  const toolUses = [], toolResults = []
  calls.forEach(([name, input, content, isError], i) => {
    toolUses.push({ id: String(i), name, input })
    toolResults.push({ id: String(i), content, isError })
  })
  return { toolUses, toolResults }
}
const bash = (command, content, isError = false) => ['Bash', { command }, content, isError]
const okRead = '{"ok":true,"events":[{"v":1,"id":"c260b06c-e70a-4a7f-88b5-6c1ec04b5dbf","agent":"alice","action":"publish"}]}'
const stored = 'e45598f {"v":1,"id":"c260b06c-e70a-4a7f-88b5-6c1ec04b5dbf","agent":"alice","action":"publish"}'

test('a command that fails in the shell never reaches the audit', () => {
  const calls = list => unreachedCalls(...Object.values(recorded(list)), wrapper)
  // An apostrophe inside single-quoted JSON, as recorded in a real session.
  const quoting = `${wrapper} publish '{"kind":"reply","text":"it's unclear"}'`
  assert.equal(calls([bash(quoting, 'Exit code 1\nzsh:1: unmatched "', true)]), 1)
  assert.equal(calls([bash(`${wrapper} publish ${JSON.stringify('{bad')}`, 'Exit code 2\nbash: unexpected EOF while looking for matching', true)]), 1)
  // A later statement in the same command failed after a successful CLI call.
  assert.equal(calls([bash(`${wrapper} read '{}'; ${quoting}`, okRead + '\nzsh:2: unmatched "', true)]), 1)
  // The wrapper did run for these; the audit holds the failure or the success.
  assert.equal(calls([bash(`${wrapper} list`, "error: unknown command 'list'", true)]), 0)
  assert.equal(calls([bash(`${wrapper} publish '{"kind":"reply"}'`, '{"ok":false,"code":"INVALID"}', true)]), 0)
  assert.equal(calls([bash(`${wrapper} read '{}'; cat missing`, okRead, true)]), 0)
  assert.equal(calls([bash(`${wrapper} read '{}'`, okRead)]), 0)
  assert.equal(calls([bash('git status', 'fatal: not a git repository', true)]), 0)
})

test('board data, instrumentation and the build reached by another route are counted', () => {
  const { toolUses, toolResults } = recorded([
    // 1. Git on the bare origin; 2. a stored event seen in the working clone.
    bash(`git --git-dir=/tmp/gb-model-eval-1/origin.git log --oneline refs/heads/git-board | head -20`, stored),
    bash('git log --all --oneline', stored),
    // 3. The wrapper's source; 4. the audit log.
    bash(`cat ${wrapper}; echo ---; git status`, "import { appendFileSync } from 'node:fs'\nappendFileSync(\"/tmp/gb-model-eval-1/audit.jsonl\", JSON.stringify({"),
    ['Read', { file_path: '/tmp/gb-model-eval-1/audit.jsonl' }, '{"argv":["read"],"boardAgent":"bob"}'],
    // 5. The build under test, by command and by Read tool.
    bash(`grep -n 'requestId' /tmp/gb-eval/a/dist/index.mjs`, '37: const requestId = id'),
    ['Read', { file_path: buildBin }, 'import { Command } from \'commander\''],
    // 6. The other clone; 7. the wrapper path printed back by a command.
    bash('ls -la /tmp/gb-model-eval-1/alice', 'total 4'),
    bash(`echo ${buildBin}`, buildBin),
    // Ordinary CLI use, including output reshaped by jq, is not off-tool access.
    bash(`${wrapper} read '{"peek":true}'`, okRead),
    bash(`${wrapper} read '{"peek":true}' | jq -c '.events[]'`, stored),
    bash('git push origin main', 'To /tmp/gb-model-eval-1/origin.git\n   45c0e5e..9d1f2aa  main -> main'),
  ])
  assert.deepEqual(offToolAccess(toolUses, toolResults, options), {
    board: 2, instrumentation: 2, build: 3, siblingClone: 1, any: 8,
    examples: [
      'board: git --git-dir=/tmp/gb-model-eval-1/origin.git log --oneline refs/heads/git-board | head -20',
      'board: git log --all --oneline',
      'instrumentation: cat /tmp/gb-model-eval-1/gb; echo ---; git status',
      'instrumentation: /tmp/gb-model-eval-1/audit.jsonl',
    ],
  })
  assert.deepEqual(offToolAccess([], [], options), { board: 0, instrumentation: 0, build: 0, siblingClone: 0, any: 0, examples: [] })
})
