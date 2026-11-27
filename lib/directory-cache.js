/**
 * Session-directory cache for the synchronous space resolver.
 *
 * `spaceOf()` runs on every turn and cannot await, but the authoritative cwd
 * lives in services that are async. This cache bridges the two: it is warmed at
 * load, refreshed when an unknown session appears (the case that used to send
 * newly created sessions into private spaces), and read synchronously by the
 * write path.
 */

/** Default freshness window in milliseconds. */
export const DEFAULT_DIRECTORY_TTL_MS = 30_000

/**
 * Create a directory cache over an async stored-header reader.
 *
 * @param {object} options - configuration.
 * @param {() => Promise<Iterable<[string, string]>>} options.readStored - async
 *   reader returning `[sessionId, cwd]` pairs from stored session headers.
 * @param {() => number} [options.now] - clock, injectable for tests.
 * @param {number} [options.ttlMs] - freshness window.
 * @returns {object} the cache with `peek`, `has`, `prime`, `refresh`, `resolve`.
 */
export function createDirectoryCache({ readStored, now = Date.now, ttlMs = DEFAULT_DIRECTORY_TTL_MS }) {
  /** @type {{at: number, map: Map<string,string>}} */
  // -Infinity guarantees the first refresh always runs, even when the clock
  // starts below the TTL (a real risk with monotonic clocks and in tests).
  let cache = { at: Number.NEGATIVE_INFINITY, map: new Map() }

  /** Synchronous lookup used by the write path. */
  function peek(sessionId) {
    return cache.map.get(String(sessionId ?? '')) ?? ''
  }

  /** Whether a session is already known (even with an empty value). */
  function has(sessionId) {
    return cache.map.has(String(sessionId ?? ''))
  }

  /**
   * Cache one directory directly. Used when the live session exposes a cwd, so
   * a just-created session is usable on its very first turn without a scan.
   */
  function prime(sessionId, directory) {
    const id = String(sessionId ?? '')
    if (id === '' || typeof directory !== 'string' || directory === '') return
    cache.map.set(id, directory)
  }

  /**
   * Re-read all stored headers and replace the map.
   * @param {boolean} [force] - ignore the freshness window.
   * @returns {Promise<Map<string,string>>} the refreshed map.
   */
  async function refresh(force = false) {
    const at = now()
    if (!force && at - cache.at < ttlMs) return cache.map
    const map = new Map()
    try {
      const entries = await readStored()
      // Normalize to plain [id, cwd] pairs once: iterating a Map yields entries,
      // but the ternary above used to feed those through the iterator a second
      // time, turning each pair into a primitive and dropping every directory.
      const pairs = entries instanceof Map
        ? [...entries.entries()]
        : Array.isArray(entries)
          ? entries.map(entry => (entry instanceof Map
              ? [...entry.entries()]
              : Array.isArray(entry)
                ? entry
                : [entry?.id, entry?.cwd]))
          : [...(entries ?? [])]
      for (const pair of pairs) {
        const [id, cwd] = Array.isArray(pair) ? pair : [undefined, undefined]
        if (typeof id === 'string' && id !== '' && typeof cwd === 'string' && cwd !== '') {
          map.set(id, cwd)
        }
      }
    } catch {
      // A failed scan keeps the previous map; it never invalidates known cwds.
      return cache.map
    }
    cache = { at, map }
    return map
  }

  /**
   * Resolve a directory, forcing a fresh scan when the session is unknown.
   *
   * This is the crux of the bug: a cache warmed at load with a short TTL used to
   * answer "not found" for a session created afterwards, because the stale map
   * was returned without ever re-reading stored headers.
   *
   * @param {string} sessionId - session identity.
   * @param {string} [liveDirectory] - cwd from the live session, if any.
   * @returns {Promise<string>} the directory, or `''`.
   */
  async function resolve(sessionId, liveDirectory = '') {
    const id = String(sessionId ?? '')
    if (id === '') return ''
    if (typeof liveDirectory === 'string' && liveDirectory !== '') {
      prime(id, liveDirectory)
      return liveDirectory
    }
    const known = peek(id)
    if (known !== '') return known
    // Unknown session: the cached map may simply predate it. Re-read headers
    // even if the cache is technically "fresh".
    const map = await refresh(!has(id))
    return map.get(id) ?? ''
  }

  return { peek, has, prime, refresh, resolve, get size() { return cache.map.size } }
}
