/**
 * Small dependency-free helpers shared by the plugin's modules.
 *
 * Nothing here touches the host: these functions are pure, so they are also
 * the surface covered by `test/unit.mjs`.
 * @module dsh-lazy-memory/lib/util
 */

/** Rough token estimate used for budgets; deliberately conservative (4 chars ≈ 1 token). */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  return Math.ceil(text.length / 4)
}

/**
 * Stable short hash of a string (FNV-1a, 32 bit) used to detect an unchanged
 * context payload between steps.
 * @param {string} text - rendered payload.
 * @returns {string} eight hex characters.
 */
export function hashText(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Keep a bounded head and tail of a long text, marking the omission.
 * @param {string} text - source text.
 * @param {number} maxChars - hard upper bound including the marker.
 * @returns {string} the bounded text.
 */
export function truncateMiddle(text, maxChars) {
  if (typeof text !== 'string') return ''
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const marker = '\n…[truncated]…\n'
  const keep = maxChars - marker.length
  if (keep <= 0) return text.slice(0, maxChars)
  const head = Math.ceil(keep * 0.6)
  const tail = Math.floor(keep * 0.4)
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : '')
}

/**
 * Clamp a string to a maximum length with a trailing ellipsis.
 * @param {string} text - source text.
 * @param {number} maxChars - maximum length.
 * @returns {string} the bounded text.
 */
export function bound(text, maxChars) {
  if (typeof text !== 'string') return ''
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

/** Whether a value is a plain, non-array object. */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Highest numeric suffix among `ids`, for reconciling an id counter against the
 * records that actually exist.
 *
 * A counter restored only from its own persisted slot is not trustworthy: if
 * that slot is lost, malformed, or absent (a hand-copied document, a wiped
 * `meta` row) the counter restarts at 0 while the table still holds `n00001…`.
 * The next allocation then returns a live id and the write overwrites an
 * existing record. Seeding from the data makes the counter self-healing.
 *
 * @param {Iterable<string>} ids - stored identifiers such as `n00012`.
 * @param {number} [floor] - value the result must never fall below.
 * @returns {number} the largest suffix seen, or `floor`.
 */
export function maxIdSuffix(ids, floor = 0) {
  let max = Number.isSafeInteger(floor) && floor > 0 ? floor : 0
  if (ids === null || ids === undefined || typeof ids[Symbol.iterator] !== 'function') return max
  for (const id of ids) {
    if (typeof id !== 'string' || id.length < 2) continue
    const parsed = Number.parseInt(id.slice(1), 10)
    if (Number.isSafeInteger(parsed) && parsed > max) max = parsed
  }
  return max
}

/**
 * Read a positive safe number from untrusted configuration, or the default.
 * @param {unknown} value - configured value.
 * @param {number} fallback - default when the value is absent or invalid.
 * @param {number} minimum - smallest accepted value.
 * @returns {number} the chosen value.
 */
export function positiveNumber(value, fallback, minimum) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : fallback
}

/**
 * Read a boolean from untrusted configuration, or the default.
 * @param {unknown} value - configured value.
 * @param {boolean} fallback - default when the value is absent or invalid.
 * @returns {boolean} the chosen value.
 */
export function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Read a non-empty trimmed string from untrusted configuration, or the default.
 * @param {unknown} value - configured value.
 * @param {string} fallback - default when the value is absent or invalid.
 * @returns {string} the chosen string.
 */
export function readString(value, fallback) {
  return typeof value === 'string' ? value.trim() : fallback
}

/**
 * Compact identifier used in model-facing headers and derived message ids.
 * Session ids carry a fixed `session-` prefix, so slicing from index 0 would
 * render every session identically; skip that prefix to keep it informative.
 * @param {unknown} id - raw identifier.
 * @returns {string} a short, stable slice.
 */
export function shortId(id) {
  if (typeof id !== 'string' || id === '') return 'unknown'
  const body = id.startsWith('session-') ? id.slice('session-'.length) : id
  const short = body.slice(0, 8)
  return short === '' ? 'unknown' : short
}
