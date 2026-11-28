/**
 * Read-only Memory view state checks: pure JSON snapshot, no host/browser.
 * Run with: node test/ui-state.mjs
 */

import assert from 'node:assert/strict'
import { buildUIState } from '../lib/ui-state.js'
import { registerUIRoutes } from '../lib/ui-routes.js'

let passed = 0
function test(label, body) {
  try {
    body()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}\n${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  }
}

const NOW = 1_700_000_000_000
const nodes = [
  {
    id: 'n00001', kind: 'episode', tier: 'short', importance: 2,
    body: 'We decided the home store is always SQLite.',
    abstract: 'SQLite home store', title: 'decision', tags: ['sqlite', 'store'],
    scope: 'session', sessionId: 's1', spaceId: 'session:s1',
    createdAt: NOW - 2000, pinned: true, accessCount: 3,
  },
  {
    id: 'n00002', kind: 'fact', tier: 'long', importance: 3,
    body: 'The user prefers rule-based distillation over LLM calls.',
    abstract: 'rule-based default', tags: ['rules'],
    scope: 'permanent', sessionId: 's1', spaceId: '', createdAt: NOW - 9_000_000,
  },
  {
    id: 'n00003', kind: 'episode', tier: 'archived', importance: 0,
    body: 'An old note that was demoted to archived.',
    abstract: 'old note', tags: [], scope: 'session',
    sessionId: 's1', spaceId: 'session:s1', createdAt: NOW - 90_000_000,
  },
]

function build(overrides = {}) {
  return buildUIState({
    sessionId: 's1',
    cwd: '/work',
    nodes,
    blocks: [{ id: 'b1', sessionId: 's1', turn: 2, text: 'distilled block', createdAt: NOW - 1000 }],
    config: { distillMode: 'rules', indexMaxNodes: 40, injectIndexMaxTokens: 600 },
    gateState: {
      guard: {
        step: 4, windowSteps: 8,
        windows: { recalls: [{ step: 4, value: 1 }], traceNodes: [{ step: 4, value: 3 }] },
      },
    },
    now: NOW,
    ...overrides,
  })
}

test('snapshot is JSON-safe and marks ok', () => {
  const state = build()
  assert.equal(state.ok, true)
  assert.doesNotThrow(() => JSON.stringify(state))
  assert.equal(state.session.shortId.length > 0, true)
  assert.equal(state.session.cwd, '/work')
})

test('tier counters and totals reflect the visible nodes', () => {
  const state = build()
  assert.deepEqual(state.tiers, { short: 1, long: 1, archived: 1 })
  assert.equal(state.totals.nodes, 3)
  assert.equal(state.totals.blocks, 1)
  assert.equal(state.totals.pinned, 1)
})

test('index line, budgets and settings are reported', () => {
  const state = build()
  assert.equal(state.settings.distillMode, 'rules')
  assert.equal(state.index.lines > 0, true)
  assert.match(state.index.text, /Tiered memory index/)
  assert.equal(state.budgets.traceNodesThisWindow, 3)
  assert.equal(state.budgets.recallsThisWindow, 1)
  assert.equal(state.budgets.step, 4)
})

test('session lookup totals are reported and independent of the window counters', () => {
  const state = build({
    gateState: {
      guard: {
        step: 4, windowSteps: 8,
        windows: { recalls: [{ step: 4, value: 1 }], traceNodes: [{ step: 4, value: 3 }] },
      },
      lookups: { recalls: 12, search: 5, trace: 7 },
    },
  })
  assert.deepEqual(state.budgets.totalLookups, { recalls: 12, search: 5, trace: 7 })
  // The per-step counters stay as they were; the tally does not overwrite them.
  assert.equal(state.budgets.recallsThisWindow, 1)
  assert.equal(state.budgets.traceNodesThisWindow, 3)
})

test('session lookup totals default to zero when the gate has no tally yet', () => {
  assert.deepEqual(build().budgets.totalLookups, { recalls: 0, search: 0, trace: 0 })
})

