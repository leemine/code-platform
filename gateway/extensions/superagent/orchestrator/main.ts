import { createInterface } from 'node:readline'
import { z } from 'zod'
import { managementView } from './management.ts'
import { Engine, key, latestAssignment, ticketStage, type Ticket, type Trigger, type WorkerReport }
  from './vendor/superagent/src/core/index.ts'
import { SettingsSchema, settingsPolicy } from './vendor/superagent/src/policy.ts'
import { deliveryKind } from './room-deliverables.ts'
import { WorkbenchRooms, type Room } from './workbench-rooms.ts'
import { Store, type Operation, type WorkerBinding as Binding } from './sqlite.ts'

const source = 'superagent-web'
const Identifier = z.string().min(1).max(160)
const Text = z.string().trim().min(1).max(12_000)
const Decision = z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept'), title: z.string().trim().min(1).max(140),
    instruction: Text, reason: z.string().trim().min(1).max(1000) }).strict(),
  z.object({ action: z.literal('attach'), ticket_id: Identifier, instruction: Text,
    reason: z.string().trim().min(1).max(1000) }).strict(),
  z.object({ action: z.literal('ignore'), reason: z.string().trim().min(1).max(1000) }).strict(),
])
const Report = z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: Text,
  question: z.string().trim().min(1).max(1000).optional() }).strict()
type Args = Record<string, unknown>
const Expert = z.object({
  id: Identifier, version: Identifier, template: Identifier.optional(), instructions: Text, skills: z.array(Identifier).min(1).max(16),
}).strict()
const Execution = z.object({ mode: z.enum(['single', 'team']), expert: Expert.optional(),
  managedTeam: z.literal(true).optional(), dispatchMode: z.enum(['autonomous', 'scheduled']).optional(), group: z.literal(true).optional() }).strict()
type Execution = z.infer<typeof Execution>
type RoomScope = { roomId: string, project: string, membership: string, newOnly?: boolean, scopedWorkspace?: boolean }
type RequestRecord = { roomScope?: RoomScope, owner: string, triggerId: string, ticketId?: string, digest: string,
  explicitFollow?: boolean, topicId?: string, citation?: unknown, execution?: Execution, mention?: string }
type Topic = { owner: string, triggerId: string }
const Evidence = z.object({ citation: z.unknown(), content: z.string().max(8000) }).strict()

class Refusal extends Error {
  constructor(readonly code: string) { super(code) }
}

const store = new Store(process.argv[2]!)
const scope = { scope: () => ({ listened: true as const, observed: false }) }
const projectRooms = new WorkbenchRooms(store, code => { throw new Refusal(code) })
let members: string[] = []
let reviewRooms = new Set<string>()
let configured = false

const engine = new Engine({
  repo: store, outbox: store.outbox, scope,
  policy: () => settingsPolicy(SettingsSchema.parse({
    eval: { mode: 'off' },
    policy: { sources: { [source]: { allowed: members.map(id => ({ id })) } } },
  }), scope),
  assessor: {
    request(candidate) {
      store.queue({ id: key('route', candidate.evalId), kind: 'route',
        evalId: candidate.evalId, triggerId: candidate.triggers[0]!.id })
    },
  },
  executor: {
    start(ticket, assignment) {
      store.queue({ id: key('start', assignment.id), kind: 'start',
        ticketId: ticket.id, assignmentId: assignment.id })
    },
    deliver(ticket, assignment) {
      queueDelivery(ticket, assignment.id)
    },
    stop(ticket, assignment) {
      if (ticket.ended?.by !== 'human') return
      store.queue({ id: key('stop', assignment.id), kind: 'stop',
        ticketId: ticket.id, assignmentId: assignment.id })
    },
  },
  prepareTicket: (ticket, decision) => ({
    ...ticket, execution: { name: ticket.id, directory: '', assignment: decision.note ?? decision.title },
  }),
})

function queueDelivery(ticket: Ticket, assignmentId: string) {
  const origin = store.get<RequestRecord>('request', ticket.origin.triggerId)
  const triggerIds = new Set(ticket.inputs.filter(input => input.kind === 'trigger').map(input => input.id))
  const waiting = ticket.undelivered.filter(id => triggerIds.has(id))
  const ids = origin?.execution?.group ? waiting.slice(0, 1) : waiting
  if (ids.length) store.queue({ id: key('deliver', assignmentId, ...ids), kind: 'deliver',
    ticketId: ticket.id, assignmentId, inputIds: ids })
}

function user(value: unknown): string {
  const owner = Identifier.parse(value)
  if (!members.includes(owner)) throw new Refusal('FORBIDDEN')
  return owner
}

function ownedTicket(id: string, owner: string): Ticket {
  const ticket = store.tickets.get(id)
  if (!ticket || ticket.mandate.actor.id !== owner) throw new Refusal('NOT_FOUND')
  return ticket
}

function ticketOperations(id: string) {
  return store.list<Operation>('operation').filter(operation => operation.ticketId === id)
}

function canReview(ticket: Ticket, scope?: RoomScope) {
  return Boolean(scope && reviewRooms.has(scope.roomId)
    && store.get<string>('workbench-ticket-room', ticket.id) === scope.roomId
    && projectRooms.currentMembership(scope, ticket.mandate.actor.id))
}

