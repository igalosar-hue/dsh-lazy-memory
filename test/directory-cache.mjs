/** Regression coverage for the session-directory cache used by `spaceOf`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDirectoryCache, DEFAULT_DIRECTORY_TTL_MS } from '../lib/directory-cache.js'

const cacheWith = (entries, clock) => {
  let reads = 0
  const cache = createDirectoryCache({
    readStored: async () => { reads += 1; return entries },
    now: () => clock.value,
  })
  return { cache, reads: () => reads }
}

test('peek answers synchronously after a warm', async () => {
  const clock = { value: 1000 }
  const { cache } = cacheWith([['s1', 'D:\\work']], clock)
  await cache.refresh()
  assert.equal(cache.peek('s1'), 'D:\\work')
  assert.equal(cache.peek('unknown'), '')
})

test('resolve forces a fresh scan for a session created after the warm', async () => {
  const clock = { value: 1000 }
  const stored = new Map([['s1', 'D:\\work']])
  const { cache, reads } = cacheWith(stored, clock)
  await cache.refresh() // load-time warm: s1 only, still "fresh"
  assert.equal(reads(), 1)

  // A new session appears in storage during the same TTL window.
  stored.set('s2', 'D:\\new-project')
  clock.value = 1000 + DEFAULT_DIRECTORY_TTL_MS - 1 // still fresh by time
  assert.equal(cache.has('s2'), false)
  assert.equal(await cache.resolve('s2'), 'D:\\new-project')
  assert.equal(reads(), 2, 'an unknown session must bypass the freshness gate')
  assert.equal(cache.peek('s2'), 'D:\\new-project')
})

test('a known session uses the cached value without another scan', async () => {
  const clock = { value: 1000 }
  const { cache, reads } = cacheWith([['s1', 'D:\\work']], clock)
  await cache.refresh()
  assert.equal(await cache.resolve('s1'), 'D:\\work')
  assert.equal(reads(), 1)
})

test('two sessions created in the same folder share one space id', async () => {
  const clock = { value: 1000 }
  const stored = new Map([['s1', 'D:\\proj']])
  const { cache } = cacheWith(stored, clock)
  await cache.refresh()
  stored.set('s2', 'd:/proj/') // case + separator + trailing slash differ
  assert.equal(await cache.resolve('s2'), 'd:/proj/')
  assert.notEqual(cache.peek('s1'), cache.peek('s2'), 'cache stores raw cwd')
  // Space normalization is the caller's job; both map to the same space.
  const { workspaceSpaceFor } = await import('../lib/nodes.js')
  assert.equal(workspaceSpaceFor(cache.peek('s1')), workspaceSpaceFor(cache.peek('s2')))
})

test('a live directory primes the cache so the first turn resolves it', async () => {
  const clock = { value: 1000 }
  const { cache, reads } = cacheWith([], clock)
  assert.equal(await cache.resolve('s3', 'D:\\brand-new'), 'D:\\brand-new')
  assert.equal(cache.peek('s3'), 'D:\\brand-new')
  assert.equal(reads(), 0, 'no scan needed when the live session knows its cwd')
})

test('a failed refresh keeps previously known directories', async () => {
  const clock = { value: 1000 }
  let fail = false
  const cache = createDirectoryCache({
    readStored: async () => {
      if (fail) throw new Error('persistence down')
      return [['s1', 'D:\\work']]
    },
    now: () => clock.value,
  })
  await cache.refresh()
  fail = true
  clock.value += DEFAULT_DIRECTORY_TTL_MS + 1
  await cache.refresh()
  assert.equal(cache.peek('s1'), 'D:\\work')
})

test('empty cwd values are ignored', async () => {
  const clock = { value: 1000 }
  const { cache } = cacheWith([['s1', ''], ['s2', 'D:\\ok'], ['', 'D:\\bad']], clock)
  await cache.refresh()
  assert.equal(cache.size, 1)
  assert.equal(cache.peek('s1'), '')
  assert.equal(cache.peek('s2'), 'D:\\ok')
})
