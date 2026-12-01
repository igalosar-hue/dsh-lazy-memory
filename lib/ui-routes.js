/**
 * Same-origin HTTP route for the Memory conversation view.
 *
 * Registered by a child plugin in profiles that mount a webServer, so headless
 * profiles stay unaffected. The browser half fetches `/lazymemory/state`
 * relatively; authentication is delegated to the connection service the same
 * way the shipped web adapters authorize their index routes.
 * @module dsh-lazy-memory/lib/ui-routes
 */

import { buildUIState } from './ui-state.js'
import { spaceIdFor, visibleInSpace, effectiveImportance } from './nodes.js'
import { analyze } from './maintenance.js'
import { readSessionSeen } from './session-seen.js'
import { applyUIAction, UI_ACTIONS } from './ui-actions.js'
import { planExpiry, applyExpiry } from './gc.js'
import { storageInfo } from './storage-info.js'

/** Hard cap on a POST body. The largest legitimate action is a few dozen bytes. */
const MAX_BODY_CHARS = 64 * 1024

/**
 * Register the read-only state route.
 * @param {any} ctx - child plugin context carrying webServer/sessions/agents.
 * @param {object} deps - live seams from the parent plugin.
 * @param {() => object} deps.config - live settings proxy.
 * @param {(session: any) => Promise<any>} deps.storeFor - resolve the store for one session.
 * @param {() => any} deps.gateState - gate accessor `(sessionId, spaceId) => state`.
 * @param {(session: any) => string} deps.directoryOf - session working directory.
 * @param {(session: any) => Promise<object>} [deps.compactionInfo] - compaction policy diagnostic.
 * @param {(store: any, config: object, cwd: string) => object} [deps.storageInfo] - storage location.
 * @param {(request: {path: string, action: 'reveal'}) => Promise<any>} [deps.revealStorage] -
 *   native file-manager reveal callback; omitted when the host has no desktop.
 * @param {() => Promise<Set<string>|undefined>} [deps.knownSessions] - session ids
 *   known to storage; used to confirm a missing owner before space-independent
 *   deletion. Undefined means existence cannot be determined.
 * @returns {() => void} disposer.
 */
export function registerUIRoutes(ctx, deps) {
  // webServer registers before the connection service exists, so resolve it
  // lazily and only ask once per request.
  let cached
  const connectionOf = () => {
    if (cached !== undefined) return cached
    try {
      cached = ctx.get?.('connection')
    } catch {
      cached = undefined
    }
    return cached
  }
  // Match the shipped web adapters (e.g. compaction-tower): named routes carry
  // no auth wrapper, so ask the connection service for the session cookie.
  //
  // Two deliberate choices:
  //  - A missing service means no browser auth is in play (the local desktop
  //    GUI, or a headless profile), so allow. The lookup is re-asked per
  //    request so the route self-heals once the service mounts.
  //  - `authorizeIndex` owns the response when it returns false: it writes the
  //    401 or the token redirect itself. So a denial must NOT write again; we
  //    only fall back to a 401 when the adapter left the socket unanswered
  //    (for example it threw), which used to hang the request forever.
  const authorize = async (req, res) => {
    const connection = connectionOf()
    if (connection === undefined || typeof connection.authorizeIndex !== 'function') return true
    let granted = false
    try {
      granted = await connection.authorizeIndex(req, res) === true
    } catch {
      granted = false
    }
    if (granted === true) return true
    if (res.headersSent !== true && res.writableEnded !== true) {
      try {
        fail(res, 401, 'unauthorized')
      } catch {
        // The socket is already gone; nothing left to answer.
      }
    }
    return false
  }

  const guarded = (handler) => async (req, res) => {
    if (await authorize(req, res) === true) await handler(ctx, deps, req, res)
  }

  const disposers = [ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/state',
    handler: guarded(handleState),
  })]
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/action',
    handler: guarded(handleAction),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/gc',
    handler: guarded(handleGC),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/reveal',
    handler: guarded(handleReveal),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/vacuum',
    handler: guarded(handleVacuum),
  }))
  return () => disposers.forEach(dispose => dispose?.())
}

