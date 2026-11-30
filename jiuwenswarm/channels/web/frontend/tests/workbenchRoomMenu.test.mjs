import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';

const origin = 'https://workspace.test';
const plugin = { plugin_id: 'superagent', id: 'superagent-workbench', nav_key: 'app:superagent-workbench',
  enabled: true, render_mode: 'iframe', entry_url: '/api/application-plugins/superagent/assets/workbench.html' };
const dom = new JSDOM('<div id="root"></div>', { url: origin, pretendToBeVisual: true });
let api, root;
const originalFetch = globalThis.fetch;

before(async () => {
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) Object.defineProperty(globalThis, key, { value, configurable: true });
  const bundle = await build({ stdin: { contents: "export * from './src/applicationPlugins/workbenchRooms'; export * from './src/applicationPlugins/WorkbenchRoomMenu';",
    resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, packages: 'external', platform: 'node', format: 'esm',
    write: false, loader: { '.css': 'empty' } });
  await mkdir('node_modules/.cache/workbench-rooms', { recursive: true });
  await writeFile('node_modules/.cache/workbench-rooms/test.mjs', bundle.outputFiles[0].text);
  api = await import('../node_modules/.cache/workbench-rooms/test.mjs');
  await i18next.init({ lng: 'en', resources: { en: { translation: JSON.parse(await readFile('src/i18n/locales/en.json', 'utf8')) } } });
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  root = null;
  globalThis.fetch = originalFetch;
});
after(() => dom.window.close());

test('a room opens only in the enabled same-origin Workbench contribution', () => {
  assert.equal(api.workbenchRoomEntry([], origin), undefined);
  for (const change of [{ enabled: false }, { render_mode: 'none' }, { id: 'superagent-panel' },
    { nav_key: 'app:another' }, { plugin_id: 'another' }, { entry_url: 'https://other.test/' }, { entry_url: 'mailto:x' }]) {
    assert.equal(api.workbenchRoomEntry([{ ...plugin, ...change }], origin), undefined);
  }
  const entry = api.workbenchRoomEntry([plugin], origin);
  const href = new URL(api.workbenchRoomUrl(entry, 'room #/&'));
  assert.equal(href.pathname, plugin.entry_url);
  assert.equal(href.searchParams.get('room'), 'room #/&');
  assert.equal(href.hash, '');
  assert.equal(entry.search, '');
});

function query(suffix) {
  return document.querySelector('[data-testid="application-plugins-workbench-' + suffix + '"]');
}

async function mount(onSelect) {
  root = createRoot(document.getElementById('root'));
  await act(async () => root.render(createElement(I18nextProvider, { i18n: i18next },
    createElement(api.WorkbenchRoomMenu, { onSelect }))));
}

test('menu lists the account’s rooms on demand and selects its room ID without starting execution', async () => {
  let allowed = [{ id: 'room-2', title: 'Project group' }];
  const calls = [], selected = [];
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return { ok: true, json: async () => allowed };
  };
  await mount(id => selected.push(id));
  assert.equal(calls.length, 0);
  await act(async () => query('rooms-trigger').click());
  const option = query('room-option');
  assert.equal(option.textContent, 'Project group');
  await act(async () => option.click());
  assert.deepEqual(selected, ['room-2']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/superagent/v1/workbench/projects');
  assert.equal(calls[0][1].credentials, 'same-origin');
  assert.equal(calls[0][1].method ?? 'GET', 'GET');

  allowed = [];
  await act(async () => query('rooms-trigger').click());
  assert.equal(query('room-option'), null);
  assert.equal(query('room-status').textContent, 'No rooms available');
  assert.equal(calls.length, 2);
});

test('a failed or cancelled read never turns into a room or a write', async () => {
  const requests = [], selected = [];
  globalThis.fetch = (url, options) => new Promise(resolve => requests.push({ resolve, signal: options.signal }));
  await mount(id => selected.push(id));
  await act(async () => query('rooms-trigger').click());
  await act(async () => query('room-list').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(requests[0].signal.aborted, true);
  await act(async () => query('rooms-trigger').click());
  await act(async () => requests[1].resolve({ ok: false, status: 403 }));
  await act(async () => requests[0].resolve({ ok: true, json: async () => [{ id: 'old', title: 'Revoked' }] }));
  assert.equal(query('room-option'), null);
  assert.match(query('room-status').textContent, /load rooms/);
  assert.deepEqual(selected, []);
});
