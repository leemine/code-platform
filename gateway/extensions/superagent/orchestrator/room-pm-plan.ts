import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment } from './vendor/superagent/src/core/index.ts'
import { hasReviewInputs } from './room-deliverables.ts'
import type { Store, Operation, WorkerBinding } from './sqlite.ts'
import type { Failure, Room } from './workbench-rooms.ts'

const Id = z.string().trim().min(1).max(160)
const Code = z.string().regex(/^WB-[0-9]{3,8}$/)
const Work = z.string().trim().min(1).max(2000)
const ExpertId = z.enum(['w-analyst', 'w-usecase', 'w-proto', 'w-data', 'w-architect', 'w-review', 'w-asset'])
const PlanItem = z.object({
  code: Code, title: z.string().trim().min(1).max(120), expertId: ExpertId, deliverable: Work,
  acceptance: z.array(Work).min(1).max(10), dependsOn: z.array(Code).max(12),
}).strict()
const Plan = z.object({ items: z.array(PlanItem).min(1).max(12) }).passthrough()
const Single = z.object({ mode: z.literal('single'), expert: z.object({ id: Id }).passthrough() }).strict()
type Params = Record<string, unknown>
type Binding = { ticketId: string, topicId: string, triggerId: string, decisionAt?: string, sourceMessageId?: string, requestedBy?: string }
interface PmView {
  state: string, failedStartCandidate?: string, ticketId?: string, topicId?: string, sessionId?: string, version?: string,
  decisionCurrent?: boolean, sourceMessageId?: string, requestedBy?: string, reportAt?: string,
  summary?: string, question?: string, plan?: z.infer<typeof Plan>
}
export type OpenTicket = (params: Params, scope?: {roomId: string, project: string, membership: string, newOnly?: boolean, scopedWorkspace?: boolean}, stagedFollow?: boolean) => { id: string, ticket?: { id: string } }
export interface DraftTicket {
  code?: string, title: string, text: string, execution: unknown, evidence?: unknown, expertId?: string, dependencies: number[]
}

function parsePlan(summary: string) {
  let value: unknown
  try { value = JSON.parse(summary) } catch { return }
  const parsed = Plan.safeParse(value)
  if (!parsed.success) return
  const plan = parsed.data
  const codes = new Set(plan.items.map(item => item.code))
  if (codes.size !== plan.items.length || plan.items.some(item =>
    JSON.stringify(item).length > 7000 || new Set(item.dependsOn).size !== item.dependsOn.length || item.dependsOn.some(code => !codes.has(code)))) return
  // Emit only items whose prerequisites have already been emitted. Keep report order among peers.
  const ordered: typeof plan.items = []
  const done = new Set<string>()
  while (ordered.length < plan.items.length) {
    const next = plan.items.find(item => !done.has(item.code) && item.dependsOn.every(id => done.has(id)))
    if (!next) return
    ordered.push(next)
    done.add(next.code)
  }
  return { ...plan, items: ordered }
}

export class RoomPmPlans {
  constructor(private readonly store: Store, private readonly reject: Failure) {}

  binding(room: Room) { return this.store.get<Binding>('workbench-room-pm', room.id) }

  submit(room: Room, params: Params, follow: boolean, open: OpenTicket) {
    const command = Id.parse(params.operation_id)
    const text = z.string().trim().min(1).max(11000).parse(params.text)
    const topic = z.string().uuid().optional().parse(params.topic_id)
    const binding = this.binding(room)
    const commandKey = key('room-pm', room.id, room.owner, command)
    const digest = key(String(follow), text, topic ?? '', JSON.stringify(params.evidence ?? null),
      JSON.stringify(params.execution ?? null))
    const prior = this.store.get<string>('room-pm-command', commandKey)
    if (prior) {
      if (prior !== digest) return this.reject('CONFLICT')
      return this.view(room)
    }
    if (room.tickets || Boolean(binding) !== follow) return this.reject('CONFLICT')
    if (!follow) {
      const expert = Single.parse(params.execution).expert
      if (expert.id !== 'w-pm' || expert.template !== 'product-decision-expert') return this.reject('BAD_REQUEST')
    }
    if (topic && binding && binding.topicId !== topic) return this.reject('CONFLICT')
    const topicId = binding?.topicId ?? topic ?? randomUUID()
    const decision = room.decision ? JSON.stringify(room.decision) : '尚未裁定'
    const opened = open({ owner: room.owner, operation_id: commandKey, topic_id: topicId, is_follow: follow,
      text: `${follow ? '' : '产品经理 · 需求拆解\n'}${text}\n房间业务裁定：${decision}`,
      ...(!follow ? { execution: params.execution, evidence: params.evidence } : {}) })
    if (!opened.ticket || (binding && binding.ticketId !== opened.ticket.id)) return this.reject('ROUTE_REJECTED')
    this.store.put('workbench-room-pm', room.id, { ticketId: opened.ticket.id, topicId, triggerId: opened.id,
      decisionAt: room.decision?.at, ...(room.pmRequest && { sourceMessageId: room.pmRequest.id, requestedBy: room.pmRequest.actor }) })
    this.store.put('room-pm-command', commandKey, digest)
    return this.view(room)
  }

