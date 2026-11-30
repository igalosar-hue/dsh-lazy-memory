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
 *   - `deleteSessionNodes` / `archiveSessionNodes` — batch delete or archive
 *     every visible, unpinned node owned by one session. Unlike retirement these
 *     act immediately; archiving keeps the body in the archive file, deleting is
 *     irreversible. Pinned nodes are always skipped so an deliberately kept
 *     memory cannot be lost by a broad sweep.
 *   - `deleteMissingOwnerNodes` — delete every node of a session CONFIRMED absent
 *     from session storage. Space-independent (a missing owner's nodes are
 *     unreachable from any live space), but refused unless `knownSessions`
 *     positively proves the owner is gone; pinned/global nodes are still skipped.
 *
 *   - `deleteOwnerNodesAllSpaces` / `archiveOwnerNodesAllSpaces` — batch delete
 *     or archive every node of an owner regardless of workspace space, for
 *     owners listed store-wide but not visible from the current space. Pinned
 *     and global nodes are still skipped. The GUI shows these only for such
 *     out-of-space owners, behind an explicit confirm naming the owner/count.
 *
 * Space-independent actions exist only for owner cleanup; no action follows
 * links, and per-node actions remain confined to the acting session's space.
 * @module dsh-lazy-memory/lib/ui-actions
 */

import { visibleInSpace, privateSpaceFor } from './nodes.js'
import { retireSession, unretireSession } from './retired-sessions.js'

