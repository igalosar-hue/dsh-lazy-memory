/**
 * Tests for the deterministic memory gate: activation, tier planning,
 * reminders, lookup budgets, and portable import/adopt.
 */

import assert from 'node:assert/strict'
import {
  activationScore, activationScoreForArchive, rankByActivation, planShortDemotion, planArchiving,
  overlapScore, planReminder,
} from '../lib/activation.js'
import { guardLookup, planExtensions, newGuardState, settleTrace } from '../lib/gate.js'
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

await test('perSessionUsage scores a node in the calling session, not the global total', () => {
  // A node hammered in session A carries a high global accessCount, but B
  // never used it. With the flag on, A scores high and B low; with it off,
  // both see the global aggregate (legacy behavior).
  const hot = node({
    accessCount: 50, lastAccessedAt: NOW,
    usage: {
      A: { accessCount: 50, missCount: 0, lastAccessedAt: NOW },
      B: { accessCount: 0, missCount: 3, lastAccessedAt: 0 },
    },
  })
  const cfgOn = { perSessionUsage: true }
  const cfgOff = { perSessionUsage: false }
  assert.ok(activationScore(hot, [hot], NOW, cfgOn, 'A') > activationScore(hot, [hot], NOW, cfgOn, 'B'))
  assert.equal(activationScore(hot, [hot], NOW, cfgOff, 'A'), activationScore(hot, [hot], NOW, cfgOff, 'B'))
  // Unknown session falls back to the global scalars, not to zero.
  assert.equal(activationScore(hot, [hot], NOW, cfgOn, 'C'), activationScore(hot, [hot], NOW, cfgOff, 'C'))
})

await test('archiving protects a node that is hot in any one session', () => {
  const hot = node({
    tier: 'long', createdAt: NOW - 40 * 86400000, lastAccessedAt: NOW - 40 * 86400000,
    missCount: 5,
    usage: {
      A: { accessCount: 50, missCount: 0, lastAccessedAt: NOW - 40 * 86400000 },
      B: { accessCount: 0, missCount: 5, lastAccessedAt: 0 },
    },
  })
  const cfg = { perSessionUsage: true }
  // Cold by B's signals alone, but activationForArchive takes the max, so it survives.
  assert.ok(activationScore(hot, [hot], NOW, cfg, 'B') <= 0.2)
  assert.ok(activationScoreForArchive(hot, [hot], NOW, cfg) > 0.2)
  const plan = planArchiving({
    nodes: [hot], now: NOW, archiveAfterMs: 2592000000, archiveActivationMax: 0.2,
    archiveMissMin: 3, archiveImportanceMax: 0, config: cfg,
  })
  assert.deepEqual(plan, [], 'a node hot in A is not archived')
})

await test('planShortDemotion scores each owner with its own usage signals', () => {
  // Two nodes in separate owner groups. A is hot only in session A's view,
  // B only in B's. With perSessionUsage on, per-owner budgeting ranks each
  // node by its own session's signals so a neighbour's coldness cannot evict it.
  const a = node({ id: 'n00001', sessionId: 'A', accessCount: 40, tokens: 100,
    usage: { A: { accessCount: 40, missCount: 0, lastAccessedAt: NOW } } })
  const b = node({ id: 'n00002', sessionId: 'B', accessCount: 40, tokens: 100,
    usage: { B: { accessCount: 40, missCount: 0, lastAccessedAt: NOW } } })
  const cfg = { perSessionUsage: true }
  const plan = planShortDemotion({
    nodes: [a, b], maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW,
    config: cfg, perOwner: true, sessionId: 'A',
  })
  // Each group keeps its own minShort node; neither is demoted just because the
  // other session's aggregate looks identical.
  assert.deepEqual(plan.demote, [])
})

await test('planReminder ranks by the calling session usage when enabled', () => {
  const hotInB = node({ id: 'n00001', accessCount: 50, title: 'deploy alpha',
    usage: {
      A: { accessCount: 50, missCount: 0, lastAccessedAt: NOW },
      B: { accessCount: 0, missCount: 2, lastAccessedAt: 0 },
    } })
  const hotInA = node({ id: 'n00002', accessCount: 50, title: 'deploy beta',
    usage: {
      A: { accessCount: 0, missCount: 2, lastAccessedAt: 0 },
      B: { accessCount: 50, missCount: 0, lastAccessedAt: NOW },
    } })
  const cfg = { perSessionUsage: true }
  const pick = (sessionId) => planReminder({
    nodes: [hotInB, hotInA], step: 6, everyNSteps: 6, cooldownSteps: 12,
    maxNodes: 1, maxTokens: 1000, query: '', now: NOW, config: cfg, sessionId,
  })
  assert.equal(pick('B')[0].id, 'n00002', 'B is reminded about the node hot in B')
  assert.equal(pick('A')[0].id, 'n00001', 'A is reminded about the node hot in A')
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
  const perOwner = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW, perOwner: true, sessionId: 'a' })
  assert.deepEqual(perOwner.demote.sort(), ['a00002', 'b00002'], 'each owner keeps its single hottest node')
})

