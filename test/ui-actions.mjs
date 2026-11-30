/**
 * Unit tests for interactive Maintenance actions and their HTTP route.
 * Run with: node test/ui-actions.mjs
 */
import assert from 'node:assert/strict'
import { applyUIAction, UI_ACTIONS } from '../lib/ui-actions.js'
import { registerUIRoutes } from '../lib/ui-routes.js'
import { visibleInSpace } from '../lib/nodes.js'

let passed = 0
async function test(label, body) {
  try {
    await body()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}`)
    console.error(error)
    process.exitCode = 1
  }
}

/** Minimal in-memory store implementing the methods ui-actions uses. */
function mockStore() {
  const nodes = new Map([
    ['n1', { id: 'n1', body: 'own', spaceId: 'ws:/work/a', sessionId: 's1', pinned: false }],
    ['n2', { id: 'n2', body: 'other', spaceId: 'ws:b', sessionId: 's2', pinned: false }],
    ['g1', { id: 'g1', body: 'global', scope: 'permanent', pinned: false }],
  ])
  const blocks = new Map([
    ['b1', { id: 'b1', text: 'block text', sessionId: 's1', state: 'active' }],
    ['b2', { id: 'b2', text: 'foreign', sessionId: 's2', state: 'active' }],
  ])
  const memories = new Map()
  let nextMemory = 1
  return {
    nodes, blocks, memories,
    global: {},
    listNodes: () => [...nodes.values()],
    persistGlobal: async () => {},
    getNode: id => nodes.get(id),
    getBlock: id => blocks.get(id),
    getMemory: id => memories.get(id),
    findMemoryBySource: id => [...memories.values()].find(m => m.sourceBlock === id),
    putNode: async node => { nodes.set(node.id, node); return node },
    setNodeTier: async (id, tier, extra = {}) => {
      const node = nodes.get(id)
      if (!node) return undefined
      const next = { ...node, ...extra, tier }
      nodes.set(id, next)
      return next
    },
    setBlockState: async (id, state, extra) => {
      const block = blocks.get(id)
      if (!block) return undefined
      const next = { ...block, state, ...extra }
      blocks.set(id, next)
      return next
    },
    addMemory: async input => {
      const id = `m${nextMemory++}`
      const memory = { id, text: input.text, sourceBlock: input.sourceBlock ?? '' }
      memories.set(id, memory)
      return memory
    },
    deleteNode: async id => nodes.delete(id),
    deleteMemory: async id => memories.delete(id),
    deleteBlock: async id => blocks.delete(id),
  }
}

await test('action whitelist is stable', () => {
  assert.deepEqual([...UI_ACTIONS], [
    'pin', 'unpin', 'swap', 'promote', 'forget', 'globalize', 'localize',
    'retireSession', 'unretireSession', 'deleteSessionNodes', 'archiveSessionNodes',
    'deleteMissingOwnerNodes', 'deleteOwnerNodesAllSpaces', 'archiveOwnerNodesAllSpaces',
  ])
})

await test('retire/unretire session flags owners that have memory', async () => {
  const store = mockStore()
  let result = await applyUIAction({ store, action: 'retireSession', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(result.ok, true)
  assert.equal(store.global.retiredSessions.s2 > 0, true)
  result = await applyUIAction({ store, action: 'unretireSession', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(result.ok, true)
  assert.equal(store.global.retiredSessions.s2, undefined)
  // A session with no nodes cannot create a stray marker.
  await assert.rejects(
    () => applyUIAction({ store, action: 'retireSession', id: 'ghost', spaceId: 'ws:/work/a', sessionId: 's1' }),
    /has no memory/,
  )
})

await test('pin/unpin toggles only visible nodes', async () => {
  const store = mockStore()
  const result = await applyUIAction({ store, action: 'pin', id: 'n1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(result.ok, true)
  assert.equal(store.getNode('n1').pinned, true)
  await applyUIAction({ store, action: 'unpin', id: 'n1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(store.getNode('n1').pinned, false)
  // Global nodes are visible in every space.
  await applyUIAction({ store, action: 'pin', id: 'g1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(store.getNode('g1').pinned, true)
  // A node from another space is refused.
  await assert.rejects(() => applyUIAction({
    store, action: 'pin', id: 'n2', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /out-of-scope/)
})

await test('swap and promote stay within the session', async () => {
  const store = mockStore()
  const swapped = await applyUIAction({ store, action: 'swap', id: 'b1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.match(swapped.text, /parked/)
  assert.equal(store.getBlock('b1').state, 'parked')
  await assert.rejects(() => applyUIAction({
    store, action: 'swap', id: 'b2', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /another session/)

  const promoted = await applyUIAction({ store, action: 'promote', id: 'b1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.match(promoted.text, /Promoted/)
  assert.equal(store.memories.size, 1)
  assert.equal(store.getBlock('b1').state, 'promoted')
  const again = await applyUIAction({ store, action: 'promote', id: 'b1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.match(again.text, /Already promoted/)
  assert.equal(store.memories.size, 1)
})

await test('forget validates kind and scope before deleting', async () => {
  const store = mockStore()
  await applyUIAction({ store, action: 'forget', id: 'n1', kind: 'node', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(store.getNode('n1'), undefined)
  await assert.rejects(() => applyUIAction({
    store, action: 'forget', id: 'n2', kind: 'node', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /out-of-scope/)
  await assert.rejects(() => applyUIAction({
    store, action: 'forget', id: 'n1', kind: 'block', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /unknown block/)
  await assert.rejects(() => applyUIAction({
    store, action: 'forget', id: 'b1', kind: 'unknown', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /unknown forget kind/)
})

await test('globalize/localize toggles scope reversibly and honors visibility', async () => {
  const store = mockStore()
  const before = store.getNode('n1')
  const globalized = await applyUIAction({ store, action: 'globalize', id: 'n1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(globalized.ok, true)
  assert.equal(store.getNode('n1').scope, 'permanent')
  assert.match(globalized.text, /every session and workspace/)
  assert.match(globalized.text, /session s1/)
  // Provenance is preserved, so localizing returns the node to its original space.
  assert.equal(store.getNode('n1').spaceId, before.spaceId)
  assert.equal(store.getNode('n1').sessionId, before.sessionId)
  const localized = await applyUIAction({ store, action: 'localize', id: 'n1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(localized.ok, true)
  assert.equal(store.getNode('n1').scope, 'session')
  assert.match(localized.text, /only to this session/)
  // "Session-scoped" must actually mean private: in a folder space a
  // session-scoped node is readable by every session in the folder, so
  // localize has to move it into the private space as well.
  assert.equal(store.getNode('n1').spaceId, 'session:s1')
  assert(visibleInSpace(store.getNode('n1'), 'ws:/work/a', 's1'), 'the owner still sees it')
  assert(!visibleInSpace(store.getNode('n1'), 'ws:/work/a', 's2'), 'a neighbour in the same folder does not')
  // A node from another space cannot be made global from here.
  await assert.rejects(() => applyUIAction({
    store, action: 'globalize', id: 'n2', spaceId: 'ws:/work/a', sessionId: 's1',
  }), /out-of-scope/)
  // Global nodes can still be localized after being made global elsewhere.
  await applyUIAction({ store, action: 'localize', id: 'g1', spaceId: 'ws:/work/a', sessionId: 's1' })
  assert.equal(store.getNode('g1').scope, 'session')
})

await test('batch delete/archive touch only visible, unpinned nodes of one owner', async () => {
  const store = mockStore()
  // Add a pinned node and a global node owned by s1, plus a s2 node in the same space.
  store.putNode({ id: 'n3', body: 'pinned', spaceId: 'ws:/work/a', sessionId: 's1', pinned: true })
  store.putNode({ id: 'n4', body: 'global', scope: 'permanent', sessionId: 's1', pinned: false })

  // Archive is the non-destructive option: bodies/tiers change, ids stay.
  const archived = await applyUIAction({
    store, action: 'archiveSessionNodes', id: 's1', spaceId: 'ws:/work/a', sessionId: 's1',
  })
  assert.equal(archived.ok, true)
  // n1 is the only visible, unpinned, session-scoped s1 node (n3 pinned, n4 global).
  assert.equal(archived.changed, 1)
  assert.equal(archived.skipped, 2)
  assert.equal(store.getNode('n1').tier, 'archived')
  assert.equal(store.getNode('n1').state, 'archived')
  assert.equal(store.getNode('n3').tier, undefined, 'pinned node was archived')
  assert.equal(store.getNode('n4').tier, undefined, 'global node was archived')
  assert(store.getNode('n2') !== undefined, 'another session node was touched')
  assert.match(archived.text, /skipped 2 pinned\/global/)

  // Delete is immediate and irreversible: the eligible node disappears.
  const deleted = await applyUIAction({
    store, action: 'deleteSessionNodes', id: 's1', spaceId: 'ws:/work/a', sessionId: 's1',
  })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.changed, 1)
  assert.equal(store.getNode('n1'), undefined)
  assert(store.getNode('n3') !== undefined, 'pinned node was deleted')
  assert(store.getNode('n4') !== undefined, 'global node was deleted')
  assert(store.getNode('n2') !== undefined, 'another session node was deleted')

  // An unknown owner and an out-of-scope owner cannot be swept.
  await assert.rejects(
    () => applyUIAction({ store, action: 'deleteSessionNodes', id: 'ghost', spaceId: 'ws:/work/a', sessionId: 's1' }),
    /no memory visible from this session's space/,
  )
  await assert.rejects(
    () => applyUIAction({ store, action: 'deleteSessionNodes', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1' }),
    /no memory visible from this session's space/,
  )
})

await test('owner all-spaces archive/delete reaches other spaces, skipping pinned/global', async () => {
  const store = mockStore()
  // s2 owns n2 in a foreign space (ws:b), plus a pinned and a global node there.
  store.nodes.set('n3', { id: 'n3', body: 'pinned', spaceId: 'ws:b', sessionId: 's2', pinned: true })
  store.nodes.set('g2', { id: 'g2', body: 'global of s2', scope: 'permanent', sessionId: 's2' })

  // The all-spaces archive reaches it, changes only the eligible node.
  const archived = await applyUIAction({
    store, action: 'archiveOwnerNodesAllSpaces', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1',
  })
  assert.equal(archived.changed, 1)
  assert.equal(archived.skipped, 2)
  assert.equal(store.getNode('n2').tier, 'archived')
  assert.equal(store.getNode('n2').state, 'archived')
  assert.equal(store.getNode('n3').tier, undefined, 'pinned node was archived')
  assert.equal(store.getNode('g2').tier, undefined, 'global node was archived')
  assert.equal(store.getNode('n1').tier, undefined, 'the acting owner node was touched')
  assert.match(archived.text, /across all spaces/)

  // And the all-spaces delete removes it, still skipping pinned/global.
  const deleted = await applyUIAction({
    store, action: 'deleteOwnerNodesAllSpaces', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1',
  })
  assert.equal(deleted.changed, 1)
  assert(!store.nodes.has('n2'))
  assert(store.nodes.has('n3'), 'pinned node must survive')
  assert(store.nodes.has('g2'), 'global node must survive')

  // An owner with no memory is a successful no-op.
  const empty = await applyUIAction({
    store, action: 'deleteOwnerNodesAllSpaces', id: 'ghost', spaceId: 'ws:/work/a', sessionId: 's1',
  })
  assert.equal(empty.changed, 0)
})

await test('deleteMissingOwnerNodes refuses when existence is unknown or the owner still exists', async () => {
  const store = mockStore()
  // s2 owns n2 in a foreign space — unreachable from s1, the dead-end case.
  await assert.rejects(
    applyUIAction({ store, action: 'deleteMissingOwnerNodes', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1' }),
    /existence is unknown/,
  )
  await assert.rejects(
    applyUIAction({ store, action: 'deleteMissingOwnerNodes', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1', knownSessions: new Set(['s1', 's2']) }),
    /still exists in storage/,
  )
  assert(store.nodes.has('n2'), 'a refused action must not delete anything')
})

await test('deleteMissingOwnerNodes clears a confirmed-gone owner across spaces, skipping global', async () => {
  const store = mockStore()
  store.nodes.set('n3', { id: 'n3', body: 'pinned', spaceId: 'ws:b', sessionId: 's2', pinned: true })
  store.nodes.set('g2', { id: 'g2', body: 'global of s2', scope: 'permanent', sessionId: 's2' })
  const result = await applyUIAction({
    store, action: 'deleteMissingOwnerNodes', id: 's2', spaceId: 'ws:/work/a', sessionId: 's1',
    knownSessions: new Set(['s1']), // s2 confirmed absent
  })
  assert.equal(result.changed, 1, `expected one deleted node, got ${JSON.stringify(result)}`)
  assert.equal(result.skipped, 2, 'pinned and global nodes must be skipped')
  assert(!store.nodes.has('n2'), 'foreign-space node of the missing owner must be deleted')
  assert(store.nodes.has('n3'), 'pinned node must survive')
  assert(store.nodes.has('g2'), 'global node must survive')
})

await test('action route requires POST and a live session', async () => {
  const routes = {}
  const dispose = registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [] },
  }, { config: () => ({}), storeFor: async () => mockStore(), gateState: () => ({}), directoryOf: () => '' })
  assert.equal(typeof routes['/lazymemory/state'], 'function')
  assert.equal(typeof routes['/lazymemory/action'], 'function')

  const response = mockResponse()
  await routes['/lazymemory/action']({ method: 'GET', url: '/lazymemory/action' }, response)
  assert.equal(response.status, 405)
  const missing = mockResponse()
  await routes['/lazymemory/action']({ method: 'POST', url: '/lazymemory/action' }, missing)
  assert.equal(missing.status, 404)
  dispose()
})

await test('action route applies a mutating action and returns JSON', async () => {
  const store = mockStore()
  const routes = {}
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [{ id: 's1' }] },
  }, {
    config: () => ({ memoryScope: 'workspace' }),
    storeFor: async () => store,
    gateState: () => ({}),
    directoryOf: () => '/work/a',
  })
  const response = mockResponse()
  const chunks = [JSON.stringify({ action: 'pin', id: 'n1' })]
  await routes['/lazymemory/action']({
    method: 'POST',
    url: '/lazymemory/action?sessionId=s1',
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        next: async () => index < chunks.length
          ? { value: chunks[index++], done: false }
          : { value: undefined, done: true },
      }
    },
  }, response)
  assert.equal(response.status, 200, `body: ${response.body}`)
  assert.equal(JSON.parse(response.body).ok, true)
  assert.equal(store.getNode('n1').pinned, true)
})

/** Minimal response recorder with the writeHead/end shape webServer uses. */
function mockResponse() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(body) { this.body = body ?? '' },
  }
}

console.log(`${passed} UI action checks passed`)
