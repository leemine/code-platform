import { key } from './vendor/superagent/src/core/index.ts'
import { Store } from './sqlite.ts'

const kind = 'workbench-room-message'
const readKind = 'workbench-room-read'
const roomRecords = "kind='workbench-room-message' AND json_extract(value, '$.roomId')=?"
const sequence = "json_extract(value, '$.seq')"
// The shared stdio transport has a 1 MiB frame limit. A page also has a message-count limit.
const pageBytes = 512 * 1024

type Message = { id: string, roomId: string, seq: number, actor: string, text: string, at: string, mentions: string[] }

export class RoomTimeline {
  constructor(private readonly store: Store) {}

  // All calls run in the coordinator's existing per-request SQLite transaction.
  latest(roomId: string): number {
    const db = this.store.db
    const last = db.prepare(`SELECT MAX(${sequence}) AS seq FROM record WHERE ${roomRecords}`).get(roomId)!
    let seq = Number(last.seq ?? 0)
    // Older coordinators stored the same messages, in ordinal order, without a room sequence.
    const missing = db.prepare(`SELECT ordinal FROM record WHERE ${roomRecords} AND ${sequence} IS NULL
      ORDER BY ordinal`).all(roomId)
    if (missing.length) {
      const update = db.prepare("UPDATE record SET value=json_set(value, '$.seq', ?, '$.mentions', json('[]')) WHERE ordinal=?")
      for (const row of missing) update.run(++seq, row.ordinal)
    }
    return seq
  }

  find(id: string) {
    return this.store.get<Message>(kind, id)
  }

  append(message: Message) {
    this.store.put(kind, message.id, message)
  }

  private page(roomId: string, after: number, limit: number, newestFirst: boolean, byteLimit = pageBytes) {
    const direction = newestFirst ? 'DESC' : 'ASC'
    const rows = this.store.db.prepare(`SELECT value FROM record WHERE ${roomRecords} AND ${sequence}>?
      ORDER BY ${sequence} ${direction} LIMIT ?`).iterate(roomId, after, limit + 1)
    const messages: Message[] = []
    let bytes = 0
    let hasMore = false
    for (const row of rows) {
      const value = String(row.value)
      bytes += Buffer.byteLength(value) + 1
      if (messages.length === limit || bytes > byteLimit) {
        hasMore = true
        break
      }
      messages.push(JSON.parse(value) as Message)
    }
    return { messages, hasMore }
  }

  tail(roomId: string, roomMetadata: object) {
    this.latest(roomId)
    const metadataBytes = Buffer.byteLength(JSON.stringify(roomMetadata))
    const byteLimit = Math.min(pageBytes, 1024 * 1024 - 1024 - metadataBytes)
    return this.page(roomId, 0, 100, true, byteLimit).messages.reverse()
  }

  readSeq(roomId: string, actor: string) {
    return this.store.get<number>(readKind, key('room-read', roomId, actor)) ?? 0
  }

  markRead(roomId: string, actor: string, seq: number) {
    this.store.put(readKind, key('room-read', roomId, actor), seq)
  }

  forgetRead(roomId: string, actor: string) {
    this.store.db.prepare('DELETE FROM record WHERE kind=? AND key=?').run(readKind, key('room-read', roomId, actor))
  }

  status(roomId: string, actor: string) {
    const latestSeq = this.latest(roomId)
    const readSeq = this.readSeq(roomId, actor)
    const counts = this.store.db.prepare(`SELECT COUNT(*) AS unreadCount,
      COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM json_each(record.value, '$.mentions') WHERE value=?)) AS unreadMentions
      FROM record WHERE ${roomRecords} AND ${sequence}>? AND json_extract(value, '$.actor')<>?`
    ).get(actor, roomId, readSeq, actor)!
    return { latestSeq, readSeq, unreadCount: Number(counts.unreadCount), unreadMentions: Number(counts.unreadMentions) }
  }

  history(roomId: string, actor: string, after: number, limit: number) {
    const status = this.status(roomId, actor)
    const { messages, hasMore } = this.page(roomId, after, limit, false)
    return { ...status, hasMore, messages: messages.map(({ roomId: _, ...message }) => message) }
  }
}