await test('planShortDemotion puts permanent nodes in the running session\'s budget', () => {
  // A permanent node is shared, not a separate owner: it must compete inside the
  // session running the pass. Keying it to its own '__global' group gave the space
  // an extra budget of up to shortMaxNodes short nodes.
  const nodes = [
    node({ id: 'a00001', sessionId: 'a', scope: 'session', accessCount: 9, tokens: 100 }),
    node({ id: 'p00001', sessionId: '', scope: 'permanent', accessCount: 1, tokens: 100 }),
  ]
  const plan = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW, perOwner: true, sessionId: 'a' })
  // Both are in one group, so exactly one must go — and it is the colder one.
  assert.deepEqual(plan.demote, ['p00001'])
  // Without an owner id the pass cannot tell sessions apart, so it degrades to one
  // shared budget rather than inventing a key that would exempt the permanent node.
  const anonymous = planShortDemotion({ nodes, maxNodes: 1, maxTokens: 1000, minShort: 1, now: NOW, perOwner: true })
  assert.deepEqual(anonymous.demote, ['p00001'])
})

await test('planArchiving only archives old, unused, low-value long nodes', () => {
  const old = node({ id: 'n00001', tier: 'long', lastAccessedAt: NOW - 40 * 86400000, missCount: 4, importance: 0 })
  const fresh = node({ id: 'n00002', tier: 'long', lastAccessedAt: NOW, missCount: 4, importance: 0 })
  const important = node({ id: 'n00003', tier: 'long', lastAccessedAt: NOW - 40 * 86400000, missCount: 4, importance: 2 })
  const ids = planArchiving({ nodes: [old, fresh, important], now: NOW })
  assert.deepEqual(ids, ['n00001'])
})

await test('overlapScore separates query matches from cold nodes', () => {
  const matched = node({ id: 'n00002', tier: 'long', tags: ['deployment'] })
  const cold = node({ id: 'n00003', tier: 'long', tags: ['cooking'] })
  assert(overlapScore(matched, 'deployment issue') > 0)
  assert.equal(overlapScore(cold, 'deployment issue'), 0)
})

await test('planReminder respects cadence, cooldown, and budgets', () => {
  const nodes = [node({ id: 'n00001', accessCount: 3 }), node({ id: 'n00002', accessCount: 2 })]
  assert.equal(planReminder({ nodes, step: 5, everyNSteps: 6, now: NOW }).length, 0)
  const onStep = planReminder({ nodes, step: 6, everyNSteps: 6, maxNodes: 2, maxTokens: 300, now: NOW })
  assert.equal(onStep.length, 2)
  const cooled = planReminder({ nodes, step: 12, everyNSteps: 6, cooldownSteps: 12, maxNodes: 2, lastInjectedStep: { n00001: 6 }, now: NOW })
  assert(!cooled.some(n => n.id === 'n00001'))
})

await test('guardLookup allows any id but still budgets recall and charges the whole trace walk', () => {
  const cfg = {
    maxRecallsPerStep: 2, maxTraceNodesPerWindow: 6,
    maxBodyTokensPerStep: 1500, recallMaxChars: 4000, fullScanBudget: 500,
  }
  const state = { step: 3, turn: 1, recalls: 0, traceNodes: 0, bodyTokens: 0, seenIds: new Set() }
  // An id never injected, from an unrelated space, is still readable. Only the
  // per-step seen set and the body/recall budgets may stop a lookup.
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009', depth: 'value' }, cfg }), undefined)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009' }, cfg }) ?? '', /already loaded/)
  // No override budget exists: an override flag is simply ignored, not charged.
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', override: true, reason: 'needed', depth: 'value' }, cfg }), undefined)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00008', depth: 'body' }, cfg }) ?? '', /step recall budget exhausted|body-token budget/)
  const traceState = newGuardStateForTest()
  traceState.step = 4
  assert.equal(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 2 }, cfg }), undefined)
  assert.equal(traceState.traceNodes, 4)
  assert.match(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 2 }, cfg }) ?? '', /trace-node budget exhausted/)
  // A cap below the 8-hop desire-3 depth still denies, but the shipped default (8) admits it.
  assert.match(guardLookup({ state: newGuardStateForTest(), name: 'memory_trace', args: { desire: 3 }, cfg: { ...cfg, maxTraceNodesPerWindow: 6 } }) ?? '', /trace-node budget exhausted/)
  const desire3State = newGuardStateForTest()
  assert.equal(guardLookup({ state: desire3State, name: 'memory_trace', args: { desire: 3 }, cfg: { ...cfg, maxTraceNodesPerWindow: 8 } }), undefined)
  assert.equal(desire3State.traceNodes, 8)
})