function reviewTicket(params: Args) {
  const owner = user(params.owner)
  const ticket = ownedTicket(Identifier.parse(params.ticket_id), owner)
  const scope = store.get<RequestRecord>('request', ticket.origin.triggerId)?.roomScope
  if (scope && (scope.project !== params.project_scope || !projectRooms.currentMembership(scope, owner))) throw new Refusal('FORBIDDEN')
  if (!canReview(ticket, scope)) throw new Refusal('NOT_FOUND')
  const ops = ticketOperations(ticket.id)
  const pending = ops.filter(op => op.state === 'uncertain')
  const op = pending.length === 1 ? pending[0] : undefined
  const binding = op?.kind === 'assist' ? store.get<Binding>('assist_binding', op.id) : store.get<Binding>('binding', ticket.id)
  const roomId = store.get<string>('workbench-ticket-room', ticket.id)
  const room = roomId && store.get<Room>('workbench-room', roomId)
  const origin = store.get<RequestRecord>('request', ticket.origin.triggerId)
  const specialized = room && (projectRooms.monthlyPm(room, ticket.id) || room.tickets?.some(t => t.ticketId === ticket.id))
  const validBinding = binding?.owner === owner && binding.project === params.project_scope
    && store.get('session_ticket', binding.session_id) === ticket.id
  const eligible = Boolean(validBinding && op && !specialized && (!roomId || roomId === scope?.roomId)
    && !ticket.ended && latestAssignment(ticket)?.id === op.assignmentId && ['start', 'deliver'].includes(op.kind)
    && !origin?.execution?.group && origin?.execution?.mode !== 'team'
    && !ops.some(other => other.id !== op.id && other.state !== 'done'))
  const previous = ops.flatMap(item => {
    const at = item.confirmedAt ?? item.report?.at
    const state = item.confirmedTerminal === 'error' ? 'failed' : item.report?.state
    return at && state ? [{ id: item.id, kind: item.kind, state, at }] : []
  }).sort((a, b) => b.at.localeCompare(a.at))[0]
  return { ticket, op, scope, review: {
    previous,
    pending: pending.map(item => ({ id: item.id, kind: item.kind })),
    session: validBinding ? binding!.session_id : undefined,
    project: validBinding ? binding!.runtimeProject ?? binding!.project : undefined,
    eligible,
  } }
}

function resolveReview(params: Args, commit: boolean) {
  const { ticket, op, scope, review } = reviewTicket(params)
  const command = Identifier.parse(params.operation_id)
  const attempt = Identifier.parse(params.attempt_id)
  const text = Text.parse(params.text)
  const token = key('ticket-review', ticket.mandate.actor.id, command)
  const payload = key(ticket.id, attempt, text)
  const prior = store.get<{payload: string, request: string}>('ticket-review', token)
  if (prior) {
    if (prior.payload !== payload) throw new Refusal('CONFLICT')
    return { accepted: true, request: prior.request }
  }
  if (!op || attempt !== op.id || !review.eligible) throw new Refusal('EXECUTION_UNCERTAIN')
  if (!commit) return review
  if (params.session !== review.session || params.project !== review.project) throw new Refusal('EXECUTION_UNCERTAIN')
  // A confirmed failed input reached the original Worker. Never queue that input again.
  if (op.kind === 'deliver') {
    engine.inputsDelivered(ticket.id, op.assignmentId!, op.inputIds ?? [])
    engine.inputsRead(ticket.id, op.inputIds ?? [])
  }
  engine.turnEnded(ticket.id, op.assignmentId!)
  store.put('operation', op.id, { ...op, state: 'done', confirmedTerminal: 'error', confirmedAt: new Date().toISOString(), followup: command })
  const result = receive({owner: ticket.mandate.actor.id, ticket_id: ticket.id,
    operation_id: key('review-follow', op.id, command), text}, true, scope)
  store.put('ticket-review', token, {payload, request: result.id})
  return { accepted: true, request: result.id }
}

function projection(ticket: Ticket) {
  const operations = ticketOperations(ticket.id)
  const binding = store.get<Binding>('binding', ticket.id)
  const stop = operations.findLast(operation => operation.kind === 'stop')
  const origin = store.get<RequestRecord>('request', ticket.origin.triggerId)
  const execution = origin?.execution
  const uncertain = operations.some(operation => operation.state === 'uncertain')
  return {
    id: ticket.id, trialRoom: store.get<string>('personal-trial-origin', ticket.id), title: ticket.title, stage: ticketStage(ticket), outcome: ticket.ended?.outcome,
    assignments: ticket.assignments, attention: ticket.attention, session_id: binding?.session_id,
    report: latestAssignment(ticket)?.report, ended: ticket.ended,
    uncertain, reviewEnabled: uncertain && canReview(ticket, origin?.roomScope) || undefined,
    stop: stop?.state, stopAssistanceOnly: stop?.stopAssistIds ? true : undefined,
    executionMode: execution?.mode ?? 'single',
    group: execution?.group,
    expertId: execution?.expert?.id,
    expertVersion: execution?.expert?.version,
    teamTasks: store.get('ticket_team_tasks', ticket.id),
  }
}

function requestProjection(record: RequestRecord) {
  const triggerId = record.triggerId
  const disposition = store.triggers.disposition(triggerId)
  const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId) : undefined
  const ticketId = record.ticketId ?? decision?.ticketId
  const route = store.get<{ action: string, reason: string }>('router_decision', triggerId)
  const ticket = ticketId ? ownedTicket(ticketId, record.owner) : undefined
  const uncertainty = store.list<Operation>('operation').some(operation =>
    operation.triggerId === triggerId && operation.state === 'uncertain')
  return {
    id: triggerId, route, ticket: ticket ? projection(ticket) : undefined,
    status: uncertainty ? 'uncertain' : route?.action ?? decision?.kind ?? 'routing',
  }
}

