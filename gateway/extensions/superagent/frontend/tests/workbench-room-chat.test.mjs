import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const web = new URL('../../../../../jiuwenswarm/channels/web/frontend/package.json', import.meta.url);
const { JSDOM, VirtualConsole } = createRequire(web)('jsdom');
const html = await readFile(new URL('../dist/workbench.html', import.meta.url), 'utf8');
const origin = 'http://workbench.test';
const appPath = '/api/application-plugins/superagent/assets/workbench.html';
const projects = '/api/superagent/v1/workbench/projects';

function message(seq, actor = 'bob', text = '消息 ' + seq, mentions = []) {
  return { id: 'message-' + seq, seq, actor, text, at: '2026-12-01T00:00:00Z', mentions };
}

function createFixture() {
  const rooms = {
    alpha: Array.from({ length: 80 }, (_, index) => message(index + 1)),
    beta: [],
  };
  const readCursor = new Map();
  const submitted = [];
  const accepted = new Map();
  const denied = new Set();
  const settings = { pageBudget: 7, failAfter: undefined, signedOut: false, members: [{ id: 'bob', role: 'decider' }],
    timeline: [], pilot: false, loseResponse: true, waitForAck: undefined };
  return {
    rooms, readCursor, submitted, denied, settings,
    async fetch(actor, path, options) {
      const url = new URL(path, origin);
      const data = options.body ? JSON.parse(options.body) : undefined;
      if (data) submitted.push({ path: url.pathname, data });
      if (settings.signedOut) return new Response('Signed out', { status: 401 });
      const expectedActor = options.headers['x-workbench-actor'];
      if (expectedActor && decodeURIComponent(expectedActor) !== actor) {
        return Response.json({ detail: 'ACCOUNT_CHANGED' }, { status: 403 });
      }
      if (url.pathname === '/workbench/room') {
        return Response.json(url.searchParams.get('view') === 'catalog'
          ? { assets: [], experts: settings.experts ?? [], useCases: [], nativeTeam: true, nativeGroup: true } : settings.timeline);
      }
      if (url.pathname === projects) {
        return Response.json(Object.entries(rooms).filter(([id]) => !denied.has(actor + ':' + id))
          .map(([id, list]) => ({ id, title: '共享房间 ' + id,
            unreadCount: list.length - (readCursor.get(actor + ':' + id) ?? 0), unreadMentions: 0 })));
      }
      const [id, action] = url.pathname.slice(projects.length + 1).split('/');
      const list = rooms[id];
      const member = actor + ':' + id;
      if (!list || denied.has(member)) return Response.json({ detail: 'NOT_FOUND' }, { status: 404 });
      if (action === 'receipts') {
        const enabled = id === 'alpha' && settings.pilot;
        return Response.json({ enabled, trialEnabled: enabled, receipts: [] });
      }
      if (action === 'route') {
        assert.equal(expectedActor, actor);
        if (!accepted.has(data.id)) {
          accepted.set(data.id, true);
          if (settings.loseResponse) throw new TypeError('response lost');
        }
        return Response.json({ id: 'trigger-id' });
      }
      if (action === 'history') {
        assert.equal(expectedActor, actor);
        const after = Number(url.searchParams.get('after'));
        if (after === settings.failAfter) {
          settings.failAfter = undefined;
          return Response.json({ detail: 'retry history' }, { status: 503 });
        }
        const limit = Math.min(Number(url.searchParams.get('limit')), settings.pageBudget);
        const readSeq = readCursor.get(member) ?? 0;
        return Response.json({ messages: list.slice(after, after + limit),
          hasMore: list.length > after + limit, latestSeq: list.length, readSeq,
          unreadCount: list.length - readSeq,
          unreadMentions: list.slice(readSeq).filter(item => item.mentions.includes(actor)).length });
      }
      if (action === 'read') {
        assert.equal(expectedActor, actor);
        const readSeq = Math.max(readCursor.get(member) ?? 0, data.seq);
        readCursor.set(member, readSeq);
        return Response.json({ readSeq });
      }
      if (['pm-request', 'pm-start', 'pm-followup', 'split'].includes(action)) {
        if (action === 'pm-start' && settings.room?.pmRequest) settings.room.pm = { state: 'pending', ticketId: 'pm-ticket' };
        if (action === 'split') settings.room.tickets = [{ title: 'WB-357 · 验证回调顺序', eligible: true }];
        assert.equal(expectedActor, actor);
        return Response.json({ accepted: true });
      }
      if (action === 'message') {
        assert.equal(expectedActor, actor);
        if (!accepted.has(data.id)) {
          const item = message(list.length + 1, actor, data.text, data.mentions);
          list.push(item);
          accepted.set(data.id, item);
          if (settings.loseResponse) throw new TypeError('simulated response loss');
        }
        await settings.waitForAck;
        const item = accepted.get(data.id);
        return Response.json({ id: item.id, seq: item.seq, accepted: true });
      }
      assert.equal(url.searchParams.get('includeMessages'), 'false');
      return Response.json({ id, title: '共享房间 ' + id, owner: 'alice', actor,
        members: settings.members, tickets: [], decision: null, ...settings.room });
    },
  };
}