await test('settleTrace refunds hops a walk never took', () => {
  const settings = {
    maxRecallsPerStep: 4, maxTraceNodesPerWindow: 8,
    maxBodyTokensPerStep: 1500, recallMaxChars: 4000, fullScanBudget: 500,
  }
  const state = newGuardStateForTest()
  state.step = 3
  assert.equal(guardLookup({ state, name: 'memory_trace', args: { desire: 3 }, cfg: settings }), undefined)
  // The ceiling was charged provisionally: 8 of the 8-node window.
  assert.equal(state.traceNodes, 8)
  // The walk stopped after 2 hops, so only 2 should remain charged.
  settleTrace({ state, visited: 2 })
  assert.equal(state.traceNodes, 2)
  assert.equal(state.pendingTrace, undefined)
  // The refund is what makes a second trace possible at all: before settling,
  // any further trace was denied because the ceiling had consumed the window.
  assert.equal(guardLookup({ state, name: 'memory_trace', args: { desire: 1 }, cfg: settings }), undefined)
  assert.equal(state.traceNodes, 4)
  // Settling the same call twice is a no-op rather than a double refund: the
  // second call finds no pending charge and leaves the counter alone.
  settleTrace({ state, visited: 1 })
  assert.equal(state.traceNodes, 3)
  settleTrace({ state, visited: 1 })
  assert.equal(state.traceNodes, 3)
  // A walk that used its whole budget refunds nothing.
  const full = newGuardStateForTest()
  full.step = 1
  guardLookup({ state: full, name: 'memory_trace', args: { desire: 1 }, cfg: settings })
  assert.equal(full.traceNodes, 2)
  settleTrace({ state: full, visited: 2 })
  assert.equal(full.traceNodes, 2)
})

function newGuardStateForTest() {  return { step: -1, turn: 1, recalls: 0, traceNodes: 0, bodyTokens: 0, seenIds: new Set(), overrides: 0 }
}

await test('maintainTiers archives tier and state together so GC can see the node', async () => {
  // Regression: archiving used to set only the tier, leaving state='active'.
  // lib/gc.js skips active nodes, so gate-archived memory was immortal and the
  // `[archived]` index marker was unreachable.
  const cfg = {
    tieringEnabled: true, shortMaxNodes: 8, shortMaxTokens: 4000, shortMinNodes: 1,
    // Archive everything: no wait, no activation ceiling, no miss floor.
    archiveAfterMs: 0, archiveActivationMax: Infinity, archiveMissMin: 0,
    archiveImportanceMax: 3, activationDecay: 0.15,
  }
  const gate = createGate(() => cfg)
  const stored = new Map()
  const nodes = [
    normalizeNode({ id: 'n00001', kind: 'fact', scope: 'session', sessionId: 's1', body: 'a', tier: 'long', state: 'active', createdAt: NOW, lastAccessedAt: NOW, importance: 0 }, 'n00001'),
    normalizeNode({ id: 'n00002', kind: 'fact', scope: 'session', sessionId: 's1', body: 'b', tier: 'long', state: 'active', createdAt: NOW, lastAccessedAt: NOW, importance: 0 }, 'n00002'),
  ]
  for (const n of nodes) stored.set(n.id, n)
  const store = {
    nodesForSession: () => [...stored.values()],
    setNodeTier: async (id, tier, extra = {}) => {
      const next = { ...stored.get(id), ...extra, tier }
      stored.set(id, next)
      return next
    },
  }
  const result = await gate.maintainTiers({ store, sessionId: 's1', spaceId: 'ws:proj', now: NOW })
  assert(result.archived.length > 0, 'expected the gate to archive at least one node')
  for (const id of result.archived) {
    assert.equal(stored.get(id).tier, 'archived')
    assert.equal(stored.get(id).state, 'archived', 'state must move with the tier or GC skips the node')
  }
  gate.forget()
})

await test('planStep opens a fresh guard window and tracks reminders per step', () => {
  const cfg = {
    tieringEnabled: true,
    reminderEveryNSteps: 6, reminderCooldownSteps: 12, reminderMaxNodes: 3,
    reminderMaxTokens: 300, reminderMaxPerWindow: 2, budgetWindowSteps: 8,
    shortMaxNodes: 8, shortMaxTokens: 4000, shortMinNodes: 1,
    archiveAfterMs: 999999999, archiveActivationMax: 0, archiveMissMin: 3, archiveImportanceMax: 0,
    activationDecay: 0.15, recallMaxChars: 4000,
  }
  const gate = createGate(() => cfg)
  const nodes = [node({ id: 'n00001', accessCount: 5 }), node({ id: 'n00002', accessCount: 4 })]
  const store = { nodesForSession: () => nodes }
  const first = gate.planStep({ store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 1, now: NOW })
  assert.equal(first.focus, undefined, 'planStep no longer publishes a focus allowlist')
  const g = first.state.guard
  assert.equal(g.step, first.state.globalStep)
  assert.equal(guardLookup({ state: g, name: 'memory_recall', args: { id: 'n00001', depth: 'value' }, cfg: { ...cfg, maxRecallsPerStep: 2, maxBodyTokensPerStep: 1500 } }), undefined)
  const second = gate.planStep({ store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 2, now: NOW })
  assert.equal(second.state.guard.recalls, 0, 'a new step resets the recall budget')
  gate.forget()
})

