/**
 * Node model for tiered memory: normalization, importance, tags, and links.
 *
 * Nodes are the v2 logical layer over the same single-document store. The
 * storage unit itself stays at version 1; migration is a logical step in
 * {@link Store.load} keyed on `global.schemaVersion`, so the home JSON unit and
 * the workspace folder unit migrate through identical code and neither risks a
 * host "version mismatch" refusal.
 *
 * Everything here is pure and dependency-free, so the unit tests can exercise
 * it without a host.
 * @module dsh-lazy-memory/lib/nodes
 */

import { estimateTokens, isPlainObject } from './util.js'

/** Longest accepted node body. */
export const MAX_BODY_CHARS = 12000
/** Longest accepted node abstract. */
export const MAX_ABSTRACT_CHARS = 400
/** Longest accepted node title. */
export const MAX_TITLE_CHARS = 160
/** Node kinds. */
export const NODE_KINDS = new Set(['episode', 'fact', 'topic'])
/** Node scopes. */
export const NODE_SCOPES = new Set(['session', 'permanent'])
/** Node states, including the archived long-term tier. */
export const NODE_STATES = new Set(['active', 'archived', 'parked', 'promoted'])
/** The four storage tiers. `live` is derived from short-tier nodes at pre-step,
 * never stored; the other three are persisted on each node. */
export const NODE_TIERS = new Set(['short', 'long', 'archived'])
/** Default tier for a newly created node. */
export const DEFAULT_TIER = 'short'
/** Link relations we store. */
export const LINK_RELATIONS = new Set(['parent', 'child', 'related', 'supersedes', 'prev', 'next'])
/** Logical schema version; 5 adds per-session usage counters. */
export const NODE_SCHEMA_VERSION = 5
/** Key used for usage with no known session (legacy nodes, anonymous callers). */
export const USAGE_FALLBACK_KEY = '*'
/** Max sessions tracked per node; least-recently-used keys are evicted. */
export const MAX_USAGE_SESSIONS = 32

/** Importance is a coarse bucket, not a continuous score. */
export const IMPORTANCE_BUCKETS = 4

/**
 * Normalize the per-session usage map. Each value carries its own access/miss
 * counts and last-access time, mirroring the global scalar fields on the node.
 * Malformed entries are dropped and the map is capped so a widely-shared node
 * cannot grow without bound.
 * @param {unknown} raw - raw `usage` value from storage.
 * @returns {Record<string, {accessCount: number, missCount: number, lastAccessedAt: number}>}
 *   a bounded, normalized map.
 */
export function normalizeUsage(raw) {
  const out = {}
  if (!isPlainObject(raw)) return out
  const counter = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key === '' || !isPlainObject(value)) continue
    out[key] = {
      accessCount: counter(value.accessCount),
      missCount: counter(value.missCount),
      lastAccessedAt: Number.isFinite(value.lastAccessedAt) ? value.lastAccessedAt : 0,
    }
  }
  // Bound the map: keep the most-recently-accessed sessions.
  const keys = Object.keys(out)
  if (keys.length > MAX_USAGE_SESSIONS) {
    keys.sort((a, b) => out[b].lastAccessedAt - out[a].lastAccessedAt || a.localeCompare(b))
    for (const doomed of keys.slice(MAX_USAGE_SESSIONS)) delete out[doomed]
  }
  return out
}

/** Normalize a session id to a stable usage-map key. */
export function usageKey(sessionId) {
  return sessionId === undefined || sessionId === null || String(sessionId) === ''
    ? USAGE_FALLBACK_KEY
    : String(sessionId)
}

/**
 * Read a session's usage entry, falling back to the shared `*` bucket when the
 * session has never touched the node. Never mutates the node.
 * @param {any} node - normalized node.
 * @param {string} [sessionId] - session to look up.
 * @returns {{accessCount: number, missCount: number, lastAccessedAt: number}} entry.
 */
