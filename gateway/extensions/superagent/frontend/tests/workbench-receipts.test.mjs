import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';

const web = new URL('../../../../../jiuwenswarm/channels/web/frontend/package.json', import.meta.url);
const { JSDOM, VirtualConsole } = createRequire(web)('jsdom');
const html = await readFile(new URL('../dist/workbench.html', import.meta.url), 'utf8');
const origin = 'http://workbench.test';
const base = '/api/superagent/v1/workbench/projects';
const alpha = base + '/alpha';

function fixture() {
  const candidates = [{ operationId: 'work-main', ticketId: 'ticket-1', title: '主执行回执', kind: 'primary', summary: '主执行摘要', at: '测试时间' },
    { operationId: 'work-assist', ticketId: 'ticket-1', title: '协助回执', kind: 'assist', summary: '协助的公开摘要', executor:{id:'w-review',version:'wb-review-v1'}, at: '测试时间' }];
  const receipts = new Map();
  const requests = [];
  let grantVersion = 'lease-1';
  let granted = false;
  const posted = new Set();
  const settings = { available: true, historyCount: 5, signedOut: false, failGrantOnce: false, candidates,
    historyGate: undefined };

  function receiptView(item, actor) {
    return { ...item, id: 'receipt-' + item.operationId, canView: actor === 'alice' || (item.kind === 'assist' && granted),
      ...(actor === 'alice' ? { grantedMembers: item.kind === 'assist' && granted ? ['bob'] : [], accessVersions: { bob: grantVersion } } : {}) };
  }

  return { requests, settings, receipts,
    publish(kind) {
      const item = candidates.find(candidate => candidate.kind === kind);
      receipts.set('receipt-' + item.operationId, item);
    },
    grant(enabled) {
      granted = enabled;
      grantVersion += '*';
    },
    async fetch(actor, path, options) {
      const url = new URL(path, origin);
      const payload = options.body && JSON.parse(options.body);
      const request = { actor, route: url.pathname, query: Object.fromEntries(url.searchParams), payload };
      requests.push(request);
      if (settings.signedOut) return Response.json({ detail: 'AUTHENTICATION_REQUIRED' }, { status: 401 });
      if (url.pathname === '/workbench/room') return Response.json(url.searchParams.get('view') === 'catalog'
        ? { assets: [], experts: [{id:'w-review',name:'岩评',profileVersion:'wb-review-v1'}], useCases: [] } : []);
      if (url.pathname === base) return Response.json([{ id: 'alpha', title: '回执测试室' }, { id: 'beta', title: '未灰度房间' }]);
      if (url.pathname === alpha || url.pathname === base + '/beta') {
        return Response.json({ id: url.pathname.split('/').at(-1), title: '回执测试室', owner: 'alice', actor,
          checklistsEnabled: Boolean(settings.checklists && url.pathname === alpha), members: [{ id: 'bob', role: 'member' }], tickets: [] });
      }
      assert.equal(options.headers['x-workbench-actor'], actor);
      if (url.pathname === alpha + '/history' || url.pathname === base + '/beta/history') return Response.json(
        { messages: [], readSeq: 0, latestSeq: 0, hasMore: false, unreadCount: 0, unreadMentions: 0 });
      if (url.pathname === base + '/beta/receipts' || !settings.available) return Response.json({ enabled: false, receipts: [] });
      if (url.pathname === alpha + '/receipt-candidates') {
        assert.equal(actor, 'alice');
        return Response.json({ candidates: settings.candidates.filter(item => !receipts.has('receipt-' + item.operationId)), nextCursor: null });
      }
      if (url.pathname === alpha + '/receipts') {
        if (payload) {
          assert.equal(actor, 'alice');
          const item = candidates.find(candidate => candidate.operationId === payload.operationId && candidate.ticketId === payload.ticketId);
          assert.ok(item);
          receipts.set('receipt-' + item.operationId, item);
          return Response.json({ receipt: receiptView(item, actor) });
        }
        return Response.json({ enabled: true, trialEnabled: true, canPublish: actor === 'alice', nextCursor: null,
          receipts: Array.from(receipts.values(), item => receiptView(item, actor)) });
      }
      const [, id, action] = url.pathname.slice((alpha + '/receipts/').length - 1).split('/');
      const record = receipts.get(id);
      if (!record) return Response.json({ detail: 'NOT_FOUND' }, { status: 404 });
      if (action === 'access') {
        assert.equal(actor, 'alice');
        assert.equal(payload.memberId, 'bob');
        if (settings.failGrantOnce) {
          settings.failGrantOnce = false;
          throw new TypeError('simulated lost request');
        }
        if (!posted.has(payload.commandId)) {
          assert.equal(payload.expectedVersion, grantVersion);
          posted.add(payload.commandId);
          this.grant(payload.granted);
        }
        return Response.json({ receipt: receiptView(record, actor) });
      }
      if (action === 'history') {
        await settings.historyGate;
        if (!receiptView(record, actor).canView || (request.query.grantVersion && request.query.grantVersion !== grantVersion)) {
          return Response.json({ detail: 'GRANT_CHANGED' }, { status: 403 });
        }
        const before = request.query.cursor ? Number(request.query.cursor.split('-').at(-1)) : settings.historyCount + 1;
        const start = Math.max(1, before - 2);
        const records = Array.from({ length: before - start }, (_, index) => ({
          seq: start + index, kind: 'assistant', text: `${record.operationId} 记录 ${start + index}`,
        }));
        return Response.json({ records, nextCursor: start > 1 ? `page-${start}` : null, hasMore: start > 1, grantVersion });
      }
      assert.fail('unexpected request ' + url.pathname);
    },
  };
}

