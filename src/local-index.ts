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
  private dir: string
  static open(dir: string) {
    mkdirSync(dir, { recursive: true })
    return new LocalIndex(new DatabaseSync(join(dir, 'index.sqlite')), dir)
  }
  constructor(db: DatabaseSync, dir: string) {
    this.db = db
    this.dir = dir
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
      Row | undefined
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
      if (!previous?.scope)
        throw new BoardError(
          'NOT_FOUND',
          'Search active=true and use the current event.id as claim',
          { claim: data.claim },
        )
      const current = this.owner(previous.scope)
      if (current?.id !== data.claim || current.owner !== agent)
        throw new BoardError(
          'STALE_CLAIM',
          'Check current.owner. Only that agent can retry with current.id as claim. If closed, claim again.',
          { claim: data.claim, current: current ?? null },
        )
      if ('to' in data && data.to === agent)
        throw new BoardError('INVALID', 'Cannot transfer to yourself')
      return previous.scope
    }
    if ('kind' in data) {
      const parent = data.replyTo && this.find(data.replyTo)
      if (data.replyTo && !parent)
        throw new BoardError(
          'NOT_FOUND',
          'Search for the parent and use its event.id as replyTo',
          { replyTo: data.replyTo },
        )
      return data.scope ?? (parent ? parent.scope : null)
    }
    const current = this.owner(data.scope)
    if (current)
      throw new BoardError(
        'CONFLICT',
        'Scope already claimed. Coordinate with current.owner via publish using replyTo=current.id or choose another scope.',
        { current },
      )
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

  read(input: unknown, agent: string) {
    const cursor = join(this.dir, agent + '.cursor')
    const { limit, peek } = inputs.read.parse(input)
    let hash = ''
    try {
      hash = readFileSync(cursor, 'utf8')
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
      writeFileSync(cursor + '.tmp', page.at(-1)!.hash)
      renameSync(cursor + '.tmp', cursor)
    }
    return { events: page.map(unpack), more: rows.length > limit }
  }

  search(input: unknown) {
    const { scope, agent, query, active, limit } = inputs.search.parse(input)
    const rows = this.db
      .prepare(
        `SELECT e.*, a.owner, a.id AS claimId
         FROM events e LEFT JOIN active a ON a.scope=e.scope
         WHERE ($scope IS NULL OR e.scope=$scope)
           AND ($agent IS NULL OR e.agent=$agent)
           AND ($active=0 OR a.id=e.id)
           AND ($query IS NULL OR instr(lower(e.scope),lower($query))
             OR instr(lower(json_extract(e.body,'$.data.text')),lower($query))
             OR instr(lower(json_extract(e.body,'$.data.verification')),lower($query)))
         ORDER BY seq DESC LIMIT $size`,
      )
      .all({
        $scope: scope ?? null,
        $agent: agent ?? null,
        $active: active ? 1 : 0,
        $query: query ?? null,
        $size: limit + 1,
      })
    return {
      events: rows.slice(0, limit).map((row) => ({
        ...unpack(row as Row),
        scope: row.scope,
        owner: row.owner,
        claimId: row.claimId,
      })),
      more: rows.length > limit,
    }
  }

  inspect(input: unknown) {
    const { id } = inputs.inspect.parse(input)
    const row = this.find(id)
    if (!row)
      throw new BoardError(
        'NOT_FOUND',
        'Search for the event and pass its UUID as id',
        { id },
      )
    // Each link points to an earlier event. Walk up to one root, then
    // follow indexed child links, including siblings of the selected event.
    const rows = this.db
      .prepare(
        `
      WITH RECURSIVE ancestors(id,link) AS (
        SELECT id,link FROM events WHERE id=?
        UNION ALL SELECT e.id,e.link FROM events e JOIN ancestors a ON e.id=a.link
      ), thread(id) AS (
        SELECT id FROM ancestors WHERE link IS NULL
        UNION ALL SELECT e.id FROM events e JOIN thread t ON e.link=t.id
      )
      SELECT e.* FROM thread t JOIN events e ON e.id=t.id WHERE e.id<>? ORDER BY seq
    `,
      )
      .all(id, id) as Row[]
    const describe = (r: Row) => ({
      ...unpack(r),
      parentId: r.link,
      scope: r.scope,
    })
    return {
      event: describe(row),
      related: rows.map(describe),
      current: row.scope ? (this.owner(row.scope) ?? null) : null,
    }
  }
}