/**
 * Read and parse a JSON request body with a hard size cap.
 *
 * The routes used to accumulate the body with no limit and no content-type
 * check, so a huge or mislabelled request was buffered whole before failing.
 * @param {any} req - the request.
 * @returns {Promise<{body?: any, error?: string, status?: number}>} result.
 */
async function readJsonBody(req) {
  const type = String(req.headers?.['content-type'] ?? '').toLowerCase()
  // An absent content-type is tolerated: the browser half always sends JSON, and
  // requiring it would break a caller that omits it without adding safety.
  if (type !== '' && !type.includes('application/json')) {
    return { status: 415, error: 'content-type must be application/json' }
  }
  let raw = ''
  try {
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > MAX_BODY_CHARS) {
        return { status: 413, error: `body exceeds ${MAX_BODY_CHARS} characters` }
      }
    }
  } catch (error) {
    return { status: 400, error: error instanceof Error ? error.message : 'could not read the body' }
  }
  if (raw === '') return { body: {} }
  try {
    return { body: JSON.parse(raw) }
  } catch (error) {
    return { status: 400, error: error instanceof Error ? error.message : 'invalid JSON body' }
  }
}

/**
 * Resolve the target live session from `?sessionId=…`, defaulting to the newest.
 * Shared by the state and action routes so both address the same session.
 */
function resolveSession(ctx, req) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const wanted = url.searchParams.get('sessionId')
  let live = []
  try {
    live = ctx.sessions?.list?.() ?? []
  } catch {
    live = []
  }
  const session = wanted === null || wanted.length === 0
    ? live.at(-1)
    : live.find(candidate => String(candidate.id) === wanted)
  return { session, wanted, sessions: live }
}

