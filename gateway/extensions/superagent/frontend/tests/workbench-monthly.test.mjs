import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const web = new URL('../../../../../jiuwenswarm/channels/web/frontend/package.json', import.meta.url);
const { JSDOM, VirtualConsole } = createRequire(web)('jsdom');
const html = await readFile(new URL('../dist/workbench.html', import.meta.url), 'utf8');
const projects = '/api/superagent/v1/workbench/projects';
const app = 'https://test.example/api/application-plugins/superagent/assets/workbench.html';
const asset = { assetId: 'loan-callback-samples', revisionId: '1.0', sectionId: 'events', title: '三步回调样例' };

function fixture() {
  const rooms = new Map();
  const writes = [];
  let loseResponse = false;
  return {
    rooms, writes, loseNextResponse() { loseResponse = true; },
    async fetch(actor, path, options) {
      const url = new URL(path, app);
      const expectedActor = options.headers['x-workbench-actor'];
      if (expectedActor && decodeURIComponent(expectedActor) !== actor) return Response.json({ detail: 'ACCOUNT_CHANGED' }, { status: 403 });
      if (url.pathname === '/workbench/room') {
        return Response.json(url.searchParams.get('view') === 'catalog' ? { assets: [], experts: [], useCases: [] } : []);
      }
      if (url.pathname === projects && url.searchParams.get('view') === 'setup') {
        return Response.json({ actor, actorName: actor === 'bob' ? '成员乙' : '房主甲', projectId: 'loan-test', productLines: [{ id: 'pl-credit', name: '零售信贷产品线' }],
          members: [{ id: 'bob', name: '成员乙' }], experts: [{ id: 'w-pm', name: '中文产品决策专家', available: true,
            template: 'product-decision-expert', skills: [{ id: 'product-decision-agent', builtin: true },
              { id: 'aet-req-analysis', builtin: false }] }], assets: [asset] });
      }
      if (url.pathname === projects && options.method === 'POST') {
        const body = JSON.parse(options.body);
        writes.push(body);
        if (!rooms.has(body.id)) rooms.set(body.id, { ...body, owner: actor, project: 'loan-test',
          configurationVersion: 'v1', editVersion: 'v1', members: body.configuration.members, tickets: [], status: 'active' });
        if (loseResponse) { loseResponse = false; throw new TypeError('连接中断'); }
        return Response.json(rooms.get(body.id));
      }
      const visible = [...rooms.values()].filter(room => room.owner === actor || room.members.some(m => m.id === actor));
      if (url.pathname === projects) {
        const q = url.searchParams;
        return Response.json(visible.filter(room => (!q.has('month') || q.get('month') === room.month)
          && (!q.has('status') || q.get('status') === 'all' || q.get('status') === room.status)));
      }
      const [id, action] = url.pathname.slice(projects.length + 1).split('/');
      const room = visible.find(r => r.id === id);
      if (!room) return Response.json({ detail: 'NOT_FOUND' }, { status: 404 });
      if (action === 'history') return Response.json({ messages: [], hasMore: false, readSeq: 0, latestSeq: 0, unreadCount: 0 });
      if (action === 'receipts') return Response.json({ enabled: false, receipts: [] });
      if (action === 'configuration') {
        const body = JSON.parse(options.body);
        writes.push(body);
        return Response.json({ detail: 'CONFLICT' }, { status: 409 });
      }
      return Response.json({ ...room, actor });
    },
  };
}

function open(t, repo, actor, suffix = '#/loan/versions?month=2027-01') {
  let login = actor;
  let refresh;
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error));
  const dom = new JSDOM(html, { url: app + suffix, runScripts: 'dangerously', virtualConsole,
    pretendToBeVisual: true, beforeParse(window) {
      window.fetch = (url, options) => repo.fetch(login, url, options);
      window.setInterval = (cb, delay) => { if (delay === 2000) refresh = cb; return 0; };
    } });
  t.after(() => { dom.window.close(); assert.deepEqual(errors, []); });
  const doc = dom.window.document;
  const get = selector => doc.querySelector(selector);
  const byTest = id => get('[data-testid="' + id + '"]');
  return { get, byTest, click: id => byTest(id).click(), actor: value => { login = value; }, refresh: () => refresh(),
    fill(selector, value, event = 'change') {
      const el = get(selector); el.value = value;
      el.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    } };
}

