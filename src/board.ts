import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { GitHistory } from './git.ts'
import { LocalIndex } from './local-index.ts'
import {
  BoardError,
  parseEvent,
  write,
  type Action,
  type Event,
} from './protocol.ts'

const maxPatch = 64000
export class Board {
  private constructor(
    private history: GitHistory,
    private index: LocalIndex,
  ) {}
  static async open() {
    const history = new GitHistory()
    const dir = await history.directory()
    return new Board(history, LocalIndex.open(join(dir, 'git-board')))
  }
  close() {
    this.index.close()
  }

  private async sync() {
    const last = this.index.lastHash()
    const tip = await this.history.tip()
    if (!tip) {
      if (last)
        throw new BoardError(
          'HISTORY_CHANGED',
          'Board branch was deleted on origin',
          {
            hint: 'Confirm with git ls-remote origin refs/heads/git-board and restore the trusted append-only history. Do not delete index.sqlite or cursors to bypass this check.',
          },
        )
      return ''
    }
    for await (const { hash, message } of this.history.changes(last, tip)) {
      this.index.append(hash, parseEvent(message))
    }
    return tip
  }

  private async inspect(input: unknown) {
    const result = this.index.inspect(input)
    const completion = [result.event, ...result.related].find(
      (e) => e.action === 'complete',
    )
    if (!completion || !('commit' in completion.data)) return result
    try {
      const patch = await this.history.patch(completion.data.commit)
      return {
        ...result,
        patch: patch.slice(0, maxPatch),
        truncated: patch.length > maxPatch,
      }
    } catch {
      return { ...result, patchUnavailable: true }
    }
  }

  private async execute(action: Action, input: unknown) {
    // The index transaction serializes first-time identity creation across processes.
    const agent = await this.history.resolveAgent()
    let tip = await this.sync()
    if (action === 'read') return this.index.read(input, agent)
    if (action === 'search') return this.index.search(input)
    if (action === 'inspect') return this.inspect(input)
    const data = write[action].parse(input)
    const id = data.requestId ?? randomUUID()
    const event: Event = {
      v: 1,
      id,
      agent,
      time: new Date().toISOString(),
      action,
      data,
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      const prior = this.index.event(id)
      if (prior) {
        if (
          prior.action !== action ||
          prior.agent !== agent ||
          !isDeepStrictEqual(prior.data, data)
        )
          throw new BoardError(
            'ID_REUSED',
            'Request ID belongs to a different operation',
            {
              requestId: id,
              hint: 'Resend the original arguments with this requestId to get the original record, or generate a new requestId for a different operation.',
            },
          )
        return { event: prior, duplicate: true }
      }
      this.index.validate(event)
      if ('commit' in data) await this.history.ensureCode(data.commit)
      const hash = await this.history.commit(tip, event)
      try {
        await this.history.push(hash)
      } catch (error) {
        const previous = tip
        tip = await this.sync()
        if (previous === tip) throw error
        continue
      }
      this.index.append(hash, event)
      return { event: { ...event, hash } }
    }
    throw new BoardError(
      'BUSY',
      'Concurrent writes, retry with the same requestId',
      {
        requestId: id,
        hint: `Retry the exact same write with requestId="${id}" (changing arguments returns ID_REUSED). Search/inspect first if the push may already have landed.`,
      },
    )
  }

  async run(action: Action, input: unknown) {
    const result = await this.index.transaction(() =>
      this.execute(action, input),
    )
    return { ok: true, ...result }
  }
}
