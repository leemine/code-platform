import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = new URL('./', import.meta.url)
const web = new URL('../../../../jiuwenswarm/channels/web/frontend/', root)
const require = createRequire(new URL('package.json', web))
const { build } = require('esbuild')
const read = path => readFile(new URL(path, root), 'utf8')
const out = new URL('dist/', root)
await mkdir(out, { recursive: true })
await copyFile(new URL("src/loan-callback-v1.html", root), new URL("loan-callback-v1.html", out))
const manifest = JSON.parse(await read('vendor/SOURCE.json'))
for (const [path, hash] of Object.entries(manifest.sha256)) {
  const bytes = await readFile(new URL('vendor/' + path, root))
  if (createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw new Error('Original SuperAgent asset changed: ' + path)
  }
}
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: ['src/panel.tsx'],
  outfile: fileURLToPath(new URL('panel.mjs', out)),
  bundle: true,
  minify: true,
  format: 'esm',
  jsx: 'automatic',
  target: 'chrome107',
  nodePaths: [fileURLToPath(new URL('node_modules/', web))],
  plugins: [{
    name: 'raw-css',
    setup(context) {
      context.onResolve({ filter: /\.css\?raw$/ }, args => ({
        path: fileURLToPath(new URL(args.path.slice(0, -4), 'file://' + args.resolveDir + '/')),
        namespace: 'css-text',
      }))
      context.onLoad({ filter: /.*/, namespace: 'css-text' }, async args => ({
        contents: await readFile(args.path, 'utf8'), loader: 'text',
      }))
    },
  }],
})

const { asset, useCase } = await import(new URL('vendor/workbench/fixtures.mjs', root))
await writeFile(new URL('workbench-fixtures.json', out), JSON.stringify({ asset, useCase }))

const originalBridge = await read('vendor/workbench/standalone-bridge.js')
const originalWorkbench = await read('vendor/workbench/index.html')
const bridge = (await Promise.all(['workbench-experts.js', 'workbench-execution-templates.js', 'workbench-checklists.js', 'workbench-receipts.js', 'workbench-monthly.js', 'workbench-deliverables.js', 'workbench.js']
  .map(name => read('src/' + name)))).join('\n')

function replaceOnce(html, before, after) {
  if (html.split(before).length !== 2) throw new Error('Workbench adapter anchor changed: ' + before)
  return html.replace(before, () => after)
}

let workbench = replaceOnce(originalWorkbench, originalBridge, bridge)
workbench = replaceOnce(workbench, '</style>\n</head>', (await read('src/workbench-receipts.css')) + (await read('src/workbench-monthly.css')) + (await read('src/workbench-deliverables.css')) + '\n</style>\n</head>')
workbench = replaceOnce(workbench, '    <div class="chat-rule">\n      <span class="cr-main">',
  "    ${__req('js/workbench-live.js').roomBar()}\n    <div class=\"chat-rule\">\n      <span class=\"cr-main\">")
workbench = replaceOnce(workbench, "<button class=\"send-btn\" data-act=\"send\">${icon('send', 15)}</button>",
  "<button class=\"send-btn\" data-act=\"send\" data-testid=\"workbench-send\">${__req('js/workbench-live.js').sendLabel() || icon('send', 15)}</button>")
workbench = replaceOnce(workbench,
  "  <div class=\"rail-card\">\n    <div class=\"rail-head\">\n      <span>${icon('users', 14)} 后台 Worker 团队",
  "  ${__req('js/workbench-live.js').prototypeCard(p.id)}\n  <div class=\"rail-card\">\n    <div class=\"rail-head\">\n      <span>${icon('users', 14)} 后台 Worker 团队")
workbench = replaceOnce(workbench, 'const person = isBot ? BOT : getMember(m.authorId);',
  'const person = isBot ? BOT : m.livePerson ?? getMember(m.authorId);')
const live = "__req('js/workbench-live.js')"
workbench = replaceOnce(workbench, "  const h = location.hash || '#/project/pj-order/chat';",
  "  const h = location.hash || (new URLSearchParams(location.search).has('room') ? '#/project/pj-order/chat' : '#/loan/versions');")
