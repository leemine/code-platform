import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../dist/sqlite.js'
import { WorkbenchRooms } from '../dist/workbench-rooms.js'

test('monthly rooms publish only acknowledged configurations and survive retry, isolation and revocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-monthly-'))
  const db = join(dir, 'rooms.sqlite')
  const config = { members: [{ id: 'bob', role: 'decider' }], experts: [], assets: [] }
  let store, rooms
  function open() {
    store = new Store(db)
    rooms = new WorkbenchRooms(store, code => { throw new Error(code) })
  }
  function call(method, payload, user = 'alice', project = 'project-a') {
    return store.atomic(() => rooms.dispatch('workbench_room' + method, { project_scope: project, ...payload },
      user, ['alice', 'bob', 'carol'], () => { throw Error('unexpected ticket') }))
  }
  const base = { operation_id: randomUUID(), title: '联合贷联调', productLineId: 'pl-credit',
    month: '2027-01', configuration: config }
  const receipt = room => ({ roomId: room.id, ownerId: room.owner, projectId: room.project,
    configurationVersion: room.configurationVersion, environmentId: 'env-one', digest: 'sha256-demo' })
  try {
    open()
    const { room } = call('_reserve', base)
    assert.equal(call('s', {}).length, 0)
    assert.throws(() => call('', { room_id: room.id }, 'bob'), /NOT_FOUND/)
    assert.throws(() => call('_create', { operation_id: base.operation_id, title: base.title }), /CONFLICT/)
    assert.throws(() => call('_reserve', { ...base, title: '另一个房间' }), /CONFLICT/)
    assert.throws(() => call('_reserve', { ...base, configuration: {
      ...config, members: [{ id: 'stranger', role: 'member' }] } }), /BAD_REQUEST/)
    const apply = { operation_id: base.operation_id, room_id: room.id, receipt: receipt(room) }
    assert.throws(() => call('_apply', { ...apply, receipt: { ...apply.receipt, ownerId: 'bob' } }), /CONFLICT/)
    assert.deepEqual(call('s', {}), [])
    store.db.close()
    open()
    assert.equal(call('_reserve', base).room.id, room.id)
    call('_apply', apply)
    assert.equal(call('_reserve', base).completed, true)
    assert.equal(call('_apply', apply).id, room.id)
    assert.equal(call('', { room_id: room.id }, 'bob').configurationVersion, room.configurationVersion)
    assert.equal(call('s', { productLineId: 'pl-credit', month: '2027-01', status: 'active' }, 'bob').length, 1)
    assert.equal(call('s', { month: '2027-02' }, 'bob').length, 0)
    assert.equal(call('s', { status: 'archived' }, 'alice').length, 0)
    assert.equal(call('s', {}, 'carol').length, 0)
    assert.equal(call('s', {}, 'bob', 'project-b').length, 0)
    assert.throws(() => call('_runtime', { room_id: room.id }, 'bob'), /FORBIDDEN/)

    const edit = { room_id: room.id, operation_id: randomUUID(), expected_version: room.configurationVersion,
      configuration: { ...config, members: [{ id: 'bob', role: 'member' }, { id: 'carol', role: 'member' }] } }
    const staged = call('_reserve', edit).room
    call('_members', { room_id: room.id, member: { id: 'bob' } })
    assert.throws(() => call('_apply', { operation_id: edit.operation_id, room_id: room.id,
      receipt: receipt(staged) }), /CONFLICT/)
    assert.equal(call('s', {}, 'bob').length, 0)
    assert.equal(call('s', {}, 'carol').length, 0)
    const refreshed = call('', { room_id: room.id })
    assert.deepEqual(refreshed.configuration.members, [])
    const newEdit = { ...edit, operation_id: randomUUID(), expected_version: refreshed.editVersion,
      configuration: { ...config, members: [{ id: 'carol', role: 'member' }] } }
    const change = call('_reserve', newEdit).room
    call('_apply', { operation_id: newEdit.operation_id, room_id: room.id, receipt: receipt(change) })
    assert.equal(call('s', {}, 'carol').length, 1)
    assert.equal(call('s', {}, 'bob').length, 0)
    const second = { ...base, operation_id: randomUUID() }
    const other = call('_reserve', second).room
    call('_apply', { operation_id: second.operation_id, room_id: other.id, receipt: receipt(other) })
    assert.notEqual(room.id, other.id)
    assert.equal(call('s', { month: '2027-01' }).length, 2)
    const legacy = call('_create', { operation_id: randomUUID(), title: '旧协作室' })
    assert.equal(call('', { room_id: legacy.id }).title, '旧协作室')
    assert.equal(call('s', { productLineId: 'pl-credit' }).length, 2)
  } finally {
    store?.db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
