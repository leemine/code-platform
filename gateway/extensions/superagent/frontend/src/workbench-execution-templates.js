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
        (config.team ? option('team','Native Team') : '');
      body.innerHTML = field('templateTitle','模板名称','',160) + field('inputs','输入名称，每行一项','',1931) +
        field('steps','执行步骤，每行一步','',7211) + select('executor','执行者',modes) +
        select('reviewerRole','验收角色', option('owner','群主') + option('decider','指定群内验收人')) +
        btn('define_template','保存本群模板',asset) + btn('back','返回');
    }
    function definition(checklistVersion) {
      const mode = get('executor');
      const lines = name => get(name).split('\n').map(line => line.trim()).filter(Boolean);
      return { definition:{ checklistVersion, title:get('templateTitle'), inputs:lines('inputs'), steps:lines('steps'),
        execution:mode === 'team' ? {mode:'team'} : mode === 'code' ? {mode:'code'} : {mode:'code',expertId:mode.slice(7)},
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
        '<ol>' + item.steps.map(x => '<li>' + esc(x) + '</li>').join('') + '</ol><h4>验收项</h4><ul>' +
        item.checks.map(x => '<li>' + esc(x.action) + ' → ' + esc(x.expected) + '</li>').join('') +
        '</ul>' + btn('confirm_template','确认新建工单',template.id) + btn('template-fill','重新填写',template.id);
    }
    return { editor, definition, fill, preview, confirmed:() => launch };
  }
  exports.forms = forms;
});
