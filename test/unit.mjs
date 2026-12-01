/**
 * Unit tests for the pure modules and the store's persistence behaviour.
 *
 * Run with: node test/unit.mjs
 * The fake storage unit mirrors the KvUnit contract, so no host is needed.
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { estimateTokens, hashText, truncateMiddle, bound, positiveNumber, bool, readString, shortId } from '../lib/util.js'
import { collectTurn, latestSelection, textOf, messageOf, renderDistillRequest } from '../lib/transcript.js'
import { cleanupDistillation, resolveRoute } from '../lib/distill.js'
import { deterministicDistill } from '../lib/distill-rules.js'
import {
  buildPayload,
  buildSnapshotMessage,
  renderEmptySnapshotText,
  renderSnapshotText,
  selectActiveBlocks,
  selectActiveMemories,
  SOURCE_KIND,
} from '../lib/payload.js'
import { normalizeBlock, normalizeMemory, Store, UNIT } from '../lib/store.js'
import { TABLES } from '../lib/portability.js'
import { openFolderUnit } from '../lib/folder-unit.js'
import { createStoreHub } from '../lib/store-hub.js'
import { validateConfig, liveSettings, DEFAULTS } from '../lib/settings.js'

let passed = 0
/**
 * Run one named check.
 * @param {string} label - test label.
 * @param {() => void | Promise<void>} body - assertions.
 */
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

/** Deep clone for the fake medium, which must not alias stored objects. */
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

/**
 * Build a KvUnit look-alike backed by plain objects.
 * @param {{tables?: object, global?: any}} initial - starting contents.
 * @returns {any} the fake unit.
 */
function fakeUnit(initial = {}) {
  const tables = { blocks: {}, memories: {}, nodes: {}, trace_failures: {}, ...clone(initial.tables ?? {}) }
  let global = clone(initial.global ?? null)
  return {
    tables,
    globalValue: () => global,
    async loadAll() {
      return { tables: clone(tables), global: clone(global) }
    },
    async putRecord(table, key, value) {
      tables[table] = tables[table] ?? {}
      tables[table][key] = clone(value)
    },
    async deleteRecord(table, key) {
      if (tables[table] !== undefined) delete tables[table][key]
    },
    async deleteRecords(table, keys) {
      for (const key of keys) await this.deleteRecord(table, key)
    },
    async setGlobal(value) {
      global = clone(value)
    },
    async close() {},
  }
}

/** A session look-alike with `seq` and `eventAt`. */
function fakeSession(events) {
  return {
    id: 'session-abcdef0123456789',
    seq: events.length,
    eventAt(index) {
      return events[index]
    },
  }
}

await test('estimateTokens uses a four-character ratio', () => {
  assert.equal(estimateTokens(''), 0)
  assert.equal(estimateTokens('a'.repeat(400)), 100)
})

await test('hashText is stable and content-sensitive', () => {
  assert.equal(hashText('memory'), hashText('memory'))
  assert.notEqual(hashText('memory'), hashText('memorx'))
  assert.match(hashText('memory'), /^[0-9a-f]{8}$/)
})

await test('truncateMiddle keeps a head and tail within the bound', () => {
  const text = 'x'.repeat(1000)
  const result = truncateMiddle(text, 100)
  assert.equal(result.length <= 100, true)
  assert.match(result, /truncated/)
})

await test('shortId drops the fixed session- prefix so ids stay informative', () => {
  assert.equal(shortId('session-3039ede3-317a-4d08-85a9-1dccab46b3f3'), '3039ede3')
  assert.equal(shortId('3039ede3-317a'), '3039ede3')
  // Distinct sessions must not collapse to one header.
  assert.notEqual(shortId('session-aaaaaaaa-1'), shortId('session-bbbbbbbb-1'))
  for (const empty of ['', 'session-', null, undefined, 42]) {
    assert.equal(shortId(empty), 'unknown')
  }
})

await test('bound clips with an ellipsis', () => {
  assert.equal(bound('abcdef', 4), 'abc…')
  assert.equal(bound('abc', 4), 'abc')
})

await test('config readers fall back on invalid values', () => {
  assert.equal(positiveNumber(-1, 5, 1), 5)
  assert.equal(positiveNumber(7, 5, 1), 7)
  assert.equal(bool('yes', true), true)
  assert.equal(readString('  x  ', ''), 'x')
  assert.equal(readString(3, 'fallback'), 'fallback')
})

await test('message and text extraction tolerate bare and wrapped events', () => {
  const bare = { data: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }
  const wrapped = { data: { message: { content: [{ type: 'text', text: 'there' }] }, usage: {} } }
  assert.equal(textOf(messageOf(bare)), 'hi')
  assert.equal(textOf(messageOf(wrapped)), 'there')
  assert.equal(textOf(messageOf({ data: {} })), '')
})

