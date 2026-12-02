__def('js/workbench-checklists.js', function (exports, __req) {
  'use strict';
  const { esc } = __req('js/ui.js');
  const statusNames = { draft: '草稿', submitted: '待复核', reviewed: '已复核', published: '本群试用',
    returned: '已退回', disabled: '已停用' };

  function create({ api, messageId, options }) {
    let active;
    function close() {
      if (!active) return;
      const current = active;
      active = undefined;
      current.abort.abort();
      current.dialog.remove();
      current.focus?.focus?.();
    }
    function open(room, source, task = '', plan) {
      close();
      const dialog = document.createElement('dialog');
      const abort = new AbortController();
      const current = { dialog, abort, focus: document.activeElement };
      active = current;
      const path = 'projects/' + encodeURIComponent(room.id) + '/checklists';
      const commandIds = new Map();
      const call = (action, data = {}) => api(path, { action, data }, room.actor, abort.signal);
      const btn = (act, text, id = '') => '<button type="button" class="btn sm" data-action="' + act +
        '" data-id="' + esc(id) + '">' + esc(text) + '</button>';
      const field = (name, label, value = '', max = 600) => '<label>' + label + '<textarea name="' + name +
        '" maxlength="' + max + '" required>' + esc(value) + '</textarea></label>';
      const list = content => '<strong>' + esc(content.title) + '</strong><p>适用：' + esc(content.condition) +
        '</p><p>反例：' + esc(content.exception) + '</p><ol>' + content.items.map(i =>
          '<li>' + esc(i.action) + ' → ' + esc(i.expected) + '</li>').join('') + '</ol>';
      const get = name => dialog.querySelector('[name="' + name + '"]').value.trim();
      let state, editing, original = source, busy = false;
      dialog.className = 'workbench-receipt-dialog';
      dialog.setAttribute('aria-label', '群内验收清单');
      dialog.innerHTML = '<header class="mo-head"><h3>群内验收清单</h3>' + btn('close','关闭') +
        '</header><section class="mo-body" data-content></section><p role="status" aria-live="polite"></p>';
      const body = dialog.querySelector('[data-content]');
      const note = dialog.querySelector('[role="status"]');
      const templatesEnabled = room.executionTemplatesEnabled && !plan;
      const templates = __req('js/workbench-execution-templates.js').forms({
        room, body, btn, field, get, options, messageId, call, current:() => active === current });
      const renderEditor = (content = {}) => {
        body.innerHTML = field('excerpt','仅使用以下来源摘录', original.excerpt.slice(0,3000),3000) +
          (editing ? '' : btn('suggest','AI 起草')) + field('title','清单名称',content.title,160) +
          field('condition','适用条件',content.condition) + field('exception','不适用情况或反例',content.exception) +
          field('items','每行一项：检查动作 ｜ 预期结果',(content.items || []).map(i => i.action + ' ｜ ' + i.expected).join('\n'),7800) +
          btn(editing ? 'submit' : 'create', editing ? '提交复核' : '保存群内草稿') + btn('back','清单列表');
        if (editing) body.querySelector('[name="excerpt"]').readOnly = true;
      };
      async function refresh() {
        const next = await call('list', { task });
        const versions = templatesEnabled ? (await call('list_templates')).templates : [];
        if (current !== active) return;
        state = { ...next, templates:versions };
        editing = undefined;
        body.innerHTML = '<h4>本群可用版本</h4>' + (state.assets.map(a =>
          '<details' + (a.recommended ? ' open' : '') + '><summary>' + esc(a.content.title) +
          (a.recommended ? ' · 与当前任务匹配' : '') + '</summary>' + list(a.content) +
          btn('preview','预览并选取验收项',a.id) + (templatesEnabled && state.owner ? btn('template-editor','据此创建执行模板',a.id) : '') + '</details>').join('') || '<p>暂无获准版本</p>') +
          (versions.length ? '<h4>执行模板</h4>' + versions.map(v => btn('template-fill',v.definition.title,v.id)).join('') : '') +
          '<h4>提炼与评审</h4>' + state.candidates.map(c => '<details><summary>' + esc(c.content.title) + ' · ' +
            esc(statusNames[c.status]) + '</summary>' + list(c.content) + '<p>选定摘录：' + esc(c.source.excerpt) + '</p>' +
            (c.reason ? '<p>复核意见：' + esc(c.reason) + '</p>' : '') +
            (c.author === room.actor && ['returned','draft'].includes(c.status) ? btn('edit','编辑并提交复核',c.id) : '') +
            (state.decider && c.status === 'submitted' ? field('reason','复核结论') + btn('review','复核通过',c.id) + btn('return','退回修改',c.id) : '') +
            (state.owner && c.status === 'reviewed' ? btn('publish','批准本群试用',c.id) : '') +
            (state.owner && c.status === 'published' ? btn('disable','停用版本',c.id) : '') + '</details>').join('') +
          '<h4>已采用的工单草案</h4>' + state.drafts.map(row => '<details><summary>' + esc(row.task) +
            ' · ' + (row.dispatchIgnored ? '原派工未建单' : row.trigger ? '已提交派工' : '草案') + '</summary><p>引用版本 ' + esc(row.version) + '</p>' +
            (row.items || []).map(i => '<p>' + esc(i.action) + ' → ' + esc(i.expected) + '</p>').join('') +
            (row.template ? '<p>模板版本 ' + esc(row.template.version) + ' · 验收人 ' + esc(row.template.reviewer) + '</p>' : '') +
            (!row.trigger && !row.plan && row.actor === room.actor && (!row.template || templatesEnabled) ?
              btn(row.template ? 'resume_template' : 'send','确认派发这张新工单',row.id) : '') +
            (!row.trigger && row.actor === room.actor ? btn('discard','撤销本次采用',row.id) : '') +
            (row.ticketId ? '<p>工单 ' + esc(row.ticketId) + '</p>' : '') +
            (row.stage ? '<p>步骤 ' + esc(String(row.stage.number)) + ' · 第 ' + esc(String(row.stage.attempt)) +
              ' 版 · 执行成员 ' + esc(row.stage.assignee) + (row.stage.actual ? ' · 实际 ' + esc(row.stage.actual) : '') + '</p>' +
              (row.stage.history || []).map(h=>'<p>步骤 '+esc(String(h.step))+' 第 '+esc(String(h.attempt))+' 版 · '+(h.decision==='returned'?'已退回':'已通过')+' · '+esc(h.by)+(h.reason?' · '+esc(h.reason):'')+'</p>').join('') +
              (!row.feedback && row.stage.ready && !row.stage.decision && row.canSign ?
                (row.stage.requiresReview ? btn('stage_approve','通过本步',row.id) : '') + field('stageReason','退回理由') + btn('stage_return','退回本步',row.id) : '') +
              (!row.feedback && row.stage.canAdvance && row.actor === room.actor ? btn('stage_continue',row.stage.decision === 'returned' ? '在原工单重做本步' : '在原工单派下一步',row.id) : '') : '') +
            (row.reviewReport ? '<h4>Worker 交付摘要</h4>' +
              __req('js/workbench-experts.js').executorLine(room, options().experts, row.reviewReport.executor) + '<p>' + esc(row.reviewReport.summary) + '</p>' : '') +
            ((row.canSign ?? state.decider) && row.ready && !row.feedback ? (row.items || []).map((i,k) => '<label>' + esc(i.action) +
              '<select name="result' + k + '"><option value="">选择结果</option><option value="pass">通过</option><option value="fail">发现问题</option><option value="not-applicable">不适用</option></select></label>').join('') +
              field('note','实际结果与发现') + btn('feedback','保存验收反馈',row.id) : '') +
            (row.feedback ? '<p>验收反馈：' + esc(row.feedback.note) + '</p>' : '') + '</details>').join('');
      }
      async function click(e) {
        const b = e.target.closest('[data-action]');
        if (!b || current !== active) return;
        const { action, id } = b.dataset;
        if (action === 'close') { close(); return; }
        if (busy) return;
        busy = true;
        note.textContent = '';
        try {
          if (action === 'back') { await refresh(); return; }
          const candidate = state?.candidates.find(c => c.id === id);
          const asset = state?.assets.find(a => a.id === id);
          if (action === 'add-step') { templates.addStep(); return; }
          if (action === 'template-editor') { templates.editor(id); return; }
          const template = state?.templates.find(v => v.id === id);
          if (action === 'template-fill') { templates.fill(template); return; }
          if (action === 'template-preview') { await templates.preview(template); return; }
          if (action === 'edit') { editing = candidate; original = candidate.source; renderEditor(candidate.content); return; }
          if (action === 'preview') {
            body.innerHTML = field('task','目标工单的任务要求',task,1500) + list(asset.content) +
              asset.content.items.map((i,k) => '<label><input type="checkbox" checked data-item="' + k + '">' + esc(i.action) + '</label>').join('') +
              btn('adopt','加入草案，暂不派工',id) + btn('back','返回');
            if (plan) body.querySelector('[name="task"]').readOnly = true;
            return;
          }
          let data = {};
          if (action === 'define_template') data = templates.definition(id);
          else if (action.startsWith('stage_')) {
            data = {id,version:state.drafts.find(row=>row.id === id).stage.version};
            if (action === 'stage_return') data.reason = b.closest('details').querySelector('[name="stageReason"]').value.trim();
          }
          else if (action === 'confirm_template') data = templates.confirmed();
          else if (action === 'suggest' || action === 'create' || action === 'submit') {
            const excerpt = get('excerpt');
            if (!excerpt || !original.excerpt.includes(excerpt)) throw Error('请选择来源中连续的一段原文');
            const ref = { ...original, excerpt };
            if (action === 'suggest') {
              const content = await call('suggest',{source:ref});
              if (current === active) { renderEditor(content); body.querySelector('[name="excerpt"]').value = excerpt; }
              return;
            }
            const items = get('items').split('\n').filter(line => line.trim()).map(line => {
              const parts = line.split(/[｜|]/).map(v => v.trim());
              if (parts.length !== 2 || parts.some(v => !v)) throw Error('请按“检查动作 ｜ 预期结果”填写每一项');
              return { action: parts[0], expected: parts[1] };
            });
            data.content = { title:get('title'), condition:get('condition'), exception:get('exception'), items };
            if (editing) Object.assign(data,{id:editing.id, rev:editing.rev}); else data.source = ref;
          } else if (action === 'adopt') {
            data = {task:get('task'),version:id,plan,selected:Array.from(body.querySelectorAll('[data-item]:checked'), n => Number(n.dataset.item))};
          } else if (action === 'feedback') {
            const panel = b.closest('details');
            const report = state.drafts.find(row => row.id === id)?.reviewReport;
            data = {id, ...(report && {reportVersion:report.version}), note:panel.querySelector('[name="note"]').value.trim(), results:Array.from(panel.querySelectorAll('select'),s=>s.value)};
          } else {
            data.id = id;
            if (candidate) data.rev = candidate.rev;
            if (action === 'review' || action === 'return') data.reason = b.closest('details').querySelector('textarea').value.trim();
          }
          const digest = JSON.stringify([action,data]);
          if (!commandIds.has(digest)) commandIds.set(digest,messageId());
          await call(action,{ ...data, command:data.command || commandIds.get(digest) });
          if (current === active) { await refresh(); note.textContent = action === 'adopt' ? '已保存草案，尚未派工。' : '已保存'; }
        } catch (error) {
          if (current === active) {
            if ([401,403,404].includes(error.status)) close();
            else if (error.message === 'STALE_INTERACTION' && action === 'feedback') {
              await refresh();
              note.textContent = '交付或权限已更新，请重新核对摘要后签认。';
            } else if (['TEAM_DISPATCH_NOT_AVAILABLE','EXPERT_NOT_CONFIGURED','ROOM_EXPERT_SKILL_NOT_BOUND'].includes(error.message)) {
              note.textContent = '执行能力未配置。请联系群主配置后，在草案中重新确认。';
            } else note.textContent = error.message === 'CHECKLIST_MODEL_UNAVAILABLE' ? 'AI 暂不可用，可以手动填写。' : error.message;
          }
        } finally { busy = false; }
      }
      dialog.addEventListener('click',click);
      dialog.addEventListener('cancel',close);
      document.body.append(dialog);
      if (dialog.showModal) dialog.showModal(); else dialog.open = true;
      if (source) renderEditor(); else refresh().catch(e => { if (active === current) { body.replaceChildren(); note.textContent = e.message; } });
    }
    return { open, close };
  }
  exports.create = create;
});
