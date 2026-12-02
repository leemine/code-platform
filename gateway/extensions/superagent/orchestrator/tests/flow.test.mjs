import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { test } from 'node:test';

async function open(db, members = ['alice', 'bob'], projectScope = 'p', reviewRooms = []) {
  const child = spawn(process.execPath, ['dist/main.mjs', db], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let count = 0;
  async function call(method, params = {}) {
    const id = String(++count);
    if (method.startsWith('workbench_room')) params = { project_scope: projectScope, ...params };
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false, 'coordinator closed before responding');
    const data = JSON.parse(line.value);
    assert.equal(data.id, id);
    if (!data.ok) throw Error(data.code);
    return data.result;
  }
  await call('initialize', { members, review_rooms: reviewRooms });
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
  const side = await open(join(home, 'state.sqlite'), ['alice', 'bob', 'carol'], 'loan-code');
  const c = side.call;
  try {
    const { id } = await c('workbench_room_create', { owner: 'alice', operation_id: 'room-one', title: 'Loan', project: 'loan-code' });
    const alice = { owner: 'alice', room_id: id };
    const bob = { owner: 'bob', room_id: id };
    await assert.rejects(c('workbench_room', bob), /NOT_FOUND/);
    await c('workbench_room_members', { ...alice, member: { id: 'bob', role: 'member' } });
    await c('workbench_room_members', { ...alice, member: { id: 'carol', role: 'member' } });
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
    const report = async (op, beforeReady) => {
      await c('bound', { operation_id: op.id, session_id: 'session-' + op.ticketId, project_dir: home });
      if (beforeReady) await beforeReady();
      await c('report', { operation_id: op.id, report: { state: 'ready', summary: op.title } });
    };
    const accept = async (i, versions) => c('workbench_room_accept', {
      ...bob, ticket_id: tickets[i].ticketId, version: versions[i].report.at,
    });
    const first = await claim();
    assert.equal(first.ticketId, tickets[0].ticketId);
    assert.equal(first.reference, evidence.content);
    assert.equal(await claim(), null);
    const carol = { owner: 'carol', room_id: id };
    await report(first, async () => {
      await c('waiting', { operation_id: first.id, question: 'Private worker approval?' });
      assert.ok((await c('workbench_room', alice)).tickets[0].report);
      assert.equal((await read()).tickets[0].report, undefined);
      assert.equal((await c('workbench_room', carol)).tickets[0].report, undefined);
    });
    const pending = (await c('workbench_room', carol)).tickets[0];
    assert.equal(pending.report, undefined);
    assert.equal(pending.accepted, undefined);
    const [listed] = await c('workbench_rooms', carol);
    assert.deepEqual(Object.keys(listed).sort(), ['id', 'latestSeq', 'owner', 'readSeq', 'title', 'unreadCount', 'unreadMentions']);
    assert.equal(await claim(), null);
    await accept(0, (await read()).tickets);
    const published = (await c('workbench_room', carol)).tickets[0];
    assert.equal(published.accepted.summary, first.title);
    assert.equal(published.report, undefined);
    assert.equal((await read()).tickets[0].report, undefined);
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

test('room sequence, real mentions and read progress are scoped by membership and actor', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-room-'));
  const db = join(home, 'state.sqlite');
  let side = await open(db, ['alice', 'bob', 'carol']);
  const c = (...args) => side.call(...args);
  try {
    const create = operation_id => c('workbench_room_create', { owner: 'alice', operation_id, title: 'Project', project: 'p' });
    const { id } = await create('main');
    const isolated = await create('other');
    const alice = { owner: 'alice', room_id: id };
    const bob = { owner: 'bob', room_id: id };
    const invite = role => c('workbench_room_members', { ...alice, member: { id: 'bob', role } });
    const history = (actor, args) => c('workbench_room_history', { ...actor, ...args });
    const read = (actor, seq) => c('workbench_room_read', { ...actor, seq });
    const send = (actor, operation_id, text, mentions) => c('workbench_room_message', { ...actor, operation_id, text, mentions });
    await assert.rejects(history(bob), /NOT_FOUND/);
    await assert.rejects(send(alice, 'before', 'uninvited', ['bob']), /BAD_REQUEST/);
    assert.equal((await send(alice, 'before', 'earlier')).seq, 1);
    await invite('member');
    assert.deepEqual((await history(bob)).messages.map(m => m.text), ['earlier']);
    assert.equal((await history(bob)).readSeq, 1);
    assert.equal((await send({ ...alice, room_id: isolated.id }, 'before', 'other room')).seq, 1);
    const second = await send(alice, 'm', '  review  ', ['bob', 'alice', 'bob']);
    assert.equal(second.seq, 2);
    assert.equal(second.accepted, true);
    assert.deepEqual(await send(alice, 'm', 'review', ['alice', 'bob']), second);
    await assert.rejects(send(alice, 'm', 'review', ['bob']), /CONFLICT/);
    await assert.rejects(send(alice, 'm', 'changed', ['alice', 'bob']), /CONFLICT/);
    await assert.rejects(send(bob, 'bad', 'mention', ['carol']), /BAD_REQUEST/);
    await assert.rejects(send(bob, 'bad', 'mention', ['team-worker']), /BAD_REQUEST/);
    const third = await send(bob, 'm', 'ack', ['alice']);
    assert.equal(third.seq, 3);
    assert.notEqual(third.id, second.id);
    for (const actor of [alice, bob]) {
      const page = await history(actor, { after: 1, limit: 1 });
      assert.equal(page.latestSeq, 3);
      assert.equal(page.hasMore, true);
      assert.equal(page.unreadCount, 1);
      assert.equal(page.unreadMentions, 1);
      assert.deepEqual(page.messages, [{ id: second.id, actor: 'alice', at: page.messages[0].at,
        text: 'review', seq: 2, mentions: ['alice', 'bob'] }]);
      assert.deepEqual((await history(actor, { after: 2 })).messages.map(m => m.id), [third.id]);
      assert.equal((await history(actor, { after: 2 })).hasMore, false);
    }
    assert.equal((await c('workbench_rooms', { owner: 'bob' }))[0].unreadMentions, 1);
    assert.deepEqual(await read(bob, 2), { readSeq: 2 });
    assert.deepEqual(await read(bob, 1), { readSeq: 2 });
    assert.deepEqual(await read(alice, 0), { readSeq: 0 });
    assert.equal((await history(bob)).unreadCount, 0);
    assert.equal((await history(alice)).unreadMentions, 1);
    for (const seq of [-1, 1.5, 4, Number.MAX_SAFE_INTEGER + 1, '2']) await assert.rejects(read(bob, seq), /BAD_REQUEST/);
    for (const args of [{ after: -1 }, { after: Number.MAX_SAFE_INTEGER + 1 }, { limit: 0 }, { limit: 101 }]) {
      await assert.rejects(history(bob, args), /BAD_REQUEST/);
    }
    await invite('decider');
    assert.equal((await history(bob)).readSeq, 2);
    await side.close();
    side = await open(db, ['alice', 'bob', 'carol']);
    assert.equal((await history(bob)).readSeq, 2);
    assert.deepEqual(await send(alice, 'm', 'review', ['alice', 'bob']), second);
    await invite();
    for (const action of [() => history(bob), () => read(bob, 3), () => send(bob, 'm', 'ack', ['alice'])]) {
      await assert.rejects(action(), /NOT_FOUND/);
    }
    assert.deepEqual(await c('workbench_rooms', { owner: 'bob' }), []);
    await assert.rejects(send(alice, 'removed', 'revoked', ['bob']), /BAD_REQUEST/);
    assert.deepEqual(await send(alice, 'm', 'review', ['bob', 'alice']), second);
    await send(alice, 'removed', 'after removal');
    await invite('member');
    const rejoined = await history(bob);
    assert.equal(rejoined.readSeq, 4);
    assert.equal(rejoined.messages.length, 4);
    assert.equal(rejoined.unreadMentions, 0);
    await send(alice, 'again', 'ping', ['bob']);
    assert.equal((await history(bob)).unreadMentions, 1);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('legacy room messages retain their IDs and insertion order across migration, retries and restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-room-legacy-'));
  const db = join(home, 'state.sqlite');
  let side = await open(db);
  const c = (...args) => side.call(...args);
  try {
    const { id } = await c('workbench_room_create', { owner: 'alice', operation_id: 'legacy', title: 'Legacy room', project: 'p' });
    const alice = { room_id: id, owner: 'alice' };
    await side.close();
    const legacy = new DatabaseSync(db);
    const insert = legacy.prepare("INSERT INTO record(kind,key,value) VALUES('workbench-room-message',?,?)");
    const ids = ['one', 'two'].map((text, index) => {
      const messageId = createHash('sha256').update(JSON.stringify(['room-message', id, 'alice', text])).digest('hex').slice(0, 32);
      insert.run(messageId, JSON.stringify({ id: messageId, roomId: id, actor: 'alice', text,
        at: index === 0 ? '2026-02-01T00:00:00Z' : '2026-01-01T00:00:00Z' }));
      return messageId;
    });
    legacy.close();
    side = await open(db);
    const retry = await c('workbench_room_message', { ...alice, operation_id: 'one', text: 'one' });
    assert.deepEqual(retry, { accepted: true, id: ids[0], seq: 1 });
    const expected = ids.map((id, i) => ({ id, seq: i + 1, mentions: [] }));
    const history = await c('workbench_room_history', alice);
    assert.deepEqual(history.messages.map(({ id, seq, mentions }) => ({ id, seq, mentions })), expected);
    const view = await c('workbench_room', alice);
    assert.deepEqual(view.messages.map(message => message.roomId), [id, id]);
    assert.deepEqual(view.messages.map(({ roomId, ...message }) => message), history.messages);
    assert.equal((await c('workbench_room_message', { ...alice, operation_id: 'three', text: 'new' })).seq, 3);
    await side.close();
    side = await open(db);
    assert.deepEqual((await c('workbench_room_history', alice)).messages.map(m => m.seq), [1, 2, 3]);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('bounded room pages deliver all messages even when a full page would exceed the stdio frame', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-room-large-'));
  const side = await open(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const { id } = await c('workbench_room_create', { owner: 'alice', operation_id: 'large', title: 'Large room', project: 'p' });
    const alice = { room_id: id, owner: 'alice' };
    const body = String.fromCharCode(1).repeat(12000);
    for (let n = 1; n <= 12; n++) await c('workbench_room_message', { ...alice, operation_id: String(n), text: body });
    const first = await c('workbench_room_history', alice);
    assert.equal(first.hasMore, true);
    assert.ok(first.messages.length > 0 && first.messages.length < 12);
    const last = await c('workbench_room_history', { ...alice, after: first.messages.at(-1).seq });
    assert.equal(last.hasMore, false);
    assert.deepEqual([...first.messages, ...last.messages].map(m => m.seq), Array.from({ length: 12 }, (_, i) => i + 1));
    const summary = await c('workbench_room', alice);
    assert.equal(summary.messages.at(-1).seq, 12);
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 1024 * 1024);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a Gateway project change isolates rooms in the same database and preserves pre-upgrade retries', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-room-project-'));
  const db = join(home, 'state.sqlite');
  const accounts = ['alice', 'bob'];
  let side = await open(db, accounts, 'P1');
  const c = (...args) => side.call(...args);
  const owner = { owner: 'alice' };
  const create = { ...owner, operation_id: 'same-op', title: 'Field review' };
  const operation = { operation_id: 'same-message', text: 'before upgrade' };
  const oldKey = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
  const legacyId = oldKey('room', 'alice', 'same-op');
  const legacyMessageId = oldKey('room-message', legacyId, 'alice', 'same-message');
  try {
    await side.close();
    const legacy = new DatabaseSync(db);
    const insert = legacy.prepare('INSERT INTO record(kind,key,value) VALUES(?,?,?)');
    const room = { id: legacyId, project: 'P1', owner: 'alice', members: [{ id: 'bob', role: 'member' }],
      title: create.title, archived: { by: 'alice', at: 'v1' },
      tickets: [{ ticketId: 't1', title: 'Published', topicId: 'old', dependencies: [] }],
      accepted: { t1: { by: 'alice', at: 'v1', version: 'v1', summary: 'Project one summary' } } };
    insert.run('workbench-room', legacyId, JSON.stringify(room));
    insert.run('workbench-room', 'unknown', JSON.stringify({ ...room, id: 'unknown', project: undefined }));
    insert.run('workbench-room-message', legacyMessageId, JSON.stringify({ id: legacyMessageId, roomId: legacyId,
      actor: 'alice', text: operation.text, at: '2026-01-01T00:00:00Z' }));
    legacy.close();
    side = await open(db, accounts, 'P1');
    const p1 = { ...owner, room_id: legacyId };
    assert.equal((await c('workbench_room_create', create)).id, legacyId);
    assert.deepEqual(await c('workbench_room_message', { ...p1, ...operation }), { accepted: true, id: legacyMessageId, seq: 1 });
    const visible = await c('workbench_room', p1);
    const summary = await c('workbench_room', { ...p1, include_messages: false });
    const { messages, ...metadata } = visible;
    assert.deepEqual(summary, metadata);
    assert.equal(messages[0].id, legacyMessageId);
    assert.equal((await c('workbench_room_archives', { owner: 'bob' }))[0].sections[0].body, 'Project one summary');
    assert.deepEqual((await c('workbench_rooms', owner)).map(r => r.id), [legacyId]);
    await assert.rejects(c('workbench_room', { ...owner, room_id: 'unknown' }), /NOT_FOUND/);
    await assert.rejects(c('workbench_rooms', { ...owner, project_scope: undefined }), /BAD_REQUEST/);
    await side.close();
    side = await open(db, accounts, 'P2');
    for (const actor of accounts) {
      const target = { owner: actor, room_id: legacyId };
      assert.deepEqual(await c('workbench_rooms', { owner: actor }), []);
      assert.deepEqual(await c('workbench_room_archives', { owner: actor }), []);
      for (const [method, args] of [
        ['workbench_room', {}], ['workbench_room_history', {}], ['workbench_room_archives', {}],
        ['workbench_room_message', operation], ['workbench_room_read', { seq: 1 }],
        ['workbench_room_members', { member: { id: 'bob' } }], ['workbench_room_decide', { choice: 'partial_notice' }],
        ['workbench_room_split', {}], ['workbench_room_accept', { ticket_id: 't1', version: 'v1' }],
      ]) await assert.rejects(c(method, { ...target, ...args }), /NOT_FOUND/);
    }
    await assert.rejects(c('workbench_room_create', { ...create, project: 'P1' }), /BAD_REQUEST/);
    const p2 = await c('workbench_room_create', create);
    assert.notEqual(p2.id, legacyId);
    assert.equal(p2.project, 'P2');
    assert.equal((await c('workbench_room_create', create)).id, p2.id);
    const sent = await c('workbench_room_message', { ...owner, room_id: p2.id, ...operation });
    assert.notEqual(sent.id, legacyMessageId);
    assert.equal(sent.seq, 1);
    await side.close();
    side = await open(db, accounts, 'P1');
    assert.equal((await c('workbench_room_create', create)).id, legacyId);
    assert.equal((await c('workbench_room_message', { ...p1, ...operation })).id, legacyMessageId);
    assert.deepEqual((await c('workbench_room_history', p1)).messages.map(m => m.id), [legacyMessageId]);
    await assert.rejects(c('workbench_room_history', { ...owner, room_id: p2.id }), /NOT_FOUND/);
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
    await c('bound', { operation_id: work.id, session_id: 'native-team-group', project_dir: home, project_scope: 'p' });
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
    const roomForReceipts = await c('workbench_room_create', { owner: 'alice', title: 'Receipts', operation_id: 'room' });
    const candidates = await c('workbench_room_receipt_candidates', { owner: 'alice', room_id: roomForReceipts.id });
    assert.deepEqual(candidates.candidates, []);
    const other = await claimDelivery();
    assert.equal(other.inputs[0].mention, 'other');
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('published receipts identify primary and assist sessions and grant read access for one group membership', async () => {
  const home = await mkdtemp(join(tmpdir(), 'shared-worker-grants-'));
  const db = join(home, 'state.sqlite');
  const accounts = ['alice', 'bob', 'carol'];
  let side = await open(db, accounts);
  const c = (...args) => side.call(...args);
  try {
    const room = await c('workbench_room_create', { owner: 'alice', operation_id: 'group', title: 'Project' });
    const another = await c('workbench_room_create', { owner: 'alice', operation_id: 'another', title: 'Other' });
    const alice = { owner: 'alice', room_id: room.id };
    const bob = { owner: 'bob', room_id: room.id };
    const carol = { owner: 'carol', room_id: room.id };
    const roster = (id, role) => c('workbench_room_members', { ...alice, member: { id, role } });
    await roster('bob', 'decider');
    await roster('carol', 'member');
    const primary = await c('workbench_message', topic('one', profile('usecase')));
    const ticketId = primary.ticket.id;
    const finish = async (session, summary, project = 'p') => {
      const op = await c('claim', { kind: 'worker' });
      const bind = { operation_id: op.id, session_id: session, project_dir: home };
      if (project) bind.project_scope = project;
      if (op.kind === 'assist') bind.runtime_project = 'bound-assist-workspace';
      await c('bound', bind);
      await c('bound', bind);
      await c('report', { operation_id: op.id, report: { state: 'ready', summary } });
      return op;
    };
    const first = await finish('worker-private-main', 'Primary ready');
    await c('workbench_message', { ...topic('two', profile('review')), is_follow: true });
    const assistant = await finish('worker-private-assist', 'Peer ready');
    await c('workbench_message', { ...topic('three', profile('usecase')), is_follow: true });
    const resumed = await c('claim', { kind: 'worker' });
    assert.equal(resumed.kind, 'start');
    await c('started_with_inputs', { operation_id: resumed.id });
    const delivery = await c('claim', { kind: 'worker' });
    assert.equal(delivery.kind, 'deliver');
    await c('delivered', { operation_id: delivery.id });
    await c('report', { operation_id: delivery.id, report: { state: 'ready', summary: 'Updated primary' } });
    const topicRecords = await c('workbench_topics', { owner: 'alice', topic_id: 'loan' });
    const reported = topicRecords[0].reports.map(item => item.id);
    assert.deepEqual(reported, [first.id, assistant.id, delivery.id]);

    const candidates = await c('workbench_room_receipt_candidates', { ...alice, limit: 1 });
    assert.equal(candidates.candidates[0].operationId, delivery.id);
    const rest = await c('workbench_room_receipt_candidates', { ...alice, before: candidates.nextCursor });
    assert.deepEqual(rest.candidates.map(item => [item.operationId, item.kind, item.topicId]), [
      [assistant.id, 'assist', 'loan'], [first.id, 'primary', 'loan']]);
    assert.ok(!JSON.stringify(candidates).includes('worker-private-'));
    for (const method of ['workbench_room_receipt_candidates','workbench_room_publish','workbench_room_access']) {
      await assert.rejects(c(method, bob), /FORBIDDEN/);
    }
    const publish = (args, operation_id, ticket_id = ticketId) => c('workbench_room_publish', { ...args, operation_id, ticket_id });
    await assert.rejects(publish(alice, assistant.id, 'another-ticket'), /NOT_FOUND/);
    const bobOwnRoom = await c('workbench_room_create', { owner: 'bob', operation_id: 'mine', title: 'Mine' });
    await assert.rejects(publish({ owner: 'bob', room_id: bobOwnRoom.id }, assistant.id), /NOT_FOUND/);
    assert.deepEqual((await c('workbench_room_receipts', bob)).receipts, []);
    const published = (await publish(alice, first.id)).receipt;
    assert.equal((await publish(alice, first.id)).receipt.id, published.id);
    const secondMain = (await publish(alice, delivery.id)).receipt;
    const peer = (await publish(alice, assistant.id)).receipt;
    const other = (await publish({ ...alice, room_id: another.id }, first.id)).receipt;
    const resolve = (args, receipt, expected_version) => c('workbench_room_resolve',
      { ...args, receipt_id: receipt.id, expected_version });
    const list = await c('workbench_room_receipts', bob);
    assert.equal(list.canPublish, false);
    assert.deepEqual(list.receipts.map(item => item.executor), [
      {id:'review',version:'v1'}, {id:'usecase',version:'v1'}, {id:'usecase',version:'v1'},
    ]);
    assert.deepEqual(list.receipts.map(item => [item.summary, item.canView]),
      [['Peer ready', false], ['Updated primary', false], ['Primary ready', false]]);
    assert.ok(list.receipts.every(item => !('grantedMembers' in item) && !('accessVersions' in item)));
    assert.ok(!JSON.stringify(list).includes('worker-private-'));
    const regularView = JSON.stringify(await c('workbench_room', bob));
    assert.ok(!regularView.includes('worker-private-') && !regularView.includes(published.id));
    await assert.rejects(resolve(bob, published), /FORBIDDEN/);
    await assert.rejects(resolve(bob, other), /NOT_FOUND/);
    const assistLocator = await resolve(alice, peer);
    assert.equal(assistLocator.sessionId, 'worker-private-assist');
    assert.equal(assistLocator.runtimeProject, 'bound-assist-workspace');
    assert.ok(!JSON.stringify(list).includes('bound-assist-workspace'));

    const mutate = (receipt, enabled, command_id, expected_version) => c('workbench_room_access', {
      ...alice, receipt_id: receipt.id, viewer_id: 'bob', enabled, command_id, expected_version,
    });
    const grant = await mutate(published, true, 'grant1', published.accessVersions.bob);
    assert.deepEqual(grant.receipt.grantedMembers, ['bob']);
    const memberAuth = await resolve(bob, published);
    assert.equal(memberAuth.sessionId, 'worker-private-main');
    assert.equal((await resolve(bob, secondMain)).authorizationVersion, memberAuth.authorizationVersion);
    await assert.rejects(resolve(bob, peer), /FORBIDDEN/);
    await assert.rejects(resolve(carol, published), /FORBIDDEN/);
    await c('workbench_room_members', { ...alice, room_id: another.id, member:{id:'bob', role:'member'} });
    await assert.rejects(resolve({ ...bob, room_id: another.id }, other), /FORBIDDEN/);
    assert.equal((await mutate(published, true, 'grant1', published.accessVersions.bob)).receipt.accessVersions.bob,
      grant.receipt.accessVersions.bob);
    await assert.rejects(mutate(published, false, 'grant1', published.accessVersions.bob), /CONFLICT/);
    const revoked = await mutate(published, false, 'revoke', grant.receipt.accessVersions.bob);
    assert.deepEqual(revoked.receipt.grantedMembers, []);
    await assert.rejects(resolve(bob, published, memberAuth.authorizationVersion), /FORBIDDEN/);
    await mutate(published, true, 'grant1', published.accessVersions.bob);
    assert.deepEqual((await mutate(published, false, 'revoke', grant.receipt.accessVersions.bob)).receipt.grantedMembers, []);
    await assert.rejects(mutate(published, true, 'late-first-arrival', published.accessVersions.bob), /STALE_INTERACTION/);
    await mutate(published, true, 'grant2', revoked.receipt.accessVersions.bob);
    await assert.rejects(resolve(bob, published, memberAuth.authorizationVersion), /FORBIDDEN/);
    const current = await resolve(bob, published);
    await side.close();
    side = await open(db, accounts);
    assert.equal((await resolve(bob, published, current.authorizationVersion)).sessionId, memberAuth.sessionId);
    await roster('bob', 'member');
    assert.equal((await resolve(bob, published)).authorizationVersion, current.authorizationVersion);
    await roster('bob');
    await assert.rejects(resolve(bob, published), /NOT_FOUND/);
    await roster('bob', 'member');
    await assert.rejects(resolve(bob, published), /FORBIDDEN/);
    await assert.rejects(mutate(published, true, 'late-membership', current.authorizationVersion), /STALE_INTERACTION/);
    await mutate(published, true, 'grant2', revoked.receipt.accessVersions.bob);
    await assert.rejects(resolve(bob, published), /FORBIDDEN/);

    for (const [label, scope] of [['legacy', null], ['foreign', 'P2']]) {
      const result = await c('workbench_message', { ...topic(label, profile('usecase')), topic_id: label });
      const work = await finish('private-' + label, label, scope);
      await assert.rejects(publish(alice, work.id, result.ticket.id), /NOT_FOUND/);
    }
    assert.equal((await c('workbench_room_receipt_candidates', alice)).candidates.length, 3);
    await assert.rejects(resolve({ ...alice, project_scope: 'P2' }, published), /NOT_FOUND/);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('same actor routes within a room and shares one independent summary without waking the room worker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'scoped-workbench-'));
  const db = join(home, 'state.sqlite');
  const side = await open(db);
  const c = side.call;
  try {
    const room = await c('workbench_room_create', { owner: 'alice', operation_id: 'room', title: 'QA' });
    const alice = { owner: 'alice', room_id: room.id };
    const bob = { owner: 'bob', room_id: room.id };
    await c('workbench_room_members', { ...alice, member: { id: 'bob', role: 'member' } });
    const roomRoute = id => c('workbench_room_route', { ...bob, operation_id: id, text: 'Verify notice' });
    const decide = (op, decision) => c('route_result', { operation_id: op.id, router_session_id: 'router', decision });
    const newGroup = await roomRoute('6a38cab0-e749-45d9-aded-d27f122d95a5');
    await route(side, { action: 'accept', title: 'QA', instruction: 'verify', reason: 'new' });
    const group = (await c('requests', bob)).find(it => it.id === newGroup.id).ticket.id;
    async function finish(session, summary) {
      const op = await c('claim', { kind: 'worker' });
      await c('bound', { operation_id: op.id, session_id: session, project_dir: home, project_scope: 'p' });
      if (op.modelRoom) {
        const grant = { operation_id: op.id, session_id: session, owner: op.owner, project_scope: 'p', room_id: room.id };
        assert.equal(await c('worker_model_allowed', grant), true);
        for (const changed of [{session_id:'other'}, {owner:'other'}, {project_scope:'other'}, {room_id:'other'}]) {
          assert.equal(await c('worker_model_allowed', {...grant, ...changed}), false);
        }
      }
      await c('report', { operation_id: op.id, report: { state: 'ready', summary } });
      await assert.rejects(c('worker_model_allowed', {operation_id: op.id}), /STALE_OPERATION/);
      return op.id;
    }
    await finish('group-session', 'original');
    const source = await c('workbench_message', { ...topic('source', profile('usecase')), topic_id:'source' });
    const sourceOp = await finish('source-session', 'public assumptions');
    const published = (await c('workbench_room_publish', { ...alice, operation_id:sourceOp, ticket_id:source.ticket.id })).receipt;
    const trial = { ...bob, operation_id:'693ac346-df4a-44a4-93c4-8db35341caeb', receipt_id:published.id,
      version:published.at, excerpt:'assumptions', text:'recalculate', execution:profile('usecase') };
    await assert.rejects(c('workbench_room_personal_trial',{...trial, excerpt:'not published'}),/STALE_INTERACTION/);
    const p = await c('workbench_room_personal_trial', trial);
    assert.deepEqual(await c('workbench_room_personal_trial', trial),p);
    const operationId = await finish('personal-session', 'private preamble. selected conclusion');
    const [{reports}] = await c('workbench_topics', {owner:'bob',topic_id:p.topicId});
    await roomRoute('c0836d8f-a728-495b-a640-5b3f83131a8e');
    const op = await c('claim', { kind:'route' });
    assert.deepEqual(op.tickets.map(t => t.id), [group]);
    await assert.rejects(decide(op,{action:'attach',ticket_id:p.ticketId,instruction:'verify',reason:'same'}),/NOT_FOUND/);
    await decide(op,{action:'ignore',reason:'end probe'});
    await c('workbench_message', {owner:'bob',topic_id:'probe-p', operation_id:'probe-p', text:'probe'});
    const privateRoute = await c('claim',{kind:'route'});
    assert.deepEqual(privateRoute.tickets.map(t => t.id),[p.ticketId]);
    await decide(privateRoute,{action:'ignore',reason:'end probe'});
    const fingerprint = () => c('ticket', {owner:'bob',ticket_id:group});
    const before = await fingerprint();
    const fields = {operation_id:operationId, version:reports[0].at, summary:'selected conclusion'};
    await assert.rejects(c('workbench_room_share_summary',{...alice,...fields}),/NOT_FOUND/);
    const result = await c('workbench_room_share_summary',{...bob,...fields});
    assert.deepEqual(await c('workbench_room_share_summary',{...bob,...fields}),result);
    const list = await c('workbench_room_receipts', alice);
    assert.deepEqual(list.receipts,[result.receipt,published]);
    assert.equal(result.receipt.author,'bob');
    assert.equal(result.receipt.canView,false);
    assert.equal(result.receipt.ticketId,undefined);
    const checklists = who => c('workbench_room_checklist',{...who,action:'list',data:{task:'到账通知'}});
    const act = (who,action,data) => c('workbench_room_checklist',{...who,action,data});
    const excerpt = {kind:'receipt',id:result.receipt.id,version:result.receipt.at,excerpt:result.receipt.summary};
    const content = {title:'到账通知',condition:'可能重复投递',exception:'分次到账',items:[
      {action:'同一笔 600 元事件投递两次',expected:'仅一笔有效流水'},
      {action:'同一订单分次到账 400 和 200',expected:'两笔流水，合计 600 元'}]};
    const create = {command:randomUUID(),source:excerpt,content};
    await assert.rejects(act(bob,'create',{...create,source:{...excerpt,excerpt:'unshared private data'}}),/STALE_INTERACTION/);
    const candidate = await act(bob,'create',create);
    assert.deepEqual(await act(bob,'create',create),candidate);
    const current = async () => (await checklists(bob)).candidates.find(x=>x.id===candidate.id);
    const move = async (who,action,fields={}) => act(who,action,{command:randomUUID(),id:candidate.id,rev:(await current()).rev,...fields});
    await move(bob,'submit',{content});
    assert.deepEqual((await checklists(alice)).assets,[]);
    await assert.rejects(move(bob,'review',{reason:'self'}),/FORBIDDEN/);
    await move(alice,'return',{reason:'注明反例'});
    await move(bob,'submit',{content});
    await move(alice,'review',{reason:'两类事件覆盖完整'});
    await assert.rejects(move(bob,'publish'),/FORBIDDEN/);
    await move(alice,'publish');
    const version = (await checklists(bob)).assets[0].id;
    assert.equal((await checklists(bob)).assets[0].recommended,true);
    const definition = {title:'重复事件核对',checklistVersion:version,inputs:['事件列表'],steps:['按事件号去重'],
      execution:{mode:'code'},reviewerRole:'owner'};
    const createTemplate = {command:randomUUID(),definition};
    await assert.rejects(act(bob,'define_template',createTemplate),/FORBIDDEN/);
    const template = await act(alice,'define_template',createTemplate);
    assert.deepEqual(await act(alice,'define_template',createTemplate),template);
    const input = {version:template.id,values:['T1、T1'],reviewer:'alice'};
    const preview = await act(bob,'preview_template',input);
    assert.deepEqual(preview.inputs,[{label:'事件列表',value:'T1、T1'}]);
    assert.deepEqual(preview.checks,content.items);
    assert.deepEqual((await act(bob,'list_templates',{})).templates.map(v=>v.id),[template.id]);
    await assert.rejects(act(bob,'preview_template',{...input,reviewer:'bob'}),/BAD_REQUEST/);
    await assert.rejects(act(bob,'preview_template',{...input,values:[]}));
    const team = await act(alice,'define_template',{command:randomUUID(),definition:{...definition,title:'库存盘点',
      execution:{mode:'team'},inputs:['账面数量','实盘数量'],steps:['核对差额']}});
    assert.deepEqual((await act(bob,'preview_template',{...input,version:team.id,values:['100','98']})).execution,{mode:'team'});
    assert.equal(await c('claim',{kind:'route'}),null);
    assert.equal(await c('claim',{kind:'worker'}),null);
    const adopt = {command:randomUUID(),task:'验证支付渠道',version,selected:[0,1]};
    const draft = await act(bob,'adopt',adopt);
    assert.deepEqual(await act(bob,'adopt',adopt),draft);
    assert.equal(await c('claim',{kind:'worker'}),null);
    assert.equal(await c('claim',{kind:'route'}),null);
    assert.deepEqual(await fingerprint(),before);
    const ready = (await checklists(bob)).drafts[0];
    assert.equal(ready.trigger,undefined);
    assert.deepEqual(ready.items,content.items);
    const sent = await act(bob,'send',{id:draft.id});
    assert.deepEqual(await act(bob,'send',{id:draft.id}),{id:sent.id});
    assert.ok(sent.ticket?.id);
    assert.equal(await c('claim',{kind:'route'}),null);
    assert.equal((await checklists(bob)).drafts[0].ticketId,sent.ticket.id);
    assert.deepEqual(await fingerprint(),before);
    const work = await c('claim',{kind:'worker'});
    assert.match(work.reference,/两笔流水/);
    await c('bound',{operation_id:work.id,session_id:'checklist-session',project_dir:home,project_scope:'p'});
    await c('report',{operation_id:work.id,report:{state:'ready',summary:'two checks exercised'}});
    await act(alice,'feedback',{command:randomUUID(),id:draft.id,results:['pass','fail'],note:'分次到账被拦住'});
    assert.equal((await checklists(bob)).drafts[0].feedback.results[1],'fail');
    const launch = (who, draftId, execution) => c('workbench_room_checklist', {
      ...who, action:'send_template', data:{id:draftId}, execution,
    });
    async function confirm(who, values, mode, execution = {mode}) {
      const preview = await act(who,'preview_template',values);
      const request = {...values, command:randomUUID(), confirmation:preview.confirmation};
      await assert.rejects(act(who,'prepare_template',{...request,values:['changed']}));
      const draft = await act(who,'prepare_template',request);
      assert.deepEqual(await act(who,'prepare_template',request),draft);
      assert.deepEqual(await act(who,'template_launch_context',draft),{execution:preview.execution});
      await assert.rejects(act(who,'send',draft),/CONFLICT/);
      await assert.rejects(launch(who,draft.id,{mode:mode === 'team' ? 'single' : 'team'}),/CONFLICT/);
      assert.equal(await c('claim',{kind:'worker'}),null);
      const [first,retry] = await Promise.all([launch(who,draft.id,execution),launch(who,draft.id,execution)]);
      assert.deepEqual(first,retry);
      assert.deepEqual(await act(who,'template_launch_context',draft),first);
      assert.equal(await c('claim',{kind:'route'}),null);
      const work = await c('claim',{kind:'worker'});
      assert.equal(work.execution.mode,mode);
      assert.equal(work.workspace,'room');
      assert.match(work.reference,/两笔流水/);
      assert.equal(await c('claim',{kind:'worker'}),null);
      await c('bound',{operation_id:work.id,session_id:'template-'+draft.id,project_dir:home,project_scope:'p'});
      await c('report',{operation_id:work.id,report:{state:'ready',summary:'template '+mode+' completed'}});
      return draft;
    }
    const singleDraft = await confirm(bob,input,'single');
    const sign = async (who, id, version) => {
      const run = (await checklists(who)).drafts.find(row=>row.id===id);
      return act(who,'feedback',{command:randomUUID(),id,results:['pass','pass'],note:'verified',
        reportVersion:version ?? run?.reviewReport?.version});
    };
    await assert.rejects(sign(bob,singleDraft.id),/FORBIDDEN/);
    await assert.rejects(sign(alice,singleDraft.id,'outdated'),/STALE_INTERACTION/);
    assert.equal((await checklists(alice)).drafts.find(row=>row.id===singleDraft.id).reviewReport.summary,'template single completed');
    await sign(alice,singleDraft.id);
    assert.equal((await checklists(bob)).drafts.find(row=>row.id===singleDraft.id).reviewReport.executor,undefined);
    const named = await act(alice,'define_template',{command:randomUUID(),definition:{
      ...definition,execution:{mode:'code',expertId:'w-review'},
    }});
    const actual = profile('w-review');
    actual.expert.version = 'wb-review-v1';
    const namedDraft = await confirm(bob,{...input,version:named.id},'single',actual);
    const reportFor = async who => (await checklists(who)).drafts.find(row=>row.id===namedDraft.id).reviewReport;
    assert.deepEqual((await reportFor(alice)).executor,{id:'w-review',version:'wb-review-v1'});
    await sign(alice,namedDraft.id);
    assert.deepEqual((await reportFor(bob)).executor,{id:'w-review',version:'wb-review-v1'});
    await c('workbench_room_members',{...alice,member:{id:'bob',role:'decider'}});
    const reviewedTeam = await act(alice,'define_template',{command:randomUUID(),definition:{
      ...definition,execution:{mode:'team'},reviewerRole:'decider',
    }});
    const teamInput = {...input,version:reviewedTeam.id,reviewer:'bob'};
    const teamDraft = await confirm(alice,teamInput,'team');
    await assert.rejects(sign(alice,teamDraft.id),/FORBIDDEN/);
    assert.equal((await checklists(bob)).drafts.find(row=>row.id===teamDraft.id).canSign,true);
    await sign(bob,teamDraft.id);
    await assert.rejects(sign(bob,teamDraft.id),/CONFLICT/);

    const steps = [
      {instruction:'compute variance',assignee:'auditor',dependsOn:[],requiresReview:true},
      {instruction:'verify variance',assignee:'reviewer',dependsOn:[1],requiresReview:false},
    ];
    const stageDefinition = {...definition,execution:{mode:'team'},steps};
    await assert.rejects(act(alice,'define_template',{command:randomUUID(),definition:{
      ...stageDefinition,steps:[{...steps[0],dependsOn:[2]},steps[1]]}}),/BAD_REQUEST/);
    const staged = await act(alice,'define_template',{command:randomUUID(),definition:stageDefinition});
    const args = {...input,version:staged.id};
    const initial = await act(bob,'preview_template',args);
    assert.doesNotMatch(initial.instructions,/verify variance/);
    const run = await act(bob,'prepare_template',{...args,confirmation:initial.confirmation,command:randomUUID()});
    await assert.rejects(launch(bob,run.id,{mode:'team'}),/FORBIDDEN/);
    const started = await launch(bob,run.id,{mode:'team',managedTeam:true,dispatchMode:'scheduled'});
    const worker = await c('claim',{kind:'worker'});
    await c('bound',{operation_id:worker.id,session_id:'staged-session',project_dir:home,project_scope:'p'});
    const stageRow = async () => (await checklists(alice)).drafts.find(row => row.id === run.id);
    const complete = async (op,task,assignee,summary) => {
      await c('team_task',{operation_id:op.id,task:{task_id:task,assignee,status:'completed'}});
      await c('report',{operation_id:op.id,report:{state:'ready',summary}});
    };
    await complete(worker,'step-1-v1','auditor','audit receipt 153428');
    assert.equal((await stageRow()).stage.ready,true);
    const argsFor = async () => ({id:run.id,version:(await stageRow()).stage.version,command:randomUUID()});
    await assert.rejects(act(bob,'stage_continue',await argsFor()),/CONFLICT/);
    await assert.rejects(act(bob,'stage_approve',await argsFor()),/FORBIDDEN/);
    await act(alice,'stage_approve',await argsFor());
    async function resume() {
      const data = await argsFor();
      const result = await act(bob,'stage_continue',data);
      assert.deepEqual(await act(bob,'stage_continue',data),result);
      let next = await c('claim',{kind:'worker'});
      if(next?.kind === 'start') {
        await c('started_with_inputs',{operation_id:next.id});
        next = await c('claim',{kind:'worker'});
      }
      assert.equal(next.kind,'deliver');
      assert.equal(next.session_id,'staged-session');
      assert.equal(next.ticketId,worker.ticketId);
      await c('delivered',{operation_id:next.id});
      return next;
    }
    const second = await resume();
    assert.match(JSON.stringify(second.inputs),/audit receipt 153428/);
    await complete(second,'step-2-v1','reviewer','review version one');
    assert.equal((await stageRow()).stage.canFinish,true);
    const oldVersion = (await stageRow()).reviewReport.version;
    await act(alice,'stage_return',{...await argsFor(),reason:'explain units'});
    await assert.rejects(sign(alice,run.id,oldVersion),/STALE_INTERACTION/);
    const revised = await resume();
    assert.match(JSON.stringify(revised.inputs),/explain units/);
    await complete(revised,'step-2-v2','reviewer','review version two');
    await assert.rejects(sign(alice,run.id,oldVersion),/STALE_INTERACTION/);
    await sign(alice,run.id);
    assert.equal((await stageRow()).trigger,started.id);
    assert.equal(await c('claim',{kind:'worker'}),null);

    const pending = await act(alice,'preview_template',teamInput);
    const pendingDraft = await act(alice,'prepare_template',{...teamInput,command:randomUUID(),confirmation:pending.confirmation});
    assert.deepEqual(await fingerprint(),before);
    await c('workbench_room_members',{...alice,member:{id:'bob'}});
    await c('workbench_room_members',{...alice,member:{id:'bob',role:'decider'}});
    await assert.rejects(launch(alice,pendingDraft.id,{mode:'team'}),/STALE_INTERACTION/);
    assert.equal((await checklists(bob)).drafts.find(row=>row.id===teamDraft.id).canSign,false);
    const another = await act(alice,'preview_template',input);
    const disabledDraft = await act(alice,'prepare_template',{...input,command:randomUUID(),confirmation:another.confirmation});
    await move(alice,'disable');
    assert.equal((await checklists(bob)).assets.length,0);
    assert.deepEqual((await act(bob,'list_templates',{})).templates,[]);
    await assert.rejects(act(bob,'preview_template',input),/STALE_INTERACTION/);
    await assert.rejects(act(bob,'adopt',{...adopt,command:randomUUID()}),/NOT_FOUND/);

    await assert.rejects(c('workbench_room_resolve',{...alice,receipt_id:result.receipt.id}),/NOT_FOUND/);
    await assert.rejects(launch(alice,disabledDraft.id,{mode:'single'}),/STALE_INTERACTION/);
    assert.equal(await c('claim',{kind:'worker'}),null);
  } finally {
    await side.close();
    await rm(home,{recursive:true,force:true});
  }
});

test('a confirmed PM report creates the actual room tickets from its versioned dependency graph', async () => {
  const home = await mkdtemp(join(tmpdir(), 'room-pm-'));
  const db = join(home, 'state.sqlite');
  let side = await open(db, ['alice', 'bob'], 'loan');
  const c = (method, params) => side.call(method, params);
  try {
    const room = await c('workbench_room_create', { owner: 'alice', operation_id: 'one', title: 'Joint loan', project: 'loan' });
    const actor = { owner: 'alice', room_id: room.id };
    const decider = { owner: 'bob', room_id: room.id };
    await c('workbench_room_members', { ...actor, member: { id: 'bob', role: 'decider' } });
    const pm = { ...actor, operation_id: 'pm-one', text: 'Design the exception for pending settlement',
      execution: { mode: 'single', expert: { ...profile('w-pm').expert, template: 'product-decision-expert' } } };
    const callPM = () => c('workbench_room_pm_start', pm);
    const read = () => c('workbench_room_pm_plan', actor);
    assert.equal((await read()).state, 'not_started');
    const first = await callPM();
    assert.equal((await callPM()).ticketId, first.ticketId);
    await assert.rejects(c('workbench_room_pm_start', { ...pm, text: 'changed' }), /CONFLICT/);
    await assert.rejects(c('workbench_room_pm_plan', decider), /FORBIDDEN/);
    const pmStart = await c('claim', { kind: 'worker' });
    assert.equal(pmStart.execution.expert.template, 'product-decision-expert');
    await c('bound', { operation_id: pmStart.id, session_id: 'pm-worker', project_dir: home, project_scope: 'loan' });
    const firstItem = { code: 'WB-701', title: 'Investigate partial callbacks', expertId: 'w-usecase',
      deliverable: 'Accepted use cases', acceptance: ['Document the duplicate callback'], dependsOn: [] };
    const secondItem = { code: 'WB-705', title: 'Sketch the pending view', expertId: 'w-proto',
      deliverable: 'Screen specification', acceptance: ['Show the actual settled amount'], dependsOn: ['WB-701'] };
    const summary = JSON.stringify({ items: [secondItem, firstItem] });
    await c('report', { operation_id: pmStart.id, report: { state: 'ready', summary } });
    const draft = await read();
    assert.equal(draft.state, 'ready');
    assert.equal(draft.decisionCurrent, false);
    await c('workbench_room_decide', { ...decider, choice: 'partial_notice' });
    const executions = Object.fromEntries([firstItem, secondItem].map(item => [item.expertId, profile(item.expertId)]));
    const evidence = { citation: { useCaseId: 'UC-LCP-037' }, content: 'Synthetic callback receipts' };
    const apply = version => c('workbench_room_split', { ...actor, pm_version: version, executions, evidence, checklists_enabled:true });
    await assert.rejects(apply(draft.version), /STALE_INTERACTION/);
    await assert.rejects(c('workbench_room_split', { ...actor, drafts: [] }), /CONFLICT/);
    const follow = { ...actor, operation_id: 'answer', text: 'Incorporate the decision and finalize the plan' };
    await c('workbench_room_pm_followup', follow);
    const pending = await read();
    assert.equal(pending.state, 'pending');
    assert.equal(pending.ticketId, first.ticketId);
    const resume = await c('claim', { kind: 'worker' });
    assert.equal(resume.kind, 'start');
    assert.equal(resume.session_id, 'pm-worker');
    await c('started_with_inputs', { operation_id: resume.id });
    const delivery = await c('claim', { kind: 'worker' });
    assert.equal(delivery.kind, 'deliver');
    assert.equal(delivery.session_id, 'pm-worker');
    assert.ok(delivery.inputs.some(input => input.text.includes('partial_notice')));
    await c('delivered', { operation_id: delivery.id });
    await c('report', { operation_id: delivery.id, report: { state: 'ready', summary } });
    const final = await read();
    assert.equal(final.state, 'ready');
    assert.equal(final.decisionCurrent, true);
    assert.notEqual(final.version, draft.version);
    await assert.rejects(apply(draft.version), /STALE_INTERACTION/);
    await side.close();
    side = await open(db, ['alice', 'bob'], 'loan');
    assert.equal((await read()).version, final.version);
    const pub = (await c('workbench_room_publish',{...actor,operation_id:delivery.id,ticket_id:first.ticketId})).receipt;
    const command = (action,data={}) => c('workbench_room_checklist',{...actor,action,data:{command:randomUUID(),...data}});
    const content = {title:'签认通知',condition:'文档按版本签认',exception:'两个独立修订',items:[{action:'重复签认通知',expected:'一条记录'}]};
    const check = await command('create',{source:{kind:'receipt',id:pub.id,version:pub.at,excerpt:'Accepted use cases'},content});
    const head = async () => (await command('list')).candidates.find(i=>i.id===check.id);
    for (const action of ['submit','review','publish'])
      await command(action,{id:check.id,rev:(await head()).rev,content,reason:'核对通过'});
    const selection = {task:firstItem.title,version:(await head()).version,selected:[0],plan:{version:final.version,code:firstItem.code}};
    await assert.rejects(command('adopt',{...selection,plan:{...selection.plan,version:draft.version}}),/STALE_INTERACTION/);
    const used = await command('adopt',selection);
    await assert.rejects(command('send',{id:used.id}),/CONFLICT/);
    assert.equal(await c('claim',{kind:'worker'}),null);
    const tickets = await apply(final.version);
    assert.deepEqual(tickets.map(t => t.title), ['WB-701 · Investigate partial callbacks', 'WB-705 · Sketch the pending view']);
    assert.deepEqual(tickets[1].dependencies, [tickets[0].ticketId]);
    assert.deepEqual(await apply(final.version), tickets);
    await assert.rejects(apply(draft.version), /CONFLICT/);
    const child = await c('claim', { kind: 'worker' });
    assert.equal(child.ticketId, tickets[0].ticketId);
    assert.ok(child.original.includes(firstItem.acceptance[0]));
    assert.match(child.original,/重复签认通知/);
    const source = JSON.parse(child.reference);
    assert.equal(source.sourceTicketId, first.ticketId);
    assert.equal(source.version, final.version);
    assert.equal(source.facts, evidence.content);
    assert.deepEqual(source.workItem, firstItem);
    assert.deepEqual(tickets.map(t => t.expertId), ['w-usecase', 'w-proto']);
    assert.equal(await c('claim', { kind: 'worker' }), null);
    async function finish(work) {
      await c('bound', { operation_id: work.id, session_id: 'session-' + work.ticketId, project_dir: home, project_scope: 'loan' });
      await c('report', { operation_id: work.id, report: { state: 'ready', summary: 'Delivered ' + work.ticketId } });
      const { report } = (await c('workbench_room', actor)).tickets.find(row => row.ticketId === work.ticketId);
      await c('workbench_room_accept', { ...decider, ticket_id: work.ticketId, version: report.at });
    }
    await finish(child);
    await finish(await c('claim', { kind: 'worker' }));
    const [archive] = await c('workbench_room_archives', decider);
    assert.deepEqual(archive.sections.map(row => row.pmPlanVersion), [final.version, final.version]);
    await c('workbench_message', { owner: 'alice', operation_id: 'private-next', text: 'Another question',
      topic_id: first.topicId, is_follow: true });
    await side.close();
    side = await open(db, ['alice', 'bob'], 'loan');
    const adopted = await read();
    assert.equal(adopted.adoptedBy, 'alice');
    assert.equal(adopted.decision.by, 'bob');
    assert.deepEqual(adopted.plan.items, [firstItem, secondItem]);
    assert.equal(adopted.version, final.version);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('PM clarification is shared without the private report and invalid or unrelated reports cannot open tickets', async () => {
  const home = await mkdtemp(join(tmpdir(), 'room-pm-questions-'));
  const side = await open(join(home, 'state.sqlite'), ['alice', 'bob'], 'loan');
  const c = side.call;
  try {
    const room = await c('workbench_room_create', { owner: 'alice', operation_id: 'two', title: 'Loan', project: 'loan' });
    const owner = { owner: 'alice', room_id: room.id };
    await c('workbench_room_members', { ...owner, member: { id: 'bob', role: 'decider' } });
    const pm = { ...owner, operation_id: 'ask', text: 'Review disputed notice policy',
      execution: { mode: 'single', expert: { ...profile('w-pm').expert, template: 'product-decision-expert' } } };
    const opened = await c('workbench_room_pm_start', pm);
    const claim = () => c('claim', { kind: 'worker' });
    const work = await claim();
    await c('bound', { operation_id: work.id, session_id: 'pm-two', project_dir: home, project_scope: 'loan' });
    const question = 'Should the first settlement send a notification?';
    await c('report', { operation_id: work.id, report: { state: 'blocked', summary: 'Private analysis', question } });
    const view = await c('workbench_room', { ...owner, owner: 'bob' });
    assert.equal(view.pmQuestion, question);
    assert.equal(view.pm, undefined);
    assert.equal(JSON.stringify(view).includes('Private analysis'), false);
    assert.equal((await c('workbench_room', owner)).pm.state, 'blocked');
    await c('workbench_room_decide', { ...owner, owner: 'bob', choice: 'partial_notice' });
    const answer = { ...owner, operation_id: 'follow', text: 'Proceed' };
    await c('workbench_room_pm_followup', answer);
    await c('workbench_room_pm_followup', answer);
    const delivery = await claim();
    assert.equal(delivery.kind, 'deliver');
    await c('delivered', { operation_id: delivery.id });
    const item = { code: 'WB-701', title: 'Scenario', expertId: 'w-usecase', deliverable: 'Cases',
      acceptance: ['Assert notices'], dependsOn: ['WB-701'] };
    await c('report', { operation_id: delivery.id, report: { state: 'ready', summary: JSON.stringify({ items: [item] }) } });
    const invalid = await c('workbench_room_pm_plan', owner);
    assert.equal(invalid.state, 'invalid');
    assert.equal(invalid.plan, undefined);
    const executions = { 'w-usecase': profile('w-usecase') };
    await assert.rejects(c('workbench_room_split', { ...owner, pm_version: invalid.version, executions }), /STALE_INTERACTION/);
    await assert.rejects(c('workbench_room_split', { ...owner, pm_version: invalid.version, executions,
      drafts: [{ title: 'Injected', text: 'Unconfirmed', execution: profile('w-proto') }] }), /CONFLICT/);
    assert.deepEqual((await c('workbench_room', owner)).tickets, []);
    const repair = { ...owner, operation_id: 'repair', text: 'Remove the circular dependency' };
    await c('workbench_room_pm_followup', repair);
    const resume = await claim();
    await c('started_with_inputs', { operation_id: resume.id });
    const corrected = await claim();
    await c('delivered', { operation_id: corrected.id });
    const validSummary = JSON.stringify({ items: [{ ...item, dependsOn: [] }] });
    await c('report', { operation_id: corrected.id, report: { state: 'ready', summary: validSummary } });
    const valid = await c('workbench_room_pm_plan', owner);
    assert.equal(valid.state, 'ready');
    await assert.rejects(c('workbench_room_split', { ...owner, pm_version: valid.version,
      executions: { 'w-usecase': profile('w-review') } }), /BAD_REQUEST/);
    await c('workbench_message', { owner: 'alice', operation_id: 'out-of-band', text: 'An independent question',
      topic_id: opened.topicId, is_follow: true });
    const pending = await c('workbench_room_pm_plan', owner);
    assert.equal(pending.state, 'pending');
    await assert.rejects(c('workbench_room_split', { ...owner, pm_version: valid.version, executions }), /STALE_INTERACTION/);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('monthly member nomination is public, owner authorized, idempotent and bound to the original PM ticket', async () => {
  const home = await mkdtemp(join(tmpdir(), 'room-monthly-plan-'));
  const side = await open(join(home, 'state.sqlite'), ['alice', 'bob', 'chen'], 'loan');
  const c = side.call;
  try {
    const pm = { id: 'w-pm', name: '中文产品决策专家', template: 'product-decision-expert',
      profileVersion: 'product-decision-expert@1.0.0', instructions: 'Clarify first.', skills: ['aet-req-analysis'], builtinSkills: [] };
    const configuration = { experts: [pm], assets: [], members: [{ id: 'bob', role: 'member' }, { id: 'chen', role: 'decider' }] };
    const create = { owner: 'alice', project_scope: 'loan', operation_id: randomUUID(), month: '2027-01',
      productLineId: 'pl-credit', title: 'Loan demo', configuration };
    const { room } = await c('workbench_room_reserve', create);
    const actor = { owner: 'alice', project_scope: 'loan', room_id: room.id };
    const peer = { ...actor, owner: 'bob' };
    await c('workbench_room_apply', { ...actor, operation_id: create.operation_id, receipt: { roomId: room.id,
      ownerId: 'alice', projectId: 'loan', configurationVersion: room.configurationVersion, environmentId: 'env', digest: 'digest' } });
    const nomination = { ...peer, operation_id: randomUUID(), text: '请确认重复回调要不要通知。' };
    const req = await c('workbench_room_pm_request', nomination);
    assert.deepEqual(await c('workbench_room_pm_request', nomination), req);
    assert.equal((await c('workbench_room_history', peer)).messages.length, 1);
    assert.equal(await c('claim', { kind: 'worker' }), null);
    const start = { ...actor, operation_id: randomUUID(), configuration_version: room.configurationVersion,
      text: req.text, request_id: req.id, execution: { mode: 'single', expert: {
        id: pm.id, template: pm.template, version: pm.profileVersion, instructions: pm.instructions, skills: pm.skills } } };
    await assert.rejects(c('workbench_room_pm_start', { ...start, owner: 'bob' }), /FORBIDDEN/);
    await assert.rejects(c('workbench_room_pm_start', { ...start, text: 'unrelated' }), /CONFLICT/);
    const ticket = await c('workbench_room_pm_start', start);
    assert.equal((await c('workbench_room_pm_start', start)).ticketId, ticket.ticketId);
    assert.equal(ticket.sourceMessageId, req.id);
    assert.equal(ticket.requestedBy, 'bob');
    const work = await c('claim', { kind: 'worker' });
    assert.equal(work.owner, 'alice');
    assert.equal(work.ticketId, ticket.ticketId);
    assert.equal(work.monthlyRoomId, room.id);
    assert.equal(work.modelRoom, room.id);
    await c('bound', { operation_id: work.id, session_id: 'monthly-pm', project_dir: home, project_scope: 'loan' });
    const grant = { operation_id: work.id, owner: 'alice', room_id: room.id, session_id: 'monthly-pm', project_scope: 'loan' };
    assert.equal(await c('worker_model_allowed', grant), true);
    for (const wrong of [{owner: 'bob'}, {room_id: 'other'}, {session_id: 'other'}, {project_scope: 'other'}]) {
      assert.equal(await c('worker_model_allowed', {...grant, ...wrong}), false);
    }

    await c('uncertain', {operation_id:work.id});
    const follow = {...actor, operation_id:randomUUID(), configuration_version:room.configurationVersion, text:'请继续澄清通知时点'};
    const proof = {operation:work.id,session:'monthly-pm'};
    await assert.rejects(c('workbench_room_pm_followup',follow),/EXECUTION_UNCERTAIN/);
    await assert.rejects(c('workbench_room_pm_followup',{...follow,failed_start:{...proof,session:'other'}}),/EXECUTION_UNCERTAIN/);
    await c('workbench_room_pm_followup',{...follow,failed_start:proof});
    const next = await c('claim',{kind:'worker'});
    assert.equal(next.kind,'deliver');
    assert.equal(next.ticketId,work.ticketId);
    assert.equal(next.session_id,'monthly-pm');
    assert.equal(next.modelRoom,room.id);
    assert.notEqual(next.id,work.id);
    await assert.rejects(c('workbench_room_reserve', { ...create, room_id: room.id, operation_id: randomUUID(),
      expected_version: room.configurationVersion }), /CONFLICT/);
    assert.equal((await c('workbench_room', peer)).pm, undefined);
  } finally {
    await side.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('pilot room owner uses the scoped Code workspace when their account does not own the configured Gateway project',async () => {
  const folder = await mkdtemp(join(tmpdir(),'room-checklist-owner-'));
  const side = await open(join(folder,'state.db'));
  try {
    const room = await side.call('workbench_room_create',{owner:'bob',operation_id:'mine',title:'Owned room'});
    await side.call('workbench_room_route',{room_id:room.id,owner:'bob',operation_id:randomUUID(),
      text:'Run checks on the new room task',scoped_workspace:true,execution:profile('w-review')});
    const job = await side.call('claim',{kind:'worker'});
    assert.equal(job.workspace,'room');
    assert.equal(job.modelRoom,room.id);
  } finally {
    await side.close();
    await rm(folder,{recursive:true,force:true});
  }
});

const reviewRoom = createHash('sha256').update(JSON.stringify(['room','p','alice','qa'])).digest('hex').slice(0,32);
const openReview = db => open(db, ['alice','bob'], 'p', [reviewRoom]);

test('ordinary follow-up reconciliation survives restart and consumes only its own failed attempt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'superagent-review-'));
  const db = join(home, 'tickets.sqlite');
  let side = await openReview(db);
  try {
    const room = await side.call('workbench_room_create', {owner:'alice',operation_id:'qa',title:'QA'});
    await side.call('workbench_room_route', {owner:'alice',room_id:room.id,operation_id:randomUUID(),text:'Initial instruction'});
    await route(side, {action: 'accept', title: 'Review', reason: 'New work', instruction: 'Inspect'});
    const first = await side.call('claim', {kind: 'worker'});
    const base = {owner: 'alice', project_scope: 'p', ticket_id: first.ticketId};
    const session = 'web_review';
    await side.call('bound', {operation_id: first.id, session_id: session, project_dir: home, project_scope: 'p'});
    await side.call('report', {operation_id: first.id, report: {state: 'failed', summary: 'First attempt failed'}});
    await side.call('follow', {...base, ...request('next', 'Old follow-up')});
    const lost = await side.call('claim', {kind: 'worker'});
    assert.equal(lost.kind, 'deliver');
    await side.close();
    side = await open(db);
    await assert.rejects(side.call('ticket_review', base), /NOT_FOUND/);
    assert.equal((await side.call('ticket', base)).reviewEnabled, undefined);
    await side.close();
    side = await openReview(db);
    const result = await side.call('ticket_review', base);
    assert.equal(result.previous.state, 'failed');
    assert.deepEqual(result.pending, [{kind: 'deliver', id: lost.id}]);
    assert.equal(result.eligible, true);
    await assert.rejects(side.call('ticket_review', {...base, owner: 'bob'}), /NOT_FOUND/);
    assert.equal(await side.call('claim', {kind: 'worker'}), null);
    const args = {...base, attempt_id: lost.id, session, project: 'p', ...request('action', 'Only verify totals')};
    await assert.rejects(side.call('review_continue', {...args, attempt_id: first.id}), /EXECUTION_UNCERTAIN/);
    await assert.rejects(side.call('review_continue', {...args, session: 'web_other'}), /EXECUTION_UNCERTAIN/);
    const resolved = await side.call('review_continue', args);
    assert.equal(resolved.accepted, true);
    assert.deepEqual(await side.call('review_prepare', args), resolved);
    assert.deepEqual(await side.call('review_continue', args), resolved);
    await assert.rejects(side.call('review_continue', {...args, text: 'changed'}), /CONFLICT/);
    await assert.rejects(side.call('review_continue', {...args, operation_id: 'other-command'}), /EXECUTION_UNCERTAIN/);
    const follow = await side.call('claim', {kind: 'worker'});
    assert.equal(follow.ticketId, first.ticketId);
    assert.equal(follow.session_id, session);
    assert.deepEqual(follow.inputs.map(i => i.text), ['Only verify totals']);
    assert.equal(await side.call('claim', {kind: 'worker'}), null);
    const check = new DatabaseSync(db);
    try {
      assert.equal(check.prepare("select count(*) n from record where kind='workbench-room-receipt'").get().n, 0);
    } finally { check.close(); }
    await side.call('uncertain', {operation_id: follow.id});
    await side.call('cancel', base);
    await assert.rejects(side.call('review_prepare', {...args, attempt_id: follow.id, operation_id: 'after-stop'}),
      /EXECUTION_UNCERTAIN/);
  } finally {
    await side.close();
    await rm(home, {recursive:true, force:true});
  }
});

test('an uncertain assistance session can be stopped after the primary delivery has completed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'assist-review-'));
  const side = await openReview(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const room = await c('workbench_room_create', {owner:'alice',operation_id:'qa',title:'QA'});
    const thread = randomUUID();
    const primary = await c('workbench_room_route', {owner:'alice',room_id:room.id,
      operation_id:thread, text:'Initial instruction',execution:profile('primary')});
    const scope = {owner:'alice', ticket_id:primary.ticket.id, project_scope:'p'};
    const start = await c('claim', {kind:'worker'});
    await c('bound', {operation_id:start.id, session_id:'primary', project_dir:home, project_scope:'p'});
    await c('report', {operation_id:start.id, report:{state:'ready', summary:'Signed result'}});
    await c('workbench_message', {...topic('two', profile('reviewer')), topic_id:thread, is_follow:true});
    const assist = await c('claim', {kind:'worker'});
    await c('bound', {operation_id:assist.id, session_id:'assistant', project_dir:home, project_scope:'p'});
    await c('uncertain', {operation_id:assist.id});
    const review = await c('ticket_review', scope);
    assert.equal(review.session, 'assistant');
    assert.equal(review.eligible, false);
    await c('cancel', scope);
    await c('cancel', scope);
    const stop = await c('claim',{kind:'stop'});
    assert.equal(stop.session_id, undefined);
    assert.deepEqual(stop.assistance, [{id:assist.id, session_id:'assistant'}]);
    await c('stopped', {operation_id:stop.id});
    assert.equal(await c('claim',{kind:'stop'}), null);
    const result = await c('ticket', scope);
    assert.equal(result.outcome,'completed');
    assert.equal(result.report.summary,'Signed result');
    assert.equal(result.stop,'done');
    assert.equal(result.uncertain,false);
  } finally {
    await side.close();
    await rm(home,{recursive:true,force:true});
  }
});

test('review rechecks room membership at commit and refuses a later rejoin', async () => {
  const home = await mkdtemp(join(tmpdir(), 'member-review-'));
  const side = await openReview(join(home, 'state.sqlite'));
  const c = side.call;
  try {
    const room = await c('workbench_room_create', {owner:'alice', operation_id:'qa', title:'QA'});
    const roster = role => c('workbench_room_members', {owner:'alice',room_id:room.id,member:{id:'bob',role}});
    await roster('member');
    await c('workbench_room_route', {owner:'bob', room_id:room.id, operation_id:randomUUID(), text:'Check'});
    await route(side, {action:'accept', title:'QA', instruction:'Check', reason:'New'});
    const start = await c('claim', {kind:'worker'});
    await c('bound', {operation_id:start.id, session_id:'web_member', project_scope:'p',
      runtime_project:'room-code', project_dir:home});
    await c('uncertain', {operation_id:start.id});
    const request = {owner:'bob', project_scope:'p', ticket_id:start.ticketId, attempt_id:start.id,
      operation_id:'resume', session:'web_member', project:'room-code', text:'Inspect only'};
    assert.equal((await c('review_prepare', request)).project, 'room-code');
    await roster(undefined);
    await assert.rejects(c('review_continue', request), /FORBIDDEN/);
    await roster('member');
    await assert.rejects(c('ticket_review', request), /FORBIDDEN/);
    assert.equal(await c('claim', {kind:'worker'}), null);
  } finally {
    await side.close();
    await rm(home,{recursive:true,force:true});
  }
});
