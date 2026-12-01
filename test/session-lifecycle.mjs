import assert from 'node:assert/strict'
import test from 'node:test'
import { readRetiredSessions, retireSession, unretireSession } from '../lib/retired-sessions.js'
import { createSessionAvailability } from '../lib/session-availability.js'
import { analyze } from '../lib/maintenance.js'
import { planExpiry } from '../lib/gc.js'

const node = (id, overrides = {}) => ({
  id, body: 'body', tier: 'archived', scope: 'session', sessionId: 'old',
  importance: 0, pinned: false, createdAt: 1000, links: {}, ...overrides,
})

test('retirement markers persist, are bounded, and are reversible', async () => {
  const store = { global: {}, persistGlobal: async () => {} }
  assert.deepEqual(readRetiredSessions(store), {})
  assert.equal(await unretireSession(store, 'old'), false)
  assert.equal(await retireSession(store, 'old', 5000), true)
  assert.deepEqual(readRetiredSessions(store), { old: 5000 })
  assert.equal(await retireSession(store, 'old', 6000), true)
  assert.equal(readRetiredSessions(store).old, 6000)
  assert.equal(await unretireSession(store, 'old'), true)
  assert.deepEqual(readRetiredSessions(store), {})
  assert.equal(await unretireSession(store, 'old'), false)
  // Bounded: oldest retirements are dropped first.
  for (let i = 0; i < 5; i++) await retireSession(store, `s${i}`, 100 + i)
  await retireSession(store, 'new', 999, 3)
  const keys = Object.keys(readRetiredSessions(store))
  assert.equal(keys.length, 3)
  assert.ok(keys.includes('new'))
  assert.ok(!keys.includes('s0'))
})

// Cordis guards direct service-property access, so the resolver reads services
// through ctx.get(). The fake contexts mirror that shape.
const ctxWith = (services) => ({ get: (name) => services[name] })

test('availability prefers sessionQuery and falls back to live + persisted', async () => {
  const viaQuery = createSessionAvailability(ctxWith({
    sessionQuery: { listSessions: async () => [{ id: 'a' }, { id: 'b' }] },
  }))
  assert.deepEqual([...await viaQuery.knownSessionIds()].sort(), ['a', 'b'])

  const viaFallback = createSessionAvailability(ctxWith({
    sessions: { list: () => [{ id: 'live' }] },
    sessionPersistence: { list: async () => [{ header: { id: 'stored' } }] },
  }))
  assert.deepEqual([...await viaFallback.knownSessionIds()].sort(), ['live', 'stored'])

  const unavailable = createSessionAvailability(ctxWith({}))
  assert.equal(await unavailable.knownSessionIds(), undefined)
})

test('an empty enumeration reports unknown rather than no sessions', async () => {
  // Regression: listSessions() resolving to [] produced an empty Set, which GC
  // read as "every owner is gone" - bypassing the unseen-age protection and
  // planning deletion of live sessions' archived memory.
  const emptyQuery = createSessionAvailability(ctxWith({
    sessionQuery: { listSessions: async () => [] },
  }))
  assert.equal(await emptyQuery.knownSessionIds(), undefined, 'an empty query result is unknown')

  const emptyFallback = createSessionAvailability(ctxWith({
    sessions: { list: () => [] },
    sessionPersistence: { list: async () => [] },
  }))
  assert.equal(await emptyFallback.knownSessionIds(), undefined, 'an empty fallback result is unknown')

  // A real result is still reported as a set.
  const real = createSessionAvailability(ctxWith({
    sessionQuery: { listSessions: async () => [{ id: 'a' }] },
  }))
  assert.deepEqual([...await real.knownSessionIds()], ['a'])
})

test('availability resolves titles in one batch, isolates failures, and caches', async () => {
  let callIds = null
  let calls = 0
  const resolver = createSessionAvailability(ctxWith({
    sessionQuery: {
      readTitleSnapshots: async (ids) => {
        calls++
        callIds = [...ids]
        return [
          { sessionId: 'a', status: 'fulfilled', value: { title: { title: ' Fix login bug ' } } },
          { sessionId: 'b', status: 'rejected', reason: new Error('bad log') },
          { sessionId: 'c', status: 'fulfilled', value: {} },
        ]
      },
    },
  }))
  const titles = await resolver.titlesFor(['a', 'b', 'c', 'a'])
  assert.equal(calls, 1, 'one batched call')
  assert.deepEqual(callIds, ['a', 'b', 'c'], 'ids deduplicated before the call')
  assert.equal(titles.a, 'Fix login bug', 'title trimmed and mapped')
  assert.equal(titles.b, undefined, 'rejected session has no title')
  assert.equal(titles.c, undefined, 'session without a title is omitted')
  // Cached: a second lookup for a known-good id makes no new call.
  await resolver.titlesFor(['a'])
  assert.equal(calls, 1)
  // Missing id is retried (b/c were not cached), but a still succeeds from cache.
  await resolver.titlesFor(['a', 'b'])
  assert.equal(calls, 2)
  // No service -> empty, never throws.
  assert.deepEqual(await createSessionAvailability(ctxWith({})).titlesFor(['a']), {})
})

