/**
 * Tests for the block-level tools: `memory_swap`, `memory_promote`,
 * `memory_forget` and `memory_distill`.
 *
 * These tools had no direct coverage, which is why session scoping and the
 * below-floor distill path went unnoticed. The store is a plain in-memory fake
 * so each test states exactly what the tool is allowed to touch.
 *
 * Run with: node test/tools.mjs
 */

import assert from 'node:assert/strict'
import { createToolDefinitions } from '../lib/tools.js'
import { DEFAULTS } from '../lib/settings.js'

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

/** A block record. */
function block(id, sessionId, overrides = {}) {
  return {
    id, sessionId, turn: 1, fromSeq: 0, toSeq: 1, text: `text of ${id}`,
    tokens: 3, createdAt: 1, state: 'active', provider: '', model: '', memoryId: '',
    ...overrides,
  }
}

/**
 * An in-memory store exposing only what the block tools use.
 * @param {any[]} blocks - initial blocks.
 * @returns {any} the fake store.
 */
function fakeStore(blocks) {
  const blockMap = new Map(blocks.map(entry => [entry.id, entry]))
  const memoryMap = new Map()
  const calls = { deleted: [], promoted: [], swapped: [] }
  return {
    calls,
    listBlocks: () => [...blockMap.values()],
    getBlock: id => blockMap.get(id),
    getMemory: id => memoryMap.get(id),
    findMemoryBySource: id => [...memoryMap.values()].find(memory => memory.sourceBlock === id),
    async addMemory(input) {
      const memory = { id: `m${String(memoryMap.size + 1).padStart(5, '0')}`, text: input.text, sourceBlock: input.sourceBlock, state: 'active', createdAt: 1 }
      memoryMap.set(memory.id, memory)
      calls.promoted.push(memory.id)
      return memory
    },
    async setBlockState(id, state, extra) {
      const current = blockMap.get(id)
      if (current === undefined) return undefined
      const next = { ...current, ...(extra ?? {}), state }
      blockMap.set(id, next)
      calls.swapped.push([id, state])
      return next
    },
    async deleteBlock(id) {
      if (!blockMap.has(id)) return false
      blockMap.delete(id)
      calls.deleted.push(id)
      return true
    },
    async deleteMemory(id) { return memoryMap.delete(id) },
    blocks: () => [...blockMap.values()],
    memories: () => [...memoryMap.values()],
  }
}

/**
 * Build the tool set over a fake store.
 * @param {any} store - fake store.
 * @param {any} [runtime] - distill runtime override.
 * @returns {any[]} the tool definitions.
 */
function toolsFor(store, runtime = {}) {
  return createToolDefinitions({
    resolveStore: async () => store,
    runtime: { distillNow: async () => ({ block: { id: 'b1', text: 'x', state: 'active' } }), ...runtime },
    config: () => DEFAULTS,
  })
}

/** Execution context for one session. */
const execAs = sessionId => ({ agent: { session: { id: sessionId } } })

// ---------------------------------------------------------------------------
// memory_swap
// ---------------------------------------------------------------------------

await test('memory_swap refuses ids that belong to another session', async () => {
  // Regression: the `ids` branch filtered only by type, so one session could
  // swap another session's blocks even though `all: true` was session-scoped.
  const store = fakeStore([block('b00001', 's-other'), block('b00002', 's-me')])
  const swap = toolsFor(store).find(t => t.name === 'memory_swap')
  await assert.rejects(
    () => swap.execute({ ids: ['b00001'], state: 'parked' }, execAs('s-me')),
    /no supplied block id belongs to this session/,
  )
  assert.deepEqual(store.calls.swapped, [], 'the foreign block is untouched')
  assert.equal(store.getBlock('b00001').state, 'active')
})

await test('memory_swap changes only the caller\'s blocks from a mixed id list', async () => {
  const store = fakeStore([block('b00001', 's-other'), block('b00002', 's-me')])
  const swap = toolsFor(store).find(t => t.name === 'memory_swap')
  const result = await swap.execute({ ids: ['b00001', 'b00002'], state: 'parked' }, execAs('s-me'))
  assert.deepEqual(store.calls.swapped, [['b00002', 'parked']])
  assert.equal(store.getBlock('b00001').state, 'active', 'the foreign block keeps its state')
  assert.match(result.text, /b00002/)
})

