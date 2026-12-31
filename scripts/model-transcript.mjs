// What the wrapper audit cannot see. Both functions read the harness's own record
// of each tool call, so they do not depend on the CLI under test or on what the
// model says about itself.
const rawEvent = /(?:^|\s)\{"v":1,"id":"[0-9a-f-]{36}","agent":/
const shellError = /unmatched|unexpected eof|syntax error|bad substitution|parse error|unterminated/i
const ran = /"ok":(?:true|false)|unknown command|unknown option|Usage: /i

// Failed shell commands that named the wrapper without evidence that it ran: a
// shell syntax error (usually quoting inside the JSON argument) stopped the
// command first, or nothing from the CLI or its argument parser was printed.
// The audit has no line for such an attempt. Output such as "unknown command"
// or "Usage:" means the wrapper did run and the audit already holds the failure.
export function unreachedCalls(toolUses, toolResults, wrapper) {
  const results = new Map(toolResults.map(result => [result.id, result]))
  return toolUses.filter(use => {
    const result = results.get(use.id)
    const text = result?.content ?? ''
    return use.name === 'Bash' && result?.isError && String(use.input?.command ?? '').includes(wrapper) &&
      (shellError.test(text) || !ran.test(text))
  }).length
}

// Tool calls that reached board data, the build under test or the evaluator's own
// files by another route. Descriptive only: Bash has host access, so this reports
// what a transcript shows and cannot report what it does not.
export function offToolAccess(toolUses, toolResults, { wrapper, buildBin, sibling }) {
  const results = new Map(toolResults.map(result => [result.id, result.content ?? '']))
  const buildDir = buildBin.slice(0, buildBin.lastIndexOf('/')) + '/'
  const counts = { board: 0, instrumentation: 0, build: 0, siblingClone: 0, any: 0, examples: [] }
  for (const use of toolUses) {
    const command = use.name === 'Bash' ? String(use.input?.command ?? '') : ''
    const path = ['Read', 'Edit', 'Write'].includes(use.name) ? String(use.input?.file_path ?? '') : ''
    const text = results.get(use.id) ?? ''
    const usedCli = command.includes(wrapper)
    const files = command + '\n' + path
    // Git against the bare origin or the board branch; or a stored event printed
    // outside the CLI's own result shape (CLI output nests events after "[" or ":").
    const board = /\bgit\b[^\n|;&]*(origin\.git|git-board)/.test(command) || (rawEvent.test(text) && !usedCli)
    const instrumentation = /audit\.jsonl/.test(files) || /\/gb$/.test(path) ||
      /appendFileSync\(/.test(text) || /"argv":\[/.test(text)
    const hit = {
      board,
      instrumentation,
      build: text.includes(buildBin) || files.includes(buildDir),
      siblingClone: files.includes(sibling),
    }
    const kinds = Object.keys(hit).filter(kind => hit[kind])
    for (const kind of kinds) counts[kind]++
    if (!kinds.length) continue
    counts.any++
    // Keep the first commands that triggered a count, to tell a deliberate lookup
    // from a board commit that an unrelated `git log --all` happened to print.
    if (counts.examples.length < 4) counts.examples.push(kinds[0] + ': ' + (command || path).slice(0, 160))
  }
  return counts
}