test('availability memoizes for its TTL and refetches after expiry', async () => {
  let calls = 0
  let now = 1000
  const originalNow = Date.now
  Date.now = () => now
  try {
    const resolver = createSessionAvailability(ctxWith({
      sessionQuery: { listSessions: async () => { calls++; return [{ id: 'a' }] } },
    }), 30_000)
    await resolver.knownSessionIds()
    await resolver.knownSessionIds()
    assert.equal(calls, 1)
    now += 31_000
    await resolver.knownSessionIds()
    assert.equal(calls, 2)
  } finally {
    Date.now = originalNow
  }
})

test('analyze flags missing, retired and idle owners separately', () => {
  const nodes = [
    node('n1', { sessionId: 'gone' }),
    node('n2', { sessionId: 'retired' }),
    node('n3', { sessionId: 'idle' }),
    node('n4', { sessionId: 'alive' }),
    node('n5', { sessionId: 'alive', pinned: true }),
  ]
  const report = analyze({
    nodes,
    now: 100_000_000,
    knownSessions: new Set(['alive', 'idle', 'retired']),
    retiredSessions: { retired: 123 },
    sessionSeen: { idle: 1000, alive: 99_999_999, retired: 99_999_999 },
    sessionGcUnseenMs: 1000,
  })
  assert.deepEqual(report.missingOwnerNodes, ['n1'])
  assert.deepEqual(report.retiredOwnerNodes, ['n2'])
  assert.deepEqual(report.staleSessionNodes, ['n3'])
  assert.equal(report.counts.missingOwnerNodes, 1)
  assert.equal(report.counts.retiredOwnerNodes, 1)
  const alive = report.owners.find(owner => owner.id === 'alive')
  assert.equal(alive.nodes, 2)
  assert.equal(alive.pinned, 1)
  assert.equal(alive.missing, false)
  assert.equal(report.owners.find(owner => owner.id === 'gone').missing, true)
  assert.equal(report.owners.find(owner => owner.id === 'retired').retired, true)
})

test('analyze attaches human titles to owners without replacing the id', () => {
  const nodes = [
    node('n1', { sessionId: 's-named' }),
    node('n2', { sessionId: 's-untitled' }),
  ]
  const report = analyze({
    nodes,
    sessionTitles: { 's-named': 'Fix login bug' },
    sessionSeen: {},
  })
  const named = report.owners.find(owner => owner.id === 's-named')
  assert.equal(named.title, 'Fix login bug')
  const untitled = report.owners.find(owner => owner.id === 's-untitled')
  assert.equal(untitled.title, '')
})

test('analyze stays conservative when availability cannot be enumerated', () => {
  const report = analyze({
    nodes: [node('n1', { sessionId: 'unknown' })],
    knownSessions: undefined,
    retiredSessions: {},
    sessionSeen: {},
  })
  assert.deepEqual(report.missingOwnerNodes, [])
  assert.deepEqual(report.retiredOwnerNodes, [])
  assert.equal(report.owners[0].missing, false)
})

test('gc bypasses unseen-age for retired and confirmed-missing owners only', () => {
  const nodes = [
    node('n1', { sessionId: 'gone' }),
    node('n2', { sessionId: 'retired' }),
    node('n3', { sessionId: 'idle' }),
    node('n4', { sessionId: 'alive' }),
  ]
  const config = { gcEnabled: true, gcDryRun: true, gcUnseenMs: 10_000_000, gcMaxImportance: 0, gcRequireArchived: true, gcMaxPerRun: 20 }
  const base = {
    nodes, allNodes: nodes, config, now: 100_000_000,
    sessionSeen: { gone: 99_999_999, retired: 99_999_999, idle: 1000, alive: 99_999_999 },
  }
  const planned = planExpiry({
    ...base,
    knownSessions: new Set(['idle', 'retired', 'alive']),
    retiredSessions: { retired: 1 },
  }).planned.map(entry => entry.id)
  assert.deepEqual(planned.sort(), ['n1', 'n2', 'n3'])

  // Without positive evidence, only the genuinely idle owner qualifies.
  const conservative = planExpiry({ ...base }).planned.map(entry => entry.id)
  assert.deepEqual(conservative, ['n3'])

  // A retired owner becomes eligible even when it was seen moments ago.
  const justRetired = planExpiry({
    ...base,
    knownSessions: new Set(['gone', 'retired', 'idle', 'alive']),
    retiredSessions: { retired: 1 },
  }).planned.map(entry => entry.id)
  assert.deepEqual(justRetired.sort(), ['n2', 'n3'])
})