function openWorkbench(t, protocol, actor, room = 'alpha') {
  const errors = [];
  const scheduled = new Map();
  let timerId = 0;
  let refresh;
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, { url: origin + '/workbench/?room=' + room,
    runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole,
    beforeParse(window) {
      const setTimeout = window.setTimeout.bind(window);
      const clearTimeout = window.clearTimeout.bind(window);
      window.fetch = (path, options) => protocol.fetch(actor, path, options);
      window.setInterval = (callback, delay) => {
        if (delay === 2000) refresh = callback;
        return 0;
      };
      window.setTimeout = (callback, delay, ...args) => {
        if (delay !== 2000) return setTimeout(callback, delay, ...args);
        scheduled.set(--timerId, callback);
        return timerId;
      };
      window.clearTimeout = id => id < 0 ? scheduled.delete(id) : clearTimeout(id);
    },
  });
  t.after(() => { dom.window.close(); assert.deepEqual(errors, []); });
  return { get: selector => dom.window.document.querySelector(selector), refresh: () => refresh(),
    event(type) { dom.window.dispatchEvent(new dom.window.Event(type)); },
    scheduled, poll() {
      const [id, callback] = Array.from(scheduled)[0];
      scheduled.delete(id);
      callback();
    },
    change(selector, value) {
      const input = dom.window.document.querySelector(selector);
      input.value = value;
      input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    },
  };
}

