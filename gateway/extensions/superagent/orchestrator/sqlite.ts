import { DatabaseSync } from 'node:sqlite'
import { latestAssignment, type Decision, type OutboundMessage, type Repositories, type Thread,
  type Ticket, type Trigger, type TriggerDisposition } from './vendor/superagent/src/core/index.ts'

export interface WorkerBinding {
  session_id: string
  project_dir: string
  owner: string
  project?: string
  runtimeProject?: string
}

interface Operation {
  id: string
  kind: 'route' | 'start' | 'deliver' | 'assist' | 'stop'
  triggerId?: string
  evalId?: string
  ticketId?: string
  assignmentId?: string
  inputIds?: string[]
  stopAssistIds?: string[]
  confirmedTerminal?: string
  confirmedAt?: string
  retryAfter?: number
  report?: { state: string, summary: string, at: string, groupReply?: { messageId: string, sender: string } }
  reportSource?: { projectId: string, owner: string, sessionId: string, topicId: string }
  state: 'queued' | 'claimed' | 'uncertain' | 'done'
}

export class Store implements Repositories {
  readonly db: DatabaseSync
  private depth = 0

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS record (
        ordinal INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        UNIQUE(kind, key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS workbench_room_message_seq
        ON record(json_extract(value, '$.roomId'), json_extract(value, '$.seq'))
        WHERE kind='workbench-room-message';
      CREATE INDEX IF NOT EXISTS workbench_receipt_source
        ON record(json_extract(value, '$.reportSource.projectId'), json_extract(value, '$.reportSource.owner'), ordinal)
        WHERE kind='operation' AND json_extract(value, '$.reportSource') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS workbench_published_receipts
        ON record(json_extract(value, '$.roomId'), ordinal) WHERE kind='workbench-room-receipt';
      CREATE INDEX IF NOT EXISTS workbench_viewer_grants
        ON record(json_extract(value, '$.roomId'), json_extract(value, '$.viewer')) WHERE kind='workbench-session-grant';
    `)
  }

  atomic<T>(work: () => T): T {
    const name = `superagent_${++this.depth}`
    this.db.exec(`SAVEPOINT ${name}`)
    try {
      const result = work()
      this.db.exec(`RELEASE ${name}`)
      return result
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`)
      throw error
    } finally {
      this.depth--
    }
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM record WHERE kind=? AND key=?').get(kind, id)
    return row ? JSON.parse(String(row.value)) as T : undefined
  }

  put(kind: string, id: string, value: unknown): void {
    this.db.prepare(`
      INSERT INTO record(kind, key, value) VALUES(?, ?, ?)
      ON CONFLICT(kind, key) DO UPDATE SET value=excluded.value
    `).run(kind, id, JSON.stringify(value))
  }

  list<T>(kind: string): T[] {
    return this.db.prepare('SELECT value FROM record WHERE kind=? ORDER BY ordinal').all(kind)
      .map(row => JSON.parse(String(row.value)) as T)
  }

  boundExpert(ticket: Ticket, assist?: Operation): { id: string, version: string } | undefined {
    const binding = assist ? this.get<WorkerBinding>('assist_binding', assist.id) : this.get<WorkerBinding>('binding', ticket.id)
    if (!binding || binding.owner !== ticket.mandate.actor.id || this.get('session_ticket', binding.session_id) !== ticket.id) return
    const triggerId = assist ? assist.triggerId : ticket.origin.triggerId
    if (!triggerId) return
    const request = this.get<{ owner: string, ticketId?: string, execution?: {
      mode: string, expert?: { id: string, version: string }
    } }>('request', triggerId)
    if (request?.owner !== binding.owner || (assist && request.ticketId !== ticket.id) || request.execution?.mode !== 'single') return
    const expert = request.execution.expert
    if (expert?.id && expert.version) return { id: expert.id, version: expert.version }
  }

  readonly triggers = {
    get: (id: string) => this.get<Trigger>('trigger', id),
    save: (trigger: Trigger) => this.put('trigger', trigger.id, trigger),
    disposition: (id: string) => this.get<TriggerDisposition>('disposition', id),
    saveDisposition: (id: string, value: TriggerDisposition) => this.put('disposition', id, value),
  }

  readonly threads = {
    get: (id: string) => this.get<Thread>('thread', id),
    save: (thread: Thread) => this.put('thread', thread.key, thread),
    list: () => this.list<Thread>('thread'),
    active: () => this.list<Thread>('thread').filter(thread => thread.pending.length > 0 || thread.evaluating),
  }

  readonly tickets = {
    get: (id: string) => this.get<Ticket>('ticket', id),
    save: (ticket: Ticket) => this.put('ticket', ticket.id, ticket),
    list: () => this.list<Ticket>('ticket').reverse(),
    open: () => this.list<Ticket>('ticket').reverse().filter(ticket => !ticket.ended),
    active: () => this.list<Ticket>('ticket').filter(ticket => ticket.undelivered.length > 0
      || ['pending', 'running'].includes(latestAssignment(ticket)?.state ?? '')),
  }

  readonly decisions = {
    get: (id: string) => this.get<Decision>('decision', id),
    save: (decision: Decision) => this.put('decision', decision.id, decision),
    byThread: (id: string) => this.list<Decision>('decision').filter(decision => decision.threadKey === id),
  }

  readonly outbox = {
    send: (message: OutboundMessage) => {
      if (!this.get('receipt', message.id)) this.put('receipt', message.id, { message, status: 'pending' })
    },
    status: (id: string) => this.get<{ status: 'pending' | 'sent' | 'dropped' }>('receipt', id)?.status,
    withdraw: (id: string) => {
      const receipt = this.get<{ message: OutboundMessage; status: string }>('receipt', id)
      if (receipt?.status === 'pending') this.put('receipt', id, { ...receipt, status: 'dropped' })
    },
  }

  queue(input: Omit<Operation, 'state'>): void {
    if (!this.get('operation', input.id)) this.put('operation', input.id, { ...input, state: 'queued' })
  }
}

export type { Operation }
