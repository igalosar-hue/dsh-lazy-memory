/**
 * Local maintenance over the node graph: orphans, dangling links, broken
 * chains, cycles, stale sources, and prune candidates. Pure functions, no model
 * call — everything comes from stored node fields.
 *
 * Report-only by default: the analyzer never mutates. Repairs are separate
 * operations the caller applies only with an explicit `apply` flag.
 * @module dsh-lazy-memory/lib/maintenance
 */

import { bucketOf, effectiveImportance, linkTargets } from './nodes.js'

/**
 * Build the set of root ids from which reachability is measured: pinned nodes,
 * permanent facts, and the newest episode of each session.
 * @param {any[]} nodes - all nodes.
 * @returns {Set<string>} root ids.
 */
export function rootsOf(nodes) {
  const roots = new Set()
  const newestBySession = new Map()
  for (const node of nodes) {
    if (node.pinned || node.scope === 'permanent') roots.add(node.id)
    if (node.kind === 'episode') {
      const stamp = node.lastAccessedAt || node.createdAt || 0
      const current = newestBySession.get(node.sessionId)
      if (current === undefined || stamp > current.stamp) {
        newestBySession.set(node.sessionId, { id: node.id, stamp })
      }
    }
  }
  for (const { id } of newestBySession.values()) roots.add(id)
  return roots
}

/**
 * Nodes reachable from the roots by following any stored link, plus all roots.
 * @param {any[]} nodes - all nodes.
 * @returns {Set<string>} reachable ids.
 */
export function reachableFromRoots(nodes) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const reachable = new Set()
  const stack = [...rootsOf(nodes)]
  while (stack.length > 0) {
    const id = stack.pop()
    if (reachable.has(id)) continue
    reachable.add(id)
    const node = byId.get(id)
    if (node === undefined) continue
    for (const target of linkTargets(node)) {
      if (!reachable.has(target)) stack.push(target)
    }
  }
  return reachable
}

/**
 * Analyze the graph and return a bounded report. Never mutates nodes.
 * @param {object} input - analysis inputs.
 * @param {any[]} input.nodes - all nodes.
 * @param {number} input.now - current epoch milliseconds.
 * @param {number} input.orphanMinAgeMs - age before an unreachable node counts as orphan.
 * @param {number} input.orphanImportanceThreshold - importance that protects an orphan.
 * @param {number} input.pruneCandidateMissThreshold - misses that make an orphan prunable.
 * @param {number} input.pruneCandidateImportanceMax - importance ceiling for prunable.
 * @param {number} input.reportLimit - maximum ids listed per category.
 * @param {(sessionId: string, toSeq: number) => number} [input.sessionSeq]
 *   reads a session's current log length for stale-source detection.
 * @param {Record<string, number>} [input.sessionSeen] - last-seen timestamp per session id.
 * @param {number} [input.sessionGcUnseenMs] - age after an unseen session is stale.
 * @returns {object} the maintenance report.
 */