export function usageFor(node, sessionId) {
  const usage = isPlainObject(node?.usage) ? node.usage : {}
  return usage[usageKey(sessionId)] ?? usage[USAGE_FALLBACK_KEY] ?? {
    accessCount: 0, missCount: 0, lastAccessedAt: 0,
  }
}

/**
 * Produce a node with one session's usage signals incremented, updating both
 * the global scalar fields and the per-session bucket. Pure: returns a new node.
 * @param {any} node - normalized node.
 * @param {string} sessionId - session doing the touching.
 * @param {object} [patch] - `{access?: boolean, miss?: boolean, at?: number}`.
 * @returns {any} a new normalized-ready node.
 */
export function withUsageBump(node, sessionId, patch = {}) {
  const key = usageKey(sessionId)
  const at = Number.isFinite(patch.at) ? patch.at : Date.now()
  const usage = normalizeUsage(node?.usage)
  const current = usage[key] ?? { accessCount: 0, missCount: 0, lastAccessedAt: 0 }
  const next = { ...current }
  if (patch.access === true) {
    next.accessCount += 1
    next.lastAccessedAt = at
  }
  if (patch.miss === true) next.missCount += 1
  usage[key] = next
  return {
    ...node,
    usage,
    accessCount: (node?.accessCount ?? 0) + (patch.access === true ? 1 : 0),
    missCount: (node?.missCount ?? 0) + (patch.miss === true ? 1 : 0),
    lastAccessedAt: patch.access === true ? at : (node?.lastAccessedAt ?? 0),
  }
}

/**
 * Normalize an importance/desire/threshold value into a bucket 0..3.
 * Legacy v2 values were floats in [0,1]; those are scaled by 3 on load in the
 * migration, so at runtime a value is already an integer bucket. Anything out
 * of range is clamped.
 * @param {unknown} value - raw value.
 * @param {number} [fallback] - value used when absent or invalid.
 * @returns {number} an integer 0..3.
 */
export function bucketOf(value, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(3, Math.round(value)))
}

/**
 * Convert a legacy v2 float importance ([0,1]) into a bucket 0..3.
 * @param {unknown} value - legacy value.
 * @returns {number} bucket 0..3.
 */
export function bucketFromLegacy(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.min(3, Math.round(value * 3)))
}

/** Deterministic desire → maximum-hop table. The model cannot calibrate a
 * continuous desire against graph topology, so desire is a bucket too. */
export const DESIRE_HOPS = Object.freeze({ 0: 1, 1: 2, 2: 4, 3: 8 })

/**
 * Map a desire bucket to its hard hop budget.
 * @param {unknown} desire - desire bucket 0..3.
 * @returns {number} maximum hops.
 */
export function desireToHops(desire) {
  return DESIRE_HOPS[bucketOf(desire, 3)] ?? 8
}

/**
 * Mechanical (non-LLM) importance floor. The model may raise importance above
 * this, never lower it below — so repeated cycles cannot drift a memory down.
 * It is a *small protection*, not a full-range score: capping it low keeps the
 * text-derived importance as the real discriminator. Before the cap, recency +
 * any link + any injection summed to 3 for ~98% of a mature store, flattening
 * every value-based comparison (index, prune, demotion, GC) into ties.
 *
 * Signals: recency, incoming references, and a citation bonus for a link from
 * a curated (non-default) kind. `injectCount` is deliberately NOT a signal: it
 * is bumped every time a node enters the index, so using it here created a
 * feedback loop (high value → injected often → floor rises → value stays high)
 * that froze the index on its earliest winners.
 *
 * @param {any} node - node to score.
 * @param {any[]} allNodes - whole graph, for incoming-reference counting.
 * @param {number} now - current epoch milliseconds.
 * @param {object} [config] - thresholds and `floorMaxBucket` cap.
 * @returns {number} integer bucket floor 0..floorMaxBucket.
 */