async function until(check) {
  for (let n = 0; n < 80; n++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(check());
}

test('monthly wizard sends selections under the authenticated owner and retries lost acknowledgements once', async t => {
  const repo = fixture();
  const owner = open(t, repo, 'alice');
  await until(() => owner.byTest('loan-new-room'));
  assert.equal(owner.get('#overlay .guide'), null);
  owner.click('loan-new-room');
  owner.click('loan-next');
  assert.match(owner.get('[role=alert]').textContent, /名称/);
  owner.fill('[data-field=title]', '联贷 <放款> 配置', 'input');
  owner.click('loan-next');
  assert.equal(owner.byTest('loan-room-row'), null);
  owner.get('[data-field=member]').click();
  owner.fill('select[data-role-for=bob]', 'decider');
  owner.get('[data-field=expert]').click();
  owner.click('loan-next');
  assert.ok(owner.get('[data-field=skill][value=product-decision-agent]').checked);
  owner.get('[value=aet-req-analysis]').click();
  owner.get('[data-field=asset]').click();
  repo.loseNextResponse();
  owner.click('loan-submit');
  await until(() => owner.get('[role=alert]'));
  owner.click('loan-submit');
  await until(() => owner.get('.ct-left b')?.textContent === '联贷 <放款> 配置');
  assert.equal(repo.rooms.size, 1);
  assert.equal(repo.writes.length, 2);
  assert.deepEqual(repo.writes[0], repo.writes[1]);
  assert.equal(repo.writes[0].month, '2027-01');
  assert.deepEqual(repo.writes[0].configuration, { members: [{ id: 'bob', role: 'decider' }],
    experts: [{ id: 'w-pm', skills: ['product-decision-agent', 'aet-req-analysis'] }],
    assets: [{ assetId: asset.assetId, revisionId: asset.revisionId, sectionId: asset.sectionId }] });
  const member = open(t, repo, 'bob');
  await until(() => member.byTest('loan-enter-room'));
  assert.equal(member.byTest('loan-edit-room'), null);
  member.click('loan-filter-archived');
  await until(() => member.get('.wm-empty')?.textContent.includes('暂无'));
  member.click('loan-filter-active');
  await until(() => member.byTest('loan-enter-room'));
  member.click('loan-enter-room');
  await until(() => member.get('#composerInput')?.dataset.workbenchActor === 'bob');
  assert.equal(member.get('#composerInput').dataset.workbenchRoom, repo.writes[0].id);
  assert.match(member.byTest('loan-room-configuration').textContent, /aet-req-analysis/);
  const reopened = open(t, repo, 'bob', '?room=' + repo.writes[0].id);
  await until(() => reopened.byTest('loan-room-configuration'));
  assert.equal(reopened.get('#overlay .guide'), null);
  assert.equal(reopened.get('#sidebar .user-chip b').textContent, '成员乙');
  assert.match(reopened.byTest('loan-room-configuration').querySelector('summary').textContent, /2 位成员 · 1 位专家/);
});

test('monthly edits use the fresh roster revision and a change of login clears the previous draft', async t => {
  const repo = fixture();
  repo.rooms.set('existing', { id: 'existing', title: '已有房间', owner: 'alice', month: '2027-01', status: 'active',
    editVersion: 'roster-2', configurationVersion: 'config-1', members: [], tickets: [],
    configuration: { members: [], experts: [], assets: [] } });
  const view = open(t, repo, 'alice');
  await until(() => view.byTest('loan-edit-room'));
  view.click('loan-edit-room');
  await until(() => view.byTest('loan-next'));
  assert.ok(view.byTest('loan-create-name').disabled);
  view.click('loan-next'); view.click('loan-next'); view.click('loan-submit');
  await until(() => view.get('[role=alert]'));
  assert.equal(repo.writes.at(-1).expectedVersion, 'roster-2');
  assert.match(view.get('[role=alert]').textContent, /配置已有更新/);
  view.actor('bob');
  await view.refresh();
  await until(() => view.byTest('loan-new-room') && !view.byTest('loan-room-row'));
  assert.equal(view.byTest('loan-create'), null);
  assert.equal(view.get('.wm-account').textContent, '成员乙');
});

test('archive chapter switches discard late responses and a removed membership clears the open chapter', async t => {
  const repo = fixture();
  const pins = ['101', '102'].map(code => ({ sectionId: code, title: 'WB-' + code, sourceVersion: 'r' + code }));
  repo.rooms.set('archive', { id:'archive', title:'历史协作室', owner:'alice', month:'2027-01', status:'archived',
    members:[{id:'bob',role:'member'}], archive:{assetId:'room-archive-archive', revisionId:'archive-v1', sections:pins} });
  let finish;
  const fetch = repo.fetch.bind(repo);
  repo.fetch = async (actor, path, options) => {
    const url = new URL(path, app);
    if (url.searchParams.get('view') !== 'asset') return fetch(actor, path, options);
    assert.equal(options.headers['x-workbench-actor'], 'bob');
    const id = url.searchParams.get('section');
    if (id === '101') await new Promise(resolve => { finish = resolve; });
    return Response.json({ title:'WB-' + id, body:'原摘要 ' + id, source:{ref:'r'+id} });
  };
  const person = open(t, repo, 'bob');
  await until(() => person.byTest('loan-open-archive'));
  person.click('loan-open-archive');
  await until(() => finish);
  person.get('[data-month-action="chapter"][data-id="102"]').click();
  await until(() => person.get('.wm-archive-body')?.textContent === '原摘要 102');
  finish();
  await person.refresh();
  assert.equal(person.get('.wm-archive-body').textContent, '原摘要 102');
  assert.equal(person.byTest('loan-archive-preview'), null);
  repo.rooms.get('archive').members = [];
  await person.refresh();
  await until(() => !person.byTest('loan-archive-section'));
  assert.equal(person.byTest('loan-open-archive'), null);
});
