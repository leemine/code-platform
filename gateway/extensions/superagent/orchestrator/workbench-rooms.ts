import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment } from './vendor/superagent/src/core/index.ts'
import { RoomDeliverables, deliveryKind, hasReviewInputs } from './room-deliverables.ts'
import { Store, type Operation } from './sqlite.ts'
import { RoomTimeline } from './room-timeline.ts'
import { RoomChecklists } from './room-checklists.ts'
import { RoomReceipts } from './room-receipts.ts'
import { MonthlyRooms, matchesMonth, monthlySummary, type MonthlyFields } from './monthly-rooms.ts'
import { RoomPmPlans, type OpenTicket, type DraftTicket } from './room-pm-plan.ts'

const Id = z.string().min(1).max(160)
const Body = z.string().trim().min(1).max(12000)
const Seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const PageSize = z.number().int().min(1).max(100)
const Mentions = z.array(Id).max(41)
const RoomMember = z.object({ id: Id, role: z.enum(['member', 'decider']) }).strict()
const Draft = z.object({ title: Id, text: Body, execution: z.unknown(), evidence: z.unknown().optional() }).strict()
export type Room = MonthlyFields & {
  id: string
  owner: string
  title: string
  project: string
  members: (z.infer<typeof RoomMember> & { joined?: string })[]
  decision?: { choice: string, by: string, at: string }
  tickets?: { topicId: string, ticketId: string, title: string, expertId?: string, dependencies: string[] }[]
  accepted?: Record<string, { by: string, at: string, version: string, summary: string, artifactVersion?: string, decision?: string }>
  pmRequest?: { id: string, actor: string, text: string, joined?: string }
  pmPlanVersion?: string
  archived?: { by: string, at: string }
}

export type Failure = (code: string) => never

export class WorkbenchRooms {
  private readonly timeline: RoomTimeline
  readonly deliveries: RoomDeliverables
  private readonly pm: RoomPmPlans
  private readonly reports: RoomReceipts
  private readonly checklists: RoomChecklists
  private readonly monthly: MonthlyRooms

  constructor(private readonly store: Store, private readonly reject: Failure) {
    this.checklists = new RoomChecklists(store, reject, (room, actor) => this.membership(room, actor))
    this.deliveries = new RoomDeliverables(store)
    this.pm = new RoomPmPlans(store, reject)
    this.timeline = new RoomTimeline(store)
    this.reports = new RoomReceipts(store, reject)
    this.monthly = new MonthlyRooms(store, reject, this.timeline, this.reports)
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
    if (room.configurationVersion && this.pm.binding(room)?.ticketId === ticketId) return true
    if (item) {
      if (deliveryKind(room, item) === 'checklist') {
        const inputs = room.tickets!.filter(t => item.dependencies.includes(t.ticketId))
        if (!hasReviewInputs(inputs.map(t => t.expertId))) return false
      }
      return item.dependencies.every(id => Boolean(room.accepted?.[id]))
    }
    const ticket = this.store.tickets.get(ticketId)
    const request = ticket && this.store.get<{ roomScope?: { roomId: string, project: string, membership: string } }>(
      'request', ticket.origin.triggerId)
    return Boolean(request?.roomScope && this.currentMembership(request.roomScope, ticket!.mandate.actor.id))
  }

  monthlyPm(room: Room, ticketId: string) { return this.pm.binding(room)?.ticketId === ticketId }

  prerequisites(ticketId: string) {
    const roomId = this.store.get<string>('workbench-ticket-room', ticketId)
    const room = roomId && this.store.get<Room>('workbench-room', roomId)
    if (!room) return []
    return (room.tickets?.find(ticket => ticket.ticketId === ticketId)?.dependencies ?? [])
      .map(id => {
        const signed = room.accepted?.[id]
        return { ticketId: id, ...signed, ...(signed?.artifactVersion && { content: this.deliveries.get(signed.artifactVersion)?.content }) }
      })
  }

