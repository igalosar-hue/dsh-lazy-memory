/**
 * Tests for the deterministic memory gate: activation, tier planning,
 * reminders, focus sets, lookup budgets, and portable import/adopt.
 */

import assert from 'node:assert/strict'
import {
  activationScore, rankByActivation, planShortDemotion, planArchiving,
  overlapScore, planReminder, buildFocusSet,
} from '../lib/activation.js'
import { guardLookup, planExtensions, newGuardState } from '../lib/gate.js'
import { createGate } from '../lib/gate.js'
import { normalizeNode, visibleInSpace, spaceIdFor, NODE_SCHEMA_VERSION } from '../lib/nodes.js'
import { exportDocument, normalizeDocument, adoptSpace, applyDocument } from '../lib/portability.js'

let passed = 0
async function test(label, body) {
  try { await body(); passed += 1; console.log(`ok   ${label}`) } catch (error) {
    console.error(`FAIL ${label}`); console.error(error); process.exitCode = 1
  }
}

const NOW = 1_700_000_000_000
const node = (overrides = {}) => normalizeNode({
  id: 'n00001', kind: 'episode', scope: 'session', sessionId: 's1', body: 'alpha beta gamma',
  title: 'alpha beta', abstract: 'gamma delta', tags: ['alpha', 'gamma'], tier: 'short',
  createdAt: NOW, lastAccessedAt: NOW, importance: 1, ...overrides,
}, overrides.id ?? 'n00001')

await test('activation rises with accesses, importance, permanence, and pins', () => {
  const base = node({ accessCount: 0 })
  const used = node({ accessCount: 5 })
  const important = node({ importance: 3 })
  const permanent = node({ scope: 'permanent' })
  const pinned = node({ pinned: true })
  assert(activationScore(used, [used], NOW) > activationScore(base, [base], NOW))
  assert(activationScore(important, [important], NOW) > activationScore(base, [base], NOW))
  assert(activationScore(permanent, [permanent], NOW) > activationScore(base, [base], NOW))
  assert.equal(activationScore(pinned, [pinned], NOW), Infinity)
})

await test('activation decays with age and misses', () => {
  const fresh = node({ lastAccessedAt: NOW })
  const old = node({ lastAccessedAt: NOW - 30 * 3600000 })
  const missed = node({ missCount: 5 })
  assert(activationScore(fresh, [fresh], NOW) > activationScore(old, [old], NOW))
  assert(activationScore(fresh, [fresh], NOW) > activationScore(missed, [missed], NOW))
})

await test('incoming references raise activation deterministically', () => {
  const target = node({ id: 'n00001' })
  const alone = activationScore(target, [target], NOW)
  const referrer = node({ id: 'n00002', links: { related: 'n00001' } })
  const linked = activationScore(target, [target, referrer], NOW)
  assert(linked > alone)
})

await test('rankByActivation is stable and pins first', () => {
  const a = node({ id: 'n00001', accessCount: 1 })
  const b = node({ id: 'n00002', accessCount: 4 })
  const pin = node({ id: 'n00003', pinned: true })
  const ranked = rankByActivation([a, pin, b], { now: NOW })
  assert.equal(ranked[0].id, 'n00003')
  assert.equal(ranked[1].id, 'n00002')
})

await test('planShortDemotion keeps the hottest nodes and ignores importance', () => {
  const nodes = [
    node({ id: 'n00001', accessCount: 1, tokens: 100 }),
    node({ id: 'n00002', accessCount: 9, tokens: 100 }),
    node({ id: 'n00003', accessCount: 5, tokens: 100, importance: 3 }),
  ]
  const plan = planShortDemotion({ nodes, maxNodes: 2, maxTokens: 1000, minShort: 1, now: NOW })
  assert.deepEqual(plan.demote, ['n00001'])
  assert(!plan.demote.includes('n00002'), 'hottest node kept')
})

await test('planShortDemotion demotes a high-importance node when it is coldest', () => {
  const nodes = [
    node({ id: 'n00001', accessCount: 0, tokens: 100, importance: 3 }),
    node({ id: 'n00002', accessCount: 9, tokens: 100 }),
  ]
  const plan = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW })
  assert.deepEqual(plan.demote, ['n00001'], 'importance does not protect short -> long')
})

