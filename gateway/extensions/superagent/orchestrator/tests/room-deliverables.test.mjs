import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../dist/sqlite.js'
import { WorkbenchRooms } from '../dist/workbench-rooms.js'

for (const conflict of [false, true]) test('signed loan versions, replay and ACL; divergent rules=' + conflict, () => {
  const store = new Store(':memory:')
  const rooms = new WorkbenchRooms(store, code => { throw new Error(code) })
  const rule = 'final_notice_only'
  const room = { month:'2027-01',productLineId:'pl-credit',id: 'monthly', owner: 'owner', project: 'credit', configurationVersion: 'configuration',
    pmPlanVersion: 'plan', configuration: { assets: [{assetId: 'UC-LCP-037'}] }, decision: {choice: rule},
    members: [{id:'business',role:'decider'}, {id:'reader',role:'member'}],
    tickets: [['102','w-proto',[]],['103','w-architect',[]],['104','w-review',['102','103']]]
      .map(([ticketId,expertId,dependencies]) => ({ticketId,expertId,dependencies,topicId:'topic-'+ticketId,title:'WB-'+ticketId})) }
  const call = (method, args = {}, actor = 'business') => store.atomic(() => rooms.dispatch('workbench_room'+method,
    {room_id:room.id,project_scope:room.project,...args}, actor, ['owner','business','reader'], () => assert.fail()))
  const source = id => ({owner:'owner',projectId:'credit',topicId:'topic-'+id,sessionId:'session-'+id})
  const record = (id, at, body, state='ready') => {
    store.put('ticket',id,{id,undelivered:[],assignments:[{report:{at,state,summary:'Worker summary'}}]})
    rooms.deliveries.save(id,source(id),at,body,'turn-'+at)
    return store.get('room-deliverable-head',id)
  }
  const sign = (id, at, version, actor) => call('_accept',{ticket_id:id,version:at,artifact_version:version},actor)
  const read = (id, version, actor) => call('_deliverable',{ticket_id:id,version},actor)
  const proto = {kind:'prototype',rule,title:'回调',steps:['A','A','B'].map((party,i) =>
    ({party,event:['A 首次','A 重放','B 首次'][i],total:i===2?120000:60000,duplicate:i===1,notices:i===2?1:0}))}
  const design = {kind:'design',rule:conflict?'partial_notice':rule,title:'概要设计',
    deduplication:'partner_id + callback_id unique',transaction:'累计放款与事务发件箱一起提交',
    notification:conflict?'每笔成功发送一次':'整单完成时发送一次'}
  const checklist = {kind:'checklist',rule,title:'验收',checks:[{item:'通知次数',passed:true,evidence:'已检查'}]}
  try {
    store.put('workbench-room',room.id,room)
    for (const t of room.tickets) store.put('workbench-ticket-room',t.ticketId,room.id)
    assert.equal(record('102','r0',{}),'')
    assert.throws(() => sign('102','r0',undefined),/STALE_INTERACTION/)
    rooms.deliveries.save('102',{...source('102'),topicId:'wrong'},'r0',proto,'untrusted')
    assert.equal(store.get('room-deliverable-head','102'),'')
    const p0=record('102','r1',proto), p=record('102','r2',proto)
    assert.notEqual(p0,p)
    assert.throws(() => read('102',p0),/NOT_FOUND/)
    assert.throws(() => sign('102','r2',p0),/STALE_INTERACTION/)
    assert.throws(() => read('102',p,'reader'),/NOT_FOUND/)
    assert.equal(read('102',p,'owner').sessionId,'session-102')
    assert.equal(read('102',p).sessionId,undefined)
    assert.throws(() => sign('102','r2',p,'reader'),/FORBIDDEN/)
    store.put('operation','follow',{ticketId:'102',kind:'deliver',state:'claimed'})
    assert.throws(() => sign('102','r2',p),/STALE_INTERACTION/)
    store.put('operation','follow',{ticketId:'102',kind:'deliver',state:'done'})
    sign('102','r2',p)
    assert.equal(read('102',p,'reader').version,p)
    assert.equal(rooms.canDispatch('104'),false)
    const valid=store.get('workbench-room',room.id)
    const malformed=structuredClone(valid)
    malformed.tickets[2].dependencies=['102']
    store.put('workbench-room',room.id,malformed)
    assert.equal(rooms.canDispatch('104'),false)
    store.put('workbench-room',room.id,valid)
    const d=record('103','r3',design)
    sign('103','r3',d)
    assert.equal(rooms.canDispatch('104'),true)
    const c=record('104','r4',checklist)
    assert.deepEqual(read('104',c).prerequisites.map(ref=>ref.artifactVersion),[p,d])
    if (conflict) {
      assert.match(read('104',c).conflicts.join(' '),/口径不一致/)
      assert.throws(() => sign('104','r4',c),/DELIVERABLE_CONFLICT/)
      assert.deepEqual(call('_archives'),[])
    } else {
      const archived=sign('104','r4',c).archived
      assert.equal(archived.by,'business')
      assert.deepEqual(sign('104','r4',c).archived,archived)
      assert.deepEqual(call('_archives',{},'reader')[0].sections.map(s=>s.artifactVersion),[p,d,c])
      const index=call('s',{month:'2027-01',productLineId:'pl-credit',status:'archived'},'reader')
      assert.deepEqual(index[0].archive.sections.map(section=>section.artifactVersion),[p,d,c])
      record('102','later', {...proto,title:'later'})
      assert.equal(read('102',p,'reader').reportAt,'r2')
      const saved=store.get('workbench-room',room.id)
      saved.members=saved.members.filter(m=>m.id!=='reader')
      store.put('workbench-room',saved.id,saved)
      assert.throws(()=>read('102',p,'reader'),/NOT_FOUND/)
    }
  } finally {store.db.close()}
})
