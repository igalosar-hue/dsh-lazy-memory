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

console.log(`${passed} GC checks passed`)
