import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { key } from './vendor/superagent/src/core/index.ts'
import { Store } from './sqlite.ts'
import type { Failure, Room } from './workbench-rooms.ts'
import type { RoomTimeline } from './room-timeline.ts'
import type { RoomReceipts } from './room-receipts.ts'

const Id = z.string().min(1).max(160)
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const Participant = z.object({ id: Id, role: z.enum(['member', 'decider']) }).strict()
const Configuration = z.object({
  members: z.array(Participant).max(40),
  experts: z.array(z.object({
    id: Id, name: Id, template: Id.nullable(), profileVersion: Id, instructions: z.string(),
    skills: z.array(Id).max(32), builtinSkills: z.array(Id).max(32),
  }).strict()).max(40),
  assets: z.array(z.object({
    assetId: Id, revisionId: Id, sectionId: Id, assetName: z.string(), title: z.string(),
    body: z.string(), source: z.record(z.string(), z.unknown()),
  }).strict()).max(80),
}).strict()
export type MonthlyFields = {
  productLineId?: string; month?: string; configurationVersion?: string; editVersion?: string
  configuration?: z.infer<typeof Configuration>
}
type Params = Record<string, unknown>
type Reservation = { room: Room, digest: string, expected: string | null, applied: boolean }

export function matchesMonth(room: Room, params: Params) {
  return (!params.productLineId || room.productLineId === params.productLineId)
    && (!params.month || room.month === params.month)
    && (params.status !== 'archived' || !!room.archived) && (params.status !== 'active' || !room.archived)
}

export function monthlySummary(room: Room) {
  return room.month ? { productLineId: room.productLineId, month: room.month,
    status: room.archived ? 'archived' : 'active', hasTickets: Boolean(room.tickets?.length),
    configurationVersion: room.configurationVersion,
    ...(room.archived && { archive: { assetId: 'room-archive-' + room.id, revisionId: 'archive-v1',
      sections: (room.tickets ?? []).map(ticket => ({ sectionId: ticket.ticketId, title: ticket.title,
        sourceVersion: room.accepted?.[ticket.ticketId]?.version, artifactVersion: room.accepted?.[ticket.ticketId]?.artifactVersion })) } }) } : {}
}

export class MonthlyRooms {
  constructor(private store: Store, private reject: Failure, private timeline: RoomTimeline,
              private reports: RoomReceipts) {}

  private operation(params: Params, project: string, actor: string) {
    return key('room-configuration-command', project, actor, z.string().uuid().parse(params.operation_id))
  }

  reserve(params: Params, project: string, actor: string, accounts: string[]) {
    const command = this.operation(params, project, actor)
    const id = params.room_id ? Id.parse(params.room_id) : key('room', project, actor, String(params.operation_id))
    const current = this.store.get<Room>('workbench-room', id)
    if (params.room_id && (!current || current.project !== project || current.owner !== actor)) {
      return this.reject('NOT_FOUND')
    }
    const config = Configuration.parse(params.configuration)
    if (config.members.some(m => m.id === actor || !accounts.includes(m.id))
      || new Set(config.members.map(m => m.id)).size !== config.members.length) return this.reject('BAD_REQUEST')
    const expected = params.room_id ? Id.parse(params.expected_version) : null
    const productLineId = Id.parse(params.room_id ? current?.productLineId : params.productLineId)
    const month = Month.parse(params.room_id ? current?.month : params.month)
    const title = Id.parse(params.room_id ? current?.title : params.title)
    const digest = key('configuration', id, title, productLineId, month, JSON.stringify(config), expected ?? '')
    const previous = this.store.get<Reservation>('workbench-room-command', command)
    if (previous) {
      if (previous.digest !== digest) return this.reject('CONFLICT')
      if (previous.applied) return { completed: true, room: current }
    }
    if ((params.room_id && (!current?.configuration || current.archived || current.tickets || this.store.get('workbench-room-pm', current.id) ||
        expected !== (current.editVersion ?? current.configurationVersion))) || (!params.room_id && current)) return this.reject('CONFLICT')
    if (previous) return { completed: false, room: previous.room }
    const room: Room = { id, project, owner: actor, title, productLineId, month, configuration: config,
      configurationVersion: key('configuration-version', command, digest), members: config.members }
    // A private command ledger keeps a failed preparation out of all room, history and archive queries.
    this.store.put('workbench-room-command', command, { digest, expected, room, applied: false })
    return { completed: false, room }
  }

