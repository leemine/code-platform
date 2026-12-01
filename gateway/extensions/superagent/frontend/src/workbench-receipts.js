__def('js/workbench-receipts.js', function (exports, __req) {
  'use strict';
  const { esc } = __req('js/ui.js');
  const refreshDelay = 5000;
  const historyDelay = 2000;
  const recordKinds = {
    user: '用户', human: '用户', assistant: 'Worker', worker: 'Worker', system: '运行事件',
    tool_call: '工具调用', tool_result: '工具结果', approval: '审批记录', question: '询问', answer: '答复',
    error: '执行错误', attachment: '附件', activity: '执行动态',
  };

  function create({ api, changed, credentialError, messageId, experts, openTrial, checklists }) {
    let scope;
    let dialog;
    let viewer;
    let returnFocus;

    function path(room, suffix = '') {
      return 'projects/' + encodeURIComponent(room.id) + '/receipts' + suffix;
    }

    function receiptPath(id, suffix) {
      return '/' + encodeURIComponent(id) + suffix;
    }

    function request(current, endpoint, data, signal = current.controller.signal) {
      return api(endpoint, data, current.room.actor, signal);
    }

    function available(current = scope) {
      return Boolean(current?.enabled && (current.receipts.length || current.candidates.length));
    }

    function stopViewer() {
      if (!viewer) return;
      clearTimeout(viewer.timer);
      viewer.controller.abort();
      viewer.records = [];
      viewer = undefined;
    }

    function close() {
      stopViewer();
      if (!dialog) return;
      dialog.replaceChildren();
      dialog.close?.();
      dialog.remove();
      dialog = undefined;
      if (returnFocus?.isConnected) returnFocus.focus();
      returnFocus = undefined;
    }

    function synchronizeRoom(room) {
      if (!room || scope?.room.id !== room.id || scope.room.actor !== room.actor) {
        scope?.controller.abort();
        close();
        scope = room ? { room, controller: new AbortController(), receipts: [], candidates: [], accessCommands: new Map(),
          nextRefresh: 0, receiptDepth: 1, candidateDepth: 1 } : undefined;
      }
      if (!scope) return;
      const membershipChanged = JSON.stringify(scope.room.members) !== JSON.stringify(room.members);
      scope.room = room;
      if (membershipChanged && !viewer) render();
      if (document.visibilityState === 'visible') void refresh(scope, membershipChanged);
    }

    function canRoute(room) {
      return Boolean(room && scope?.room.id === room.id && scope.room.actor === room.actor
        && scope.enabled && scope.trialEnabled);
    }

    function toolbar() {
      return available() ? '<button class="q" data-wb="open-room-receipts" data-testid="workbench-room-receipts">群回执</button>' : '';
    }

    async function getList(current, endpoint, field, depth) {
      let cursor;
      let page;
      const items = [];
      for (let index = 0; index < depth; index++) {
        const query = cursor == null ? '' : '?' + new URLSearchParams({ before: cursor });
        page = await request(current, endpoint + query);
        items.push(...(page[field] ?? []));
        if (page.nextCursor == null || page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      }
      return { items, nextCursor: page.nextCursor, enabled: page.enabled, trialEnabled: page.trialEnabled, canPublish: page.canPublish };
    }

    async function refresh(current, force = false) {
      if (current !== scope || (!force && Date.now() < current.nextRefresh)) return;
      if (current.loading && !force) return;
      const revision = (current.revision ?? 0) + 1;
      current.revision = revision;
      current.loading = true;
      current.nextRefresh = Date.now() + refreshDelay;
      const wasAvailable = available(current);
      const couldRoute = canRoute(current.room);
      const previous = JSON.stringify([current.receipts, current.candidates, current.notice]);
      try {
        const list = await getList(current, path(current.room), 'receipts', current.receiptDepth);
        if (current !== scope || revision !== current.revision) return;
        const enabled = list.enabled === true;
        let candidates;
        if (enabled && list.canPublish && current.room.actor === current.room.owner) {
          try {
            const endpoint = 'projects/' + encodeURIComponent(current.room.id) + '/receipt-candidates';
            candidates = await getList(current, endpoint, 'candidates', current.candidateDepth);
            if (current !== scope || revision !== current.revision) return;
          } catch (error) {
            if (current !== scope || revision !== current.revision) return;
            if (error.status === 401 || error.message === 'ACCOUNT_CHANGED') throw error;
          }
        }
        current.enabled = enabled;
        current.trialEnabled = list.trialEnabled === true;
        current.receipts = enabled ? list.items : [];
        current.receiptCursor = enabled ? list.nextCursor : undefined;
        current.candidates = candidates?.items ?? [];
        current.candidateCursor = candidates?.nextCursor;
        for (const [key, command] of current.accessCommands) {
          const receipt = current.receipts.find(item => item.id === command.receiptId);
          if (receipt?.grantedMembers?.includes(command.memberId) === command.granted) current.accessCommands.delete(key);
        }
        const projected = viewer && current.receipts.find(receipt => receipt.id === viewer.receipt.id);
        if (viewer && (!current.enabled || (projected && !projected.canView))) {
          stopViewer();
          current.notice = '该 Worker 会话的查看权限已失效。';
        }
        if (!available(current)) close();
      } catch (error) {
        if (current !== scope || revision !== current.revision) return;
        if (error.status === 401 || error.message === 'ACCOUNT_CHANGED') {
          credentialError(error);
          return;
        }
        if (error.status === 403 || error.status === 404) {
          current.enabled = false;
          close();
        } else if (viewer) interrupted();
      } finally {
        if (current === scope && revision === current.revision) {
          current.loading = false;
          if (wasAvailable !== available(current) || couldRoute !== canRoute(current.room)) changed();
          if (!viewer && previous !== JSON.stringify([current.receipts, current.candidates, current.notice])) render();
        }
      }
    }

    function open() {
      if (!available() || dialog) return;
      returnFocus = document.activeElement;
      scope.notice = undefined;
      dialog = document.createElement('dialog');
      dialog.className = 'workbench-receipt-dialog';
      dialog.setAttribute('aria-labelledby', 'workbench-receipt-heading');
      dialog.setAttribute('data-testid', 'workbench-receipt-dialog');
      dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
      dialog.addEventListener('click', handleAction);
      dialog.addEventListener('change', event => {
        if (event.target.id === 'workbench-publish-receipt') scope.selectedOperation = event.target.value;
      });
      document.body.append(dialog);
      render();
      if (dialog.showModal) dialog.showModal();
      else dialog.open = true;
      void refresh(scope, true);
    }

    function render(prepending = false) {
      if (!dialog || !scope) return;
      const before = dialog.querySelector('.workbench-receipt-body');
      const top = before?.scrollTop ?? 0;
      const height = before?.scrollHeight ?? 0;
      const heading = viewer ? 'Worker 会话 · 只读' : '群回执';
      dialog.innerHTML = `<header class="mo-head"><div><h3 id="workbench-receipt-heading">${heading}</h3>
        <p>${viewer ? esc(viewer.receipt.title) : esc(scope.room.title)}</p></div>
        <button class="btn sm ghost" data-receipt-action="close">关闭</button></header>
        <div class="mo-body workbench-receipt-body">${scope.notice ? `<p role="status" class="mo-note">${esc(scope.notice)}</p>` : ''}
        ${viewer ? renderHistory(viewer) : renderReceipts(scope)}</div>`;
      const body = dialog.querySelector('.workbench-receipt-body');
      body.scrollTop = top + (prepending ? body.scrollHeight - height : 0);
    }

    function renderReceipts(current) {
      const canManage = current.room.actor === current.room.owner;
      const form = current.candidates.length ? `<div class="workbench-receipt-publish">
        <label for="workbench-publish-receipt">选择待发布的工单结果</label>
        <select id="workbench-publish-receipt" class="sel"><option value="">选择回执</option>
        ${current.candidates.map(item => `<option value="${esc(item.operationId)}"${item.operationId === current.selectedOperation ? ' selected' : ''}>
          ${esc(item.title)} · ${item.kind === 'assist' ? '协助结果' : '主执行结果'} · ${esc(item.at)}</option>`).join('')}</select>
        <button class="btn sm primary" data-receipt-action="publish"${current.mutating ? ' disabled' : ''}>发布回执</button>
        ${current.candidateCursor != null ? '<button class="btn sm ghost" data-receipt-action="more-candidates">更多候选</button>' : ''}</div>` : '';
      const extract = receipt => current.room.checklistsEnabled ? `<button class="btn sm" data-receipt-action="extract" data-receipt-id="${esc(receipt.id)}">提炼验收清单</button>` : '';
      return `${form}${current.receipts.map(receipt => receipt.kind === 'personal-summary'
        ? `<article class="workbench-receipt-item"><strong>个人试算摘要</strong><p>${esc(receipt.summary)}</p>
          <small>${esc(receipt.author)} · ${esc(receipt.at)}</small>${extract(receipt)}</article>`
        : `<article class="workbench-receipt-item">
        <strong>${esc(receipt.title)}</strong><small>${receipt.kind === 'assist' ? '协助结果' : '主执行结果'}</small>
        ${__req('js/workbench-experts.js').executorLine(current.room, experts(), receipt.executor)}
        <p>${esc(receipt.summary)}</p><small>工单 ${esc(receipt.ticketId)} · ${esc(receipt.at)}</small>
        ${current.trialEnabled && experts().some(item => item.executable) ? `<button class="btn sm" data-receipt-action="trial" data-receipt-id="${esc(receipt.id)}">基于回执独立试算</button>` : ''}
        ${receipt.canView ? `<button class="btn sm" data-receipt-action="view" data-receipt-id="${esc(receipt.id)}">查看 Worker 会话</button>` : ''}
        ${extract(receipt)}${canManage && receipt.grantedMembers ? renderGrants(current, receipt) : ''}</article>`).join('')}
        ${current.receiptCursor != null ? '<button class="btn sm ghost" data-receipt-action="more-receipts">更多已发布回执</button>' : ''}`;
    }

    function renderGrants(current, receipt) {
      const members = current.room.members;
      if (!members.length) return '';
      return `<div class="workbench-receipt-grants"><p>指定成员可查看该 Worker 会话的完整可共享记录。</p>
        ${members.map(member => {
          const granted = receipt.grantedMembers.includes(member.id);
          return `<div><span>${esc(member.id)}</span><button class="btn sm ghost" data-receipt-action="access"
            data-receipt-id="${esc(receipt.id)}" data-member-id="${esc(member.id)}" data-granted="${!granted}"
            ${current.mutating || receipt.accessVersions?.[member.id] == null ? 'disabled' : ''}>${granted ? '撤销只读权限' : '授予只读权限'}</button></div>`;
        }).join('')}</div>`;
    }

    function renderHistory(opened) {
      return `<p>该回执所关联 Worker 会话的完整可共享记录，仅供查看。</p>
        ${opened.loading && !opened.records.length ? '<p role="status">正在核验权限并加载记录…</p>' : ''}
        ${opened.records.map(record => `<article class="workbench-receipt-item">
          <strong>${esc(recordKinds[record.kind] ?? record.kind)}</strong>
          ${record.parts > 1 ? `<small>第 ${esc(record.part)} / ${esc(record.parts)} 段</small>` : ''}
          ${typeof record.success === 'boolean' ? `<small>${record.success ? '成功' : '失败'}</small>` : ''}${record.at ? `<small>${esc(record.at)}</small>` : ''}
          <p>${esc(record.text)}</p></article>`).join('')}
        ${opened.loaded && !opened.records.length ? '<p>该会话暂无可查看的记录。</p>' : ''}
        <div class="workbench-receipt-actions"><button class="btn sm ghost" data-receipt-action="back">返回群回执</button>
          ${opened.olderCursor != null ? `<button class="btn sm" data-receipt-action="more"${opened.loading ? ' disabled' : ''}>读取更早记录</button>` : ''}</div>`;
    }

    async function handleAction(event) {
      const action = event.target.closest('[data-receipt-action]')?.dataset;
      if (!action || !scope) return;
      const current = scope;
      if (action.receiptAction === 'close') { close(); return; }
      if (action.receiptAction === 'back') { stopViewer(); render(); return; }
      if (action.receiptAction === 'more' && viewer) { await loadHistory(current, viewer, true); return; }
      if (action.receiptAction === 'more-receipts' || action.receiptAction === 'more-candidates') {
        if (action.receiptAction === 'more-receipts') current.receiptDepth++;
        else current.candidateDepth++;
        await refresh(current, true);
        return;
      }
      const receipt = current.receipts.find(item => item.id === action.receiptId);
      if (action.receiptAction === 'extract' && receipt && current.room.checklistsEnabled) {
        close();
        checklists.open(current.room,{kind:'receipt',id:receipt.id,version:receipt.at,excerpt:receipt.summary});
        return;
      }
      if (action.receiptAction === 'trial' && receipt && receipt.kind !== 'personal-summary') {
        const options = experts().filter(item => item.executable);
        const editor = document.createElement('form');
        editor.innerHTML = `<h3>个人试算</h3><label>引用群回执原文<textarea name="excerpt" required maxlength="8000">${esc(receipt.summary.slice(0,8000))}</textarea></label>
          <label>试算要求<textarea name="task" required maxlength="12000"></textarea></label>
          <label>执行专家<select name="expert">${options.map(item => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('')}</select></label>
          <button class="btn sm primary">在主会话开始试算</button><button type="button" class="btn sm" data-receipt-action="back">返回</button><p role="status"></p>`;
        const id = messageId();
        editor.onsubmit = async event => {
          event.preventDefault();
          if (current !== scope || current.mutating) return;
          const data = new FormData(editor);
          current.mutating = true;
          try {
            const result = await request(current, 'projects/' + encodeURIComponent(current.room.id) + '/personal-trials', {
              id, receiptId: receipt.id, version: receipt.at, excerpt: data.get('excerpt'), text: data.get('task'), expertId: data.get('expert') });
            if (current === scope) { close(); openTrial(result.topicId); }
          } catch (error) {
            if (current === scope) editor.querySelector('[role=status]').textContent = '试算未确认：' + error.message;
          } finally { current.mutating = false; }
        };
        dialog.querySelector('.workbench-receipt-body').replaceChildren(editor);
        editor.elements.task.focus();
        return;
      }
      if (action.receiptAction === 'view' && receipt?.canView) {
        stopViewer();
        current.notice = undefined;
        viewer = { receipt, records: [], controller: new AbortController() };
        await loadHistory(current, viewer);
        return;
      }
      if (current.room.actor !== current.room.owner || current.mutating) return;
      if (action.receiptAction === 'publish') {
        const id = dialog.querySelector('#workbench-publish-receipt')?.value;
        const chosen = current.candidates.find(item => item.operationId === id);
        if (chosen) await mutate(current, path(current.room), { ticketId: chosen.ticketId, operationId: chosen.operationId });
      }
      if (action.receiptAction === 'access' && receipt?.grantedMembers && current.room.members.some(member => member.id === action.memberId)) {
        const granted = action.granted === 'true';
        const expectedVersion = receipt.accessVersions?.[action.memberId];
        if (expectedVersion == null) return;
        const key = JSON.stringify([receipt.id, action.memberId, granted, expectedVersion]);
        const command = current.accessCommands.get(key) ?? { receiptId: receipt.id, memberId: action.memberId, granted,
          commandId: messageId(), expectedVersion };
        current.accessCommands.set(key, command);
        await mutate(current, path(current.room, receiptPath(receipt.id, '/access')),
          { memberId: command.memberId, granted: command.granted, commandId: command.commandId, expectedVersion });
      }
    }

    async function mutate(current, endpoint, data) {
      current.mutating = true;
      current.notice = undefined;
      render();
      try {
        await request(current, endpoint, data);
        if (current === scope) await refresh(current, true);
      } catch (error) {
        if (current !== scope) return;
        if (error.status === 401 || error.message === 'ACCOUNT_CHANGED') credentialError(error);
        else if (error.status === 409) {
          current.notice = '回执或授权已变化，已重新核对当前状态。';
          await refresh(current, true);
        } else current.notice = '回执操作未确认，请刷新或重试。';
      } finally {
        if (current === scope) { current.mutating = false; render(); }
      }
    }

    function interrupted() {
      if (!viewer) return;
      stopViewer();
      scope.notice = '连接中断，已关闭 Worker 会话。重新打开时会核验权限。';
      render();
    }

    async function historyPage(current, opened, cursor) {
      const query = new URLSearchParams({ limit: 50 });
      if (cursor != null) query.set('cursor', cursor);
      if (opened.grantVersion != null) query.set('grantVersion', opened.grantVersion);
      const endpoint = path(current.room, receiptPath(opened.receipt.id, '/history?' + query));
      const page = await request(current, endpoint, undefined, opened.controller.signal);
      if (current !== scope || opened !== viewer) return;
      if (page.grantVersion == null || (opened.grantVersion != null && page.grantVersion !== opened.grantVersion)) {
        throw Object.assign(new Error('GRANT_CHANGED'), { status: 403 });
      }
      opened.grantVersion = page.grantVersion;
      return page;
    }

    async function loadHistory(current, opened, older = false) {
      if (opened.loading || opened !== viewer || current !== scope) return;
      clearTimeout(opened.timer);
      opened.loading = true;
      if (!opened.loaded) render();
      try {
        const before = JSON.stringify([opened.records, opened.olderCursor]);
        const latest = await historyPage(current, opened, older ? opened.olderCursor : undefined);
        if (!latest) return;
        if (older) {
          const known = new Set(opened.records.map(record => String(record.seq)));
          opened.records = [...latest.records.filter(record => !known.has(String(record.seq))), ...opened.records];
          opened.olderCursor = latest.hasMore ? latest.nextCursor : undefined;
        } else {
          await mergeLatest(current, opened, latest);
          if (current !== scope || opened !== viewer) return;
        }
        const shouldRender = !opened.loaded || before !== JSON.stringify([opened.records, opened.olderCursor]);
        opened.loaded = true;
        opened.loading = false;
        if (shouldRender) render(older);
      } catch (error) {
        if (current !== scope || opened !== viewer) return;
        if (error.status === 401 || error.message === 'ACCOUNT_CHANGED') credentialError(error);
        else if ([403, 404, 409, 503, 504].includes(error.status)) {
          stopViewer();
          if (error.status === 409) current.notice = '会话历史已更新，请重新打开回执。';
          else if (error.status === 503 || error.status === 504) current.notice = '暂时无法读取原 Worker 的会话，请稍后重试。';
          else current.notice = '该 Worker 会话的查看权限已失效。';
          render();
          void refresh(current, true);
        } else interrupted();
      } finally {
        if (current === scope && opened === viewer && document.visibilityState === 'visible') {
          opened.loading = false;
          opened.timer = setTimeout(() => void loadHistory(current, opened), historyDelay);
        }
      }
    }

    async function mergeLatest(current, opened, latest) {
      const known = new Set(opened.records.map(record => String(record.seq)));
      const cursors = new Set();
      let page = latest;
      const pages = [page.records];
      const matches = () => page.records.some(record => known.has(String(record.seq)));
      while (known.size && !matches() && page.hasMore && page.nextCursor != null) {
        if (cursors.has(page.nextCursor)) throw new Error('Worker 会话历史游标未前进');
        cursors.add(page.nextCursor);
        page = await historyPage(current, opened, page.nextCursor);
        if (!page) return;
        pages.unshift(page.records);
      }
      const all = pages.flat();
      if (!matches()) {
        opened.records = all;
        opened.olderCursor = page.hasMore ? page.nextCursor : undefined;
        return;
      }
      const fresh = new Set(all.map(record => String(record.seq)));
      opened.records = [...opened.records.filter(record => !fresh.has(String(record.seq))), ...all];
    }

    function install() {
      window.addEventListener('offline', interrupted);
      window.addEventListener('pagehide', () => synchronizeRoom(null));
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') close();
      });
    }

    return { synchronizeRoom, canRoute, toolbar, open, interrupted, install };
  }

  exports.create = create;
});
