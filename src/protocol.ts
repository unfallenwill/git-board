import { z } from 'zod'

export const identity = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/)
  .describe('Agent name or clone UUID, case-sensitive.')
const scope = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe(
    'Exact case-sensitive scope after trimming. No prefix or glob matching.',
  )
const text = z
  .string()
  .trim()
  .min(1)
  .max(16000)
  .describe('Message, work summary or handoff instructions. Never executed.')
const id = z
  .uuid()
  .describe('Board event UUID (event.id), never the Git event.hash.')
const limit = z
  .number()
  .int()
  .min(1)
  .max(100)
  .default(20)
  .describe('Maximum events per page (1–100, default 20).')
const ref = {
  claim: id.describe(
    'Current claim or transfer event UUID from search(active=true), not the original ID after transfer.',
  ),
}
const requestId = id
  .optional()
  .describe('Reuse this UUID when retrying an identical write')
export const write = {
  claim: z.strictObject({ scope, text, requestId }),
  publish: z
    .strictObject({
      kind: z
        .enum(['question', 'finding', 'proposal', 'decision', 'reply'])
        .describe('Message type. Use reply with replyTo to join a thread.'),
      text,
      replyTo: id
        .optional()
        .describe(
          'Parent event.id UUID. Required for reply. Omit for a new thread.',
        ),
      scope: scope
        .optional()
        .describe(
          'Optional exact scope label. A reply without scope inherits its parent scope.',
        ),
      requestId,
    })
    .refine((v) => v.kind !== 'reply' || !!v.replyTo, {
      path: ['replyTo'],
      message: 'kind="reply" requires replyTo',
    }),
  handoff: z.strictObject({
    ...ref,
    to: identity
      .optional()
      .describe('Recipient agent name or UUID. Omit to release the scope.'),
    text,
    requestId,
  }),
  complete: z.strictObject({
    ...ref,
    commit: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .describe(
        'Full code commit SHA (40 or 64 hex digits) pushed to an origin code branch, never event.hash.',
      ),
    text,
    verification: text.describe(
      'Actual checks and outcomes. Report only, never executed.',
    ),
    requestId,
  }),
}
export const inputs = {
  read: z.strictObject({
    limit,
    peek: z
      .boolean()
      .default(false)
      .describe('True previews without advancing your read cursor.'),
  }),
  search: z.strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe(
        'Substring in message text, effective scope or verification (ASCII case-insensitive).',
      ),
    scope: scope
      .optional()
      .describe(
        'Exact effective scope to match, including scopes inherited by replies (case-sensitive).',
      ),
    agent: identity
      .optional()
      .describe(
        'Filter by event author, who may differ from the current owner.',
      ),
    active: z
      .boolean()
      .optional()
      .describe(
        'True returns only current claim and transfer records. False includes history.',
      ),
    limit,
  }),
  inspect: z.strictObject({
    id: id.describe(
      'Any board event UUID (event.id from read/search/write results). Never a commit SHA.',
    ),
  }),
  ...write,
}
export type Action = keyof typeof inputs
export const descriptions: Record<Action, string> = {
  read: 'Read new events oldest first. Advances your local cursor unless peek is true.',
  search:
    'Search newest events with effective scope, current owner and claimId. Use active=true for live claims. Narrow filters if more=true.',
  inspect:
    'Follow any event UUID to its entire thread or claim chain, parent IDs, current scope ownership and any completion patch.',
  claim:
    'Acquire an exclusive exact scope (no prefix locking). Save event.id for handoff or complete. Conflicts return current owner.',
  publish:
    'Post a question, finding, proposal or decision. Reply with kind=reply and replyTo set to the returned event.id.',
  handoff:
    'Transfer your current claim by its event ID to another agent, using the returned event.id as their next claim UUID. Omit "to" to release.',
  complete:
    'Close your current claim by event ID with a code commit already pushed to origin and verification report.',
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
    throw new BoardError(
      'HISTORY_CHANGED',
      'Stored event has mismatched id and requestId; inspect board branch integrity',
      { id: raw.id },
    )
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