function matchesRoute(ticket: Ticket, request: RequestRecord) {
  const room = store.get<string>('workbench-ticket-room', ticket.id)
  return !store.get('template-staged-trigger',ticket.origin.triggerId) && !request.roomScope?.newOnly && ticket.mandate.actor.id === request.owner && room === request.roomScope?.roomId
    && ticket.ended?.by !== 'human'
    && (!request.roomScope || projectRooms.currentMembership(request.roomScope, request.owner))
}

function receive(params: Args, follow: boolean, roomScope?: RoomScope, stagedFollow = false) {
  const owner = user(params.owner)
  const requestId = Identifier.parse(params.operation_id)
  const text = Text.parse(params.text)
  const ticketId = follow ? Identifier.parse(params.ticket_id) : undefined
  const triggerId = key('request', owner, requestId)
  const topicId = Identifier.optional().parse(params.topic_id)
  const evidence = Evidence.optional().parse(params.evidence)
  const ruling = Identifier.optional().parse(params.attention_id)
  const execution = Execution.optional().parse(params.execution)
  const mention = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional().parse(params.mention)
  const digest = execution || mention
    ? key('payload', ticketId ?? '', text, topicId ?? '', JSON.stringify(evidence ?? null), ruling ?? '', JSON.stringify(execution ?? null), mention ?? '')
    : topicId || evidence || ruling
    ? key('payload', ticketId ?? '', text, topicId ?? '', JSON.stringify(evidence ?? null), ruling ?? '')
    : key('payload', ticketId ?? '', text)
  const prior = store.get<RequestRecord>('request', triggerId)
  if (prior) {
    if (prior.digest !== digest || prior.roomScope?.roomId !== roomScope?.roomId || prior.roomScope?.membership !== roomScope?.membership) throw new Refusal('CONFLICT')
    return requestProjection(prior)
  }
  const ticket = ticketId ? ownedTicket(ticketId, owner) : undefined
  if (ticket && store.get('template-staged-trigger',ticket.origin.triggerId) && !stagedFollow) throw new Refusal('CONFLICT')
  if (ticket?.ended?.by === 'human') throw new Refusal('TICKET_STOPPED')
  if (ticket && projection(ticket).uncertain) throw new Refusal('EXECUTION_UNCERTAIN')
  if (ruling && (!ticket?.attention || ticket.attention.id !== ruling
      || latestAssignment(ticket)?.report?.state !== 'blocked')) throw new Refusal('STALE_INTERACTION')
  if (ruling) {
    if (store.get('ruling', ruling)) throw new Refusal('STALE_INTERACTION')
    store.put('ruling', ruling, { ticketId, triggerId, choice: params.choice })
  }
  const originExecution = ticket && store.get<RequestRecord>('request', ticket.origin.triggerId)?.execution
  if (mention && !originExecution?.group) throw new Refusal('CONFLICT')
  const assistance = Boolean(ticket && execution?.expert
    && (originExecution?.expert?.id !== execution.expert.id || originExecution?.expert?.version !== execution.expert.version))
  if (follow && execution?.mode === 'team') throw new Refusal('CONFLICT')
  // Explicit follow-ups use a private Core thread dedicated to this Ticket.
  // The first input attaches it before evaluation. Later inputs fan out only to it.
  const thread = ticket && !assistance ? key('worker-thread', owner, ticket.id) : triggerId
  const trigger: Trigger = {
    id: triggerId, source, threads: [{ source, id: thread }], actor: { source, id: owner },
    human: true, addressed: 'direct', text, at: new Date().toISOString(),
    channel: { source, thread, address: { messageId: triggerId } }, meta: {},
  }
  const record = { owner, triggerId, ticketId, digest, explicitFollow: follow, roomScope,
    topicId, citation: evidence?.citation, execution, mention }
  store.put('request', triggerId, record)
  if (evidence) store.put('reference', triggerId, evidence.content)
  if (ticket && assistance) {
    store.triggers.save(trigger)
    store.queue({ id: key('assist', triggerId), kind: 'assist', ticketId: ticket.id, triggerId })
    return requestProjection(record)
  }
  engine.receive(trigger)
  if (ticket) {
    if (!store.triggers.disposition(triggerId)?.fanout.includes(ticket.id)) {
      engine.attach(ticket.id, triggerId)
    }
  } else {
    engine.evaluateDue()
    if (execution || roomScope?.newOnly) {
      const candidate = engine.candidate(triggerId)
      if (!candidate) throw new Refusal('ROUTE_REJECTED')
      const title = text.split('\n')[0]!.slice(0, 140)
      const result = engine.decide(triggerId, { kind: 'accept', evalId: candidate.evalId,
        title, scope: title, reason: { code: 'explicitRouted' }, note: text })
      if (!result.ticketId) throw new Refusal('ROUTE_REJECTED')
      if (roomScope) store.put('workbench-ticket-room', result.ticketId, roomScope.roomId)
      store.put('request', triggerId, { ...record, ticketId: result.ticketId })
      store.put('router_decision', triggerId, { action: 'accept', reason: 'Explicit Workbench dispatch' })
      return requestProjection({ ...record, ticketId: result.ticketId })
    }
  }
  return requestProjection(record)
}

function settle(operation: Operation, state: Operation['state'] = 'done') {
  store.put('operation', operation.id, { ...operation, state })
}