test('node rows carry display fields, index membership and previews', () => {
  const state = build()
  const first = state.nodes.find(n => n.id === 'n00001')
  assert.equal(first.tier, 'short')
  assert.equal(first.value, 2)
  assert.equal(first.pinned, true)
  assert.equal(first.inIndex, true)
  assert.deepEqual(first.tags, ['sqlite', 'store'])
  assert.equal(first.ageMs, 2000)
  assert.match(first.body, /SQLite/)
})

test('long bodies are truncated for display but flagged', () => {
  const long = { ...nodes[0], id: 'n00004', body: 'x'.repeat(2000) }
  const state = build({ nodes: [...nodes, long] })
  const row = state.nodes.find(n => n.id === 'n00004')
  assert.equal(row.body.length, 1200)
  assert.equal(row.bodyTruncated, true)
})

test('recalls fall back to the flat guard counter (no window array)', () => {
  // Regression: gate keeps `recalls` as a flat per-step counter with no
  // `windows.recalls` array, so the panel used to report 0 forever.
  const state = build({
    gateState: {
      focus: new Set(),
      guard: { step: 5, windowSteps: 8, recalls: 3, overrides: 0, traceNodes: 0 },
    },
  })
  assert.equal(state.budgets.recallsThisWindow, 3)
  // A real window array still wins and is horizon-filtered, as before.
  const windowed = build({
    gateState: {
      focus: new Set(),
      guard: {
        step: 10, windowSteps: 4, recalls: 9,
        windows: { recalls: [{ step: 9, value: 2 }, { step: 2, value: 5 }] },
      },
    },
  })
  assert.equal(windowed.budgets.recallsThisWindow, 2)
})

test('empty input produces a stable empty dashboard', () => {
  const state = build({ nodes: [], blocks: [], gateState: {} })
  assert.deepEqual(state.tiers, { short: 0, long: 0, archived: 0 })
  assert.equal(state.nodes.length, 0)
  assert.equal(state.index.lines, 0)
  assert.equal(state.budgets.traceNodesThisWindow, 0)
})

test('node rows carry scope origin and external index markers', () => {
  const shared = {
    id: 'n00009', kind: 'episode', tier: 'short', importance: 1, body: 'another session note',
    abstract: 'shared note', scope: 'session', sessionId: 'other', spaceId: 'session:s1',
    createdAt: NOW - 100,
  }
  const state = build({ nodes: [...nodes, shared], config: { indexMaxNodes: 40, injectIndexMaxTokens: 600 } })
  const byId = Object.fromEntries(state.nodes.map(row => [row.id, row]))
  assert.equal(byId.n00001.origin, 'own')
  assert.equal(byId.n00002.origin, 'global') // permanent scope
  assert.equal(byId.n00009.origin, 'workspace') // other session in same space
  // The external marker is only set for nodes actually selected into the index
  // from the reserved slot; own/global nodes are never marked external.
  assert.equal(byId.n00001.external, false)
  assert.equal(byId.n00002.external, false)
  assert.equal(typeof byId.n00009.external, 'boolean')
})

test('index snapshot carries the maturity regime and external cap', () => {
  const state = build()
  assert.equal(['cold', 'steady', 'mature'].includes(state.index.regime), true)
  assert.equal(typeof state.index.externalCap, 'number')
})

test('maintenance report is passed through to the snapshot', () => {
  const report = { counts: { nodes: 3, orphans: 1, protectedOrphans: 1, pruneCandidates: 0, staleSessionNodes: 1, dangling: 0, cycles: 0 }, staleSessionNodes: ['n00003'] }
  const state = build({ maintenance: report })
  assert.deepEqual(state.maintenance, report)
  assert.equal(build().maintenance, null)
})

