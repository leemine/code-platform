import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment } from './vendor/superagent/src/core/index.ts'
import { Store } from './sqlite.ts'

const Id = z.string().min(1).max(160)
const Body = z.string().trim().min(1).max(12000)
const RoomMember = z.object({ id: Id, role: z.enum(['member', 'decider']) }).strict()
const Draft = z.object({ title: Id, text: Body, execution: z.unknown(), evidence: z.unknown().optional() }).strict()
type Room = {
  id: string
  owner: string
  title: string
  project: string
  members: z.infer<typeof RoomMember>[]
  decision?: { choice: string, by: string, at: string }
  tickets?: { topicId: string, ticketId: string, title: string, dependencies: string[] }[]
  accepted?: Record<string, { by: string, at: string, version: string, summary: string }>
  archived?: { by: string, at: string }
}

export type Failure = (code: string) => never

export class WorkbenchRooms {
  constructor(private readonly store: Store, private readonly reject: Failure) {}

  private allows(room: Room, actor: string) {
    return room.owner === actor || room.members.some(member => member.id === actor)
  }

  private owned(id: unknown, actor: string, privilege: 'owner' | 'decide' | 'member' = 'member'): Room {
    const room = this.store.get<Room>('workbench-room', Id.parse(id))
    if (!room || !this.allows(room, actor)) return this.reject('NOT_FOUND')
    if (privilege !== 'member' && room.owner !== actor
      && !(privilege === 'decide' && room.members.some(member => member.id === actor && member.role === 'decider'))) {
      return this.reject('FORBIDDEN')
    }
    return room
  }

  private message(room: Room, actor: string, operation: unknown, text: string) {
    const id = key('room-message', room.id, actor, Id.parse(operation))
    const prior = this.store.get<{ text: string }>('workbench-room-message', id)
    if (prior && prior.text !== text) return this.reject('CONFLICT')
    if (!prior) this.store.put('workbench-room-message', id, { id, roomId: room.id, actor, text, at: new Date().toISOString() })
  }

  canDispatch(ticketId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    if (!room) return true
    const item = room.tickets?.find(ticket => ticket.ticketId === ticketId)
    return item?.dependencies.every(id => Boolean(room.accepted?.[id])) ?? false
  }

  prerequisites(ticketId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    if (!room) return []
    return (room.tickets?.find(ticket => ticket.ticketId === ticketId)?.dependencies ?? [])
      .map(id => ({ ticketId: id, ...room.accepted?.[id] }))
  }

  dispatch(method: string, params: Record<string, unknown>, actor: string, accounts: string[],
           openTicket: (args: Record<string, unknown>) => { ticket?: { id: string } }) {
    if (method === 'workbench_rooms') {
      return this.store.list<Room>('workbench-room').filter(room => this.allows(room, actor))
        .map(({ id, owner, title }) => ({ id, owner, title }))
    }
    if (method === 'workbench_room_archives') {
      const requested = Id.optional().parse(params.room_id)
      const rooms = requested ? [this.owned(requested, actor)] : this.store.list<Room>('workbench-room')
      return rooms.filter(room => room.archived && this.allows(room, actor))
        .map(room => ({ id: room.id, title: room.title, owner: room.owner, archived: room.archived,
          sections: room.tickets!.map(item => ({ title: item.title, sourceVersion: room.accepted![item.ticketId]!.version,
            ticketId: item.ticketId, body: room.accepted![item.ticketId]!.summary })) }))
    }
    if (method === 'workbench_room_create') {
      const id = key('room', actor, Id.parse(params.operation_id))
      const title = Id.parse(params.title)
      const project = Id.parse(params.project)
      const existing = this.store.get<Room>('workbench-room', id)
      if (existing) {
        if (existing.title !== title || existing.project !== project) return this.reject('CONFLICT')
        return existing
      }
      const room: Room = { id, owner: actor, title, project, members: [] }
      this.store.put('workbench-room', id, room)
      return room
    }
    const privilege = method === 'workbench_room_members' || method === 'workbench_room_split' ? 'owner'
      : method === 'workbench_room_accept' || method === 'workbench_room_decide' ? 'decide' : 'member'
    const room = this.owned(params.room_id, actor, privilege)
    if (method === 'workbench_room') {
      const messages = this.store.list<{ roomId: string }>('workbench-room-message')
        .filter(message => message.roomId === room.id).slice(-100)
      const tickets = (room.tickets ?? []).map(item => {
        const ticket = this.store.tickets.get(item.ticketId)
        const report = ticket && latestAssignment(ticket)?.report
        return { ...item, report, accepted: room.accepted?.[item.ticketId], eligible: this.canDispatch(item.ticketId) }
      })
      return { ...room, actor, messages, tickets }
    }
    if (method === 'workbench_room_members') {
      const member = RoomMember.partial({ role: true }).parse(params.member)
      if (member.id === room.owner || !accounts.includes(member.id)) return this.reject('BAD_REQUEST')
      const remaining = room.members.filter(item => item.id !== member.id)
      if (member.role && remaining.length >= 40) return this.reject('BAD_REQUEST')
      room.members = member.role ? [...remaining, { id: member.id, role: member.role }] : remaining
    } else if (method === 'workbench_room_message') {
      this.message(room, actor, params.operation_id, Body.parse(params.text))
      return { accepted: true }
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