await test('a full scan is charged for the nodes it actually visits', () => {
  // Regression: full mode was charged a flat `min(fullScanBudget, 8)` while the
  // tool visits up to `fullScanBudget` (default 500) nodes. With a window wider
  // than 8 the flat charge under-billed the work: two scans of 500 nodes each
  // cost 16 of a 20-node window, so `maxTraceNodesPerWindow` bounded nothing.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 5, maxBodyTokensPerStep: 1500,
    maxTraceNodesPerWindow: 20, recallMaxChars: 4000, fullScanBudget: 500,
    fullScanPredictedMin: 3, fullScanDesireMin: 3,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:full')
  state.guard.step = 1
  assert.equal(
    guardLookup({ state: state.guard, name: 'memory_trace', args: { mode: 'full', desire: 3, predictedValue: 3 }, cfg }),
    undefined,
    'the first full scan is admitted',
  )
  // One full scan can visit the whole window, so a second must be denied. The
  // old flat charge of 8 would have admitted it (8 + 8 <= 20).
  assert.match(
    guardLookup({ state: state.guard, name: 'memory_trace', args: { mode: 'full', desire: 3, predictedValue: 3 }, cfg }) ?? '',
    /trace-node budget exhausted/,
    'a second full scan in the same window is denied',
  )
  gate.forget()
})

await test('the gate and the tool agree on when a trace is a full scan', () => {
  // Regression: gate.js hard-coded `predicted >= 3 && desire >= 3` while
  // chooseMode honoured fullScanPredictedMin / fullScanDesireMin. Lowering
  // either threshold made the tool run a full scan that the gate charged as a
  // chain walk, so the budget never saw the work.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 5, maxBodyTokensPerStep: 1500,
    maxTraceNodesPerWindow: 8, recallMaxChars: 4000, fullScanBudget: 500,
    fullScanPredictedMin: 2, fullScanDesireMin: 2,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:mode')
  state.guard.step = 1
  // desire 2 / predicted 2 is a full scan under the configured thresholds, so it
  // must be charged like one and exhaust the 8-node window on the first call.
  assert.equal(
    guardLookup({ state: state.guard, name: 'memory_trace', args: { desire: 2, predictedValue: 2 }, cfg }),
    undefined,
  )
  assert.match(
    guardLookup({ state: state.guard, name: 'memory_trace', args: { desire: 2, predictedValue: 2 }, cfg }) ?? '',
    /trace-node budget exhausted/,
    'the configured thresholds are honoured by the gate',
  )
  gate.forget()
})

await test('a source recall is priced from sourceMaxChars, not the body cap', () => {
  // Regression: `source` was charged recallMaxChars/4, the same as a body, while
  // renderRecall bounds a source read by sourceMaxChars (8000 by default against
  // a 4000-char body cap). The most expensive depth was therefore under-charged
  // and could overshoot the body-token budget.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 5, maxBodyTokensPerStep: 10000,
    maxTraceNodesPerWindow: 20, recallMaxChars: 4000, sourceMaxChars: 8000,
    fullScanBudget: 500, extensionEnabled: false,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:price')
  state.guard.step = 1
  assert.equal(
    guardLookup({ state: state.guard, name: 'memory_recall', args: { id: 'n00001', depth: 'source' }, cfg }),
    undefined,
  )
  // 8000/4 = 2000 charged, so a 10000-token step fits 5 sources (10000 exactly).
  // Under the old pricing the charge was 1000 and the budget would admit twice
  // as many reads as it could actually afford.
  const charged = state.guard.bodyTokens
  assert.equal(charged, 2000, 'the source depth is priced from sourceMaxChars')
  gate.forget()
})

await test('a source recall fits the default step budget', () => {
  // Regression: the source charge was raised to sourceMaxChars/4 (2000) but the
  // documented default maxBodyTokensPerStep is 1500, so every depth:'source'
  // recall was denied out of the box while still being advertised as valid.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 2, maxBodyTokensPerStep: 1500,
    maxTraceNodesPerWindow: 8, recallMaxChars: 4000, sourceMaxChars: 8000,
    fullScanBudget: 500, extensionEnabled: false,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s2', 'ws:price-default')
  state.guard.step = 1
  assert.equal(
    guardLookup({ state: state.guard, name: 'memory_recall', args: { id: 'n00001', depth: 'source' }, cfg }),
    undefined,
    'one source read is admitted under the default budget',
  )
  assert.equal(state.guard.bodyTokens, 1500, 'the charge is clamped to the step budget')
  assert.match(
    guardLookup({ state: state.guard, name: 'memory_recall', args: { id: 'n00002', depth: 'source' }, cfg }) ?? '',
    /body-token budget exhausted/,
    'a second source read still exhausts the budget',
  )
  gate.forget()
})

await test('an abstract recall is priced at the rendered cap', () => {
  // Regression: abstract was charged bodyCap/16 (250) while renderRecall bounds
  // it by recallMaxChars (4000 ~ 1000 tokens), a 4x under-charge.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 5, maxBodyTokensPerStep: 10000,
    maxTraceNodesPerWindow: 8, recallMaxChars: 4000, sourceMaxChars: 8000,
    fullScanBudget: 500, extensionEnabled: false,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s3', 'ws:abstract-price')
  state.guard.step = 1
  assert.equal(
    guardLookup({ state: state.guard, name: 'memory_recall', args: { id: 'n00001', depth: 'abstract' }, cfg }),
    undefined,
  )
  assert.equal(state.guard.bodyTokens, 1000, 'abstract is priced from the rendered cap')
  gate.forget()
})

