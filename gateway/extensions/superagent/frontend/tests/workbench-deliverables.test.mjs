import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'

const web = new URL('../../../../../jiuwenswarm/channels/web/frontend/package.json', import.meta.url)
const { JSDOM } = createRequire(web)('jsdom')
const script = await readFile(new URL('../src/workbench-deliverables.js', import.meta.url),'utf8')

test('preview replays worker steps, signs the opened version and closes on loss of access', async () => {
  const {window} = new JSDOM('',{runScripts:'outside-only'})
  try {
    let create
    window.__def = (_, define) => {
      const exports = {}
      define(exports,() => ({esc: value => String(value).replaceAll('<','&lt;')}))
      create = exports.create
    }
    window.HTMLDialogElement.prototype.showModal = function() { this.open=true }
    window.eval(script)
    const responses=[]
    const item = { ticketId:'102', title:'WB-102 原型', artifactVersion:'pin', report:{state:'ready',at:'r1'} }
    const room={id:'room',actor:'business',tickets:[item]}
    const doc = {content:{kind:'prototype',title:'<script>unsafe</script>',rule:'final_notice_only',
      steps:[{event:'A 首次',total:60000,notices:0},{event:'A 重放',total:60000,notices:0,duplicate:true},
        {event:'B 首次',total:120000,notices:1}]},version:'pin',reportAt:'r1',prerequisites:[],conflicts:[]}
    const delivery = create({api:async (path,data,actor) => { responses.push([path,data,actor]); return doc },
      refresh:async()=>{},toast:assert.fail})
    await delivery.open(room,item,'base/',true)
    const dialog=window.document.querySelector('dialog')
    assert.equal(dialog.querySelector('script'),null)
    for (const [total,notices] of [['60,000',0],['60,000',0],['120,000',1]]) {
      dialog.querySelector('[data-next]').click()
      assert.ok(dialog.querySelector('[data-step]').textContent.includes(total+' 元　已通知 '+notices+' 次'))
    }
    assert.equal(dialog.querySelector('[data-next]').disabled,true)
    dialog.querySelector('[data-reset]').click()
    assert.match(dialog.querySelector('[data-step]').textContent,/等待首次回调/)
    item.report.at='r2'
    await dialog.querySelector('[data-sign]').onclick({currentTarget:dialog.querySelector('[data-sign]')})
    assert.deepEqual(JSON.parse(JSON.stringify(responses[1])),['base/accept',{ticketId:'102',version:'r1',artifactVersion:'pin'},'business'])
    await delivery.open(room,item,'base/',false)
    assert.equal(window.document.querySelector('[data-sign]'),null)
    delivery.sync({...room,tickets:[]})
    assert.equal(window.document.querySelector('dialog'),null)
  } finally {window.close()}
})
