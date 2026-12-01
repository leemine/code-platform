/* Included by build-standalone.py inside the original prototype's module loader. */
__def('js/workbench-live.js', function (exports, __req) {
  'use strict';
  const store = __req('js/store.js');
  const { esc, icon } = __req('js/ui.js');
  const { state, emit, toast } = store;
  const project = 'pj-order';
  const rooms = new Map();
  const roomDrafts = new Map();
  const historyLimit = 50;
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
  let roomChat = selectedProjectRoom ? newRoomChat(selectedProjectRoom) : undefined;
  let roomActor;
  let group;
  let readHistory;
  let roomRevision = '';
  let posting = false;
  let polling = false;
  let decision;
  let connected = false;
  const detailCache = new Map();
  const checklists = __req('js/workbench-checklists.js').create({ api, messageId,
    options:() => ({ experts:catalog?.experts || [], team:catalog?.nativeTeam }) });
  const receipts = __req('js/workbench-receipts.js').create({ api, changed: emit, messageId, checklists,
    experts: () => catalog?.experts || [],
    openTrial(id) { selectProjectRoom(''); void selectThread(id); },
    credentialError(error) {
      if (roomChat && failRoomAccess(roomChat, error)) {
        renderMessages();
        emit();
      }
    },
  });

  const deliveries = __req('js/workbench-deliverables.js').create({ api, refresh, toast });
  const monthly = __req('js/workbench-monthly.js').create({ api, messageId, deliveries, checklists, openRoom(id) {
    history.pushState(null, '', roomUrl(id));
    selectProjectRoom(id, false);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    void refresh();
  } });

  function displayAccount() {
    if (state.route?.name === 'monthly') return monthly.actor() || '…';
    if (sharedRoom()) return participantName(roomActor) || '…';
    return '';
  }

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

  async function api(path, data, actor, signal) {
    const base = /^(projects|topics)(?:[/?]|$)/.test(path) ? '/api/superagent/v1/workbench/' : '/workbench/';
    const response = await fetch(base + path, { cache: 'no-store', signal,
      headers: { 'x-workbench': '1', ...(data ? { 'content-type': 'application/json' } : {}),
        ...(actor ? { 'x-workbench-actor': encodeURIComponent(actor) } : {}) },
      ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}) });
    if (response.redirected && new URL(response.url).pathname === '/login') {
      throw Object.assign(new Error('登录已过期，请重新登录 3082'), { status: 401 });
    }
    if (response.status === 401 || response.status === 403) {
      const detail = await response.json().catch(() => ({}));
      throw Object.assign(new Error(detail.detail || '请检查账号和访问权限'), { status: response.status });
    }
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload.detail || String(payload)), { status: response.status });
    return payload;
  }

  function newRoomChat(id) {
    return { id, messages: [], loaded: false, readSeq: 0, latestSeq: 0, unreadCount: 0, unreadMentions: 0,
      accessVersion: 0 };
  }

  function roomPath(chat) {
    return 'projects/' + encodeURIComponent(chat.id);
  }

  function getRoomDetails(chat) {
    return api(roomPath(chat) + '?includeMessages=false');
  }

  function roomDraft(id) {
    if (!roomDrafts.has(id)) roomDrafts.set(id, { text: '', mentions: [] });
    return roomDrafts.get(id);
  }

  function denyRoom(chat) {
    chat.accessVersion++;
    chat.denied = true;
    chat.messages = [];
    chat.loaded = false;
    chat.historyError = undefined;
    chat.memberNames = undefined;
    chat.readSeq = 0;
    chat.latestSeq = 0;
    chat.unreadCount = 0;
    chat.unreadMentions = 0;
    roomDrafts.delete(chat.id);
    if (chat === roomChat) {
      projectRoom = undefined;
      deliveries.close();
      checklists.close();
      receipts.synchronizeRoom(null);
    }
  }

  function resetRoomAccount(chat, actor) {
    if (chat !== roomChat) return;
    roomDrafts.clear();
    roomActor = actor;
    roomChat = newRoomChat(chat.id);
    projectRoom = undefined;
    projectList = [];
    deliveries.close();
    checklists.close();
    receipts.synchronizeRoom(null);
    renderMessages();
    emit();
  }

  function failRoomAccess(chat, error) {
    if (chat !== roomChat || ![401, 403, 404].includes(error.status)) return false;
    if (error.status === 401 || error.status === 403) {
      roomDrafts.clear();
      roomActor = undefined;
      projectList = [];
      chat.authorityLost = true;
    }
    denyRoom(chat);
    return true;
  }

  function getRoomHistory(chat, after, limit = historyLimit) {
    return api(roomPath(chat) + '/history?' + new URLSearchParams({ after, limit }), undefined, roomActor);
  }

  async function getRoomHistoryRange(chat, after, through) {
    const messages = [];
    const accessVersion = chat.accessVersion;
    let page;
    while (after < through) {
      page = await getRoomHistory(chat, after, Math.min(through - after, historyLimit));
      const next = page.messages.at(-1)?.seq;
      if (chat !== roomChat || accessVersion !== chat.accessVersion) return;
      if (!next || next <= after) throw new Error('群历史返回的游标未前进');
      messages.push(...page.messages);
      after = next;
    }
    return { ...page, messages };
  }

  function mergeRoomHistory(chat, page) {
    const bySequence = new Map(chat.messages.map(item => [item.seq, item]));
    for (const item of page.messages) bySequence.set(item.seq, item);
    chat.messages = Array.from(bySequence.values()).sort((left, right) => left.seq - right.seq);
    chat.readSeq = Math.max(chat.readSeq, page.readSeq);
    chat.latestSeq = Math.max(chat.latestSeq, page.latestSeq);
    if (page.readSeq >= chat.readSeq) {
      chat.unreadCount = page.unreadCount;
      chat.unreadMentions = page.unreadMentions;
    }
  }

  async function refreshRoomHistory(chat) {
    const accessVersion = chat.accessVersion;
    const stateKey = () => JSON.stringify([chat.loaded, chat.denied, chat.historyError, chat.messages.length,
      chat.latestSeq, chat.readSeq, chat.unreadCount, chat.unreadMentions]);
    const before = stateKey();
    try {
      let page = await getRoomHistory(chat, chat.messages.at(-1)?.seq ?? 0);
      if (!chat.loaded && page.hasMore) {
        page = await getRoomHistoryRange(chat, Math.max(0, page.latestSeq - historyLimit), page.latestSeq);
      }
      if (!page || chat !== roomChat || accessVersion !== chat.accessVersion) return false;
      mergeRoomHistory(chat, page);
      chat.loaded = true;
      chat.denied = false;
      chat.authorityLost = false;
      chat.historyError = undefined;
    } catch (error) {
      if (chat !== roomChat) return false;
      if (!failRoomAccess(chat, error)) chat.historyError = error.message;
    }
    return before !== stateKey();
  }

  async function loadEarlierRoomMessages(chat) {
    if (!chat || chat.loadingEarlier || chat.denied) return;
    const last = (chat.messages[0]?.seq ?? 1) - 1;
    if (last <= 0) return;
    chat.loadingEarlier = true;
    try {
      const page = await getRoomHistoryRange(chat, Math.max(0, last - historyLimit), last);
      if (!page || chat !== roomChat || chat.denied) return;
      mergeRoomHistory(chat, page);
      renderMessages();
      emit();
    } catch (error) {
      if (chat !== roomChat) return;
      if (failRoomAccess(chat, error)) {
        renderMessages();
        emit();
      } else toast('读取更早消息失败：' + error.message, 'warn');
    } finally {
      chat.loadingEarlier = false;
    }
  }

  async function markRoomRead() {
    const chat = roomChat;
    const messages = document.getElementById('msgs');
    const seq = chat?.messages.at(-1)?.seq;
    if (!seq || !chat.loaded || chat.denied || chat.reading || seq <= chat.readSeq
      || document.visibilityState !== 'visible' || messages?.dataset.workbenchRoom !== chat.id
      || messages.scrollHeight - messages.scrollTop - messages.clientHeight > 12) return;
    chat.reading = true;
    try {
      const result = await api(roomPath(chat) + '/read', { seq }, roomActor);
      if (chat !== roomChat || chat.denied) return;
      const readSeq = Math.max(chat.readSeq, result.readSeq ?? seq);
      if (chat.readSeq === readSeq) return;
      chat.readSeq = readSeq;
      if (readSeq >= chat.latestSeq) {
        chat.unreadCount = 0;
        chat.unreadMentions = 0;
      }
      emit();
    } catch (error) {
      if (failRoomAccess(chat, error)) {
        renderMessages();
        emit();
      }
    } finally {
      chat.reading = false;
    }
  }

  function participantName(id) {
    return roomChat?.memberNames?.get(id) || id;
  }

  async function readRoomNames(chat, room) {
    if (!room.month || chat.memberNames) return;
    try {
      const setup = await api('projects?view=setup', undefined, room.actor);
      if (roomChat !== chat || chat.denied || setup.actor !== room.actor) return;
      chat.memberNames = new Map(setup.members.map(member => [member.id, member.name]));
      chat.memberNames.set(setup.actor, setup.actorName || setup.actor);
    } catch (error) {
      if ([401, 403].includes(error.status)) throw error;
    }
  }

  function roomAccounts(room = projectRoom) {
    return room ? [room.owner, ...room.members.map(member => member.id)].filter(id => id !== room.actor) : [];
  }

  function roomMentions(chat, room = projectRoom) {
    const allowed = roomAccounts(room);
    return roomDraft(chat.id).mentions.filter(id => allowed.includes(id)).sort();
  }

  async function sendRoomMessage(chat, text, retry) {
    if (posting || chat !== roomChat || chat.denied || !projectRoom) return;
    const draft = roomDraft(chat.id);
    posting = true;
    chat.sendError = undefined;
    try {
      const actor = roomActor;
      const currentRoom = await getRoomDetails(chat);
      if (chat !== roomChat || chat.denied) return;
      if (actor !== currentRoom.actor) {
        resetRoomAccount(chat, currentRoom.actor);
        void refresh();
        return;
      }
      projectRoom = currentRoom;
      const mentions = roomMentions(chat);
      draft.mentions = mentions;
      const key = JSON.stringify([text, mentions]);
      const message = retry ?? (draft.pending?.key === key ? draft.pending
        : { key, payload: { id: messageId(), text, ...(mentions.length ? { mentions } : {}) } });
      draft.pending = message;
      await api(roomPath(chat) + '/message', message.payload, actor);
      const input = document.getElementById('composerInput');
      const sameInput = input?.dataset.workbenchRoom === chat.id && input.dataset.workbenchActor === actor;
      const current = sameInput ? input.value : draft.text;
      if (roomActor === actor && roomDrafts.get(chat.id) === draft
        && JSON.stringify([current.trim(), roomMentions(chat, currentRoom)]) === message.key) {
        if (sameInput) input.value = '';
        draft.text = '';
        draft.mentions = [];
      }
      draft.pending = undefined;
      await refresh();
    } catch (error) {
      if (chat === roomChat) {
        if (failRoomAccess(chat, error)) {
          renderMessages();
        } else {
          chat.sendError = error.message;
          toast('群消息发送失败：' + error.message, 'warn');
        }
      }
    } finally {
      posting = false;
      if (chat === roomChat) emit();
    }
  }

  async function dispatchRoomTask() {
    const chat = sharedRoom();
    const input = document.getElementById('composerInput');
    const actor = roomActor;
    if (posting || !chat || chat.denied || !receipts.canRoute(projectRoom)
      || input?.dataset.workbenchRoom !== chat.id || input.dataset.workbenchActor !== actor) return;
    const text = input.value.trim();
    if (!text) { toast('请先输入要办理的任务。', 'warn'); return; }
    if (roomMentions(chat).length) { toast('请先移除对成员的提醒，再提交 AI 任务。', 'warn'); return; }
    const draft = roomDraft(chat.id);
    const command = draft.route?.text === text ? draft.route : { id: messageId(), text };
    draft.route = command;
    posting = true;
    try {
      await api(roomPath(chat) + '/route', command, actor);
      if (roomActor !== actor || roomDrafts.get(chat.id) !== draft) return;
      delete draft.route;
      if (draft.text.trim() === text) {
        draft.text = '';
        const current = document.getElementById('composerInput');
        if (current?.dataset.workbenchRoom === chat.id && current.dataset.workbenchActor === actor
          && current.value.trim() === text) current.value = '';
      }
      if (roomChat === chat) toast('已提交给群 Router。');
      await refresh();
    } catch (error) {
      if (chat === roomChat) {
        if (error.status === 401 || error.status === 403) failRoomAccess(chat, error);
        else toast('派工尚未确认，可再次点击「请 AI 办事」重试。' + error.message, 'warn');
      }
    } finally {
      posting = false;
      if (roomChat === chat) emit();
    }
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
    if (state.route?.name === 'monthly') return monthly.refresh();
    if (polling) return;
    polling = true;
    const chat = roomChat;
    try {
      const [data, directory] = await Promise.all([api('room?view=timeline&project=' + project), api('room?view=catalog')]);
      const next = JSON.stringify(data);
      const [nextList, nextRoom] = await Promise.all([
        api('projects'),
        chat ? getRoomDetails(chat).catch(error => {
          if (error.status === 404) return null;
          throw error;
        }) : null,
      ]);
      if (chat !== roomChat || state.route?.name === 'monthly') return;
      let historyChanged = false;
      if (chat && nextRoom) {
        if (roomActor && roomActor !== nextRoom.actor) {
          resetRoomAccount(chat, nextRoom.actor);
          return;
        }
        roomActor = nextRoom.actor;
        if (nextRoom.month && !chat.monthlyGuideHandled) {
          state.ui.guideOpen = false;
          chat.monthlyGuideHandled = true;
        }
        await readRoomNames(chat, nextRoom);
        if (chat !== roomChat) return;
        historyChanged = await refreshRoomHistory(chat);
        if (chat !== roomChat) return;
      } else if (chat && !chat.denied) {
        denyRoom(chat);
        historyChanged = true;
      }
      const combined = JSON.stringify([nextList, nextRoom]);
      const projectChanged = combined !== roomRevision;
      projectList = chat?.authorityLost ? [] : nextList;
      projectRoom = chat?.denied ? null : nextRoom;
      deliveries.sync(projectRoom);
      receipts.synchronizeRoom(sharedRoom() && state.ui.tab === 'chat' ? projectRoom : null);
      roomRevision = combined;
      const nextCatalog = JSON.stringify(directory);
      if (next === revision && nextCatalog === catalogRevision && !projectChanged && !historyChanged && connected) {
        if (chat) void markRoomRead();
        return;
      }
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
      receipts.interrupted();
      if (chat && chat === roomChat && (error.status === 401 || error.status === 403)) {
        failRoomAccess(chat, error);
        projectList = [];
        renderMessages();
      }
      const message = 'SuperAgent 同步失败：' + error.message;
      if (state.liveConnection !== message) {
        connected = false;
        state.liveConnection = message;
        emit();
      }
    } finally {
      polling = false;
      if (chat !== roomChat) void refresh();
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
    if (roomChat) {
      if (!projectRoom || roomChat.denied) return;
      if (context) {
        toast('请回到主会话，再使用派工快捷操作。', 'warn');
        return;
      }
      await sendRoomMessage(roomChat, text);
      return;
    }
    if (!catalog) {
      toast('正在读取协作室目录，请稍后。', 'warn');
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
    state.messages[project] = roomChat
      ? roomChat.messages.map(item => ({ id: item.id, type: 'human', roomSeq: item.seq, mentions: item.mentions ?? [],
        livePerson: { name: participantName(item.actor), short: participantName(item.actor).slice(0, 2), color: '#506888',
          role: item.actor === projectRoom.owner ? '负责人'
            : projectRoom.members.some(member => member.id === item.actor && member.role === 'decider') ? '裁定人' : '成员' },
        text: item.text, time: time(item.at), at: item.at }))
      : Array.from(rooms.values()).filter(item => !selectedThread || item.id === selectedThread)
        .flatMap(flatten).sort((a, b) => a.at.localeCompare(b.at));
  }

  async function mutate(path, payload, after, actor) {
    if (posting) return;
    const chat = roomChat;
    posting = true;
    try {
      const result = await api(path, payload, actor);
      if (after) await after(result);
      await refresh();
      emit();
    } catch (error) {
      if (actor && chat && failRoomAccess(chat, error)) {
        renderMessages();
        emit();
      } else toast('操作失败：' + error.message, 'warn');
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
    return !roomChat && (selectedExpert || selectedMention) ? '执行' : '';
  }

  function sharedRoom() {
    return state.route.projectId === project && roomChat;
  }

  function roomViewAttribute() {
    return sharedRoom() ? ` data-workbench-room="${esc(roomChat.id)}"` : '';
  }

  function roomTitle() {
    return sharedRoom() ? (projectRoom?.title ?? '共享协作室') : '';
  }

  function roomComposer() {
    if (!sharedRoom()) return '';
    const editable = Boolean(projectRoom && !roomChat.denied);
    return `maxlength="12000" placeholder="${editable ? '发送群消息。Shift + Enter 换行' : '等待读取协作室'}"`
      + roomViewAttribute() + (editable ? ` data-workbench-actor="${esc(roomActor)}"` : ' disabled');
  }

  function roomEmpty() {
    if (!sharedRoom()) return '';
    if (roomChat.denied) return '协作室不存在或你已失去访问权限。';
    if (roomChat.historyError) return '暂时无法读取群历史。';
    return roomChat.loaded ? '群里还没有消息。' : '正在读取群历史…';
  }

  function historyControls() {
    if (!sharedRoom() || roomChat.denied) return '';
    const older = (roomChat.messages[0]?.seq ?? 1) > 1;
    const error = roomChat.historyError;
    if (!older && !error) return '';
    return `<div class="quick-row" data-testid="workbench-room-history-controls">
      ${older ? '<button class="q" data-wb="earlier-room-history">读取更早消息</button>' : ''}
      ${error ? `<span role="status">群历史同步失败：${esc(error)}</span>
        <button class="q" data-wb="refresh-room-history">重新读取</button>` : ''}
    </div>`;
  }

  function roomMentionChoices() {
    const recipients = roomAccounts();
    const selected = roomDraft(roomChat.id).mentions;
    return recipients.map(id => `<button data-wb="mention-room-member" data-id="${esc(id)}"
      aria-pressed="${selected.includes(id)}"><span>${esc(participantName(id))}</span></button>`).join('')
      || '<div class="mp-foot">没有可提醒的成员</div>';
  }

  function reviewLink(ticket) {
    return ticket?.reviewEnabled ? `<a class="q" href="index.html?ticket=${encodeURIComponent(ticket.id)}">处置待核实工单 · ${esc(ticket.title)}</a>` : '';
  }

  function roomDispatchStatus() {
    const checklistButton = projectRoom?.checklistsEnabled
      ? '<button type="button" class="q" data-wb="room-checklists">引用验收清单</button>' : '';
    if (!receipts.canRoute(projectRoom)) return checklistButton ? '<div class="quick-row">' + checklistButton + '</div>' : '';
    const entry = Array.from(rooms.values()).filter(item => item.groupDispatch?.roomId === projectRoom.id
      && item.groupDispatch.actor === roomActor)
      .sort((left, right) => right.messages[0].at.localeCompare(left.messages[0].at))[0];
    const button = '<button type="button" class="q" data-wb="dispatch-room-task">请 AI 办事</button>' + checklistButton;
    if (!entry) return '<div class="quick-row">' + button + '</div>';
    const needingReview = new Map();
    for (const item of rooms.values()) {
      if (item.groupDispatch?.roomId === projectRoom.id && item.groupDispatch.actor === roomActor && item.ticket?.uncertain)
        needingReview.set(item.ticket.id, reviewLink(item.ticket));
    }
    const { action, state, summary } = entry.groupDispatch;
    const label = { attach: '续办群工单', accept: '新建群工单', ignore: '无需派工', uncertain: '派工状态待确认' }[action] || '正在派工';
    const status = { ready: '已完成', failed: '执行失败', blocked: '等待处理' }[state];
    return `<div class="quick-row">${button}${Array.from(needingReview.values()).join('')}<details data-testid="group-dispatch-result">
      <summary>我最近提交的任务 · ${esc(label)} ${esc(entry.ticket?.id || '')} ${esc(status || '')}</summary>
      <div>${esc(entry.messages[0].text)}</div>
      ${summary ? `<div>${esc(summary)}</div>` : ''}
    </details></div>`;
  }

  function roomComposerStatus() {
    if (!sharedRoom() || roomChat.denied) return '';
    const draft = roomDraft(roomChat.id);
    const selected = roomMentions(roomChat);
    const unread = roomChat.unreadCount;
    return `${roomDispatchStatus()}${selected.length ? `<div class="quick-row" aria-label="提及的成员">
      ${selected.map(id => `<button class="q" data-wb="remove-room-mention" data-id="${esc(id)}"
        aria-label="移除对 ${esc(participantName(id))} 的提醒">@${esc(participantName(id))} ×</button>`).join('')}</div>` : ''}
      ${unread ? `<div class="quick-row"><button class="q" data-wb="room-latest" data-testid="workbench-room-unread">
        ${esc(unread)} 条未读${roomChat.unreadMentions ? ` · ${esc(roomChat.unreadMentions)} 条提及我` : ''}</button></div>` : ''}
      ${roomChat.sendError && draft.pending ? `<div class="quick-row"><span role="status">上一条群消息尚未确认。</span>
        <button class="q" data-wb="retry-room-message">重试上一条</button></div>` : ''}`;
  }

  function roomMessageAttribute(item) {
    return item.roomSeq ? ` data-room-seq="${item.roomSeq}"` : '';
  }

  function roomMessageMentions(item) {
    return item.mentions?.length ? `<div aria-label="提及的成员" class="quick-row" style="margin:4px 0 0">
      ${item.mentions.map(id => `<span class="role-tag ${id === projectRoom?.actor ? 'me' : ''}">@${esc(participantName(id))}</span>`).join('')}</div>` : '';
  }

  function captureComposer(input) {
    const id = input.dataset.workbenchRoom;
    if (id) {
      if (input.dataset.workbenchActor && input.dataset.workbenchActor === roomActor
        && !(id === roomChat?.id && roomChat.denied)) roomDraft(id).text = input.value;
      return true;
    }
    return false;
  }

  function restoreComposer(input) {
    const id = input.dataset.workbenchRoom;
    if (id) input.value = input.dataset.workbenchActor ? roomDraft(id).text : '';
    return Boolean(id);
  }

  function captureRoomView(messages) {
    const id = messages?.dataset.workbenchRoom;
    if (!id) return;
    const bottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 12;
    const top = messages.getBoundingClientRect().top;
    const firstVisible = Array.from(messages.querySelectorAll('[data-room-seq]'))
      .find(node => node.getBoundingClientRect().bottom > top);
    return { id, bottom, anchor: firstVisible?.dataset.roomSeq,
      anchorTop: firstVisible ? firstVisible.getBoundingClientRect().top - top : 0,
      top: messages.scrollTop, mentionOpen: document.getElementById('mentionPop')?.hidden === false };
  }

  function restoreRoomView(messages, previous) {
    const id = messages.dataset.workbenchRoom;
    if (!id) return false;
    if (previous?.id !== id || previous.bottom) {
      messages.scrollTop = messages.scrollHeight;
    } else {
      const anchor = previous.anchor && messages.querySelector(`[data-room-seq="${previous.anchor}"]`);
      messages.scrollTop = anchor ? anchor.getBoundingClientRect().top - messages.getBoundingClientRect().top
        - previous.anchorTop : previous.top;
    }
    if (previous?.id === id && previous.mentionOpen && !roomChat.denied) {
      const menu = document.getElementById('mentionPop');
      if (menu) menu.hidden = false;
    }
    requestAnimationFrame(() => void markRoomRead());
    return true;
  }

  function attachments() {
    if (state.route.projectId !== project || roomChat) return '';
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
      ${reviewLink(active?.ticket)}
      ${active?.artifact?.share ? '<button class="q" data-wb="share-trial">选取摘要发回协作室</button>' : ''}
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
      ${projectList.map(item => {
        const count = item.id === selectedProjectRoom && roomChat.loaded ? roomChat.unreadCount : item.unreadCount;
        const mentions = item.id === selectedProjectRoom && roomChat.loaded ? roomChat.unreadMentions : item.unreadMentions;
        return `<option value="${esc(item.id)}"${item.id === selectedProjectRoom ? ' selected' : ''}>${esc(item.title)}
          ${count ? ` · ${esc(count)} 条未读${mentions ? `，${esc(mentions)} 条提及我` : ''}` : ''}</option>`;
      }).join('')}
      ${selectedProjectRoom && !projectList.some(item => item.id === selectedProjectRoom)
        ? `<option value="${esc(selectedProjectRoom)}" selected disabled>指定协作室</option>` : ''}
    </select></label>`;
    const body = room ? roomControls(room)
      : roomChat ? '' : `<button class="q" data-wb="versions">版本协作室</button>${groupControls()}`;
    return `<div class="quick-row" data-testid="workbench-room-controls" style="flex-wrap:wrap;max-height:220px;overflow:auto;padding:5px 14px">${selection}${body}</div>`;
  }

  function roomControls(room) {
    const owner = room.actor === room.owner;
    const canDecide = owner || room.members.some(member => member.id === room.actor && member.role === 'decider');
    const decision = room.decision?.choice === 'partial_notice' ? '每笔成功时通知' : '全部完成时通知';
    const memberForm = owner ? `<input id="workbench-room-member" aria-label="已授权账号 ID" placeholder="已授权账号 ID" maxlength="160">
      <select id="workbench-room-role" aria-label="房间角色"><option value="member">成员</option><option value="decider">裁定人</option></select>
      <button class="q" data-wb="add-room-member">保存成员</button>` : '';
    const roster = room.members.map(member => `<span>${esc(participantName(member.id))} · ${member.role === 'decider' ? '裁定人' : '成员'}</span>${owner ?
      `<button class="q" data-wb="revoke-room-member" data-id="${esc(member.id)}" aria-label="撤销 ${esc(participantName(member.id))}">撤销</button>` : ''}`).join('');
    const ruling = room.decision ? `<span>已裁定 · ${decision} · ${esc(participantName(room.decision.by))}</span>`
      : canDecide ? '<button class="q" data-wb="room-decision" data-id="partial_notice">裁定每笔通知</button><button class="q" data-wb="room-decision" data-id="final_notice_only">裁定完成后通知</button>' : '';
    const pm = room.pm;
    const pmAvailable = room.configuration ? room.configuration.experts.some(e => e.id === 'w-pm' && e.skills.includes('aet-req-analysis')) : catalog?.experts.some(expert => expert.id === 'w-pm' && expert.executable);
    let pmControls = room.pmQuestion ? `<p style="white-space:pre-line">产品经理提问 · ${esc(room.pmQuestion)}</p>` : '';
    if (room.pmRequest && !pm) {
      pmControls += '<p>点名产品经理 · ' + esc(participantName(room.pmRequest.actor)) + ' · ' + esc(room.pmRequest.text) + '</p>';
    } else if (!owner && pmAvailable && !room.pmStarted && !room.tickets.length && room.configuration) {
      pmControls += '<button class="q" data-wb="pm-request">@中文产品决策专家 · 请求澄清</button>';
    }
    if (owner && (pm || (!room.tickets.length && pmAvailable))) {
      if (!pm) {
        pmControls += '<button class="q" data-wb="pm-start">' + (room.pmRequest ? '授权产品经理处理这条请求' : '将输入框中的需求交给中文产品决策专家') + '</button>';
      } else {
        const states = { pending: '分析中', blocked: '等待澄清', ready: '拆单草案', invalid: '草案格式需修订',
          failed: '执行失败', stopped: '已停止', uncertain: '执行状态待核实' };
        const items = pm.plan?.items ?? [];
        const plan = items.map(item => `<li><b>${esc(item.code)} · ${esc(item.title)}</b>
          · ${esc(catalog?.experts.find(expert => expert.id === item.expertId)?.name ?? item.expertId)}
          <div>${esc(item.deliverable)}</div><div>验收 · ${item.acceptance.map(esc).join('；')}</div>
          ${room.checklistsEnabled && !room.tickets.length && pm.decisionCurrent && pm.state === 'ready' ?
            `<button class="q" data-wb="plan-checklist" data-id="${esc(item.code)}">引用验收清单</button>` : ''}
          ${item.dependsOn.length ? `<div>依赖 · ${item.dependsOn.map(esc).join('、')}</div>` : ''}</li>`).join('');
        const verifyStart = pm.state === 'uncertain' && pm.failedStartCandidate;
        const follow = !room.tickets.length && (verifyStart || ['ready', 'blocked', 'invalid', 'failed'].includes(pm.state))
          ? '<button class="q" data-wb="pm-followup">' + (verifyStart ? '核对失败记录并续办原工单' : '将答复交给产品经理') + '</button>' : '';
        const confirm = !room.tickets.length && pm.state === 'ready' && pm.decisionCurrent && items.length
          ? `<button class="q" data-wb="split" data-version="${esc(pm.version)}">确认草案并创建 ${items.length} 张工单</button>` : '';
        pmControls = `<div style="width:100%"><b>中文产品决策专家 · ${esc(states[pm.state] ?? pm.state)}</b>
          <div><small>PM 工单　${esc(pm.ticketId || '')}${pm.requestedBy ? ' · 请求人 ' + esc(participantName(pm.requestedBy)) : ''}</small></div>
          ${pm.version ? `<div><small>草案版本　${esc(pm.version)}</small></div>` : ''}
          ${pm.question ? `<p style="white-space:pre-line">${esc(pm.question)}</p>` : ''}
          ${plan ? `<details${room.tickets.length ? '' : ' open'}><summary>查看 ${items.length} 项拆单依据</summary><ol>${plan}</ol></details>` : pm.summary ? `<p>${esc(pm.summary)}</p>` : ''}${follow}${confirm}</div>`;
      }
    }
    const split = room.decision && owner && !(room.configuration && pmAvailable) && !pm && !room.tickets.length
      ? '<button class="q" data-wb="split">提交四张工单</button>' : '';
    const tickets = room.tickets.map(item => {
      const label = item.accepted ? '已验收' : item.report?.state === 'ready' ? '待验收'
        : !item.eligible ? '等待前置工单验收' : '已交付派工';
      if (item.deliveryKind) {
        const status = item.accepted ? '已验收' : item.conflicts?.length ? '验收存在冲突' : item.artifactVersion ? '待审阅' :
          item.report ? '等待有效交付版本' : label;
        const show = item.artifactVersion ? `<button class="q" data-wb="preview-deliverable" data-id="${esc(item.ticketId)}" data-version="${esc(item.artifactVersion)}">查看${deliveries.names[item.deliveryKind]}</button>` : '';
        const session = item.sessionId ? `<a class="q" target="_top" href="/chat/${encodeURIComponent(item.sessionId)}?application=superagent">打开 ${esc(item.title.split(' · ')[0])} 执行会话</a>` : '';
        return `<div style="padding:4px">${esc(item.title)} · ${status} ${show} ${session}</div>`;
      }
      const result = item.report || item.accepted;
      const accept = canDecide && item.report?.state === 'ready' && !item.accepted
        ? `<button class="q" data-wb="accept" data-id="${esc(item.ticketId)}" data-version="${esc(item.report.at)}">确认此版本</button>` : '';
      const inspect = result ? `<details><summary>${esc(item.title)} · ${label}</summary>
        <p style="white-space:pre-wrap">${esc(item.accepted?.summary ?? item.report.summary)}</p>
        <small>${esc(item.ticketId)} · ${esc(item.accepted?.version ?? item.report.at)}</small>
        ${(item.expertId === 'w-proto' || (!item.expertId && !room.pmPlanVersion && item.title.startsWith('WB-102'))) ? `<a href="${esc(prototypeUrl())}" target="_blank" rel="noopener">打开内置回调演示</a>` : ''}
        ${accept}</details>` : `<span>${esc(item.title)} · ${label}</span>`;
      return `<div style="padding:4px">${inspect}</div>`;
    }).join('');
    const config = room.configuration;
    const details = config ? `<details data-testid="loan-room-configuration">
      <summary>协作室配置 · ${esc(room.month)} · ${room.members.length + 1} 位成员 · ${config.experts.length} 位专家</summary>
      <p>房主　${esc(participantName(room.owner))}</p><p>配置版本　${esc(room.configurationVersion)}</p>
      <p>专家与技能　${config.experts.map(item => esc(item.name || item.id) + ' ' + item.skills.map(esc).join('、')).join(' / ')}</p>
      <p>业务资产　${config.assets.map(item => [item.title || item.assetId, item.revisionId, item.sectionId].map(esc).join(' / ')).join('、')}</p>
      <button class="q" data-wb="versions">返回版本协作室</button></details>` : '';
    return `${details}${memberForm}${roster}${pmControls}${ruling}${split}${receipts.toolbar()}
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

  function selectProjectRoom(id, updateUrl = true) {
    if (id === selectedProjectRoom) return;
    selectedProjectRoom = id;
    roomChat = id ? newRoomChat(id) : undefined;
    projectRoom = undefined;
    deliveries.close();
    checklists.close();
    receipts.synchronizeRoom(null);
    if (updateUrl) {
      const url = new URL(location.href);
      if (id) url.searchParams.set('room', id);
      else url.searchParams.delete('room');
      history.pushState(null, '', url);
    }
    renderMessages();
    emit();
    void refresh();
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
    if (wb === 'plan-checklist' && projectRoom?.checklistsEnabled) {
      const pm = projectRoom.pm;
      const item = pm?.plan?.items.find(row => row.code === id);
      if (item) checklists.open(projectRoom, undefined, item.title, {version:pm.version,code:id});
    } else if (wb === 'room-checklists' && projectRoom?.checklistsEnabled) {
      checklists.open(projectRoom, undefined, document.getElementById('composerInput')?.value.trim() || '');
    } else if (wb === 'dispatch-room-task') {
      await dispatchRoomTask();
    } else if (wb === 'share-trial') {
      const artifact = rooms.get(selectedThread)?.artifact;
      if (!artifact?.share) return;
      const text = window.prompt('选取本次结果中要发回群的原文', artifact.text.slice(0,4000))?.trim();
      if (!text) return;
      if (!artifact.text.includes(text) || text.length > 4000) { toast('请选择结果中的连续原文，最多 4000 字。','warn'); return; }
      const {roomId, operationId, version, actor} = artifact.share;
      await mutate('projects/' + encodeURIComponent(roomId) + '/personal-result-shares', { operationId, version, summary:text },
        () => toast('摘要已发到协作室的群回执。'), actor);
    } else if (wb === 'team' || wb === 'group') {
      const value = document.getElementById('composerInput')?.value;
      if (!value?.trim()) { toast('请先输入要交给 Team 的任务。', 'warn'); return; }
      await send(project, value, { delivery: wb === 'team' ? 'coordinated' : 'group' });
    } else if (wb === 'versions') {
      location.hash = '#/loan/versions';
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
    } else if (wb === 'earlier-room-history') {
      await loadEarlierRoomMessages(roomChat);
    } else if (wb === 'open-room-receipts') {
      receipts.open();
    } else if (wb === 'refresh-room-history') {
      await refresh();
    } else if (wb === 'room-latest') {
      const messages = document.getElementById('msgs');
      messages.scrollTop = messages.scrollHeight;
      await markRoomRead();
    } else if (wb === 'retry-room-message' && roomChat) {
      const pending = roomDraft(roomChat.id).pending;
      if (pending) await sendRoomMessage(roomChat, pending.payload.text, pending);
    } else if (wb === 'mention-room-member' || wb === 'remove-room-mention') {
      const input = document.getElementById('composerInput');
      const pop = document.getElementById('mentionPop');
      if (!roomChat || roomChat.denied || !roomAccounts().includes(id) || !input) return;
      const draft = roomDraft(roomChat.id);
      if (wb === 'remove-room-mention' || draft.mentions.includes(id)) {
        draft.mentions = draft.mentions.filter(member => member !== id);
      } else {
        draft.mentions.push(id);
        const caret = input.selectionStart;
        if (/(^|\s)@$/.test(input.value.slice(0, caret))) input.setRangeText('', caret - 1, caret, 'end');
      }
      if (pop) pop.hidden = true;
      input.focus();
      emit();
    } else if (projectRoom) {
      const base = roomPath(roomChat) + '/';
      if (wb === 'add-room-member') {
        const member = document.getElementById('workbench-room-member')?.value.trim();
        const role = document.getElementById('workbench-room-role')?.value;
        if (member) await mutate(base + 'members', { id: member, role }, undefined, roomActor);
      } else if (wb === 'revoke-room-member') {
        await mutate(base + 'members', { id }, undefined, roomActor);
      } else if (wb === 'room-decision') {
        await mutate(base + 'decide', { choice: id }, undefined, roomActor);
      } else if (wb === 'pm-start' || wb === 'pm-followup' || wb === 'pm-request') {
        const input = document.getElementById('composerInput');
        const chat = roomChat;
        const actor = roomActor;
        if (!input || input.dataset.workbenchRoom !== chat.id || input.dataset.workbenchActor !== actor) return;
        const draft = roomDraft(chat.id);
        const request = wb === 'pm-start' && projectRoom.pmRequest;
        const text = request?.text || input.value.trim() || (wb === 'pm-followup' && projectRoom.decision
          ? '请根据协作室的正式裁定完成需求拆解。' : '');
        if (!text) { toast('请先在消息输入框填写需求或澄清答复。', 'warn'); return; }
        if (draft.mentions.length) { toast('此操作仅发送给产品经理，请先移除其他提及。', 'warn'); return; }
        const key = JSON.stringify([wb, text]);
        if (draft.pmCommand?.key !== key) draft.pmCommand = { key, id: messageId() };
        const original = input.value;
        await mutate(base + wb, { id: draft.pmCommand.id, text, ...(request && { requestId: request.id }) }, () => {
          if (!request && chat === roomChat && actor === roomActor && input.value === original) {
            input.value = '';
            draft.text = '';
          }
          delete draft.pmCommand;
        }, actor);
      } else if (wb === 'split') {
        await mutate(base + 'split', version ? { pmVersion: version } : {}, undefined, roomActor);
      } else if (wb === 'preview-deliverable') {
        const item = projectRoom.tickets.find(t => t.ticketId === id && t.artifactVersion === version);
        if (item) await deliveries.open(projectRoom, item, base, projectRoom.owner === roomActor ||
          projectRoom.members.some(m => m.id === roomActor && m.role === 'decider'));
      } else if (wb === 'accept') {
        await mutate(base + 'accept', { ticketId: id, version }, undefined, roomActor);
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
    receipts.install();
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
      if (id === 'workbench-project-room') selectProjectRoom(value);
    });
    document.addEventListener('input', event => {
      const input = event.target;
      if (input.id !== 'composerInput' || !roomChat || input.dataset.workbenchRoom !== roomChat.id
        || !roomActor || input.dataset.workbenchActor !== roomActor) return;
      roomDraft(roomChat.id).text = input.value;
      if (event.isComposing || !/(^|\s)@$/.test(input.value.slice(0, input.selectionStart))) return;
      const pop = document.getElementById('mentionPop');
      if (pop) pop.hidden = false;
    });
    document.addEventListener('scroll', event => {
      if (event.target.id === 'msgs') void markRoomRead();
    }, true);
    document.addEventListener('visibilitychange', markRoomRead);
    window.addEventListener('popstate', () => selectProjectRoom(new URLSearchParams(location.search).get('room') || '', false));
    window.addEventListener('hashchange', () => queueMicrotask(() => {
      receipts.synchronizeRoom(sharedRoom() && state.ui.tab === 'chat' ? projectRoom : null);
    }));
    document.addEventListener('click', roomClick);
    store.sendMessage = send;
    store.checkAsset = checkAsset;
    for (const name of ['startIntake', 'generatePrototype', 'submitReview', 'retryTask', 'applyFix']) {
      store[name] = unavailable;
    }
  }

  Object.assign(exports, { monthly, displayAccount, install, refresh, decide, modal, unavailable, project, attachments,
    roomBar, sendLabel, sharedRoom, roomViewAttribute, roomTitle, roomComposer, roomEmpty, historyControls,
    roomMentionChoices, roomComposerStatus, roomMessageAttribute, roomMessageMentions,
    captureComposer, restoreComposer, captureRoomView, restoreRoomView,
    prototypeCard, preview, attachPreview, auditPreview, removeAttachment, relatedCases, evidencePanel });
});
