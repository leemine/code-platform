import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { key, latestAssignment } from './vendor/superagent/src/core/index.ts'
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
type Content = z.infer<typeof contentSchema>
type Source = z.infer<typeof sourceSchema>
type Candidate = { id: string, roomId: string, author: string, membership: string, source: Source, content: Content,
  rev: string, status: 'draft' | 'submitted' | 'reviewed' | 'returned' | 'published' | 'disabled', reason?: string,
  reviewer?: string, publisher?: string, version?: string }
type Asset = { id: string, roomId: string, content: Content, candidateId: string, active: boolean }
type Draft = { id: string, roomId: string, actor: string, membership: string, task: string, version: string, selected: number[],
  plan?: { version: string, code: string }, trigger?: string, feedback?: { by: string, results: string[], note: string } }
type Data = Record<string, unknown>
const candidates = 'room-checklist-candidate'
const assets = 'room-checklist-version'
const drafts = 'room-checklist-adoption'

export class RoomChecklists {
  constructor(private store: Store, private reject: Failure) {}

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

  private ticket(draft: Draft) {
    if (!draft.trigger) return
    const disposition = this.store.triggers.disposition(draft.trigger)
    const id = disposition?.decisionId && this.store.decisions.get(disposition.decisionId)?.ticketId
    const ticket = id && this.store.tickets.get(id)
    if (ticket && ticket.mandate.actor.id === draft.actor && this.store.get('workbench-ticket-room', ticket.id) === draft.roomId)
      return ticket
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
          return { ...row, ...(previousRoute?.action === 'ignore' ? { dispatchIgnored: true } : {}),
            items: row.selected.map(i => asset.content.items[i]), ticketId: ticket?.id, ready: ticket && latestAssignment(ticket)?.report?.state === 'ready' }
        }), decider, owner: room.owner === actor }
    }
    if (action === 'source') return this.source(room, data.source)
    const command = key(room.id, actor, membership, z.uuid().parse(data.command))
    const digest = key(action, JSON.stringify(data))
    const prior = this.store.get<{ digest: string, id: string }>('room-checklist-command', command)
    if (prior) {
      if (prior.digest !== digest) return this.reject('CONFLICT')
      return { id: prior.id }
    }
    let id: string
    if (action === 'create') {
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
      if (!draft || draft.roomId !== room.id || !decider) return this.reject('FORBIDDEN')
      const ticket = this.ticket(draft)
      if (draft.feedback || !ticket || latestAssignment(ticket)?.report?.state !== 'ready') return this.reject('CONFLICT')
      const results = z.array(z.enum(['pass', 'fail', 'not-applicable'])).length(draft.selected.length).parse(data.results)
      draft.feedback = { by: actor, results, note: text.parse(data.note) }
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

  planDraft(room: Room, version: string, code: string) {
    const id = this.store.get<string>('room-checklist-plan-link',key('checklist-plan-draft',room.id,version,code))
    return id ? this.store.get<Draft>(drafts,id) : undefined
  }

  recordDispatch(draft: Draft, trigger: string) {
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
    if (draft.plan) return this.reject('CONFLICT')
    if (draft.trigger) return { id: draft.trigger }
    const content = this.checks(draft)
    if (draft.task.length + content.length > 11600 || content.length > 7900) return this.reject('BAD_REQUEST')
    const result = open(draft.task + '\n验收清单：\n' + content, { citation: { checklistVersion: draft.version, draftId: draft.id }, content })
    this.recordDispatch(draft,result.id)
    return result
  }
}
