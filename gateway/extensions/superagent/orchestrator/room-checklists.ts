import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment, type Ticket } from './vendor/superagent/src/core/index.ts'
import { teamStep, taskName, stepPrompt, stageView, type TeamStep, type StepRun } from './template-stages.ts'
import type { OpenTicket } from './room-pm-plan.ts'
import type { Store } from './sqlite.ts'
import type { Room, Failure } from './workbench-rooms.ts'

const short = z.string().trim().min(1).max(160)
const text = z.string().trim().min(1).max(600)
const sourceSchema = z.object({ kind: z.enum(['receipt', 'archive']), id: short, version: short,
  excerpt: z.string().trim().min(1).max(3000) }).strict()
const contentSchema = z.object({ title: short, condition: text, exception: text,
  items: z.array(z.object({ action: text, expected: text }).strict()).min(1).max(8) }).strict()
const unique = z.array(z.number().int().min(0).max(7)).min(1).max(8)
  .refine(items => new Set(items).size === items.length)
const templateDefinition = z.object({
  title: short,
  checklistVersion: short,
  inputs: z.array(short).min(1).max(12).refine(names => new Set(names).size === names.length),
  steps: z.union([z.array(text).min(1).max(12), z.array(teamStep).min(1).max(12)]),
  execution: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('code'), expertId: short.optional() }).strict(),
    z.object({ mode: z.literal('team') }).strict(),
  ]),
  reviewerRole: z.enum(['owner', 'decider']),
}).strict()
function structured(steps: string[] | TeamStep[]): steps is TeamStep[] { return typeof steps[0] === 'object' }
type TemplateVersion = { id: string, roomId: string, author: string, definition: z.infer<typeof templateDefinition> }
const templates = 'room-execution-template-version'

type Content = z.infer<typeof contentSchema>
type Source = z.infer<typeof sourceSchema>
type Candidate = { id: string, roomId: string, author: string, membership: string, source: Source, content: Content,
  rev: string, status: 'draft' | 'submitted' | 'reviewed' | 'returned' | 'published' | 'disabled', reason?: string,
  reviewer?: string, publisher?: string, version?: string }
type Asset = { id: string, roomId: string, content: Content, candidateId: string, active: boolean }
type Draft = { id: string, roomId: string, actor: string, membership: string, task: string, version: string, selected: number[],
  template?: { version: string, values: string[], reviewer: string, reviewerMembership: string },
  stageRun?: StepRun, plan?: { version: string, code: string }, trigger?: string, feedback?: { by: string, results: string[], note: string, reportVersion?: string } }
type Data = Record<string, unknown>
const candidates = 'room-checklist-candidate'
const assets = 'room-checklist-version'
const drafts = 'room-checklist-adoption'

export class RoomChecklists {
  constructor(private store: Store, private reject: Failure, private membershipOf: (room: Room, actor: string) => string) {}

  source(room: Room, raw: unknown) {
    const ref = sourceSchema.parse(raw)
    let summary: string | undefined, version: string | undefined
    if (ref.kind === 'archive') {
      const signed = room.archived && room.accepted?.[ref.id]
      if (signed) { summary = signed.summary; version = signed.version }
    } else {
      type Receipt = { roomId: string, summary: string, at: string }
      const receipt = this.store.get<Receipt>('workbench-room-receipt', ref.id)
        ?? this.store.get<Receipt>('workbench-personal-result-share', ref.id)
      if (receipt?.roomId === room.id) { summary = receipt.summary; version = receipt.at }
    }
    if (!summary || version !== ref.version || !summary.includes(ref.excerpt)) return this.reject('STALE_INTERACTION')
    return ref
  }

  private rows<T>(kind: string, room: Room): T[] {
    return this.store.db.prepare("SELECT value FROM record WHERE kind=? AND json_extract(value,'$.roomId')=? ORDER BY ordinal DESC")
      .all(kind, room.id).map(row => JSON.parse(String(row.value)))
  }

  private activeAsset(room: Room, version: string) {
    const asset = this.store.get<Asset>(assets, version)
    return asset?.roomId === room.id && asset.active ? asset : undefined
  }

  private ticket(draft: Draft) {
    if (!draft.trigger) return
    const disposition = this.store.triggers.disposition(draft.trigger)
    const id = disposition?.decisionId && this.store.decisions.get(disposition.decisionId)?.ticketId
    const ticket = id && this.store.tickets.get(id)
    if (ticket && ticket.mandate.actor.id === draft.actor && this.store.get('workbench-ticket-room', ticket.id) === draft.roomId)
      return ticket
  }

