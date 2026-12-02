__def('js/workbench-execution-templates.js', function (exports, __req) {
  'use strict';
  const { esc } = __req('js/ui.js');
  function forms({ room, body, btn, field, get, options, messageId, call, current }) {
    let launch;
    const option = (id, label) => '<option value="' + esc(id) + '">' + esc(label) + '</option>';
    const select = (name, label, items) => '<label>' + label + '<select name="' + name + '">' + items + '</select></label>';
    function editor(asset) {
      const config = options();
      const experts = room.configuration?.experts?.filter(e => e.skills?.length) || config.experts.filter(e => e.executable);
      const modes = option('code','单 Agent') + experts.map(e => option('expert/' + e.id,e.name || e.id)).join('') +
        ((config.team || room.nativeTeamEnabled) ? option('team','Native Team') : '') +
        (room.nativeTeamEnabled ? option('staged','Native Team · 分步派工') : '');
      body.innerHTML = field('templateTitle','模板名称','',160) + field('inputs','输入名称，每行一项','',1931) +
        field('steps','执行步骤，每行一步','',7211) + select('executor','执行者',modes) +
        select('reviewerRole','验收角色', option('owner','群主') + option('decider','指定群内验收人')) +
        '<section data-step-editor hidden><p>按顺序执行。前置步骤的已验收报告会交给当前执行人。</p><div data-step-rows></div>' +
        btn('add-step','添加步骤') + '</section>' + btn('define_template','保存本群模板',asset) + btn('back','返回');
      const selector = body.querySelector('[name="executor"]');
      if (selector) selector.onchange = () => {
        const staged = selector.value === 'staged';
        body.querySelector('[data-step-editor]').hidden = !staged;
        body.querySelector('[name="steps"]').closest('label').hidden = staged;
        if (staged && !body.querySelector('[data-step-row]')) addStep();
      };
    }
    function addStep() {
      const n = body.querySelectorAll('[data-step-row]').length + 1;
      if (n > 12) throw Error('每个模板最多 12 步');
      body.querySelector('[data-step-rows]').insertAdjacentHTML('beforeend','<fieldset data-step-row><legend>步骤 ' + n +
        '</legend>' + field('instruction'+n,'执行内容','',600) + field('assignee'+n,'执行成员 ID','',64) +
        '<label>引用前置步骤（序号，以逗号分隔，可留空）<input name="depends'+n+'"></label>' +
        '<label><input type="checkbox" name="review'+n+'">需要指定验收人通过</label></fieldset>');
    }
    function definition(checklistVersion) {
      const mode = get('executor');
      const lines = name => get(name).split('\n').map(line => line.trim()).filter(Boolean);
      let steps = lines('steps');
      if (mode === 'staged') steps = Array.from(body.querySelectorAll('[data-step-row]'), (_,i) => {
        const n=i+1, instruction=get('instruction'+n), assignee=get('assignee'+n);
        const dependsOn=get('depends'+n).split(/[,，]/).map(v=>v.trim()).filter(Boolean).map(Number);
        if (!instruction || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(assignee)) throw Error('请填齐步骤内容和有效的执行成员 ID');
        if (new Set(dependsOn).size !== dependsOn.length || dependsOn.some(v=>!Number.isInteger(v)||v<1||v>=n)) throw Error('前置步骤须为已列出的较早步骤');
        return {instruction,assignee,dependsOn,requiresReview:body.querySelector('[name="review'+n+'"]').checked};
      });
      return { definition:{ checklistVersion, title:get('templateTitle'), inputs:lines('inputs'), steps,
        execution:(mode === 'team' || mode === 'staged') ? {mode:'team'} : mode === 'code' ? {mode:'code'} : {mode:'code',expertId:mode.slice(7)},
        reviewerRole:get('reviewerRole') } };
    }
    function fill(template) {
      const spec = template.definition;
      const reviewers = spec.reviewerRole === 'owner' ? [{id:room.owner}] : room.members.filter(m => m.role === 'decider');
      launch = {version:template.id, command:messageId()};
      body.innerHTML = '<h4>' + esc(spec.title) + '</h4>' + spec.inputs.map((name,i) =>
        field('input' + i,esc(name))).join('') + select('reviewer','验收人',reviewers.map(m =>
          option(m.id,m.name || m.id)).join('')) + (reviewers.length ? btn('template-preview','预览工单',template.id) :
          '<p>请先在协作室指定验收人。</p>') + btn('back','返回');
    }
    async function preview(template) {
      const values = template.definition.inputs.map((_,i) => get('input' + i));
      if (values.some(v => !v)) throw Error('请填齐模板输入');
      const data = {...launch, values, reviewer:get('reviewer')};
      const item = await call('preview_template',data);
      if (!current()) return;
      launch = {...data, confirmation:item.confirmation};
      const id = item.execution.expertId;
      const name = id && __req('js/workbench-experts.js').displayName(room, options().experts, id);
      body.innerHTML = '<h4>' + esc(item.title) + '</h4><p>' +
        (name ? '执行专家：' + esc(name) : '执行者：' + (item.execution.mode === 'team' ? 'Native Team' : '单 Agent')) +
        ' · 验收人：' + esc(item.reviewer) + '</p>' + item.inputs.map(x => '<p>' + esc(x.label) + '：' + esc(x.value) + '</p>').join('') +
        '<ol>' + item.steps.map(x => '<li>' + (typeof x === 'string' ? esc(x) : esc(x.instruction) + ' · ' +
          esc(x.assignee) + (x.dependsOn.length ? ' · 引用步骤 ' + esc(x.dependsOn.join('、')) : '') +
          (x.requiresReview ? ' · 由 ' + esc(item.reviewer) + ' 验收' : ' · 核对成员交付后继续')) + '</li>').join('') + '</ol><h4>验收项</h4><ul>' +
        item.checks.map(x => '<li>' + esc(x.action) + ' → ' + esc(x.expected) + '</li>').join('') +
        '</ul>' + btn('confirm_template','确认新建工单',template.id) + btn('template-fill','重新填写',template.id);
    }
    return { editor, addStep, definition, fill, preview, confirmed:() => launch };
  }
  exports.forms = forms;
});