await test('planShortDemotion never demotes a pinned node', () => {
  const nodes = [
    node({ id: 'n00001', accessCount: 0, tokens: 100, pinned: true }),
    node({ id: 'n00002', accessCount: 9, tokens: 100 }),
  ]
  const plan = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW })
  assert.deepEqual(plan.demote, [], 'only pinned candidate is exempt')
})

await test('planShortDemotion perOwner budgets each session independently', () => {
  const nodes = [
    node({ id: 'a00001', sessionId: 'a', accessCount: 9, tokens: 100 }),
    node({ id: 'a00002', sessionId: 'a', accessCount: 1, tokens: 100 }),
    node({ id: 'b00001', sessionId: 'b', accessCount: 9, tokens: 100 }),
    node({ id: 'b00002', sessionId: 'b', accessCount: 1, tokens: 100 }),
  ]
  const shared = planShortDemotion({ nodes, maxNodes: 3, maxTokens: 1000, minShort: 1, now: NOW })
  assert.equal(shared.demote.length, 1, 'global budget only needs to drop one node to fit three')
  const perOwner = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW, perOwner: true })
  assert.deepEqual(perOwner.demote.sort(), ['a00002', 'b00002'], 'each owner keeps its single hottest node')
})

await test('planArchiving only archives old, unused, low-value long nodes', () => {
  const old = node({ id: 'n00001', tier: 'long', lastAccessedAt: NOW - 40 * 86400000, missCount: 4, importance: 0 })
  const fresh = node({ id: 'n00002', tier: 'long', lastAccessedAt: NOW, missCount: 4, importance: 0 })
  const important = node({ id: 'n00003', tier: 'long', lastAccessedAt: NOW - 40 * 86400000, missCount: 4, importance: 2 })
  const ids = planArchiving({ nodes: [old, fresh, important], now: NOW })
  assert.deepEqual(ids, ['n00001'])
})

await test('overlapScore and buildFocusSet combine short nodes and long matches', () => {
  const short = node({ id: 'n00001', tier: 'short' })
  const matched = node({ id: 'n00002', tier: 'long', tags: ['deployment'] })
  const cold = node({ id: 'n00003', tier: 'long', tags: ['cooking'] })
  assert(overlapScore(matched, 'deployment issue') > 0)
  assert.equal(overlapScore(cold, 'deployment issue'), 0)
  const focus = buildFocusSet({ nodes: [short, matched, cold], query: 'deployment', now: NOW })
  assert(focus.has('n00001'))
  assert(focus.has('n00002'))
  assert(!focus.has('n00003'))
})

await test('planReminder respects cadence, cooldown, and budgets', () => {
  const nodes = [node({ id: 'n00001', accessCount: 3 }), node({ id: 'n00002', accessCount: 2 })]
  assert.equal(planReminder({ nodes, step: 5, everyNSteps: 6, now: NOW }).length, 0)
  const onStep = planReminder({ nodes, step: 6, everyNSteps: 6, maxNodes: 2, maxTokens: 300, now: NOW })
  assert.equal(onStep.length, 2)
  const cooled = planReminder({ nodes, step: 12, everyNSteps: 6, cooldownSteps: 12, maxNodes: 2, lastInjectedStep: { n00001: 6 }, now: NOW })
  assert(!cooled.some(n => n.id === 'n00001'))
})

await test('guardLookup denies out-of-focus ids and charges the whole trace walk', () => {
  const cfg = {
    lookupGateEnabled: true, maxRecallsPerStep: 2, maxTraceNodesPerWindow: 6,
    maxBodyTokensPerStep: 1500, overrideBudgetPerWindow: 1, recallMaxChars: 4000, fullScanBudget: 500,
  }
  const state = { step: 3, turn: 1, recalls: 0, traceNodes: 0, bodyTokens: 0, seenIds: new Set(), overrides: 0 }
  const focus = new Set(['n00001'])
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009' }, focus, cfg }) ?? '', /outside this step's focus/)
  // A value-depth lookup costs less, so two fit inside the body budget.
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', depth: 'value' }, focus, cfg }), undefined)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001' }, focus, cfg }) ?? '', /already loaded/)
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', override: true, reason: 'needed', depth: 'value' }, focus, cfg }), undefined)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009', override: true }, focus, cfg }) ?? '', /override budget exhausted/)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00008', depth: 'body' }, focus, cfg }) ?? '', /step recall budget exhausted|body-token budget|outside this step's focus/)
  const traceState = newGuardStateForTest()
  traceState.step = 4
  assert.equal(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 2 }, focus, cfg }), undefined)
  assert.equal(traceState.traceNodes, 4)
  assert.match(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 2 }, focus, cfg }) ?? '', /trace-node budget exhausted/)
  // A cap below the 8-hop desire-3 depth still denies, but the shipped default (8) admits it.
  assert.match(guardLookup({ state: newGuardStateForTest(), name: 'memory_trace', args: { desire: 3 }, focus: new Set(), cfg: { ...cfg, maxTraceNodesPerWindow: 6 } }) ?? '', /trace-node budget exhausted/)
  const desire3State = newGuardStateForTest()
  assert.equal(guardLookup({ state: desire3State, name: 'memory_trace', args: { desire: 3 }, focus: new Set(), cfg: { ...cfg, maxTraceNodesPerWindow: 8 } }), undefined)
  assert.equal(desire3State.traceNodes, 8)
})