await test('memory_swap with all:true only touches the calling session', async () => {
  const store = fakeStore([block('b00001', 's-other'), block('b00002', 's-me')])
  const swap = toolsFor(store).find(t => t.name === 'memory_swap')
  await swap.execute({ all: true, state: 'parked' }, execAs('s-me'))
  assert.deepEqual(store.calls.swapped, [['b00002', 'parked']])
})

// ---------------------------------------------------------------------------
// memory_promote
// ---------------------------------------------------------------------------

await test('memory_promote refuses another session\'s block', async () => {
  // Regression: a bare getBlock let any session promote a foreign block into
  // PERMANENT memory, which is rendered in every later session.
  const store = fakeStore([block('b00001', 's-other')])
  const promote = toolsFor(store).find(t => t.name === 'memory_promote')
  await assert.rejects(
    () => promote.execute({ id: 'b00001' }, execAs('s-me')),
    /unknown block id b00001/,
  )
  assert.deepEqual(store.calls.promoted, [], 'nothing became permanent')
  assert.equal(store.memories().length, 0)
})

await test('memory_promote still promotes the caller\'s own block', async () => {
  const store = fakeStore([block('b00001', 's-me')])
  const promote = toolsFor(store).find(t => t.name === 'memory_promote')
  const result = await promote.execute({ id: 'b00001' }, execAs('s-me'))
  assert.equal(store.memories().length, 1)
  assert.match(result.text, /Promoted b00001/)
})

// ---------------------------------------------------------------------------
// memory_forget
// ---------------------------------------------------------------------------

await test('memory_forget refuses to delete another session\'s block', async () => {
  // Regression: deleteBlock ran on any id, so one session could delete another
  // session's stored transcript outright.
  const store = fakeStore([block('b00001', 's-other')])
  const forget = toolsFor(store).find(t => t.name === 'memory_forget')
  const result = await forget.execute({ id: 'b00001', kind: 'block' }, execAs('s-me'))
  assert.deepEqual(store.calls.deleted, [], 'nothing was deleted')
  assert.equal(store.getBlock('b00001').id, 'b00001')
  assert.match(result.text, /nothing deleted/)
})

await test('memory_forget deletes the caller\'s own block', async () => {
  const store = fakeStore([block('b00001', 's-me')])
  const forget = toolsFor(store).find(t => t.name === 'memory_forget')
  const result = await forget.execute({ id: 'b00001', kind: 'block' }, execAs('s-me'))
  assert.deepEqual(store.calls.deleted, ['b00001'])
  assert.match(result.text, /Deleted block b00001/)
})

// ---------------------------------------------------------------------------
// memory_distill
// ---------------------------------------------------------------------------

await test('memory_distill reports a below-floor turn without garbled output', async () => {
  // Regression: a delegated turn below `delegatedMinImportance` yields
  // `{ignored, text}` with no block fields, and the tool rendered
  // "Distilled undefined from turn undefined ... State: undefined".
  const store = fakeStore([])
  const tools = toolsFor(store, {
    distillNow: async () => ({ block: { ignored: 'below the importance floor', text: 'raw turn text' } }),
  })
  const distill = tools.find(t => t.name === 'memory_distill')
  const result = await distill.execute({ turn: 3 }, execAs('s-me'))
  assert.match(result.text, /Nothing stored/, 'the reason is stated')
  assert.match(result.text, /below the importance floor/)
  assert.doesNotMatch(result.text, /undefined/, 'no undefined leaks into the message')
})

await test('memory_distill renders a real block normally', async () => {
  const store = fakeStore([])
  const tools = toolsFor(store, {
    distillNow: async () => ({ block: { id: 'b00009', turn: 4, text: 'stored body', state: 'active' } }),
  })
  const distill = tools.find(t => t.name === 'memory_distill')
  const result = await distill.execute({ turn: 4 }, execAs('s-me'))
  assert.doesNotMatch(result.text, /undefined/)
  assert.match(result.text, /b00009/)
})

console.log(`\n${passed} tool checks passed`)
