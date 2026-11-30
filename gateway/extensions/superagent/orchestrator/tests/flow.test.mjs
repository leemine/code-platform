import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { test } from 'node:test';

async function open(db) {
  const child = spawn(process.execPath, ['dist/main.mjs', db], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let count = 0;
  async function call(method, params = {}) {
    const id = String(++count);
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false, 'coordinator closed before responding');
    const data = JSON.parse(line.value);
    assert.equal(data.id, id);
    if (!data.ok) throw Error(data.code);
    return data.result;
  }
  await call('initialize', { members: ['alice', 'bob'] });
  return {
    call,
    async close() {
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    },
  };
}

const request = (operation_id, text, owner = 'alice') => ({ operation_id, text, owner });
const route = async (side, decision) => {
  const op = await side.call('claim', { kind: 'route' });
  assert.ok(op);
  await side.call('route_result', { operation_id: op.id, decision, router_session_id: 'router-one' });
  return op;
};

test('explicit Router decisions control ticket creation, attachment and revocation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-test-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const submitted = await c('submit', request('one', 'Write the fixture'));
    assert.equal((await c('submit', request('one', 'Write the fixture'))).id, submitted.id);
    await assert.rejects(c('submit', request('one', 'Other text')), /CONFLICT/);
    await route(side, { action: 'accept', title: 'Fixture', instruction: 'Write a fixture', reason: 'New request' });
    const ticket = (await c('requests', { owner: 'alice' }))[0].ticket;
    await assert.rejects(c('ticket', { ticket_id: ticket.id, owner: 'bob' }), /NOT_FOUND/);
    await c('submit', request('two', 'Add a line to the same fixture'));
    await route(side, { action: 'attach', ticket_id: ticket.id, instruction: 'Add a line', reason: 'Same task' });
    assert.equal((await c('requests', { owner: 'alice' }))[0].ticket.id, ticket.id);
    await c('submit', request('three', 'Thanks'));
    await route(side, { action: 'ignore', reason: 'No task' });
    assert.equal((await c('requests', { owner: 'alice' }))[0].status, 'ignore');
    const work = await c('claim', { kind: 'worker' });
    assert.equal(work.kind, 'start');
    assert.equal(work.instruction, 'Write a fixture');
    await c('bound', { operation_id: work.id, session_id: 'opencode-one', project_dir: home });
    await c('report', { operation_id: work.id, report: { state: 'ready', summary: 'Done' } });
    const next = await c('claim', { kind: 'worker' });
    assert.equal(next?.session_id, 'opencode-one');
    assert.equal(next?.project_dir, home);
    await c('cancel', { owner: 'alice', ticket_id: ticket.id });
    const stop = await c('claim', { kind: 'stop' });
    assert.equal(stop?.session_id, 'opencode-one');
    await c('stopped', { operation_id: stop.id });
    await assert.rejects(c('report', { operation_id: next.id, report: { state: 'ready', summary: 'Late' } }),
      /STALE_OPERATION/);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a lost execution response stays uncertain on restart and cannot be replayed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-test-'));
  const db = join(home, 'state.sqlite');
  let side = await open(db);
  try {
    await side.call('submit', request('one', 'Write the fixture'));
    await route(side, { action: 'accept', title: 'Fixture', instruction: 'Write it', reason: 'New request' });
    const claimed = await side.call('claim', { kind: 'worker' });
    assert.equal(claimed?.kind, 'start');
    await side.close();
    side = await open(db);
    assert.equal(await side.call('claim', { kind: 'worker' }), null);
    assert.equal((await side.call('requests', { owner: 'alice' }))[0].ticket.uncertain, true);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('revocation fences dispatch and allows only stop to be retried after restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-test-'));
  const db = join(home, 'state.sqlite');
  let side = await open(db);
  try {
    await side.call('submit', request('one', 'Write the fixture'));
    await route(side, { action: 'accept', title: 'Fixture', instruction: 'Write it', reason: 'New request' });
    const work = await side.call('claim', { kind: 'worker' });
    await side.call('bound', { operation_id: work.id, session_id: 'opencode-one', project_dir: home });
    const ticket = { owner: 'alice', ticket_id: work.ticketId };
    await side.call('cancel', ticket);
    assert.equal(await side.call('dispatchable', { operation_id: work.id }), false);
    const stop = await side.call('claim', { kind: 'stop' });
    await side.close();
    side = await open(db);
    assert.equal((await side.call('ticket', ticket)).stop, 'uncertain');
    assert.equal(await side.call('claim', { kind: 'stop' }), null);
    assert.equal((await side.call('cancel', ticket)).stop, 'queued');
    const retry = await side.call('claim', { kind: 'stop' });
    assert.equal(retry.id, stop.id);
    assert.equal(retry.session_id, 'opencode-one');
    assert.equal(await side.call('claim', { kind: 'worker' }), null);
    await side.call('stopped', { operation_id: retry.id });
    assert.equal((await side.call('ticket', ticket)).stop, 'done');
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Workbench follow-up and direct conversation follow-up share only the bound Worker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-workbench-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  const alice = { owner: 'alice' };
  try {
    const initial = { ...request('one', 'Initial'), topic_id: 'topic-one', is_follow: false,
      evidence: { citation: { assetId: 'asset-a' }, content: 'fixed source bytes' } };
    const submitted = await c('workbench_message', initial);
    assert.equal((await c('workbench_message', initial)).id, submitted.id);
    await route(side, { action: 'accept', title: 'Fixture', instruction: 'Do it', reason: 'New request' });
    const work = await c('claim', { kind: 'worker' });
    assert.equal(work.reference, 'fixed source bytes');
    await c('bound', { operation_id: work.id, session_id: 'session-a', project_dir: home });
    const ticket = await c('managed_session', { ...alice, session_id: 'session-a' });
    assert.equal(ticket.id, work.ticketId);
    const panel = await c('management', { ...alice, view: 'ticket', id: ticket.id });
    assert.equal(panel.sessionId, 'session-a');
    assert.equal(panel.threads[0].tickets[0].id, ticket.id);
    assert.deepEqual(panel.channels, []);
    const [source] = await c('management', { ...alice, view: 'sources' });
    assert.deepEqual(source.dropped, []);
    assert.equal(source.stats.received, 1);
    await assert.rejects(c('managed_session', { owner: 'bob', session_id: 'session-a' }), /NOT_FOUND/);
    await c('report', { operation_id: work.id, report: { state: 'ready', summary: 'Done' } });
    const follow = { ...request('two', 'Bump'), topic_id: 'topic-one', is_follow: true };
    await assert.rejects(c('workbench_message', { ...follow, owner: 'bob' }), /NOT_FOUND/);
    const first = await c('workbench_message', follow);
    assert.equal(first.ticket.id, ticket.id);
    assert.equal((await c('workbench_message', follow)).id, first.id);
    await c('follow', { ...request('three', 'Another detail'), ticket_id: ticket.id });
    assert.equal(await c('claim', { kind: 'route' }), null);
    const resumed = await c('claim', { kind: 'worker' });
    assert.equal(resumed.session_id, 'session-a');
    await c('started_with_inputs', { operation_id: resumed.id });
    const delivery = await c('claim', { kind: 'worker' });
    assert.equal(delivery.ticketId, ticket.id);
    assert.equal(delivery.session_id, 'session-a');
    assert.deepEqual(delivery.inputs.map(input => input.text), ['Bump', 'Another detail']);
    const [room] = await c('workbench_topics', { ...alice, topic_id: 'topic-one' });
    assert.equal(room.ticket.id, ticket.id);
    assert.deepEqual(room.messages.map(message => message.text), ['Initial', 'Bump', 'Another detail']);
    assert.deepEqual(await c('workbench_topics', { owner: 'bob', topic_id: 'topic-one' }), []);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a Workbench business ruling binds to the current report and deduplicates', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-ruling-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    await c('workbench_message', { ...request('origin', 'Compare rules'), topic_id: 'review',
      evidence: { citation: { assetId: 'asset-a' }, content: 'pinned rules' } });
    await route(side, { action: 'accept', title: 'Rule review', instruction: 'Compare', reason: 'New review' });
    const work = await c('claim', { kind: 'worker' });
    await c('bound', { operation_id: work.id, session_id: 'review-session', project_dir: home });
    await c('waiting', { operation_id: work.id, question: 'Allow tool?' });
    const read = () => c('ticket', { owner: 'alice', ticket_id: work.ticketId });
    const pending = await read();
    const ruling = { ...request('choice', 'Apply published rule'), topic_id: 'review', ticket_id: work.ticketId,
      attention_id: pending.attention.id, choice: 'published' };
    await assert.rejects(c('workbench_ruling', ruling), /STALE_INTERACTION/);
    await c('report', { operation_id: work.id, report: { state: 'blocked', summary: 'Conflict', question: 'Which rule?' } });
    const blocked = await read();
    const answer = { ...ruling, attention_id: blocked.attention.id };
    const result = await c('workbench_ruling', answer);
    assert.equal(result.ticket.session_id, 'review-session');
    assert.equal((await c('workbench_ruling', answer)).id, result.id);
    await assert.rejects(c('workbench_ruling', { ...answer, operation_id: 'different-answer' }), /STALE_INTERACTION/);
    assert.equal(await c('claim', { kind: 'route' }), null);
    const delivery = await c('claim', { kind: 'worker' });
    assert.equal(delivery.session_id, 'review-session');
    assert.deepEqual(delivery.inputs.map(input => input.text), ['Apply published rule']);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

const profile = id => ({ mode: 'single', expert: { id, version: 'v1', instructions: 'Review the scoped example', skills: ['test-skill'] } });
const topic = (id, execution) => ({ ...request(id, 'Check callback'), topic_id: 'loan', execution });

test('explicit expert assistance returns to the historical topic without changing the primary binding', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-assist-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const primary = await c('workbench_message', topic('one', profile('usecase')));
    assert.equal(await c('claim', { kind: 'worker', authorized_owners: ['bob'] }), null);
    const protectedClaim = await c('claim', { kind: 'worker', authorized_owners: ['alice'] });
    await c('defer', { operation_id: protectedClaim.id });
    assert.equal(await c('claim', { kind: 'worker', authorized_owners: [] }), null);
    const work = await c('claim', { kind: 'worker', authorized_owners: ['alice'] });
    assert.equal(work.id, protectedClaim.id);
    assert.equal(work.execution.expert.id, 'usecase');
    await c('bound', { operation_id: work.id, session_id: 'primary', project_dir: home });
    await c('report', { operation_id: work.id, report: { state: 'ready', summary: 'Original use case' } });
    const follow = { ...topic('two', profile('review')), is_follow: true };
    const accepted = await c('workbench_message', follow);
    assert.equal(accepted.ticket.id, primary.ticket.id);
    assert.equal((await c('workbench_message', follow)).id, accepted.id);
    const assist = await c('claim', { kind: 'worker' });
    assert.equal(assist.kind, 'assist');
    assert.equal(assist.execution.expert.id, 'review');
    assert.equal(assist.session_id, undefined);
    await c('bound', { operation_id: assist.id, session_id: 'assist', project_dir: home });
    await c('report', { operation_id: assist.id, report: { state: 'ready', summary: 'Additional check' } });
    const [room] = await c('workbench_topics', { owner: 'alice', topic_id: 'loan' });
    assert.equal(room.ticket.session_id, 'primary');
    assert.equal(room.ticket.report.summary, 'Original use case');
    assert.deepEqual(room.reports.map(report => report.expertId), ['usecase', 'review']);
    assert.equal(await c('claim', { kind: 'route' }), null);
    assert.equal(await c('claim', { kind: 'worker' }), null);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('four room tickets obey accepted prerequisites and share pinned versions with an authorized decider', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-room-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const { id } = await c('workbench_room_create', { owner: 'alice', operation_id: 'room-one', title: 'Loan', project: 'loan-code' });
    const alice = { owner: 'alice', room_id: id };
    const bob = { owner: 'bob', room_id: id };
    await assert.rejects(c('workbench_room', bob), /NOT_FOUND/);
    await c('workbench_room_members', { ...alice, member: { id: 'bob', role: 'member' } });
    await c('workbench_room_message', { ...bob, operation_id: 'note', text: 'Clarify callback rules' });
    await c('workbench_room_message', { ...bob, operation_id: 'note', text: 'Clarify callback rules' });
    await assert.rejects(c('workbench_room_decide', { ...bob, choice: 'partial_notice' }), /FORBIDDEN/);
    await c('workbench_room_members', { ...alice, member: { id: 'bob', role: 'decider' } });
    await c('workbench_room_decide', { ...bob, choice: 'partial_notice' });
    const evidence = { citation: { useCaseId: 'UC-LCP-037', revisionId: 'r1' }, content: 'Synthetic loan facts' };
    const drafts = ['Use case', 'Prototype', 'Design', 'Acceptance'].map(title => ({
      title, text: 'Check the synthetic loan', evidence, execution: profile('loan-skill'),
    }));
    const tickets = await c('workbench_room_split', { ...alice, drafts });
    assert.deepEqual((await c('workbench_room_split', { ...alice, drafts })).map(item => item.ticketId),
      tickets.map(item => item.ticketId));
    const claim = () => c('claim', { kind: 'worker' });
    const read = () => c('workbench_room', bob);
    const report = async op => {
      await c('bound', { operation_id: op.id, session_id: 'session-' + op.ticketId, project_dir: home });
      await c('report', { operation_id: op.id, report: { state: 'ready', summary: op.title } });
    };
    const accept = async (i, versions) => c('workbench_room_accept', {
      ...bob, ticket_id: tickets[i].ticketId, version: versions[i].report.at,
    });
    const first = await claim();
    assert.equal(first.ticketId, tickets[0].ticketId);
    assert.equal(first.reference, evidence.content);
    assert.equal(await claim(), null);
    await report(first);
    assert.equal(await claim(), null);
    await accept(0, (await read()).tickets);
    const parallel = [await claim(), await claim()];
    assert.deepEqual(parallel.map(op => op.ticketId), tickets.slice(1, 3).map(ticket => ticket.ticketId));
    assert.equal(parallel[0].prerequisites[0].summary, 'Use case');
    await report(parallel[0]);
    await accept(1, (await read()).tickets);
    assert.equal(await claim(), null);
    await report(parallel[1]);
    await accept(2, (await read()).tickets);
    const final = await claim();
    assert.equal(final.ticketId, tickets[3].ticketId);
    assert.deepEqual(final.prerequisites.map(item => item.summary), ['Prototype', 'Design']);
    await report(final);
    await assert.rejects(c('workbench_room_accept', { ...bob, ticket_id: final.ticketId, version: 'stale' }), /STALE_INTERACTION/);
    await accept(3, (await read()).tickets);
    assert.equal((await read()).archived.by, 'bob');
    const [archive] = await c('workbench_room_archives', bob);
    assert.equal(archive.sections[0].ticketId, tickets[0].ticketId);
    assert.equal(archive.sections[3].body, 'Acceptance');
    assert.equal((await read()).messages.length, 1);
    await c('workbench_room_members', { ...alice, member: { id: 'bob' } });
    await assert.rejects(read(), /NOT_FOUND/);
    assert.deepEqual(await c('workbench_room_archives', { owner: 'bob' }), []);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('Team first assignment and native group mentions keep ownership and Ticket identity', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-team-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const origin = await c('workbench_message', topic('initial', { mode: 'team', group: true }));
    assert.equal(await c('claim', { kind: 'route' }), null);
    const work = await c('claim', { kind: 'worker' });
    assert.deepEqual(work.execution, { mode: 'team', group: true });
    await c('bound', { operation_id: work.id, session_id: 'native-team-group', project_dir: home });
    await c('team_task', { operation_id: work.id, task: { task_id: 'native-task', assignee: 'reviewer', status: 'in_progress' } });
    await c('report', { operation_id: work.id, report: { state: 'ready', summary: 'Native team summary' } });
    const [room] = await c('workbench_topics', { owner: 'alice', topic_id: 'loan' });
    assert.equal(room.ticket.id, origin.ticket.id);
    assert.equal(room.ticket.teamTasks['native-task'].assignee, 'reviewer');
    await assert.rejects(c('workbench_message', { ...topic('second'), owner: 'bob', is_follow: true, mention: 'reviewer' }), /NOT_FOUND/);
    await c('workbench_message', { ...topic('second'), is_follow: true, mention: 'reviewer' });
    await c('workbench_message', { ...topic('third'), is_follow: true, mention: 'other' });
    const claimDelivery = async () => {
      let next = await c('claim', { kind: 'worker' });
      assert.ok(next);
      if (next.kind === 'start') {
        await c('started_with_inputs', { operation_id: next.id });
        next = await c('claim', { kind: 'worker' });
      }
      assert.equal(next.kind, 'deliver');
      assert.equal(next.session_id, 'native-team-group');
      assert.equal(next.inputs.length, 1);
      return next;
    };
    const review = await claimDelivery();
    assert.equal(review.inputs[0].mention, 'reviewer');
    await c('delivered', { operation_id: review.id });
    await assert.rejects(c('report', { operation_id: review.id, report: { state: 'ready', summary: 'Wrong sender' },
      group_reply: { sender: 'other', messageId: 'native-reply' } }), /CONFLICT/);
    await c('report', { operation_id: review.id, report: { state: 'ready', summary: 'Review receipt' },
      group_reply: { sender: 'reviewer', messageId: 'native-reply' } });
    const [updated] = await c('workbench_topics', { owner: 'alice', topic_id: 'loan' });
    assert.deepEqual(updated.reports.at(-1).groupReply, { sender: 'reviewer', messageId: 'native-reply' });
    const other = await claimDelivery();
    assert.equal(other.inputs[0].mention, 'other');
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});