export function analyze({
  nodes, now = Date.now(), orphanMinAgeMs = 604800000,
  orphanImportanceThreshold = 2, pruneCandidateMissThreshold = 3,
  pruneCandidateImportanceMax = 0, reportLimit = 100, sessionSeq, config = {},
  sessionSeen = {}, sessionGcUnseenMs = 2592000000,
}) {
  const all = Array.isArray(nodes) ? nodes : []
  const byId = new Map(all.map(node => [node.id, node]))
  const reachable = reachableFromRoots(all)
  const valueOf = node => effectiveImportance(node, all, now, config)

  const dangling = []
  const brokenChains = []
  const orphans = []
  const protectedOrphans = []
  const pruneCandidates = []
  const staleSources = []
  const cycles = []
  const staleSessionNodes = []

  for (const node of all) {
    for (const target of linkTargets(node)) {
      if (!byId.has(target)) dangling.push({ id: node.id, target })
    }
    const next = node.links?.next
    if (typeof next === 'string' && byId.has(next) && byId.get(next).links?.prev !== node.id) {
      brokenChains.push({ id: node.id, next })
    }
    const age = now - (node.createdAt || 0)
    if (!reachable.has(node.id) && age >= orphanMinAgeMs) {
      const importance = valueOf(node)
      if (importance >= bucketOf(orphanImportanceThreshold, 2) || node.pinned) {
        protectedOrphans.push(node.id)
      } else {
        orphans.push(node.id)
        if (node.missCount >= pruneCandidateMissThreshold && importance <= bucketOf(pruneCandidateImportanceMax, 0)) {
          pruneCandidates.push(node.id)
        }
      }
    }
    if (node.source && typeof sessionSeq === 'function' && Number.isSafeInteger(node.source.toSeq)) {
      const seq = sessionSeq(node.source.sessionId)
      if (Number.isSafeInteger(seq) && node.source.toSeq >= seq) staleSources.push(node.id)
    }
    // Scope-aware GC signal: a session-scoped node whose owning session has
    // not been seen recently is a candidate. Permanent (global) memory is
    // never eligible, and pinned nodes are always protected.
    if (node.scope === 'session' && node.sessionId && !node.pinned) {
      const seen = sessionSeen[node.sessionId]
      if (typeof seen === 'number' && Number.isFinite(seen) && now - seen >= sessionGcUnseenMs) {
        staleSessionNodes.push(node.id)
      }
    }
  }

  // Deterministic cycle detection over `related` / `supersedes` edges.
  const color = new Map()
  const stackEdges = []
  const visit = (id) => {
    if (color.get(id) === 2) return
    if (color.get(id) === 1) {
      const start = stackEdges.indexOf(id)
      const cycle = stackEdges.slice(start >= 0 ? start : 0).concat(id)
      if (cycle.length > 1) cycles.push(cycle)
      return
    }
    color.set(id, 1)
    stackEdges.push(id)
    const node = byId.get(id)
    for (const relation of ['related', 'supersedes']) {
      const value = node?.links?.[relation]
      const targets = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
      for (const target of targets) {
        if (byId.has(target) && color.get(target) !== 2) visit(target)
      }
    }
    stackEdges.pop()
    color.set(id, 2)
  }
  for (const node of all) if (!color.has(node.id)) visit(node.id)

  const cap = arr => arr.slice(0, reportLimit)
  const tierCounts = { short: 0, long: 0, archived: 0 }
  for (const node of all) {
    const tier = node.tier === 'long' || node.tier === 'archived' ? node.tier : 'short'
    tierCounts[tier] += 1
  }
  return {
    counts: {
      nodes: all.length,
      tiers: tierCounts,
      dangling: dangling.length,
      brokenChains: brokenChains.length,
      orphans: orphans.length,
      protectedOrphans: protectedOrphans.length,
      pruneCandidates: pruneCandidates.length,
      staleSources: staleSources.length,
      cycles: cycles.length,
      staleSessionNodes: staleSessionNodes.length,
    },
    dangling: cap(dangling),
    brokenChains: cap(brokenChains),
    orphans: cap(orphans),
    protectedOrphans: cap(protectedOrphans),
    pruneCandidates: cap(pruneCandidates),
    staleSources: cap(staleSources),
    cycles: cap(cycles),
    staleSessionNodes: cap(staleSessionNodes),
  }
}

/**
 * Render a bounded, human/model-facing maintenance report.
 * @param {object} report - output of {@link analyze}.
 * @returns {string} text report.
 */
export function renderMaintenanceReport(report) {
  const c = report.counts
  const lines = [
    `Memory maintenance (local, no model call): ${c.nodes} nodes`,
    `tiers: short ${c.tiers.short} · long ${c.tiers.long} · archived ${c.tiers.archived}`,
    `dangling links: ${c.dangling}${report.dangling.length ? ` (${report.dangling.slice(0, 5).map(item => `${item.id}->${item.target}`).join(', ')})` : ''}`,
    `broken chains: ${c.brokenChains}`,
    `orphans: ${c.orphans} (${c.protectedOrphans} protected by importance/pin)`,
    `prune candidates: ${c.pruneCandidates}`,
    `stale sources: ${c.staleSources}`,
    `cycles: ${c.cycles}`,
    `stale-session nodes: ${c.staleSessionNodes} (session-scoped, owner unseen; report only)`,
    'Report only, no model call — nothing was changed. Delete explicitly with memory_forget if desired.',
  ]
  return lines.join('\n')
}
