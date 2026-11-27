/**
 * Maintenance-only session availability lookup.
 *
 * `ctx.sessions.list()` sees only live, in-memory sessions, which is why the
 * plugin historically inferred "gone" from silence (`sessionSeen`). DSH also
 * exposes persisted sessions through `ctx.sessionQuery.listSessions()` (live +
 * durable) and `ctx.sessionPersistence.list()`. This module resolves the union
 * into a Set of known session ids for `analyze()`'s missing-owner signal.
 *
 * It is deliberately NOT called on the hot path: only from maintenance/GC
 * entry points. A short TTL memo bounds the cost because `listSessions()` is
 * unpaginated and unindexed at scale.
 * @module dsh-lazy-memory/lib/session-availability
 */

/** Default memo lifetime in ms. */
export const AVAILABILITY_TTL_MS = 30_000

/**
 * Create a cached availability resolver bound to a Cordis context.
 * @param {any} ctx - Cordis context exposing session services.
 * @param {number} [ttlMs] - cache lifetime.
 * @returns {{knownSessionIds: () => Promise<Set<string>|undefined>, clear: () => void}}
 *   resolver; `knownSessionIds()` resolves `undefined` when no service can
 *   enumerate sessions (so the caller stays conservative), otherwise a Set.
 */
export function createSessionAvailability(ctx, ttlMs = AVAILABILITY_TTL_MS) {
  let cache = { at: 0, ids: undefined }

  async function enumerate() {
    // Preferred unified service: live + persisted in one call.
    const query = ctx?.sessionQuery
    if (typeof query?.listSessions === 'function') {
      const rows = await query.listSessions()
      const ids = new Set()
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = row?.id ?? row?.sessionId ?? row?.header?.id
        if (id !== undefined && id !== null && String(id) !== '') ids.add(String(id))
      }
      return ids
    }
    // Fallback: live sessions + persisted snapshots. If neither service can
    // enumerate, return undefined (unknown) rather than an empty set — an empty
    // set would wrongly flag every owner as missing.
    const canListLive = typeof ctx?.sessions?.list === 'function'
    const persistence = typeof ctx?.get === 'function' ? ctx.get('sessionPersistence') : undefined
    if (!canListLive && typeof persistence?.list !== 'function') return undefined
    const ids = new Set()
    const live = canListLive ? ctx.sessions.list() : []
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
    return ids
  }

  return {
    async knownSessionIds() {
      const now = Date.now()
      if (cache.ids !== undefined && now - cache.at < ttlMs) return cache.ids
      try {
        const ids = await enumerate()
        cache = { at: now, ids }
        return ids
      } catch {
        // Enumeration failure must never break maintenance. A stale cached value
        // is still better than none; if there is none, report "unknown".
        return cache.ids
      }
    },
    clear() { cache = { at: 0, ids: undefined } },
  }
}
