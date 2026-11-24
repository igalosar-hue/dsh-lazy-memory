/**
 * Regression test for the fatal host crash:
 *   TypeError: target.findNodeByWindow is not a function
 *       at scheduleWindow (index.js:431)
 *       at index.js:511
 *
 * `scheduleWindow` calls the store resolved by the hub. The SQLite home store
 * used to lack `findNodeByWindow`, so
 * the call threw inside a detached async callback. Nothing caught it, so it
 * surfaced as an unhandled rejection and took the whole host down.
 *
 * Run with: node test/repro-crash.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SqliteStore, sqliteModule } from '../lib/sqlite-store.js'
import { Store } from '../lib/store.js'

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

const warn = () => {}

if (sqliteModule() === undefined) {
  console.log('node:sqlite unavailable; skipping crash regression tests')
} else {
  const dir = mkdtempSync(path.join(tmpdir(), 'lazy-crash-'))
  const store = await SqliteStore.openFile({
    file: path.join(dir, 'lazy_memory.sqlite'),
    archiveFile: path.join(dir, 'lazy_memory_archive.sqlite'),
    label: 'crash-regression',
  }, warn)

  await test('SqliteStore exposes the window guard the schedulers call', () => {
    assert.equal(typeof store.findNodeByWindow, 'function')
  })

  await test('the window guard answers instead of throwing', () => {
    // The exact expression index.js:431 evaluates.
    assert.equal(store.findNodeByWindow('session-a', 0, 5), undefined)
  })

  await test('both backends agree on the window guard contract', () => {
    const jsonMethods = Object.getOwnPropertyNames(Store.prototype)
      .filter(name => name !== 'constructor' && typeof Store.prototype[name] === 'function')
    const missing = jsonMethods.filter(name => typeof store[name] !== 'function')
    assert.deepEqual(missing, [], `SqliteStore is missing: ${missing.join(', ')}`)
  })

  await store.close()
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch {}
  console.log(`\n${passed} crash regression checks passed`)
}
