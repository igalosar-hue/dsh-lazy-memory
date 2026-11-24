/**
 * Portable memory document helpers: export a store, import another store's
 * document, and adopt it into the current space without rewriting record ids.
 *
 * Record ids (n00007, b00001, m00001) are store-local and need no remap for a
 * whole-file move. The only identity that changes across machines is the
 * session id; `adoptSpace` re-tags session-scoped records to the current space
 * while leaving permanent records and all graph links untouched.
 * @module dsh-lazy-memory/lib/portability
 */

import { isPlainObject } from './util.js'

/** Tables carried by the lazy_memory unit. Names must satisfy the backend's
 * `UNIT_NAME_RE` (`/^[a-z][a-z0-9_]*$/`), so lower_snake_case only. */
export const TABLES = ['blocks', 'memories', 'nodes', 'trace_failures']

/** Pre-validation name for the trace table; accepted on import for portability. */
export const LEGACY_TRACE_TABLE = 'traceFailures'

/**
 * Serialize an in-memory store into a portable document.
 * @param {import('./store.js').Store} store - open store.
 * @returns {object} a plain, JSON-safe document.
 */
export function exportDocument(store) {
  const tables = {}
  for (const table of TABLES) {
    const source = table === 'blocks' ? store.blocks
      : table === 'memories' ? store.memories
        : table === 'nodes' ? store.nodes
          : null
    tables[table] = source === null
      ? (Array.isArray(store.traceFailures) ? [...store.traceFailures] : [])
      : Object.fromEntries([...source.entries()].map(([key, value]) => [key, JSON.parse(JSON.stringify(value))]))
  }
  return {
    unit: { name: 'lazy_memory', version: 1 },
    tables,
    global: JSON.parse(JSON.stringify(store.global ?? {})),
  }
}

/**
 * Validate an imported document's envelope without trusting its contents.
 * @param {unknown} doc - parsed document.
 * @returns {object} the normalized document.
 * @throws when the envelope is foreign or malformed.
 */
export function normalizeDocument(doc) {
  if (!isPlainObject(doc)) throw new Error('import: expected a JSON object')
  const unit = doc.unit
  if (!isPlainObject(unit) || unit.name !== 'lazy_memory') {
    throw new Error('import: unit is not lazy_memory')
  }
  if (!Number.isSafeInteger(unit.version) || unit.version > 1) {
    throw new Error(`import: unsupported unit version ${String(unit.version)}`)
  }
  const tables = isPlainObject(doc.tables) ? doc.tables : {}
  const out = { unit: { name: 'lazy_memory', version: 1 }, tables: {}, global: isPlainObject(doc.global) ? doc.global : {} }
  for (const table of TABLES) {
    // Accept a document produced before the table name was corrected.
    const value = tables[table] ?? (table === 'trace_failures' ? tables[LEGACY_TRACE_TABLE] : undefined)
    out.tables[table] = table === 'trace_failures'
      ? (Array.isArray(value) ? value.filter(isPlainObject) : [])
      : (isPlainObject(value) ? { ...value } : {})
  }
  return out
}

/**
 * Re-tag session-scoped records to a target space/session. Permanent records
 * keep their scope; all graph links and record ids are untouched.
 * @param {object} doc - normalized document (mutated in place).
 * @param {string} spaceId - target portable space id.
 * @param {string} sessionId - target session id.
 * @returns {{nodes: number, blocks: number}} counts of re-tagged records.
 */
export function adoptSpace(doc, spaceId, sessionId) {
  let nodes = 0
  let blocks = 0
  for (const [key, node] of Object.entries(doc.tables.nodes ?? {})) {
    if (!isPlainObject(node) || node.scope === 'permanent') continue
    doc.tables.nodes[key] = { ...node, spaceId, sessionId }
    // The raw source range points at a log that does not travel; drop it so a
    // depth:'source' recall reports "source unavailable" instead of reading a
    // same-numbered but unrelated event in the new session.
    if (isPlainObject(node.source)) doc.tables.nodes[key].source = null
    nodes += 1
  }
  for (const [key, block] of Object.entries(doc.tables.blocks ?? {})) {
    if (!isPlainObject(block) || block.sessionId === '') continue
    doc.tables.blocks[key] = { ...block, sessionId }
    blocks += 1
  }
  return { nodes, blocks }
}

/**
 * Apply an imported document to a live store by writing every record and
 * bumping the counters high enough that future ids never collide.
 * @param {import('./store.js').Store} store - destination store.
 * @param {object} doc - normalized (and optionally adopted) document.
 * @returns {Promise<{nodes: number, blocks: number, memories: number}>} counts.
 */
export async function applyDocument(store, doc) {
  const counts = { nodes: 0, blocks: 0, memories: 0 }
  for (const [key, value] of Object.entries(doc.tables.nodes ?? {})) {
    await store.putNode({ ...value, id: typeof value?.id === 'string' && value.id !== '' ? value.id : key })
    counts.nodes += 1
  }
  for (const [key, value] of Object.entries(doc.tables.blocks ?? {})) {
    store.blocks.set(key, value)
    await store.unit.putRecord('blocks', key, value)
    counts.blocks += 1
  }
  for (const [key, value] of Object.entries(doc.tables.memories ?? {})) {
    store.memories.set(key, value)
    await store.unit.putRecord('memories', key, value)
    counts.memories += 1
  }
  for (const entry of doc.tables.trace_failures ?? []) {
    await store.recordTraceFailure(entry)
  }
  const counters = store.global.counter ?? {}
  const groups = { node: doc.tables.nodes ?? {}, block: doc.tables.blocks ?? {}, memory: doc.tables.memories ?? {} }
  for (const [prefix, kind, key] of [['n', 'node', 'node'], ['b', 'block', 'block'], ['m', 'memory', 'memory']]) {
    const max = Math.max(0, ...Object.keys(groups[kind])
      .map(id => {
        const match = new RegExp(`^${prefix}(\\d+)$`).exec(String(id))
        return match ? Number(match[1]) : 0
      }))
    counters[key] = Math.max(counters[key] ?? 0, max)
  }
  store.global.counter = counters
  await store.persistGlobal()
  return counts
}