  private reviewReport(ticket?: Ticket) {
    const assignment = ticket && latestAssignment(ticket)
    const report = assignment?.report
    if (!ticket || !assignment || report?.state !== 'ready') return
    return { version: key('template-report', ticket.id, assignment.id, report.at, report.summary), summary: report.summary,
      executor: this.store.boundExpert(ticket) }
  }

  private preview(room: Room, membership: string, data: Data) {
    const template = this.store.get<TemplateVersion>(templates, short.parse(data.version))
    if (!template || template.roomId !== room.id) return this.reject('NOT_FOUND')
    const spec = template.definition
    const asset = this.activeAsset(room, spec.checklistVersion)
    if (!asset) return this.reject('STALE_INTERACTION')
    const values = z.array(text).length(spec.inputs.length).parse(data.values)
    const reviewer = short.parse(data.reviewer)
    const eligible = spec.reviewerRole === 'owner' ? room.owner === reviewer
      : room.members.some(member => member.id === reviewer && member.role === 'decider')
    if (!eligible) return this.reject('BAD_REQUEST')
    const inputRows = spec.inputs.map((label, index) => ({ label, value: values[index] }))
    const instructions = [spec.title, ...inputRows.map(row => row.label + '：' + row.value),
      ...(structured(spec.steps) ? [stepPrompt(spec.steps[0]!, {index:0,attempt:1,decisions:[]})]
        : spec.steps.map((step, index) => (index + 1) + '. ' + step))].join('\n')
    const checks = asset.content.items.map((item, index) => (index + 1) + '. ' + item.action + ' → ' + item.expected).join('\n')
    if (checks.length > 7900 || (instructions + '\n验收清单：\n' + checks).length > 12000) return this.reject('BAD_REQUEST')
    const confirmation = key('template-preview', room.id, membership, template.id, reviewer,
      this.membershipOf(room, reviewer), JSON.stringify(values))
    return { confirmation, instructions, version: template.id, title: spec.title, execution: spec.execution, reviewer, steps: spec.steps,
      inputs: inputRows,
      checklistVersion: asset.id, checks: asset.content.items }
  }