function newGuardStateForTest() {
  return { step: -1, turn: 1, recalls: 0, traceNodes: 0, bodyTokens: 0, seenIds: new Set(), overrides: 0 }
}

await test('planStep opens a fresh guard window and tracks reminders per step', () => {
  const cfg = {
    tieringEnabled: true, lookupGateEnabled: true,
    reminderEveryNSteps: 6, reminderCooldownSteps: 12, reminderMaxNodes: 3,
    reminderMaxTokens: 300, reminderMaxPerWindow: 2, budgetWindowSteps: 8,
    focusShortMax: 8, focusMatchMax: 4,
    shortMaxNodes: 8, shortMaxTokens: 4000, shortMinNodes: 1,
    archiveAfterMs: 999999999, archiveActivationMax: 0, archiveMissMin: 3, archiveImportanceMax: 0,
    activationDecay: 0.15, recallMaxChars: 4000,
  }
  const gate = createGate(() => cfg)
  const nodes = [node({ id: 'n00001', accessCount: 5 }), node({ id: 'n00002', accessCount: 4 })]
  const store = { nodesForSession: () => nodes }
  const first = gate.planStep({ store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 1, now: NOW })
  assert(first.focus.size > 0)
  const g = first.state.guard
  assert.equal(g.step, first.state.globalStep)
  assert.equal(guardLookup({ state: g, name: 'memory_recall', args: { id: 'n00001', depth: 'value' }, focus: first.focus, cfg: { ...cfg, maxRecallsPerStep: 2, maxBodyTokensPerStep: 1500 } }), undefined)
  const second = gate.planStep({ store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 2, now: NOW })
  assert.equal(second.state.guard.recalls, 0, 'a new step resets the recall budget')
  gate.forget()
})

await test('lookup budgets use a sliding step window, not turn boundaries', () => {
  const cfg = {
    tieringEnabled: true, lookupGateEnabled: true,
    reminderEveryNSteps: 999, reminderMaxPerWindow: 0, budgetWindowSteps: 4,
    focusShortMax: 8, focusMatchMax: 4, maxRecallsPerStep: 5,
    maxBodyTokensPerStep: 1500, recallMaxChars: 4000,
    overrideBudgetPerWindow: 2, maxTraceNodesPerWindow: 6,
    fullScanBudget: 500, trivialFloor: 1, trivialGiveupHops: 5,
    fullScanPredictedMin: 3, fullScanDesireMin: 3,
    shortMaxNodes: 8, shortMaxTokens: 4000, shortMinNodes: 1,
    archiveAfterMs: 999999999, archiveActivationMax: 0, archiveMissMin: 3, archiveImportanceMax: 0,
    activationDecay: 0.15,
  }
  const gate = createGate(() => cfg)
  const store = { nodesForSession: () => [] }
  const focus = new Set(['n00001', 'n00002', 'n00003', 'n00004'])
  const step = (turn = 1) => gate.planStep({ store, sessionId: 's1', spaceId: 'ws:x', turn, step: 0, now: NOW })

  // Spend both overrides at global step 1.
  const s1 = step()
  for (const id of ['n00001', 'n00002']) {
    assert.equal(guardLookup({
      state: s1.state.guard, name: 'memory_recall',
      args: { id, depth: 'value', override: true, reason: 'test' }, focus, cfg,
    }), undefined)
  }
  // Same turn, next step: charges from global step 1 are still inside the
  // 4-step window.
  const s2 = step()
  assert.equal(s2.state.guard.recalls, 0, 'per-step recall budget resets')
  assert.equal(s2.state.guard.seenIds.size, 0, 'per-step seen set resets')
  assert.match(guardLookup({
    state: s2.state.guard, name: 'memory_recall',
    args: { id: 'n00003', depth: 'value', override: true, reason: 'test' }, focus, cfg,
  }) ?? '', /override budget exhausted/)

  // Still same turn, but global step 5 is outside the window (5 - 1 >= 4), so
  // charges from step 1 expire — no new turn required.
  step(); step() // advance globalStep 3 -> 5
  const s5 = step()
  const s5state = s5.state
  assert.equal(s5state.globalStep, 5)
  assert.equal(s5state.windows.overrides.length, 0, 'old charges leave the window')
  assert.equal(guardLookup({
    state: s5.state.guard, name: 'memory_recall',
    args: { id: 'n00004', depth: 'value', override: true, reason: 'test' }, focus, cfg,
  }), undefined, 'a fresh window grants a fresh allowance without a new turn')

  // Trace nodes obey the same window: a new turn alone does not reset them.
  const t1 = step(10)
  assert.equal(guardLookup({
    state: t1.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, focus, cfg,
  }), undefined)
  const t2 = step(11) // new turn, same window
  assert.match(guardLookup({
    state: t2.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, focus, cfg,
  }) ?? '', /trace-node budget exhausted/, 'a new turn does not reset the trace window')
  gate.forget()
})

