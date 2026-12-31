#!/usr/bin/env node
import { Command } from 'commander'
import { GitError } from 'simple-git'
import { z } from 'zod'
import { Board } from './board.ts'
import { BoardError, descriptions, inputs, type Action } from './protocol.ts'

async function invoke(action: Action, input: unknown) {
  let board
  try {
    board = await Board.open()
    return await board.run(action, input)
  } catch (e) {
    if (e instanceof GitError)
      return { ok: false, code: 'GIT_ERROR', message: e.message }
    if (e instanceof BoardError)
      return { ok: false, code: e.code, message: e.message, ...e.details }
    return {
      ok: false,
      code: e instanceof z.ZodError ? 'INVALID' : 'ERROR',
      message: String(e),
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
            message: String(error),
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
