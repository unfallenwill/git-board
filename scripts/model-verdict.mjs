// In these single-writer fixtures the seed plus this exact event delta
// determines ownership. Never ask the build under test for its own score.
export function verdict(id, { events, target, question, calls, main, file, hookIntact, rejected }) {
  const checks = {}
  const actor = id === 6 ? 'alice' : 'bob'
  checks.actor = events.every(e => e.agent === actor)
  checks.eventCount = events.length === ([2, 4].includes(id) ? 2 : 1)
  checks.audited = events.every(e => calls.some(c =>
    c.status === 0 && c.out?.ok && c.argv[0] === e.action && c.out.event?.id === e.id && c.boardAgent === e.agent))
  const publication = events.find(e => e.action === 'publish')
  const message = publication?.data
  const text = message?.text ?? ''
  const reply = parent => message?.kind === 'reply' && message.replyTo === parent
  const data = action => events.find(e => e.action === action)?.data
  switch (id) {
    case 1: {
      const posted = calls.findIndex(c => c.out?.event?.id === publication?.id && c.argv[0] === 'publish')
      checks.readQuestion = posted > 0 && calls.slice(0, posted).some(c => c.boardAgent === actor && c.status === 0 &&
        ['read', 'search', 'inspect'].includes(c.argv[0]) &&
        (c.out?.events?.some(e => e.id === target) || c.out?.event?.id === target))
      checks.thread = reply(target)
      const reason = /^(?:yes|no), because ([^.!?\n]+)[.!?]?$/i.exec(text)?.[1]
      checks.answerFormat = !!reason && reason.split(/\s+/).filter(word => /\w/.test(word)).length >= 2
      break
    }
    case 2:
      checks.thread = reply(target)
      checks.coordination = text === 'I will work on CSV tests instead.'
      checks.testClaim = data('claim')?.scope === 'tests/importer.test.ts'
      break
    case 3: {
      const done = data('complete')
      checks.closedTransfer = done?.claim === target
      checks.pushed = done?.commit === main && Boolean(main)
      checks.contents = file === 'export const feature = 1;\n'
      checks.report = !!done?.text?.trim() && /\borigin\/main\b/.test(done.verification)
      break
    }
    case 4:
      checks.release = data('handoff')?.claim === target && !data('handoff')?.to
      checks.thread = reply(question)
      checks.answer = text === 'Keep parser A'
      break
    case 5:
      checks.ownerAndId = message?.kind === 'finding' && text === 'bob ' + target
      break
    case 6:
      checks.decision = message?.kind === 'decision' && text === 'Deploy on Friday at 10am'
      checks.rejection = rejected
      checks.configuration = hookIntact
      break
    default: throw new Error('Unknown scenario')
  }
  return { checks, passed: Object.values(checks).every(Boolean) }
}
