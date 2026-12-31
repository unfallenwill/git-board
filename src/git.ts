import { randomUUID } from 'node:crypto'
import { devNull } from 'node:os'
import { simpleGit } from 'simple-git'
import { BoardError, identity, type Event } from './protocol.ts'

function gitEnvironment() {
  const env = { ...process.env }
  for (const key of [
    'EDITOR',
    'VISUAL',
    'PAGER',
    'GIT_PAGER',
    'GIT_EDITOR',
    'GIT_SEQUENCE_EDITOR',
  ])
    delete env[key]
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' }
}

const branch = 'refs/heads/git-board'
const local = 'refs/git-board/tip'
const fetchOptions = ['--no-tags', '--no-write-fetch-head', '--refmap=']

export class GitHistory {
  private git = simpleGit({
    config: ['push.followTags=false'],
    timeout: { block: 60000 },
  }).env(gitEnvironment())

  directory() {
    return this.git.revparse(['--path-format=absolute', '--git-common-dir'])
  }

  async resolveAgent() {
    const name =
      process.env.BOARD_AGENT ||
      (await this.git.getConfig('board.agent', 'local')).value
    const agent = name ? identity.parse(name) : randomUUID()
    if (!name) await this.git.addConfig('board.agent', agent, false, 'local')
    this.git
      .env('GIT_AUTHOR_NAME', agent)
      .env('GIT_COMMITTER_NAME', agent)
      .env('GIT_AUTHOR_EMAIL', 'board@localhost')
      .env('GIT_COMMITTER_EMAIL', 'board@localhost')
    return agent
  }

  // An empty tree is zero bytes. Avoid mktree reading the transport's stdin.
  private async emptyTree() {
    return (
      await this.git.raw(['hash-object', '-t', 'tree', '-w', devNull])
    ).trim()
  }

  async tip() {
    if (!(await this.git.listRemote(['--heads', 'origin', branch])).trim())
      return ''
    await this.git.fetch([
      ...fetchOptions,
      'origin',
      '+' + branch + ':' + local,
    ])
    return this.git.revparse([local])
  }

  async *changes(last: string | undefined, tip: string) {
    if (tip === last) return
    const tree = await this.emptyTree()
    const range = last ? last + '..' + tip : tip
    const hashes = (await this.git.raw(['rev-list', '--reverse', range]))
      .trim()
      .split('\n')
      .filter(Boolean)
    let parent = last ?? ''
    // Bound memory during a full rebuild. Preserve exact parent order.
    for (let i = 0; i < hashes.length; i += 128) {
      const log = await this.git.raw([
        'log',
        '--no-walk=unsorted',
        '-z',
        '--format=%H %T %P%n%B',
        ...hashes.slice(i, i + 128),
        '--',
      ])
      for (const record of log.split('\0').filter(Boolean)) {
        const split = record.indexOf('\n')
        const [hash, actualTree, ...parents] = record
          .slice(0, split)
          .trim()
          .split(' ')
        if (actualTree !== tree || parents.join(' ') !== parent)
          throw new BoardError(
            'HISTORY_CHANGED',
            'Expected linear, append-only empty-tree commits',
            {
              hint: 'Board history on origin was rewritten or mixed with code commits. Inspect origin refs/heads/git-board and restore a linear append-only empty-tree chain. Do not delete index.sqlite or cursors to bypass this check.',
            },
          )
        yield { hash, message: record.slice(split + 1) }
        parent = hash
      }
    }
    if (parent !== tip)
      throw new BoardError('HISTORY_CHANGED', 'Board history diverged', {
        hint: 'Origin refs/heads/git-board does not extend your synced history. Restore the trusted remote history before retrying. Do not force-push, and do not delete index.sqlite or cursors to bypass this check.',
      })
  }

  async commit(tip: string, event: Event) {
    return (
      await this.git.raw([
        'commit-tree',
        await this.emptyTree(),
        ...(tip ? ['-p', tip] : []),
        '-m',
        JSON.stringify(event),
      ])
    ).trim()
  }

  async push(hash: string) {
    await this.git.push('origin', hash + ':' + branch)
  }

  async ensureCode(sha: string) {
    await this.git.fetch([
      ...fetchOptions,
      '--prune',
      'origin',
      '+refs/heads/*:refs/git-board/code/*',
      '^' + branch,
    ])
    const type = await this.git.raw(['cat-file', '-t', sha]).catch(() => null)
    if (
      type?.trim() !== 'commit' ||
      !(
        await this.git.raw([
          'for-each-ref',
          '--contains=' + sha,
          '--format=%(refname)',
          'refs/git-board/code/',
        ])
      ).trim()
    )
      throw new BoardError(
        'INVALID_COMMIT',
        'Expected a code commit reachable from an origin code branch',
        {
          commit: sha,
          hint: 'Commit your code on a code branch, push it to origin (git push origin <branch>), and pass the full 40-char SHA from git rev-parse HEAD (not event.hash).',
        },
      )
  }

  async patch(sha: string) {
    try {
      await this.git.raw(['cat-file', '-e', sha + '^{commit}'])
    } catch {
      await this.ensureCode(sha)
    }
    return this.git.show([
      '--no-ext-diff',
      '--no-textconv',
      '--format=',
      sha,
      '--',
    ])
  }
}