await test('guardLookup is a no-op when disabled', () => {
  const state = newGuardStateForTest()
  state.step = 1
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'x' }, focus: new Set(), cfg: { lookupGateEnabled: false } }), undefined)
})

await test('spaceIdFor is portable for workspace and stable home names', () => {
  const ws = spaceIdFor({ id: 's1' }, { memoryScope: 'workspace', memorySpaceId: '' }, () => 'C:\\Work\\Proj\\')
  assert.match(ws, /^ws:c:\/work\/proj$/)
  const home = spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: 'MyPC' })
  assert.equal(home, 'home:MyPC')
  const legacy = spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: '' })
  assert.equal(legacy, 'session:s1')
})

await test('visibleInSpace includes permanent, same-space, and legacy same-session nodes', () => {
  const perm = node({ id: 'n1', scope: 'permanent' })
  const same = node({ id: 'n2', spaceId: 'ws:proj' })
  const legacy = node({ id: 'n3' })
  const other = node({ id: 'n4', spaceId: 'ws:other' })
  assert(visibleInSpace(perm, 'ws:proj', 's1'))
  assert(visibleInSpace(same, 'ws:proj', 's1'))
  assert(visibleInSpace(legacy, 'ws:proj', 's1'))
  assert(!visibleInSpace(other, 'ws:proj', 's1'))
})

await test('export/adopt/import moves memory without rewriting record ids', async () => {
  const doc = normalizeDocument({
    unit: { name: 'lazy_memory', version: 1 },
    tables: {
      nodes: { n00007: node({ id: 'n00007', scope: 'session' }) },
      blocks: {}, memories: {}, trace_failures: [],
    },
    global: { counter: { node: 7 }, schemaVersion: NODE_SCHEMA_VERSION },
  })
  const changed = adoptSpace(doc, 'ws:proj', 'new-session')
  assert.equal(changed.nodes, 1)
  assert.equal(doc.tables.nodes.n00007.spaceId, 'ws:proj')
  assert.equal(doc.tables.nodes.n00007.sessionId, 'new-session')
  assert.equal(doc.tables.nodes.n00007.source, null)

  const persisted = { blocks: {}, memories: {}, nodes: {}, trace_failures: {} }
  const store = {
    global: { counter: { node: 0, block: 0, memory: 0 } },
    blocks: new Map(), memories: new Map(), nodes: new Map(), traceFailures: [],
    unit: { putRecord: async (t, k, v) => { persisted[t][k] = v } },
    putNode: async (n) => { store.nodes.set(n.id, n); await store.unit.putRecord('nodes', n.id, n); return n },
    recordTraceFailure: async () => {},
    persistGlobal: async () => {},
  }
  const counts = await applyDocument(store, doc)
  assert.equal(counts.nodes, 1)
  assert.equal(store.getNode?.('n00007') ?? store.nodes.get('n00007').id, 'n00007')
  assert.equal(store.global.counter.node, 7)
})

