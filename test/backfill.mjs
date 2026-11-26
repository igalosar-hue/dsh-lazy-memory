/**
 * Legacy space backfill: the migration that makes one workspace see its own
 * history, and the directory resolution that feeds it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planBackfill, applyBackfill, isLegacySpace } from '../lib/backfill.js'
import { spaceIdFor, workspaceSpaceFor, visibleInSpace, sessionDirectoryOf } from '../lib/nodes.js'
import { Store } from '../lib/store.js'

/** In-memory storage unit, matching the shape `Store.fromUnit` expects. */
function fakeUnit(initial = {}) {
  const clone = value => (value === null || value === undefined ? null : JSON.parse(JSON.stringify(value)))
  const tables = { blocks: {}, memories: {}, nodes: {}, trace_failures: {}, ...clone(initial.tables ?? {}) }
  let global = clone(initial.global ?? null)
  return {
    tables,
    globalValue: () => global,
    async loadAll() { return { tables: clone(tables), global: clone(global) } },
    async putRecord(table, key, value) {
      tables[table] = tables[table] ?? {}
      tables[table][key] = clone(value)
    },
    async deleteRecord(table, key) { if (tables[table] !== undefined) delete tables[table][key] },
    async deleteRecords(table, keys) { for (const key of keys) await this.deleteRecord(table, key) },
    async setGlobal(value) { global = clone(value) },
    async close() {},
  }
}

/** Open a throwaway store over the in-memory unit. */
async function openStore() {
  return Store.fromUnit(fakeUnit(), { label: 'test' }, () => {})
}

const node = (over) => ({
  id: 'n00001',
  sessionId: 's1',
  spaceId: 'session:s1',
  scope: 'session',
  tier: 'short',
  state: 'active',
  body: 'body',
  ...over,
})

test('isLegacySpace only matches the session: prefix', () => {
  assert.equal(isLegacySpace('session:s1'), true)
  assert.equal(isLegacySpace('ws:d:/work'), false)
  assert.equal(isLegacySpace('home:main'), false)
  assert.equal(isLegacySpace(''), false)
  assert.equal(isLegacySpace(undefined), false)
})

test('workspaceSpaceFor normalizes separators, trailing slash, and case', () => {
  assert.equal(workspaceSpaceFor('D:\\Work\\App\\'), 'ws:d:/work/app')
  assert.equal(workspaceSpaceFor('d:/work/app'), 'ws:d:/work/app')
  assert.equal(workspaceSpaceFor('  '), '')
  assert.equal(workspaceSpaceFor(undefined), '')
})

test('spaceIdFor and the backfill agree on the same folder space id', () => {
  const dir = 'D:\\Work\\App'
  const fromSpace = spaceIdFor({ id: 's1' }, {}, () => dir)
  assert.equal(fromSpace, workspaceSpaceFor(dir))
})

test('backfill re-homes a legacy node into its session folder', () => {
  const plan = planBackfill([node({})], () => 'D:\\Work\\App')
  assert.equal(plan.moves.length, 1)
  assert.equal(plan.moves[0].to, 'ws:d:/work/app')
  assert.equal(plan.spaces, 1)
})

test('backfill does not merge sessions from different folders', () => {
  const nodes = [
    node({ id: 'n1', sessionId: 'a', spaceId: 'session:a' }),
    node({ id: 'n2', sessionId: 'b', spaceId: 'session:b' }),
  ]
  const plan = planBackfill(nodes, id => (id === 'a' ? 'D:\\One' : 'D:\\Two'))
  assert.equal(plan.moves.length, 2)
  assert.equal(plan.spaces, 2)
  assert.notEqual(plan.moves[0].to, plan.moves[1].to)
})

test('backfill groups sessions that share a folder into one space', () => {
  const nodes = [
    node({ id: 'n1', sessionId: 'a', spaceId: 'session:a' }),
    node({ id: 'n2', sessionId: 'b', spaceId: 'session:b' }),
  ]
  const plan = planBackfill(nodes, () => 'D:\\Same')
  assert.equal(plan.moves.length, 2)
  assert.equal(plan.spaces, 1)
})

test('backfill leaves a session with no known directory alone', () => {
  const plan = planBackfill([node({})], () => '')
  assert.equal(plan.moves.length, 0)
  assert.equal(plan.skipped, 1)
})