/**
 * Build an incoming-reference index for a graph, so the per-node incoming-link
 * scan in {@link mechanicalFloor} / {@link incomingReferences} can be done in
 * O(1) instead of O(n). A single ranking pass calls those helpers once per node;
 * without the index that made ranking O(n²) and dominated the per-step cost.
 * The counts here are computed with the exact same rules as the original scan:
 * one count per distinct target per referencing node, self-links excluded, and
 * a separate count for curated (`fact`/`topic`) referrers.
 * @param {any[]} allNodes - whole graph.
 * @returns {{counts: Map<string, number>, curated: Map<string, number>}} the index.
 */
export function buildIncomingIndex(allNodes = []) {
  const counts = new Map()
  const curated = new Map()
  for (const candidate of Array.isArray(allNodes) ? allNodes : []) {
    if (!candidate) continue
    // A node's own links to itself never counted as an incoming reference.
    const targets = new Set()
    for (const value of Object.values(candidate.links ?? {})) {
      if (typeof value === 'string') targets.add(value)
      else if (Array.isArray(value)) {
        for (const target of value) if (typeof target === 'string') targets.add(target)
      }
    }
    const isCurated = candidate.kind === 'fact' || candidate.kind === 'topic'
    for (const target of targets) {
      // Only skip a genuine self-link (the original excluded candidates whose
      // id equals the target); a candidate without an id still contributes.
      if (candidate.id !== undefined && candidate.id !== null && target === candidate.id) continue
      counts.set(target, (counts.get(target) ?? 0) + 1)
      if (isCurated) curated.set(target, (curated.get(target) ?? 0) + 1)
    }
  }
  return { counts, curated }
}

/**
 * @param {any} node - node to score.
 * @param {any[]} allNodes - whole graph.
 * @param {number} now - current epoch milliseconds.
 * @param {object} config - settings.
 * @param {{counts: Map<string, number>, curated: Map<string, number>}} [incoming]
 *   optional precomputed index from {@link buildIncomingIndex}. When omitted the
 *   original graph scan runs, so every existing caller keeps its behaviour.
 */
export function mechanicalFloor(node, allNodes = [], now = Date.now(), config = {}, incoming) {
  if (!node) return 0
  const cap = Number.isFinite(config.floorMaxBucket)
    ? Math.max(0, Math.min(3, Math.floor(config.floorMaxBucket)))
    : 1
  let floor = 0
  const age = now - (node.lastAccessedAt || node.createdAt || 0)
  if (age <= (Number.isFinite(config.floorRecencyWindowMs) ? config.floorRecencyWindowMs : 86400000)) floor += 1
  let incomingCount
  let curatedCount
  if (incoming !== undefined) {
    incomingCount = incoming.counts.get(node.id) ?? 0
    curatedCount = incoming.curated.get(node.id) ?? 0
  } else {
    const referrers = (Array.isArray(allNodes) ? allNodes : []).filter(candidate => {
      if (candidate?.id === node.id) return false
      const linkValues = Object.values(candidate.links ?? {})
      return linkValues.some(value => value === node.id || (Array.isArray(value) && value.includes(node.id)))
    })
    incomingCount = referrers.length
    curatedCount = referrers.filter(candidate => candidate.kind === 'fact' || candidate.kind === 'topic').length
  }
  // Both reference buckets share one gate. The citation signal is a SUBTYPE of
  // the reference signal, so leaving it ungated made floorRefThreshold dead: a
  // user raising the threshold to 2 still got +1 from a single link.
  if (incomingCount >= (Number.isFinite(config.floorRefThreshold) ? config.floorRefThreshold : 1)) {
    floor += 1
    // Only a curated kind counts as a citation. `episode` is the DEFAULT kind
    // for every unclassified node, so accepting it made the citation bonus fire
    // on virtually every link in the graph.
    if (curatedCount > 0) floor += 1
  }
  return Math.min(cap, floor)
}

