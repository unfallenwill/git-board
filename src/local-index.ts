import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BoardError, inputs, type Event } from './protocol.ts'
type Row = {
  scope: string | null
  link: string | null
  seq: number
  hash: string
  body: string
}
function unpack(row: Row): Event & { hash: string } {
  return { ...JSON.parse(row.body), hash: row.hash }
}
type Owner = { scope: string; owner: string; id: string }

export class LocalIndex {
  private db: DatabaseSync
  private cursor: string
  static open(dir: string, agent: string) {
    mkdirSync(dir, { recursive: true })
    return new LocalIndex(
      new DatabaseSync(join(dir, 'index.sqlite')),
      join(dir, agent + '.cursor'),
    )
  }
  constructor(db: DatabaseSync, cursor: string) {
    this.db = db
    this.cursor = cursor
    this.db.exec(`
      PRAGMA busy_timeout=90000;
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY, hash TEXT UNIQUE, id TEXT UNIQUE,
        agent TEXT, scope TEXT, link TEXT, body TEXT);
      CREATE INDEX IF NOT EXISTS links ON events(link);
      CREATE TABLE IF NOT EXISTS active(scope TEXT PRIMARY KEY, owner TEXT, id TEXT UNIQUE);
    `)
  }

  close() {
    this.db.close()
  }

  event(id: string) {
    const row = this.find(id)
    return row ? unpack(row) : undefined
  }

  private find(id: string) {
    return this.db.prepare('SELECT * FROM events WHERE id=?').get(id) as
      | Row
      | undefined
  }

  private owner(scope: string) {
    const row = this.db
      .prepare('SELECT * FROM active WHERE scope=?')
      .get(scope) as Owner | undefined
    return row ? { ...row } : undefined
  }

  // Replay and local writes must enforce identical state transitions.
  validate(event: Event) {
    const { data, agent } = event
    if ('claim' in data) {
      const previous = this.find(data.claim)
      if (!previous?.scope) throw new BoardError('NOT_FOUND', 'Unknown claim')
      const current = this.owner(previous.scope)
      if (current?.id !== data.claim || current.owner !== agent)
        throw new BoardError(
          'STALE_CLAIM',
          'A current claim owned by this agent is required',
          { current },
        )
      if ('to' in data && data.to === agent)
        throw new BoardError('INVALID', 'Cannot transfer to yourself')
      return previous.scope
    }
    if ('kind' in data) {
      const parent = data.replyTo && this.find(data.replyTo)
      if (data.replyTo && !parent)
        throw new BoardError('NOT_FOUND', 'Unknown reply target')
      return data.scope ?? (parent ? parent.scope : null)
    }
    const current = this.owner(data.scope)
    if (current)
      throw new BoardError('CONFLICT', 'Scope already claimed', { current })
    return data.scope
  }

  append(hash: string, event: Event) {
    const { data, id, agent, action } = event
    const scope = this.validate(event)
    const link =
      'claim' in data ? data.claim : 'replyTo' in data ? data.replyTo : null
    this.db
      .prepare(
        'INSERT INTO events(hash,id,agent,scope,link,body) VALUES(?,?,?,?,?,?)',
      )
      .run(hash, id, agent, scope, link ?? null, JSON.stringify(event))
    if (action === 'publish') return
    this.db.prepare('DELETE FROM active WHERE scope=?').run(scope)
    const owner =
      action === 'claim' ? agent : 'to' in data ? data.to : undefined
    if (owner)
      this.db.prepare('INSERT INTO active VALUES(?,?,?)').run(scope, owner, id)
  }

  lastHash() {
    return this.db
      .prepare('SELECT hash FROM events ORDER BY seq DESC LIMIT 1')
      .get()?.hash as string | undefined
  }

  async transaction<T>(work: () => Promise<T>) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = await work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  read(input: unknown) {
    const { limit, peek } = inputs.read.parse(input)
    let hash = ''
    try {
      hash = readFileSync(this.cursor, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    const seq = hash
      ? this.db.prepare('SELECT seq FROM events WHERE hash=?').get(hash)?.seq
      : 0
    if (seq === undefined)
      throw new BoardError('CURSOR_MISSING', 'Cursor is outside board history')
    const rows = this.db
      .prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?')
      .all(seq, limit + 1) as Row[]
    const page = rows.slice(0, limit)
    if (!peek && page.length) {
      writeFileSync(this.cursor + '.tmp', page.at(-1)!.hash)
      renameSync(this.cursor + '.tmp', this.cursor)
    }
    return { events: page.map(unpack), more: rows.length > limit }
  }

  search(input: unknown) {
    const { scope, agent, query, active, limit } = inputs.search.parse(input)
    const rows = this.db
      .prepare(
        `SELECT e.*, a.owner FROM events e LEFT JOIN active a ON a.id=e.id
      WHERE (? IS NULL OR e.scope=?) AND (? IS NULL OR e.agent=?)
      AND instr(lower(e.body),lower(?)) AND (?=0 OR a.id IS NOT NULL)
      ORDER BY seq DESC LIMIT ?`,
      )
      .all(
        scope ?? null,
        scope ?? null,
        agent ?? null,
        agent ?? null,
        query ?? '',
        active ? 1 : 0,
        limit,
      )
    return {
      events: rows.map((row) => ({
        ...unpack(row as Row),
        scope: row.scope,
        owner: row.owner,
      })),
    }
  }

  inspect(input: unknown) {
    const { id } = inputs.inspect.parse(input)
    const row = this.find(id)
    if (!row) throw new BoardError('NOT_FOUND', 'Unknown event')
    const event = unpack(row)
    const related = this.db
      .prepare('SELECT * FROM events WHERE id=? OR link=? ORDER BY seq')
      .all(row.link, id) as Row[]
    const result = {
      event,
      related: related.map(unpack),
      current: row.scope ? (this.owner(row.scope) ?? null) : null,
    }
    return result
  }
}