await test('collectTurn reads one turn, names tools, and skips its own snapshots', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'first question' }], source: { kind: 'user' } } },
    { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'second question' }], source: { kind: 'user' } } },
    { type: 'tool/call', data: { callId: 'call-1', name: 'grep' } },
    { type: 'tool/result', data: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'many matches' }] } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'SNAPSHOT' }], source: { kind: SOURCE_KIND } } },
    { type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] } },
  ]
  const session = fakeSession(events)
  const first = collectTurn(session, 1)
  assert.equal(first.found, true)
  assert.match(first.text, /first question/)
  assert.doesNotMatch(first.text, /second/)
  const second = collectTurn(session, 2)
  assert.match(second.text, /second question/)
  assert.match(second.text, /Tool\(grep\): many matches/)
  assert.match(second.text, /second answer/)
  assert.doesNotMatch(second.text, /SNAPSHOT/)
  assert.equal(collectTurn(session, 9).found, false)
})

await test('collectTurn keeps full lines for scoring and bounds only the model variant', () => {
  const filler = 'x'.repeat(2000)
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: filler }], source: { kind: 'user' } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'We decided to keep the SQLite backend.' }], source: { kind: 'user' } } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: filler }], source: { kind: 'user' } } },
  ]
  const session = fakeSession(events)
  const turn = collectTurn(session, 1, { maxChars: 1000 })
  // The scorer sees the decision no matter where it sits in the raw transcript.
  assert.match(turn.text, /decided to keep the SQLite backend/)
  assert.ok(turn.text.length > 1000, 'full transcript is not pre-truncated')
  // The model prompt still gets a hard-bounded head/tail variant.
  assert.ok(turn.bounded.length <= 1000, 'bounded variant respects maxChars')
  assert.match(turn.bounded, /truncated/)
  // Distillation from the full text keeps the decision that a pre-cut lost.
  assert.match(deterministicDistill(turn.text).text, /decided to keep the SQLite backend/)
  assert.doesNotMatch(deterministicDistill(turn.bounded).text, /decided to keep the SQLite backend/)
})

await test('latestSelection reads the newest request header route', () => {
  const session = fakeSession([
    { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'v3' } } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'x' }] } },
    { type: 'request/header', data: { header: { config: { provider: 'other', model: 'm2' } } } },
  ])
  assert.deepEqual(latestSelection(session), { provider: 'other', model: 'm2' })
  assert.deepEqual(latestSelection(fakeSession([])), {})
})

await test('renderDistillRequest frames the transcript', () => {
  const text = renderDistillRequest(3, 'User: hi')
  assert.match(text, /turn 3/)
  assert.match(text, /<transcript>\nUser: hi\n<\/transcript>/)
})

await test('cleanupDistillation strips fences and normalizes bullets', () => {
  const result = cleanupDistillation('```\nHere is the summary:\n- one\n* two\nthree\n```')
  assert.equal(result.split('\n').length, 3)
  assert.match(result, /^- one$/m)
  assert.doesNotMatch(result, /Here is/)
})

await test('resolveRoute prefers config and falls back to the session', () => {
  const session = fakeSession([{ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } }])
  assert.deepEqual(resolveRoute({ provider: 'cfg', model: 'cfgm' }, session), { provider: 'cfg', model: 'cfgm' })
  assert.deepEqual(resolveRoute({ provider: '', model: '' }, session), { provider: 'p', model: 'm' })
  assert.throws(() => resolveRoute({ provider: '', model: '' }, fakeSession([])), /no provider\/model route/)
})

await test('selectActiveBlocks honors state, order, count, and budget', () => {
  const blocks = [
    { id: 'b1', state: 'active', createdAt: 1, text: 'a'.repeat(40), tokens: 10 },
    { id: 'b2', state: 'parked', createdAt: 2, text: 'b'.repeat(40), tokens: 10 },
    { id: 'b3', state: 'active', createdAt: 3, text: 'c'.repeat(400), tokens: 100 },
    { id: 'b4', state: 'active', createdAt: 4, text: 'd'.repeat(40), tokens: 10 },
  ]
  const selected = selectActiveBlocks(blocks, { maxBlocks: 2, maxTokens: 500 })
  assert.deepEqual(selected.map(block => block.id), ['b4', 'b3'])
  const bounded = selectActiveBlocks(blocks, { maxBlocks: 5, maxTokens: 15 })
  assert.deepEqual(bounded.map(block => block.id), ['b4'])
})

await test('selectActiveMemories is oldest-first and budget bounded', () => {
  const memories = [
    { id: 'm1', state: 'active', createdAt: 2, text: 'second' },
    { id: 'm2', state: 'active', createdAt: 1, text: 'first' },
    { id: 'm3', state: 'parked', createdAt: 3, text: 'parked' },
  ]
  assert.deepEqual(selectActiveMemories(memories, {}).map(memory => memory.id), ['m2', 'm1'])
})

