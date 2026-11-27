/**
 * Persisted manual retirement markers for sessions.
 *
 * `sessionSeen` answers "when was this session last active?" — an inference
 * from silence. Retirement answers the harder question directly: the user has
 * explicitly declared that a session's memory is no longer wanted. A bounded
 * `retiredSessions` map in the store's global record records that decision, so
 * maintenance can flag the owner's nodes with high confidence and GC can act
 * without waiting for the idle-timeout heuristic.
 *
 * Retirement is reversible (`unretireSession`) and never deletes anything by
 * itself: only the opt-in, gated GC applies deletions.
 * @module dsh-lazy-memory/lib/retired-sessions
 */

/** Global key holding the retirement map. */
export const RETIRED_SESSIONS_KEY = 'retiredSessions'

/**
 * Read the retirement map from a store's global record.
 * @param {any} store - Store or SqliteStore.
 * @returns {Record<string, number>} id → retirement epoch ms.
 */
export function readRetiredSessions(store) {
  const value = store?.global?.[RETIRED_SESSIONS_KEY]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [id, stamp] of Object.entries(value)) {
    if (typeof id === 'string' && Number.isFinite(stamp)) result[id] = stamp
  }
  return result
}

/**
 * Mark a session as retired. Keeps at most `limit` entries, dropping the oldest
 * retirement timestamps first. Returns true when the global record changed.
 * @param {any} store - Store or SqliteStore.
 * @param {string} sessionId - session id to retire.
 * @param {number} [now] - epoch ms.
 * @param {number} [limit] - maximum entries to keep.
 * @returns {Promise<boolean>} whether a write happened.
 */
export async function retireSession(store, sessionId, now = Date.now(), limit = 500) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const current = readRetiredSessions(store)
  current[sessionId] = now
  const entries = Object.entries(current)
  if (entries.length > limit) {
    entries.sort((a, b) => a[1] - b[1])
    store.global[RETIRED_SESSIONS_KEY] = Object.fromEntries(entries.slice(entries.length - limit))
  } else {
    store.global[RETIRED_SESSIONS_KEY] = current
  }
  if (typeof store.persistGlobal === 'function') await store.persistGlobal()
  return true
}

/**
 * Remove a session's retirement marker. Returns true when a write happened.
 * @param {any} store - Store or SqliteStore.
 * @param {string} sessionId - session id to unretire.
 * @returns {Promise<boolean>} whether a write happened.
 */
export async function unretireSession(store, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const current = readRetiredSessions(store)
  if (!(sessionId in current)) return false
  delete current[sessionId]
  store.global[RETIRED_SESSIONS_KEY] = current
  if (typeof store.persistGlobal === 'function') await store.persistGlobal()
  return true
}
