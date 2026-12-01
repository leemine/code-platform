__def('js/workbench-deliverables.js', function (exports, __req) {
  const { esc } = __req('js/ui.js');
  const names = { prototype: '交互原型', design: '概要设计', checklist: '最终验收清单' };
  const rules = { final_notice_only: '整单完成后通知', partial_notice: '每笔成功时通知' };

  exports.create = function ({ api, refresh, toast }) {
    let active;
    function close() {
      active?.dialog?.remove();
      active = undefined;
    }
    function sync(room) {
      if (active && (!room || active.room !== room.id || active.actor !== room.actor ||
          !room.tickets.some(t => t.ticketId === active.id && t.artifactVersion === active.version))) close();
    }

    async function open(room, item, base, canDecide) {
      close();
      const current = { room: room.id, actor: room.actor, id: item.ticketId, version: item.artifactVersion };
      active = current;
      try {
        const doc = await api(base + 'tickets/' + encodeURIComponent(item.ticketId) + '/deliverables/' +
          encodeURIComponent(current.version), undefined, room.actor);
        if (active !== current) return;
        const body = doc.content;
        const dialog = document.createElement('dialog');
        current.dialog = dialog;
        dialog.className = 'wb-delivery';
        dialog.setAttribute('aria-label', names[body.kind]);
        dialog.dataset.testid = 'room-deliverable-preview';
        const accepted = item.accepted;
        const sign = canDecide && !accepted && item.report?.state === 'ready' && !doc.conflicts.length;
        const previous = doc.prerequisites.map(ref => {
          const source = room.tickets.find(row => row.ticketId === ref.ticketId);
          return '<li>' + esc(source?.title || ref.ticketId) + '<small>' + esc(ref.artifactVersion || ref.version) + '</small></li>';
        }).join('');
        let detail;
        if (body.kind === 'prototype') {
          detail = '<p data-step aria-live="polite"></p><button class="q" data-next>执行下一步回调</button> <button class="q" data-reset>重置</button>';
        } else if (body.kind === 'design') {
          detail = [['幂等处理',body.deduplication],['事务边界',body.transaction],['通知触发',body.notification]]
            .map(([title, value]) => '<h4>' + title + '</h4><p>' + esc(value) + '</p>').join('');
        } else {
          detail = '<ul>' + body.checks.map(check => '<li><b>' + (check.passed ? '通过' : '未通过') + ' · ' +
            esc(check.item) + '</b><p>' + esc(check.evidence) + '</p></li>').join('') + '</ul>';
        }
        dialog.innerHTML = '<header><b>' + esc(item.title) + '</b><button class="q" data-close>关闭</button></header><h3>' +
          esc(body.title) + '</h3><p>' + names[body.kind] + ' · ' + rules[body.rule] + '</p>' + detail +
          (previous ? '<h4>已签认的前置版本</h4><ul>' + previous + '</ul>' : '') +
          doc.conflicts.map(text => '<p role="alert">' + esc(text) + '</p>').join('') +
          '<footer><small>交付版本　' + esc(doc.version) + '</small>' +
          (accepted ? '<p>已签认 · ' + esc(accepted.by) + ' · ' + esc(accepted.at) + '</p>' : '') +
          (sign ? '<button class="q" data-sign>签认此交付版本</button>' : '') + '</footer>';
        document.body.append(dialog);
        dialog.addEventListener('cancel', close);
        dialog.querySelector('[data-close]').onclick = close;
        if (body.kind === 'prototype') {
          const next = dialog.querySelector('[data-next]');
          let index = 0;
          function render() {
            const step = body.steps[index - 1];
            dialog.querySelector('[data-step]').textContent = (step ? index + '/3　' + step.event +
              (step.duplicate ? ' · 重放' : '') : '等待首次回调') + '　累计 ' +
              (step?.total ?? 0).toLocaleString('zh-CN') + ' 元　已通知 ' + (step?.notices ?? 0) + ' 次';
            next.disabled = index === body.steps.length;
          }
          next.onclick = () => { index++; render(); };
          dialog.querySelector('[data-reset]').onclick = () => { index = 0; render(); };
          render();
        }
        if (sign) dialog.querySelector('[data-sign]').onclick = async event => {
          event.currentTarget.disabled = true;
          try {
            await api(base + 'accept', { ticketId: item.ticketId, version: doc.reportAt, artifactVersion: doc.version }, current.actor);
            if (active === current) close();
            await refresh();
          } catch (error) {
            if (active === current) close();
            toast(error.status === 409 ? '交付版本或验收条件已变化，请重新打开工单。' : error.message, 'warn');
            await refresh();
          }
        };
        dialog.showModal();
        if (accepted && body.kind === 'prototype' && body.rule === 'partial_notice') {
          const collection = base + 'tickets/' + encodeURIComponent(item.ticketId) + '/deliverables/' +
            encodeURIComponent(current.version) + '/supplements';
          try {
            const supplements = await api(collection, undefined, current.actor);
            if (active !== current) return;
            for (const supplement of supplements) {
              const start = document.createElement('button');
              start.className = 'q';
              start.dataset.testid = 'start-loan-supplement';
              start.textContent = '开始补充演练 · ' + supplement.title + '（' + supplement.revision + '）';
              const runs = collection + '/' + encodeURIComponent(supplement.revision) + '/runs';
              const id = crypto.randomUUID();
              start.onclick = async () => {
                start.disabled = true;
                try {
                  const run = await api(runs, { id }, current.actor);
                  if (active === current) location.assign('/api/superagent/v1/workbench/' + runs + '/' + encodeURIComponent(run.runId) + '/view');
                } catch (error) {
                  start.disabled = false;
                  toast('创建演练失败：' + error.message, 'warn');
                }
              };
              dialog.querySelector('footer').append(start);
            }
          } catch (error) {
            if (active === current) toast('读取补充交付失败：' + error.message, 'warn');
          }
        }
      } catch (error) {
        if (active === current) { close(); toast('读取交付版本失败：' + error.message, 'warn'); }
      }
    }
    window.addEventListener('hashchange', close);
    return { open, close, sync, names };
  };
});