await test('buildPayload and buildSnapshotMessage carry a snapshot source', () => {
  const built = buildPayload({
    sessionId: 'abcdef012345',
    blocks: [{ id: 'b00001', state: 'active', createdAt: 1, turn: 2, text: 'decided X', tokens: 3 }],
    memories: [{ id: 'm00001', state: 'active', createdAt: 1, text: 'user prefers tabs' }],
    maxBlocks: 8,
    maxBlockTokens: 800,
    maxMemoryTokens: 400,
  })
  assert.match(built.text, /b00001/)
  assert.match(built.text, /Permanent memory/)
  assert.notEqual(built.hash, '')
  const message = buildSnapshotMessage({ sessionId: 'abcdef012345', payload: built, nonce: 3 })
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, SOURCE_KIND)
  assert.equal(message.source.form, 'snapshot')
  assert.equal(message.source.sections.length, 2)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.id, /^lazy-memory-/)
  assert.match(message.id, /-3$/)
  assert.match(buildSnapshotMessage({ sessionId: 'abcdef012345', payload: built }).id, /[0-9a-f]{8}$/)
})

await test('empty selections render nothing', () => {
  const built = buildPayload({
    sessionId: 's',
    blocks: [{ id: 'b1', state: 'parked', createdAt: 1, text: 'x' }],
    memories: [],
    maxBlocks: 8,
    maxBlockTokens: 800,
    maxMemoryTokens: 400,
  })
  assert.equal(built.text, '')
  assert.equal(built.hash, '')
  assert.equal(renderSnapshotText({ sessionId: 's', blocks: [], memories: [] }), '')
  // The emptied set still needs its own snapshot, or the last one keeps lying.
  const blank = renderEmptySnapshotText('s')
  assert.match(blank, /No distilled blocks are swapped in/)
  assert.match(blank, /supersedes it/)
})

await test('record normalization rejects junk and fills defaults', () => {
  assert.equal(normalizeBlock({ text: '' }, 'k'), undefined)
  assert.equal(normalizeBlock({ text: 'x', state: 'bogus' }, 'k'), undefined)
  const block = normalizeBlock({ text: '  kept  ', state: 'active' }, 'b00009')
  assert.equal(block.id, 'b00009')
  assert.equal(block.text, 'kept')
  assert.equal(block.tokens, 2)
  assert.equal(normalizeMemory({ text: 'y', state: 'parked' }, 'm1').state, 'parked')
  assert.equal(normalizeMemory({ text: 'y', state: 'active' }, 'm1').sourceBlock, '')
})

await test('Store persists blocks, memories, counters, and pruning', async () => {
  const unit = fakeUnit()
  const store = new Store(unit, { label: 'json (home)' }, () => {})
  await store.load()
  const first = await store.addBlock({
    sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 4, text: 'first block', provider: 'p', model: 'm', active: true, keepBlocks: 10,
  })
  assert.equal(first.id, 'b00001')
  assert.equal(unit.tables.blocks.b00001.text, 'first block')
  const parked = await store.setBlockState('b00001', 'parked')
  assert.equal(parked.state, 'parked')
  const second = await store.addBlock({
    sessionId: 's1', turn: 2, fromSeq: 5, toSeq: 9, text: 'second block', active: true, keepBlocks: 1,
  })
  assert.equal(second.id, 'b00002')
  assert.equal(store.getBlock('b00001'), undefined, 'the parked block is pruned beyond the keep window')
  const memory = await store.addMemory({ text: 'durable fact', sourceBlock: 'b00002' })
  assert.equal(memory.id, 'm00001')
  assert.equal(unit.tables.memories.m00001.sourceBlock, 'b00002')
  assert.equal(unit.globalValue().counter.block, 2)
  assert.equal(unit.globalValue().counter.memory, 1)
  await store.deleteBlock('b00002')
  assert.equal(unit.tables.blocks.b00002, undefined)
  await store.deleteMemory('m00001')
  assert.equal(unit.tables.memories.m00001, undefined)
  const summary = store.status()
  assert.equal(summary.blocks, 0)
  assert.equal(summary.memories, 0)
  await store.close()
  await assert.rejects(
    () => store.addBlock({ sessionId: 's1', turn: 3, fromSeq: 0, toSeq: 1, text: 'late', active: true, keepBlocks: 10 }),
    /store is closed/,
  )
})

await test('Store.findNodeByWindow dedups a persisted transcript window', async () => {
  const unit = fakeUnit()
  const store = new Store(unit, { label: 'json (home)' }, () => {})
  await store.load()
  assert.equal(store.findNodeByWindow('s1', 3, 9), undefined)
  await store.addNode({
    prefix: 'n', kind: 'episode', scope: 'session', sessionId: 's1',
    fromSeq: 3, toSeq: 9, body: 'window body', tokens: 5,
    source: { sessionId: 's1', fromSeq: 3, toSeq: 9 },
  })
  assert.ok(store.findNodeByWindow('s1', 3, 9) !== undefined, 'exact window is covered')
  assert.equal(store.findNodeByWindow('s1', 3, 8), undefined, 'different end is not covered')
  assert.equal(store.findNodeByWindow('s2', 3, 9), undefined, 'other session is not covered')
  await store.close()
})

