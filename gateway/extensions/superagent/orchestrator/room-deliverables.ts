import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store, Operation } from './sqlite.ts'
import type { Room } from './workbench-rooms.ts'

const text = z.string().trim().min(1).max(6000)
const choice = z.enum(['partial_notice', 'final_notice_only'])
const step = z.object({ party: z.enum(['A', 'B']), event: z.string().trim().min(1).max(250), total: z.number().int().nonnegative(),
  notices: z.number().int().nonnegative(), duplicate: z.boolean() }).strict()
const prototype = z.object({ kind: z.literal('prototype'), rule: choice, title: text, steps: z.array(step).length(3) }).strict()
const design = z.object({ kind: z.literal('design'), rule: choice, title: text, deduplication: text,
  transaction: text, notification: text }).strict()
const checklist = z.object({ kind: z.literal('checklist'), rule: choice, title: text,
  checks: z.array(z.object({ item: text, passed: z.boolean(), evidence: text }).strict()).min(1).max(12) }).strict()
const content = z.discriminatedUnion('kind', [prototype, design, checklist])
type Body = z.infer<typeof content>
type RoomTicket = NonNullable<Room['tickets']>[number]
type Ref = { ticketId: string, version: string, artifactVersion?: string }
type Document = { version: string, roomId: string, projectId: string, ticketId: string, sessionId: string,
  reportAt: string, decision: string, prerequisites: Ref[], content: Body, conflicts: string[] }
export type DeliveryKind = Body['kind']

export function deliveryKind(room: Room, ticket: RoomTicket): DeliveryKind | undefined {
  if (!room.configurationVersion || !room.pmPlanVersion || !room.configuration?.assets.some(a => a.assetId === 'UC-LCP-037')) return
  return ({ 'w-proto': 'prototype', 'w-architect': 'design', 'w-review': 'checklist' } as Record<string, DeliveryKind>)[ticket.expertId ?? '']
}

export function hasReviewInputs(experts: (string | undefined)[]) {
  return experts.includes('w-proto') && experts.includes('w-architect')
}

export class RoomDeliverables {
  constructor(private store: Store) {}

  pinned(room: Room, item: RoomTicket): Ref[] {
    return item.dependencies.flatMap(ticketId => {
      const signed = room.accepted?.[ticketId]
      return signed ? [{ ticketId, version: signed.version, ...(signed.artifactVersion && { artifactVersion: signed.artifactVersion }) }] : []
    })
  }

  get(version?: string) {
    return version ? this.store.get<Document>('room-deliverable', version) : undefined
  }

  current(room: Room, item: RoomTicket, reportAt?: string) {
    const signed = room.accepted?.[item.ticketId]
    const version = signed ? signed.artifactVersion : this.store.get<string>('room-deliverable-head', item.ticketId)
    const doc = this.get(version)
    return doc && doc.roomId === room.id && doc.ticketId === item.ticketId && doc.reportAt === (signed?.version ?? reportAt) ? doc : undefined
  }

  save(ticketId: string, source: Operation['reportSource'], at: string, value: unknown, operationId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    const item = room && room.tickets?.find(row => row.ticketId === ticketId)
    if (!room || !item || room.accepted?.[ticketId] || !source || source.projectId !== room.project
      || source.owner !== room.owner || source.topicId !== item.topicId || !room.decision) return
    const kind = deliveryKind(room, item)
    if (!kind) return
    // Every terminal report supersedes the previous draft, including a report without a valid document.
    this.store.put('room-deliverable-head', ticketId, '')
    const result = content.safeParse(value)
    if (!result.success || result.data.kind !== kind || Buffer.byteLength(JSON.stringify(result.data)) > 32000) return
    const body = result.data
    const refs = this.pinned(room, item)
    const conflicts: string[] = []
    if (kind === 'checklist') {
      const inputs = refs.map(ref => this.get(ref.artifactVersion))
      const proto = inputs.find(doc => doc?.content.kind === 'prototype')?.content
      const architecture = inputs.find(doc => doc?.content.kind === 'design')?.content
      if (!proto || !architecture) conflicts.push('缺少已签认的原型或概要设计版本')
      if (body.rule !== room.decision.choice || inputs.some(doc => doc && doc.content.rule !== room.decision!.choice)) {
        conflicts.push('原型、概要设计或最终清单与房间业务裁定的通知口径不一致')
      }
      const notices = room.decision.choice === 'partial_notice' ? [1, 1, 2] : [0, 0, 1]
      if (proto?.kind === 'prototype' && proto.steps.some((s, i) => s.party !== ['A','A','B'][i] || s.total !== [60000,60000,120000][i]
        || s.notices !== notices[i] || s.duplicate !== (i === 1))) conflicts.push('三步回调的金额、通知数或重放判定与业务裁定不一致')
      if (body.kind === 'checklist' && body.checks.some(c => !c.passed)) conflicts.push('最终清单包含未通过项')
    }
    const data = { roomId: room.id, projectId: room.project, ticketId, sessionId: source.sessionId,
      reportAt: at, decision: room.decision.choice, prerequisites: refs, content: body, conflicts }
    const version = createHash('sha256').update(JSON.stringify([operationId, data])).digest('hex')
    this.store.put('room-deliverable', version, { ...data, version })
    this.store.put('room-deliverable-head', ticketId, version)
  }
}