function reportSource(operation: Operation, ticket: Ticket): Operation['reportSource'] {
  const assist = operation.kind === 'assist'
  const binding = store.get<Binding>(assist ? 'assist_binding' : 'binding', assist ? operation.id : ticket.id)
  if (!binding?.project || binding.owner !== ticket.mandate.actor.id
    || store.get<string>('session_ticket', binding.session_id) !== ticket.id) return
  const origin = store.get<RequestRecord>('request', ticket.origin.triggerId)
  // Native group receipts attest to group creation or a GroupService message, not to the sender's Worker session.
  if (!origin || (!assist && origin.execution?.group)) return
  let topicId = origin.topicId
  if (assist) {
    const request = store.get<RequestRecord>('request', operation.triggerId!)
    if (request?.owner !== binding.owner || !request?.explicitFollow || request.ticketId !== ticket.id) return
    topicId = request.topicId
  } else if (operation.kind === 'deliver') {
    const requested = new Set(operation.inputIds)
    const inputs = ticket.inputs.filter(input => input.kind === 'trigger' && requested.has(input.id))
    if (!requested.size || requested.size !== inputs.length) return
    const topics = new Set<string>()
    for (const input of inputs) {
      if (input.kind !== 'trigger') return
      const request = store.get<RequestRecord>('request', input.triggerId)
      if (!request || request.owner !== binding.owner) return
      const target = request.topicId ?? (request.explicitFollow && request.ticketId === ticket.id ? origin.topicId : undefined)
      if (!target) return
      topics.add(target)
    }
    if (topics.size !== 1) return
    topicId = [...topics][0]
  }
  if (!topicId) return
  const topic = store.get<Topic>('topic', key('topic', binding.owner, topicId))
  if (!topic || topic.owner !== binding.owner) return
  const root = store.get<RequestRecord>('request', topic.triggerId)
  if (!root || root.owner !== binding.owner || root.topicId !== topicId) return
  const routed = root.ticketId ?? store.decisions.get(store.triggers.disposition(root.triggerId)?.decisionId ?? '')?.ticketId
  if (routed !== ticket.id) return
  return { projectId: binding.project, owner: binding.owner, sessionId: binding.session_id, topicId }
}

function activeTicket(operation: Operation) {
  const ticket = store.tickets.get(operation.ticketId ?? '')
  if (operation.kind === 'assist') return ticket?.ended?.by === 'human' ? undefined : ticket
  return ticket && !ticket.ended && latestAssignment(ticket)?.id === operation.assignmentId ? ticket : undefined
}

// Monthly PM and delivery tickets are owned by the room owner; a generic
// room link alone is insufficient to grant the deployment model.
function monthlyModelRoom(ticket: Ticket) {
  const id = store.get<string>('workbench-ticket-room', ticket.id)
  const room = id && store.get<Room>('workbench-room', id)
  if (!room || !room.configurationVersion || room.archived || room.owner !== ticket.mandate.actor.id) return
  if (projectRooms.monthlyPm(room, ticket.id) || room.tickets?.some(item => item.ticketId === ticket.id)) return room.id
}

