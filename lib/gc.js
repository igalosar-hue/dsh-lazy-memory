/**
 * Opt-in expiry for cold, low-value, archived session memory.
 *
 * This module never runs on its own: it is a pure planner plus an explicit
 * applier called only by the user-facing `memory_maintain --apply` / GUI
 * "Run GC" action. The default is dry-run, so nothing is deleted until a human
 * opts in twice (enable + run).
 *
 * Eligibility is deliberately narrow — a node must satisfy ALL of:
 *   - scope === 'session' (never permanent/global memory)
 *   - not pinned
 *   - not active (state !== 'active')
 *   - archived tier when gcRequireArchived is true
 *   - owner session unseen for at least gcUnseenMs
 *   - effectiveImportance <= gcMaxImportance
 *
 * No links are followed, no neighbours are touched, and each run is capped by
 * gcMaxPerRun. Every deletion is recorded in the store's global audit log.
 * @module dsh-lazy-memory/lib/gc
 */

import { effectiveImportance } from './nodes.js'
import { readSessionSeen } from './session-seen.js'

/** Global key holding the bounded deletion audit log. */
export const GC_AUDIT_KEY = 'gcDeletions'
/** Maximum audit entries retained. */
const AUDIT_LIMIT = 200

/** Default expiry policy — every run is a dry run until explicitly disabled. */
export const GC_DEFAULTS = Object.freeze({
  gcEnabled: false,
  gcDryRun: true,
  gcUnseenMs: 2592000000,
  gcMaxImportance: 0,
  gcRequireArchived: true,
  gcMaxPerRun: 20,
})

/**
 * Read the GC audit log from a store's global record.
 * @param {any} store - Store or SqliteStore.
 * @returns {Array<{id: string, at: number, reason: string}>} newest last.
 */
export function readGCAudit(store) {
  const value = store?.global?.[GC_AUDIT_KEY]
  return Array.isArray(value) ? value.filter(entry => entry && typeof entry.id === 'string') : []
}

/**
 * Plan which nodes would expire, without mutating anything.
 *
 * @param {object} input - planner inputs.
 * @param {any[]} input.nodes - the nodes this caller is allowed to expire.
 * @param {any[]} [input.allNodes] - the full store population, used only to price
 *   activation. A caller that pre-filters `nodes` by visibility must pass this so
 *   a node's effective importance matches what the panel shows; omitting it
 *   prices against `nodes` itself, which is correct only when `nodes` is already
 *   the whole store.
 * @param {any} [input.store] - store supplying `sessionSeen` global (optional).
 * @param {Record<string, number>} [input.sessionSeen] - explicit last-seen map.
 * @param {Set<string>|string[]|Record<string,unknown>} [input.knownSessions] -
 *   session ids known to still exist. An owner confirmed absent bypasses the
 *   unseen-age gate (its absence is stronger evidence than silence).
 * @param {Record<string, number>} [input.retiredSessions] - session ids the user
 *   explicitly retired; those owners bypass the unseen-age gate.
 * @param {number} [input.now] - current epoch ms.
 * @param {object} [input.config] - GC settings; missing keys use {@link GC_DEFAULTS}.
 * @returns {{planned: any[], audit: any[], enabled: boolean, dryRun: boolean, reason?: string}}
 *   the capped plan and diagnostic flags.
 */
export function planExpiry({ nodes, allNodes, store, sessionSeen, knownSessions, retiredSessions, now = Date.now(), config = {} }) {
  const setting = key => config[key] === undefined ? GC_DEFAULTS[key] : config[key]
  const enabled = setting('gcEnabled') === true
  const dryRun = setting('gcDryRun') !== false
  const unseenMs = Math.max(0, Number(setting('gcUnseenMs')) || 0)
  const maxImportance = Math.max(0, Math.min(3, Math.round(Number(setting('gcMaxImportance')) || 0)))
  const requireArchived = setting('gcRequireArchived') !== false
  const maxPerRun = Math.max(0, Math.floor(Number(setting('gcMaxPerRun')) || 0))
  const seen = sessionSeen !== undefined ? sessionSeen : readSessionSeen(store)
  const known = knownSessions === undefined || knownSessions === null
    ? undefined
    : knownSessions instanceof Set
      ? knownSessions
      : new Set(Array.isArray(knownSessions) ? knownSessions.map(String) : Object.keys(knownSessions))
  const retired = retiredSessions !== null && typeof retiredSessions === 'object' && !Array.isArray(retiredSessions)
    ? retiredSessions
    : {}

  if (!enabled) return { planned: [], audit: readGCAudit(store), enabled, dryRun, reason: 'gcEnabled is false' }

  const list = Array.isArray(nodes) ? nodes : []
  const population = Array.isArray(allNodes) ? allNodes : list
  const candidates = []
  for (const node of list) {
    if (!node || typeof node.id !== 'string') continue
    if (node.scope === 'permanent' || node.pinned === true || node.state === 'active') continue
    if (requireArchived && node.tier !== 'archived') continue
    const owner = typeof node.sessionId === 'string' ? node.sessionId : ''
    if (owner === '') continue
    // Bypass the unseen-age gate only with positive evidence: an explicit user
    // retirement, or a session confirmed absent from a *non-empty* enumeration.
    // An empty set is treated as "unknown", not as proof that every owner is
    // gone - otherwise the first run deletes archived memory of live sessions
    // and skips the gcUnseenMs protection entirely.
    const enumerated = known !== undefined && known.size > 0
    const positivelyGone = owner in retired || (enumerated && !known.has(String(owner)))
    const lastSeen = seen[owner]
    if (!positivelyGone && (!Number.isFinite(lastSeen) || now - lastSeen < unseenMs)) continue
    if (effectiveImportance(node, population, now, config) > maxImportance) continue
    candidates.push(node)
  }
  // Oldest owner first, then stable by id, so a run is reproducible.
  candidates.sort((a, b) => {
    const sa = seen[a.sessionId] ?? 0
    const sb = seen[b.sessionId] ?? 0
    if (sa !== sb) return sa - sb
    return a.id.localeCompare(b.id)
  })
  return {
    planned: candidates.slice(0, maxPerRun),
    audit: readGCAudit(store),
    enabled,
    dryRun,
  }
}

/**
 * Apply a planned expiry. Deletes only the listed ids and appends an audit
 * entry per deletion to the store's global record.
 *
 * @param {object} input - applier inputs.
 * @param {any} input.store - store with `deleteNode` and `persistGlobal`.
 * @param {any[]} input.planned - ids or nodes from {@link planExpiry}.
 * @param {number} [input.now] - current epoch ms.
 * @returns {Promise<{deleted: string[], audit: any[], dryRun: boolean}>} result.
 */
export async function applyExpiry({ store, planned, now = Date.now() }) {
  const ids = (Array.isArray(planned) ? planned : [])
    .map(node => typeof node === 'string' ? node : node?.id)
    .filter(id => typeof id === 'string' && id !== '')
  const deleted = []
  for (const id of ids) {
    try {
      if (await store.deleteNode(id) === true) deleted.push(id)
    } catch {
      // One bad record must not abort the whole bounded run.
    }
  }
  let audit = readGCAudit(store)
  if (deleted.length > 0) {
    const entries = deleted.map(id => ({ id, at: now, reason: 'expiry' }))
    audit = [...audit, ...entries].slice(-AUDIT_LIMIT)
    if (store !== undefined && store !== null) {
      store.global[GC_AUDIT_KEY] = audit
      if (typeof store.persistGlobal === 'function') await store.persistGlobal()
    }
  }
  return { deleted, audit, dryRun: false }
}
