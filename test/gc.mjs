/**
 * Unit tests for the opt-in node expiry policy. Run with: node test/gc.mjs
 */
import assert from 'node:assert/strict'
import { planExpiry, applyExpiry, readGCAudit, GC_DEFAULTS, GC_AUDIT_KEY } from '../lib/gc.js'
import { registerUIRoutes } from '../lib/ui-routes.js'

let passed = 0
async function test(label, body) {
  try {
    await body()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}\n${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  }
}

const NOW = 1_700_000_000_000
const OLD = NOW - 60 * 86400000

function node(id, overrides = {}) {
  return {
    id, body: `body ${id}`, sessionId: 's-old', scope: 'session',
    tier: 'archived', state: 'parked', importance: 0,
    createdAt: OLD, lastAccessedAt: OLD, links: {}, ...overrides,
  }
}

function store(nodes) {
  const map = new Map(nodes.map(n => [n.id, n]))
  return {
    global: {},
    listNodes: () => [...map.values()],
    getNode: id => map.get(id),
    deleteNode: async id => map.delete(id),
    persistGlobal: async () => {},
  }
}

const seen = { 's-old': OLD, 's-live': NOW }
const cfg = { ...GC_DEFAULTS, gcEnabled: true, gcDryRun: true }

await test('defaults are opt-in and dry-run', () => {
  assert.equal(GC_DEFAULTS.gcEnabled, false)
  assert.equal(GC_DEFAULTS.gcDryRun, true)
  const s = store([node('n1')])
  const plan = planExpiry({ nodes: s.listNodes(), store: s, sessionSeen: seen, now: NOW })
  assert.equal(plan.enabled, false)
  assert.equal(plan.dryRun, true)
  assert.equal(plan.planned.length, 0)
})

await test('eligibility vetoes permanent, pinned, active, non-archived and valuable nodes', () => {
  const nodes = [
    node('ok'),
    node('global', { scope: 'permanent' }),
    node('pinned', { pinned: true }),
    node('active', { state: 'active' }),
    node('long', { tier: 'long' }),
    node('valuable', { importance: 3 }),
    node('live-session', { sessionId: 's-live' }),
  ]
  const plan = planExpiry({ nodes, sessionSeen: seen, now: NOW, config: cfg })
  assert.deepEqual(plan.planned.map(n => n.id), ['ok'])
})

await test('requireArchived=false and a higher ceiling widen eligibility', () => {
  const nodes = [node('long', { tier: 'long' }), node('mid', { importance: 2 })]
  const plan = planExpiry({
    nodes, sessionSeen: seen, now: NOW,
    config: { ...cfg, gcRequireArchived: false, gcMaxImportance: 2 },
  })
  assert.deepEqual(plan.planned.map(n => n.id), ['long', 'mid'])
})

await test('maxPerRun caps the plan and ordering is stable', () => {
  const nodes = Array.from({ length: 8 }, (_, i) => node(`n${i}`))
  const plan = planExpiry({ nodes, sessionSeen: seen, now: NOW, config: { ...cfg, gcMaxPerRun: 3 } })
  assert.equal(plan.planned.length, 3)
  assert.deepEqual(plan.planned.map(n => n.id), ['n0', 'n1', 'n2'])
})

await test('applyExpiry deletes only planned ids and writes an audit log', async () => {
  const s = store([node('n1'), node('n2')])
  const result = await applyExpiry({ store: s, planned: s.listNodes().slice(0, 1), now: NOW })
  assert.deepEqual(result.deleted, ['n1'])
  assert.equal(s.getNode('n1'), undefined)
  assert.equal(s.getNode('n2') !== undefined, true)
  const audit = readGCAudit(s)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].id, 'n1')
  assert.equal(audit[0].reason, 'expiry')
  assert.equal(audit[0].at, NOW)
  assert.deepEqual(s.global[GC_AUDIT_KEY], audit)
})

