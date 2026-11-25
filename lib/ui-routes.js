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
import { spaceIdFor, visibleInSpace } from './nodes.js'
import { analyze } from './maintenance.js'
import { readSessionSeen } from './session-seen.js'
import { applyUIAction, UI_ACTIONS } from './ui-actions.js'
import { planExpiry, applyExpiry } from './gc.js'

/**
 * Register the read-only state route.
 * @param {any} ctx - child plugin context carrying webServer/sessions/agents.
 * @param {object} deps - live seams from the parent plugin.
 * @param {() => object} deps.config - live settings proxy.
 * @param {(session: any) => Promise<any>} deps.storeFor - resolve the store for one session.
 * @param {() => any} deps.gateState - gate accessor `(sessionId, spaceId) => state`.
 * @param {(session: any) => string} deps.directoryOf - session working directory.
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
  // no auth wrapper, so ask the connection service for the session cookie. A
  // missing service means no browser auth is in play, so allow (it self-heals
  // once the service mounts). This keeps the local desktop GUI working.
  const authorize = (req, res) => {
    const connection = connectionOf()
    if (connection === undefined || typeof connection.authorizeIndex !== 'function') return true
    try {
      return connection.authorizeIndex(req, res) === true
    } catch {
      return false
    }
  }

  const disposers = [ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/state',
    handler: (req, res) => (authorize(req, res) ? handleState(ctx, deps, req, res) : undefined),
  })]
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/action',
    handler: (req, res) => (authorize(req, res) ? handleAction(ctx, deps, req, res) : undefined),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact',
    path: '/lazymemory/gc',
    handler: (req, res) => (authorize(req, res) ? handleGC(ctx, deps, req, res) : undefined),
  }))
  return () => disposers.forEach(dispose => dispose?.())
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
    const maintenance = analyze({
      nodes: allNodes,
      config,
      sessionSeen: readSessionSeen(store),
      sessionGcUnseenMs: config.sessionGcUnseenMs,
      orphanMinAgeMs: config.orphanMinAgeMs,
      orphanImportanceThreshold: config.orphanImportanceThreshold,
      pruneCandidateMissThreshold: config.pruneCandidateMissThreshold,
      pruneCandidateImportanceMax: config.pruneCandidateImportanceMax,
      reportLimit: config.maintenanceReportLimit ?? 100,
    })
    const snapshot = buildUIState({
      sessionId,
      cwd: session.header?.cwd ?? session.meta?.cwd ?? deps.directoryOf(session) ?? null,
      nodes,
      blocks,
      config,
      gateState,
      maintenance,
    })
    return json(res, 200, {
      ...snapshot,
      sessions: live.map(candidate => String(candidate.id)),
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
  let body
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    body = raw === '' ? {} : JSON.parse(raw)
  } catch (error) {
    return fail(res, 400, error instanceof Error ? error.message : 'invalid JSON body')
  }
  if (body === null || typeof body !== 'object') return fail(res, 400, 'body must be an object')
  const action = body.action
  if (!UI_ACTIONS.includes(action)) return fail(res, 400, `unknown action '${String(action)}'`)
  try {
    const config = deps.config()
    const store = await deps.storeFor(session)
    const spaceId = spaceIdFor(session, config, deps.directoryOf)
    const result = await applyUIAction({
      store,
      action,
      id: body.id,
      kind: body.kind,
      spaceId,
      sessionId: String(session.id),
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
  let body
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    body = raw === '' ? {} : JSON.parse(raw)
  } catch (error) {
    return fail(res, 400, error instanceof Error ? error.message : 'invalid JSON body')
  }
  if (body === null || typeof body !== 'object') return fail(res, 400, 'body must be an object')
  try {
    const config = deps.config()
    const store = await deps.storeFor(session)
    const plan = planExpiry({ nodes: store.listNodes(), store, config })
    const apply = body.apply === true
    if (!plan.enabled || plan.dryRun || !apply) {
      return json(res, 200, {
        ok: true,
        applied: false,
        enabled: plan.enabled,
        dryRun: plan.dryRun,
        candidates: plan.planned.map(node => ({ id: node.id, sessionId: node.sessionId, tier: node.tier, importance: node.importance ?? 0 })),
        text: !plan.enabled ? 'Node expiry is disabled (gcEnabled: false).' : `${plan.planned.length} candidate(s); preview only.`,
      })
    }
    const result = await applyExpiry({ store, planned: plan.planned })
    return json(res, 200, {
      ok: true,
      applied: true,
      deleted: result.deleted,
      text: `Deleted ${result.deleted.length} node(s).`,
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
