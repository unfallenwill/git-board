#!/usr/bin/env node
import { Command } from 'commander'
import { GitError } from 'simple-git'
import { z } from 'zod'
import { Board } from './board.ts'
import { BoardError, descriptions, inputs, type Action } from './protocol.ts'

// Normalize only caller input. Stored v1 records always use strict schemas.
function normalize(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const args: Record<string, unknown> = { ...input }
  if (typeof args.limit === 'string' && /^[1-9]\d{0,2}$/.test(args.limit))
    args.limit = Number(args.limit)
  for (const key of ['peek', 'active']) {
    if (args[key] === 'true' || args[key] === 'false')
      args[key] = args[key] === 'true'
    else if (args[key] === '1' || args[key] === 1) args[key] = true
    else if (args[key] === '0' || args[key] === 0) args[key] = false
  }
  if (typeof args.commit === 'string') args.commit = args.commit.toLowerCase()
  return args
}

async function invoke(action: Action, input: unknown) {
  const parsed = inputs[action].safeParse(normalize(input))
  if (!parsed.success) {
    const fields = new Map(Object.entries(inputs[action].shape))
    const errors = parsed.error.issues.flatMap((issue) => {
      if (issue.code === 'unrecognized_keys')
        return issue.keys.map((field) => ({
          field,
          issue: 'Unknown field',
          expected:
            field === 'id' && fields.has('claim')
              ? 'Use claim instead of id'
              : field === 'claim' && action === 'inspect'
                ? 'Use id (event UUID) instead of claim for inspect'
                : 'Remove this field',
        }))
      const field = issue.path.join('.') || '$'
      const missingReplyTo =
        field === 'replyTo' && (input as Record<string, unknown>).kind === 'reply'
      return [
        {
          field,
          issue: issue.message,
          expected: missingReplyTo
            ? 'Existing parent event.id UUID (required when kind="reply")'
            : fields.get(field)?.description ?? 'JSON object',
        },
      ]
    })
    return {
      ok: false,
      code: 'INVALID',
      message: 'Invalid arguments: correct the listed fields and retry.',
      hint: 'INVALID means bad argument shape (unlike INVALID_COMMIT, which means an unpushed or unknown code SHA). Run `<command> --help` for the schema.',
      errors,
    }
  }
  let board
  try {
    board = await Board.open()
    return await board.run(action, parsed.data)
  } catch (e) {
    if (e instanceof GitError)
      return {
        ok: false,
        code: 'GIT_ERROR',
        message: e.message,
        hint: 'Check origin connectivity and permissions. Retry identical writes with the original requestId.',
      }
    if (e instanceof BoardError)
      return { ok: false, code: e.code, message: e.message, ...e.details }
    return {
      ok: false,
      code: 'ERROR',
      message:
        e instanceof z.ZodError
          ? 'Invalid agent identity or stored event format. ' +
            e.issues[0].message
          : String(e),
      hint: 'Check BOARD_AGENT (1-80 ASCII letters/digits/._- starting with alphanumeric), git config board.agent, and that you are inside a git repository with an origin remote.',
    }
  } finally {
    board?.close()
  }
}

const program = new Command().name('gitboard')
program
  .command('mcp')
  .description('Start the stdio server')
  .action(async () => {
    if (process.env.BOARD_REPO) process.chdir(process.env.BOARD_REPO)
    const { serve } = await import('./mcp.ts')
    await serve(invoke)
  })
for (const action of Object.keys(inputs) as Action[]) {
  program
    .command(action)
    .description(descriptions[action])
    .argument('[json]', 'JSON parameters', '{}')
    .addHelpText(
      'after',
      JSON.stringify(z.toJSONSchema(inputs[action], { io: 'input' }), null, 2),
    )
    .action(async (json: string) => {
      let input: unknown
      try {
        input = JSON.parse(json)
      } catch (error) {
        console.log(
          JSON.stringify({
            ok: false,
            code: 'INVALID',
            message: 'Pass one valid JSON object with double-quoted keys.',
            hint: 'Example: publish \'{"kind":"question","text":"..."}\' (shell-quote JSON with single quotes).',
            errors: [
              { field: '$', issue: String(error), expected: 'JSON object' },
            ],
          }),
        )
        process.exitCode = 1
        return
      }
      const result = await invoke(action, input)
      console.log(JSON.stringify(result))
      if (!result.ok) process.exitCode = 1
    })
}
await program.parseAsync(
  process.argv.length === 2 ? [...process.argv, '--help'] : process.argv,
)
