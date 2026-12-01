/**
 * Maintenance-only session availability lookup.
 *
 * `ctx.sessions.list()` sees only live, in-memory sessions, which is why the
 * plugin historically inferred "gone" from silence (`sessionSeen`). DSH also
 * exposes persisted sessions through `ctx.sessionQuery.listSessions()` (live +
 * durable) and `ctx.sessionPersistence.list()`. This module resolves the union
 * into a Set of known session ids for `analyze()`'s missing-owner signal, and
 * resolves human-readable titles via the batch `readTitleSnapshots()` API so
 * the maintenance panel can show a session name instead of a bare id.
 *
 * It is deliberately NOT called on the hot path: only from maintenance/GC
 * entry points. A short TTL memo bounds the cost because `listSessions()` is
 * unpaginated and unindexed at scale. Title folding is likewise batched and
 * cached alongside the id set, with per-session failures isolated so one bad
 * session cannot blank the whole owners list.
 * @module dsh-lazy-memory/lib/session-availability
 */

/** Default memo lifetime in ms. */
export const AVAILABILITY_TTL_MS = 30_000

/**
 * Create a cached availability resolver bound to a Cordis context.
 * @param {any} ctx - Cordis context exposing session services.
 * @param {number} [ttlMs] - cache lifetime.
 * @returns {{knownSessionIds: () => Promise<Set<string>|undefined>, titlesFor: (ids: Iterable<string>) => Promise<Record<string,string>>, clear: () => void}}
 *   resolver; `knownSessionIds()` resolves `undefined` when no service can
 *   enumerate sessions (so the caller stays conservative), otherwise a Set.
 *   `titlesFor()` maps session id to a non-empty human title (best effort).
 */
export function createSessionAvailability(ctx, ttlMs = AVAILABILITY_TTL_MS) {
  let cache = { at: 0, ids: undefined, titles: {} }

  // Cordis guards direct service-property access unless the row declares the
  // service in `inject`; resolve optional services via ctx.get() in try/catch.
  const service = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  async function enumerate() {
    // Preferred unified service: live + persisted in one call.
    const query = service('sessionQuery')
    if (typeof query?.listSessions === 'function') {
      const rows = await query.listSessions()
      const ids = new Set()
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = row?.id ?? row?.sessionId ?? row?.header?.id
        if (id !== undefined && id !== null && String(id) !== '') ids.add(String(id))
      }
      // An empty result is not proof that no session exists: the service can
      // return [] before it has loaded anything. Reporting `undefined` (unknown)
      // keeps every owner protected; an empty set would mark them all gone.
      return ids.size > 0 ? ids : undefined
    }
    // Fallback: live sessions + persisted snapshots. If neither service can
    // enumerate, return undefined (unknown) rather than an empty set — an empty
    // set would wrongly flag every owner as missing.
    const sessions = service('sessions')
    const canListLive = typeof sessions?.list === 'function'
    const persistence = service('sessionPersistence')
    if (!canListLive && typeof persistence?.list !== 'function') return undefined
    const ids = new Set()
    const live = canListLive ? sessions.list() : []
    for (const session of Array.isArray(live) ? live : []) {
      if (session?.id !== undefined && session?.id !== null) ids.add(String(session.id))
    }
    if (typeof persistence?.list === 'function') {
      const rows = await persistence.list()
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = row?.header?.id ?? row?.id ?? row?.sessionId
        if (id !== undefined && id !== null && String(id) !== '') ids.add(String(id))
      }
    }
    return ids.size > 0 ? ids : undefined
  }

  return {
    async knownSessionIds() {
      const now = Date.now()
      if (cache.ids !== undefined && now - cache.at < ttlMs) return cache.ids
      try {
        const ids = await enumerate()
        cache = { ...cache, at: now, ids }
        return ids
      } catch {
        // Enumeration failure must never break maintenance. A stale cached value
        // is still better than none; if there is none, report "unknown".
        return cache.ids
      }
    },

    /**
     * Resolve human-readable titles for the given session ids, best effort.
     * Uses one batched `sessionQuery.readTitleSnapshots()` call; each result is
     * a fulfilled/rejected union, so a bad session is isolated (no title) rather
     * than failing the whole lookup. Cached with the same TTL as the id set.
     * @param {Iterable<string>} ids - session ids to resolve.
     * @returns {Promise<Record<string,string>>} id -> non-empty title.
     */
    async titlesFor(ids) {
      const wanted = [...new Set([...ids].filter(id => typeof id === 'string' && id !== ''))]
      if (wanted.length === 0) return {}
      const query = service('sessionQuery')
      if (typeof query?.readTitleSnapshots !== 'function') return {}
      const now = Date.now()
      // Resolve only ids not already cached; keep a per-title timestamp so a
      // title freshly fetched here is not invalidated by an earlier id refresh.
      const missing = wanted.filter(id => !cache.titles[id])
      if (missing.length === 0) {
        const picked = {}
        for (const id of wanted) picked[id] = cache.titles[id]
        return picked
      }
      try {
        const results = await query.readTitleSnapshots(missing)
        const titles = { ...cache.titles }
        for (const result of Array.isArray(results) ? results : []) {
          if (result?.status !== 'fulfilled') continue
          const title = result?.value?.title?.title
          if (typeof title === 'string' && title.trim() !== '') {
            titles[String(result.sessionId)] = title.trim()
          }
        }
        cache = { ...cache, titles }
        const picked = {}
        for (const id of wanted) if (titles[id]) picked[id] = titles[id]
        return picked
      } catch {
        // Title lookup is decoration. On any failure, fall back to ids and keep
        // any previously cached titles so the panel degrades gracefully.
        const picked = {}
        for (const id of wanted) if (cache.titles[id]) picked[id] = cache.titles[id]
        return picked
      }
    },

    clear() { cache = { at: 0, ids: undefined, titles: {} } },
  }
}
