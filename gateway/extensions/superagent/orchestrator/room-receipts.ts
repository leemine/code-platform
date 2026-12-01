import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key } from './vendor/superagent/src/core/index.ts'
import { Store, type Operation, type WorkerBinding } from './sqlite.ts'
import type { Failure, Room } from './workbench-rooms.ts'

const Id = z.string().min(1).max(160)
const Before = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(Number.MAX_SAFE_INTEGER)
const PageLimit = z.number().int().min(1).max(50).default(20)
const publicationKind = 'workbench-room-receipt'
const summaryKind = 'workbench-personal-result-share'
const grantKind = 'workbench-session-grant'
type Params = Record<string, unknown>
type Brief = { operationId: string, ticketId: string, title: string, summary: string, at: string, kind: 'primary' | 'assist' }
type Published = Brief & { id: string, roomId: string, sourceStamp: string }
type SummaryReceipt = { kind: 'personal-summary', id: string, roomId: string, author: string, summary: string, at: string }
type Grant = { roomId: string, viewer: string, joined: string, active: boolean, version: string }
type Row = { ordinal: number | bigint | string | Uint8Array | null, value: number | bigint | string | Uint8Array | null }

function page<T>(rows: Iterable<Row>, limit: number, project: (row: Row) => T | undefined) {
  const items: T[] = []
  let last: number | null = null
  let bytes = 0
  for (const row of rows) {
    const item = project(row)
    if (!item) continue
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1
    if (items.length === limit || bytes > 384 * 1024) return { items, nextCursor: last }
    items.push(item)
    last = Number(row.ordinal)
  }
  return { items, nextCursor: null }
}

export class RoomReceipts {
  constructor(private readonly store: Store, private readonly reject: Failure) {}