await test('a space change mid-step does not reset the per-step budgets', () => {
  // Regression: stateOf rebuilt the whole state on a space change, resetting
  // guard.recalls, bodyTokens, seenIds and the trace windows, and rewinding
  // globalStep. spaceIdFor flips from privateSpaceFor(session.id) to the
  // workspace key as soon as a directory resolves, so ONE step can cross the
  // boundary and regain its entire budget.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 999, reminderMaxPerWindow: 0,
    budgetWindowSteps: 4, maxRecallsPerStep: 1, maxBodyTokensPerStep: 1500,
    maxTraceNodesPerWindow: 20, recallMaxChars: 4000, sourceMaxChars: 8000,
    fullScanBudget: 500, extensionEnabled: false,
  }
  const gate = createGate(() => cfg)
  const first = gate.stateOf('s1', 'private:s1')
  first.guard.step = 1
  first.globalStep = 7
  assert.equal(
    guardLookup({ state: first.guard, name: 'memory_recall', args: { id: 'n00001' }, cfg }),
    undefined,
    'the one allowed recall is spent',
  )
  const tokensBefore = first.guard.bodyTokens
  assert.ok(tokensBefore > 0)
  // Charge a trace-window entry and a PTC overlay before the space change.
  first.windows.traceNodes.push({ step: 7, value: 5 })
  first.callBudgets.set('call-1', { recalls: 1, bodyTokens: 250 })

  // Same session, same step, different space.
  const second = gate.stateOf('s1', 'ws:proj')
  assert.equal(second.guard, first.guard, 'the guard survives the space change')
  assert.equal(second.guard.bodyTokens, tokensBefore, 'the body-token charge survives')
  assert.ok(second.guard.seenIds.has('n00001'), 'the seen-id set survives')
  assert.equal(second.globalStep, 7, 'globalStep is not rewound')
  assert.equal(second.windows, first.windows, 'the sliding-window histories survive')
  assert.equal(second.windows.traceNodes.length, 1, 'the trace-window charge survives')
  assert.equal(second.callBudgets, first.callBudgets, 'PTC overlays survive')
  assert.equal(second.callBudgets.get('call-1').bodyTokens, 250, 'the overlay budget survives')
  assert.match(
    guardLookup({ state: second.guard, name: 'memory_recall', args: { id: 'n00002' }, cfg }) ?? '',
    /step recall budget exhausted/,
    'the budget is still exhausted after the space change',
  )
  gate.forget()
})

await test('a reminder never repeats a node the index already renders', () => {
  // Regression: planReminder chose from every visible node, so a node rendered
  // in this step's index could also be emitted as a reminder - the same line
  // paid for twice in one injection.
  const cfg = {
    tieringEnabled: true, reminderEveryNSteps: 1, reminderMaxPerWindow: 5,
    reminderCooldownSteps: 0, reminderMaxNodes: 3, reminderMaxTokens: 300,
    budgetWindowSteps: 20, maxRecallsPerStep: 5, maxBodyTokensPerStep: 1500,
    maxTraceNodesPerWindow: 20, recallMaxChars: 4000, sourceMaxChars: 8000,
    fullScanBudget: 500, extensionEnabled: false,
  }
  const visible = [
    node({ id: 'n00001', tier: 'short', title: 'already rendered' }),
    node({ id: 'n00002', tier: 'short', title: 'not rendered' }),
  ]
  const store = { nodesForSession: () => visible }
  const gate = createGate(() => cfg)
  // n00001 is in the index, so only n00002 may be reminded.
  const plan = gate.planStep({
    store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 1, indexIds: ['n00001'],
  })
  const reminded = plan.reminder.map(entry => entry.id)
  assert.deepEqual(reminded, ['n00002'], 'the visible node is not repeated')
  // Without indexIds the old behaviour is preserved for direct callers.
  const legacy = gate.planStep({ store, sessionId: 's2', spaceId: 'ws:proj', turn: 1, step: 1 })
  assert.ok(legacy.reminder.length > 0, 'direct callers still get reminders')
  gate.forget()
})

