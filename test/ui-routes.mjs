/**
 * Tests for the GUI route hardening: the POST body cap, and the audit groups the
 * state route hands the panel.
 *
 * These pin behaviour that had no coverage: the routes buffered any body size,
 * and the panel was given audit entries for nodes it could not act on.
 *
 * Run with: node test/ui-routes.mjs
 */

import assert from 'node:assert/strict'
import { registerUIRoutes } from '../lib/ui-routes.js'
import { normalizeNode, spaceIdFor } from '../lib/nodes.js'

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

const NOW = 1_700_000_000_000

/**
 * A minimal store fake: the routes only read nodes, blocks and globals.
 * @param {any[]} nodes - node records.
 * @returns {any} store fake.
 */
function store(nodes) {
  return {
    listNodes: () => nodes,
    listBlocks: () => [],
    global: {},
    nodesForSession: () => nodes,
  }
}

/**
 * Register the routes and return a POST helper.
 * @param {any} session - the live session record.
 * @param {any} s - the store.
 * @returns {{post: Function, get: Function}} helpers.
 */
function mount(session, s) {
  const routes = {}
  registerUIRoutes({
    webServer: { register: (spec) => { routes[spec.path] = spec.handler; return () => {} } },
    sessions: { list: () => [session] },
  }, {
    config: () => ({ gcEnabled: false, maintenanceReportLimit: 100 }),
    storeFor: async () => s,
    gateState: () => ({}),
    // Must match PROJ_SPACE, or the route derives a different space and every
    // node looks out of scope.
    directoryOf: () => session.cwd,
  })
  const res = () => ({
    status: 0, body: '', headers: {},
    writeHead(status) { this.status = status },
    setHeader(name, value) { this.headers[name] = value },
    end(chunk) { this.body = chunk ?? '' },
  })
  const request = (path, { method, chunks, headers }) => {
    const response = res()
    // Routes are registered by bare path; the query string stays on `req.url`.
    const routePath = path.split('?')[0]
    return routes[routePath]({
      method,
      url: path,
      headers: headers ?? {},
      [Symbol.asyncIterator]() {
        let i = 0
        return { next: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { done: true }) }
      },
    }, response).then(() => response)
  }
  return {
    get: (path) => request(path, { method: 'GET', chunks: [] }),
    post: (path, raw, headers) => request(path, {
      method: 'POST', chunks: [raw], headers: headers ?? { 'content-type': 'application/json' },
    }),
  }
}

const session = { id: 's-me', cwd: 'C:/proj' }

/** One node in a named space. */
const mkNode = (id, sessionId, spaceId, overrides = {}) => normalizeNode({
  id, kind: 'fact', scope: 'session', sessionId, spaceId, body: `body ${id}`,
  title: id, abstract: id, tags: [], tier: 'short',
  createdAt: NOW, lastAccessedAt: NOW, importance: 1, ...overrides,
}, id)

// The routes derive the space from the session's directory, so the fixtures must
// use the SAME key the route computes or every node looks out of space.
const PROJ_SPACE = spaceIdFor(session, { memoryScope: 'home' }, () => session.cwd)

// ---------------------------------------------------------------------------
// POST body cap (M3)
// ---------------------------------------------------------------------------

await test('an oversized POST body is refused with 413 instead of buffered whole', async () => {
  const s = store([])
  const { post } = mount(session, s)
  const huge = JSON.stringify({ action: 'deleteNode', id: 'x'.repeat(70 * 1024) })
  const response = await post('/lazymemory/action', huge)
  assert.equal(response.status, 413, 'the cap is enforced')
  assert.match(response.body, /exceeds 65536/)
})

await test('a wrong content-type is refused with 415', async () => {
  const s = store([])
  const { post } = mount(session, s)
  const response = await post('/lazymemory/action', '{"action":"deleteNode"}', { 'content-type': 'text/plain' })
  assert.equal(response.status, 415)
})

await test('a normal JSON action still works, with or without a content-type', async () => {
  const s = store([])
  const { post } = mount(session, s)
  const withType = await post('/lazymemory/action', JSON.stringify({ action: 'nope' }))
  assert.equal(withType.status, 400, 'unknown action is rejected, not the body')
  assert.match(withType.body, /unknown action/)
  // No content-type header: tolerated.
  const noType = await post('/lazymemory/action', JSON.stringify({ action: 'nope' }), {})
  assert.equal(noType.status, 400)
  assert.match(noType.body, /unknown action/)
})

// ---------------------------------------------------------------------------
// Audit groups (M21/M22)
// ---------------------------------------------------------------------------

await test('audit groups only list nodes this panel can act on', async () => {
  // Regression: analyze() runs over the whole store so the owner list stays
  // store-wide, but its per-category groups drive per-node buttons. An entry for
  // an out-of-space node rendered a row whose action always failed.
  const visible = mkNode('n00001', 's-me', PROJ_SPACE)
  const foreign = mkNode('n00002', 's-other', 'ws:other', { links: { next: 'n-missing' } })
  const s = store([visible, foreign])
  const { get } = mount(session, s)
  const response = await get('/lazymemory/state?sessionId=s-me')
  assert.equal(response.status, 200)
  const snapshot = JSON.parse(response.body)
  const maintenance = snapshot.maintenance
  assert.ok(maintenance !== null && maintenance !== undefined, 'a report is present')
  // The foreign node dangles at n-missing; that entry must not reach the panel.
  const danglingIds = (maintenance.dangling ?? []).map(entry => String(entry.id ?? entry))
  assert.equal(danglingIds.includes('n00002'), false, 'the out-of-space entry is filtered out')
  // The chip count agrees with the filtered list rather than the store total.
  assert.equal(maintenance.counts.dangling, (maintenance.dangling ?? []).length)
})

await test('a dangling entry keeps its {id, target} shape for the panel', async () => {
  const dangling = mkNode('n00001', 's-me', PROJ_SPACE, { links: { next: 'n-gone' } })
  const s = store([dangling])
  const { get } = mount(session, s)
  const response = await get('/lazymemory/state?sessionId=s-me')
  const maintenance = JSON.parse(response.body).maintenance
  const entry = (maintenance.dangling ?? [])[0]
  assert.ok(entry !== undefined, 'the visible dangling link is reported')
  assert.equal(entry.id, 'n00001')
  assert.equal(entry.target, 'n-gone', 'the target survives, so the panel can name it')
})

console.log(`\n${passed} UI route checks passed`)