  dispatch(room: Room, actor: string, membership: string, action: string, data: Data) {
    const decider = room.owner === actor || room.members.some(member => member.id === actor && member.role === 'decider')
    if (action === 'list') {
      const work = this.rows<Draft>(drafts, room).filter(row => row.actor === actor && row.membership === membership || decider && row.trigger)
      const task = z.string().max(12000).optional().parse(data.task) || ''
      const tokens = new Set(task.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])
      for (const pair of task.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) tokens.add(pair[1]!)
      const available = this.rows<Asset>(assets, room).filter(row => row.active).map(asset => {
        const description = (asset.content.title + ' ' + asset.content.condition).toLowerCase()
        return { ...asset, recommended: Array.from(tokens).some(word => description.includes(word)) }
      }).sort((a,b) => Number(b.recommended) - Number(a.recommended))
      return { candidates: this.rows<Candidate>(candidates, room).filter(row => decider || row.author === actor && row.membership === membership),
        assets: available, drafts: work.map(row => {
          const ticket = this.ticket(row)
          const asset = this.store.get<Asset>(assets, row.version)!
          const previousRoute = row.trigger && !ticket ? this.store.get<{ action: string }>('router_decision', row.trigger) : undefined
          const canSign = decider && this.canSign(row, actor, membership)
          const report = row.template && (canSign || row.actor === actor && row.membership === membership)
            ? this.reviewReport(ticket) : undefined
          const stage = this.stage(row,ticket)?.view
          const reviewReport = report && (!stage || stage.ready) && (!row.feedback || row.feedback.reportVersion === report.version) ? report : undefined
          return { ...row, stage, canSign, reviewReport, ...(previousRoute?.action === 'ignore' ? { dispatchIgnored: true } : {}),
            items: row.selected.map(i => asset.content.items[i]), ticketId: ticket?.id, ready: ticket && (!stage || stage.canFinish) && latestAssignment(ticket)?.report?.state === 'ready' }
        }), decider, owner: room.owner === actor }
    }
    if (action === 'source') return this.source(room, data.source)
    if (action === 'list_templates') {
      return { templates: this.rows<TemplateVersion>(templates, room).filter(version =>
        this.activeAsset(room, version.definition.checklistVersion)) }
    }
    if (action === 'preview_template') return this.preview(room, membership, data)
    const command = key(room.id, actor, membership, z.uuid().parse(data.command))
    const digest = key(action, JSON.stringify(data))
    const prior = this.store.get<{ digest: string, id: string }>('room-checklist-command', command)
    if (prior) {
      if (prior.digest !== digest) return this.reject('CONFLICT')
      return { id: prior.id }
    }
    let id: string
    if (action === 'define_template') {
      if (actor !== room.owner) return this.reject('FORBIDDEN')
      const definition = templateDefinition.parse(data.definition)
      if (structured(definition.steps) && (definition.execution.mode !== 'team' || definition.steps.some((s,i) =>
        new Set(s.dependsOn).size !== s.dependsOn.length || s.dependsOn.some(n => n > i)))) return this.reject('BAD_REQUEST')
      if (!this.activeAsset(room, definition.checklistVersion)) return this.reject('NOT_FOUND')
      id = command
      this.store.put(templates, id, { id, roomId: room.id, author: actor, definition } satisfies TemplateVersion)
    } else if (action === 'prepare_template') {
      const preview = this.preview(room, membership, data)
      if (data.confirmation !== preview.confirmation) return this.reject('STALE_INTERACTION')
      id = command
      this.store.put(drafts, id, { id, roomId: room.id, actor, membership, task: preview.title,
        version: preview.checklistVersion, selected: preview.checks.map((_, index) => index),
        ...(structured(preview.steps) && {stageRun:{index:0,attempt:1,decisions:[]}}),
        template: { version: preview.version, values: preview.inputs.map(input => input.value),
          reviewer: preview.reviewer, reviewerMembership: this.membershipOf(room, preview.reviewer) } } satisfies Draft)
    } else if (action === 'create') {
      const source = this.source(room, data.source)
      id = command
      this.store.put(candidates, id, { id, roomId: room.id, author: actor, membership, source,
        content: contentSchema.parse(data.content), rev: randomUUID(), status: 'draft' } satisfies Candidate)
    } else if (action === 'adopt') {
      const asset = this.store.get<Asset>(assets, short.parse(data.version))
      if (!asset || asset.roomId !== room.id || !asset.active) return this.reject('NOT_FOUND')
      const selected = unique.parse(data.selected)
      if (selected.some(i => !asset.content.items[i])) return this.reject('BAD_REQUEST')
      const plan = z.object({version:short,code:short}).strict().optional().parse(data.plan)
      id = command
      if (plan) {
        const target = key('checklist-plan-draft',room.id,plan.version,plan.code)
        if (this.planDraft(room,plan.version,plan.code)) return this.reject('CONFLICT')
        this.store.put('room-checklist-plan-link',target,id)
      }
      this.store.put(drafts, id, { id, roomId: room.id, actor, membership, task: z.string().trim().min(1).max(1500).parse(data.task),
        version: asset.id, selected, plan } satisfies Draft)
    } else if (action === 'discard') {
      const draft = this.store.get<Draft>(drafts,short.parse(data.id))
      if (!draft || draft.roomId !== room.id || draft.actor !== actor || draft.membership !== membership) return this.reject('NOT_FOUND')
      if (draft.trigger) return this.reject('CONFLICT')
      this.store.db.prepare('DELETE FROM record WHERE kind=? AND key=?').run(drafts,draft.id)
      id = draft.id
    } else if (action === 'feedback') {
      const draft = this.store.get<Draft>(drafts, short.parse(data.id))
      if (!draft || draft.roomId !== room.id || !decider || !this.canSign(draft, actor, membership)) return this.reject('FORBIDDEN')
      const ticket = this.ticket(draft)
      if (draft.feedback || !ticket || latestAssignment(ticket)?.report?.state !== 'ready') return this.reject('CONFLICT')
      const stage = this.stage(draft,ticket)
      if (stage && !stage.view.canFinish) return this.reject('STALE_INTERACTION')
      const results = z.array(z.enum(['pass', 'fail', 'not-applicable'])).length(draft.selected.length).parse(data.results)
      const report = draft.template && this.reviewReport(ticket)
      if (draft.template && (!report || data.reportVersion !== report.version)) return this.reject('STALE_INTERACTION')
      draft.feedback = { by: actor, results, note: text.parse(data.note), ...(report && { reportVersion: report.version }) }
      id = draft.id
      this.store.put(drafts, id, draft)
    } else {
      const c = this.store.get<Candidate>(candidates, short.parse(data.id))
      if (!c || c.roomId !== room.id) return this.reject('NOT_FOUND')
      if (c.rev !== data.rev) return this.reject('STALE_INTERACTION')
      if (action === 'submit') {
        if (c.author !== actor || c.membership !== membership) return this.reject('FORBIDDEN')
        if (!['draft','returned'].includes(c.status)) return this.reject('CONFLICT')
        this.source(room, c.source)
        c.content = contentSchema.parse(data.content)
        c.status = 'submitted'
      } else if (action === 'review' || action === 'return') {
        if (!decider) return this.reject('FORBIDDEN')
        if (c.status !== 'submitted') return this.reject('CONFLICT')
        c.reason = text.parse(data.reason)
        c.reviewer = actor
        c.status = action === 'review' ? 'reviewed' : 'returned'
      } else if (action === 'publish' || action === 'disable') {
        if (room.owner !== actor) return this.reject('FORBIDDEN')
        if (action === 'publish') {
          if (c.status !== 'reviewed') return this.reject('CONFLICT')
          this.source(room, c.source)
          c.publisher = actor
          c.version = key('checklist-version', room.id, c.id, c.rev)
          this.store.put(assets, c.version, { id: c.version, roomId: room.id, candidateId: c.id, content: c.content, active: true } satisfies Asset)
          c.status = 'published'
        } else {
          if (c.status !== 'published' || !c.version) return this.reject('CONFLICT')
          const asset = this.store.get<Asset>(assets, c.version)!
          this.store.put(assets, asset.id, { ...asset, active: false })
          c.status = 'disabled'
        }
      } else return this.reject('BAD_REQUEST')
      id = c.id
      c.rev = randomUUID()
      this.store.put(candidates, id, c)
    }
    this.store.put('room-checklist-command', command, { digest, id })
    return { id }
  }

  private stage(draft: Draft, ticket?: Ticket) {
    if (!draft.stageRun || !draft.template) return
    const version = this.store.get<TemplateVersion>(templates,draft.template.version)
    if (!version || !structured(version.definition.steps)) return this.reject('CONFLICT')
    const run = draft.stageRun
    const current = this.reviewReport(ticket)
    const assignment = ticket && latestAssignment(ticket)
    const trigger = key('request',draft.actor,key('step-follow',draft.id,taskName(run)))
    const inputs = ticket?.inputs.filter(i => i.kind === 'trigger' && i.triggerId === trigger).map(i => i.id) ?? []
    const operation = assignment && this.store.get<{state:string,report?:{at:string}}>('operation',
      run.index === 0 && run.attempt === 1 ? key('start',assignment.id) : key('deliver',assignment.id,...inputs))
    const report = operation?.state === 'done' && operation.report?.at === assignment?.report?.at ? current : undefined
    const tasks = ticket && this.store.get<Record<string,{assignee:string,status:string}>>('ticket_team_tasks',ticket.id)
    return { steps:version.definition.steps, report, view:stageView(version.definition.steps,draft.stageRun,report,tasks || {}) }
  }

  stepAction(room: Room, actor: string, membership: string, action: string, data: Data, open: OpenTicket) {
    const draft = this.store.get<Draft>(drafts,short.parse(data.id))
    if (!draft?.template || !draft.stageRun || draft.roomId !== room.id) return this.reject('NOT_FOUND')
    const template = draft.template
    const operator = draft.actor === actor && draft.membership === membership
    const reviewer = this.canSign(draft,actor,membership) &&
      (room.owner === actor || room.members.some(m => m.id === actor && m.role === 'decider'))
    if (action === 'stage_continue' ? !operator : !reviewer) return this.reject('FORBIDDEN')
    const command = key(room.id,actor,membership,z.uuid().parse(data.command))
    const digest = key(action,JSON.stringify(data))
    const prior = this.store.get<{digest:string,id:string}>('room-checklist-command',command)
    if (prior) {
      if (prior.digest !== digest) return this.reject('CONFLICT')
      return {id:prior.id}
    }
    const ticket = this.ticket(draft)
    const stage = this.stage(draft,ticket)
    if (!ticket || !stage?.report || !stage.view.ready || draft.feedback || data.version !== stage.view.version)
      return this.reject('STALE_INTERACTION')
    const { view,report,steps } = stage
    const run = draft.stageRun
    const record = {step:view.number,attempt:run.attempt,task:view.task,assignee:view.assignee,
      report:report.version,summary:report.summary,by:actor}
    if (action === 'stage_continue') {
      if (!view.canAdvance) return this.reject('CONFLICT')
      const preview = this.preview(room,membership,template)
      if (this.membershipOf(room,template.reviewer) !== template.reviewerMembership) return this.reject('STALE_INTERACTION')
      if (view.decision === 'returned') run.attempt++
      else {
        if (!view.decision) run.decisions.push({...record,decision:'accepted'})
        run.index++
        run.attempt = 1
      }
      const inputs = preview.inputs.map(row => row.label + '：' + row.value)
      const content = [preview.title,...inputs,stepPrompt(steps[run.index]!,run)].join('\n')
      if (content.length > 12000) return this.reject('BAD_REQUEST')
      open({owner:actor, topic_id:key('dispatch-room-template',room.id,actor,membership,draft.id),
        is_follow:true,operation_id:key('step-follow',draft.id,taskName(run)),text:content},
        {roomId:room.id,project:room.project,membership,scopedWorkspace:true},true)
    } else {
      if (view.decision || action === 'stage_approve' && !view.requiresReview) return this.reject('CONFLICT')
      const decision = action === 'stage_approve' ? 'accepted' : 'returned'
      const reason = decision === 'returned' ? text.parse(data.reason) : undefined
      run.decisions.push({...record,decision,reason})
    }
    this.store.put(drafts,draft.id,draft)
    this.store.put('room-checklist-command',command,{digest,id:draft.id})
    return {id:draft.id}
  }

  private canSign(draft: Draft, actor: string, membership: string) {
    return !draft.template || (draft.template.reviewer === actor && draft.template.reviewerMembership === membership)
  }

  templateLaunch(room: Room, actor: string, membership: string, id: unknown) {
    const draft = this.store.get<Draft>(drafts, short.parse(id))
    if (!draft?.template || draft.roomId !== room.id || draft.actor !== actor || draft.membership !== membership)
      return this.reject('NOT_FOUND')
    if (draft.trigger) return { draft, trigger: draft.trigger }
    const template = draft.template
    if (this.membershipOf(room, template.reviewer) !== template.reviewerMembership) return this.reject('STALE_INTERACTION')
    const preview = this.preview(room, membership, template)
    return { draft, preview }
  }

  planDraft(room: Room, version: string, code: string) {
    const id = this.store.get<string>('room-checklist-plan-link',key('checklist-plan-draft',room.id,version,code))
    return id ? this.store.get<Draft>(drafts,id) : undefined
  }

  recordDispatch(draft: Draft, trigger: string) {
    if (draft.stageRun) this.store.put('template-staged-trigger',trigger,draft.id)
    this.store.put(drafts, draft.id, { ...draft, trigger })
  }

  checks(draft: Draft) {
    const asset = this.store.get<Asset>(assets, draft.version)
    if (!asset || asset.roomId !== draft.roomId || !asset.active) return this.reject('STALE_INTERACTION')
    return draft.selected.map(i => asset.content.items[i]!)
      .map((item, i) => (i+1) + '. ' + item.action + ' → ' + item.expected).join('\n')
  }

  send(room: Room, actor: string, membership: string, id: unknown, open: (task: string, evidence: unknown) => { id: string }) {
    const draft = this.store.get<Draft>(drafts, short.parse(id))
    if (!draft || draft.roomId !== room.id || draft.actor !== actor || draft.membership !== membership) return this.reject('NOT_FOUND')
    if (draft.plan || draft.template) return this.reject('CONFLICT')
    if (draft.trigger) return { id: draft.trigger }
    const content = this.checks(draft)
    if (draft.task.length + content.length > 11600 || content.length > 7900) return this.reject('BAD_REQUEST')
    const result = open(draft.task + '\n验收清单：\n' + content, { citation: { checklistVersion: draft.version, draftId: draft.id }, content })
    this.recordDispatch(draft,result.id)
    return result
  }
}
