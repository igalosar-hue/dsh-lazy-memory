/**
 * Deterministic memory activation and tier transitions — the cognitive rules
 * the memory gate applies without a model call.
 *
 * Activation is ACT-R-like but deliberately coarse and reproducible: it is
 * computed on read from persisted signal fields, never stored, so ranking can
 * be recomputed identically after a restart or a file move. Nothing here
 * touches the store or the host.
 * @module dsh-lazy-memory/lib/activation
 */

import { bucketOf, buildIncomingIndex, effectiveImportance, usageFor } from './nodes.js'

/**
 * Compute a node's activation score from persisted signals.
 *
 *   ln(1 + accessCount) − decay·ln(1 + ageHours) + 0.25·incomingRefs
 *   − 0.15·missCount + 0.8·importance + 0.5·(permanent ? 1 : 0)
 *
 * `pinned` nodes return Infinity so they always win ranking and are never
 * demoted. `config` supplies `activationDecay` (default 0.15).
 * @param {any} node - node to score.
 * @param {any[]} allNodes - whole graph, for incoming reference counting.
 * @param {number} now - current epoch milliseconds.
 * @param {object} [config] - settings.
 * @returns {number} activation score.
 */
export function activationScore(node, allNodes = [], now = Date.now(), config = {}, sessionId = '', incoming) {
  if (!node) return -Infinity
  if (node.pinned === true) return Infinity
  const decay = Number.isFinite(config.activationDecay) ? config.activationDecay : 0.15
  let accesses = Math.max(0, node.accessCount ?? node.injectCount ?? 0)
  let lastAt = node.lastAccessedAt || node.createdAt || now
  let misses = node.missCount ?? 0
  // Opt-in per-session signals: a node hammered in session A must not carry that
  // popularity into session B. Fall back to the global scalars when the map has
  // no entry for the caller (legacy nodes, anonymous callers).
  if (config.perSessionUsage === true && sessionId !== '') {
    const usage = usageFor(node, sessionId)
    if (usage.accessCount > 0 || usage.missCount > 0 || usage.lastAccessedAt > 0) {
      accesses = Math.max(0, usage.accessCount || node.injectCount || 0)
      lastAt = usage.lastAccessedAt || lastAt
      misses = usage.missCount
    }
  }
  const ageHours = Math.max(0, (now - lastAt) / 3600000)
  const incomingCount = incomingReferences(node, allNodes, incoming)
  const importance = effectiveImportance(node, allNodes, now, config, incoming)
  return Math.log1p(accesses)
    - decay * Math.log1p(ageHours)
    + 0.25 * incomingCount
    - 0.15 * misses
    + 0.8 * importance
    + (node.scope === 'permanent' ? 0.5 : 0)
}

/**
 * Activation for archiving: a node is protected if it is valuable in ANY
 * session. With per-session usage on, take the highest activation across all
 * known usage keys plus the global aggregate; otherwise the single score.
 */
export function activationScoreForArchive(node, allNodes = [], now = Date.now(), config = {}, sessionId = '', incoming) {
  const base = activationScore(node, allNodes, now, config, sessionId, incoming)
  if (config.perSessionUsage !== true || !node || !node.usage) return base
  let best = base
  for (const key of Object.keys(node.usage)) {
    best = Math.max(best, activationScore(node, allNodes, now, config, key, incoming))
  }
  return best
}

/**
 * Count incoming links from other nodes.
 * @param {any} node - target node.
 * @param {any[]} allNodes - whole graph.
 * @returns {number} number of distinct referencing nodes.
 */
export function incomingReferences(node, allNodes, incoming) {
  if (incoming !== undefined) return incoming.counts.get(node?.id) ?? 0
  return (Array.isArray(allNodes) ? allNodes : []).filter(candidate => {
    if (!candidate || candidate.id === node?.id) return false
    return Object.values(candidate.links ?? {}).some(value =>
      value === node?.id || (Array.isArray(value) && value.includes(node?.id)))
  }).length
}

/**
 * Rank nodes by activation, with stable tie-breaks.
 * @param {any[]} nodes - candidates.
 * @param {object} [input] - context (`now`, `config`, `allNodes`).
 * @returns {any[]} sorted copy, highest activation first.
 */
export function rankByActivation(nodes, input = {}) {
  const all = Array.isArray(input.allNodes) ? input.allNodes : Array.isArray(nodes) ? nodes : []
  const now = input.now ?? Date.now()
  const config = input.config ?? {}
  const sessionId = input.sessionId ?? ''
  const score = input.archive === true ? activationScoreForArchive : activationScore
  // Build once: each score otherwise rescans the whole graph for incoming refs.
  const incoming = buildIncomingIndex(all)
  return [...(Array.isArray(nodes) ? nodes : [])].sort((a, b) => {
    const sa = score(a, all, now, config, sessionId, incoming)
    const sb = score(b, all, now, config, sessionId, incoming)
    if (sa !== sb) return sb - sa
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return String(a.id).localeCompare(String(b.id))
  })
}

/**
 * Decide which short-tier nodes to demote to long under the short-tier budget.
 * Importance does NOT protect a node here: protection exists only for archived
 * demotion, so any node may move short -> long. Only pinned nodes are exempt.
 * @param {object} input - nodes, budget, thresholds.
 * @param {boolean} [input.perOwner] - budget each session separately.
 * @param {string} [input.sessionId] - the session running this pass; permanent
 *   nodes join its group so they share the local budget instead of getting a
 *   second one.
 * @returns {{demote: string[], activeTokens: number, projectedTokens: number}} plan.
 */