/** GET /lazymemory/state?sessionId=… → read-only Memory snapshot. */
async function handleState(ctx, deps, req, res) {
  if (req.method !== 'GET') return fail(res, 405, 'method not allowed')
  const { session, wanted, sessions: live } = resolveSession(ctx, req)
  if (session === undefined) {
    return fail(res, 404, wanted === null ? 'no live session' : `session "${wanted}" is not open`)
  }

  const sessionId = String(session.id)
  try {
    const config = deps.config()
    // Distillation writes to the per-session store (workspace scope uses a
    // work-folder store), so the panel must read from that exact store.
    const store = await deps.storeFor(session)
    const spaceId = spaceIdFor(session, config, deps.directoryOf)
    const allNodes = store.listNodes()
    const nodes = allNodes.filter(node => visibleInSpace(node, spaceId, sessionId))
    const blocks = (typeof store.listBlocks === 'function' ? store.listBlocks() : [])
      .filter(block => String(block.sessionId ?? '') === sessionId)
    const gateState = deps.gateState(sessionId, spaceId)
    // Read-only maintenance report for the GUI card. Uses the same analyze()
    // as the command/tool so the panel cannot disagree with the CLI.
    const maintenanceInputs = typeof deps.maintenanceInputs === 'function'
      ? await deps.maintenanceInputs(store)
      : { sessionSeen: readSessionSeen(store) }
    const maintenance = analyze({
      nodes: allNodes,
      config,
      ...maintenanceInputs,
      sessionGcUnseenMs: config.sessionGcUnseenMs,
      orphanMinAgeMs: config.orphanMinAgeMs,
      orphanImportanceThreshold: config.orphanImportanceThreshold,
      pruneCandidateMissThreshold: config.pruneCandidateMissThreshold,
      pruneCandidateImportanceMax: config.pruneCandidateImportanceMax,
      reportLimit: config.maintenanceReportLimit ?? 100,
    })
    // The owner list is store-wide (so retired/missing sessions from other
    // spaces stay visible), but batch delete/archive is deliberately confined
    // to nodes this session can see. Annotate each owner with the count of its
    // nodes that are actually reachable here, so the panel can hide the
    // destructive buttons for unreachable owners instead of offering an action
    // that always fails with "no visible memory in this store".
    if (maintenance && Array.isArray(maintenance.owners)) {
      const visibleByOwner = new Map()
      for (const node of nodes) {
        const owner = String(node.sessionId ?? '')
        if (owner === '') continue
        visibleByOwner.set(owner, (visibleByOwner.get(owner) ?? 0) + 1)
      }
      for (const owner of maintenance.owners) {
        owner.visibleNodes = visibleByOwner.get(String(owner.id)) ?? 0
      }
    }
    // analyze() runs over the whole store so the owner list stays store-wide, but
    // the per-category audit groups drive per-node buttons. Every id in them must
    // therefore be a node this panel can actually act on: an entry for an
    // out-of-space node renders a row whose action always fails. Filter the
    // groups to the visible set and recount, so the chip counts and the group
    // headings agree with what the panel can do.
    if (maintenance && typeof maintenance === 'object') {
      const visibleIds = new Set(nodes.map(node => node.id))
      const entryId = entry => (entry !== null && typeof entry === 'object' && 'id' in entry
        ? String(entry.id)
        : String(entry).split(' → ')[0])
      for (const key of ['pruneCandidates', 'orphans', 'staleSessionNodes', 'protectedOrphans',
        'dangling', 'brokenChains', 'staleSources', 'missingOwnerNodes', 'retiredOwnerNodes']) {
        if (!Array.isArray(maintenance[key])) continue
        maintenance[key] = maintenance[key].filter(entry => visibleIds.has(entryId(entry)))
      }
      if (Array.isArray(maintenance.cycles)) {
        maintenance.cycles = maintenance.cycles.filter(cycle =>
          Array.isArray(cycle) && cycle.some(id => visibleIds.has(String(id))))
      }
      const counts = maintenance.counts ?? {}
      for (const [countKey, listKey] of [
        ['pruneCandidates', 'pruneCandidates'], ['orphans', 'orphans'],
        ['staleSessionNodes', 'staleSessionNodes'], ['protectedOrphans', 'protectedOrphans'],
        ['dangling', 'dangling'], ['brokenChains', 'brokenChains'], ['staleSources', 'staleSources'],
        ['cycles', 'cycles'],
      ]) {
        if (Array.isArray(maintenance[listKey]) && Number.isFinite(counts[countKey])) {
          counts[countKey] = maintenance[listKey].length
        }
      }
      maintenance.counts = counts
    }
    const snapshot = buildUIState({
      sessionId,
      cwd: deps.directoryOf(session) || null,
      nodes,
      blocks,
      config,
      gateState,
      maintenance,
    })
    // The diagnostic is optional decoration: a failure must never take down
    // the whole snapshot (that is what produced "could not load memory state").
    let compaction = null
    if (typeof deps.compactionInfo === 'function') {
      try {
        compaction = await deps.compactionInfo(session)
      } catch {
        compaction = null
      }
    }
    // Where the memory actually lives, plus a flag for whether this host can
    // reveal it in a file manager. Display-only: no path is opened here.
    let storage = null
    try {
      const info = typeof deps.storageInfo === 'function'
        ? deps.storageInfo(store, config, deps.directoryOf(session))
        : storageInfo({ store, config, cwd: deps.directoryOf(session) })
      const controller = ctx.sessionController
      const canReveal = typeof deps.revealStorage === 'function'
        || (controller !== undefined && typeof controller.canOpenWorkspacePath === 'function'
          && controller.canOpenWorkspacePath() === true)
      // Physical size / freelist is available only for the SQLite backend.
      // Feature-detect so the JSON store and headless tests stay unaffected.
      const stats = typeof store.storageStats === 'function' ? store.storageStats() : undefined
      storage = { ...info, canReveal: canReveal === true, stats: stats ?? null }
    } catch {
      storage = null
    }
    return json(res, 200, {
      ...snapshot,
      sessions: live.map(candidate => String(candidate.id)),
      compaction,
      storage,
      // Make the GC opt-ins visible so the panel can explain why "Delete"
      // does nothing with the default settings instead of silently no-oping.
      gcConfig: { enabled: config.gcEnabled === true, dryRun: config.gcDryRun === true },
    })
  } catch (error) {
    return fail(res, 500, error instanceof Error ? error.message : String(error))
  }
}

