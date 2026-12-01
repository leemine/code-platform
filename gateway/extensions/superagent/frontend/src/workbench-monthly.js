__def('js/workbench-monthly.js', function (exports, __req) {
  'use strict';
  const { esc } = __req('js/ui.js');
  const validMonth = value => /^\d{4}-(0[1-9]|1[0-2])$/.test(value || '');
  const monthOf = date => date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
  const monthName = value => value.slice(0, 4) + ' 年 ' + Number(value.slice(5)) + ' 月版';
  const refKey = item => JSON.stringify([item.assetId, item.revisionId, item.sectionId]);
  const statusNames = { all: '全部', active: '进行中', archived: '已归档' };
  const messages = {
    ACCOUNT_CHANGED: '登录账号已切换，请重新进入版本协作室。',
    FORBIDDEN: '当前账号没有此操作权限。',
    CONFLICT: '配置已有更新，请返回列表重新打开。',
    NOT_FOUND: '协作室不存在，或当前账号没有访问权限。',
    MEMBER_NOT_IN_PROJECT: '所选成员已不在当前项目内，请重新选择。',
    EXPERT_NOT_CONFIGURED: '专家当前不可用，请检查专家配置后重试。',
    EXPERT_SKILL_NOT_CONFIGURED: '专家所选技能已发生变化，请重新核对。',
    ASSET_VERSION_NOT_FOUND: '所选业务资产版本不可用，请重新选择。',
    ROOM_RUNTIME_BINDING_CHANGED: '房间配置或运行环境已变化，请返回列表重新打开。',
    ROOM_RUNTIME_PROJECT_MISMATCH: '当前运行环境与房间所属项目不一致。',
  };

  function create({ api, messageId, openRoom, deliveries, checklists }) {
    let page;
    function note(error) {
      if (error.message.startsWith('ROOM_EQUIPMENT_UNAVAILABLE')) {
        const id = error.message.split(':')[1];
        const expert = page?.catalog?.experts.find(item => item.id === id);
        return (expert?.name || '所选专家') + '的模板或技能尚未就绪，请检查配置后重试。';
      }
      if (error.status === 503) return '服务暂时未就绪。请稍后按原配置重试。';
      return messages[error.message] || (error.status === 401 ? '请重新登录后重试。' : error.message);
    }

    function readFilters() {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      return { line: params.get('line') || '', month: validMonth(params.get('month')) ? params.get('month') : monthOf(new Date()),
        status: Object.hasOwn(statusNames, params.get('status')) ? params.get('status') : 'all' };
    }

    function writeFilters() {
      const { line, month, status } = page;
      const url = new URL(location.href);
      url.searchParams.delete('room');
      url.hash = '#/loan/versions?' + new URLSearchParams({ line, month, status });
      history.replaceState(history.state, '', url);
    }

    const btn = (action, label, testid, extra = '') =>
      `<button type="button" data-month-action="${action}" data-testid="${testid}" ${extra}>${esc(label)}</button>`;
    const option = (value, text, chosen) =>
      `<option value="${esc(value)}"${chosen ? ' selected' : ''}>${esc(text)}</option>`;

    function heading(title, description, action = '') {
      return `<header class="wm-heading"><div><h1>${esc(title)}</h1><p>${esc(description)}</p></div>${action}</header>`;
    }

    function checkbox(field, value, text, checked, disabled, sub = '', parent = '') {
      return `<label class="wm-choice"><input type="checkbox" data-field="${field}" value="${esc(value)}"
        data-parent="${esc(parent)}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>
        <span><strong>${esc(text)}</strong>${sub ? '<small>' + esc(sub) + '</small>' : ''}</span></label>`;
    }

    function renderList() {
      const { catalog, list, line, month, status } = page;
      const monthDate = new Date(month + '-15T12:00:00');
      const months = [-1, 0, 1].map(offset => {
        const date = new Date(monthDate);
        date.setMonth(date.getMonth() + offset);
        const value = monthOf(date);
        return btn('month', monthName(value), 'loan-month', `data-value="${value}" aria-pressed="${value === month}"`);
      }).join('');
      const filters = Object.entries(statusNames).map(([value, label]) =>
        btn('status', label, 'loan-filter-' + value, `data-value="${value}" aria-pressed="${value === status}"`)).join('');
      const rows = list.map(room => {
        const archived = room.status === 'archived';
        const ownerName = room.owner === catalog.actor ? (catalog.actorName || room.owner) :
          (catalog.members.find(member => member.id === room.owner)?.name || room.owner);
        const edit = !archived && !room.hasTickets && !room.planningStarted && room.owner === catalog.actor
          ? btn('edit', '配置', 'loan-edit-room', `class="wm-link" data-room="${esc(room.id)}"`) : '';
        return `<tr data-testid="loan-room-row"><td><strong>${esc(room.title)}</strong></td><td>${esc(monthName(room.month))}</td>
          <td>${esc(ownerName)}</td><td><span class="wm-state${archived ? ' archived' : ''}">${archived ? '已归档' : '进行中'}</span></td>
          <td>${archived && room.archive?.sections?.length ? btn('archive', '查看归档', 'loan-open-archive', `class="wm-link" data-room="${esc(room.id)}"`) : ''}${btn('enter', '进入协作室', 'loan-enter-room', `class="wm-link" data-room="${esc(room.id)}"`)}${edit}</td></tr>`;
      }).join('');
      return heading('版本协作室', catalog.projectName || catalog.projectId, btn('new', '＋ 新增', 'loan-new-room', 'class="wm-primary"')) +
        `<section class="wm-card"><div class="wm-selectors"><label>产品线 <select data-field="line" data-testid="loan-product-line">
        ${catalog.productLines.map(item => option(item.id, item.name, item.id === line)).join('')}</select></label>
        <label>月度版本 <input type="month" data-field="month" data-testid="loan-version-month" value="${esc(month)}"></label></div>
        <div class="wm-months">${months}</div></section>
        <section class="wm-card"><div class="wm-cardhead"><div><h2>${esc(monthName(month))}</h2></div>
        <div class="wm-segments" aria-label="状态筛选">${filters}</div></div>
        <div class="wm-scroll"><table><thead><tr><th>协作室名称</th><th>月度版本</th><th>房主</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5" class="wm-empty">' + (page.loadingList ? '正在读取房间…' :
          page.error ? '未能读取房间' : '此条件下暂无协作室') + '</td></tr>'}</tbody></table></div></section>`;
    }

    function renderArchive() {
      const { room, pin, section } = page.archive;
      const actions = btn('back', '返回版本列表', 'loan-archive-back') + ' ' +
        btn('enter', '进入原协作室', 'loan-archive-enter', `data-room="${esc(room.id)}"`);
      const chapters = room.archive.sections.map(ref => btn('chapter', ref.title || ref.sectionId, 'loan-chapter',
        `data-id="${esc(ref.sectionId)}" aria-pressed="${ref.sectionId === pin.sectionId}"`)).join('');
      let body = page.error ? '' : '<p>正在读取章节…</p>';
      if (section) {
        const signer = page.catalog.members.find(m => m.id === section.signedBy)?.name || section.signedBy;
        const refs = (section.prerequisites || []).map(ref => {
          const chapter = room.archive.sections.find(s => s.sectionId === ref.ticketId);
          return `<li>${esc(chapter?.title || ref.ticketId)} · ${esc(ref.artifactVersion || ref.version)}</li>`;
        }).join('');
        body = `<h2>${esc(section.title)}</h2><p class="wm-archive-body">${esc(section.body || '')}</p>
          <p>签认版本　${esc(section.artifactVersion || section.source.ref)}</p>
          ${signer ? `<p>签认人　${esc(signer)} ${esc(section.signedAt || '')}</p>` : ''}
          ${refs ? '<h3>已签认的前置版本</h3><ul>' + refs + '</ul>' : ''}
          ${room.checklistsEnabled ? btn('archive-extract', '提炼验收清单', 'loan-archive-extract') : ''}
          ${section.artifactVersion ? btn('archive-preview', '打开已验收交付物', 'loan-archive-preview') : ''}`;
      }
      return heading(room.title + ' · 验收归档', monthName(room.month), actions) +
        `<section class="wm-card"><nav class="wm-segments" aria-label="归档章节">${chapters}</nav></section>
        <section class="wm-card wm-archive" data-testid="loan-archive-section" aria-live="polite">${body}</section>`;
    }

    async function loadChapter(p, room, pin) {
      deliveries.close();
      const reading = { room, pin };
      p.archive = reading;
      draw();
      try {
        const params = new URLSearchParams({ view: 'asset', asset: room.archive.assetId,
          revision: room.archive.revisionId, section: pin.sectionId });
        const section = await api('room?' + params, undefined, p.catalog.actor);
        if (page !== p || p.archive !== reading) return;
        if (section.source?.ref !== pin.sourceVersion || section.artifactVersion !== pin.artifactVersion) {
          throw new Error('归档版本已变化，请重新打开。');
        }
        reading.section = section;
      } catch (error) {
        if (page !== p || p.archive !== reading) return;
        p.archive = null;
        p.error = note(error);
        if ([401, 403, 404].includes(error.status)) p.list = [];
      }
      draw();
    }

    function renderForm() {
      const { catalog, draft: d } = page;
      const selectedLine = catalog.productLines.find(item => item.id === page.line);
      const subtitle = [selectedLine?.name, monthName(d.month), d.title].filter(Boolean).join(' / ');
      const steps = ['协作室信息', '成员与专家', '技能与业务资产'].map((label, i) =>
        `<li${i + 1 === d.step ? ' aria-current="step"' : ''}><span>${i + 1}</span>${label}</li>`).join('');
      let body;
      if (d.step === 1) {
        body = `<section class="wm-card"><h2>协作室信息</h2><div class="wm-fields">
          <label>月度版本<input type="month" data-field="draft-month" data-testid="loan-create-month" value="${esc(d.month)}"${d.room ? ' disabled' : ''}></label>
          <label>协作室名称<input type="text" data-field="title" data-testid="loan-create-name" maxlength="160" placeholder="请输入协作室名称"
            value="${esc(d.title)}"${d.room ? ' disabled' : ''}></label></div></section>`;
      } else if (d.step === 2) {
        const people = catalog.members.filter(person => person.id !== catalog.actor).map(person => {
          const role = d.members.get(person.id);
          return '<div class="wm-person">' + checkbox('member', person.id, person.name || person.id, Boolean(role), false,
            person.name && person.name !== person.id ? person.id : '') +
            (role ? `<select aria-label="${esc(person.name || person.id)}的角色" data-role-for="${esc(person.id)}">
              ${option('member', '成员', role === 'member')}${option('decider', '裁定人', role === 'decider')}</select>` : '') + '</div>';
        }).join('');
        const experts = catalog.experts.map(item => checkbox('expert', item.id, item.name, d.experts.has(item.id),
          item.available === false && !d.experts.has(item.id), item.available === false ? '当前不可派工' : item.template)).join('');
        body = `<section class="wm-card"><h2>协作室成员</h2><div class="wm-options">
          ${checkbox('owner', catalog.actor, catalog.actorName || catalog.actor, true, true, '房主')}${people}</div></section>
          <section class="wm-card"><h2>参与专家</h2><div class="wm-options">${experts}</div></section>`;
      } else {
        const skills = catalog.experts.filter(item => d.experts.has(item.id)).map(item => {
          const options = (item.skills || []).map(skill => checkbox('skill', skill.id, skill.id,
            d.experts.get(item.id).has(skill.id), skill.builtin, skill.builtin ? '模板内置' : '可绑定', item.id)).join('');
          return `<div class="wm-skill"><h3>${esc(item.name)}</h3><div class="wm-options">${options || '无可选技能'}</div></div>`;
        }).join('');
        const available = new Set(catalog.assets.map(refKey));
        const retired = (d.room?.configuration.assets || []).filter(item => !available.has(refKey(item)));
        const assets = [...catalog.assets, ...retired].map(item => checkbox('asset', refKey(item), item.title || item.assetId,
          d.assets.has(refKey(item)), !available.has(refKey(item)) && !d.assets.has(refKey(item)),
          [item.assetId, item.revisionId, item.sectionId, available.has(refKey(item)) ? '' : '已停止提供'].filter(Boolean).join(' / '))).join('');
        body = `<section class="wm-card"><h2>专家技能</h2>${skills || '<p>未选择专家</p>'}</section>
          <section class="wm-card"><h2>业务资产</h2><div class="wm-options">${assets || '暂无可绑定的资产版本'}</div></section>`;
      }
      const locked = d.saving ? ' disabled' : '';
      const next = d.step === 1 ? '下一步：配置协作室' : '下一步：绑定技能和资产';
      const primary = d.step < 3 ? btn('next', next, 'loan-next', 'class="wm-primary"') :
        btn('submit', d.saving ? '正在保存…' : d.room ? '保存配置' : '创建协作室', 'loan-submit', 'class="wm-primary"' + locked);
      return heading(d.room ? '配置协作室' : '新增版本协作室', subtitle, btn('back', '返回版本列表', 'loan-back', locked)) +
        `<ol class="wm-steps">${steps}</ol><fieldset${locked}>${body}</fieldset><footer><span>第 ${d.step} 步，共 3 步</span>
        <div>${d.step > 1 ? btn('previous', '上一步', 'loan-prev', locked) : ''}${primary}</div></footer>`;
    }

    function draw() {
      if (!page) return;
      const p = page;
      const alert = p.error ? `<div role="alert" class="wm-error">${esc(p.error)}
        ${p.draft ? '' : btn('reload', '重试', 'loan-retry')}</div>` : '';
      const body = p.catalog ? (p.archive ? renderArchive() : p.draft ? renderForm() : renderList()) : heading('版本协作室', p.error ? '' : '正在读取协作室目录…');
      p.node.innerHTML = `<section class="wm-page" data-testid="${p.draft ? 'loan-create' : 'loan-versions'}">${alert}${body}</section>`;
      const account = document.querySelector('#topbar .wm-account');
      const accountName = p.catalog?.actorName || p.catalog?.actor || '';
      if (account) account.textContent = accountName;
      const chip = document.querySelector('#sidebar .user-chip');
      if (chip) {
        const actor = accountName || '…';
        chip.querySelector('b').textContent = actor;
        chip.querySelector('.avatar').textContent = actor.slice(0, 2);
      }
    }

    function mount(node) {
      if (page) return;
      document.body.classList.add('workbench-monthly');
      page = { node, ...readFilters(), catalog: null, list: [], loadingList: true, serial: 0 };
      draw();
      void refresh();
    }

    function leave() {
      if (!page) return;
      if (page.archive) { deliveries.close(); checklists?.close(); }
      page = undefined;
      document.body.classList.remove('workbench-monthly');
    }

    async function refresh(force = false) {
      const p = page;
      if (!p || (p.loading && !force)) return;
      const serial = ++p.serial;
      p.loading = true;
      const current = () => page === p && p.serial === serial;
      try {
        const catalog = await api('projects?view=setup');
        if (!current()) return;
        const changed = JSON.stringify(catalog) !== JSON.stringify(p.catalog);
        if (p.catalog && p.catalog.actor !== catalog.actor) {
          if (p.archive) { deliveries.close(); checklists?.close(); }
          p.archive = null;
          p.catalog = catalog;
          p.draft = null;
          p.list = [];
          p.error = '';
          draw();
        }
        p.catalog = catalog;
        if (!catalog.productLines.some(item => item.id === p.line)) p.line = catalog.productLines[0]?.id || '';
        if (!p.line) throw new Error('当前项目未配置产品线。');
        if (p.draft) { if (changed) draw(); return; }
        const query = new URLSearchParams({ productLineId: p.line, month: p.month, status: p.status });
        const list = await api('projects?' + query, undefined, catalog.actor);
        if (!current() || p.draft) return;
        const redraw = changed || p.loadingList || p.error || JSON.stringify(p.list) !== JSON.stringify(list);
        if (p.archive && !list.some(r => r.id === p.archive.room.id && r.status === 'archived')) {
          deliveries.close();
          p.archive = null;
        }
        p.list = list;
        p.loadingList = false;
        p.error = '';
        if (redraw) draw();
      } catch (error) {
        if (!current()) return;
        if (p.archive) { deliveries.close(); p.archive = null; }
        if ([401, 403].includes(error.status)) { p.catalog = null; p.draft = null; p.list = []; }
        else if (!p.draft) p.list = [];
        p.loadingList = false;
        p.error = note(error);
        draw();
      } finally {
        if (current()) p.loading = false;
      }
    }

    function setFilter(field, value) {
      if (field === 'month' && !validMonth(value)) return;
      page[field] = value;
      page.error = '';
      page.list = [];
      page.loadingList = true;
      writeFilters();
      draw();
      void refresh(true);
    }

    function draftFor(room) {
      const configuration = room?.configuration || {};
      return { room, step: 1, title: room?.title || '', month: room?.month || page.month,
        members: new Map((configuration.members || []).map(member => [member.id, member.role])),
        experts: new Map((configuration.experts || []).map(expert => [expert.id, new Set(expert.skills)])),
        assets: new Set((configuration.assets || []).map(refKey)) };
    }

    function configurationFor(d) {
      return {
        members: Array.from(d.members, ([id, role]) => ({ id, role })),
        experts: Array.from(d.experts, ([id, selected]) => ({ id, skills: Array.from(selected) })),
        assets: Array.from(d.assets, key => {
          const [assetId, revisionId, sectionId] = JSON.parse(key);
          return { assetId, revisionId, sectionId };
        }),
      };
    }

    async function submit(p, d) {
      if (d.saving || d.step !== 3) return;
      const config = configurationFor(d);
      const body = d.room ? { expectedVersion: d.room.editVersion || d.room.configurationVersion, configuration: config } :
        { title: d.title.trim(), productLineId: p.line, month: d.month, configuration: config };
      const fingerprint = JSON.stringify(body);
      if (d.attempt?.fingerprint !== fingerprint) d.attempt = { id: messageId(), fingerprint };
      d.saving = true;
      p.error = '';
      draw();
      try {
        const path = d.room ? 'projects/' + encodeURIComponent(d.room.id) + '/configuration' : 'projects';
        const result = await api(path, { ...body, id: d.attempt.id }, p.catalog.actor);
        if (page !== p || p.draft !== d) return;
        if (!result.id) throw new Error('服务未返回协作室标识，请重试。');
        p.month = d.month;
        p.status = 'all';
        writeFilters();
        openRoom(result.id);
      } catch (error) {
        if (page !== p || p.draft !== d) return;
        if ([401, 403].includes(error.status)) {
          p.catalog = null; p.draft = null; p.list = [];
        }
        p.error = note(error);
        d.saving = false;
        draw();
        p.node.querySelector('[role=alert]')?.scrollIntoView?.({ block: 'nearest' });
      }
    }

    async function click(event) {
      const el = event.target.closest('[data-month-action]');
      const p = page;
      if (!el || !p || el.disabled || !p.node.contains(el) || p.draft?.saving) return;
      const action = el.dataset.monthAction;
      p.error = '';
      if (action === 'archive' || action === 'chapter') {
        const room = action === 'archive' ? p.list.find(row => row.id === el.dataset.room) : p.archive?.room;
        const pin = action === 'archive' ? room?.archive?.sections[0] : room?.archive?.sections.find(s => s.sectionId === el.dataset.id);
        if (pin) await loadChapter(p, room, pin);
        return;
      }
      if (action === 'archive-extract' && p.archive?.room.checklistsEnabled) {
        const {room, section, pin} = p.archive;
        return checklists.open({...room,actor:p.catalog.actor},{kind:'archive',id:pin.sectionId,
          version:section.source.ref,excerpt:section.body});
      }
      if (action === 'archive-preview' && p.archive?.section?.artifactVersion) {
        const { room, section } = p.archive;
        const tickets = room.archive.sections.map(ref => ({ title: ref.title, ticketId: ref.sectionId }));
        const item = { title: section.title, ticketId: section.ticketId, artifactVersion: section.artifactVersion,
          accepted: { by: section.signedBy, at: section.signedAt } };
        return deliveries.open({ id: room.id, actor: p.catalog.actor, tickets }, item, 'projects/' + encodeURIComponent(room.id) + '/', false);
      }
      if (action === 'enter') return openRoom(el.dataset.room);
      if (action === 'month' || action === 'status') return setFilter(action, el.dataset.value);
      if (action === 'reload') return refresh(true);
      if (action === 'back') { if (p.archive) { deliveries.close(); checklists?.close(); } p.archive = null; p.draft = null; p.loadingList = true; draw(); return refresh(true); }
      if (action === 'new') p.draft = draftFor(null);
      if (action === 'edit') {
        el.disabled = true;
        try {
          const room = await api('projects/' + encodeURIComponent(el.dataset.room) + '?includeMessages=false', undefined, p.catalog.actor);
          if (page !== p || p.draft || !el.isConnected) return;
          if (room.actor !== room.owner || !room.configuration || room.archived || room.tickets?.length) throw new Error('当前配置不可编辑。');
          p.draft = draftFor(room);
        } catch (error) {
          if (page !== p) return;
          p.error = note(error);
        }
      }
      const d = p.draft;
      if (action === 'next' && d) {
        if (!d.title.trim() || !validMonth(d.month)) p.error = '请选择有效的月度版本，并输入协作室名称。';
        else d.step = Math.min(3, d.step + 1);
      }
      if (action === 'previous' && d) d.step = Math.max(1, d.step - 1);
      if (action === 'submit' && d) return submit(p, d);
      draw();
    }

    function field(event) {
      const p = page, el = event.target;
      if (!p || !p.node.contains(el)) return;
      const d = p.draft;
      const { field, roleFor, parent } = el.dataset;
      if (!d) {
        if (event.type === 'change' && (field === 'line' || field === 'month')) setFilter(field, el.value);
        return;
      }
      if (d.saving) return;
      if (field === 'title') { d.title = el.value; return; }
      if (field === 'draft-month') { d.month = el.value; return; }
      if (event.type !== 'change') return;
      if (roleFor) d.members.set(roleFor, el.value);
      else if (field === 'member') {
        if (el.checked) d.members.set(el.value, 'member'); else d.members.delete(el.value);
      } else if (field === 'expert') {
        const expert = p.catalog.experts.find(item => item.id === el.value);
        if (!expert) return;
        if (el.checked && expert.available !== false) d.experts.set(el.value, new Set(expert.skills.filter(s => s.builtin).map(s => s.id)));
        else d.experts.delete(el.value);
      } else if (field === 'skill') {
        const skills = d.experts.get(parent);
        if (el.checked) skills.add(el.value); else skills.delete(el.value);
      } else if (field === 'asset') {
        if (el.checked) d.assets.add(el.value); else d.assets.delete(el.value);
      } else return;
      p.error = '';
      draw();
    }

    document.addEventListener('click', click);
    document.addEventListener('input', field);
    document.addEventListener('change', field);
    return { mount, leave, refresh, actor: () => page?.catalog?.actorName || page?.catalog?.actor };
  }
  Object.assign(exports, { create });
});