test('the routes are registered on exact paths and dispose cleanly', () => {
  const routes = new Map()
  const ctx = {
    webServer: { register(value) { routes.set(value.path, value); return () => { routes.delete(value.path) } } },
    get() { return undefined },
    sessions: { list() { return [] } },
  }
  const dispose = registerUIRoutes(ctx, {
    config: () => ({}), storeFor: async () => ({}),
    gateState: () => ({}), directoryOf: () => '/work',
  })
  assert.equal(routes.get('/lazymemory/state').kind, 'exact')
  assert.equal(routes.get('/lazymemory/action').kind, 'exact')
  dispose()
  assert.equal(routes.size, 0)
})

/** Minimal mock response capturing status, headers and body. */
function mockRes() {
  return {
    status: null, headers: null, body: null,
    get headersSent() { return this.status !== null },
    get writableEnded() { return this.body !== null },
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
}

/** Build a route with two live sessions pointing at two distinct stores. */
function routeFixture() {
  let route
  const sessionA = { id: 's1', header: { cwd: '/work/a' } }
  const sessionB = { id: 's2', header: { cwd: '/work/b' } }
  const storeA = {
    listNodes: () => [{ id: 'nA', body: 'alpha memory', tier: 'short', importance: 1, spaceId: 'session:s1', sessionId: 's1' }],
    listBlocks: () => [],
  }
  const storeB = {
    listNodes: () => [{ id: 'nB', body: 'beta memory', tier: 'short', importance: 1, spaceId: 'session:s2', sessionId: 's2' }],
    listBlocks: () => [],
  }
  const resolved = []
  const routes = new Map()
  const ctx = {
    webServer: { register(value) { routes.set(value.path, value); return () => {} } },
    // Fail closed unless a request explicitly carries authorization.
    get() { return { authorizeIndex: () => reqAuthorized } },
    sessions: { list() { return [sessionA, sessionB] } },
  }
  let reqAuthorized = false
  registerUIRoutes(ctx, {
    config: () => ({ distillMode: 'rules' }),
    storeFor: async (session) => { resolved.push(session.id); return session.id === 's1' ? storeA : storeB },
    gateState: () => ({}),
    directoryOf: (session) => session.header.cwd,
    compactionInfo: async () => ({ softCompaction: true, thresholdTokens: 150000, contextWindow: 262144 }),
  })
  return { route: routes.get('/lazymemory/state'), setAuthorized: (v) => { reqAuthorized = v }, resolved }
}

// Handler tests are async; run them sequentially before the summary line.
const asyncTests = []
function atest(label, body) {
  asyncTests.push((async () => {
    await body()
    passed += 1
    console.log(`ok   ${label}`)
  })().catch((error) => {
    console.error(`FAIL ${label}\n${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  }))
}

atest('handler reads the per-session store, not the home store', async () => {
  const { route, setAuthorized, resolved } = routeFixture()
  setAuthorized(true)
  const res = mockRes()
  await route.handler({ method: 'GET', url: '/lazymemory/state?sessionId=s2' }, res)
  assert.equal(res.status, 200)
  assert.deepEqual(resolved, ['s2'])
  const body = JSON.parse(res.body)
  assert.equal(body.nodes.length, 1)
  assert.equal(body.nodes[0].id, 'nB')
  assert.doesNotMatch(res.body, /alpha memory/)
  assert(body.maintenance && body.maintenance.counts, 'route must include the maintenance report')
  assert.equal(body.maintenance.counts.nodes, 1)
  assert.equal(body.nodes[0].origin, 'own')
  assert.equal(body.compaction?.thresholdTokens, 150000, 'state exposes the compaction diagnostic')
})

atest('handler honors auth, method guard and unknown sessions', async () => {
  const { route, setAuthorized } = routeFixture()
  const denied = mockRes()
  setAuthorized(false)
  await route.handler({ method: 'GET', url: '/lazymemory/state?sessionId=s1' }, denied)
  // The adapter answered nothing, so the route must answer 401 itself rather
  // than leaving the socket hanging.
  assert.equal(denied.status, 401)
  assert.equal(denied.body, JSON.stringify({ ok: false, error: 'unauthorized' }))

  setAuthorized(true)
  const wrongMethod = mockRes()
  await route.handler({ method: 'POST', url: '/lazymemory/state?sessionId=s1' }, wrongMethod)
  assert.equal(wrongMethod.status, 405)

  const missing = mockRes()
  await route.handler({ method: 'GET', url: '/lazymemory/state?sessionId=nope' }, missing)
  assert.equal(missing.status, 404)
})

atest('a failing compaction diagnostic never breaks the state snapshot', async () => {
  const routes = new Map()
  const session = { id: 's1', header: { cwd: '/work/a' } }
  const store = {
    listNodes: () => [{ id: 'nA', body: 'alpha memory', tier: 'short', importance: 1, spaceId: 'session:s1', sessionId: 's1' }],
    listBlocks: () => [],
  }
  const ctx = {
    webServer: { register(value) { routes.set(value.path, value); return () => {} } },
    get() { return { authorizeIndex: () => true } },
    sessions: { list() { return [session] } },
  }
  registerUIRoutes(ctx, {
    config: () => ({}),
    storeFor: async () => store,
    gateState: () => ({}),
    directoryOf: () => '/work/a',
    compactionInfo: async () => { throw new Error('without inject') },
  })
  const res = mockRes()
  await routes.get('/lazymemory/state').handler({ method: 'GET', url: '/lazymemory/state?sessionId=s1' }, res)
  assert.equal(res.status, 200, 'the optional diagnostic must not turn the route into a 500')
  const body = JSON.parse(res.body)
  assert.equal(body.compaction, null)
  assert.equal(body.nodes[0].id, 'nA', 'the real snapshot is still served')
})

atest('a denial the adapter already answered is not written twice', async () => {
  const sessionA = { id: 's1', header: { cwd: '/work/a' } }
  const routes = new Map()
  const ctx = {
    webServer: { register(value) { routes.set(value.path, value); return () => {} } },
    // Real adapters own the response: they write the 401 before returning false.
    get() {
      return {
        authorizeIndex(req, res) {
          res.writeHead(401, { 'content-type': 'text/plain' })
          res.end('nope')
          return false
        },
      }
    },
    sessions: { list() { return [sessionA] } },
  }
  registerUIRoutes(ctx, {
    config: () => ({}),
    storeFor: async () => ({ listNodes: () => [], listBlocks: () => [] }),
    gateState: () => ({}),
    directoryOf: (s) => s.header.cwd,
  })
  const res = mockRes()
  await routes.get('/lazymemory/state').handler({ method: 'GET', url: '/lazymemory/state?sessionId=s1' }, res)
  assert.equal(res.status, 401)
  assert.equal(res.body, 'nope', 'the adapter body must survive untouched')
})

atest('a throwing adapter still produces a 401 instead of a hung request', async () => {
  const sessionA = { id: 's1', header: { cwd: '/work/a' } }
  const routes = new Map()
  const ctx = {
    webServer: { register(value) { routes.set(value.path, value); return () => {} } },
    get() { return { authorizeIndex() { throw new Error('boom') } } },
    sessions: { list() { return [sessionA] } },
  }
  registerUIRoutes(ctx, {
    config: () => ({}),
    storeFor: async () => ({ listNodes: () => [], listBlocks: () => [] }),
    gateState: () => ({}),
    directoryOf: (s) => s.header.cwd,
  })
  const res = mockRes()
  await routes.get('/lazymemory/state').handler({ method: 'GET', url: '/lazymemory/state?sessionId=s1' }, res)
  assert.equal(res.status, 401)
})

atest('handler sets no-store JSON headers on success', async () => {
  const { route, setAuthorized } = routeFixture()
  setAuthorized(true)
  const res = mockRes()
  await route.handler({ method: 'GET', url: '/lazymemory/state?sessionId=s1' }, res)
  assert.equal(res.status, 200)
  assert.match(res.headers['content-type'], /application\/json/)
  assert.equal(res.headers['cache-control'], 'no-store')
})

await Promise.all(asyncTests)

console.log(`\nui-state checks passed (${passed})`)