await test('cumulative lookup tally counts each tool and survives step resets', () => {
  const cfg = {
    tieringEnabled: true,
    reminderEveryNSteps: 999, reminderMaxPerWindow: 0, budgetWindowSteps: 4,
    maxRecallsPerStep: 5, maxBodyTokensPerStep: 1500, maxTraceNodesPerWindow: 20,
    recallMaxChars: 4000, fullScanBudget: 50,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:proj')
  assert.deepEqual(state.lookups, { recalls: 0, search: 0, trace: 0 })
  gate.recordLookup(state, 'memory_recall')
  gate.recordLookup(state, 'memory_recall')
  gate.recordLookup(state, 'memory_search')
  gate.recordLookup(state, 'memory_trace')
  gate.recordLookup(state, 'memory_write') // not a lookup
  assert.deepEqual(state.lookups, { recalls: 2, search: 1, trace: 1 })

  // A new step rebuilds the guard counters but not the session tally.
  const store = { nodesForSession: () => [] }
  const next = gate.planStep({ store, sessionId: 's1', spaceId: 'ws:proj', turn: 1, step: 2, now: NOW })
  assert.equal(next.state, state, 'the same session state object is reused')
  assert.deepEqual(state.lookups, { recalls: 2, search: 1, trace: 1 })
  gate.forget()
})

await test('a fresh session starts its tally at zero', () => {
  const gate = createGate(() => ({}))
  assert.deepEqual(gate.stateOf('s2', 'ws:other').lookups, { recalls: 0, search: 0, trace: 0 })
})

await test('a space change keeps the session tally', () => {
  const gate = createGate(() => ({}))
  const before = gate.stateOf('s3', 'session:s3')
  gate.recordLookup(before, 'memory_recall')
  const after = gate.stateOf('s3', 'ws:proj')
  assert.notEqual(after, before, 'a space change rebuilds the guard state')
  assert.deepEqual(after.lookups, { recalls: 1, search: 0, trace: 0 })
})

await test('trace budgets use a sliding step window, not turn boundaries', () => {
  const cfg = {
    tieringEnabled: true,
    reminderEveryNSteps: 999, reminderMaxPerWindow: 0, budgetWindowSteps: 4,
    maxRecallsPerStep: 5,
    maxBodyTokensPerStep: 1500, recallMaxChars: 4000,
    maxTraceNodesPerWindow: 6,
    fullScanBudget: 500, trivialFloor: 1, trivialGiveupHops: 5,
    fullScanPredictedMin: 3, fullScanDesireMin: 3,
    shortMaxNodes: 8, shortMaxTokens: 4000, shortMinNodes: 1,
    archiveAfterMs: 999999999, archiveActivationMax: 0, archiveMissMin: 3, archiveImportanceMax: 0,
    activationDecay: 0.15,
  }
  const gate = createGate(() => cfg)
  const store = { nodesForSession: () => [] }
  const step = (turn = 1) => gate.planStep({ store, sessionId: 's1', spaceId: 'ws:x', turn, step: 0, now: NOW })

  // A desire-2 chain trace charges 4 hops; one fits in the 6-node window.
  const s1 = step()
  for (let index = 0; index < 2; index += 1) {
    assert.equal(guardLookup({
      state: s1.state.guard, name: 'memory_recall',
      args: { id: `n0000${index + 1}`, depth: 'value' }, cfg,
    }), undefined)
  }
  assert.equal(guardLookup({
    state: s1.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, cfg,
  }), undefined)
  // Same turn, next step: the per-step recall allowance resets, but the trace
  // charge from global step 1 is still inside the 4-step window.
  const s2 = step()
  assert.equal(s2.state.guard.recalls, 0, 'per-step recall budget resets')
  assert.equal(s2.state.guard.seenIds.size, 0, 'per-step seen set resets')
  assert.match(guardLookup({
    state: s2.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, cfg,
  }) ?? '', /trace-node budget exhausted/)

  // Still same turn, but global step 5 is outside the window (5 - 1 >= 4), so
  // charges from step 1 expire — no new turn required.
  step(); step() // advance globalStep 3 -> 5
  const s5 = step()
  assert.equal(s5.state.globalStep, 5)
  assert.equal(s5.state.windows.traceNodes.length, 0, 'old charges leave the window')
  assert.equal(guardLookup({
    state: s5.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, cfg,
  }), undefined, 'a fresh window grants a fresh allowance without a new turn')

  // A new turn alone does not reset the window: s5's charge is still live at
  // global step 6 even though the turn number jumps to 10.
  const t1 = step(10)
  assert.equal(t1.state.guard.turn, 10)
  assert.match(guardLookup({
    state: t1.state.guard, name: 'memory_trace',
    args: { desire: 2, predictedValue: 0, mode: 'chain' }, cfg,
  }) ?? '', /trace-node budget exhausted/, 'a new turn does not reset the trace window')
  gate.forget()
})

await test('no config key can switch off the recall budgets', () => {
  // The old lookupGateEnabled escape hatch is gone: a model that knows an id may
  // always read it, but the volume caps apply unconditionally.
  const state = newGuardStateForTest()
  state.step = 1
  const cfg = { maxRecallsPerStep: 1, maxBodyTokensPerStep: 1000, recallMaxChars: 4000 }
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'a', depth: 'value' }, cfg }), undefined)
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'b', depth: 'value' }, cfg }) ?? '', /step recall budget exhausted/)
})

