/**
 * End-to-end check of the crash path through the real store hub: build the
 * hub (home store is SQLite), resolve a session store the way the plugin does,
 * and call the window guard the schedulers call.
 *
 * Run with: node test/hub-e2e.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStoreHub } from '../lib/store-hub.js'
import { sqliteModule } from '../lib/sqlite-store.js'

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

const dir = mkdtempSync(path.join(tmpdir(), 'lazy-hub-'))
const warnings = []
const warn = (message) => warnings.push(message)

if (sqliteModule() === undefined) {
  console.log('node:sqlite unavailable; skipping hub end-to-end test')
} else {
  // `homeStorageDir()` reads DSH_HOME, so point it at the temp dir before any
  // store opens; otherwise this test would write into the real profile store.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir

  const hub = createStoreHub({
    ctx: {},
    settings: { storageBackend: '', memoryScope: 'home' },
    warn,
    sessionDirectory: () => '',
  })

  await test('the hub resolves a store that carries the window guard', async () => {
    const store = await hub.resolve({ id: 'session-a', header: { cwd: '' } })
    // This is exactly the call that used to throw and abort the host.
    assert.equal(typeof store.findNodeByWindow, 'function')
    assert.equal(store.findNodeByWindow('session-a', 0, 4), undefined)
  })

  await test('a stored window is found again through the hub store', async () => {
    const store = await hub.resolve({ id: 'session-a', header: { cwd: '' } })
    await store.addNode({
      body: 'window body',
      kind: 'episode',
      tier: 'short',
      scope: 'session',
      sessionId: 'session-a',
      title: 'w',
      source: { sessionId: 'session-a', fromSeq: 0, toSeq: 4 },
    })
    assert.notEqual(store.findNodeByWindow('session-a', 0, 4), undefined)
    // The flush must not re-schedule a window already stored.
    assert.equal(store.findNodeByWindow('session-a', 0, 5), undefined)
  })

  await hub.closeAll()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}
  console.log(`\n${passed} hub end-to-end checks passed`)
}