export function planShortDemotion({
  nodes, maxNodes = 8, maxTokens = 4000,
  minShort = 1, now = Date.now(), config = {}, perOwner = false, sessionId = '',
}) {
  const all = Array.isArray(nodes) ? nodes : []
  const short = all.filter(node => node.tier === 'short' && !node.pinned)
  const tokens = node => Number.isFinite(node.tokens) ? node.tokens : 0
  const demote = []
  let projectedTokens = 0
  // When memory is shared across sessions, each session owns its own short
  // budget. A busy neighbour must never demote this session's hot nodes.
  // Permanent nodes are shared, so they join the *current* session's group rather
  // than getting a separate global budget: a second budget for them would let the
  // space hold up to `shortMaxNodes` extra short nodes that the documented
  // isolation does not account for.
  const owner = String(sessionId ?? '')
  // Per-owner budgeting needs to know which owner is running the pass. Without it
  // a permanent node would have to invent a key, which is exactly the extra global
  // budget this grouping exists to avoid — so fall back to one shared budget.
  // Each group carries the session whose usage signals should score it.
  const groups = perOwner && owner !== ''
    ? (() => {
      const map = new Map()
      for (const node of short) {
        // A permanent node follows the session running this pass, so it competes
        // inside that session's budget instead of getting one of its own.
        const key = node.scope === 'permanent' ? owner : String(node.sessionId ?? '')
        if (!map.has(key)) map.set(key, { key, nodes: [] })
        map.get(key).nodes.push(node)
      }
      return [...map.values()]
    })()
    : [{ key: owner, nodes: short }]
  for (const { key, nodes: group } of groups) {
    const ranked = rankByActivation(group, { allNodes: all, now, config, sessionId: key })
    const keep = ranked.slice()
    let used = keep.reduce((sum, node) => sum + tokens(node), 0)
    const groupDemote = []
    for (let index = keep.length - 1; index >= 0; index -= 1) {
      const node = keep[index]
      if (keep.length - groupDemote.length <= minShort) break
      if (used <= maxTokens && keep.length - groupDemote.length <= maxNodes) break
      groupDemote.push(node.id)
      used -= tokens(node)
    }
    demote.push(...groupDemote)
    projectedTokens += used
  }
  return {
    demote,
    activeTokens: all.filter(node => node.tier === 'short').reduce((sum, node) => sum + tokens(node), 0),
    projectedTokens,
  }
}

/**
 * Decide which long-tier nodes to archive. A node is archived only when it is
 * old, low-activation, high-miss, low-importance, and unreferenced; pinned and
 * permanent nodes are never archived.
 * @param {object} input - nodes and thresholds.
 * @returns {string[]} ids to archive.
 */
export function planArchiving({
  nodes, now = Date.now(),
  archiveAfterMs = 2592000000, archiveActivationMax = 0.2,
  archiveMissMin = 3, archiveImportanceMax = 0,
  config = {},
}) {
  const all = Array.isArray(nodes) ? nodes : []
  return all.filter(node => {
    if (node.tier !== 'long' || node.pinned || node.scope === 'permanent') return false
    const age = now - (node.lastAccessedAt || node.createdAt || 0)
    if (age < archiveAfterMs) return false
    if ((node.missCount ?? 0) < archiveMissMin) return false
    if (effectiveImportance(node, all, now, config) > bucketOf(archiveImportanceMax, 0)) return false
    return activationScoreForArchive(node, all, now, config) <= archiveActivationMax
  }).map(node => node.id)
}

/**
 * Keyword-overlap signal: score a node's searchable text against a query.
 * Deterministic, bounded, and model-free.
 * @param {any} node - node to score.
 * @param {string} query - lowercased query text.
 * @returns {number} number of distinct overlapping terms (length >= 2).
 */
export function overlapScore(node, query) {
  const terms = [...new Set(String(query ?? '').toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [])]
  if (terms.length === 0) return 0
  const haystack = `${node?.title ?? ''} ${node?.abstract ?? ''} ${(node?.tags ?? []).join(' ')}`.toLowerCase()
  return terms.filter(term => haystack.includes(term)).length
}

/**
 * Select nodes to remind about on a periodic step: highest-activation short
 * nodes not in the cooldown window, optionally boosted by keyword overlap.
 * @param {object} input - nodes, step, cooldown, budgets, query.
 * @returns {any[]} selected nodes, highest priority first.
 */
export function planReminder({
  nodes, step = 0, everyNSteps = 6, cooldownSteps = 12,
  maxNodes = 3, maxTokens = 300, lastInjectedStep = {},
  query = '', now = Date.now(), config = {}, sessionId = '',
}) {
  if (everyNSteps <= 0 || step <= 0 || step % everyNSteps !== 0) return []
  const all = Array.isArray(nodes) ? nodes : []
  const eligible = all.filter(node => {
    if (node.tier !== 'short' || node.state === 'parked') return false
    const last = lastInjectedStep[node.id]
    return last === undefined || step - last >= cooldownSteps
  })
  const ranked = rankByActivation(eligible, { allNodes: all, now, config, sessionId })
    .map(node => ({ node, overlap: overlapScore(node, query) }))
    .sort((a, b) => b.overlap - a.overlap || 0)
  const selected = []
  let used = 0
  for (const { node } of ranked) {
    if (selected.length >= maxNodes) break
    const cost = Math.ceil(String(node.abstract || node.title || node.body || '').length / 4)
    if (used + cost > maxTokens && selected.length > 0) break
    selected.push(node)
    used += cost
  }
  return selected
}

