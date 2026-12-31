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
function previousAction(row: Row) {
  return (JSON.parse(row.body) as Event).action
}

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
          previous
            ? `Event ${data.claim} is a ${previousAction(previous)} event, not a claim or handoff`
            : 'Unknown claim event ID',
          {
            claim: data.claim,
            hint: 'Call search {"active":true} (or inspect this ID to see its chain) and pass a current claim/handoff event.id as claim.',
          },
        )
      const current = this.owner(previous.scope)
      if (current?.id !== data.claim || current.owner !== agent)
        throw new BoardError(
          'STALE_CLAIM',
          current
            ? 'This claim ID is no longer current, or is owned by another agent'
            : 'This scope is no longer claimed (released, completed, or superseded)',
          {
            claim: data.claim,
            current: current ?? null,
            hint: !current
              ? 'Call claim with {scope, text} to acquire the scope again, then use the new event.id.'
              : current.owner === agent
                ? `You still own this scope under a newer event ID. Retry with claim="${current.id}".`
                : `Only current.owner (${current.owner}) may operate on this scope with claim="${current.id}". Ask them to handoff to you, or claim another scope.`,
          },
        )
      if ('to' in data && data.to === agent)
        throw new BoardError('INVALID', 'Cannot handoff to yourself', {
          errors: [
            {
              field: 'to',
              issue: `Recipient "${agent}" equals your current identity`,
              expected: 'Another agent name/UUID, or omit "to" to release',
            },
          ],
          hint: 'Use handoff without "to" to release the scope so anyone can claim it.',
        })
      return previous.scope
    }
    if ('kind' in data) {
      const parent = data.replyTo && this.find(data.replyTo)
      if (data.replyTo && !parent)
        throw new BoardError(
          'NOT_FOUND',
          'Unknown reply target',
          {
            replyTo: data.replyTo,
            hint: 'Run search or read (peek=true) to find an existing parent event.id, then retry with that UUID in replyTo.',
          },
        )
      return data.scope ?? (parent ? parent.scope : null)
    }
    const current = this.owner(data.scope)
    if (current)
      throw new BoardError('CONFLICT', 'Scope is already claimed by another agent', {
        current,
        hint: `Coordinate with current.owner (${current.owner}) via publish using replyTo="${current.id}", or claim a different exact scope.`,
      })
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
      throw new BoardError('CURSOR_MISSING', 'Cursor is outside board history', {
        hint: `Delete ${cursor} (passing peek=true alone does not skip cursor lookup), then call read to replay from the start.`,
      })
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
      throw new BoardError('NOT_FOUND', 'Unknown event ID', {
        id,
        hint: 'Use an event.id from read, search or a previous write result (UUID), not a commit SHA. Run search {"limit":20} to list recent events.',
      })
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