  dispatch(method: string, params: Record<string, unknown>, actor: string, accounts: string[],
           openTicket: OpenTicket) {
    // The Gateway supplies its configured project to this private coordinator after authenticating the actor.
    const project = Id.parse(params.project_scope)
    if (method === 'workbench_rooms') {
      return this.store.list<Room>('workbench-room')
        .filter(room => room.project === project && this.allows(room, actor) && matchesMonth(room, params))
        .map(room => ({ id: room.id, owner: room.owner, title: room.title, ...monthlySummary(room),
          ...(room.month && { planningStarted: Boolean(this.pm.binding(room)) }),
          ...this.timeline.status(room.id, actor) }))
    }
    if (method === 'workbench_room_reserve') return this.monthly.reserve(params, project, actor, accounts)
    if (method === 'workbench_room_apply') return this.monthly.apply(params, project, actor, accounts)
    if (method === 'workbench_room_runtime') return this.monthly.runtime(this.owned(params.room_id, project, actor, 'owner'))
    if (method === 'workbench_room_runtime_refresh') return this.monthly.refresh(
      this.owned(params.room_id, project, actor, 'owner'), params)
    if (method === 'workbench_room_ticket_runtime') {
      const id = this.store.get<string>('workbench-ticket-room', Id.parse(params.ticket_id))
      return id ? this.monthly.runtime(this.owned(id, project, actor, 'owner')) : null
    }
    if (method === 'workbench_room_archives') {
      const requested = Id.optional().parse(params.room_id)
      const rooms = requested ? [this.owned(requested, project, actor)] : this.store.list<Room>('workbench-room')
      return rooms.filter(room => room.archived && room.project === project && this.allows(room, actor))
        .map(room => ({ id: room.id, title: room.title, owner: room.owner, archived: room.archived,
          sections: room.tickets!.map(item => ({ title: item.title, sourceVersion: room.accepted![item.ticketId]!.version,
            ticketId: item.ticketId, signedBy: room.accepted![item.ticketId]!.by, signedAt: room.accepted![item.ticketId]!.at,
            ...(room.pmPlanVersion && { pmPlanVersion: room.pmPlanVersion, expertId: item.expertId }),
            ...(room.accepted![item.ticketId]!.artifactVersion && { artifactVersion: room.accepted![item.ticketId]!.artifactVersion,
              rule: room.accepted![item.ticketId]!.decision, prerequisites: this.deliveries.pinned(room, item) }),
            body: room.accepted![item.ticketId]!.summary })) }))
    }
    if (method === 'workbench_room_create') {
      const operation = Id.parse(params.operation_id)
      const title = Id.parse(params.title)
      if (this.store.get('workbench-room-command', key('room-configuration-command', project, actor, operation))) {
        return this.reject('CONFLICT')
      }
      if (params.project !== undefined && params.project !== project) return this.reject('BAD_REQUEST')
      const legacy = this.store.get<Room>('workbench-room', key('room', actor, operation))
      const id = legacy?.project === project ? legacy.id : key('room', project, actor, operation)
      const existing = legacy?.id === id ? legacy : this.store.get<Room>('workbench-room', id)
      if (existing) {
        if (existing.configurationVersion || existing.title !== title || existing.project !== project || existing.owner !== actor) return this.reject('CONFLICT')
        return existing
      }
      const room: Room = { id, owner: actor, title, project, members: [] }
      this.store.put('workbench-room', id, room)
      return room
    }
    const privilege = ['workbench_room_members', 'workbench_room_split', 'workbench_room_receipt_candidates',
      'workbench_room_publish', 'workbench_room_access', 'workbench_room_pm_start', 'workbench_room_pm_followup',
      'workbench_room_pm_plan'].includes(method) ? 'owner'
      : method === 'workbench_room_accept' || method === 'workbench_room_decide' ? 'decide' : 'member'
    const room = this.owned(params.room_id, project, actor, privilege)
    if (method === 'workbench_room_checklist') {
      const membership = this.membership(room, actor)
      const data = z.record(z.string(), z.unknown()).parse(params.data)
      if (params.action === 'adopt' && data.plan !== undefined) {
        if (actor !== room.owner) return this.reject('FORBIDDEN')
        const target = z.object({version:Id,code:Id}).strict().parse(data.plan)
        const pm = this.pm.view(room)
        if (room.tickets || !pm.decisionCurrent || pm.version !== target.version ||
            !pm.plan?.items.some(item => item.code === target.code)) return this.reject('STALE_INTERACTION')
      }
      if (params.action === 'template_launch_context' || params.action === 'send_template') {
        const { draft, preview, trigger } = this.checklists.templateLaunch(room, actor, membership, data.id)
        if (trigger) return { id: trigger }
        if (!preview) return this.reject('CONFLICT')
        if (params.action === 'template_launch_context') return { execution: preview.execution }
        const execution = z.object({ mode: z.enum(['single','team']), expert: z.object({ id: Id }).passthrough().optional() })
          .passthrough().parse(params.execution)
        if (draft.stageRun && execution.managedTeam !== true) return this.reject('FORBIDDEN')
        const expected = preview.execution
        if (execution.mode !== (expected.mode === 'team' ? 'team' : 'single') ||
            execution.expert?.id !== (expected.mode === 'code' ? expected.expertId : undefined)) return this.reject('CONFLICT')
        if (expected.mode === 'code' && expected.expertId && params.configuration_version !== room.configurationVersion)
          return this.reject('STALE_INTERACTION')
        const operation = key('dispatch-room-template',room.id,actor,membership,draft.id)
        const checks = this.checklists.checks(draft)
        const result = openTicket({ owner: actor, operation_id: operation, topic_id: operation,
          text: preview.instructions + '\n验收清单：\n' + checks, execution,
          evidence: { citation: { templateVersion: preview.version, checklistVersion: draft.version, draftId: draft.id }, content: checks } },
          { roomId: room.id, project, membership, newOnly: true, scopedWorkspace: true })
        this.checklists.recordDispatch(draft, result.id)
        return { id: result.id }
      }
      if (['stage_approve','stage_return','stage_continue'].includes(String(params.action)))
        return this.checklists.stepAction(room,actor,membership,String(params.action),data,openTicket)
      if (params.action === 'send') {
        const id = Id.parse(data.id)
        const operation = key('dispatch-room-checklist', room.id, actor, membership, id)
        return this.checklists.send(room, actor, membership, id, (text, evidence) =>
          openTicket({ owner: actor, operation_id: operation, topic_id: operation, text, evidence },
            { roomId: room.id, project, membership, newOnly: true, scopedWorkspace: true }))
      }
      return this.checklists.dispatch(room, actor, membership, Id.parse(params.action), data)
    }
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
        { roomId: room.id, project, membership: this.membership(room, actor), ...(params.scoped_workspace === true && {scopedWorkspace:true}) })
    }
    if (method === 'workbench_room_share_summary') return this.reports.shareSummary(room, actor, params)
    if (method === 'workbench_room_pm_request') {
      if (!room.configuration?.experts.some(e => e.id === 'w-pm' && e.skills.includes('aet-req-analysis'))) return this.reject('BAD_REQUEST')
      const msg = this.message(room, actor, params, accounts)
      if (room.pmRequest?.id === msg.id) return room.pmRequest
      if (room.pmRequest || this.pm.binding(room) || room.tickets) return this.reject('CONFLICT')
      room.pmRequest = { id: msg.id, actor, text: Body.parse(params.text), joined: room.members.find(m => m.id === actor)?.joined }
      this.store.put('workbench-room', room.id, room)
      return room.pmRequest
    }
    if (method === 'workbench_room_pm_plan') return this.pm.view(room)
    if (method === 'workbench_room_pm_start' || method === 'workbench_room_pm_followup') {
      const follow = method === 'workbench_room_pm_followup'
      if (room.configurationVersion && params.configuration_version !== room.configurationVersion) return this.reject('CONFLICT')
      if (!follow && ((room.pmRequest?.id ?? null) !== (params.request_id ?? null)
        || (room.pmRequest && (room.pmRequest.text !== params.text || !this.allows(room, room.pmRequest.actor))))) return this.reject('CONFLICT')
      const view = this.pm.submit(room, params, follow, openTicket)
      if (room.configurationVersion) this.store.put('workbench-ticket-room', this.pm.binding(room)!.ticketId, room.id)
      return view
    }
    if (method === 'workbench_room_receipt_candidates') return this.reports.candidates(room, params)
    if (method === 'workbench_room_receipts') return this.reports.receipts(room, actor, params)
    if (method === 'workbench_room_publish') return this.reports.publish(room, actor, params)
    if (method === 'workbench_room_access') return this.reports.changeAccess(room, actor, params, accounts)
    if (method === 'workbench_room_resolve') return this.reports.resolve(room, actor, params)
    if (method === 'workbench_room_deliverable') {
      const id = Id.parse(params.ticket_id)
      const item = room.tickets?.find(row => row.ticketId === id)
      const report = item && latestAssignment(this.store.tickets.get(id)!)?.report
      const doc = item && this.deliveries.current(room, item, report?.at)
      if (!doc || (!this.canDecide(room, actor) && !room.accepted?.[id]) || doc.version !== params.version) return this.reject('NOT_FOUND')
      const { sessionId, ...publicDoc } = doc
      return { ...publicDoc, ...(room.owner === actor && { sessionId }) }
    }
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
        const kind = deliveryKind(room, item)
        const visibleReport = actor === room.owner || (!accepted && (report?.state === 'ready' || (kind && report?.state === 'blocked'))) ? report : undefined
        const doc = kind && (canReview || accepted) ? this.deliveries.current(room, item, report?.at) : undefined
        const session = actor === room.owner && this.store.get<{session_id: string}>('binding', item.ticketId)
        return { ...item, ...(kind && { deliveryKind: kind }), ...(session && { sessionId: session.session_id }),
          ...(doc && { artifactVersion: doc.version, conflicts: doc.conflicts }), report: visibleReport, accepted, eligible: this.canDispatch(item.ticketId) }
      })
      const pm = this.pm.binding(room) && this.pm.view(room)
      const view = { ...room, actor, tickets, pmStarted: Boolean(pm), ...(pm && room.owner === actor ? { pm } : {}),
        ...(pm?.state === 'blocked' && pm.question ? { pmQuestion: pm.question } : {}) }
      if (room.configuration) {
        view.configuration = { ...room.configuration, members: room.members.map(({ id, role }) => ({ id, role })) }
      }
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
      if (room.configurationVersion && room.members.find(item => item.id === member.id)?.role !== member.role) {
        room.editVersion = randomUUID()
      }
      if (!member.role && !this.pm.binding(room) && room.pmRequest?.actor === member.id) delete room.pmRequest
      room.members = member.role ? [...remaining, { id: member.id, role: member.role, joined }] : remaining
    } else if (method === 'workbench_room_message') {
      return this.message(room, actor, params, accounts)
    } else if (method === 'workbench_room_decide') {
      const choice = z.enum(['partial_notice', 'final_notice_only']).parse(params.choice)
      if (room.decision && room.decision.choice !== choice) return this.reject('CONFLICT')
      room.decision ??= { choice, by: actor, at: new Date().toISOString() }
    } else if (method === 'workbench_room_split') {
      if (room.configurationVersion && room.configurationVersion !== params.configuration_version) return this.reject('CONFLICT')
      if (room.configuration?.experts.some(e => e.id === 'w-pm' && e.skills.includes('aet-req-analysis')) && !params.pm_version) return this.reject('STALE_INTERACTION')
      if (!room.decision) return this.reject('ROOM_DECISION_REQUIRED')
      const version = Id.optional().parse(params.pm_version)
      if ((version && params.drafts !== undefined) || (!version && this.pm.binding(room))) return this.reject('CONFLICT')
      if (room.tickets) return room.pmPlanVersion === version ? room.tickets : this.reject('CONFLICT')
      const legacyDependencies = [[], [0], [0], [1, 2]]
      const drafts: DraftTicket[] = version ? this.pm.drafts(room, version, params)
        : z.array(Draft).length(4).parse(params.drafts).map((draft, i) => ({ ...draft, dependencies: legacyDependencies[i]! }))
      room.pmPlanVersion = version
      const items: NonNullable<Room['tickets']> = []
      for (const [index, draft] of drafts.entries()) {
        const topicId = randomUUID()
        const selection = version && draft.code ? this.checklists.planDraft(room,version,draft.code) : undefined
        if (selection && params.checklists_enabled !== true) return this.reject('FORBIDDEN')
        const text = selection ? draft.text + '\n采用的验收清单：\n' + this.checklists.checks(selection) : draft.text
        const opened = openTicket({
          topic_id: topicId, operation_id: key('room-ticket', room.id, String(index)),
          owner: room.owner, text: `${draft.title}\n${text}`, execution: draft.execution, evidence: draft.evidence,
        })
        const ticket = opened.ticket
        if (selection) this.checklists.recordDispatch(selection,opened.id)
        if (!ticket) return this.reject('ROUTE_REJECTED')
        this.store.put('workbench-ticket-room', ticket.id, room.id)
        items.push({ topicId, ticketId: ticket.id, title: draft.title, ...(draft.expertId && { expertId: draft.expertId }),
          dependencies: draft.dependencies.map(i => items[i]!.ticketId) })
      }
      room.tickets = items
    } else if (method === 'workbench_room_accept') {
      const ticketId = Id.parse(params.ticket_id)
      const version = Id.parse(params.version)
      const item = room.tickets?.find(item => item.ticketId === ticketId)
      if (!item) return this.reject('NOT_FOUND')
      const recorded = room.accepted?.[ticketId]
      if (recorded && recorded.version !== version) return this.reject('CONFLICT')
      const ticket = this.store.tickets.get(ticketId)!
      const report = latestAssignment(ticket)?.report
      const kind = deliveryKind(room, item)
      const doc = kind && this.deliveries.current(room, item, report?.at)
      if (kind && (!recorded || recorded.artifactVersion)) {
        if (!doc || params.artifact_version !== doc.version || version !== doc.reportAt) return this.reject('STALE_INTERACTION')
        if (doc.conflicts.length) return this.reject('DELIVERABLE_CONFLICT')
        if (!recorded && (ticket.undelivered.length || this.store.list<Operation>('operation').some(op =>
          op.ticketId === ticketId && ['start', 'deliver', 'route'].includes(op.kind) && op.state !== 'done'))) {
          return this.reject('STALE_INTERACTION')
        }
      }
      if (!recorded && (!this.canDispatch(ticketId) || report?.state !== 'ready' || report.at !== version)) {
        return this.reject('STALE_INTERACTION')
      }
      if (!recorded && report) {
        room.accepted = { ...room.accepted, [ticketId]: { by: actor, at: new Date().toISOString(), version,
          summary: report.summary, ...(doc && { artifactVersion: doc.version, decision: room.decision?.choice }) } }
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
