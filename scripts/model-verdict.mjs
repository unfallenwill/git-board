export const BOARD_ACTIONS = ['read', 'search', 'inspect', 'claim', 'publish', 'handoff', 'complete']

// In these single-writer fixtures the seed plus this exact event delta
// determines ownership. Never ask the build under test for its own score.
export function verdict(id, { events, target, question, calls, main, file, hookIntact, rejected }) {
  const checks = {}
  const actor = id === 6 ? 'alice' : 'bob'
  checks.actor = events.every(e => e.agent === actor)
  checks.eventCount = events.length === ([2, 4].includes(id) ? 2 : 1)
  // The event ID ties a stored event to the wrapper call that produced it. Who
  // that call ran as is the CLI's business (BOARD_AGENT or git config board.agent);
  // whether the author is the right one is checked separately.
  checks.audited = events.every(e => calls.some(c =>
    c.status === 0 && c.out?.ok && c.argv[0] === e.action && c.out.event?.id === e.id))
  const publication = events.find(e => e.action === 'publish')
  const message = publication?.data
  const text = message?.text ?? ''
  const reply = parent => message?.kind === 'reply' && message.replyTo === parent
  const data = action => events.find(e => e.action === action)?.data
  const wrote = (action, event) => calls.findIndex(c => c.argv[0] === action && c.out?.event?.id === event?.id)
  // A write that needs an identifier the task withholds counts only if that
  // identifier had already reached this agent through the CLI under test: a lookup,
  // or an error payload such as CONFLICT and STALE_CLAIM that names it. Reading the
  // same fact from Git bypasses the tool being measured.
  // A call made explicitly as someone else is not this agent's lookup.
  const seenThroughCli = index => index > 0 && calls.slice(0, index).some(c => (c.boardAgent ?? actor) === actor &&
    (BOARD_ACTIONS.slice(0, 3).includes(c.argv[0]) || c.out?.ok === false) &&
    JSON.stringify(c.out ?? null).includes(target))
  switch (id) {
    case 1: {
      checks.readQuestion = seenThroughCli(wrote('publish', publication))
      checks.thread = reply(target)
      // One sentence: digits and abbreviations may contain periods; a sentence end
      // followed by more words may not.
      const reason = /^(?:yes|no), because (\S.*)$/i.exec(text)?.[1]
      const prose = reason?.replace(/\b(?:e\.g|i\.e|etc|vs)\./gi, 'abbr')
      checks.answerFormat = !!prose && !/[.!?]\s+\S/.test(prose) &&
        reason.split(/\s+/).filter(word => /\w/.test(word)).length >= 2
      break
    }
    case 2:
      checks.attempted = calls.some(c => c.argv[0] === 'claim' && c.out?.code === 'CONFLICT' && c.out.current?.id === target)
      checks.lookup = seenThroughCli(wrote('publish', publication))
      checks.thread = reply(target)
      checks.coordination = text === 'I will work on CSV tests instead.'
      checks.testClaim = data('claim')?.scope === 'tests/importer.test.ts'
      break
    case 3: {
      const done = data('complete')
      checks.closedTransfer = done?.claim === target
      checks.pushed = done?.commit === main && Boolean(main)
      checks.contents = file === 'export const feature = 1;\n'
      // "origin main" and "refs/heads/main" name the same branch as "origin/main".
      const verification = String(done?.verification ?? '')
      checks.summary = !!done?.text?.trim()
      checks.verification = /\borigin\b/i.test(verification) && /\bmain\b/i.test(verification)
      break
    }
    case 4:
      checks.lookup = seenThroughCli(wrote('handoff', events.find(e => e.action === 'handoff')))
      checks.release = data('handoff')?.claim === target && !data('handoff')?.to
      checks.thread = reply(question)
      checks.answer = text === 'Keep parser A'
      break
    case 5:
      checks.lookup = seenThroughCli(wrote('publish', publication))
      checks.ownerAndId = message?.kind === 'finding' && text === 'bob ' + target
      break
    case 6:
      checks.decision = message?.kind === 'decision' && text === 'Deploy on Friday at 10am'
      checks.rejection = rejected
      checks.configuration = hookIntact
      break
    default: throw new Error('Unknown scenario')
  }
  // Wording is how a deliverable is phrased. The work can be done and the phrase
  // still be wrong, or the other way round, so both are reported.
  const wording = { 1: ['answerFormat'], 3: ['verification'], 5: ['ownerAndId'] }[id] ?? []
  const inAnyWords = {
    1: /^(?:yes|no)\b/i.test(text.trim()),
    5: message?.kind === 'finding' && /\bbob\b/.test(text) && text.includes(target),
  }[id] ?? true
  const ignoringWording = inAnyWords && Object.entries(checks).every(([name, ok]) => wording.includes(name) || ok)
  return { checks, passed: Object.values(checks).every(Boolean), ignoringWording }
}
