/**
 * Tests for the SQLite store: interface parity, persistence, WAL pragmas,
 * the detachable archive, FTS search, and JSON→SQLite migration.
 *
 * Run with: node test/sqlite.mjs
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SqliteStore, sqliteModule, ARCHIVED_BODY_MARKER } from '../lib/sqlite-store.js'
import { Store } from '../lib/store.js'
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

  await test('FTS5 search finds a node by body keyword', async () => {
    const { store, dir } = await freshStore()
    await store.addNode(seedNode('n00004', 'sqlite full text indexing is fast'))
    await store.addNode(seedNode('n00005', 'unrelated content here'))
    const hits = store.searchFts('sqlite', 10)
    assert.deepEqual(hits.map(hit => hit.id), ['n00004'])
    await store.close()
    cleanup(dir)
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
}

console.log(`${passed} sqlite checks passed`)
