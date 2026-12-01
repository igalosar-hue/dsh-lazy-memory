/**
 * Tests for the SQLite store: interface parity, persistence, WAL pragmas,
 * the detachable archive, FTS search, and JSON→SQLite migration.
 *
 * Run with: node test/sqlite.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SqliteStore, sqliteModule, ARCHIVED_BODY_MARKER } from '../lib/sqlite-store.js'
import { Store } from '../lib/store.js'
import { addLink, linkTargets, planRelatedLinks } from '../lib/nodes.js'
import { retainedSnapshotCount } from '../lib/tools.js'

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

const warnings = []
const warn = (message) => warnings.push(message)

/**
 * Remove a temp directory, retrying briefly for Windows file handles that
 * SQLite/JSON units release a moment after close().
 * @param {string} dir - directory to remove.
 */
function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    // A lingering SQLite handle on Windows can delay removal; temp files are
    // harmless, so never fail a test over cleanup.
  }
}

/**
 * Open a fresh SQLite store in a temporary directory.
 * @returns {Promise<{store: SqliteStore, dir: string}>} store and its directory.
 */
async function freshStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'lazy-sqlite-'))
  const store = await SqliteStore.openFile({
    file: path.join(dir, 'lazy_memory.sqlite'),
    archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
    label: 'test sqlite',
  }, warn)
  return { store, dir }
}

/**
 * Build a minimal node for tests.
 * @param {string} id - node id.
 * @param {string} body - node body.
 * @returns {object} node seed.
 */
function seedNode(id, body) {
  return {
    id, body, kind: 'episode', tier: 'short', scope: 'session',
    sessionId: 'session-a', spaceId: 'space-a', title: id,
    abstract: body.slice(0, 40), tags: ['test'], importance: 2,
  }
}