function openRoom(t, fixture, actor, room = 'alpha') {
  const errors = [];
  let refresh;
  let actingUser = actor;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, { url: origin + appPath + '?room=' + room,
    runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole,
    beforeParse(window) {
      window.fetch = (path, options) => fixture.fetch(actingUser, path, options);
      window.setInterval = (callback, delay) => {
        if (delay === 2000) refresh = callback;
        return 0;
      };
    },
  });
  t.after(() => {
    dom.window.close();
    assert.deepEqual(errors, []);
  });
  const { document } = dom.window;
  return { document, refresh: () => refresh(), get: selector => document.querySelector(selector),
    count: selector => document.querySelectorAll(selector).length,
    switchAccount: actor => { actingUser = actor; },
    change(selector, value, event = 'change') {
      const field = document.querySelector(selector);
      field.value = value;
      if (event === 'input') field.setSelectionRange(value.length, value.length);
      field.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    },
  };
}

async function check(condition) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(condition(), 'expected Workbench state did not appear');
}

test('shared room loads and advances real history and stays closed when access changes', async t => {
  const fixture = createFixture();
  const view = openRoom(t, fixture, 'bob');
  await check(() => view.count('#msgs [data-room-seq]') === 50);
  assert.equal(view.get('#workbench-project-room').value, 'alpha');
  assert.equal(view.get('.ct-left b').textContent, '共享房间 alpha');
  view.get('[data-wb="earlier-room-history"]').click();
  await check(() => view.count('#msgs [data-room-seq]') === 80);
  assert.deepEqual(Array.from(view.document.querySelectorAll('#msgs [data-room-seq]'), element => Number(element.dataset.roomSeq)),
    Array.from({ length: 80 }, (_, index) => index + 1));
  await check(() => fixture.readCursor.get('bob:alpha') === 80);
  fixture.rooms.alpha.push(message(81, 'alice', '新消息', ['bob']));
  fixture.settings.failAfter = 80;
  await view.refresh();
  assert.match(view.get('[data-testid="workbench-room-history-controls"]').textContent, /retry history/);
  assert.equal(view.get('[data-room-seq="81"]'), null);
  await view.refresh();
  assert.match(view.get('[data-room-seq="81"]').textContent, /新消息.*\s*@bob/s);
  await check(() => fixture.readCursor.get('bob:alpha') === 81);

  fixture.denied.add('bob:alpha');
  await view.refresh();
  assert.equal(view.count('#msgs [data-room-seq]'), 0);
  assert.equal(view.get('#composerInput').disabled, true);
  assert.equal(view.get('#workbench-project-room').value, 'alpha');
  assert.match(view.get('#msgs').textContent, /已失去访问权限/);
  assert.ok(fixture.submitted.every(item => item.path === projects + '/alpha/read'));
});

test('draft edits and real mentions survive room changes and retry with the same payload', async t => {
  const fixture = createFixture();
  const view = openRoom(t, fixture, 'alice');
  await check(() => view.get('#composerInput')?.disabled === false);
  view.change('#composerInput', '初稿 @', 'input');
  assert.equal(view.get('#mentionPop').hidden, false);
  view.get('[data-wb="mention-room-member"][data-id="bob"]').click();
  assert.match(view.get('[data-wb="remove-room-mention"]').textContent, /@bob/);
  view.change('#workbench-project-room', 'beta');
  await check(() => view.get('#composerInput')?.disabled === false);
  assert.equal(view.get('#composerInput').value, '');
  view.change('#composerInput', '另一间房的草稿', 'input');
  view.change('#workbench-project-room', 'alpha');
  await check(() => view.get('#composerInput')?.value === '初稿 ' && !view.get('#composerInput').disabled);
  assert.match(view.get('[data-wb="remove-room-mention"]').textContent, /@bob/);
  view.change('#composerInput', '修改后再发送', 'input');
  view.get('[data-testid="workbench-send"]').click();
  await check(() => view.get('[data-wb="retry-room-message"]'));
  const sent = fixture.submitted.filter(item => !item.path.endsWith('/read'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, projects + '/alpha/message');
  assert.deepEqual(sent[0].data.mentions, ['bob']);
  assert.equal(sent[0].data.text, '修改后再发送');
  view.get('[data-wb="retry-room-message"]').click();
  await check(() => view.get('[data-room-seq="81"]'));
  assert.deepEqual(fixture.submitted.filter(item => !item.path.endsWith('/read')), [sent[0], sent[0]]);
  assert.equal(fixture.rooms.alpha.length, 81);
  assert.match(view.get('[data-room-seq="81"]').textContent, /修改后再发送.*\s*@bob/s);
  assert.equal(view.get('#composerInput').value, '');
});

test('changing accounts or losing login clears private drafts and prevents stale sending', async t => {
  const fixture = createFixture();
  const view = openRoom(t, fixture, 'alice');
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'alice');
  view.change('#composerInput', '给自己留的私人草稿 @', 'input');
  view.get('[data-wb="mention-room-member"][data-id="bob"]').click();
  view.switchAccount('bob');
  view.get('[data-testid="workbench-send"]').click();
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'bob');
  assert.equal(view.get('#composerInput').value, '');
  assert.equal(view.get('[data-wb="remove-room-mention"]'), null);
  assert.equal(fixture.submitted.filter(item => item.path.endsWith('/message')).length, 0);

  view.change('#composerInput', 'Bob 的私人草稿', 'input');
  fixture.settings.signedOut = true;
  await view.refresh();
  assert.equal(view.count('#msgs [data-room-seq]'), 0);
  assert.equal(view.get('#composerInput').disabled, true);
  assert.equal(view.get('#composerInput').value, '');
  fixture.settings.signedOut = false;
  await view.refresh();
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'bob');
  assert.equal(view.get('#composerInput').value, '');
});