  view(room: Room) {
    // Planning can continue in the original private topic. The room retains the version people actually approved.
    return this.store.get<ReturnType<RoomPmPlans['current']>>('workbench-room-pm-adopted', room.id) ?? this.current(room)
  }

  private current(room: Room): PmView {
    const binding = this.binding(room)
    if (!binding) return { state: 'not_started' }
    const { ticketId, topicId, triggerId } = binding
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket || ticket.mandate.actor.id !== room.owner) return this.reject('NOT_FOUND')
    const worker = this.store.get<WorkerBinding>('binding', ticketId)
    const header = { ticketId, topicId, sourceMessageId: binding.sourceMessageId, requestedBy: binding.requestedBy, sessionId: worker?.session_id,
      decisionCurrent: Boolean(room.decision && binding.decisionAt === room.decision.at) }
    if (ticket.ended?.by === 'human') return { ...header, state: 'stopped' }
    // A previous ready report is visible on the ticket while the newly submitted input waits for delivery.
    const assignment = latestAssignment(ticket)
    const report = assignment?.report
    const ops = this.store.list<Operation>('operation').filter(op => op.ticketId === ticketId && op.kind !== 'assist')
    if (ops.some(op => op.state === 'uncertain')) {
      const first = ops.length === 1 && ops[0]?.kind === 'start' && !report && worker
      return { ...header, state: 'uncertain', ...(first && { failedStartCandidate: ops[0]!.id }) }
    }
    const pending = { ...header, state: 'pending' }
    if (!report || ticket.undelivered.length || ops.some(op => ['claimed', 'queued'].includes(op.state))) return pending
    const input = ticket.inputs.find(input => input.kind === 'trigger' && input.triggerId === triggerId)
    const completed = ops.find(op => op.assignmentId === assignment.id && op.state === 'done'
      && op.report?.at === report.at && op.reportSource?.projectId === room.project
      && op.reportSource.owner === room.owner && op.reportSource.sessionId === worker?.session_id
      && op.reportSource.topicId === topicId && ((op.kind === 'start' && ticket.origin.triggerId === triggerId)
        || (op.kind === 'deliver' && input && op.inputIds?.includes(input.id))))
    if (!completed) return pending
    const fields = { ...header, summary: report.summary, question: ticket.attention?.question, reportAt: report.at,
      version: key('pm-version', room.id, ticketId, triggerId, completed.id, report.at, report.summary) }
    if (report.state !== 'ready') return { ...fields, state: report.state }
    const plan = parsePlan(report.summary)
    if (plan && room.configuration && plan.items.some(i => !room.configuration!.experts.some(e => e.id === i.expertId && e.skills.length))) {
      return { ...fields, state: 'invalid', summary: '草案包含本房间未选或未绑定技能的专家，请产品经理调整。' }
    }
    if (plan && room.configuration?.assets.some(a => a.assetId === 'UC-LCP-037')) {
      const incomplete = plan.items.some(item => item.expertId === 'w-review' && !hasReviewInputs(
        plan.items.filter(input => item.dependsOn.includes(input.code)).map(input => input.expertId)))
      if (incomplete) return { ...fields, state: 'invalid', summary: '联合贷最终验收须依赖原型和概要设计两项交付，请产品经理补全依赖。' }
    }
    return plan ? { ...fields, state: 'ready', plan } : { ...fields, state: 'invalid' }
  }

  drafts(room: Room, version: string, params: Params): DraftTicket[] {
    const view = this.view(room)
    if (!view.decisionCurrent || !view.plan || view.version !== version) return this.reject('STALE_INTERACTION')
    const profiles = z.record(z.string(), Single).parse(params.executions)
    const facts = z.object({ citation: z.record(z.string(), z.unknown()), content: z.string().max(6000) })
      .strict().optional().parse(params.evidence)
    const items = view.plan.items
    const drafts = items.map(item => {
      const execution = profiles[item.expertId]
      if (!execution || execution.expert.id !== item.expertId) return this.reject('BAD_REQUEST')
      const text = `${item.deliverable}\n验收标准：\n${item.acceptance.map(line => '- ' + line).join('\n')}\n房间业务裁定：${room.decision!.choice}`
      const citation = { ...facts?.citation, pmTicketId: view.ticketId, pmVersion: version, code: item.code }
      const evidence = { citation, content: JSON.stringify({ sourceTicketId: view.ticketId, version, decision: room.decision,
        workItem: item, facts: facts?.content }) }
      return { code:item.code, title: `${item.code} · ${item.title}`, text, execution, expertId: execution.expert.id, evidence,
        dependencies: item.dependsOn.map(code => items.findIndex(prerequisite => prerequisite.code === code)) }
    })
    this.store.put('workbench-room-pm-adopted', room.id, { ...view, adoptedAt: new Date().toISOString(),
      adoptedBy: room.owner, decision: room.decision })
    return drafts
  }
}