  private source(room: Room, operation: Operation | undefined) {
    if (!operation?.ticketId || operation.state !== 'done' || operation.report?.state !== 'ready') return
    const { reportSource: source, ticketId, report } = operation
    if (!source || source.projectId !== room.project || source.owner !== room.owner) return
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket || ticket.mandate.actor.id !== room.owner) return
    const roomOfTicket = this.store.get<string>('workbench-ticket-room', ticketId)
    if ((roomOfTicket && roomOfTicket !== room.id) || this.store.get('personal-trial-origin', ticketId)) return
    const assist = operation.kind === 'assist'
    if (!assist && (!['start', 'deliver'].includes(operation.kind)
      || !ticket.assignments.some(assignment => assignment.id === operation.assignmentId))) return
    if (assist) {
      const primary = this.store.get<WorkerBinding>('binding', ticketId)
      if (primary?.project !== room.project || primary.owner !== room.owner || primary.session_id === source.sessionId
        || this.store.get('session_ticket', primary.session_id) !== ticketId) return
    }
    const binding = this.store.get<WorkerBinding>(assist ? 'assist_binding' : 'binding', assist ? operation.id : ticketId)
    if (!binding || binding.project !== room.project || binding.owner !== room.owner || binding.session_id !== source.sessionId
      || this.store.get<string>('session_ticket', source.sessionId) !== ticketId) return
    const brief: Brief = { operationId: operation.id, ticketId, title: ticket.title, summary: report.summary, at: report.at,
      kind: assist ? 'assist' : 'primary' }
    const stamp = key('worker-receipt-source', room.project, room.owner, source.sessionId, source.topicId, ticketId,
      operation.id, operation.assignmentId ?? '', report.at, report.summary)
    return { brief, sessionId: source.sessionId, runtimeProject: binding.runtimeProject, topicId: source.topicId, stamp, executor: this.store.boundExpert(ticket, assist ? operation : undefined) }
  }

  candidates(room: Room, params: Params) {
    const rows = this.store.db.prepare(`SELECT ordinal,value FROM record WHERE kind='operation'
      AND json_extract(value, '$.reportSource') IS NOT NULL AND json_extract(value, '$.reportSource.projectId')=?
      AND json_extract(value, '$.reportSource.owner')=? AND ordinal<? ORDER BY ordinal DESC`
    ).iterate(room.project, room.owner, Before.parse(params.before))
    const result = page(rows, PageLimit.parse(params.limit), row => {
      const source = this.source(room, JSON.parse(String(row.value)) as Operation)
      return source && { ...source.brief, topicId: source.topicId }
    })
    return { candidates: result.items, nextCursor: result.nextCursor }
  }

  private publication(room: Room, id: unknown) {
    const receipt = this.store.get<Published | SummaryReceipt>(publicationKind, Id.parse(id))
    if (!receipt || receipt.kind === 'personal-summary' || receipt.roomId !== room.id) return this.reject('NOT_FOUND')
    return receipt
  }

  private binding(room: Room, receipt: Published) {
    const source = this.source(room, this.store.get<Operation>('operation', receipt.operationId))
    return source?.stamp === receipt.sourceStamp ? source : undefined
  }

  private access(room: Room, sessionId: string, viewer: string) {
    const member = room.members.find(item => item.id === viewer)
    if (!member) return this.reject('NOT_FOUND')
    const grantId = key('room-full-session', room.id, sessionId, viewer)
    const joined = member.joined ?? key('original-membership', room.id, viewer)
    const saved = this.store.get<Grant>(grantKind, grantId)
    const grant: Grant = saved?.joined === joined ? saved : { roomId: room.id, viewer, joined, active: false,
      version: key('initial-session-access', grantId, joined) }
    return { grantId, grant }
  }

  private view(room: Room, receipt: Published | SummaryReceipt, actor: string) {
    if (receipt.kind === 'personal-summary') {
      return { id: receipt.id, kind: receipt.kind, author: receipt.author, summary: receipt.summary, at: receipt.at, canView: false }
    }
    const source = this.binding(room, receipt)
    const { roomId: _, sourceStamp: __, ...publicFields } = receipt
    const executor = source?.executor
    const owner = room.owner === actor
    const canView = Boolean(source && (owner || this.access(room, source.sessionId, actor).grant.active))
    if (!owner || !source) return { ...publicFields, executor, canView }
    const members = room.members.map(member => this.access(room, source.sessionId, member.id).grant)
    return { ...publicFields, executor, canView, grantedMembers: members.filter(grant => grant.active).map(grant => grant.viewer),
      accessVersions: Object.fromEntries(members.map(grant => [grant.viewer, grant.version])) }
  }

  receipts(room: Room, actor: string, params: Params) {
    const rows = this.store.db.prepare(`SELECT ordinal,value FROM record WHERE kind IN ('workbench-room-receipt','workbench-personal-result-share')
      AND json_extract(value, '$.roomId')=? AND ordinal<? ORDER BY ordinal DESC`).iterate(room.id, Before.parse(params.before))
    const result = page(rows, PageLimit.parse(params.limit), row => this.view(room, JSON.parse(String(row.value)), actor))
    return { receipts: result.items, canPublish: room.owner === actor, nextCursor: result.nextCursor }
  }

  trialSource(room: Room, receiptId: unknown) {
    const receipt = this.publication(room, receiptId)
    return { id: receipt.id, summary: receipt.summary, at: receipt.at }
  }

  shareSummary(room: Room, actor: string, params: Params) {
    const operation = this.store.get<Operation>('operation', Id.parse(params.operation_id))
    const summary = z.string().trim().min(1).max(4000).parse(params.summary)
    if (!operation?.ticketId || operation.state !== 'done' || operation.report?.state !== 'ready'
      || operation.reportSource?.owner !== actor || operation.reportSource.projectId !== room.project
      || this.store.tickets.get(operation.ticketId)?.mandate.actor.id !== actor
      || this.store.get('workbench-ticket-room', operation.ticketId)) return this.reject('NOT_FOUND')
    const origin = this.store.get<string>('personal-trial-origin', operation.ticketId)
    if (origin !== room.id) return this.reject('NOT_FOUND')
    if (operation.report.at !== params.version || !operation.report.summary.includes(summary)) {
      return this.reject('STALE_INTERACTION')
    }
    const id = key('published-personal-summary', room.id, actor, operation.id, operation.report.at, summary)
    let receipt = this.store.get<SummaryReceipt>(summaryKind, id)
    if (!receipt) {
      receipt = { id, kind: 'personal-summary', roomId: room.id, author: actor, summary, at: new Date().toISOString() }
      this.store.put(summaryKind, id, receipt)
    }
    return { receipt: this.view(room, receipt, actor) }
  }

  publish(room: Room, actor: string, params: Params) {
    const operationId = Id.parse(params.operation_id)
    const ticketId = Id.parse(params.ticket_id)
    const source = this.source(room, this.store.get<Operation>('operation', operationId))
    if (!source || source.brief.ticketId !== ticketId) return this.reject('NOT_FOUND')
    const id = key('published-worker-receipt', room.id, operationId)
    let receipt = this.store.get<Published>(publicationKind, id)
    if (!receipt) {
      receipt = { ...source.brief, id, roomId: room.id, sourceStamp: source.stamp }
      this.store.put(publicationKind, id, receipt)
    } else if (receipt.sourceStamp !== source.stamp) return this.reject('CONFLICT')
    return { receipt: this.view(room, receipt, actor) }
  }

  changeAccess(room: Room, actor: string, params: Params, accounts: string[]) {
    const receipt = this.publication(room, params.receipt_id)
    const source = this.binding(room, receipt)
    if (!source) return this.reject('NOT_FOUND')
    const viewer = Id.parse(params.viewer_id)
    const enabled = z.boolean().parse(params.enabled)
    const expected = Id.parse(params.expected_version)
    const command = Id.parse(params.command_id)
    if (viewer === actor || (enabled && !accounts.includes(viewer))) return this.reject('BAD_REQUEST')
    const { grantId, grant } = this.access(room, source.sessionId, viewer)
    const commandKey = key('room-access-command', room.id, actor, command)
    const digest = key(receipt.id, viewer, String(enabled), expected)
    const prior = this.store.get<string>('workbench-access-command', commandKey)
    if (prior && prior !== digest) return this.reject('CONFLICT')
    if (!prior) {
      if (grant.version !== expected) return this.reject('STALE_INTERACTION')
      this.store.put(grantKind, grantId, { ...grant, active: enabled, version: randomUUID() })
      this.store.put('workbench-access-command', commandKey, digest)
    }
    return { receipt: this.view(room, receipt, actor) }
  }

  resolve(room: Room, actor: string, params: Params) {
    const receipt = this.publication(room, params.receipt_id)
    const source = this.binding(room, receipt)
    if (!source) return this.reject('NOT_FOUND')
    let authorizationVersion = key('room-owner-session', room.id, room.owner, source.sessionId)
    if (actor !== room.owner) {
      const { grant } = this.access(room, source.sessionId, actor)
      if (!grant.active) return this.reject('FORBIDDEN')
      authorizationVersion = grant.version
    }
    const expected = Id.optional().parse(params.expected_version)
    if (expected !== undefined && expected !== authorizationVersion) return this.reject('FORBIDDEN')
    return { sessionId: source.sessionId, owner: room.owner, projectId: room.project,
      ticketId: receipt.ticketId, operationId: receipt.operationId, authorizationVersion, runtimeProject: source.runtimeProject }
  }

  forgetMember(room: Room, viewer: string) {
    this.store.db.prepare(`DELETE FROM record WHERE kind='workbench-session-grant'
      AND json_extract(value, '$.roomId')=? AND json_extract(value, '$.viewer')=?`).run(room.id, viewer)
  }
}