function claim(kind: string, authorizedOwners?: Set<string>) {
  if (kind === 'route') engine.evaluateDue()
  const all = store.list<Operation>('operation')
  for (const operation of all) {
    const matches = kind === 'worker' ? ['start', 'deliver', 'assist'].includes(operation.kind) : operation.kind === kind
    if (!matches || operation.state !== 'queued' || (operation.retryAfter ?? 0) > Date.now()) continue
    if (kind === 'route') {
      const candidate = engine.candidate(operation.triggerId!)
      if (!candidate || operation.evalId !== candidate.evalId) { settle(operation); continue }
      const trigger = store.triggers.get(operation.triggerId!)!
      if (!members.includes(trigger.actor.id)) { settle(operation); continue }
      if (authorizedOwners && !authorizedOwners.has(trigger.actor.id)) continue
      if (store.get<RequestRecord>('request', trigger.id)?.explicitFollow) {
        engine.decide(trigger.id, { kind: 'ignore', evalId: candidate.evalId,
          reason: 'Explicit follow-up stays with its original Ticket' })
        settle(operation)
        continue
      }
      const request = store.get<RequestRecord>('request', trigger.id)!
      if (request.roomScope && !projectRooms.currentMembership(request.roomScope, request.owner)) {
        settle(operation)
        continue
      }
      const tickets = store.tickets.list().filter(ticket => matchesRoute(ticket, request)).slice(0, 20).map(ticket => ({ id: ticket.id, title: ticket.title }))
      engine.candidateDelivered(candidate.evalId)
      store.put('route-candidates', operation.id, tickets.map(item => item.id))
      settle(operation, 'claimed')
      return { ...operation, owner: trigger.actor.id, text: trigger.text, tickets }
    }
    const ticket = kind === 'stop' ? store.tickets.get(operation.ticketId!) : activeTicket(operation)
    if (!ticket) { settle(operation); continue }
    const roomScope = store.get<RequestRecord>('request', ticket.origin.triggerId)?.roomScope
    if (kind === 'worker' && roomScope && !projectRooms.currentMembership(roomScope, ticket.mandate.actor.id)) {
      settle(operation)
      continue
    }
    if (operation.kind === 'start' && !projectRooms.canDispatch(ticket.id)) continue
    const binding = store.get<Binding>(operation.kind === 'assist' ? 'assist_binding' : 'binding',
      operation.kind === 'assist' ? operation.id : ticket.id)
    const owner = ticket.mandate.actor.id
    if (authorizedOwners && !authorizedOwners.has(owner)) continue
    const originRequest = store.get<RequestRecord>('request', ticket.origin.triggerId)
    const personalTrial = Boolean(store.get('personal-trial-origin', ticket.id))
    const memberRoom = roomScope && store.get<{ owner: string }>('workbench-room', roomScope.roomId)?.owner !== owner
    const workspace = personalTrial ? 'personal' : (memberRoom || roomScope?.scopedWorkspace) ? 'room' : undefined
    const execution = store.get<RequestRecord>('request', operation.triggerId ?? ticket.origin.triggerId)?.execution
      ?? (workspace ? originRequest?.execution : undefined)
    if (kind === 'stop') {
      const targets = operation.stopAssistIds ? all.filter(item => operation.stopAssistIds!.includes(item.id)) : all
      if (targets.some(item => item.ticketId === ticket.id && item.kind === 'assist' && item.state === 'claimed'
          && !store.get('assist_binding', item.id))) continue
      if (targets.some(item => item.ticketId === ticket.id && item.kind === 'assist' && item.state === 'uncertain'
          && !store.get('assist_binding', item.id))) { settle(operation, 'uncertain'); continue }
      if (!binding) {
        const start = all.find(item => item.ticketId === ticket.id && item.kind === 'start'
          && ['claimed', 'uncertain'].includes(item.state))
        if (start?.state === 'uncertain') { settle(operation, 'uncertain'); continue }
        if (start) continue
      }
      settle(operation, 'claimed')
      const assistance = targets.filter(item => item.ticketId === ticket.id && item.kind === 'assist' && ['claimed', 'uncertain'].includes(item.state))
        .flatMap(item => {
          const associated = store.get<Binding>('assist_binding', item.id)
          return associated ? [{ id: item.id, session_id: associated.session_id }] : []
        })
      return { ...operation, owner, execution, assistance, session_id: operation.stopAssistIds ? undefined : binding?.session_id }
    }
    if (all.some(item => item.ticketId === ticket.id && item.id !== operation.id
      && ['start', 'deliver', 'assist'].includes(item.kind) && ['claimed', 'uncertain'].includes(item.state))) continue
    if (!members.includes(owner)) { settle(operation, 'uncertain'); return null }
    const origin = store.triggers.get(operation.triggerId ?? ticket.origin.triggerId)
    const original = operation.kind === 'assist' ? store.triggers.get(ticket.origin.triggerId) : undefined
    const inputIds = (operation.inputIds ?? []).filter(id => ticket.undelivered.includes(id))
    const inputs = ticket.inputs.flatMap(input => inputIds.includes(input.id) && input.kind === 'trigger'
      ? [{ text: store.triggers.get(input.triggerId)?.text ?? '', note: input.note, reference: store.get<string>('reference', input.triggerId), mention: store.get<RequestRecord>('request', input.triggerId)?.mention }] : [])
    if (operation.kind === 'deliver' && (!binding || inputs.length === 0)) { settle(operation); continue }
    settle(operation, 'claimed')
    const roomId = store.get<string>('workbench-ticket-room', ticket.id)
    const room = roomId && store.get<Room>('workbench-room', roomId)
    const item = room && room.tickets?.find(t => t.ticketId === ticket.id)
    const monthly = room && room.configurationVersion && (item || projectRooms.monthlyPm(room, ticket.id))
    return {
      ...(monthly ? { monthlyRoomId: roomId } : {}),
      ...(room && item && operation.kind !== 'assist' ? { deliveryKind: deliveryKind(room, item), businessRule: room.decision?.choice } : {}),
      ...(item?.expertId && operation.kind === 'start' ? { roomTicketTitle: item.title,
        roomExpertName: room.configuration?.experts.find(e => e.id === item.expertId)?.name } : {}),
      ...operation, inputIds, owner, session_id: binding?.session_id, project_dir: binding?.project_dir,
      execution, workspace, modelRoom: roomScope?.roomId ?? store.get<string>('personal-trial-origin', ticket.id) ?? monthlyModelRoom(ticket), runtimeProject: store.get<Binding>('binding', ticket.id)?.runtimeProject,
      title: ticket.title,
      instruction: operation.kind === 'assist' ? 'Provide scoped expert assistance for the existing Ticket.' : ticket.execution?.assignment, original: origin?.text,
      reference: origin && store.get<string>('reference', origin.id), inputs,
      prerequisites: operation.kind === 'start' || (item && operation.kind === 'deliver') ? projectRooms.prerequisites(ticket.id) : [],
      assistanceContext: original && {
        ticketId: ticket.id, objective: original.text, reference: store.get('reference', original.id),
        result: latestAssignment(ticket)?.report,
      },
    }
  }
  return null
}

function boundTicket(sessionId: string, owner: string) {
  const id = store.get<string>('session_ticket', sessionId)
    ?? store.tickets.list().find(ticket =>
      store.get<Binding>('binding', ticket.id)?.session_id === sessionId)?.id
  if (!id) throw new Refusal('NOT_FOUND')
  return ownedTicket(id, owner)
}

function topics(owner: string, topicId?: string) {
  const records = store.list<RequestRecord>('request').filter(record => record.owner === owner)
  return store.list<Topic>('topic').filter(topic => topic.owner === owner)
    .flatMap(topic => {
      const root = store.get<RequestRecord>('request', topic.triggerId)!
      if (topicId && root.topicId !== topicId) return []
      const route = requestProjection(root)
      const messages = records.filter(record => record.topicId === root.topicId
          || (route.ticket && record.explicitFollow && record.ticketId === route.ticket.id && !record.topicId))
        .map(record => {
          const trigger = store.triggers.get(record.triggerId)!
          return { id: trigger.id, text: trigger.text, at: trigger.at, citation: record.citation }
        })
      const ticket = route.ticket && store.tickets.get(route.ticket.id)
      const topicsTriggers = new Set(messages.map(message => message.id))
      const relatedInputs = ticket?.inputs.filter(input => input.kind === 'trigger'
        && topicsTriggers.has(input.triggerId)).map(input => input.id) ?? []
      const reports = ticket ? ticketOperations(ticket.id).flatMap(operation => {
        if (!operation.report) return []
        const matches = operation.kind === 'assist' ? topicsTriggers.has(operation.triggerId!)
          : operation.kind === 'start' ? topicsTriggers.has(ticket.origin.triggerId)
          : operation.inputIds?.some(id => relatedInputs.includes(id))
        const expertId = store.get<RequestRecord>('request', operation.triggerId ?? ticket.origin.triggerId)?.execution?.expert?.id
        return matches ? [{ id: operation.id, ...operation.report, expertId }] : []
      }) : []
      return [{ id: root.topicId, messages, reports, ticket: route.ticket, route: route.route,
        status: route.status, citation: root.citation,
        roomId: root.roomScope && projectRooms.currentMembership(root.roomScope, owner) ? root.roomScope.roomId : undefined,
        ruling: route.ticket?.attention && store.get('ruling', route.ticket.attention.id) }]
    }).slice(-100)
}