/**
 * Effective importance: the higher of the model's bucket and the mechanical
 * floor. This is what every comparison (index, prune, demotion, trace) uses.
 * @param {any} node - node to score.
 * @param {any[]} allNodes - whole graph.
 * @param {number} now - current epoch milliseconds.
 * @param {object} [config] - floor thresholds.
 * @returns {number} integer bucket 0..3.
 */
export function effectiveImportance(node, allNodes = [], now = Date.now(), config = {}, incoming) {
  return Math.max(bucketOf(node?.importance, 0), mechanicalFloor(node, allNodes, now, config, incoming))
}

/**
 * Clamp an importance-like value into `[0,1]`. Absent or non-numeric becomes the
 * supplied default (0 = lowest for stored importance, 1 = full for desire).
 * @param {unknown} value - raw value.
 * @param {number} [fallback] - value used when absent or invalid.
 * @returns {number} a finite value in `[0,1]`.
 */
export function clampUnit(value, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * Map a stored `state` to its v4 tier. v3 and older nodes have no explicit
 * tier, so their state is the only evidence available:
 *   - active  -> short (warm, eligible for injection)
 *   - archived / promoted / parked -> long (indexed, not injected)
 * The new `archived` tier is only assigned by the deterministic demotion rules,
 * never by this migration, so no v3 data is silently "cleaned".
 * @param {any} raw - raw stored record.
 * @returns {string} one of {@link NODE_TIERS}.
 */
export function tierFromLegacy(raw) {
  if (raw && NODE_TIERS.has(raw.tier)) return raw.tier
  return raw?.state === 'active' ? 'short' : 'long'
}

/**
 * Normalize one stored node, dropping malformed records rather than failing the
 * unit.
 * @param {unknown} raw - stored record.
 * @param {string} key - record key on the medium.
 * @returns {any} the normalized node, or undefined when invalid.
 */
export function normalizeNode(raw, key) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.body !== 'string' || raw.body.trim() === '') return undefined
  if (raw.body.length > MAX_BODY_CHARS) return undefined
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : key
  if (typeof id !== 'string' || id === '') return undefined
  const kind = NODE_KINDS.has(raw.kind) ? raw.kind : 'episode'
  const scope = NODE_SCOPES.has(raw.scope) ? raw.scope : 'session'
  const state = NODE_STATES.has(raw.state) ? raw.state : 'active'
  const links = {}
  if (isPlainObject(raw.links)) {
    for (const relation of LINK_RELATIONS) {
      const value = raw.links[relation]
      if (typeof value === 'string' && value !== '') links[relation] = value
      else if (Array.isArray(value)) {
        const ids = value.filter(item => typeof item === 'string' && item !== '')
        if (ids.length > 0) links[relation] = [...new Set(ids)]
      }
    }
  }
  const source = isPlainObject(raw.source)
    && typeof raw.source.sessionId === 'string'
    && Number.isSafeInteger(raw.source.fromSeq)
    && Number.isSafeInteger(raw.source.toSeq)
    ? {
      sessionId: raw.source.sessionId,
      fromSeq: raw.source.fromSeq,
      toSeq: raw.source.toSeq,
    }
    : null
  return {
    id,
    kind,
    scope,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    /** Portable memory space; empty for records created before v4. */
    spaceId: typeof raw.spaceId === 'string' ? raw.spaceId : '',
    tier: tierFromLegacy(raw),
    turn: Number.isSafeInteger(raw.turn) ? raw.turn : 0,
    fromSeq: Number.isSafeInteger(raw.fromSeq) ? raw.fromSeq : -1,
    toSeq: Number.isSafeInteger(raw.toSeq) ? raw.toSeq : -1,
    title: typeof raw.title === 'string' ? raw.title.slice(0, MAX_TITLE_CHARS) : '',
    abstract: typeof raw.abstract === 'string' ? raw.abstract.slice(0, MAX_ABSTRACT_CHARS) : '',
    body: raw.body.trim().slice(0, MAX_BODY_CHARS),
    tags: Array.isArray(raw.tags) ? raw.tags.filter(tag => typeof tag === 'string' && tag !== '').slice(0, 24) : [],
    links,
    source,
    importance: bucketOf(raw.importance, 0),
    missCount: Number.isSafeInteger(raw.missCount) && raw.missCount >= 0 ? raw.missCount : 0,
    injectCount: Number.isSafeInteger(raw.injectCount) && raw.injectCount >= 0 ? raw.injectCount : 0,
    /** Monotonic access count used by the deterministic activation score. */
    accessCount: Number.isSafeInteger(raw.accessCount) && raw.accessCount >= 0 ? raw.accessCount : 0,
    lastAccessedAt: Number.isFinite(raw.lastAccessedAt) ? raw.lastAccessedAt : 0,
    /** Per-session usage signals; global scalars above remain the aggregate. */
    usage: normalizeUsage(raw.usage),
    state,
    pinned: raw.pinned === true,
    tokens: Number.isFinite(raw.tokens) ? raw.tokens : estimateTokens(raw.body),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    /** Parent session id when this node was authored by a delegated subagent. */
    parentSession: typeof raw.parentSession === 'string' ? raw.parentSession : '',
  }
}

