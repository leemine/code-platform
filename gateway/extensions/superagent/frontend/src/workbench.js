/* Included by build-standalone.py inside the original prototype's module loader. */
__def('js/workbench-live.js', function (exports, __req) {
  'use strict';
  const store = __req('js/store.js');
  const { esc, icon } = __req('js/ui.js');
  const { state, emit, toast } = store;
  const project = 'pj-order';
  const rooms = new Map();
  const statuses = { received: 'queued', routing: 'queued', working: 'running', awaiting_decision: 'blocked',
    resuming: 'running', ready: 'done', ended: 'failed', failed: 'failed' };
  const choices = { published: '采纳已发布规则并恢复', exception: '保留项目例外并恢复' };
  let revision = '';
  let catalogRevision = '';
  let catalog;
  let selection = {};
  let pendingSend;
  let selectedThread = '';
  let selectedExpert = '';
  let selectedMention = '';
  let projectList = [];
  let projectRoom;
  let selectedProjectRoom = new URLSearchParams(location.search).get('room') || '';
  let group;
  let readHistory;
  let roomRevision = '';
  let posting = false;
  let polling = false;
  let decision;
  let connected = false;
  const detailCache = new Map();

  function time(at) {
    return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function messageId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  async function api(path, data) {
    const base = /^(projects|topics)(?:[/?]|$)/.test(path) ? '/api/superagent/v1/workbench/' : '/workbench/';
    const response = await fetch(base + path, { cache: 'no-store',
      headers: { 'x-workbench': '1', ...(data ? { 'content-type': 'application/json' } : {}) },
      ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}) });
    if (response.redirected && new URL(response.url).pathname === '/login') throw new Error('登录已过期，请重新登录 3082');
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload.detail || String(payload)), { status: response.status });
    return payload;
  }

  function title(room) {
    return room.ticket?.title || room.userText || '协作室任务';
  }

  function task(room) {
    const at = Date.parse(room.messages[0].at);
    const stop = Date.parse(room.ticket?.ended?.at ?? room.ticket?.report?.at ?? room.messages.at(-1).at);
    return { id: room.ticket?.id ?? room.id, liveThread: room.id, projectId: project,
      workerId: room.ticket?.expertId, title: title(room), status: statuses[room.phase] ?? 'queued',
      elapsed: Math.max(0, stop - at), desc: room.expert?.skill ?? 'SuperAgent 任务', reads: room.reads };
  }

  function flatten(room) {
    const root = room.messages[0];
    const workerId = room.ticket?.expertId;
    const records = [{ id: root.id, liveThread: room.id, type: 'human', authorId: 'u-liming', text: root.text, time: time(root.at), at: root.at }];
    if (!room.direct && (room.ticket || ['received', 'routing'].includes(room.phase))) {
      records.push({ id: 'route-' + room.id, type: 'router', state: room.ticket ? 'decided' : 'thinking',
        live: true, workerId, skill: room.expert?.skill, ticketId: room.ticket?.id,
        intervene: Boolean(room.ticket), intent: title(room), time: time(root.at), at: root.at });
    }
    const ask = room.messages.filter(message => message.kind === 'reply').at(-1)?.id;
    for (const item of room.messages.slice(1)) {
      const bot = item.by === '小需';
      const hasArtifact = bot && room.artifact && item.kind === 'reply' &&
        item.text.includes('/workbench/#' + room.id);
      let text = item.text;
      if (hasArtifact) text = text.replace(room.artifact.url, '').replace(/\s+$/, '');
      records.push({ id: item.id, liveThread: room.id, type: bot ? 'bot' : 'human',
        authorId: bot ? 'bot' : 'u-liming', via: bot ? item.expertId ?? workerId : undefined,
        taskId: item.kind === 'acknowledgement' ? room.ticket?.id : undefined,
        liveDecision: item.id === ask && room.phase === 'awaiting_decision' && room.businessDecision,
        liveResult: hasArtifact, text, time: time(item.at), at: item.at });
    }
    return records;
  }

  async function refresh() {
    if (polling) return;
    polling = true;
    try {
      const [data, directory] = await Promise.all([api('room?view=timeline&project=' + project), api('room?view=catalog')]);
      const next = JSON.stringify(data);
      const requested = selectedProjectRoom;
      const [nextList, nextRoom] = await Promise.all([
        api('projects'),
        requested ? api('projects/' + encodeURIComponent(requested)).catch(error => {
          if (error.status === 404) return null;
          throw error;
        }) : null,
      ]);
      if (requested !== selectedProjectRoom) return;
      if (requested && !nextRoom) {
        selectedProjectRoom = '';
        const url = new URL(location.href);
        url.searchParams.delete('room');
        history.replaceState(null, '', url);
      }
      const combined = JSON.stringify([nextList, nextRoom]);
      const projectChanged = combined !== roomRevision;
      projectList = nextList;
      projectRoom = nextRoom;
      roomRevision = combined;
      const nextCatalog = JSON.stringify(directory);
      if (next === revision && nextCatalog === catalogRevision && !projectChanged && connected) return;
      revision = next;
      if (nextCatalog !== catalogRevision) {
        catalogRevision = nextCatalog;
        catalog = directory;
        detailCache.clear();
        state.features = directory.assets.map(asset => ({
          ...asset, desc: asset.description, freshness: asset.freshness ?? null, lastCheck: asset.checkedAt ?? '—',
          owner: asset.owner ?? '—', version: asset.revisions[0].id, history: asset.revisions,
          useCases: directory.useCases.filter(item => item.assetId === asset.id).length,
        }));
        state.workers = directory.experts.map(expert => ({ ...expert,
          skills: [expert.skill], status: 'idle' }));
        state.liveBusinessAssets = directory.assets.filter(asset => !asset.demo && !asset.simulation).length;
        state.liveSimulationAssets = directory.assets.filter(asset => asset.simulation).length;
      }
      connected = true;
      rooms.clear();
      for (const room of data) rooms.set(room.id, room);
      state.liveConnection = 'SuperAgent 已连接';
      renderMessages();
      state.tasks = data.filter(room => room.ticket).map(task);
      state.logs = data.flatMap(room => room.ticket?.report ? [{ id: room.id, time: time(room.ticket.report.at),
        at: room.ticket.report.at, workerId: room.ticket?.expertId, text: room.ticket.report.summary,
        level: room.phase === 'failed' ? 'warn' : 'info' }] : []).sort((a, b) => b.at.localeCompare(a.at));
      state.alerts = data.filter(room => room.phase === 'awaiting_decision' && room.ticket?.attention &&
        room.messages.some(message => message.kind === 'reply')).map(room => ({
          liveThread: room.businessDecision ? room.id : undefined, time: time(room.ticket.attention.at), level: 'warn',
          title: 'SuperAgent 等待人工裁定', detail: room.ticket.attention.question, resolved: false }));
      for (const worker of state.workers) {
        const tasks = state.tasks.filter(task => task.workerId === worker.id);
        const done = tasks.filter(task => task.status === 'done');
        const ended = tasks.filter(task => ['done', 'failed'].includes(task.status));
        worker.status = tasks.some(task => task.status === 'running') ? 'busy' : 'idle';
        worker.done = done.length;
        worker.success = ended.length ? Math.round(done.length * 100 / ended.length) + '%' : '—';
        worker.avg = done.length ? (done.reduce((sum, task) => sum + task.elapsed, 0) / done.length / 1000).toFixed(1) + 's' : '—';
      }
      state.stats = { intervened: state.tasks.length, doneToday: state.tasks.filter(t => t.status === 'done').length,
        dispatched: state.tasks.length };
      emit();
    } catch (error) {
      const message = 'SuperAgent 同步失败：' + error.message;
      if (state.liveConnection !== message) {
        connected = false;
        state.liveConnection = message;
        emit();
      }
    } finally {
      polling = false;
    }
  }

  function unavailable() {
    toast('该操作仍是原型功能。可在协作室发起文档任务，或从业务资产中心引用版本。', 'warn');
  }

  async function send(projectId, raw, context) {
    const text = raw?.trim();
    if (!text || posting) return;
    if (projectId !== project) {
      toast('真实验证请在「消费信贷中台 2.0」协作室发起。', 'warn');
      return;
    }
    if (!catalog) {
      toast('正在读取协作室目录，请稍后。', 'warn');
      return;
    }
    if (projectRoom) {
      if (context?.demo || context?.delivery) {
        toast('请回到主会话，再使用派工快捷操作。', 'warn');
        return;
      }
      const fields = { text, roomId: projectRoom.id };
      if (!pendingSend || JSON.stringify(fields) !== pendingSend.key) {
        pendingSend = { id: messageId(), text, key: JSON.stringify(fields) };
      }
      await mutate('projects/' + encodeURIComponent(projectRoom.id) + '/message',
        { id: pendingSend.id, text }, () => clearComposer(text));
      return;
    }
    const selected = rooms.get(selectedThread);
    if (selected?.stopped || selected?.uncertain) {
      toast('可查看原会话记录。工单当前无法继续派工。', 'warn');
      return;
    }
    const named = text.match(/[\w.-]+/g) ?? [];
    const mentionedCase = catalog.useCases.find(item => named.includes(item.id));
    const demo = catalog.assets.find(asset => asset.demo);
    const requestedCase = mentionedCase?.id ?? selection.useCase?.id;
    const usingDemo = context?.demo && (!selection.asset || selection.asset.assetId === demo.id) &&
      (!requestedCase || catalog.useCases.some(item => item.id === requestedCase && item.assetId === demo.id));
    const asset = selection.asset ?? (usingDemo && context.demo === 'review' ? defaultRef(demo) : undefined);
    const useCaseId = requestedCase ?? (usingDemo ? relatedCases(demo.id)[0]?.id : undefined);
    const fields = { text, projectId, asset, useCaseId, threadId: selectedThread || undefined,
      expertId: context?.delivery ? undefined : selectedExpert || undefined,
      delivery: context?.delivery, mention: context?.delivery ? undefined : selectedMention || undefined };
    if (!pendingSend || JSON.stringify(fields) !== pendingSend.key) {
      pendingSend = { id: messageId(), ...fields, key: JSON.stringify(fields) };
    }
    const { key, ...input } = pendingSend;
    posting = true;
    try {
      await api('messages', input);
      if (input.delivery) await selectThread(input.id);
      clearComposer(text);
      await refresh();
      emit();
    } catch (error) {
      toast('真实任务提交失败：' + error.message, 'warn');
    } finally {
      posting = false;
    }
  }

  async function decide(id, choice) {
    const room = rooms.get(id);
    const attentionId = room?.ticket?.attention?.id;
    if (!attentionId || !choices[choice] || posting) return;
    if (!decision || decision.attentionId !== attentionId || decision.choice !== choice) decision = {
      id: messageId(), threadId: id, ticketId: room.ticket.id, attentionId, choice };
    posting = true;
    try {
      await api('decisions', decision);
      decision = undefined;
      state.ui.modal = null;
      await refresh();
      emit();
    } catch (error) {
      toast('裁定提交失败：' + error.message, 'warn');
    } finally {
      posting = false;
    }
  }

  function modal(value) {
    const room = rooms.get(value.threadId);
    if (!room) return '';
    const isDecision = value.type === 'liveDecision';
    const ticket = room.ticket;
    const citation = room.artifact?.citation ?? room.citation;
    const body = isDecision ? ticket?.attention?.question ?? '该问题已处理。' : room.artifact?.text ?? '等待结果。';
    const actions = isDecision && room.phase === 'awaiting_decision' ? Object.entries(choices)
      .map(([choice, label]) => `<button class="btn ${choice === 'published' ? 'primary' : ''}" data-act="live-decide" data-thread="${esc(room.id)}" data-choice="${choice}">${label}</button>`).join('') : '';
    return `<div class="modal-mask" data-act="close-modal"></div><section class="modal" role="dialog" aria-modal="true" aria-label="${isDecision ? '人工裁定' : '真实任务结果'}">
      <header class="mo-head"><div><h3>${isDecision ? '人工裁定' : '真实任务结果'}</h3><p>Ticket ${esc(ticket?.id ?? '')}${citation ? ' · ' + [citation.assetId, citation.revisionId, citation.sectionId, citation.source?.label].filter(Boolean).map(esc).join(' / ') : ''}</p></div>
      <button class="icon-btn" data-act="close-modal" aria-label="关闭">${icon('x', 16)}</button></header>
      <div class="mo-body" style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:50vh;overflow:auto">${esc(body)}</div>
      <footer class="mo-foot"><button class="btn ghost" data-act="close-modal">关闭</button>${actions}</footer></section>`;
  }

  function defaultRef(asset) {
    const revision = asset.revisions[0];
    return { assetId: asset.id, revisionId: revision.id, sectionId: revision.sections[0].id };
  }

  function useInChat(name, value) {
    selection[name] = value;
    state.ui.drawer = null;
    state.ui.tab = 'chat';
    location.hash = '#/project/' + project + '/chat';
    emit();
  }

  function clearComposer(text) {
    pendingSend = undefined;
    selection = {};
    selectedExpert = '';
    selectedMention = '';
    const composer = document.getElementById('composerInput');
    if (composer?.value.trim() === text) composer.value = '';
  }

  function renderMessages() {
    state.messages[project] = projectRoom
      ? projectRoom.messages.map(item => ({ id: item.id, type: 'human',
        livePerson: { name: item.actor, short: item.actor.slice(0, 2), color: '#506888',
          role: item.actor === projectRoom.owner ? '负责人'
            : projectRoom.members.some(member => member.id === item.actor && member.role === 'decider') ? '裁定人' : '成员' },
        text: item.text, time: time(item.at), at: item.at }))
      : Array.from(rooms.values()).filter(item => !selectedThread || item.id === selectedThread)
        .flatMap(flatten).sort((a, b) => a.at.localeCompare(b.at));
  }

  async function mutate(path, payload, after) {
    if (posting) return;
    posting = true;
    try {
      const result = await api(path, payload);
      if (after) await after(result);
      await refresh();
      emit();
    } catch (error) {
      toast('操作失败：' + error.message, 'warn');
    } finally {
      posting = false;
    }
  }

  async function selectThread(id) {
    selectedThread = id;
    selectedExpert = '';
    selectedMention = '';
    readHistory = undefined;
    group = undefined;
    if (rooms.get(id)?.ticket?.group) {
      await loadGroup(id);
    }
    renderMessages();
    emit();
  }

  async function loadGroup(id) {
    try {
      const details = await api('topics/' + encodeURIComponent(id) + '/group');
      if (id === selectedThread) group = details;
    } catch (error) {
      toast('读取群成员失败：' + error.message, 'warn');
    }
  }

  function sendLabel() {
    return !projectRoom && (selectedExpert || selectedMention) ? '执行' : '';
  }

  function attachments() {
    if (state.route.projectId !== project || projectRoom) return '';
    const { asset, useCase } = selection;
    const options = Array.from(rooms.values()).filter(item => item.ticket);
    const active = rooms.get(selectedThread);
    return `<div class="quick-row" style="align-items:center;flex-wrap:wrap">
      <label style="min-width:0;display:inline-flex;align-items:center;gap:4px">话题 <select id="workbench-topic" class="sel" style="max-width:260px;text-overflow:ellipsis" data-testid="workbench-topic-select" aria-label="选择话题">
        <option value="">新话题</option>
        ${options.map(item => `<option value="${esc(item.id)}"${item.id === selectedThread ? ' selected' : ''}>${esc(title(item))}</option>`).join('')}
      </select></label>
      ${group ? `<label>@ 成员 <select id="workbench-mention" aria-label="选择 Team 成员">
        <option value="">请选择</option>
        ${group.members.map(member => `<option value="${esc(member.member_name)}"${member.member_name === selectedMention ? ' selected' : ''}>${esc(member.display_name || member.member_name)}</option>`).join('')}
      </select></label>` : `<label>专家协作 <select class="sel" id="workbench-expert" aria-label="专家协作" data-testid="workbench-expert-select">
        <option value="">请选择</option>
        ${(catalog?.experts ?? []).filter(expert => expert.executable).map(expert => `<option value="${esc(expert.id)}"${expert.id === selectedExpert ? ' selected' : ''}>${esc(expert.name)} · ${esc(expert.skill)}</option>`).join('')}
      </select></label>`}
      ${!selectedThread && catalog?.nativeTeam ? '<button class="q" data-wb="team">指派 Team</button>' : ''}
      ${!selectedThread && catalog?.nativeGroup ? '<button class="q" data-wb="group">新建 Team 协作会话</button>' : ''}
      ${active?.sessionId ? `<a class="q" data-testid="workbench-open-session" target="_top" href="/chat/${encodeURIComponent(active.sessionId)}?application=superagent">打开 WorkSwarm 会话${active.pendingApproval ? ' · 待审批' : ''}</a>` : ''}
      <button class="q" data-act="open-assets">${icon('archive', 12)} 选择资产版本</button>
      ${asset ? `<button class="q" data-act="live-remove-attachment" data-id="asset" title="移除引用">${[catalog?.assets.find(item => item.id === asset.assetId)?.name, asset.revisionId, asset.sectionId].filter(Boolean).map(esc).join(' / ')} ×</button>` : ''}
      ${useCase ? `<button class="q" data-act="live-remove-attachment" data-id="useCase" title="移除引用">${esc(useCase.id)} ×</button>` : ''}
    </div>`;
  }

  function roomBar() {
    if (state.route.projectId !== project) return '';
    const room = projectRoom;
    const selection = `<label>协作室 <select class="sel" id="workbench-project-room" aria-label="选择协作室">
      <option value="">主会话</option>
      ${projectList.map(item => `<option value="${esc(item.id)}"${item.id === selectedProjectRoom ? ' selected' : ''}>${esc(item.title)}</option>`).join('')}
    </select></label>`;
    const body = !room ? `<button class="q" data-wb="create-room">创建联合贷协作室</button>${groupControls()}`
      : roomControls(room);
    return `<div class="quick-row" data-testid="workbench-room-controls" style="flex-wrap:wrap;max-height:220px;overflow:auto;padding:5px 14px">${selection}${body}</div>`;
  }

  function roomControls(room) {
    const owner = room.actor === room.owner;
    const canDecide = owner || room.members.some(member => member.id === room.actor && member.role === 'decider');
    const decision = room.decision?.choice === 'partial_notice' ? '每笔成功时通知' : '全部完成时通知';
    const memberForm = owner ? `<input id="workbench-room-member" aria-label="已授权账号 ID" placeholder="已授权账号 ID" maxlength="160">
      <select id="workbench-room-role" aria-label="房间角色"><option value="member">成员</option><option value="decider">裁定人</option></select>
      <button class="q" data-wb="add-room-member">保存成员</button>` : '';
    const roster = room.members.map(member => `<span>${esc(member.id)} · ${member.role === 'decider' ? '裁定人' : '成员'}</span>${owner ?
      `<button class="q" data-wb="revoke-room-member" data-id="${esc(member.id)}" aria-label="撤销 ${esc(member.id)}">撤销</button>` : ''}`).join('');
    const ruling = room.decision ? `<span>已裁定 · ${decision} · ${esc(room.decision.by)}</span>`
      : canDecide ? '<button class="q" data-wb="room-decision" data-id="partial_notice">裁定每笔通知</button><button class="q" data-wb="room-decision" data-id="final_notice_only">裁定完成后通知</button>' : '';
    const split = room.decision && owner && !room.tickets.length ? '<button class="q" data-wb="split">提交四张工单</button>' : '';
    const tickets = room.tickets.map(item => {
      const label = item.accepted ? '已验收' : item.report?.state === 'ready' ? '待验收'
        : !item.eligible ? '等待前置工单验收' : '已交付派工';
      const result = item.report || item.accepted;
      const accept = canDecide && item.report?.state === 'ready' && !item.accepted
        ? `<button class="q" data-wb="accept" data-id="${esc(item.ticketId)}" data-version="${esc(item.report.at)}">确认此版本</button>` : '';
      const inspect = result ? `<details><summary>${esc(item.title)} · ${label}</summary>
        <p style="white-space:pre-wrap">${esc(item.accepted?.summary ?? item.report.summary)}</p>
        <small>${esc(item.ticketId)} · ${esc(item.accepted?.version ?? item.report.at)}</small>
        ${item.title.startsWith('WB-102') ? `<a href="${esc(prototypeUrl())}" target="_blank" rel="noopener">打开回调复演</a>` : ''}
        ${accept}</details>` : `<span>${esc(item.title)} · ${label}</span>`;
      return `<div style="padding:4px">${inspect}</div>`;
    }).join('');
    return `${memberForm}${roster}${ruling}${split}
      ${room.archived ? `<a class="q" href="${esc(roomUrl(room.id))}">已归档 · ${esc(room.archived.by)}</a>` : ''}
      ${tickets ? `<div style="width:100%">${tickets}</div>` : ''}`;
  }

  function groupControls() {
    if (!rooms.get(selectedThread)?.ticket?.group || !rooms.get(selectedThread)?.sessionId) return '';
    if (!group) return '<button class="q" data-wb="reload-group">读取 Team 成员</button>';
    const active = rooms.get(selectedThread);
    const available = active.stopped || active.uncertain ? []
      : catalog.experts.filter(expert => expert.groupEligible);
    const history = readHistory ? `<details open style="width:100%"><summary>Team 原生消息回执</summary>
      ${readHistory.messages.map(item => `<p>${esc(item.sender_name)} · ${esc(item.mentions?.join('、') ?? '')}<br>${esc(item.content)}</p>`).join('')}
      ${readHistory.next_offset != null ? `<button class="q" data-wb="group-history" data-id="${readHistory.next_offset}">下一页</button>` : ''}
      </details>` : '';
    return `${available.length ? `<label>邀请专家 <select id="workbench-group-expert" aria-label="邀请 Team 专家">
      <option value="">请选择</option>${available.map(expert => `<option value="${esc(expert.id)}">${esc(expert.name)}</option>`).join('')}
    </select></label><button class="q" data-wb="invite">邀请</button>` : ''}
    <button class="q" data-wb="group-history">查看 Team 原生回执</button>${history}`;
  }

  function roomUrl(id) {
    const url = new URL(location.href);
    url.searchParams.set('room', id);
    url.hash = '#/project/' + project + '/chat';
    return url.href;
  }

  function prototypeUrl() {
    const url = new URL('loan-prototype.html', location.href);
    if (projectRoom?.decision) url.searchParams.set('rule', projectRoom.decision.choice);
    return url.href;
  }

  function prototypeCard(projectId) {
    if (projectId !== project) return '';
    const url = esc(prototypeUrl());
    return `<div class="rail-card" data-testid="workbench-prototype-card">
      <div class="rail-head"><span>${icon('layers', 14)} 需求原型</span>
        <a class="rail-link" href="${url}" target="_blank" rel="noopener">打开</a></div>
      <a href="${url}" target="_blank" rel="noopener" style="display:block;height:135px;overflow:hidden" aria-label="打开联合贷放款回调原型">
        <iframe tabindex="-1" loading="lazy" sandbox title="联合贷放款回调原型缩略图" src="${url}"
          style="width:700px;height:460px;border:0;transform:scale(.29);transform-origin:top left;pointer-events:none"></iframe>
      </a>
    </div>`;
  }

  async function roomClick(event) {
    const button = event.target.closest('[data-wb]');
    if (!button) return;
    const { wb, id, version } = button.dataset;
    if (wb === 'team' || wb === 'group') {
      const value = document.getElementById('composerInput')?.value;
      if (!value?.trim()) { toast('请先输入要交给 Team 的任务。', 'warn'); return; }
      await send(project, value, { delivery: wb === 'team' ? 'coordinated' : 'group' });
    } else if (wb === 'create-room') {
      await mutate('projects', { id: messageId(), title: '联合贷放款回调' }, item => {
        selectedProjectRoom = item.id;
        history.replaceState(null, '', roomUrl(item.id));
      });
    } else if (wb === 'reload-group') {
      await loadGroup(selectedThread);
      emit();
    } else if (wb === 'invite') {
      const expertId = document.getElementById('workbench-group-expert')?.value;
      if (!expertId) return;
      await mutate('topics/' + encodeURIComponent(selectedThread) + '/group', { id: messageId(), expertId },
        () => loadGroup(selectedThread));
    } else if (wb === 'group-history') {
      try {
        readHistory = await api('topics/' + encodeURIComponent(selectedThread) + '/group?view=history&offset=' + (id || '0'));
        emit();
      } catch (error) { toast('读取原生回执失败：' + error.message, 'warn'); }
    } else if (projectRoom) {
      const base = 'projects/' + encodeURIComponent(projectRoom.id) + '/';
      if (wb === 'add-room-member') {
        const member = document.getElementById('workbench-room-member')?.value.trim();
        const role = document.getElementById('workbench-room-role')?.value;
        if (member) await mutate(base + 'members', { id: member, role });
      } else if (wb === 'revoke-room-member') {
        await mutate(base + 'members', { id });
      } else if (wb === 'room-decision') {
        await mutate(base + 'decide', { choice: id });
      } else if (wb === 'split') {
        await mutate(base + 'split', {});
      } else if (wb === 'accept') {
        await mutate(base + 'accept', { ticketId: id, version });
      }
    }
  }

  function detailKey(ids) {
    return ids.join('/');
  }

  async function preview(id, ids) {
    const drawer = state.ui.drawer;
    if (!drawer || drawer.id !== id) return;
    const key = detailKey(ids);
    drawer.evidence = { key, kind: ids.length === 1 ? 'useCase' : 'asset' };
    emit();
    if (detailCache.has(key)) return;
    const query = ids.length === 1 ? { view: 'use-case', case: ids[0] }
      : { view: 'asset', asset: id, revision: ids[1], section: ids[2] };
    try {
      detailCache.set(key, await api('room?' + new URLSearchParams(query)));
    } catch (error) {
      if (state.ui.drawer === drawer && drawer.evidence.key === key) drawer.evidence.error = error.message;
    }
    if (state.ui.drawer === drawer && drawer.evidence.key === key) emit();
  }

  function attachPreview() {
    const evidence = state.ui.drawer?.evidence;
    const item = evidence && detailCache.get(evidence.key);
    if (!item) return;
    useInChat(evidence.kind, evidence.kind === 'asset'
      ? { assetId: item.assetId, revisionId: item.revisionId, sectionId: item.sectionId }
      : { id: item.id });
  }

  function auditPreview() {
    const evidence = state.ui.drawer?.evidence;
    if (evidence?.kind !== 'asset') return;
    attachPreview();
    return send(project, '请体检此资产版本的规则完整性、来源和待复核项。');
  }

  function removeAttachment(id) {
    if (id !== 'asset' && id !== 'useCase') return;
    delete selection[id];
    emit();
  }

  function relatedCases(assetId) {
    return catalog?.useCases.filter(item => item.assetId === assetId) ?? [];
  }

  function evidencePanel(f) {
    const evidence = state.ui.drawer?.evidence;
    const selected = evidence && detailCache.get(evidence.key);
    const cases = relatedCases(f.id);
    return `<div class="dr-section"><h4>关联用例</h4>
      ${cases.map(item => `<button class="dr-uc" data-act="live-case-preview" data-id="${esc(f.id)}" data-case="${esc(item.id)}">
        <span class="uc-code">${esc(item.id)}</span><span>${esc(item.title)}</span></button>`).join('') || '<div class="dd-empty">暂无关联用例</div>'}
      </div>
      <div class="dr-section"><h4>历史版本 <em class="hs-count">${f.revisions.length} 个</em></h4>
      <div class="timeline">${f.revisions.map((rev, index) => `<div class="tl-row ${index === 0 ? 'on' : ''}">
        <span class="tl-dot"></span><div><b>${esc(rev.id)}</b>
        <em>${esc(rev.publishedAt ?? '')} ${esc(rev.source.label)}</em>
        ${rev.sections.map(section => `<button class="btn xs ghost" data-act="live-asset-preview" data-id="${esc(f.id)}"
          data-revision="${esc(rev.id)}" data-section="${esc(section.id)}">${esc(section.title)}</button>`).join('')}</div>
      </div>`).join('')}</div></div>
      ${evidence ? `<div class="dr-section"><h4>${esc(selected?.title ?? '证据预览')}</h4>
        ${selected ? `<div class="dd-note">${[selected.revisionId ?? selected.id, selected.sectionId, selected.source.label, selected.source.ref].filter(Boolean).map(esc).join(' · ')}</div>
        <p class="dr-desc" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(selected.body)}</p>
        ${selected.source.roomId ? `<a class="btn sm" href="${esc(roomUrl(selected.source.roomId))}">返回原协作室</a>` : ''}
        <button class="btn sm primary" data-act="live-attach-preview">${evidence.kind === 'asset' ? '在协作室引用此版本' : '在协作室引用此用例'}</button>
        ${evidence.kind === 'asset' ? '<button class="btn sm" data-act="live-audit-preview">体检此版本</button>' : ''}`
        : `<div class="dd-empty">${esc(evidence.error ?? '正在读取…')}</div>`}</div>` : ''}`;
  }

  function checkAsset(id) {
    state.ui.drawer = { type: 'asset', id };
    emit();
  }

  function install() {
    state.liveConnection = '正在连接 SuperAgent';
    state.features = [];
    state.workers = [];
    state.messages[project] = [];
    state.stats = { intervened: 0, doneToday: 0, dispatched: 0 };
    document.addEventListener('change', async event => {
      const { id, value } = event.target;
      if (id === 'workbench-topic') await selectThread(value);
      if (id === 'workbench-expert') {
        selectedExpert = value;
        emit();
      }
      if (id === 'workbench-mention') {
        selectedMention = value;
        emit();
      }
      if (id === 'workbench-project-room') {
        selectedProjectRoom = value;
        const url = new URL(location.href);
        if (value) url.searchParams.set('room', value);
        else url.searchParams.delete('room');
        history.replaceState(null, '', url);
        projectRoom = undefined;
        await refresh();
      }
    });
    document.addEventListener('click', roomClick);
    store.sendMessage = send;
    store.checkAsset = checkAsset;
    for (const name of ['startIntake', 'generatePrototype', 'submitReview', 'retryTask', 'applyFix']) {
      store[name] = unavailable;
    }
  }

  Object.assign(exports, { install, refresh, decide, modal, unavailable, project, attachments,
    roomBar, sendLabel, prototypeCard, preview, attachPreview, auditPreview, removeAttachment, relatedCases, evidencePanel });
});