await test('GC route previews by default and applies only with explicit opt-in', async () => {
  const routes = {}
  const s = store([node('n1')])
  s.global.sessionSeen = seen
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [{ id: 's-old' }] },
  }, {
    config: () => ({ ...GC_DEFAULTS }), storeFor: async () => s,
    gateState: () => ({}), directoryOf: () => '',
  })
  const res = () => ({ status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b ?? '' } })
  const post = (url, body) => {
    const response = res()
    const chunks = [JSON.stringify(body)]
    return routes['/lazymemory/gc']({
      method: 'POST', url,
      [Symbol.asyncIterator]() {
        let i = 0
        return { next: async () => i < chunks.length ? { value: chunks[i++], done: false } : { done: true } }
      },
    }, response).then(() => response)
  }
  const disabled = await post('/lazymemory/gc?sessionId=s-old', {})
  assert.equal(disabled.status, 200)
  assert.equal(JSON.parse(disabled.body).enabled, false)

  // Re-register with GC enabled; preview never deletes.
  const s2 = store([node('n1')])
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [{ id: 's-old' }] },
  }, {
    config: () => ({ ...cfg, gcDryRun: false }), storeFor: async () => s2,
    gateState: () => ({}), directoryOf: () => '',
  })
  s2.global.sessionSeen = seen
  const preview = await post('/lazymemory/gc?sessionId=s-old', {})
  assert.equal(preview.status, 200)
  const previewBody = JSON.parse(preview.body)
  assert.equal(previewBody.applied, false)
  assert.equal(previewBody.candidates.length, 1)
  assert.equal(s2.getNode('n1') !== undefined, true, 'preview must not delete')
  const applied = await post('/lazymemory/gc?sessionId=s-old', { apply: true })
  assert.equal(JSON.parse(applied.body).applied, true)
  assert.equal(s2.getNode('n1'), undefined, 'explicit apply must delete')
})

await test('gcDryRun still wins over an explicit apply and says why', async () => {
  const routes = {}
  // gcEnabled + gcDryRun:true + {apply:true} is the trap: the route used to
  // answer applied:false with "preview only", and the client reported success.
  const s = store([node('n1')])
  s.global.sessionSeen = seen
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [{ id: 's-old' }] },
  }, {
    config: () => ({ ...cfg }), storeFor: async () => s,
    gateState: () => ({}), directoryOf: () => '',
  })
  const res = () => ({ status: 0, body: '', writeHead(s) { this.status = s }, end(b) { this.body = b ?? '' } })
  const post = (body) => {
    const response = res()
    const chunks = [JSON.stringify(body)]
    return routes['/lazymemory/gc']({
      method: 'POST', url: '/lazymemory/gc?sessionId=s-old',
      [Symbol.asyncIterator]() {
        let i = 0
        return { next: async () => i < chunks.length ? { value: chunks[i++], done: false } : { done: true } }
      },
    }, response).then(() => response)
  }
  const response = await post({ apply: true })
  const body = JSON.parse(response.body)
  assert.equal(body.applied, false, 'dry run must never delete')
  assert.equal(body.dryRun, true)
  assert.equal(s.getNode('n1') !== undefined, true, 'node must survive a dry run')
  assert.match(body.text, /gcDryRun/)
  assert.equal(body.candidates.length, 1)
  assert.equal(body.candidates[0].value, 0, 'candidates expose the effective value, not raw importance')
})