const sqlite = sqliteModule()
if (sqlite === undefined) {
  console.log('node:sqlite unavailable; skipping SQLite tests')
} else {
  await test('SQLite store uses WAL with a bounded busy timeout', async () => {
    const { store, dir } = await freshStore()
    const journal = store.db.prepare('PRAGMA journal_mode').get().journal_mode
    const busy = store.db.prepare('PRAGMA busy_timeout').get().timeout
    const sync = store.db.prepare('PRAGMA synchronous').get().synchronous
    assert.equal(journal, 'wal')
    assert.equal(busy, 5000)
    assert.equal(sync, 1) // NORMAL
    assert(existsSync(path.join(dir, 'lazy_memory.sqlite')))
    await store.close()
    cleanup(dir)
  })

  await test('SQLite store persists nodes and counters across reopen', async () => {
    const { store, dir } = await freshStore()
    const node = await store.addNode(seedNode('n00001', 'alpha beta gamma'))
    assert.equal(node.id, 'n00001')
    await store.bumpInject(['n00001'])
    await store.close()

    const reopened = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'reopened',
    }, warn)
    assert.equal(reopened.getNode('n00001')?.body, 'alpha beta gamma')
    assert.equal(reopened.getNode('n00001')?.injectCount, 1)
    const next = await reopened.addNode(seedNode('n00002', 'second'))
    assert.equal(next.id, 'n00002')
    await reopened.close()
    cleanup(dir)
  })

  await test('per-session usage counters persist independently across reopen', async () => {
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00001', 'shared usage node'))
    await store.touchNode('n00001', 100, 'session-a')
    await store.touchNode('n00001', 200, 'session-a')
    await store.touchNode('n00001', 300, 'session-b')
    await store.bumpMiss(['n00001'], 'session-b')
    await store.close()

    const reopened = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'usage reopened',
    }, warn)
    const node = reopened.getNode('n00001')
    assert.equal(node.usage['session-a'].accessCount, 2)
    assert.equal(node.usage['session-b'].accessCount, 1)
    assert.equal(node.usage['session-b'].missCount, 1)
    assert.equal(node.usage['session-a'].missCount, 0)
    assert.equal(node.accessCount, 3, 'global access count is the sum')
    assert.equal(node.missCount, 1)
    await reopened.close()
    cleanup(dir)
  })

  await test('planned related edges persist and round-trip through the store', async () => {
    // The write path uses putNode to persist reciprocal `related` links. If that
    // round-trip silently dropped links, rankFrontier would still see a linked
    // list even though planRelatedLinks produced branches.
    const { store, dir } = await freshStore()
    const first = await store.addNode({ ...seedNode('n00001', 'deploy sqlite'), tags: ['deploy', 'sqlite'] })
    const second = await store.addNode({ ...seedNode('n00002', 'deploy notes'), tags: ['deploy'] })
    const related = planRelatedLinks({
      node: second,
      candidates: store.listNodes().filter(candidate => candidate.id !== second.id),
    })
    assert.deepEqual(related, ['n00001'])
    for (const id of related) {
      const other = store.getNode(id)
      addLink(second, 'related', id)
      addLink(other, 'related', second.id)
      await store.putNode(other)
    }
    await store.putNode(second)
    await store.close()

    const reopened = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'edges reopened',
    }, warn)
    assert.deepEqual(linkTargets(reopened.getNode('n00002')).sort(), ['n00001'])
    assert.deepEqual(linkTargets(reopened.getNode('n00001')).sort(), ['n00002'])
    await reopened.close()
    cleanup(dir)
  })

  await test('findNodeByWindow matches the JSON store contract', async () => {
    // Regression: this method existed only on the JSON Store. With
    // For the home store the hub hands back a SqliteStore, so the mid-turn and
    // turn-end schedulers threw `target.findNodeByWindow is not a function`
    // out of a detached callback and aborted the host.
    const { store, dir } = await freshStore()
    await store.addNode({
      ...seedNode('n00010', 'window body'),
      source: { sessionId: 'session-a', fromSeq: 3, toSeq: 9 },
    })
    assert.equal(store.findNodeByWindow('session-a', 3, 9)?.id, 'n00010')
    // A different window, a different session, and an absent source all miss.
    assert.equal(store.findNodeByWindow('session-a', 3, 10), undefined)
    assert.equal(store.findNodeByWindow('session-b', 3, 9), undefined)
    await store.addNode({ ...seedNode('n00011', 'no source range') })
    assert.equal(store.findNodeByWindow('session-a', 0, 1), undefined)
    await store.close()
    cleanup(dir)
  })

  await test('the SQLite store implements every JSON Store read method', async () => {
    // Parity guard so a future method added to one backend cannot silently
    // diverge and crash a caller that only sees the store interface.
    const jsonMethods = Object.getOwnPropertyNames(Store.prototype)
      .filter(name => name !== 'constructor' && typeof Store.prototype[name] === 'function')
    const { store, dir } = await freshStore()
    const missing = jsonMethods.filter(name => typeof store[name] !== 'function')
    await store.close()
    cleanup(dir)
    assert.deepEqual(missing, [], `SqliteStore is missing: ${missing.join(', ')}`)
  })

  await test('nodesForSession matches the JSON store for shared and legacy spaces', async () => {
    // SqliteStore carried its own copy of the visibility filter. The JSON copy
    // is exercised by most tests, so a drift here stays green in every other
    // file while being the only implementation that runs in production.
    const { store, dir } = await freshStore()
    const put = (id, fields) => store.addNode({ ...seedNode(id, `body ${id}`), ...fields })
    await put('n00001', { sessionId: 'a', spaceId: 'ws:proj' })
    await put('n00002', { sessionId: 'b', spaceId: 'ws:proj' })
    await put('n00003', { sessionId: 'b', spaceId: 'ws:other' })
    await put('n00004', { sessionId: 'a', spaceId: 'session:a', scope: 'session' })
    await put('n00005', { sessionId: 'a', scope: 'permanent' })

    const ids = (sessionId, spaceId) => store.nodesForSession(sessionId, spaceId).map(node => node.id).sort()
    // Same folder: both sessions see each other's nodes, plus the permanent one.
    assert.deepEqual(ids('a', 'ws:proj'), ['n00001', 'n00002', 'n00004', 'n00005'])
    assert.deepEqual(ids('b', 'ws:proj'), ['n00001', 'n00002', 'n00005'])
    // Another folder sees only what is global to it.
    assert.deepEqual(ids('a', 'ws:other'), ['n00003', 'n00004', 'n00005'])
    // The legacy session space stays visible to its owner and nobody else.
    assert.ok(ids('a', 'ws:proj').includes('n00004'))
    assert.ok(!ids('b', 'ws:proj').includes('n00004'))
    // No space supplied keeps the legacy session-equality contract: every node
    // tagged with that session id is returned, whatever its stored space.
    assert.deepEqual(ids('a', undefined), ['n00001', 'n00004', 'n00005'])
    await store.close()
    cleanup(dir)
  })

  await test('bumpInject does not touch the LRU key or activation counters', async () => {    // Injection is a display event. If it rewrote lastAccessedAt/accessCount,
    // the LRU sort key would change and a stable index would re-hash and
    // re-inject itself in a loop on every step.
    const { store, dir } = await freshStore()
    const before = await store.addNode({
      ...seedNode('n00001', 'stable body'),
      lastAccessedAt: 1000,
      accessCount: 4,
    })
    await store.bumpInject(['n00001'])
    const after = store.getNode('n00001')
    assert.equal(after.injectCount, (before.injectCount ?? 0) + 1)
    assert.equal(after.lastAccessedAt, 1000)
    assert.equal(after.accessCount, 4)
    await store.close()
    cleanup(dir)
  })

  await test('archiving moves the body to a separate file and is reversible', async () => {
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00003', 'the real long body'))
    await store.setNodeTier('n00003', 'archived')
    assert.equal(store.getNode('n00003')?.body, ARCHIVED_BODY_MARKER)
    assert.equal(store.status().archivedNodes, 1)
    assert.equal(store.status().archivedBodies, 1)
    const hydrated = await store.hydrateNode('n00003')
    assert.equal(hydrated?.body, 'the real long body')
    await store.setNodeTier('n00003', 'short')
    assert.equal(store.getNode('n00003')?.body, 'the real long body')
    await store.close()
    cleanup(dir)
  })

  await test('restoring a node whose archive file is missing refuses instead of restoring a marker', async () => {
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00006', 'body that will be lost'))
    await store.setNodeTier('n00006', 'archived')
    assert.equal(store.getNode('n00006')?.body, ARCHIVED_BODY_MARKER)
    // Lose the archive file the way a real disk would: remove it, then reopen the
    // store so nothing is cached in memory.
    await store.close()
    for (const name of readdirSync(dir)) {
      if (name.includes('archive')) rmSync(path.join(dir, name), { force: true })
    }
    const reopened = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'test sqlite',
    }, warn)
    // The node must not be promoted with the placeholder as its body: it stays
    // archived so it is still recoverable if the file reappears.
    await assert.rejects(
      async () => reopened.setNodeTier('n00006', 'short'),
      /archive file is missing|unavailable/i,
      'a missing archived body must not be silently replaced by the marker',
    )
    assert.equal(reopened.getNode('n00006')?.tier, 'archived', 'the node stays archived')
    assert.equal(reopened.getNode('n00006')?.body, ARCHIVED_BODY_MARKER)
    await reopened.close()
    cleanup(dir)
  })

  await test('FTS5 search finds a node by body keyword', async () => {
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00004', 'sqlite full text indexing is fast'))
    await store.addNode(seedNode('n00005', 'unrelated content here'))
    const hits = store.searchFts('sqlite', 10)
    assert.deepEqual(hits.map(hit => hit.id), ['n00004'])
    await store.close()
    cleanup(dir)
  })

  await test('a lost SQLite id counter is reseeded from the rows that loaded', async () => {
  // Regression: the counter was restored only from its own `meta` row. A
  // restored backup or a wiped meta row left it at 0 while the table still held
  // live ids, so the next allocation returned an id that already existed and
  // the upsert silently overwrote that node.
  const { store, dir } = await freshStore()
  try {
    await store.addNode(seedNode('n00007', 'kept node'))
    await store.close()
    // Simulate the lost slot: rewind the persisted counter below the data.
    const reopened = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'test sqlite',
    }, warn)
    reopened.global.counter = { block: 0, memory: 0, node: 0 }
    await reopened.persistGlobal()
    await reopened.close()

    const third = await SqliteStore.openFile({
      file: path.join(dir, 'lazy_memory.sqlite'),
      archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
      label: 'test sqlite',
    }, warn)
    assert.equal(third.global.counter.node, 7, 'the counter is reseeded from the loaded rows')
    const allocated = await third.allocateNodeId('n')
    assert.equal(allocated, 'n00008')
    assert.equal(third.getNode('n00007').body, 'kept node', 'the existing node survives')
    await third.close()
  } finally {
    cleanup(dir)
  }
})

