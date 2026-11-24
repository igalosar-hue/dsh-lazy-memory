/**
 * Persisted last-seen timestamps for session-scoped memory.
 *
 * Maintenance needs to know whether a session is gone or merely idle. Node
 * fields alone cannot tell: a node last touched a month ago might belong to a
 * session still active today. A small `sessionSeen` map in the store's global
 * record gives GC a deterministic, model-free signal. The map is bounded and
 * report-only: nothing is ever deleted automatically.
 * @module dsh-lazy-memory/lib/session-seen
 */

/** Global key holding the last-seen map. */
export const SESSION_SEEN_KEY = 'sessionSeen'

/**
 * Read the session-seen map from a store's global record.
 * @param {any} store - Store or SqliteStore.
 * @returns {Record<string, number>} id → last-seen epoch ms.
 */
export function readSessionSeen(store) {
  const value = store?.global?.[SESSION_SEEN_KEY]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [id, stamp] of Object.entries(value)) {
    if (typeof id === 'string' && Number.isFinite(stamp)) result[id] = stamp
  }
  return result
}

/**
 * Record that a session was just seen. Keeps at most `limit` entries, dropping
 * the oldest timestamps first. Returns true when the global record changed.
 * @param {any} store - Store or SqliteStore.
 * @param {string} sessionId - live session id.
 * @param {number} now - epoch ms.
 * @param {number} [limit] - maximum entries to keep.
 * @returns {Promise<boolean>} whether a write happened.
 */
export async function touchSessionSeen(store, sessionId, now = Date.now(), limit = 500) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const current = readSessionSeen(store)
  current[sessionId] = now
  const entries = Object.entries(current)
  if (entries.length > limit) {
    entries.sort((a, b) => a[1] - b[1])
    const keep = entries.slice(entries.length - limit)
    store.global[SESSION_SEEN_KEY] = Object.fromEntries(keep)
  } else {
    store.global[SESSION_SEEN_KEY] = current
  }
  if (typeof store.persistGlobal === 'function') await store.persistGlobal()
  return true
}