await test('the GC route only expires nodes the acting session can see', async () => {
  // Regression: the route planned over store.listNodes() with no visibility
  // filter, so session A could preview and delete session B's stale archived
  // nodes in a shared store even though its own panel never showed them.
  const routes = {}
  const mine = node('n1', { sessionId: 's-old', spaceId: 'ws:d:/work/mine' })
  const theirs = node('n2', { sessionId: 's-other', spaceId: 'ws:d:/work/other' })
  const s = store([mine, theirs])
  s.global.sessionSeen = { ...seen, 's-other': OLD }
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [{ id: 's-old' }] },
  }, {
    // workspace scope, so spaceIdFor derives `ws:<cwd>` and the two nodes above
    // really do belong to different spaces.
    config: () => ({ ...cfg, gcDryRun: false, memoryScope: 'workspace' }),
    storeFor: async () => s,
    gateState: () => ({}), directoryOf: () => 'D:\\work\\mine',
  })
  const res = () => ({ status: 0, body: '', writeHead(s2) { this.status = s2 }, end(b) { this.body = b ?? '' } })
  const post = (body) => {
    const response = res()
    const chunks = [JSON.stringify(body)]
    return routes['/lazymemory/gc']({
      method: 'POST', url: '/lazymemory/gc?sessionId=s-old',
      [Symbol.asyncIterator]() {
        let i = 0
        return { next: async () => i < chunks.length ? { value: chunks[i++], done: false } : { done: true } }
      },
    }, response).then(() => response)
  }
  const preview = JSON.parse((await post({})).body)
  assert.deepEqual(preview.candidates.map(c => c.id), ['n1'], 'only the visible node is a candidate')
  const applied = JSON.parse((await post({ apply: true })).body)
  assert.equal(applied.applied, true)
  assert.equal(s.getNode('n1'), undefined, 'the visible node is deleted')
  assert.equal(s.getNode('n2') !== undefined, true, "another space's node must survive")
})

await test('planExpiry prices activation against the full population, not a filtered subset', async () => {
  // A caller that pre-filters by visibility must still get the same effective
  // importance the panel shows. Here the subject looks like a value-0 node on
  // its own, but a node outside the caller's visible subset references it, which
  // raises its mechanical floor to 1 — so it must NOT be eligible at
  // gcMaxImportance:0. Pricing against the subset alone would wrongly expire it.
  const subject = node('n1')
  const referrer = node('x1', { sessionId: 's-other', spaceId: 'ws:other', links: { related: 'n1' } })
  const population = [subject, referrer]
  const cfgOn = { ...cfg, gcDryRun: false, gcMaxImportance: 0 }

  const subsetOnly = planExpiry({
    nodes: [subject], store: store(population), sessionSeen: seen, now: NOW, config: cfgOn,
  })
  assert.deepEqual(subsetOnly.planned.map(n => n.id), ['n1'],
    'pricing against the subset alone hides the incoming reference')

  const withPopulation = planExpiry({
    nodes: [subject], allNodes: population, store: store(population),
    sessionSeen: seen, now: NOW, config: cfgOn,
  })
  assert.deepEqual(withPopulation.planned.map(n => n.id), [],
    'the incoming reference raises the floor above gcMaxImportance')
})

await test('an empty session enumeration is treated as unknown, not as absence', () => {
  // Regression: `enumerate()` returned `new Set()` whenever listSessions()
  // resolved to []. An empty-but-known set is not "unknown": every owner became
  // positively gone, the gcUnseenMs protection was skipped, and the first run
  // planned deletion of an archived node belonging to a LIVE session.
  const s = store([node('n1', { sessionId: 's-live' })])
  // s-live was seen just now, so only the bypass could make it eligible.
  const empty = planExpiry({
    nodes: s.listNodes(), store: s, sessionSeen: seen, knownSessions: new Set(), now: NOW, config: cfg,
  })
  assert.equal(empty.planned.length, 0, 'an empty enumeration proves nothing')

  const unknown = planExpiry({
    nodes: s.listNodes(), store: s, sessionSeen: seen, knownSessions: undefined, now: NOW, config: cfg,
  })
  assert.equal(unknown.planned.length, 0, 'an unknown enumeration proves nothing')

  // Positive evidence: the owner is absent from a non-empty enumeration.
  const absent = planExpiry({
    nodes: s.listNodes(), store: s, sessionSeen: seen, knownSessions: new Set(['someone-else']), now: NOW, config: cfg,
  })
  assert.equal(absent.planned.length, 1, 'a non-empty enumeration that lacks the owner is real evidence')
})

await test('a live session present in the enumeration is never planned', () => {
  const s = store([node('n1', { sessionId: 's-live' })])
  const plan = planExpiry({
    nodes: s.listNodes(), store: s, sessionSeen: seen,
    knownSessions: new Set(['s-live', 'other']), now: NOW, config: cfg,
  })
  assert.equal(plan.planned.length, 0)
})

console.log(`${passed} GC checks passed`)