test('room changes during a successful send do not leave a duplicate draft', async t => {
  const fixture = createFixture();
  fixture.settings.loseResponse = false;
  const { promise, resolve } = Promise.withResolvers();
  fixture.settings.waitForAck = promise;
  const view = openRoom(t, fixture, 'alice');
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'alice');
  view.change('#composerInput', '群成员有变化 @', 'input');
  view.get('[data-wb="mention-room-member"][data-id="bob"]').click();
  fixture.settings.members = [];
  view.get('[data-testid="workbench-send"]').click();
  await check(() => fixture.rooms.alpha.length === 81);

  view.change('#workbench-project-room', 'beta');
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'alice');
  view.change('#composerInput', '保留另一间房的草稿', 'input');
  resolve();
  await check(() => view.get('#composerInput')?.value === '保留另一间房的草稿');
  view.change('#workbench-project-room', 'alpha');
  await check(() => view.get('#composerInput')?.dataset.workbenchActor === 'alice');
  assert.equal(view.get('#composerInput').value, '');
  const submitted = fixture.submitted.filter(item => item.path.endsWith('/message'));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].data.mentions, undefined);
  assert.match(view.get('[data-room-seq="81"]').textContent, /群成员有变化/);
});


test('group task retries one scoped route and shows only the current member and room result', async t => {
  const fixture = createFixture();
  fixture.settings.pilot = true;
  const view = openRoom(t, fixture, 'bob');
  const button = '[data-wb="dispatch-room-task"]';
  await check(() => view.get(button));
  view.change('#composerInput', '请复核总数', 'input');
  view.get(button).click();
  await check(() => fixture.submitted.some(item => item.path.endsWith('/route')));
  await new Promise(resolve => setTimeout(resolve, 25));
  view.get(button).click();
  await check(() => view.get('#composerInput').value === '');
  const calls = fixture.submitted.filter(item => !item.path.endsWith('/read'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].path, projects + '/alpha/route');
  const item = (id, roomId, actor) => ({ id, phase: 'ready',
    ticket: { id }, reads: [], messages: [{ id, text: '提交的任务', at: '2026-12-01T00:00:00Z' }],
    groupDispatch: { roomId, actor, action: 'attach', state: 'ready', summary: id + '结果' } });
  fixture.settings.timeline = [item('other-user', 'alpha', 'alice'), item('other-room', 'beta', 'bob'),
    item('correct', 'alpha', 'bob')];
  await view.refresh();
  const row = view.get('[data-testid="group-dispatch-result"]');
  assert.match(row.textContent, /续办群工单 correct 已完成/);
  assert.match(row.textContent, /correct结果/);
  assert.doesNotMatch(row.textContent, /other-/);
  for (const record of fixture.settings.timeline) record.ticket.uncertain = true;
  await view.refresh();
  assert.equal(view.document.querySelector('a[href^="index.html?ticket="]'), null);
  for (const record of fixture.settings.timeline) record.ticket.reviewEnabled = true;
  await view.refresh();
  const links = Array.from(view.document.querySelectorAll('a[href^="index.html?ticket="]'), a => a.href);
  assert.deepEqual(links, [new URL('index.html?ticket=correct', origin + appPath).href]);
  view.change('#workbench-project-room', 'beta');
  await check(() => view.get('#composerInput')?.dataset.workbenchRoom === 'beta' && !view.get('#composerInput').disabled);
  assert.equal(view.get(button), null);
});

