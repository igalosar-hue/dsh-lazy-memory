/**
 * Legacy space backfill: re-home nodes written before folder spaces existed.
 *
 * Before `ws:` spaces, every session wrote to its own `session:<id>` space.
 * {@link visibleInSpace} keeps those nodes visible to their owner but
 * deliberately hides them from neighbours, so a store full of legacy spaces
 * looks to the Memory UI like "only my own memory" even when many sessions ran
 * in the same folder. This module rewrites exactly those legacy spaces into the
 * folder space they belong to.
 *
 * Two properties make the migration safe to run unattended:
 *   - it only re-tags a node whose owning session has a *known* directory, so
 *     an unresolvable session keeps its private space instead of being guessed
 *     into the wrong folder;
 *   - it maps each session to its own directory, so sessions from different
 *     folders land in different `ws:` spaces and are never merged.
 * @module dsh-lazy-memory/lib/backfill
 */

import { workspaceSpaceFor } from './nodes.js'

/** The legacy private-space prefix. */
const LEGACY_PREFIX = 'session:'

/**
 * Whether a stored space id is a legacy per-session space.
 * @param {unknown} spaceId - stored space id.
 * @returns {boolean} true for `session:<id>`.
 */
export function isLegacySpace(spaceId) {
  return typeof spaceId === 'string' && spaceId.startsWith(LEGACY_PREFIX)
}

/**
 * Plan a legacy-space backfill without mutating anything.
 *
 * `directoryOf` receives a session id and returns that session's absolute
 * working directory, or `''` when it cannot be known. Sessions that resolve to
 * no directory are left untouched.
 * @param {any[]} nodes - every node in the store.
 * @param {(sessionId: string) => string} directoryOf - session directory reader.
 * @returns {{moves: Array<{id: string, from: string, to: string}>, skipped: number, spaces: number}}
 *   the planned moves, how many legacy nodes were left alone, and how many
 *   distinct target spaces the plan writes to.
 */
export function planBackfill(nodes, directoryOf) {
  const moves = []
  const targets = new Set()
  let skipped = 0
  // Cache per session: a store holds many nodes per session and the directory
  // reader may touch persistence, so ask once per distinct owner.
  const directories = new Map()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node === null || typeof node !== 'object') continue
    const from = node.spaceId
    if (!isLegacySpace(from)) continue
    // Permanent nodes are visible everywhere already; re-tagging them would
    // rewrite scope for no visibility gain.
    if (node.scope === 'permanent') continue
    const owner = String(node.sessionId ?? '')
    if (owner === '') {
      skipped += 1
      continue
    }
    let directory = directories.get(owner)
    if (directory === undefined) {
      let read = ''
      try { read = directoryOf(owner) } catch { read = '' }
      directory = typeof read === 'string' ? read : ''
      directories.set(owner, directory)
    }
    const to = workspaceSpaceFor(directory)
    if (to === '' || to === from) {
      skipped += 1
      continue
    }
    moves.push({ id: String(node.id), from, to })
    targets.add(to)
  }
  return { moves, skipped, spaces: targets.size }
}

/**
 * Apply a backfill plan, writing only the nodes whose space actually changes.
 * @param {import('./store.js').Store} store - open store.
 * @param {Array<{id: string, from: string, to: string}>} moves - planned moves.
 * @returns {Promise<{moved: number, spaces: number}>} applied counts.
 */
export async function applyBackfill(store, moves) {
  let moved = 0
  const targets = new Set()
  for (const move of Array.isArray(moves) ? moves : []) {
    const node = store.nodes.get(move.id)
    // Re-read: a concurrent write may have re-homed or deleted the node since
    // planning, and a stale plan must not resurrect the old space id.
    if (node === undefined || node.spaceId !== move.from) continue
    await store.putNode({ ...node, spaceId: move.to })
    moved += 1
    targets.add(move.to)
  }
  return { moved, spaces: targets.size }
}