  apply(params: Params, project: string, actor: string, accounts: string[]) {
    const command = this.operation(params, project, actor)
    const op = this.store.get<Reservation>('workbench-room-command', command)
    if (!op || op.room.id !== params.room_id) return this.reject('NOT_FOUND')
    const next = op.room
    const current = this.store.get<Room>('workbench-room', next.id)
    if (op.applied) return current
    if ((current && op.expected === null) || (current?.editVersion ?? current?.configurationVersion ?? null) !== op.expected
      || current?.archived || current?.tickets || (current && this.store.get('workbench-room-pm', current.id))
      || next.members.some(member => !accounts.includes(member.id))) return this.reject('CONFLICT')
    const binding = z.object({ roomId: Id, ownerId: Id, projectId: Id, configurationVersion: Id, digest: Id,
      environmentId: Id }).passthrough().parse(params.receipt)
    if (binding.roomId !== next.id || binding.projectId !== project || binding.ownerId !== actor
      || binding.configurationVersion !== next.configurationVersion) return this.reject('CONFLICT')
    const previousMembers = new Map(current?.members.map(m => [m.id, m]))
    const members = next.members.map(m => {
      const previous = previousMembers.get(m.id)
      if (!previous) this.timeline.markRead(next.id, m.id, this.timeline.latest(next.id))
      return { ...m, joined: previous?.joined ?? randomUUID() }
    })
    for (const old of previousMembers.values()) {
      if (!members.some(m => m.id === old.id)) {
        this.timeline.forgetRead(next.id, old.id)
        this.reports.forgetMember(current!, old.id)
      }
    }
    const room = { ...current, ...next, members, editVersion: next.configurationVersion }
    // An invitation removed during configuration cannot later authorize the old nomination.
    if (room.pmRequest && (!members.some(m => m.id === room.pmRequest!.actor && m.joined === room.pmRequest!.joined)
      || !next.configuration?.experts.some(e => e.id === 'w-pm' && e.skills.includes('aet-req-analysis')))) delete room.pmRequest
    this.store.put('workbench-room', room.id, room)
    this.store.put('workbench-room-runtime', room.id, binding)
    this.store.put('workbench-room-command', command, { ...op, applied: true })
    return room
  }

  refresh(room: Room, params: Params) {
    const old = this.runtime(room)?.receipt
    const next = z.object({ roomId: Id, ownerId: Id, projectId: Id, configurationVersion: Id,
      digest: Id, environmentId: Id }).passthrough().parse(params.receipt)
    if (!old || room.configurationVersion !== params.configuration_version
      || next.roomId !== room.id || next.projectId !== room.project || next.ownerId !== room.owner
      || next.configurationVersion !== room.configurationVersion || next.environmentId !== old.environmentId
      || next.digest !== old.digest) return this.reject('CONFLICT')
    if (!isDeepStrictEqual(next, old)) {
      if (!isDeepStrictEqual(old, params.previous_receipt)) return this.reject('CONFLICT')
      this.store.put('workbench-room-runtime', room.id, next)
    }
    return next
  }

  runtime(room: Room) {
    if (!room.configurationVersion) return null
    const receipt = this.store.get<Record<string, unknown>>('workbench-room-runtime', room.id)
    if (!receipt || receipt.configurationVersion !== room.configurationVersion) return this.reject('ROOM_RUNTIME_UNAVAILABLE')
    return { room, receipt }
  }
}