/**
 * POST /lazymemory/action?sessionId=… → one interactive maintenance action.
 * Body: `{action, id, kind?}`. The target session must be live and the target
 * node must be visible in its space; `applyUIAction` enforces both.
 */
async function handleAction(ctx, deps, req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'method not allowed')
  const { session, wanted } = resolveSession(ctx, req)
  if (session === undefined) {
    return fail(res, 404, wanted === null ? 'no live session' : `session "${wanted}" is not open`)
  }
  const parsed = await readJsonBody(req)
  if (parsed.error !== undefined) return fail(res, parsed.status ?? 400, parsed.error)
  const body = parsed.body
  if (body === null || typeof body !== 'object') return fail(res, 400, 'body must be an object')
  const action = body.action
  if (!UI_ACTIONS.includes(action)) return fail(res, 400, `unknown action '${String(action)}'`)
  try {
    const config = deps.config()
    const store = await deps.storeFor(session)
    const spaceId = spaceIdFor(session, config, deps.directoryOf)
    // Resolve live+persisted session ids only for the space-independent missing-
    // owner action; the guard refuses to delete anything if this is unavailable.
    let knownSessions
    if (action === 'deleteMissingOwnerNodes' && typeof deps.knownSessions === 'function') {
      try {
        knownSessions = await deps.knownSessions()
      } catch {
        knownSessions = undefined
      }
    }
    const result = await applyUIAction({
      store,
      action,
      id: body.id,
      kind: body.kind,
      spaceId,
      sessionId: String(session.id),
      knownSessions,
    })
    return json(res, 200, result)
  } catch (error) {
    return fail(res, 400, error instanceof Error ? error.message : String(error))
  }
}

/**
 * POST /lazymemory/gc?sessionId=… → preview or apply opt-in node expiry.
 * Body `{apply: true}` actually deletes; without it the result is always a
 * dry-run preview regardless of the gcDryRun setting. gcEnabled must be true.
 */
async function handleGC(ctx, deps, req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'method not allowed')
  const { session, wanted } = resolveSession(ctx, req)
  if (session === undefined) {
    return fail(res, 404, wanted === null ? 'no live session' : `session "${wanted}" is not open`)
  }
  const parsed = await readJsonBody(req)
  if (parsed.error !== undefined) return fail(res, parsed.status ?? 400, parsed.error)
  const body = parsed.body
  if (body === null || typeof body !== 'object') return fail(res, 400, 'body must be an object')
  try {
    const config = deps.config()
    const store = await deps.storeFor(session)
    const spaceId = spaceIdFor(session, config, deps.directoryOf)
    const sessionId = String(session.id)
    // GC is a mutation, so it must see exactly what the acting session can see.
    // It previously planned over `store.listNodes()` with no space filter, which
    // let one session preview and delete another session's stale archived nodes
    // in a shared home/workspace store — nodes hidden from its own panel. The
    // full list still goes to `effectiveImportance` so activation is priced
    // against the real population, not just the visible subset.
    const all = store.listNodes()
    const visible = all.filter(node => visibleInSpace(node, spaceId, sessionId))
    const gcInputs = typeof deps.maintenanceInputs === 'function'
      ? await deps.maintenanceInputs(store)
      : {}
    const plan = planExpiry({ nodes: visible, allNodes: all, store, config, ...gcInputs })
    const apply = body.apply === true
    // `gcDryRun` and the `apply` flag are two separate opt-ins; both are
    // required. Keep them distinguishable in the response so the client can
    // explain *why* nothing was deleted instead of reporting a false success.
    if (!plan.enabled || plan.dryRun || !apply) {
      return json(res, 200, {
        ok: true,
        applied: false,
        enabled: plan.enabled,
        dryRun: plan.dryRun,
        candidates: plan.planned.map(node => ({
          id: node.id,
          sessionId: node.sessionId,
          tier: node.tier,
          importance: node.importance ?? 0,
          value: effectiveImportance(node, all, Date.now(), config),
        })),
        text: !plan.enabled
          ? 'Node expiry is disabled (gcEnabled: false).'
          : plan.dryRun
            ? `${plan.planned.length} candidate(s); gcDryRun is on, so nothing was deleted.`
            : `${plan.planned.length} candidate(s); preview only — send {apply: true} to delete.`,
      })
    }
    const result = await applyExpiry({ store, planned: plan.planned })
    return json(res, 200, {
      ok: true,
      applied: true,
      enabled: true,
      dryRun: false,
      deleted: result.deleted,
      text: `Deleted ${result.deleted.length} node(s).`,
    })
  } catch (error) {
    return fail(res, 500, error instanceof Error ? error.message : String(error))
  }
}