workbench = replaceOnce(workbench, "  if (parts[0] === 'project' && parts[1]) {",
  `  if (parts[0] === 'loan' && parts[1]?.split('?')[0] === 'versions') {
    state.ui.guideOpen = false;
    state.ui.modal = null;
    state.ui.drawer = null;
    return { name: 'monthly' };
  }
  if (parts[0] === 'project' && parts[1]) {`)
workbench = replaceOnce(workbench, '  <nav class="nav-main">', `  <nav class="nav-main">
    <button class="nav-item \${route.name === 'monthly' ? 'on' : ''}" data-act="nav" data-href="#/loan/versions">
      \${icon('chat', 16)}<span>版本协作室</span></button>`)
workbench = replaceOnce(workbench, '  view.innerHTML = viewHTML();',
  `  if (state.route.name === 'monthly') ${live}.monthly.mount(view);
  else { ${live}.monthly.leave(); view.innerHTML = viewHTML(); }`)
workbench = replaceOnce(workbench, '  let crumbs = [{ label:', `  if (route.name === 'monthly') return '<div class="tb-left"><div class="crumbs"><a href="#/portfolio">产品线总览</a> / <b>版本协作室</b></div></div><span class="wm-account">' + esc(${live}.monthly.actor() || '') + '</span>';
  let crumbs = [{ label:`)
workbench = replaceOnce(workbench, '      <div><b>李明</b><span>产品负责人</span></div>',
  `      <div><b>\${esc(${live}.displayAccount() || '李明')}</b><span>\${${live}.displayAccount() ? '登录账号' : '产品负责人'}</span></div>`)
workbench = replaceOnce(workbench, 'font-size:12px">李明</span>\n      <div><b>', `font-size:12px">\${esc((${live}.displayAccount() || '李明').slice(0, 2))}</span>\n      <div><b>`)
workbench = replaceOnce(workbench, 'font-size:12px">李明</span>\n  </div>', `font-size:12px">\${esc((${live}.displayAccount() || '李明').slice(0, 2))}</span>\n  </div>`)
workbench = replaceOnce(workbench, '  const msgs = messagesOf(p.id);',
  `  const msgs = messagesOf(p.id);
  const roomView = ${live};
  const sharedRoom = roomView.sharedRoom();`)
workbench = replaceOnce(workbench, '<b>${esc(p.name)} · 需求协作室</b>',
  '<b>${esc(roomView.roomTitle() || p.name + " · 需求协作室")}</b>')
workbench = replaceOnce(workbench, '<span class="ct-sub">群内只有小需一个 AI ·',
  '<span class="ct-sub"${sharedRoom ? \' hidden\' : \'\'}>群内只有小需一个 AI ·')
workbench = replaceOnce(workbench, '<div class="chat-rule">',
  '<div class="chat-rule"${sharedRoom ? \' style="display:none"\' : \'\'}>')
workbench = replaceOnce(workbench, '<div class="msgs" id="msgs">',
  '<div class="msgs" id="msgs"${roomView.roomViewAttribute()}>\n      ${roomView.historyControls()}')
workbench = replaceOnce(workbench,
  "'<div class=\"rail-empty\">点击「只读用例」或「评审一致性」，即可向真实 SuperAgent 发起任务。</div>'",
  "'<div class=\"rail-empty\">' + esc(roomView.roomEmpty() || '点击「只读用例」或「评审一致性」，即可向真实 SuperAgent 发起任务。') + '</div>'")
workbench = replaceOnce(workbench, '    <div class="composer">\n      <div class="quick-row">',
  `    <div class="composer">
      \${roomView.roomComposerStatus()}
      <div class="quick-row"\${sharedRoom ? ' style="display:none"' : ''}>`)