await test('normalizeDocument rejects a foreign unit', () => {
  assert.throws(() => normalizeDocument({ unit: { name: 'other', version: 1 } }), /not lazy_memory/)
  assert.throws(() => normalizeDocument({ unit: { name: 'lazy_memory', version: 9 } }), /unsupported unit version/)
})

// ---- explicit, capped budget extensions -----------------------------------
const EXT_CFG = {
  lookupGateEnabled: true,
  extensionEnabled: true,
  extensionMinNeighborValue: 2,
  extensionMinNeighbors: 1,
  extensionMaxPerStep: 1,
  extensionBodyTokens: 1000,
  maxRecallsPerStep: 1,
  maxBodyTokensPerStep: 100,
  recallMaxChars: 400,
  overrideBudgetPerWindow: 2,
  budgetWindowSteps: 8,
}

const highNode = (id, importance, links = {}) => node({ id, importance, links })
const extNodes = [
  highNode('n00001', 1, { child: ['n00002'] }),
  highNode('n00002', 3),
  highNode('n00003', 0), // no link from n00001, so no incoming-reference floor
]

await test('planExtensions maps only nodes with high-value neighbours', () => {
  const map = planExtensions({ nodes: extNodes, cfg: EXT_CFG, now: NOW })
  assert.deepEqual(map.get('n00001'), ['n00002'])
  assert.equal(map.has('n00002'), false)
  assert.equal(map.has('n00003'), false)
})

await test('planExtensions is empty when the feature is off or no high-value neighbours', () => {
  assert.equal(planExtensions({ nodes: extNodes, cfg: { ...EXT_CFG, extensionEnabled: false } }).size, 0)
  assert.equal(planExtensions({ nodes: [highNode('a', 1), highNode('b', 1)], cfg: EXT_CFG }).size, 0)
})

await test('explicit extend relaxes only recall/body budgets when neighbours qualify', () => {
  const state = newGuardState()
  state.step = 0
  state.recalls = 1 // ordinary budget already exhausted
  state.bodyTokens = 100
  state.extensionEligible = planExtensions({ nodes: extNodes, cfg: EXT_CFG, now: NOW })
  const focus = new Set(['n00001'])
  // Without extend it is denied.
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', depth: 'value' }, focus, cfg: EXT_CFG }) ?? '', /recall budget exhausted/)
  // With extend, the extra allowance admits it.
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', depth: 'value', extend: true }, focus, cfg: EXT_CFG }), undefined)
  assert.equal(state.extensions, 1)
})

await test('extend is denied when disabled, over cap, or without high-value unvisited neighbours', () => {
  const mk = () => {
    const s = newGuardState()
    s.step = 0
    s.recalls = 1
    s.bodyTokens = 100
    s.extensionEligible = planExtensions({ nodes: extNodes, cfg: EXT_CFG, now: NOW })
    return s
  }
  const focus = new Set(['n00001'])
  assert.match(guardLookup({ state: mk(), name: 'memory_recall', args: { id: 'n00001', extend: true }, focus, cfg: { ...EXT_CFG, extensionEnabled: false } }) ?? '', /extensions are disabled/)
  const capped = mk()
  capped.extensions = 1
  assert.match(guardLookup({ state: capped, name: 'memory_recall', args: { id: 'n00001', extend: true }, focus, cfg: EXT_CFG }) ?? '', /extension budget exhausted/)
  const noNeighbours = mk()
  noNeighbours.extensionEligible = new Map([['n00001', ['n00002']]])
  noNeighbours.seenIds.add('n00002')
  assert.match(guardLookup({ state: noNeighbours, name: 'memory_recall', args: { id: 'n00001', extend: true }, focus, cfg: EXT_CFG }) ?? '', /unvisited high-value neighbour/)
})

await test('extend never bypasses focus, override, or trace budgets', () => {
  const state = newGuardState()
  state.step = 0
  state.recalls = 1
  state.bodyTokens = 100
  state.extensionEligible = planExtensions({ nodes: extNodes, cfg: EXT_CFG, now: NOW })
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009', extend: true }, focus: new Set(), cfg: EXT_CFG }) ?? '', /outside this step's focus/)
  const traceState = newGuardState()
  traceState.step = 0
  traceState.recalls = 1
  assert.match(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 3, extend: true }, focus: new Set(), cfg: { ...EXT_CFG, maxTraceNodesPerWindow: 1 } }) ?? '', /trace-node budget exhausted/)
})

console.log(`\n${passed} checks passed`)