/**
 * POST /lazymemory/reveal → show the storage folder in the OS file manager.
 *
 * The path is always resolved from the acting session's own store, never from
 * the request body, so a browser cannot reveal an arbitrary host directory.
 * This is a native hand-off only: nothing is opened inside the harness.
 */
async function handleReveal(ctx, deps, req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'method not allowed')
  const { session, wanted } = resolveSession(ctx, req)
  if (session === undefined) {
    return fail(res, 404, wanted === null ? 'no live session' : `session "${wanted}" is not open`)
  }
  const reveal = typeof deps.revealStorage === 'function'
    ? deps.revealStorage
    : (() => {
      const controller = ctx.sessionController
      if (controller === undefined || typeof controller.openWorkspacePath !== 'function') return undefined
      return (request, signal) => controller.openWorkspacePath(request, signal)
    })()
  if (reveal === undefined) return fail(res, 501, 'this host cannot open a file manager')
  try {
    const config = deps.config()
    const store = await deps.storeFor(session)
    const info = typeof deps.storageInfo === 'function'
      ? deps.storageInfo(store, config, deps.directoryOf(session))
      : storageInfo({ store, config, cwd: deps.directoryOf(session) })
    const folder = String(info.folder ?? '')
    if (folder === '') return fail(res, 404, 'storage location is unknown for this session')
    await reveal({ path: folder, action: 'reveal' }, new AbortController().signal)
    return json(res, 200, { ok: true, path: folder, text: `Revealed ${folder}.` })
  } catch (error) {
    return fail(res, 500, error instanceof Error ? error.message : String(error))
  }
}

/**
 * POST /lazymemory/vacuum?sessionId=… → reclaim SQLite freelist pages.
 *
 * Store-wide by nature: VACUUM compacts the whole database file, not one node,
 * so there is no id and no space scoping — the acting session only determines
 * *which store* (home SQLite vs a workspace JSON file) is targeted. A backend
 * without `compact()` (JSON store) is rejected rather than silently no-oping.
 */
async function handleVacuum(ctx, deps, req, res) {
  if (req.method !== 'POST') return fail(res, 405, 'method not allowed')
  const { session, wanted } = resolveSession(ctx, req)
  if (session === undefined) {
    return fail(res, 404, wanted === null ? 'no live session' : `session "${wanted}" is not open`)
  }
  try {
    const store = await deps.storeFor(session)
    if (typeof store.compact !== 'function') {
      return fail(res, 400, 'this store backend has no VACUUM (SQLite only)')
    }
    const result = await store.compact()
    const mb = (bytes) => `${(Number(bytes ?? 0) / 1048576).toFixed(2)} MB`
    return json(res, 200, {
      ok: true,
      applied: true,
      ...result,
      text: `Database compacted: ${mb(result.before.bytes)} → ${mb(result.after.bytes)} `
        + `(${mb(result.reclaimedBytes)} reclaimed).`,
    })
  } catch (error) {
    return fail(res, 500, error instanceof Error ? error.message : String(error))
  }
}

/** Serialize one JSON response with no caching, so Refresh always sees fresh data. */
function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function fail(res, status, message) {
  json(res, status, { ok: false, error: message })
}