await test('spaceIdFor shares a folder by default and stays portable', () => {
  const ws = spaceIdFor({ id: 's1' }, { memoryScope: 'workspace', memorySpaceId: '' }, () => 'C:\\Work\\Proj\\')
  assert.match(ws, /^ws:c:\/work\/proj$/)
  const home = spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: 'MyPC' })
  assert.equal(home, 'home:MyPC')
  // The space is the working folder, not the store location: the shipped
  // default (home scope) must share a folder exactly as workspace scope does.
  // Regression: this used to fall through to `session:s1`, so every session got
  // a private space and cross-session sharing was unreachable by default.
  const defaultScope = spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: '' }, () => 'C:\\Work\\Proj\\')
  assert.equal(defaultScope, ws, 'both scopes resolve the same folder to the same space')
  // Two sessions in one folder share; another folder does not.
  const dirOf = () => 'C:\\Work\\Proj'
  assert.equal(
    spaceIdFor({ id: 's2' }, { memoryScope: 'home' }, dirOf),
    spaceIdFor({ id: 's3' }, { memoryScope: 'home' }, dirOf),
  )
  assert.notEqual(
    spaceIdFor({ id: 's2' }, { memoryScope: 'home' }, () => 'C:\\Work\\Other'),
    spaceIdFor({ id: 's3' }, { memoryScope: 'home' }, dirOf),
  )
  // An explicit name still wins over the folder, for a deliberate shared space.
  assert.equal(spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: 'Team' }, dirOf), 'home:Team')
  // ...but not in workspace scope, where the store is keyed by folder and a
  // name would hide every node already written under the folder space.
  assert.equal(spaceIdFor({ id: 's1' }, { memoryScope: 'workspace', memorySpaceId: 'Team' }, dirOf), ws)
  // No folder known: the legacy per-session space is the last resort.
  const legacy = spaceIdFor({ id: 's1' }, { memoryScope: 'home', memorySpaceId: '' })
  assert.equal(legacy, 'session:s1')
  assert.equal(spaceIdFor(undefined, { memoryScope: 'home', memorySpaceId: '' }), '')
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

await test('a node in a legacy session: space stays visible to its owner only', () => {
  // Stores written before folder spaces hold `session:<id>` nodes. Moving the
  // default to folder spaces must not make them disappear for their owner, and
  // must not leak them to a neighbour either.
  const own = node({ id: 'old1', sessionId: 's1', spaceId: 'session:s1' })
  const foreign = node({ id: 'old2', sessionId: 's2', spaceId: 'session:s2' })
  assert(visibleInSpace(own, 'ws:proj', 's1'), 'the owner still sees its legacy node')
  assert(!visibleInSpace(own, 'ws:proj', 's2'), 'a neighbour does not see it')
  assert(!visibleInSpace(foreign, 'ws:proj', 's1'), 'the reverse does not leak either')
  // A node already in the folder space is visible to both sessions there.
  const shared = node({ id: 'new1', sessionId: 's1', spaceId: 'ws:proj' })
  assert(visibleInSpace(shared, 'ws:proj', 's2'))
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
  
  extensionEnabled: true,
  extensionMinNeighborValue: 2,
  extensionMinNeighbors: 1,
  extensionMaxPerStep: 1,
  extensionBodyTokens: 1000,
  maxRecallsPerStep: 1,
  maxBodyTokensPerStep: 100,
  recallMaxChars: 400,
  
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
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', depth: 'value' }, cfg: EXT_CFG }) ?? '', /recall budget exhausted/)
  // With extend, the extra allowance admits it.
  assert.equal(guardLookup({ state, name: 'memory_recall', args: { id: 'n00001', depth: 'value', extend: true }, cfg: EXT_CFG }), undefined)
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
  assert.match(guardLookup({ state: mk(), name: 'memory_recall', args: { id: 'n00001', extend: true }, cfg: { ...EXT_CFG, extensionEnabled: false } }) ?? '', /extensions are disabled/)
  const capped = mk()
  capped.extensions = 1
  assert.match(guardLookup({ state: capped, name: 'memory_recall', args: { id: 'n00001', extend: true }, cfg: EXT_CFG }) ?? '', /extension budget exhausted/)
  const noNeighbours = mk()
  noNeighbours.extensionEligible = new Map([['n00001', ['n00002']]])
  noNeighbours.seenIds.add('n00002')
  assert.match(guardLookup({ state: noNeighbours, name: 'memory_recall', args: { id: 'n00001', extend: true }, cfg: EXT_CFG }) ?? '', /unvisited high-value neighbour/)
})

await test('extend never bypasses the recall or trace budgets', () => {
  const state = newGuardState()
  state.step = 0
  state.recalls = 1
  state.bodyTokens = 100
  state.extensionEligible = planExtensions({ nodes: extNodes, cfg: EXT_CFG, now: NOW })
  // An out-of-focus id is now readable like any other; extend does not change
  // that. Its neighbour requirement is still checked, so a node with no eligible
  // neighbours cannot use the extension to slip past the body budget.
  assert.match(guardLookup({ state, name: 'memory_recall', args: { id: 'n00009', extend: true }, cfg: EXT_CFG }) ?? '', /unvisited high-value neighbour/)
  const traceState = newGuardState()
  traceState.step = 0
  traceState.recalls = 1
  assert.match(guardLookup({ state: traceState, name: 'memory_trace', args: { desire: 3, extend: true }, cfg: { ...EXT_CFG, maxTraceNodesPerWindow: 1 } }) ?? '', /trace-node budget exhausted/)
})

// --- PTC batch-awareness -------------------------------------------------------
// PTC mode dispatches many tools inside one run_code call between two pre-steps.
// Each sub-call carries a shared rootCallId and a parent token. The budget must
// be keyed on that root call rather than on the pre-step, otherwise only the
// first two recalls in a whole batch succeed.