workbench = replaceOnce(workbench,
  'maxlength="600" placeholder="对小需说需求，或和同事讨论。Router 会自动判断要不要派活。Shift + Enter 换行"',
  '${roomView.roomComposer() || \'maxlength="600" placeholder="对小需说需求，或和同事讨论。Router 会自动判断要不要派活。Shift + Enter 换行"\'}')
workbench = replaceOnce(workbench, '<button class="icon-btn" title="上传需求文档" data-act="open-upload">',
  '<button class="icon-btn" title="上传需求文档" data-act="open-upload"${sharedRoom ? \' style="display:none"\' : \'\'}>')
workbench = replaceOnce(workbench, '<span class="hint">Router 按任务语义选择专家</span>',
  '<span class="hint">${sharedRoom ? "群消息" : "Router 按任务语义选择专家"}</span>')
workbench = replaceOnce(workbench, '${MEMBERS.filter(m => !m.me).map(m =>',
  '${sharedRoom ? roomView.roomMentionChoices() : MEMBERS.filter(m => !m.me).map(m =>')
workbench = replaceOnce(workbench, '<div class="mp-foot">${icon(\'route\', 11)} Worker 不可 @，由 Router 按任务类型自动派发</div>',
  '<div class="mp-foot"${sharedRoom ? \' hidden\' : \'\'}>${icon(\'route\', 11)} Worker 不可 @，由 Router 按任务类型自动派发</div>')
workbench = replaceOnce(workbench,
  '  return `<div class="msg ${isBot ? \'ai\' : \'\'}"${m.liveThread',
  `  return \`<div class="msg \${isBot ? 'ai' : ''}"\${${live}.roomMessageAttribute(m)}\${m.liveThread`)
workbench = replaceOnce(workbench, '${m.text ? `<div class="bubble">${esc(m.text)}</div>` : \'\'}',
  `\${m.text ? \`<div class="bubble">\${esc(m.text)}</div>\` : ''}
      \${${live}.roomMessageMentions(m)}`)
workbench = replaceOnce(workbench, '  if (ta) composerDraft = ta.value;',
  `  const roomView = ${live};
  if (ta && !roomView.captureComposer(ta)) composerDraft = ta.value;`)
workbench = replaceOnce(workbench, "  const msgsEl = document.getElementById('msgs');",
  "  const msgsEl = document.getElementById('msgs');\n  const previousRoom = roomView.captureRoomView(msgsEl);")
workbench = replaceOnce(workbench, '    nta.value = composerDraft;\n    if (focused) nta.focus();',
  `    if (!roomView.restoreComposer(nta)) nta.value = composerDraft;
    if (focused && ta.dataset.workbenchRoom === nta.dataset.workbenchRoom) {
      nta.focus();
      nta.setSelectionRange(ta.selectionStart, ta.selectionEnd);
    }`)
workbench = replaceOnce(workbench, '  if (newMsgs) {',
  '  if (newMsgs && !roomView.restoreRoomView(newMsgs, previousRoom)) {')
workbench = replaceOnce(workbench, "      composerDraft = '';\n      sendMessage(state.route.projectId, text);",
  "      if (!input.dataset.workbenchRoom) composerDraft = '';\n      sendMessage(state.route.projectId, text);")
workbench = replaceOnce(workbench, "    composerDraft = '';\n    sendMessage(state.route.projectId, text);",
  "    if (!ta.dataset.workbenchRoom) composerDraft = '';\n    sendMessage(state.route.projectId, text);")
await writeFile(new URL('workbench.html', out), workbench)
for (const [from, to] of [
  ['src/index.html', 'index.html'], ['src/app.js', 'app.js'], ['src/styles.css', 'styles.css'],
  ['src/panel.html', 'panel.html'], ['vendor/SOURCE.json', 'SOURCE.json'],
  ['vendor/panel/LICENSE', 'SUPERAGENT.LICENSE'],
  ['vendor/workbench/business-catalog.json', 'business-catalog.json'], ['vendor/workbench/experts.json', 'experts.json'],
  ['src/loan-prototype.html', 'loan-prototype.html'],
]) {
  await copyFile(new URL(from, root), new URL(to, out))
}
