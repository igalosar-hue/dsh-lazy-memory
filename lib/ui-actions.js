/**
 * Interactive Maintenance actions for the Memory GUI.
 *
 * The route layer resolves the session's store and visibility scope, then calls
 * `applyUIAction()` for the actual mutation. Keeping mutation in a pure seam
 * makes it testable without a live webServer and keeps the same visibility
 * rules as the model-facing tools: a session may only act on nodes in its own
 * space (plus permanent/global nodes).
 *
 * Actions are deliberately narrow and reversible where possible:
 *   - `pin` / `unpin` — toggle the pinned flag.
 *   - `swap` — toggle a block between active and parked (same as the CLI).
 *   - `promote` — copy a block's text into permanent memory (same as the CLI).
 *   - `forget` — delete one node, block or memory by id.
 *   - `globalize` / `localize` — toggle a node's scope between `permanent`
 *     (visible and injectable in every session/workspace) and `session`.
 *     `localize` also writes the private space, because a session-scoped node
 *     in a folder space is readable by every session in that folder.
 *   - `retireSession` / `unretireSession` — mark/unmark a session id in the
 *     persisted `retiredSessions` map. Retirement flags its nodes for GC;
 *     it never deletes anything by itself and is reversible.
 *
 * No action follows links and none touches another session's space.
 * @module dsh-lazy-memory/lib/ui-actions
 */

import { visibleInSpace, privateSpaceFor } from './nodes.js'
import { retireSession, unretireSession } from './retired-sessions.js'

/** Actions the GUI is allowed to dispatch. */
export const UI_ACTIONS = Object.freeze([
  'pin', 'unpin', 'swap', 'promote', 'forget', 'globalize', 'localize',
  'retireSession', 'unretireSession',
])

/**
 * Resolve a node that the given session is allowed to touch.
 * @param {any} store - session store.
 * @param {string} id - node id.
 * @param {string} spaceId - session space id.
 * @param {string} sessionId - live session id (legacy fallback).
 * @returns {any} the visible node, or undefined.
 */
function visibleNode(store, id, spaceId, sessionId) {
  if (typeof id !== 'string' || id === '') return undefined
  const node = typeof store?.getNode === 'function' ? store.getNode(id) : undefined
  if (node === undefined) return undefined
  return visibleInSpace(node, spaceId, sessionId) ? node : undefined
}

/**
 * Apply one maintenance action and return a short human-readable result.
 *
 * @param {object} input - action inputs.
 * @param {any} input.store - resolved session store.
 * @param {string} input.action - one of {@link UI_ACTIONS}.
 * @param {string} [input.id] - target id (node, block or memory depending on action).
 * @param {string} [input.kind] - `node` | `block` | `memory` for `forget`.
 * @param {string} input.spaceId - session space id for visibility checks.
 * @param {string} [input.sessionId] - live session id (legacy visibility fallback).
 * @returns {Promise<{ok: true, text: string, action: string, id: string, updated?: any}>} result.
 * @throws {Error} on unknown action, missing id, or out-of-scope target.
 */