test('the room owner submits a requirement and confirms the displayed PM report version', async t => {
  const fixture = createFixture();
  fixture.settings.experts = [{ id: 'w-pm', executable: true, name: '中文产品决策专家' }];
  const view = openRoom(t, fixture, 'alice');
  await check(() => view.get('[data-wb="pm-start"]') && view.get('#composerInput')?.dataset.workbenchActor === 'alice');
  view.change('#composerInput', '澄清联合贷通知口径。', 'input');
  view.get('[data-wb="pm-start"]').click();
  await check(() => fixture.submitted.some(item => item.path.endsWith('/pm-start')));
  assert.equal(fixture.submitted.find(item => item.path.endsWith('/pm-start')).data.text, '澄清联合贷通知口径。');
  await check(() => view.get('#composerInput').value === '');
  fixture.settings.room = { decision: { choice: 'partial_notice', by: 'alice' }, pm: { state: 'ready',
    version: 'draft-version-3', decisionCurrent: true, plan: { items: [{ code: 'WB-357', title: '验证回调顺序',
      expertId: 'w-review', deliverable: '回放', acceptance: ['重复回调不增加通知数'], dependsOn: [] }] } } };
  await view.refresh();
  assert.match(view.get('[data-testid="workbench-room-controls"]').textContent, /WB-357.*验证回调顺序/);
  view.get('[data-wb="split"]').click();
  await check(() => fixture.submitted.some(item => item.path.endsWith('/split')));
  assert.deepEqual(fixture.submitted.find(item => item.path.endsWith('/split')).data, { pmVersion: 'draft-version-3' });
  await check(() => !view.get('[data-wb="split"]')
    && view.get('[data-testid="workbench-room-controls"]').textContent.includes('已交付派工'));
});

test('a room member sees a shared question and only the actual prototype ticket links to the replay', async t => {
  const fixture = createFixture();
  fixture.settings.room = { pmQuestion: '每笔发送，还是汇总发送？', pmPlanVersion: 'v', tickets: [
    { title: 'WB-102 · 架构', expertId: 'w-data', accepted: { version: 'v1', summary: '数据约束' } },
    { title: 'WB-109 · 原型', expertId: 'w-proto', accepted: { version: 'v2', summary: '复演' } },
  ] };
  const view = openRoom(t, fixture, 'bob');
  await check(() => view.get('[data-testid="workbench-room-controls"]')?.textContent.includes('每笔发送'));
  const links = view.document.querySelectorAll('[data-testid="workbench-room-controls"] a[href*="loan-prototype.html"]');
  assert.equal(links.length, 1);
  assert.match(links[0].closest('details').textContent, /WB-109/);
  assert.equal(view.get('[data-wb="pm-followup"]'), null);
});

test('a monthly member nominates the installed PM and the owner authorizes the exact message', async t => {
  const fixture = createFixture();
  fixture.settings.room = { month: '2027-01', configurationVersion: 'cfg', configuration: {
    experts: [{ id: 'w-pm', name: '中文产品决策专家', skills: ['aet-req-analysis'] }], assets: [] } };
  const member = openRoom(t, fixture, 'bob');
  await check(() => member.get('[data-wb="pm-request"]') && member.get('#composerInput')?.dataset.workbenchActor === 'bob');
  assert.equal(member.get('[data-wb="pm-start"]'), null);
  member.change('#composerInput', '确认联合贷通知规则', 'input');
  member.get('[data-wb="pm-request"]').click();
  await check(() => fixture.submitted.some(item => item.path.endsWith('/pm-request')));
  const nomination = fixture.submitted.find(item => item.path.endsWith('/pm-request')).data;
  fixture.settings.room.pmRequest = { id: 'source-message', actor: 'bob', text: nomination.text };
  const owner = openRoom(t, fixture, 'alice');
  await check(() => owner.get('[data-wb="pm-start"]') && owner.get('#composerInput')?.dataset.workbenchActor === 'alice');
  owner.change('#composerInput', '我正在编辑的另一条消息', 'input');
  owner.get('[data-wb="pm-start"]').click();
  await check(() => fixture.submitted.some(item => item.path.endsWith('/pm-start')));
  const approval = fixture.submitted.find(item => item.path.endsWith('/pm-start')).data;
  assert.equal(approval.requestId, 'source-message');
  assert.equal(approval.text, nomination.text);
  await check(() => owner.get('[data-testid="workbench-room-controls"]').textContent.includes('pm-ticket'));
  assert.equal(owner.get('#composerInput').value, '我正在编辑的另一条消息');
});