await test('Store drops malformed records but keeps the unit usable', async () => {
  const unit = fakeUnit({
    tables: {
      blocks: { good: { id: 'good', text: 'fine', state: 'active' }, bad: { text: 'nope' } },
      memories: {},
    },
  })
  const warnings = []
  const store = new Store(unit, { label: 'json (home)' }, message => warnings.push(message))
  await store.load()
  assert.deepEqual(store.listBlocks().map(block => block.id), ['good'])
  assert.equal(warnings.some(message => /malformed stored block 'bad'/.test(message)), true)
  // The v1→v2 logical migration materialized the good block as a node.
  assert.equal(store.listNodes().length, 1)
})

await test('Store.open reports a missing backend clearly', async () => {
  const ctx = { storage: { backend: { names: () => [], get: () => undefined } } }
  await assert.rejects(() => Store.open(ctx, { storageBackend: '' }, () => {}), /no storage backend/)
})

await test('the storage unit name satisfies the host unit-name rule', () => {
  // The host rejects a unit name outside /^[a-z][a-z0-9_]*$/; a hyphen here made
  // the whole plugin stand inert once, so the name is asserted at the source.
  const source = readFileSync(new URL('../lib/store.js', import.meta.url), 'utf8')
  const declared = /name: '([^']+)',\s*\n\s*version: 1/.exec(source)
  assert.notEqual(declared, null)
  assert.match(declared[1], /^[a-z][a-z0-9_]*$/)
})

await test('validateConfig defaults and rejects bad routes and storage settings', () => {
  const defaults = validateConfig({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.injectMaxTokens, 800)
  assert.equal(defaults.observerConcurrency, 1)
  assert.equal(defaults.memoryScope, 'home')
  assert.equal(defaults.memoryDir, '.dsh-memory')
  assert.throws(() => validateConfig({ provider: 'p' }), /set together/)
  // The old maxOutputTokens/injectMaxTokens cross-check was removed: injection
  // no longer renders blocks, so the two budgets are independent.
  assert.throws(() => validateConfig({ memoryScope: 'cloud' }), /memoryScope/)
  assert.throws(() => validateConfig({ memoryDir: '  ' }), /memoryDir/)
  const pinned = validateConfig({ provider: 'p', model: 'm', injectMaxTokens: 2000 })
  assert.equal(pinned.provider, 'p')
})

// ---- work-folder storage (folder unit + resolver) ---------------------------------

/** Scratch dirs created by this run, removed at exit (including on failure). */
const scratchDirs = []
process.on('exit', () => {
  for (const directory of scratchDirs) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // A fixture may already have been removed by its test; ignore.
    }
  }
})

/** A throwaway directory for one folder-store test. */
function scratch() {
  const directory = mkdtempSync(path.join(tmpdir(), 'lazy-memory-'))
  scratchDirs.push(directory)
  return directory
}

/**
 * Build a fake storage service whose single backend hands out one shared unit.
 * @returns {any} the fake service context.
 */
function fakeStorageContext() {
  const unit = fakeUnit()
  const backend = {
    kv: { open: async () => unit },
    close: async () => {},
  }
  return {
    unit,
    ctx: { storage: { backend: { names: () => ['json'], get: () => backend } } },
  }
}

await test('a folder unit persists records and leaves no temporary file', async () => {
  const directory = scratch()
  const opened = openFolderUnit({
    directory, name: 'lazy_memory', version: 1, tables: ['blocks', 'memories'], hasGlobal: true,
  })
  assert.equal(opened.existed, false)
  await opened.unit.putRecord('blocks', 'b00001', { id: 'b00001', text: 'x', state: 'active' })
  await opened.unit.setGlobal({ counter: { block: 1, memory: 0 } })
  await opened.unit.close()
  const files = readdirSync(directory).sort()
  assert.deepEqual(files, ['lazy_memory.json'])
  const again = openFolderUnit({
    directory, name: 'lazy_memory', version: 1, tables: ['blocks', 'memories'], hasGlobal: true,
  })
  assert.equal(again.existed, true)
  const snapshot = await again.unit.loadAll()
  assert.equal(snapshot.tables.blocks.b00001.text, 'x')
  assert.equal(snapshot.global.counter.block, 1)
  await again.unit.deleteRecord('blocks', 'b00001')
  assert.equal((await again.unit.loadAll()).tables.blocks.b00001, undefined)
  await again.unit.close()
})

await test('a corrupt or newer folder document is quarantined, not lost', async () => {
  const directory = scratch()
  const file = path.join(directory, 'lazy_memory.json')
  writeFileSync(file, '{this is not json')
  const corrupt = openFolderUnit({
    directory, name: 'lazy_memory', version: 1, tables: ['blocks'], hasGlobal: true, warn: () => {},
  })
  assert.equal(corrupt.reason, 'corrupt')
  assert.equal(corrupt.existed, false)
  assert.equal(readdirSync(directory).some(name => name.includes('.corrupt-')), true)
  await corrupt.unit.close()

  writeFileSync(file, JSON.stringify({ unit: { name: 'lazy_memory', version: 99 } }))
  const newer = openFolderUnit({
    directory, name: 'lazy_memory', version: 1, tables: ['blocks'], hasGlobal: true, warn: () => {},
  })
  assert.equal(newer.reason, 'newer')
  await newer.unit.close()
})