async function waitFor(condition) {
  for (let index = 0; index < 120; index++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(condition(), 'expected Workbench state did not appear');
}

test('owner publishes the selected receipt and fences individual grant/revoke operations', async t => {
  const protocol = fixture();
  const blocked = openWorkbench(t, protocol, 'alice', 'beta');
  await waitFor(() => blocked.get('#composerInput')?.dataset.workbenchActor === 'alice');
  assert.equal(blocked.get('[data-testid="workbench-room-receipts"]'), null);

  const owner = openWorkbench(t, protocol, 'alice');
  await waitFor(() => owner.get('[data-testid="workbench-room-receipts"]'));
  owner.get('[data-testid="workbench-room-receipts"]').click();
  owner.change('#workbench-publish-receipt', 'work-assist');
  owner.get('[data-receipt-action="publish"]').click();
  await waitFor(() => owner.get('[data-receipt-action="access"]')?.disabled === false);
  assert.deepEqual(protocol.requests.find(request => request.route === alpha + '/receipts' && request.payload).payload,
    { ticketId: 'ticket-1', operationId: 'work-assist' });
  assert.ok(owner.get('[data-receipt-action="view"][data-receipt-id="receipt-work-assist"]'));
  assert.match(owner.get('.workbench-receipt-item').textContent,/实际执行：岩评 · wb-review-v1/);
  const access = '[data-receipt-action="access"][data-member-id="bob"]';
  protocol.settings.failGrantOnce = true;
  owner.get(access).click();
  await waitFor(() => owner.get('[role="status"]')?.textContent.includes('回执操作未确认'));
  owner.get(access).click();
  await waitFor(() => owner.get(access)?.dataset.granted === 'false' && owner.get(access)?.disabled === false);
  const grants = protocol.requests.filter(request => request.route.endsWith('/access'));
  assert.deepEqual(grants[0].payload, grants[1].payload);
  assert.equal(grants[0].payload.expectedVersion, 'lease-1');
  owner.get(access).click();
  await waitFor(() => owner.get(access)?.dataset.granted === 'true' && owner.get(access)?.disabled === false);
  const revoke = protocol.requests.find(request => request.route.endsWith('/access') && request.payload.granted === false).payload;
  assert.equal(revoke.expectedVersion, 'lease-1*');
  assert.notEqual(revoke.commandId, grants[0].payload.commandId);
});

test('member viewer opens the granted Worker, catches up across pages, and clears on revoke', async t => {
  const protocol = fixture();
  protocol.publish('primary');
  protocol.publish('assist');
  protocol.grant(true);
  const member = openWorkbench(t, protocol, 'bob');
  await waitFor(() => member.get('[data-testid="workbench-room-receipts"]'));
  member.get('[data-testid="workbench-room-receipts"]').click();
  assert.equal(member.get('[data-receipt-action="view"][data-receipt-id="receipt-work-main"]'), null);
  assert.equal(member.get('[data-receipt-action="access"]'), null);
  member.get('[data-receipt-action="view"][data-receipt-id="receipt-work-assist"]').click();
  await waitFor(() => member.get('dialog')?.textContent.includes('work-assist 记录 5'));
  assert.equal(member.get('dialog textarea, dialog input'), null);
  member.get('[data-receipt-action="more"]').click();
  await waitFor(() => member.get('dialog')?.textContent.includes('work-assist 记录 2'));
  protocol.settings.historyCount = 10;
  member.poll();
  await waitFor(() => member.get('dialog')?.textContent.includes('work-assist 记录 10'));
  const rendered = Array.from(member.get('dialog').querySelectorAll('article p'), item => Number(item.textContent.split(' ').at(-1)));
  assert.deepEqual(rendered, [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const history = protocol.requests.filter(request => request.route.endsWith('/receipt-work-assist/history'));
  assert.equal(history[0].query.grantVersion, undefined);
  assert.ok(history.slice(1).every(request => request.query.grantVersion === 'lease-1*'));
  assert.ok(history.some(request => request.query.cursor === 'page-7'));
  protocol.grant(false);
  member.poll();
  await waitFor(() => member.get('dialog')?.textContent.includes('查看权限已失效'));
  assert.doesNotMatch(member.get('dialog').textContent, /work-assist 记录/);
  assert.equal(member.scheduled.size, 0);
});

test('offline, room switch and sign-out discard Worker history and stop polling', async t => {
  const protocol = fixture();
  protocol.publish('assist');
  protocol.grant(true);
  const member = openWorkbench(t, protocol, 'bob');
  const open = async (openDialog = true) => {
    if (openDialog) {
      await waitFor(() => member.get('[data-testid="workbench-room-receipts"]'));
      member.get('[data-testid="workbench-room-receipts"]').click();
    }
    member.get('[data-receipt-action="view"]').click();
    await waitFor(() => member.get('dialog')?.textContent.includes('work-assist 记录 5'));
  };
  await open();
  member.event('offline');
  assert.doesNotMatch(member.get('dialog').textContent, /work-assist 记录/);
  assert.equal(member.scheduled.size, 0);

  await open(false);
  const { promise, resolve } = Promise.withResolvers();
  protocol.settings.historyGate = promise;
  member.poll();
  member.change('#workbench-project-room', 'beta');
  assert.equal(member.get('dialog'), null);
  resolve();
  await waitFor(() => member.get('#composerInput')?.dataset.workbenchRoom === 'beta');
  assert.equal(member.get('dialog'), null);
  assert.equal(member.scheduled.size, 0);

  member.change('#workbench-project-room', 'alpha');
  await open();
  protocol.settings.signedOut = true;
  member.poll();
  await waitFor(() => member.get('dialog') === null && member.get('#composerInput').disabled);
  assert.equal(member.scheduled.size, 0);
});

test('ordinary member starts a personal trial from selected receipt text and shares only an excerpt', async t => {
  const protocol = fixture();
  protocol.publish('primary');
  const original = protocol.fetch.bind(protocol);
  let trial;
  let share;
  const expert = { id: 'review', name: '复核专家', skill: 'qa', executable: true };
  protocol.fetch = async (actor, path, options) => {
    const url = new URL(path, origin);
    if (url.pathname === '/workbench/room' && url.searchParams.get('view') === 'catalog') {
      return Response.json({ assets: [], experts: [expert], useCases: [] });
    }
    if (url.pathname === alpha + '/personal-trials') {
      assert.equal(options.headers['x-workbench-actor'], 'bob');
      trial = JSON.parse(options.body);
      return Response.json({ topicId: trial.id, ticketId: 'private' });
    }
    if (trial && url.pathname === '/workbench/room' && url.searchParams.get('view') === 'timeline') {
      const at = '2026-12-01T00:00:00Z';
      return Response.json([{ id: trial.id, phase: 'ready', direct: true, reads: [],
        messages: [{ id: 'input', text: trial.text, at, kind: 'human' }],
        ticket: { id: 'private', title: '我的试算', expertId: expert.id },
        artifact: { text: '个人过程；只分享结论', share: {roomId: 'alpha', operationId: 'op', version: at, actor} } }]);
    }
    if (url.pathname === alpha + '/personal-result-shares') {
      assert.equal(options.headers['x-workbench-actor'], 'bob');
      share = JSON.parse(options.body);
      return Response.json({ receipt: { kind: 'personal-summary' } });
    }
    return original(actor, path, options);
  };
  const member = openWorkbench(t, protocol, 'bob');
  await waitFor(() => member.get('[data-testid="workbench-room-receipts"]'));
  member.get('[data-testid="workbench-room-receipts"]').click();
  member.get('[data-receipt-action="trial"]').click();
  const form = member.get('dialog form');
  form.elements.excerpt.value = '摘要';
  form.elements.task.value = '按个人假设试算';
  form.dispatchEvent(new form.ownerDocument.defaultView.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => trial);
  assert.equal(trial.receiptId, 'receipt-work-main');
  assert.equal(trial.excerpt, '摘要');
  assert.equal(trial.expertId, 'review');
  await member.refresh();
  await waitFor(() => member.get('[data-wb="share-trial"]'));
  const button = member.get('[data-wb="share-trial"]');
  button.ownerDocument.defaultView.prompt = () => '只分享结论';
  button.click();
  await waitFor(() => member.get('body').textContent.includes('摘要已发到协作室的群回执。'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(share, { operationId: 'op', version: '2026-12-01T00:00:00Z', summary: '只分享结论' });
});

test('the pilot checklist entry is independent of the private-trial and receipt flags', async t => {
  const protocol = fixture();
  protocol.settings.checklists = true;
  protocol.settings.available = false;
  const room = openWorkbench(t, protocol, 'bob');
  await waitFor(() => room.get('[data-wb="room-checklists"]'));
  assert.equal(room.get('[data-wb="dispatch-room-task"]'), null);
});

test('a template member previews before dispatch and retries an interrupted confirmation with the same command', async t => {
  const protocol = fixture();
  const fetch = protocol.fetch.bind(protocol);
  const calls = [];
  let submitted = false;
  const definition = { title:'库存核对', inputs:['实盘'], steps:['复算'], execution:{mode:'team'}, reviewerRole:'owner' };
  protocol.fetch = async (actor, path, options) => {
    const route = new URL(path,origin).pathname;
    if (route === alpha) return Response.json({ id:'alpha', actor, owner:'alice', members:[],
      checklistsEnabled:true, executionTemplatesEnabled:true, tickets:[] });
    if (route !== alpha + '/checklists') return fetch(actor,path,options);
    const {action,data} = JSON.parse(options.body);
    assert.equal(actor,'bob');
    calls.push({action,data});
    if (action === 'list') return Response.json({assets:[],drafts:[],candidates:[],owner:false,decider:false});
    if (action === 'list_templates') return Response.json({templates:[{id:'version',definition}]});
    if (action === 'preview_template') return Response.json({...definition,inputs:[{label:'实盘',value:data.values[0]}],
      reviewer:'alice',checks:[{action:'复算',expected:'98'}],confirmation:'confirmed-preview'});
    assert.equal(action,'confirm_template');
    if (!submitted) { submitted = true; throw Error('connection lost'); }
    return Response.json({id:'trigger'});
  };
  const ui = openWorkbench(t,protocol,'bob');
  const button = name => ui.get('[data-action="' + name + '"]');
  await waitFor(() => ui.get('[data-wb="room-checklists"]'));
  ui.get('[data-wb="room-checklists"]').click();
  await waitFor(() => button('template-fill'));
  assert.equal(button('template-editor'),null);
  button('template-fill').click();
  ui.get('[name="input0"]').value = '98';
  button('template-preview').click();
  await waitFor(() => button('confirm_template'));
  assert.match(ui.get('dialog').textContent,/Native Team.*alice/);
  assert.equal(calls.some(c=>c.action==='confirm_template'),false);
  button('confirm_template').click();
  await waitFor(() => ui.get('dialog [role="status"]').textContent==='connection lost');
  button('confirm_template').click();
  await waitFor(() => button('template-fill'));
  const attempts = calls.filter(c=>c.action==='confirm_template').map(c=>c.data);
  assert.equal(attempts.length,2);
  assert.deepEqual(attempts[0],attempts[1]);
  assert.ok(attempts[0].command);
  assert.equal(attempts[0].confirmation,'confirmed-preview');
});

test('named preview and historical reports resolve separate versioned identities', async t => {
  const protocol = fixture();
  const originalFetch = protocol.fetch.bind(protocol);
  const definition = {title:'重复到账复核', inputs:['流水'], steps:['复核'], execution:{mode:'code',expertId:'w-review'}, reviewerRole:'owner'};
  const reports = [{id:'w-review',version:'wb-review-v1'}, {id:'w-review',version:'retired-v0'}, undefined];
  protocol.fetch = async (actor,path,options) => {
    const route = new URL(path,origin).pathname;
    if (route === alpha) return Response.json({id:'alpha',actor,owner:'alice',members:[],tickets:[],
      configuration:{assets:[],experts:[{id:'w-review',name:'本群<复核>',profileVersion:'room-v2',skills:['qa']}]},
      checklistsEnabled:true,executionTemplatesEnabled:true});
    if (route !== alpha + '/checklists') return originalFetch(actor,path,options);
    const {action} = JSON.parse(options.body);
    if (action === 'list_templates') return Response.json({templates:[{id:'template',definition}]});
    if (action === 'preview_template') return Response.json({...definition, inputs:[{label:'流水',value:'T1'}],
      reviewer:'alice',checks:[],confirmation:'confirmed'});
    assert.equal(action,'list');
    return Response.json({assets:[],candidates:[],drafts:reports.map((executor,i)=>({id:String(i),trigger:'sent',
      task:'复核',version:'checklist',reviewReport:{summary:'已复核',executor}}))});
  };
  const ui = openWorkbench(t,protocol,'bob');
  const button = name => ui.get('[data-action="' + name + '"]');
  await waitFor(() => ui.get('[data-wb="room-checklists"]'));
  ui.get('[data-wb="room-checklists"]').click();
  await waitFor(() => button('template-fill'));
  const text = ui.get('dialog').textContent;
  assert.match(text,/实际执行：岩评 · wb-review-v1/);
  assert.match(text,/实际执行：w-review · retired-v0/);
  assert.equal(text.split('实际执行：').length-1,2);
  button('template-fill').click();
  ui.get('[name="input0"]').value='T1';
  button('template-preview').click();
  await waitFor(() => button('confirm_template'));
  assert.match(ui.get('dialog').textContent,/执行专家：本群<复核>/);
  assert.equal(ui.get('dialog').innerHTML.includes('<复核>'),false);
});

test('the room owner defines staged assignees, prior steps and a human approval gate', async t => {
  const protocol = fixture();
  const fetch = protocol.fetch.bind(protocol);
  let saved;
  protocol.fetch = async (actor, path, options) => {
    const route = new URL(path,origin).pathname;
    if (route === alpha) return Response.json({id:'alpha',actor,owner:'alice',members:[],tickets:[],
      checklistsEnabled:true,executionTemplatesEnabled:true,nativeTeamEnabled:true});
    if (route !== alpha + '/checklists') return fetch(actor,path,options);
    const {action,data} = JSON.parse(options.body);
    if (action === 'list_templates') return Response.json({templates:[]});
    if (action === 'list') return Response.json({assets:[{id:'source',content:{title:'库存',items:[]}}],
      drafts:[],candidates:[],owner:true,decider:true});
    assert.equal(action,'define_template');
    saved = data.definition;
    return Response.json({id:'published'});
  };
  const ui = openWorkbench(t,protocol,'alice');
  const button = name => ui.get('[data-action="' + name + '"]');
  const field = name => ui.get('[name="' + name + '"]');
  await waitFor(() => ui.get('[data-wb="room-checklists"]'));
  ui.get('[data-wb="room-checklists"]').click();
  await waitFor(() => button('template-editor'));
  button('template-editor').click();
  field('executor').value = 'staged';
  field('executor').onchange();
  field('templateTitle').value = '盘点';
  field('inputs').value = '数量';
  field('instruction1').value = '盘点';
  field('assignee1').value = 'inventory-auditor';
  field('review1').checked = true;
  button('add-step').click();
  field('instruction2').value = '复核';
  field('assignee2').value = 'inventory-reviewer';
  field('depends2').value = '2';
  button('define_template').click();
  await waitFor(() => ui.get('dialog [role="status"]').textContent.includes('前置步骤'));
  assert.equal(saved,undefined);
  field('depends2').value = '1';
  button('define_template').click();
  await waitFor(() => saved);
  assert.deepEqual(saved.steps,[
    {instruction:'盘点',assignee:'inventory-auditor',dependsOn:[],requiresReview:true},
    {instruction:'复核',assignee:'inventory-reviewer',dependsOn:[1],requiresReview:false},
  ]);
  assert.equal(saved.reviewerRole,'owner');
  assert.deepEqual(saved.execution,{mode:'team'});
});
