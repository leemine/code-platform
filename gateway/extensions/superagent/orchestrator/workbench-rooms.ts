import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment } from './vendor/superagent/src/core/index.ts'
import { Store } from './sqlite.ts'
import { RoomTimeline } from './room-timeline.ts'
import { RoomReceipts } from './room-receipts.ts'

const Id = z.string().min(1).max(160)
const Body = z.string().trim().min(1).max(12000)
const Seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const PageSize = z.number().int().min(1).max(100)
const Mentions = z.array(Id).max(41)
const RoomMember = z.object({ id: Id, role: z.enum(['member', 'decider']) }).strict()
const Draft = z.object({ title: Id, text: Body, execution: z.unknown(), evidence: z.unknown().optional() }).strict()
export type Room = {
  id: string
  owner: string
  title: string
  project: string
  members: (z.infer<typeof RoomMember> & { joined?: string })[]
  decision?: { choice: string, by: string, at: string }
  tickets?: { topicId: string, ticketId: string, title: string, dependencies: string[] }[]
  accepted?: Record<string, { by: string, at: string, version: string, summary: string }>
  archived?: { by: string, at: string }
}

export type Failure = (code: string) => never

export class WorkbenchRooms {
  private readonly timeline: RoomTimeline
  private readonly reports: RoomReceipts

  constructor(private readonly store: Store, private readonly reject: Failure) {
    this.timeline = new RoomTimeline(store)
    this.reports = new RoomReceipts(store, reject)
  }

  private allows(room: Room, actor: string) {
    return room.owner === actor || room.members.some(member => member.id === actor)
  }

  private canDecide(room: Room, actor: string) {
    return room.owner === actor || room.members.some(member => member.id === actor && member.role === 'decider')
  }

  private owned(id: unknown, project: string, actor: string, privilege: 'owner' | 'decide' | 'member' = 'member'): Room {
    const room = this.store.get<Room>('workbench-room', Id.parse(id))
    if (!room || room.project !== project || !this.allows(room, actor)) return this.reject('NOT_FOUND')
    if (privilege !== 'member' && room.owner !== actor
      && !(privilege === 'decide' && this.canDecide(room, actor))) {
      return this.reject('FORBIDDEN')
    }
    return room
  }

  private message(room: Room, actor: string, params: Record<string, unknown>, accounts: string[]) {
    const id = key('room-message', room.id, actor, Id.parse(params.operation_id))
    const text = Body.parse(params.text)
    const mentions = [...new Set(Mentions.default([]).parse(params.mentions))].sort()
    const latest = this.timeline.latest(room.id)
    const prior = this.timeline.find(id)
    if (prior) {
      if (prior.text !== text || JSON.stringify(prior.mentions) !== JSON.stringify(mentions)) return this.reject('CONFLICT')
      return { accepted: true, id, seq: prior.seq }
    }
    if (mentions.some(target => !accounts.includes(target) || !this.allows(room, target))) return this.reject('BAD_REQUEST')
    const seq = latest + 1
    this.timeline.append({ id, roomId: room.id, seq, actor, text, at: new Date().toISOString(), mentions })
    return { accepted: true, id, seq }
  }

  isMember(id: string, project: string, actor: string) {
    const room = this.store.get<Room>('workbench-room', id)
    return Boolean(room && room.project === project && this.allows(room, actor))
  }

  currentMembership(scope: { roomId: string, project: string, membership: string }, actor: string) {
    const room = this.store.get<Room>('workbench-room', scope.roomId)
    return Boolean(room && room.project === scope.project && this.allows(room, actor)
      && this.membership(room, actor) === scope.membership)
  }

  private membership(room: Room, actor: string) {
    return room.owner === actor ? key('owner', room.id, actor)
      : room.members.find(member => member.id === actor)?.joined ?? key('original-membership', room.id, actor)
  }

  canDispatch(ticketId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    if (!room) return !roomId
    const item = room.tickets?.find(ticket => ticket.ticketId === ticketId)
    if (item) return item.dependencies.every(id => Boolean(room.accepted?.[id]))
    const ticket = this.store.tickets.get(ticketId)
    const request = ticket && this.store.get<{ roomScope?: { roomId: string, project: string, membership: string } }>(
      'request', ticket.origin.triggerId)
    return Boolean(request?.roomScope && this.currentMembership(request.roomScope, ticket!.mandate.actor.id))
  }

  prerequisites(ticketId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    if (!room) return []
    return (room.tickets?.find(ticket => ticket.ticketId === ticketId)?.dependencies ?? [])
      .map(id => ({ ticketId: id, ...room.accepted?.[id] }))
  }