await test('workspace scope resolves a store inside the session work folder', async () => {
  const directory = scratch()
  writeFileSync(path.join(directory, 'marker.txt'), '')
  const settings = liveSettings({ memoryScope: 'workspace', workspaceMigrate: false, workspaceGitignore: false })
  const hub = createStoreHub({ ctx: {}, settings, warn: () => {} })
  const session = { meta: { cwd: directory } }
  const store = await hub.resolve(session)
  assert.match(store.label, /workspace: .*lazy_memory\.json$/)
  assert.equal(store === await hub.resolve(session), true, 'the same folder keeps one store')
  await store.addBlock({
    sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 2, text: 'folder fact', active: true, keepBlocks: 10,
  })
  const target = path.join(directory, '.dsh-memory', 'lazy_memory.json')
  assert.equal(existsSync(target), true)
  assert.match(readFileSync(target, 'utf8'), /folder fact/)
  await hub.closeAll()
})

await test('a missing cwd and an unusable folder fall back to the home store', async () => {
  const directory = scratch()
  const storage = fakeStorageContext()
  const noCwd = createStoreHub({
    ctx: storage.ctx,
    settings: liveSettings({ memoryScope: 'workspace', workspaceMigrate: false }),
    warn: () => {},
  })
  const fallback = await noCwd.resolve({ meta: {} })
  assert.match(fallback.note, /no working directory/)
  await noCwd.closeAll()

  // A caller-supplied directory reader (the host workingDirectory service) wins.
  const supplied = createStoreHub({
    ctx: storage.ctx,
    settings: liveSettings({ memoryScope: 'workspace', workspaceMigrate: false, workspaceGitignore: false }),
    warn: () => {},
    sessionDirectory: () => directory,
  })
  const resolved = await supplied.resolve({ meta: {} })
  assert.match(resolved.label, /workspace: /)
  await supplied.closeAll()

  // A regular file where the folder should be makes the folder unusable.
  writeFileSync(path.join(directory, 'blocked'), '')
  const blocked = createStoreHub({
    ctx: storage.ctx,
    settings: liveSettings({ memoryScope: 'workspace', memoryDir: 'blocked/memory', workspaceMigrate: false }),
    warn: () => {},
  })
  const store = await blocked.resolve({ meta: { cwd: directory } })
  assert.match(store.note, /workspace store unavailable/)
  assert.equal(existsSync(path.join(directory, 'blocked', 'memory')), false)
  await blocked.closeAll()
})