/** Stopwords for the tiny local tokenizer. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'was', 'were', 'are', 'but', 'not',
  'you', 'your', 'its', 'has', 'had', 'have', 'been', 'into', 'about', 'when', 'then',
  'they', 'them', 'their', 'our', 'out', 'now', 'how', 'why', 'what', 'all', 'can',
])

/**
 * Tiny keyword tokenizer: lowercase alphanumerics, drop stopwords and short
 * tokens, keep the most frequent distinct terms. No embeddings, no model call.
 * @param {string} text - source text.
 * @param {number} [limit] - maximum tokens.
 * @param {number} [minLength] - shortest accepted token.
 * @returns {string[]} tags, most frequent first.
 */
export function tokenizeTags(text, limit = 8, minLength = 3) {
  if (typeof text !== 'string') return []
  const counts = new Map()
  for (const raw of text.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []) {
    if (raw.length < minLength || STOPWORDS.has(raw)) continue
    counts.set(raw, (counts.get(raw) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([token]) => token)
}

/**
 * Derive a title, abstract, and tags from distilled bullet text, deterministically.
 * @param {string} body - distilled text (bullets).
 * @param {{tagLimit?: number, tagMinLength?: number}} [options] - tag options.
 * @returns {{title: string, abstract: string, tags: string[]}} node metadata.
 */
export function deriveMetadata(body, options = {}) {
  const lines = String(body ?? '').split('\n').map(line => line.trim()).filter(line => line !== '')
  const clean = line => line.replace(/^[-*]\s*/, '')
  const title = clean(lines[0] ?? '').slice(0, MAX_TITLE_CHARS)
  const abstract = clean(lines[1] ?? lines[0] ?? '').slice(0, MAX_ABSTRACT_CHARS)
  return {
    title,
    abstract,
    tags: tokenizeTags(body, options.tagLimit ?? 8, options.tagMinLength ?? 3),
  }
}

/**
 * A portable space identity for a session.
 *
 * The space is the *working folder*, not the store location: two sessions
 * opened in the same directory share memory in `home` scope exactly as they do
 * in `workspace` scope. The prefix stays `ws:` in both modes so the id is
 * identical for a given folder and switching `memoryScope` does not change what
 * a session can see. Resolution order:
 *
 * 1. in `workspace` scope, the working directory — this was already the rule,
 *    and the store itself is per-folder, so it stays first for compatibility;
 * 2. an explicit `memorySpaceId` — a deliberate cross-folder space;
 * 3. the working directory, which is what makes sharing the default in `home`
 *    scope; before this step, `home` (the default) fell straight through to
 *    step 4, so every session got a private space and the cross-session index
 *    slot could never select anything;
 * 4. `session:<id>`, the legacy per-session space, when no folder is known.
 * @param {any} session - live session, or undefined.
 * @param {object} config - plugin settings; `memorySpaceId` is the stable name.
 * @param {(session: any) => string} [directoryOf] - working-directory reader.
 * @returns {string} the space id, possibly empty.
 */
export function spaceIdFor(session, config = {}, directoryOf) {
  const readable = typeof directoryOf === 'function'
  const folderOf = () => (readable ? workspaceSpaceFor(directoryOf(session)) : '')
  // Workspace scope keys its store by folder, so the folder must win there;
  // reordering this would silently hide nodes written under the folder space.
  if (config.memoryScope === 'workspace') {
    const folder = folderOf()
    if (folder !== '') return folder
  }
  const stable = config.memorySpaceId
  if (typeof stable === 'string' && stable.trim() !== '') return `home:${stable.trim()}`
  const folder = folderOf()
  if (folder !== '') return folder
  // No portable identity: fall back to the session id, preserving legacy
  // per-session visibility until the session has a folder.
  const id = session?.id
  return id === undefined || id === null ? '' : privateSpaceFor(id)
}

/** Normalize a directory string for a stable, case-insensitive space id. */
function pathNormalize(dir) {
  return String(dir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Read a session's effective working directory.
 *
 * A live session object does not reliably carry a header, and the host's
 * `workingDirectory` service is the only authoritative projection. Every known
 * shape is tried in order, because a session that resolves to `''` here writes
 * its memory into a private space instead of the shared folder one.
 * @param {any} ctx - plugin context, for `ctx.get('workingDirectory')`.
 * @param {any} session - live session.
 * @param {any} [service] - pre-resolved `workingDirectory` service.
 * @returns {string} the absolute directory, or `''` when it cannot be known.
 */
export function sessionDirectoryOf(ctx, session, service) {
  const reader = service ?? (typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined)
  if (reader !== undefined && reader !== null && typeof reader.get === 'function') {
    try {
      const directory = reader.get(session)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // Fall through: a disposed or foreign session is not fatal.
    }
  }
  const stored = session?.header?.cwd ?? session?.meta?.cwd ?? session?.surface?.cwd ?? session?.cwd
  return typeof stored === 'string' ? stored : ''
}

/**
 * The workspace space id for a directory, or `''` when the directory is unknown.
 *
 * This is the single constructor of `ws:` space ids. Both the live write path
 * ({@link spaceIdFor}) and the legacy backfill must agree byte-for-byte, or a
 * migrated node lands in a space the next turn never looks at.
 * @param {unknown} dir - absolute working directory.
 * @returns {string} `ws:<normalized>`, or `''`.
 */
export function workspaceSpaceFor(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') return ''
  return `ws:${pathNormalize(dir)}`
}

/**
 * The space that only one session can see.
 *
 * This is the same form the fallback in {@link spaceIdFor} produces, and
 * `visibleInSpace` treats it as the owner's own memory. It is exposed as a
 * named constructor because it is also the deliberate marker `localize` writes:
 * with folder spaces, "session-scoped" no longer means "private" unless the
 * space says so.
 * @param {string} sessionId - owning session.
 * @returns {string} the private space id, or `''` for no session.
 */
export function privateSpaceFor(sessionId) {
  const id = sessionId === undefined || sessionId === null ? '' : String(sessionId)
  return id === '' ? '' : `session:${id}`
}

/**
 * Whether a node is visible in a given space/session. A node is visible when
 * it is permanent, belongs to the space, is legacy-unscoped (`spaceId === ''`)
 * and matches the session id, or is a legacy session node with the exact id.
 *
 * A node stored in the legacy `session:<id>` space stays visible to that
 * session in every space. Spaces used to be per-session by default, so a store
 * written before folder spaces existed is full of them; dropping them on the
 * first read would look like every memory had been deleted. The node is not
 * re-homed, so it becomes visible to neighbours only when it is rewritten.
 * @param {any} node - node to test.
 * @param {string} spaceId - portable space identity from {@link spaceIdFor}.
 * @param {string} sessionId - live session id, for legacy records.
 * @returns {boolean} whether the node is visible.
 */
export function visibleInSpace(node, spaceId, sessionId) {
  if (!node || typeof node.body !== 'string') return false
  if (node.scope === 'permanent') return true
  const stored = node.spaceId
  if (typeof stored === 'string' && stored !== '') {
    if (stored === spaceId) return true
    // Legacy per-session space: still the owning session's own memory.
    return sessionId !== '' && stored === privateSpaceFor(sessionId)
  }
  // Legacy node with no portable space id: fall back to exact session id.
  return node.sessionId === sessionId || sessionId === ''
}

/**
 * Add one link, storing `parent`↔`child` as a pair and keeping other relations
 * as single ids / lists. Mutation is in place on the node's `links`.
 * @param {any} node - node whose links change.
 * @param {string} relation - one of {@link LINK_RELATIONS}.
 * @param {string} target - target node id.
 * @returns {boolean} whether a link was added.
 */
export function addLink(node, relation, target) {
  if (!node || !LINK_RELATIONS.has(relation) || typeof target !== 'string' || target === '') return false
  node.links ??= {}
  const current = node.links[relation]
  if (typeof current === 'string') {
    if (current === target) return false
    node.links[relation] = [current, target]
    return true
  }
  if (Array.isArray(current)) {
    if (current.includes(target)) return false
    current.push(target)
    return true
  }
  node.links[relation] = target
  return true
}

/**
 * Every target id referenced by a node's links.
 * @param {any} node - node to inspect.
 * @returns {string[]} distinct target ids.
 */
export function linkTargets(node) {
  const ids = []
  for (const value of Object.values(node?.links ?? {})) {
    if (typeof value === 'string') ids.push(value)
    else if (Array.isArray(value)) ids.push(...value.filter(item => typeof item === 'string'))
  }
  return [...new Set(ids)]
}

/**
 * Plan `related` edges for a new node from shared tags.
 *
 * Without this, the only edges ever written are the chronological `next`/`prev`
 * pair, so every node has exactly two neighbours and `rankFrontier` can never
 * choose between branches — traversal degenerates into a linked list. Shared
 * tags give the graph real branches without an LLM call. The helper is pure:
 * callers decide whether to persist the returned ids.
 *
 * @param {object} input - new node and the candidates to consider.
 * @param {any} input.node - the newly created node.
 * @param {any[]} [input.candidates] - existing nodes to consider.
 * @param {number} [input.max=3] - cap on emitted edges.
 * @returns {string[]} ids of candidates to relate, most overlapping first.
 */
export function planRelatedLinks({ node, candidates = [], max = 3 }) {
  const tags = new Set((Array.isArray(node?.tags) ? node.tags : []).filter(
    tag => typeof tag === 'string' && tag !== '',
  ))
  if (tags.size === 0 || max <= 0) return []
  const already = new Set(linkTargets(node))
  if (typeof node?.id === 'string') already.add(node.id)
  const scored = []
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.id !== 'string' || already.has(candidate.id)) continue
    const shared = (Array.isArray(candidate.tags) ? candidate.tags : []).filter(tag => tags.has(tag)).length
    if (shared === 0) continue
    scored.push({ id: candidate.id, shared, at: Number(candidate.createdAt) || 0 })
  }
  // Prefer more shared tags, then recency, then id for a stable tiebreak.
  scored.sort((a, b) => (b.shared - a.shared) || (b.at - a.at) || a.id.localeCompare(b.id))
  return scored.slice(0, max).map(entry => entry.id)
}

/**
 * Allocate the next id for a node kind via the store's counter.
 * @param {string} prefix - id prefix (`n`, `b`, `m`, or `t`).
 * @param {number} counter - next counter value.
 * @returns {string} the allocated id.
 */
export function formatNodeId(prefix, counter) {
  return `${prefix}${String(counter).padStart(5, '0')}`
}