/** Actions the GUI is allowed to dispatch. */
export const UI_ACTIONS = Object.freeze([
  'pin', 'unpin', 'swap', 'promote', 'forget', 'globalize', 'localize',
  'retireSession', 'unretireSession', 'deleteSessionNodes', 'archiveSessionNodes',
  'deleteMissingOwnerNodes', 'deleteOwnerNodesAllSpaces', 'archiveOwnerNodesAllSpaces',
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
 * @param {Set<string>|string[]|Record<string,any>} [input.knownSessions] - session
 *   ids known to storage; used to confirm an owner is genuinely gone before the
 *   space-independent `deleteMissingOwnerNodes` action deletes anything.
 * @returns {Promise<{ok: true, text: string, action: string, id: string, updated?: any}>} result.
 * @throws {Error} on unknown action, missing id, or out-of-scope target.
 */
export async function applyUIAction({ store, action, id, kind, spaceId, sessionId = '', knownSessions }) {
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

  if (action === 'deleteSessionNodes' || action === 'archiveSessionNodes') {
    // Batch operations on one owner. `id` is a session id, not a node id. Only
    // nodes the acting session can see are eligible, so a shared folder store
    // cannot be swept from a neighbouring session. Permanent/global nodes are
    // never touched and pinned nodes are skipped: a deliberate keep survives a
    // broad sweep. The result reports skipped counts so the UI can show them.
    const all = typeof store.listNodes === 'function' ? store.listNodes() : []
    const mine = all.filter(node =>
      String(node.sessionId ?? '') === id && visibleInSpace(node, spaceId, sessionId))
    if (mine.length === 0) {
      // The owner list is store-wide, so an owner can be listed while its nodes
      // live only in another space. The UI hides the batch buttons for these;
      // this guard explains the rare case where the state changed since render.
      throw new Error(`session ${id} has no memory visible from this session's space; open it from its own workspace to act on it`)
    }
    const targets = mine.filter(node => node.scope !== 'permanent' && node.pinned !== true)
    const skippedPinned = mine.filter(node => node.pinned === true).length
    const skippedGlobal = mine.filter(node => node.scope === 'permanent').length
    const removing = action === 'deleteSessionNodes'
    if (typeof store[removing ? 'deleteNode' : 'setNodeTier'] !== 'function') {
      throw new Error(`store does not support ${removing ? 'deleteNode' : 'setNodeTier'}`)
    }
    let changed = 0
    for (const node of targets) {
      try {
        const done = removing
          ? await store.deleteNode(node.id)
          // Tier and state must move together: lib/gc.js only expires nodes
          // whose state is not 'active', so a tier-only archive would leave
          // every batched node permanently ineligible for GC.
          : await store.setNodeTier(node.id, 'archived', { state: 'archived' })
        if (removing ? done === true : done !== undefined && done !== null) changed += 1
      } catch {
        // One bad record must not abort the whole batch.
      }
    }
    const skipped = skippedPinned + skippedGlobal
    return {
      ok: true,
      action,
      id,
      changed,
      skipped,
      text: `${removing ? 'Deleted' : 'Archived'} ${changed} node(s) for session ${id}`
        + (skipped > 0 ? `; skipped ${skipped} pinned/global node(s).` : '.'),
    }
  }

  if (action === 'deleteOwnerNodesAllSpaces' || action === 'archiveOwnerNodesAllSpaces') {
    // Batch operations on an owner whose nodes live in a DIFFERENT workspace
    // space. The normal `deleteSessionNodes`/`archiveSessionNodes` above are
    // deliberately confined to the acting session's space; these variants are
    // intentionally space-independent so an owner listed store-wide but with
    // `visibleNodes === 0` can still be cleaned up. The GUI only shows these
    // buttons for such out-of-space owners and confirms with the owner id and
    // full node count. Pinned and global nodes are still skipped.
    const all = typeof store.listNodes === 'function' ? store.listNodes() : []
    const mine = all.filter(node => String(node.sessionId ?? '') === String(id))
    if (mine.length === 0) {
      return { ok: true, action, id, changed: 0, skipped: 0, text: `Session ${id} has no memory left.` }
    }
    const targets = mine.filter(node => node.scope !== 'permanent' && node.pinned !== true)
    const skipped = mine.length - targets.length
    const removing = action === 'deleteOwnerNodesAllSpaces'
    if (typeof store[removing ? 'deleteNode' : 'setNodeTier'] !== 'function') {
      throw new Error(`store does not support ${removing ? 'deleteNode' : 'setNodeTier'}`)
    }
    let changed = 0
    for (const node of targets) {
      try {
        const done = removing
          ? await store.deleteNode(node.id)
          : await store.setNodeTier(node.id, 'archived', { state: 'archived' })
        if (removing ? done === true : done !== undefined && done !== null) changed += 1
      } catch {
        // One bad record must not abort the whole batch.
      }
    }
    return {
      ok: true,
      action,
      id,
      changed,
      skipped,
      text: `${removing ? 'Deleted' : 'Archived'} ${changed} node(s) for session ${id} across all spaces`
        + (skipped > 0 ? `; skipped ${skipped} pinned/global node(s).` : '.'),
    }
  }

  if (action === 'deleteMissingOwnerNodes') {
    // Delete every node owned by a session that is confirmed ABSENT from
    // storage. Unlike `deleteSessionNodes` this is intentionally NOT confined
    // to the acting session's space: a missing owner's nodes are, by
    // definition, unreachable from any live space, which is exactly why the
    // normal batch buttons are hidden and this action is the only way to clear
    // the stale owner out of "Sessions with memory".
    //
    // Safety: require positive evidence the owner is gone. `knownSessions`
    // comes from sessionQuery (live + persisted); undefined means "cannot
    // tell" and the action is refused. A still-known owner is refused too.
    const known = knownSessions === undefined || knownSessions === null
      ? undefined
      : knownSessions instanceof Set
        ? knownSessions
        : new Set(Array.isArray(knownSessions) ? knownSessions.map(String) : Object.keys(knownSessions))
    if (known === undefined) {
      throw new Error('session existence is unknown; cannot confirm this owner is deleted')
    }
    if (known.has(String(id))) {
      throw new Error(`session ${id} still exists in storage; refusing to delete its memory`)
    }
    const all = typeof store.listNodes === 'function' ? store.listNodes() : []
    const mine = all.filter(node => String(node.sessionId ?? '') === String(id))
    if (mine.length === 0) return { ok: true, action, id, changed: 0, skipped: 0, text: `Session ${id} has no memory left.` }
    const targets = mine.filter(node => node.scope !== 'permanent' && node.pinned !== true)
    const skipped = mine.length - targets.length
    if (typeof store.deleteNode !== 'function') throw new Error('store does not support deleteNode')
    let changed = 0
    for (const node of targets) {
      try {
        if (await store.deleteNode(node.id) === true) changed += 1
      } catch {
        // One bad record must not abort the whole sweep.
      }
    }
    return {
      ok: true,
      action,
      id,
      changed,
      skipped,
      text: `Deleted ${changed} node(s) for deleted session ${id}`
        + (skipped > 0 ? `; skipped ${skipped} pinned/global node(s).` : '.'),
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