test('backfill never touches permanent, workspace, or already-migrated nodes', () => {
  const nodes = [
    node({ id: 'n1', scope: 'permanent' }),
    node({ id: 'n2', spaceId: 'ws:d:/work/app' }),
    node({ id: 'n3', spaceId: '' }),
  ]
  const plan = planBackfill(nodes, () => 'D:\\Work\\App')
  assert.equal(plan.moves.length, 0)
  assert.equal(plan.skipped, 0)
})

test('backfill tolerates a throwing directory reader', () => {
  const plan = planBackfill([node({})], () => { throw new Error('boom') })
  assert.equal(plan.moves.length, 0)
  assert.equal(plan.skipped, 1)
})

test('after backfill a sibling session in the same folder sees the node', () => {
  const dir = 'D:\\Work\\App'
  const space = workspaceSpaceFor(dir)
  const before = node({})
  assert.equal(visibleInSpace(before, space, 'other'), false)
  const plan = planBackfill([before], () => dir)
  const after = { ...before, spaceId: plan.moves[0].to }
  assert.equal(visibleInSpace(after, space, 'other'), true)
})

test('applyBackfill writes the planned space and skips stale plans', async () => {
  const store = await openStore()
  await store.putNode(node({ id: 'n00001' }))
  await store.putNode(node({ id: 'n00002' }))
  const plan = planBackfill(store.listNodes(), () => 'D:\\Work\\App')
  assert.equal(plan.moves.length, 2)
  // Simulate a concurrent re-home between planning and applying.
  await store.putNode({ ...store.nodes.get('n00002'), spaceId: 'ws:d:/elsewhere' })
  const applied = await applyBackfill(store, plan.moves)
  assert.equal(applied.moved, 1)
  assert.equal(store.nodes.get('n00001').spaceId, 'ws:d:/work/app')
  assert.equal(store.nodes.get('n00002').spaceId, 'ws:d:/elsewhere')
})

test('sessionDirectoryOf prefers the workingDirectory service', () => {
  const ctx = { get: () => ({ get: () => 'D:\\From\\Service' }) }
  assert.equal(sessionDirectoryOf(ctx, { id: 's1' }), 'D:\\From\\Service')
})

test('sessionDirectoryOf falls back to every stored shape', () => {
  const ctx = { get: () => undefined }
  assert.equal(sessionDirectoryOf(ctx, { header: { cwd: 'D:\\Header' } }), 'D:\\Header')
  assert.equal(sessionDirectoryOf(ctx, { meta: { cwd: 'D:\\Meta' } }), 'D:\\Meta')
  assert.equal(sessionDirectoryOf(ctx, { surface: { cwd: 'D:\\Surface' } }), 'D:\\Surface')
  assert.equal(sessionDirectoryOf(ctx, { cwd: 'D:\\Plain' }), 'D:\\Plain')
})

test('sessionDirectoryOf survives a throwing or absent service', () => {
  const throwing = { get: () => { throw new Error('disposed') } }
  assert.equal(sessionDirectoryOf({ get: () => throwing }, { meta: { cwd: 'D:\\Kept' } }), 'D:\\Kept')
  assert.equal(sessionDirectoryOf({ get: () => undefined }, {}), '')
  assert.equal(sessionDirectoryOf({}, { meta: { cwd: 'D:\\NoCtx' } }), 'D:\\NoCtx')
})

test('sessionDirectoryOf ignores an empty service answer', () => {
  const ctx = { get: () => ({ get: () => '' }) }
  assert.equal(sessionDirectoryOf(ctx, { meta: { cwd: 'D:\\Fallback' } }), 'D:\\Fallback')
})

test('a session with no directory writes to a private space', () => {
  const ctx = { get: () => undefined }
  const session = { id: 's1' }
  assert.equal(spaceIdFor(session, {}, s => sessionDirectoryOf(ctx, s)), 'session:s1')
})

test('backfill is idempotent: a second run has nothing to move', async () => {
  const store = await openStore()
  await store.putNode(node({ id: 'n00001' }))
  const first = planBackfill(store.listNodes(), () => 'D:\\Work\\App')
  await applyBackfill(store, first.moves)
  const second = planBackfill(store.listNodes(), () => 'D:\\Work\\App')
  assert.equal(second.moves.length, 0)
})