  dispatch(method: string, params: Record<string, unknown>, actor: string, accounts: string[],
           openTicket: (args: Record<string, unknown>, scope?: { roomId: string, project: string, membership: string }) => { ticket?: { id: string } }) {
    // The Gateway supplies its configured project to this private coordinator after authenticating the actor.
    const project = Id.parse(params.project_scope)
    if (method === 'workbench_rooms') {
      return this.store.list<Room>('workbench-room').filter(room => room.project === project && this.allows(room, actor))
        .map(({ id, owner, title }) => ({ id, owner, title, ...this.timeline.status(id, actor) }))
    }
    if (method === 'workbench_room_archives') {
      const requested = Id.optional().parse(params.room_id)
      const rooms = requested ? [this.owned(requested, project, actor)] : this.store.list<Room>('workbench-room')
      return rooms.filter(room => room.archived && room.project === project && this.allows(room, actor))
        .map(room => ({ id: room.id, title: room.title, owner: room.owner, archived: room.archived,
          sections: room.tickets!.map(item => ({ title: item.title, sourceVersion: room.accepted![item.ticketId]!.version,
            ticketId: item.ticketId, body: room.accepted![item.ticketId]!.summary })) }))
    }
    if (method === 'workbench_room_create') {
      const operation = Id.parse(params.operation_id)
      const title = Id.parse(params.title)
      if (params.project !== undefined && params.project !== project) return this.reject('BAD_REQUEST')
      const legacy = this.store.get<Room>('workbench-room', key('room', actor, operation))
      const id = legacy?.project === project ? legacy.id : key('room', project, actor, operation)
      const existing = legacy?.id === id ? legacy : this.store.get<Room>('workbench-room', id)
      if (existing) {
        if (existing.title !== title || existing.project !== project || existing.owner !== actor) return this.reject('CONFLICT')
        return existing
      }
      const room: Room = { id, owner: actor, title, project, members: [] }
      this.store.put('workbench-room', id, room)
      return room
    }
    const privilege = ['workbench_room_members', 'workbench_room_split', 'workbench_room_receipt_candidates',
      'workbench_room_publish', 'workbench_room_access'].includes(method) ? 'owner'
      : method === 'workbench_room_accept' || method === 'workbench_room_decide' ? 'decide' : 'member'
    const room = this.owned(params.room_id, project, actor, privilege)
    if (method === 'workbench_room_personal_trial') {
      const id = z.uuid().parse(params.operation_id)
      const snapshot = this.reports.trialSource(room, params.receipt_id)
      const excerpt = Body.parse(params.excerpt)
      if (snapshot.at !== params.version || !snapshot.summary.includes(excerpt)) return this.reject('STALE_INTERACTION')
      const membership = this.membership(room, actor)
      const command = key('personal-trial', project, actor, id)
      const digest = key(room.id, membership, snapshot.id, snapshot.at, excerpt, Body.parse(params.text), JSON.stringify(params.execution))
      const prior = this.store.get<{ digest: string, ticketId: string }>('trial-command', command)
      if (prior && prior.digest !== digest) return this.reject('CONFLICT')
      if (prior) return { topicId: id, ticketId: prior.ticketId }
      const result = openTicket({ owner: actor, topic_id: id, operation_id: command,
        execution: params.execution, text: params.text,
        evidence: { citation: { receiptId: snapshot.id, roomId: room.id, version: snapshot.at }, content: excerpt } })
      if (!result.ticket) return this.reject('ROUTE_REJECTED')
      this.store.put('trial-command', command, { digest, ticketId: result.ticket.id })
      this.store.put('personal-trial-origin', result.ticket.id, room.id)
      return { topicId: id, ticketId: result.ticket.id }
    }
    if (method === 'workbench_room_route') {
      const id = z.uuid().parse(params.operation_id)
      return openTicket({ owner: actor, topic_id: id, operation_id: id, text: Body.parse(params.text), execution: params.execution },
        { roomId: room.id, project, membership: this.membership(room, actor) })
    }
    if (method === 'workbench_room_share_summary') return this.reports.shareSummary(room, actor, params)
    if (method === 'workbench_room_receipt_candidates') return this.reports.candidates(room, params)
    if (method === 'workbench_room_receipts') return this.reports.receipts(room, actor, params)
    if (method === 'workbench_room_publish') return this.reports.publish(room, actor, params)
    if (method === 'workbench_room_access') return this.reports.changeAccess(room, actor, params, accounts)
    if (method === 'workbench_room_resolve') return this.reports.resolve(room, actor, params)
    if (method === 'workbench_room_history') {
      return this.timeline.history(room.id, actor, Seq.default(0).parse(params.after), PageSize.default(100).parse(params.limit))
    }
    if (method === 'workbench_room_read') {
      const seq = Seq.parse(params.seq)
      if (seq > this.timeline.latest(room.id)) return this.reject('BAD_REQUEST')
      const readSeq = this.timeline.readSeq(room.id, actor)
      if (seq <= readSeq) return { readSeq }
      this.timeline.markRead(room.id, actor, seq)
      return { readSeq: seq }
    }
    if (method === 'workbench_room') {
      const canReview = this.canDecide(room, actor)
      const tickets = (room.tickets ?? []).map(item => {
        const ticket = canReview ? this.store.tickets.get(item.ticketId) : undefined
        const report = ticket && latestAssignment(ticket)?.report
        const accepted = room.accepted?.[item.ticketId]
        const visibleReport = actor === room.owner || (!accepted && report?.state === 'ready') ? report : undefined
        return { ...item, report: visibleReport, accepted, eligible: this.canDispatch(item.ticketId) }
      })
      const view = { ...room, actor, tickets }
      return z.boolean().default(true).parse(params.include_messages)
        ? { ...view, messages: this.timeline.tail(room.id, view) } : view
    }
    if (method === 'workbench_room_members') {
      const member = RoomMember.partial({ role: true }).parse(params.member)
      const remaining = room.members.filter(item => item.id !== member.id)
      const wasMember = remaining.length !== room.members.length
      if (member.id === room.owner || (!accounts.includes(member.id) && (member.role || !wasMember))) {
        return this.reject('BAD_REQUEST')
      }
      if (member.role && remaining.length >= 40) return this.reject('BAD_REQUEST')
      if (member.role && !wasMember) {
        this.timeline.markRead(room.id, member.id, this.timeline.latest(room.id))
      } else if (!member.role) {
        this.timeline.forgetRead(room.id, member.id)
        this.reports.forgetMember(room, member.id)
      }
      const joined = wasMember ? room.members.find(item => item.id === member.id)?.joined : randomUUID()
      room.members = member.role ? [...remaining, { id: member.id, role: member.role, joined }] : remaining
    } else if (method === 'workbench_room_message') {
      return this.message(room, actor, params, accounts)
    } else if (method === 'workbench_room_decide') {
      const choice = z.enum(['partial_notice', 'final_notice_only']).parse(params.choice)
      if (room.decision && room.decision.choice !== choice) return this.reject('CONFLICT')
      room.decision ??= { choice, by: actor, at: new Date().toISOString() }
    } else if (method === 'workbench_room_split') {
      if (!room.decision) return this.reject('ROOM_DECISION_REQUIRED')
      if (room.tickets) return room.tickets
      const drafts = z.array(Draft).length(4).parse(params.drafts)
      const dependencies = [[], [0], [0], [1, 2]]
      const items: NonNullable<Room['tickets']> = []
      for (const [index, draft] of drafts.entries()) {
        const topicId = randomUUID()
        const ticket = openTicket({
          topic_id: topicId, operation_id: key('room-ticket', room.id, String(index)),
          owner: room.owner, text: `${draft.title}\n${draft.text}`, execution: draft.execution, evidence: draft.evidence,
        }).ticket
        if (!ticket) return this.reject('ROUTE_REJECTED')
        this.store.put('workbench-ticket-room', ticket.id, room.id)
        items.push({ topicId, ticketId: ticket.id, title: draft.title, dependencies: dependencies[index]!.map(i => items[i]!.ticketId) })
      }
      room.tickets = items
    } else if (method === 'workbench_room_accept') {
      const ticketId = Id.parse(params.ticket_id)
      const version = Id.parse(params.version)
      if (!room.tickets?.some(item => item.ticketId === ticketId)) return this.reject('NOT_FOUND')
      const recorded = room.accepted?.[ticketId]
      if (recorded && recorded.version !== version) return this.reject('CONFLICT')
      const ticket = this.store.tickets.get(ticketId)!
      const report = latestAssignment(ticket)?.report
      if (!recorded && (!this.canDispatch(ticketId) || report?.state !== 'ready' || report.at !== version)) {
        return this.reject('STALE_INTERACTION')
      }
      if (!recorded && report) {
        room.accepted = { ...room.accepted, [ticketId]: { by: actor, at: new Date().toISOString(), version,
          summary: report.summary } }
      }
      if (room.tickets.every(item => room.accepted?.[item.ticketId])) {
        room.archived ??= { by: actor, at: new Date().toISOString() }
      }
    } else {
      return this.reject('UNKNOWN_METHOD')
    }
    this.store.put('workbench-room', room.id, room)
    return method === 'workbench_room_split' ? room.tickets : room
  }
}