function workbenchMessage(params: Args, scope?: RoomScope, stagedFollow = false) {
  const owner = user(params.owner)
  const topicId = Identifier.parse(params.topic_id)
  const known = store.get<Topic>('topic', key('topic', owner, topicId))
  if (params.is_follow === true) {
    if (!known) throw new Refusal('NOT_FOUND')
    const root = store.get<RequestRecord>('request', known.triggerId)!
    const ticket = requestProjection(root).ticket
    if (!ticket) throw new Refusal('CONFLICT')
    return receive({ ...params, ticket_id: ticket.id }, true, stagedFollow ? scope : undefined, stagedFollow)
  }
  const result = receive(params, false, scope)
  if (known && known.triggerId !== result.id) throw new Refusal('CONFLICT')
  if (!known) store.put('topic', key('topic', owner, topicId), { owner, triggerId: result.id })
  return result
}

function dispatch(method: string, params: Args) {
  if (method === 'initialize') {
    if (configured) throw new Refusal('ALREADY_CONFIGURED')
    members = z.array(Identifier).min(1).parse(params.members)
    reviewRooms = new Set(z.array(Identifier).default([]).parse(params.review_rooms))
    for (const operation of store.list<Operation>('operation')) {
      if (operation.state !== 'claimed') continue
      if (operation.kind === 'route') settle(operation, 'queued')
      else settle(operation, 'uncertain')
    }
    configured = true
    return { api_version: 1 }
  }
  if (!configured) throw new Refusal('NOT_CONFIGURED')
  if (method === 'submit' || method === 'follow') return receive(params, method === 'follow')
  if (method === 'ticket_review') return reviewTicket(params).review
  if (method === 'review_prepare' || method === 'review_continue') return resolveReview(params, method === 'review_continue')
  if (method === 'managed_session') {
    return projection(boundTicket(Identifier.parse(params.session_id), user(params.owner)))
  }
  if (method === 'workbench_rooms' || method === 'workbench_room' || method.startsWith('workbench_room_')) {
    // Only a new owner follow-up may consume a Worker-confirmed failed first turn.
    // The old start stays in the ledger and is never handed to the Worker again.
    if (method === 'workbench_room_pm_followup' && params.failed_start) {
      const proof = z.object({ operation: Identifier, session: Identifier }).strict().parse(params.failed_start)
      const op = store.get<Operation>('operation', proof.operation)
      const ticket = op && activeTicket(op)
      const binding = ticket && store.get<Binding>('binding', ticket.id)
      const room = store.get<Room>('workbench-room', String(params.room_id))
      if (!room || room.owner !== user(params.owner) || room.project !== params.project_scope
        || !room.configurationVersion || room.configurationVersion !== params.configuration_version
        || !op || op.kind !== 'start' || op.state !== 'uncertain' || !ticket || ticket.ended
        || ticketOperations(ticket.id).length !== 1 || latestAssignment(ticket)?.report
        || !projectRooms.monthlyPm(room, ticket.id) || !binding || binding.owner !== room.owner
        || binding.project !== room.project || binding.session_id !== proof.session
        || store.get<string>('session_ticket', proof.session) !== ticket.id) throw new Refusal('EXECUTION_UNCERTAIN')
      engine.turnEnded(ticket.id, op.assignmentId!)
      store.put('operation', op.id, { ...op, state: 'done', confirmedTerminal: 'error', followup: params.operation_id })
    }
    return projectRooms.dispatch(method, params, user(params.owner), members, workbenchMessage)
  }
  if (method === 'workbench_message') return workbenchMessage(params)
  if (method === 'workbench_ruling') {
    z.enum(['published', 'exception']).parse(params.choice)
    const [topic] = topics(user(params.owner), Identifier.parse(params.topic_id))
    if (!topic || topic.ticket?.id !== Identifier.parse(params.ticket_id)) throw new Refusal('NOT_FOUND')
    if (!z.object({ assetId: Identifier }).safeParse(topic.citation).success) {
      throw new Refusal('STALE_INTERACTION')
    }
    return receive(params, true)
  }
  if (method === 'workbench_topics') return topics(user(params.owner), Identifier.optional().parse(params.topic_id))
  if (method === 'management') return managementView(store, user(params.owner), params, source)
  if (method === 'requests') {
    const owner = user(params.owner)
    return store.list<RequestRecord>('request').filter(request => request.owner === owner)
      .reverse().slice(0, 50).map(requestProjection)
  }
  if (method === 'ticket') return projection(ownedTicket(Identifier.parse(params.ticket_id), user(params.owner)))
  if (method === 'cancel') {
    const ticket = ownedTicket(Identifier.parse(params.ticket_id), user(params.owner))
    if (!ticket.ended) engine.stopTicket(ticket.id)
    else {
      const ops = ticketOperations(ticket.id)
      const stop = ops.findLast(item => item.kind === 'stop')
      if (stop?.state === 'uncertain') settle(stop, 'queued')
      else if (ticket.ended.by !== 'human' && canReview(ticket, store.get<RequestRecord>('request', ticket.origin.triggerId)?.roomScope)) {
        const ids = ops.filter(item => item.kind === 'assist' && item.state === 'uncertain').map(item => item.id)
        if (ids.length) store.queue({ id: key('stop-assistance', ticket.id, ...ids),
          ticketId: ticket.id, kind: 'stop', stopAssistIds: ids })
      }
    }
    return projection(ownedTicket(ticket.id, ticket.mandate.actor.id))
  }
  if (method === 'claim') {
    const owners = z.array(Identifier).optional().parse(params.authorized_owners)
    return claim(z.enum(['route', 'worker', 'stop']).parse(params.kind), owners && new Set(owners))
  }
  const operation = store.get<Operation>('operation', Identifier.parse(params.operation_id))
  if (!operation || operation.state !== 'claimed') throw new Refusal('STALE_OPERATION')
  if (method === 'defer') {
    const retryAfter = params.wait_for_runtime === true ? Date.now() + 15000 : undefined
    store.put('operation', operation.id, { ...operation, state: 'queued', retryAfter })
    return null
  }
  if (method === 'uncertain') { settle(operation, 'uncertain'); return null }
  if (method === 'stopped' && operation.kind === 'stop') {
    settle(operation)
    for (const old of ticketOperations(operation.ticketId!)) {
      if (operation.stopAssistIds && !operation.stopAssistIds.includes(old.id)) continue
      if (['start', 'deliver', 'assist'].includes(old.kind) && old.state !== 'done') {
        store.put('operation', old.id, { ...old, state: 'done', stoppedFrom: old.state, stoppedBy: operation.id })
      }
    }
    return null
  }
  if (method === 'route_result' && operation.kind === 'route') {
    const triggerId = operation.triggerId!
    const current = engine.candidate(triggerId)
    if (!current || current.evalId !== operation.evalId) { settle(operation); return null }
    const router = Decision.parse(params.decision)
    const request = store.get<RequestRecord>('request', triggerId)!
    user(request.owner)
    if (request.roomScope && !projectRooms.currentMembership(request.roomScope, request.owner)) throw new Refusal('FORBIDDEN')
    if (request.explicitFollow) throw new Refusal('CONFLICT')
    let ticketId: string | undefined
    if (router.action === 'attach') {
      const target = ownedTicket(router.ticket_id, request.owner)
      if (!matchesRoute(target, request) || !store.get<string[]>('route-candidates', operation.id)?.includes(target.id)) throw new Refusal('NOT_FOUND')
      if (projection(target).uncertain) throw new Refusal('EXECUTION_UNCERTAIN')
      ticketId = engine.attach(target.id, triggerId, router.instruction).id
    } else if (router.action === 'accept') {
      ticketId = engine.decide(triggerId, { kind: 'accept', evalId: current.evalId,
        title: router.title, scope: router.title, reason: { code: 'explicitRouted' }, note: router.instruction }).ticketId
      if (!ticketId) throw new Refusal('ROUTE_REJECTED')
      if (request.roomScope) store.put('workbench-ticket-room', ticketId, request.roomScope.roomId)
    } else {
      engine.decide(triggerId, { kind: 'ignore', evalId: current.evalId, reason: router.reason })
    }
    if (ticketId) store.put('request', triggerId, { ...request, ticketId })
    store.put('router_decision', triggerId, { action: router.action, reason: router.reason, router_session_id: Identifier.parse(params.router_session_id) })
    settle(operation)
    return null
  }
  const ticket = activeTicket(operation)
  if (method === 'worker_model_allowed') {
    if (!ticket || !['start', 'deliver', 'assist'].includes(operation.kind) || ticket.mandate.actor.id !== params.owner) return false
    const scope = store.get<RequestRecord>('request', ticket.origin.triggerId)?.roomScope
    const room = scope?.roomId ?? store.get<string>('personal-trial-origin', ticket.id) ?? monthlyModelRoom(ticket)
    const binding = operation.kind === 'assist' ? store.get<Binding>('assist_binding', operation.id) : store.get<Binding>('binding', ticket.id)
    if (!room || room !== params.room_id || !binding || binding.session_id !== params.session_id || binding.project !== params.project_scope) return false
    if (scope) return projectRooms.currentMembership(scope, ticket.mandate.actor.id)
    return projectRooms.isMember(room, binding.project, ticket.mandate.actor.id)
  }
  if (method === 'dispatchable' && ['start', 'deliver', 'assist'].includes(operation.kind)) {
    const scope = ticket && store.get<RequestRecord>('request', ticket.origin.triggerId)?.roomScope
    if (!ticket || (scope && !projectRooms.currentMembership(scope, ticket.mandate.actor.id))) {
      settle(operation)
      return false
    }
    return true
  }
  if (method === 'bound' && operation.kind === 'start') {
    const id = operation.ticketId!
    const existing = store.get<Binding>('binding', id)
    const sessionId = Identifier.parse(params.session_id)
    const projectDir = z.string().min(1).max(4096).parse(params.project_dir)
    const project = Identifier.optional().parse(params.project_scope)
    const runtimeProject = Identifier.optional().parse(params.runtime_project)
    if (existing && (existing.session_id !== sessionId || existing.project_dir !== projectDir
      || (existing.project && project && existing.project !== project) || existing.runtimeProject !== runtimeProject)) {
      throw new Refusal('SESSION_CONFLICT')
    }
    const stored = store.tickets.get(id)!
    const previous = store.get<string>('session_ticket', sessionId)
    if (previous && (previous !== id || !existing)) throw new Refusal('SESSION_CONFLICT')
    store.put('session_ticket', sessionId, id)
    if (!existing) store.put('binding', id, { session_id: sessionId, project_dir: projectDir, owner: stored.mandate.actor.id, project, runtimeProject })
    if (ticket) engine.assignmentStarted(ticket.id, operation.assignmentId!)
    return Boolean(ticket)
  }
  if (method === 'bound' && operation.kind === 'assist') {
    const sessionId = Identifier.parse(params.session_id)
    const projectDir = z.string().min(1).max(4096).parse(params.project_dir)
    const project = Identifier.optional().parse(params.project_scope)
    const runtimeProject = Identifier.optional().parse(params.runtime_project)
    const existing = store.get<Binding>('assist_binding', operation.id)
    if (existing) {
      if (existing.session_id !== sessionId || existing.project_dir !== projectDir
        || (existing.project && project && existing.project !== project) || existing.runtimeProject !== runtimeProject
        || store.get('session_ticket', sessionId) !== operation.ticketId) throw new Refusal('SESSION_CONFLICT')
      return Boolean(ticket)
    }
    if (store.get('session_ticket', sessionId)) throw new Refusal('SESSION_CONFLICT')
    store.put('session_ticket', sessionId, operation.ticketId!)
    store.put('assist_binding', operation.id, { session_id: sessionId, project_dir: projectDir, owner: ticket?.mandate.actor.id, project, runtimeProject })
    return Boolean(ticket)
  }
  if (!ticket) { settle(operation); return null }
  if (method === 'team_task') {
    const binding = store.get<Binding>('binding', ticket.id)
    const execution = store.get<RequestRecord>('request', ticket.origin.triggerId)?.execution
    if (!binding || execution?.mode !== 'team') throw new Refusal('CONFLICT')
    const task = z.object({ task_id: Identifier, assignee: Identifier, status: Identifier }).strict().parse(params.task)
    const tasks = store.get<Record<string, typeof task>>('ticket_team_tasks', ticket.id) ?? {}
    store.put('ticket_team_tasks', ticket.id, { ...tasks, [task.task_id]: task })
    return null
  }
  if (operation.kind === 'assist' && method === 'report') {
    const report = Report.parse(params.report)
    store.put('operation', operation.id, { ...operation, state: 'done', reportSource: reportSource(operation, ticket),
      report: { state: report.state, summary: report.summary, at: new Date().toISOString() } })
    return null
  }
  const assignmentId = operation.assignmentId!
  if (method === 'delivered' && operation.kind === 'deliver') {
    engine.inputsDelivered(ticket.id, assignmentId, operation.inputIds ?? [])
    engine.inputsRead(ticket.id, operation.inputIds ?? [])
    return null
  }
  if (method === 'waiting') {
    if (operation.kind === 'assist') return null
    engine.report(ticket.id, { state: 'progress', summary: 'Waiting for the platform interaction',
      question: z.string().min(1).max(1000).parse(params.question) })
    return null
  }
  if (method === 'report') {
    const report: WorkerReport = Report.parse(params.report)
    const source = reportSource(operation, ticket)
    const groupReply = z.object({ messageId: Identifier, sender: Identifier }).strict().optional().parse(params.group_reply)
    if (groupReply) {
      const root = store.get<RequestRecord>('request', ticket.origin.triggerId)
      const matchesMention = ticket.inputs.some(input => input.kind === 'trigger' && operation.inputIds?.includes(input.id)
        && store.get<RequestRecord>('request', input.triggerId)?.mention === groupReply.sender)
      if (!root?.execution?.group || !matchesMention || report.state !== 'ready') throw new Refusal('CONFLICT')
    }
    engine.turnEnded(ticket.id, assignmentId)
    // A newer input queued during this turn still belongs to this Ticket.
    const pending = ticket.inputs.some(input => input.kind === 'trigger' && ticket.undelivered.includes(input.id))
    const next = report.state === 'ready' && pending
      ? { state: 'waiting' as const, summary: report.summary }
      : report
    const updated = engine.report(ticket.id, next)
    if (!updated.ended && pending) queueDelivery(updated, assignmentId)
    const final = updated.assignments.find(assignment => assignment.id === assignmentId)?.report
    if (final && (operation.kind === 'start' || operation.kind === 'deliver')) {
      projectRooms.deliveries.save(ticket.id, source, final.at, next.state === 'ready' || next.state === 'blocked' ? params.deliverable : undefined, operation.id)
    }
    store.put('operation', operation.id, { ...operation, state: 'done', reportSource: source,
      report: final && { state: report.state, summary: report.summary, at: final.at, groupReply } })
    return null
  }
  if (method === 'started_with_inputs' && operation.kind === 'start') {
    engine.assignmentStarted(ticket.id, assignmentId)
    const updated = store.tickets.get(ticket.id)
    if (updated) queueDelivery(updated, assignmentId)
    settle(operation)
    return null
  }
  throw new Refusal('UNKNOWN_METHOD')
}

const wire = z.object({ id: Identifier, method: Identifier, params: z.record(z.string(), z.unknown()) }).strict()
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let id: string | undefined
  try {
    const message = wire.parse(JSON.parse(line))
    id = message.id
    const result = store.atomic(() => dispatch(message.method, message.params))
    process.stdout.write(JSON.stringify({ id, ok: true, result }) + '\n')
  } catch (error) {
    const code = error instanceof Refusal ? error.code : error instanceof z.ZodError ? 'BAD_REQUEST' : 'CORE_REFUSED'
    process.stdout.write(JSON.stringify({ id, ok: false, code }) + '\n')
  }
}
store.db.close()