await test('budgetFor keeps native calls on the step guard', () => {
  const gate = createGate(() => ({}))
  const state = gate.stateOf('s1', 'ws:ptc')
  // No rootCallId at all (native / direct unit caller).
  assert.equal(gate.budgetFor(state, undefined), state.guard)
  assert.equal(gate.budgetFor(state, { name: 'memory_recall' }), state.guard)
  // A call with a callId but no parent token is a native model-direct call;
  // it must still share the single per-step allowance.
  assert.equal(gate.budgetFor(state, { name: 'memory_recall', callId: 'call-1' }), state.guard)
  assert.equal(gate.budgetFor(state, { name: 'memory_recall', callId: 'call-1', rootCallId: 'call-1' }), state.guard)
})

await test('budgetFor gives each PTC sub-call its own fresh allowance', () => {
  const gate = createGate(() => ({}))
  const state = gate.stateOf('s1', 'ws:ptc')
  state.guard.step = 3
  state.guard.windowSteps = 8
  const parent = Symbol('run')
  // All three calls are sub-dispatches of one run_code, each with a distinct
  // callId (the PTC executor builds `${rootCallId}:ptc:${n}`).
  const a1 = gate.budgetFor(state, { callId: 'run-1:ptc:1', rootCallId: 'run-1', parent })
  const a2 = gate.budgetFor(state, { callId: 'run-1:ptc:2', rootCallId: 'run-1', parent })
  const a1again = gate.budgetFor(state, { callId: 'run-1:ptc:1', rootCallId: 'run-1', parent })
  assert.equal(a1, a1again, 'the same sub-call resolves to the same budget')
  assert.notEqual(a1, a2, 'different sub-calls in one batch get different budgets')
  assert.notEqual(a1, state.guard, 'the per-call budget is separate from the step guard')
  assert.equal(a1.step, 3, 'the overlay inherits the step counter for windows')
  assert.equal(a1.windowSteps, 8)
})

await test('a PTC batch is not capped by the native per-step recall allowance', () => {
  const cfg = {
    tieringEnabled: true, recallMaxChars: 4000,
    maxRecallsPerStep: 2, maxBodyTokensPerStep: 1500,
    fullScanBudget: 500, maxTraceNodesPerWindow: 8,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:ptc')
  state.guard.step = 1
  const parent = Symbol('run')
  // Six recall calls in one run_code program: under a shared per-step budget
  // only two would succeed. Each callId gets its own allowance here.
  for (let n = 1; n <= 6; n += 1) {
    const exec = { callId: `run-1:ptc:${n}`, rootCallId: 'run-1', parent }
    const budget = gate.budgetFor(state, exec)
    assert.equal(guardLookup({ state: budget, name: 'memory_recall', args: { id: `n${n}`, depth: 'value' }, cfg }), undefined)
  }
  // The step guard was never charged; a native call still has its own budget.
  assert.equal(state.guard.recalls, 0)
  assert.equal(guardLookup({ state: state.guard, name: 'memory_recall', args: { id: 'native', depth: 'value' }, cfg }), undefined)
})

await test('a repeated PTC sub-call id cannot farm extra budget', () => {
  const cfg = {
    tieringEnabled: true, recallMaxChars: 4000,
    maxRecallsPerStep: 1, maxBodyTokensPerStep: 1500,
    fullScanBudget: 500, maxTraceNodesPerWindow: 8,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:ptc')
  state.guard.step = 1
  const exec = { callId: 'run-1:ptc:1', rootCallId: 'run-1', parent: Symbol('run') }
  const budget = gate.budgetFor(state, exec)
  assert.equal(guardLookup({ state: budget, name: 'memory_recall', args: { id: 'a', depth: 'value' }, cfg }), undefined)
  // A second call with the same id resolves to the same, now-exhausted budget.
  assert.match(guardLookup({ state: gate.budgetFor(state, exec), name: 'memory_recall', args: { id: 'b', depth: 'value' }, cfg }) ?? '', /recall budget exhausted/)
})

await test('PTC trace refund settles against the per-call budget it was charged on', () => {
  const cfg = {
    tieringEnabled: true, recallMaxChars: 4000,
    maxRecallsPerStep: 2, maxBodyTokensPerStep: 1500,
    fullScanBudget: 500, maxTraceNodesPerWindow: 8,
  }
  const gate = createGate(() => cfg)
  const state = gate.stateOf('s1', 'ws:ptc')
  state.guard.step = 1
  state.guard.windows = { overrides: [], traceNodes: [] }
  const sub = { callId: 'run-1:ptc:1', rootCallId: 'run-1', parent: Symbol('run') }
  const budget = gate.budgetFor(state, sub)
  // A desire-3 trace charges 8 hops up front; settle 2 actual hops.
  assert.equal(guardLookup({ state: budget, name: 'memory_trace', args: { desire: 3 }, cfg }), undefined)
  assert.equal(budget.traceNodes, 8)
  settleTrace({ state: budget, visited: 2 })
  assert.equal(budget.traceNodes, 2)
  assert.equal(budget.windows.traceNodes[0].value, 2, 'the window charge is refunded too')
})

console.log(`\n${passed} checks passed`)