await test('portability export/import round-trips through the unit shim', async () => {
    const { exportDocument, normalizeDocument, applyDocument } = await import('../lib/portability.js')
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00006', 'portable body'))
    const doc = normalizeDocument(exportDocument(store))
    const { store: target, dir: targetDir } = await freshStore()
    const counts = await applyDocument(target, doc)
    assert.equal(counts.nodes, 1)
    assert.equal(target.getNode('n00006')?.body, 'portable body')
    await store.close()
    await target.close()
    cleanup(dir)
    cleanup(targetDir)
  })

  await test('home SQLite files live together in a dedicated folder', async () => {
    const { createStoreHub } = await import('../lib/store-hub.js')
    const { homeStorageDir } = await import('../lib/sqlite-store.js')
    const dir = mkdtempSync(path.join(tmpdir(), 'lazy-hub-'))
    const { DSH_HOME } = process.env
    process.env.DSH_HOME = dir
    try {
      const folder = homeStorageDir()
      assert.match(folder.replace(/\\/g, '/'), /storages\/lazy_memory$/)
      const hub = createStoreHub({
        ctx: { storage: { backend: { names: () => ['json'] } } },
        settings: { storageBackend: '' },
        warn,
      })
      const store = await hub.openHome()
      assert.match(store.status().backend ?? '', /sqlite/)
      assert.equal(existsSync(path.join(folder, 'lazy_memory.sqlite')), true)
      // No legacy JSON file is created or consulted in SQLite mode.
      assert.equal(existsSync(path.join(folder, 'lazy_memory.json')), false)
      await hub.closeAll()
    } finally {
      if (DSH_HOME === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = DSH_HOME
      cleanup(dir)
    }
  })

  await test('hub always uses the SQLite home store and keeps one stable proxy', async () => {
    const { createStoreHub } = await import('../lib/store-hub.js')
    const dir = mkdtempSync(path.join(tmpdir(), 'lazy-hub-always-'))
    const { DSH_HOME } = process.env
    process.env.DSH_HOME = dir
    try {
      // The sqliteEnabled toggle was removed: no backend flag in settings should
      // be needed, and the home proxy must be SQLite on the first open.
      const hub = createStoreHub({
        ctx: { storage: { backend: { names: () => [] } } },
        settings: { storageBackend: '' },
        warn,
      })
      const proxy = await hub.openHome()
      assert.match(proxy.status().backend ?? '', /sqlite/)
      await proxy.addNode(seedNode('n00001', 'sqlite value'))
      assert.equal(proxy.getNode('n00001')?.body, 'sqlite value')

      // Repeated opens return the same proxy and the same data; no toggle flips.
      const again = await hub.openHome()
      assert.equal(again, proxy, 'openHome returns the stable proxy')
      assert.equal(again.getNode('n00001')?.body, 'sqlite value')

      await hub.closeAll()
    } finally {
      if (DSH_HOME === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = DSH_HOME
      cleanup(dir)
    }
  })

  await test('retainedSnapshotCount counts only lazy-memory snapshots', async () => {
    assert.equal(retainedSnapshotCount(undefined), -1)
    const events = [
      { type: 'user/message', data: { message: { source: { kind: 'lazy-memory', form: 'snapshot' } } } },
      { type: 'user/message', data: { message: { source: { kind: 'runtime-context' } } } },
      { type: 'assistant/message', data: { message: { source: { kind: 'lazy-memory', form: 'snapshot' } } } },
      { type: 'user/message', data: { message: {} } },
    ]
    assert.equal(retainedSnapshotCount({ snapshotEvents: () => events }), 1)
    // Fallback through surface.nodes + eventAt.
    const snap = { type: 'user/message', data: { message: { source: { kind: 'lazy-memory' } } } }
    const plain = { type: 'user/message', data: { message: {} } }
    assert.equal(retainedSnapshotCount({
      surface: { nodes: [{ seq: 1 }, 2] },
      eventAt: (seq) => seq === 1 ? snap : plain,
    }), 1)
  })

  await test('storageStats + compact report and reclaim the freelist', async () => {
    const { store, dir } = await freshStore()
    try {
      // Create then delete many sizeable nodes so the file accumulates freelist
      // pages (deletes never shrink the file with auto_vacuum=0).
      for (let i = 0; i < 60; i += 1) {
        await store.putNode(seedNode(`c${i}`, 'y'.repeat(600)))
      }
      for (let i = 0; i < 60; i += 1) await store.deleteNode(`c${i}`)

      const before = store.storageStats()
      assert.ok(before, 'storageStats returns stats for a SQLite store')
      assert.equal(before.autoVacuum, 0)
      assert.ok(before.bytes > 0)
      assert.ok(before.freelistPages > 0, 'deletes leave pages on the freelist')
      assert.ok(before.reclaimableRatio > 0 && before.reclaimableRatio <= 1)

      const result = await store.compact()
      assert.equal(result.before.freelistPages, before.freelistPages)
      assert.equal(result.after.freelistPages, 0, 'VACUUM clears the freelist')
      assert.ok(result.after.bytes <= result.before.bytes, 'file does not grow')
      assert.ok(result.reclaimedBytes >= 0)
      // Read model must survive compaction untouched.
      assert.equal(store.listNodes().length, 0)
      const after = store.storageStats()
      assert.equal(after.freelistPages, 0)
    } finally {
      await store.close()
      cleanup(dir)
    }
  })
}

console.log(`${passed} sqlite checks passed`)