await test('the first workspace store copies permanent memories once', async () => {
  const directory = scratch()
  const storage = fakeStorageContext()
  const { DSH_HOME } = process.env
  const isolatedHome = scratch()
  process.env.DSH_HOME = isolatedHome
  try {
    // The home store is SQLite now. Seed it through a hub so migration reads
    // from the same backend the plugin actually uses.
    const seedHub = createStoreHub({
      ctx: storage.ctx, settings: liveSettings({}), warn: () => {},
    })
    const home = await seedHub.openHome()
    await home.addMemory({ text: 'durable fact', sourceBlock: 'b00009' })
    await home.addBlock({
      sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 1, text: 'session block', active: true, keepBlocks: 10,
    })
    await seedHub.closeAll()

    const settings = liveSettings({ memoryScope: 'workspace', workspaceGitignore: false })
    const hub = createStoreHub({ ctx: storage.ctx, settings, warn: () => {} })
    const store = await hub.resolve({ meta: { cwd: directory } })
    assert.deepEqual(store.listMemories().map(memory => memory.text), ['durable fact'])
    assert.equal(store.listBlocks().length, 0, 'blocks are session-scoped and are not copied')
    assert.equal(store.global.migratedFrom, 'home')
    await hub.closeAll()

    // A second hub over the same folder must not copy the home memory again.
    const second = createStoreHub({ ctx: storage.ctx, settings, warn: () => {} })
    const reopened = await second.resolve({ meta: { cwd: directory } })
    assert.equal(reopened.listMemories().length, 1)
    await second.closeAll()
  } finally {
    if (DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = DSH_HOME
  }
})

await test('every unit descriptor name satisfies the backend name grammar', async () => {
  // The json backend validates the descriptor with UNIT_NAME_RE and rejects the
  // whole open on a bad name, which used to leave the row active but inert.
  const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/
  assert.match(UNIT.name, UNIT_NAME_RE)
  for (const table of UNIT.tables) {
    assert.match(table, UNIT_NAME_RE, `table name '${table}' must match UNIT_NAME_RE`)
  }
  assert.equal(new Set(UNIT.tables).size, UNIT.tables.length, 'table names are unique')
  assert.deepEqual([...UNIT.tables].sort(), [...TABLES].sort(), 'UNIT.tables and portability TABLES agree')
})

await test('the config schema agrees with the runtime defaults', async () => {
  // The schema drives the settings form; DEFAULTS drives behaviour. When the
  // two disagree the form advertises a value the runtime silently replaces.
  const { Config } = await import('../config.schema.js')
  const fields = Config.dict
  assert.deepEqual(
    Object.keys(fields).sort(),
    Object.keys(DEFAULTS).sort(),
    'every runtime default has a schema field and vice versa',
  )
  /** Pull the declared default out of one zod field, whatever its wrapper. */
  const declaredDefault = (field) => {
    if (field?.meta?.default !== undefined) return field.meta.default
    for (const ref of Object.values(field?.refs ?? {})) {
      if (ref?.meta?.default !== undefined) return ref.meta.default
    }
    return undefined
  }
  const mismatches = []
  for (const [key, field] of Object.entries(fields)) {
    const declared = declaredDefault(field)
    if (declared === undefined) continue
    if (declared !== DEFAULTS[key]) mismatches.push(`${key}: schema=${declared} runtime=${DEFAULTS[key]}`)
  }
  assert.deepEqual(mismatches, [], 'schema and runtime defaults must not drift')
})

await test('a rejected unit descriptor surfaces as a config error instead of going inert', async () => {
  const storage = fakeStorageContext()
  // Simulate the json backend's validation rejection.
  storage.ctx.storage.backend.get('json').kv.open = async () => {
    const error = new Error("invalid table name 'traceFailures' in unit 'lazy_memory'")
    error.code = 'malformed-medium'
    throw error
  }
  await assert.rejects(
    () => Store.open(storage.ctx, { storageBackend: '' }, () => {}),
    error => error.code === 'LAZY_MEMORY_CONFIG' && /storage rejected the unit descriptor/.test(error.message),
  )
})

await test('a pre-validation trace table is still read on load', async () => {
  const unit = fakeUnit({
    tables: {
      nodes: {},
      // Written by a build whose descriptor used the camelCase name.
      traceFailures: [{ id: 'f1', query: 'legacy', at: 1 }],
    },
  })
  const store = await Store.fromUnit(unit, { label: 'test' }, () => {})
  assert.equal(store.traceFailures.length, 1)
  assert.equal(store.traceFailures[0].id, 'f1')
  // The next write goes to the corrected table and carries the legacy entry along.
  await store.recordTraceFailure({ id: 'f2', query: 'fresh' })
  assert.equal(unit.tables.trace_failures.log.length, 2)
  assert.deepEqual(unit.tables.trace_failures.log.map(entry => entry.id), ['f1', 'f2'])
  assert.equal(unit.tables.traceFailures.log, undefined, 'no write lands on the legacy table')
  await store.close()
})

await test('a lost id counter is reseeded from the records that loaded', async () => {
  // Regression: the counters were restored ONLY from their own persisted slot.
  // If that slot was missing or malformed the counter restarted at 0 while the
  // tables still held live ids, so the next allocation returned an id that
  // already existed and the write silently overwrote that record.
  const block = (id, text) => ({
    id, sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 1, text,
    tokens: 1, createdAt: 1, state: 'active', provider: '', model: '', memoryId: '',
  })
  const unit = fakeUnit({
    tables: { blocks: { b00007: block('b00007', 'kept block') }, memories: {}, nodes: {} },
    // No `counter` at all, and a schema version that needs no migration.
    global: { schemaVersion: 5 },
  })
  const store = await Store.fromUnit(unit, { label: 'test' }, () => {})
  const next = await store.addBlock({
    sessionId: 's1', turn: 2, fromSeq: 2, toSeq: 3, text: 'new block', active: true, keepBlocks: 10,
  })
  assert.equal(next.id, 'b00008', 'the counter resumes above the highest stored id')
  assert.equal(unit.tables.blocks.b00007.text, 'kept block', 'the existing record is not overwritten')
  assert.equal(store.getBlock('b00007').text, 'kept block')
  await store.close()
})

await test('allocation never returns an id that is already present', async () => {
  // A counter can also be behind the data through a concurrent writer or a
  // restored backup, so allocation re-checks membership rather than trusting it.
  const node = (id) => ({
    id, kind: 'episode', scope: 'session', sessionId: 's1', spaceId: 'ws:x', tier: 'short',
    state: 'active', body: `body ${id}`, title: '', abstract: '', tags: [], links: {},
    importance: 1, createdAt: 1, lastAccessedAt: 1,
  })
  const unit = fakeUnit({
    tables: { blocks: {}, memories: {}, nodes: { n00003: node('n00003'), n00004: node('n00004') } },
    global: { schemaVersion: 5, counter: { block: 0, memory: 0, node: 2 } },
  })
  const store = await Store.fromUnit(unit, { label: 'test' }, () => {})
  const allocated = await store.allocateNodeId('n')
  assert.equal(allocated, 'n00005', 'skips the two ids the counter had not caught up with')
  assert.equal(store.getNode('n00003').body, 'body n00003')
  assert.equal(store.getNode('n00004').body, 'body n00004')
  await store.close()
})

await test('an interrupted v1 migration resumes on the next load', async () => {
  // Regression: the completeness guard was `nodes.size === 0`. A migration that
  // crashed after the first block left nodes non-empty, so the next load skipped
  // the migration entirely and still stamped schemaVersion = 5 - the remaining
  // blocks were un-migrated forever. The guard is now "every block has a node".
  const block = (id, turn, fromSeq, toSeq, text) => ({
    id, sessionId: 's1', turn, fromSeq, toSeq, text,
    tokens: 1, createdAt: turn, state: 'active', provider: '', model: '', memoryId: '',
  })
  // The exact post-crash shape: the version was never stamped (the stamp comes
  // after every migration), one block was materialized, and the rest were not.
  const alreadyMigrated = {
    id: 'n00001', kind: 'episode', scope: 'session', sessionId: 's1', spaceId: 'ws:x',
    turn: 1, fromSeq: 0, toSeq: 4, tier: 'short', state: 'active',
    body: 'first turn', title: 'first', abstract: '', tags: [], links: {},
    importance: 1, createdAt: 1, lastAccessedAt: 1,
    source: { sessionId: 's1', fromSeq: 0, toSeq: 4 },
  }
  const unit = fakeUnit({
    tables: {
      blocks: {
        b00001: block('b00001', 1, 0, 4, 'first turn'),
        b00002: block('b00002', 2, 5, 9, 'second turn'),
      },
      memories: {},
      nodes: { n00001: alreadyMigrated },
    },
    global: { schemaVersion: 1, counter: { block: 2, memory: 0, node: 1 } },
  })

  const warnings = []
  const resumed = await Store.fromUnit(unit, { label: 'test' }, message => warnings.push(message))
  const episodes = resumed.listNodes().filter(node => node.kind === 'episode')
  assert.equal(episodes.length, 2, 'the second block is materialized on the next load')
  assert.deepEqual(
    episodes.map(node => node.body).sort(),
    ['first turn', 'second turn'],
    'no block is duplicated or lost',
  )
  assert.equal(resumed.findNodeByWindow('s1', 5, 9) !== undefined, true, 'the missing window is now covered')
  assert.equal(resumed.findNodeByWindow('s1', 0, 4).id, 'n00001', 'the existing episode is reused, not duplicated')
  await resumed.close()
})

await test('re-running the migration is idempotent', async () => {
  // The resume fix is only safe because the migration skips work it has already
  // done; re-running it must not duplicate episodes or facts.
  const unit = fakeUnit({
    tables: {
      blocks: {
        b00001: {
          id: 'b00001', sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 4, text: 'turn one',
          tokens: 1, createdAt: 1, state: 'active', provider: '', model: '', memoryId: 'm00001',
        },
      },
      memories: {
        m00001: {
          id: 'm00001', text: 'durable fact', state: 'active', createdAt: 1,
          sourceBlock: 'b00001', importance: 2,
        },
      },
      nodes: {},
    },
    global: { schemaVersion: 1, counter: { block: 1, memory: 1, node: 0 } },
  })
  const first = await Store.fromUnit(unit, { label: 'test' }, () => {})
  const firstCount = first.listNodes().length
  assert.equal(firstCount, 2, 'one episode and one fact')
  const fact = first.listNodes().find(node => node.kind === 'fact')
  assert.equal(fact.links.parent, 'n00001', 'the fact is linked to its episode')
  await first.close()
  // Force a REAL second migration pass: the first load stamps schemaVersion 5
  // in the shared unit, so merely cloning the nodes table skips migration and
  // makes this test pass trivially. Rewind the logical version too.
  await unit.setGlobal({ ...unit.globalValue(), schemaVersion: 1 })
  const second = await Store.fromUnit(unit, { label: 'test' }, () => {})
  assert.equal(second.listNodes().length, firstCount, 'a second pass creates nothing new')
  const factAgain = second.listNodes().find(node => node.kind === 'fact')
  assert.equal(factAgain.links.parent, 'n00001', 'the fact keeps its parent link')
  await second.close()
})

await test('a v1 migration interrupted during the facts loop resumes', async () => {
  // Regression: the completeness test checked only blocks→episodes. A crash
  // after all episodes but during the facts loop looked complete, so the
  // remaining memories were never materialized and the version was stamped 5.
  const block = {
    id: 'b00001', sessionId: 's1', turn: 1, fromSeq: 0, toSeq: 4, text: 'the turn',
    tokens: 1, createdAt: 1, state: 'active', provider: '', model: '', memoryId: 'm00001',
  }
  const episode = {
    id: 'n00001', kind: 'episode', scope: 'session', sessionId: 's1', spaceId: 'ws:x',
    turn: 1, fromSeq: 0, toSeq: 4, tier: 'short', state: 'active',
    body: 'the turn', title: 't', abstract: '', tags: [], links: {},
    importance: 1, createdAt: 1, lastAccessedAt: 1,
    source: { sessionId: 's1', fromSeq: 0, toSeq: 4 },
  }
  const unit = fakeUnit({
    tables: {
      blocks: { b00001: block },
      memories: {
        m00001: { id: 'm00001', text: 'durable fact', state: 'active', createdAt: 1, sourceBlock: 'b00001', importance: 2 },
      },
      nodes: { n00001: episode },
    },
    global: { schemaVersion: 1, counter: { block: 1, memory: 1, node: 1 } },
  })
  const store = await Store.fromUnit(unit, { label: 'test' }, () => {})
  const facts = store.listNodes().filter(node => node.kind === 'fact')
  assert.equal(facts.length, 1, 'the unfinished fact is materialized on resume')
  assert.equal(facts[0].body, 'durable fact')
  assert.equal(facts[0].links.parent, 'n00001', 'the fact is linked to the already-existing episode')
  await store.close()
})

await test('a resumed v1 migration does not duplicate empty-sessionId episodes', async () => {
  // Regression: an empty sessionId produced source:null, which never matched
  // the coverage key, so every resume created another episode for the same block.
  const block = (id, fromSeq) => ({
    id, sessionId: '', turn: fromSeq, fromSeq, toSeq: fromSeq + 4, text: `orphan ${id}`,
    tokens: 1, createdAt: fromSeq, state: 'active', provider: '', model: '', memoryId: '',
  })
  const unit = fakeUnit({
    tables: {
      blocks: { b00001: block('b00001', 0), b00002: block('b00002', 5) },
      memories: {},
      nodes: {},
    },
    global: { schemaVersion: 1, counter: { block: 2, memory: 0, node: 0 } },
  })
  const first = await Store.fromUnit(unit, { label: 'test' }, () => {})
  assert.equal(first.listNodes().filter(node => node.kind === 'episode').length, 2)
  await first.close()
  await unit.setGlobal({ ...unit.globalValue(), schemaVersion: 1 })
  const second = await Store.fromUnit(unit, { label: 'test' }, () => {})
  assert.equal(
    second.listNodes().filter(node => node.kind === 'episode').length, 2,
    'a second pass reuses both orphan episodes',
  )
  await second.close()
})

await test('distinct memories with identical text both migrate', async () => {
  // The old body-only dedup collapsed two separate facts that happened to
  // share text; the source block is part of a fact's identity.
  const block = (id, fromSeq, memoryId) => ({
    id, sessionId: 's1', turn: fromSeq, fromSeq, toSeq: fromSeq + 4, text: `turn ${fromSeq}`,
    tokens: 1, createdAt: fromSeq, state: 'active', provider: '', model: '', memoryId,
  })
  const unit = fakeUnit({
    tables: {
      blocks: { b00001: block('b00001', 0, 'm00001'), b00002: block('b00002', 5, 'm00002') },
      memories: {
        m00001: { id: 'm00001', text: 'same text', state: 'active', createdAt: 0, sourceBlock: 'b00001', importance: 2 },
        m00002: { id: 'm00002', text: 'same text', state: 'active', createdAt: 5, sourceBlock: 'b00002', importance: 2 },
      },
      nodes: {},
    },
    global: { schemaVersion: 1, counter: { block: 2, memory: 2, node: 0 } },
  })
  const store = await Store.fromUnit(unit, { label: 'test' }, () => {})
  const facts = store.listNodes().filter(node => node.kind === 'fact')
  assert.equal(facts.length, 2, 'both memories are materialized')
  assert.equal(new Set(facts.map(node => node.links.parent)).size, 2, 'each links to its own episode')
  await store.close()
})

await test('a rejected write never reaches the read model', async () => {
  // Regression: the maps were mutated before the durable write resolved, so a
  // failing write (disk full, read-only folder) left the record visible to
  // injection, search and ranking until restart - then it silently vanished.
  const unit = fakeUnit()
  const store = new Store(unit, { label: 'json (home)' }, () => {})
  await store.load()
  const putRecord = unit.putRecord.bind(unit)
  unit.putRecord = async (table, key, value) => {
    if (table === 'nodes') throw new Error('disk is full')
    return putRecord(table, key, value)
  }
  await assert.rejects(
    () => store.addNode({
      prefix: 'n', kind: 'episode', scope: 'session', sessionId: 's1',
      body: 'doomed node', importance: 1, createdAt: 1,
    }),
    /disk is full/,
  )
  assert.deepEqual(store.listNodes(), [], 'the failed node is not visible to listNodes()')
  assert.equal(unit.tables.nodes === undefined || Object.keys(unit.tables.nodes).length, 0)
  unit.putRecord = putRecord
  // The store stays usable: a later write still lands.
  const ok = await store.addNode({
    prefix: 'n', kind: 'episode', scope: 'session', sessionId: 's1',
    body: 'healthy node', importance: 1, createdAt: 2,
  })
  assert.equal(store.listNodes().length, 1)
  assert.equal(store.getNode(ok.id).body, 'healthy node')
  await store.close()
})

console.log(`\n${passed} checks passed`)