export async function applyUIAction({ store, action, id, kind, spaceId, sessionId = '' }) {
  if (!UI_ACTIONS.includes(action)) throw new Error(`unknown action '${String(action)}'`)
  if (typeof id !== 'string' || id === '') throw new Error('missing id')
  if (store === undefined || store === null) throw new Error('no store for this session')

  if (action === 'pin' || action === 'unpin') {
    const node = visibleNode(store, id, spaceId, sessionId)
    if (node === undefined) throw new Error(`unknown or out-of-scope node ${id}`)
    const pinned = action === 'pin'
    await store.putNode({ ...node, pinned })
    return { ok: true, action, id, text: `${id} ${pinned ? 'pinned' : 'unpinned'}.` }
  }

  if (action === 'swap') {
    const block = typeof store.getBlock === 'function' ? store.getBlock(id) : undefined
    if (block === undefined) throw new Error(`unknown block ${id}`)
    // Blocks carry a session id; refuse to touch another session's block.
    if (String(block.sessionId ?? '') !== String(sessionId)) {
      throw new Error(`block ${id} belongs to another session`)
    }
    const state = block.state === 'active' ? 'parked' : 'active'
    await store.setBlockState(id, state)
    return { ok: true, action, id, text: `Swapped ${id} to ${state}; the next step renders the new active set.` }
  }

  if (action === 'promote') {
    const block = typeof store.getBlock === 'function' ? store.getBlock(id) : undefined
    if (block === undefined) throw new Error(`unknown block ${id}`)
    if (String(block.sessionId ?? '') !== String(sessionId)) {
      throw new Error(`block ${id} belongs to another session`)
    }
    const existing = block.memoryId !== undefined && block.memoryId !== ''
      ? store.getMemory(block.memoryId)
      : store.findMemoryBySource(block.id)
    if (existing !== undefined) {
      return { ok: true, action, id, text: `Already promoted as ${existing.id}; nothing changed.` }
    }
    const memory = await store.addMemory({ text: block.text, sourceBlock: block.id })
    await store.setBlockState(block.id, 'promoted', { memoryId: memory.id })
    return {
      ok: true,
      action,
      id,
      text: `Promoted ${block.id} to permanent memory ${memory.id}; it is rendered in every session.`,
    }
  }

  if (action === 'globalize' || action === 'localize') {
    const node = visibleNode(store, id, spaceId, sessionId)
    if (node === undefined) throw new Error(`unknown or out-of-scope node ${id}`)
    const scope = action === 'globalize' ? 'permanent' : 'session'
    // Scope alone no longer decides privacy: a session-scoped node in a folder
    // space is readable by every session in that folder. `localize` therefore
    // also moves the node into the private space, and `globalize` leaves the
    // space untouched because permanent nodes are visible everywhere anyway.
    const next = scope === 'session'
      ? { ...node, scope, spaceId: privateSpaceFor(sessionId) }
      : { ...node, scope }
    const updated = await store.putNode(next)
    const where = scope === 'permanent'
      ? 'global (visible in every session and workspace)'
      : 'visible only to this session'
    return {
      ok: true,
      action,
      id,
      text: `${id} is now ${where}${sessionId ? ` (set by session ${sessionId})` : ''}.`,
      updated,
    }
  }

  if (action === 'retireSession' || action === 'unretireSession') {
    // `id` here is a session id, not a node id. The caller must name an owner
    // that actually has memory in this store, so a typo cannot create a stray
    // marker. Retirement is a store-global decision, not space-scoped.
    const owners = new Set(
      typeof store.listNodes === 'function'
        ? store.listNodes().map(node => String(node.sessionId ?? '')).filter(Boolean)
        : [],
    )
    if (!owners.has(id)) throw new Error(`session ${id} has no memory in this store`)
    const changed = action === 'retireSession'
      ? await retireSession(store, id)
      : await unretireSession(store, id)
    return {
      ok: true,
      action,
      id,
      text: changed
        ? `Session ${id} ${action === 'retireSession' ? 'retired' : 'unretired'}.`
        : `Session ${id} was already ${action === 'retireSession' ? 'retired' : 'not retired'}; nothing changed.`,
    }
  }

  // forget
  if (kind === 'node') {
    const node = visibleNode(store, id, spaceId, sessionId)
    if (node === undefined) throw new Error(`unknown or out-of-scope node ${id}`)
    const removed = await store.deleteNode(id)
    if (!removed) throw new Error(`failed to delete node ${id}`)
    return { ok: true, action, id, text: `Deleted node ${id}.` }
  }
  if (kind === 'memory') {
    const removed = await store.deleteMemory(id)
    if (!removed) throw new Error(`unknown memory ${id}`)
    return { ok: true, action, id, text: `Deleted memory ${id}.` }
  }
  if (kind === 'block') {
    const block = typeof store.getBlock === 'function' ? store.getBlock(id) : undefined
    if (block === undefined) throw new Error(`unknown block ${id}`)
    if (String(block.sessionId ?? '') !== String(sessionId)) {
      throw new Error(`block ${id} belongs to another session`)
    }
    const removed = await store.deleteBlock(id)
    if (!removed) throw new Error(`failed to delete block ${id}`)
    return { ok: true, action, id, text: `Deleted block ${id}.` }
  }
  throw new Error(`unknown forget kind '${String(kind)}'; use node, block or memory`)
}
