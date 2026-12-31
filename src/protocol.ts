import { z } from 'zod'

export const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/)
const scope = z.string().trim().min(1).max(256)
const text = z.string().trim().min(1).max(16000)
const id = z.uuid()
const limit = z.number().int().min(1).max(100).default(20)
const ref = { claim: id }
const requestId = id
  .optional()
  .describe('Reuse this UUID when retrying an identical write')
export const write = {
  claim: z.strictObject({ scope, text, requestId }),
  publish: z
    .strictObject({
      kind: z.enum(['question', 'finding', 'proposal', 'decision', 'reply']),
      text,
      replyTo: id.optional(),
      scope: scope.optional(),
      requestId,
    })
    .refine((v) => v.kind !== 'reply' || !!v.replyTo, 'reply requires replyTo'),
  handoff: z.strictObject({ ...ref, to: identity.optional(), text, requestId }),
  complete: z.strictObject({
    ...ref,
    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    text,
    verification: text,
    requestId,
  }),
}
export const inputs = {
  read: z.strictObject({ limit, peek: z.boolean().default(false) }),
  search: z.strictObject({
    query: z.string().trim().min(1).max(256).optional(),
    scope: scope.optional(),
    agent: identity.optional(),
    active: z.boolean().optional(),
    limit,
  }),
  inspect: z.strictObject({ id }),
  ...write,
}
export type Action = keyof typeof inputs
export const descriptions: Record<Action, string> = {
  read: 'Read new events oldest first. Advances your local cursor unless peek is true.',
  search:
    'Search newest events by substring, scope or author. active=true lists current claim records.',
  inspect:
    'Look up an event, direct links, current ownership and completion patch.',
  claim: 'Acquire an exact scope. Returns the current owner on conflict.',
  publish: 'Post a question, finding, proposal, decision or threaded reply.',
  handoff:
    'Transfer your current claim by its event ID to another agent, or omit to to release.',
  complete:
    'Close your current claim by event ID with a pushed code commit and verification report.',
}
export const envelope = z.strictObject({
  v: z.literal(1),
  id,
  agent: identity,
  time: z.iso.datetime(),
  action: z.enum(['claim', 'publish', 'handoff', 'complete']),
  data: z.unknown(),
})
export type Data = z.infer<(typeof write)[keyof typeof write]>
export type Event = Omit<z.infer<typeof envelope>, 'data'> & { data: Data }
export function parseEvent(message: string): Event {
  const raw = envelope.parse(JSON.parse(message))
  const data = write[raw.action].parse(raw.data)
  if (data.requestId && data.requestId !== raw.id)
    throw new BoardError('INVALID', 'Mismatched request ID')
  return { ...raw, data }
}

export class BoardError extends Error {
  code: string
  details: object
  constructor(code: string, message: string, details: object = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}
