/**
 * dsh-lazy-memory — automatic pre-distillation into swappable context units,
 * and promotion of distilled facts into durable local memory.
 *
 * Three seams, all public:
 *   1. `agent/turn-stopping` starts an off-path distillation of the finished turn.
 *   2. `agent/pre-step` appends the current active set as a plugin-attributed
 *      snapshot message (the same idiom the shipped time-context plugin uses).
 *   3. `ctx.tools` exposes inspection and swap controls to the model; the command
 *      registry exposes the same controls to the human.
 *
 * All durable state lives in the storage service, never in the session log, and
 * nothing here rewrites history.
 * @module dsh-lazy-memory
 */

import { createStoreHub } from './lib/store-hub.js'
import { collectTurn } from './lib/transcript.js'
import { runDistillation, resolveRoute } from './lib/distill.js'
import { deterministicDistill, importanceFromText } from './lib/distill-rules.js'
import { distillationAllowed, delegatedValueAllowed, parentSessionOf, softCompactionAllowed } from './lib/delegation.js'
import { renderEmptySnapshotText, SOURCE_KIND } from './lib/payload.js'
import { createToolDefinitions, renderStatusText } from './lib/tools.js'
import { createTieredTools } from './lib/tiered-tools.js'
import { installCompactionPatch } from './lib/compaction-engine.js'
import { engineConfigFromSettings, effectiveTokenCap, withTokenCap, resolveContextWindow, compactionDiagnostic } from './lib/compaction-policy.js'
import { buildIndex, buildIndexMessage, buildReminderMessage, renderEmptyIndexText, indexDecision, maturityOf } from './lib/tiered.js'
import { deriveMetadata, spaceIdFor, visibleInSpace, effectiveImportance, addLink, planRelatedLinks, sessionDirectoryOf } from './lib/nodes.js'
import { createGate, guardLookup, settleTrace } from './lib/gate.js'
import { planExpiry, applyExpiry } from './lib/gc.js'
import { GUIDANCE_SECTION_NAME, GUIDANCE_SECTION_ORDER, guidanceText } from './lib/system-guidance.js'
import { readSessionSeen, touchSessionSeen } from './lib/session-seen.js'
import { readRetiredSessions } from './lib/retired-sessions.js'
import { createSessionAvailability } from './lib/session-availability.js'
import { planBatches, planStepWindow, readWindow } from './lib/batching.js'
import { analyze, renderMaintenanceReport } from './lib/maintenance.js'
import { exportDocument, normalizeDocument, adoptSpace, applyDocument } from './lib/portability.js'
import { planBackfill, applyBackfill, isLegacySpace } from './lib/backfill.js'
import { createDirectoryCache } from './lib/directory-cache.js'
import { registerUIRoutes } from './lib/ui-routes.js'
import { liveSettings } from './lib/settings.js'
import { estimateTokens } from './lib/util.js'
import { Config } from './config.schema.js'

/** Settings form schema and the loader's validation contract. */
export { Config }

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lazy-memory'

/** Hard services: without storage, tools, and a model route there is nothing to do. */
export const inject = ['storage', 'tools', 'llm']

/**
 * Per-store serialization of the "read prior episode → add node → link" chain.
 * `createEpisodeNode` is called from concurrent distillation tasks; without a
 * mutex two tasks can read the same `prior` and the second `next` write clobbers
 * the first, breaking the episode chain. Keyed by store object so independent
 * session stores never block each other.
 * @type {WeakMap<object, Promise<void>>}
 */
const linkLocks = new WeakMap()

/**
 * Run `body` exclusively per `store`, chaining after any prior holder. Failures
 * never break the chain: the next holder always gets a settled promise.
 * @param {object} store - store instance used as the lock key.
 * @param {() => Promise<any>} body - the critical section.
 * @returns {Promise<any>} the body's result.
 */
function withLinkLock(store, body) {
  const previous = linkLocks.get(store) ?? Promise.resolve()
  let release
  const current = new Promise(resolve => { release = resolve })
  linkLocks.set(store, current)
  return previous.then(body, body).finally(() => release())
}

/**
 * Install the plugin.
 * @param {any} ctx - plugin context.
 * @param {unknown} rawConfig - the row's config mapping.
 * @returns {Promise<void>} resolution when the plugin is ready.
 */
export async function apply(ctx, rawConfig) {
  const settings = liveSettings(rawConfig)
  const logger = ctx.logger
  const warn = (message) => {
    if (typeof logger?.warn === 'function') logger.warn(`lazy-memory: ${message}`)
  }
  const info = (message) => {
    if (typeof logger?.info === 'function') logger.info(`lazy-memory: ${message}`)
  }
  // A step-boundary hook runs every step; remember which warnings were already
  // emitted so a persistent misconfiguration does not flood the log.
  const warnedOnce = new Set()
  const warnOnce = (key, message) => {
    if (warnedOnce.has(key)) return
    warnedOnce.add(key)
    warn(message)
  }
  if (!settings.enabled) {
    info('disabled by config; no store opened and no listeners registered')
    return
  }

  const hub = createStoreHub({
    ctx,
    settings,
    warn,
    // `workingDirectory` is the host's single owner of a session's effective
    // directory; the stored header alone is often absent on this deployment.
    sessionDirectory: (session) => sessionDirectory(ctx, session),
  })
  let store
  try {
    store = await hub.openHome()
  } catch (error) {
    // A misconfiguration must be visible: fail this row's fiber so the Plugins
    // page reports it, instead of standing active and doing nothing.
    if (error?.code === 'LAZY_MEMORY_CONFIG') throw error
    warn(`inactive: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  /** Cancels background distillation when the plugin unloads; never the turn's signal. */
  const life = new AbortController()

  // ---- Deterministic memory gate -------------------------------------------------
  // Owns tier transitions, periodic reminders, and the lookup frequency
  // budget. Pure rules live in lib/activation.js and lib/gate.js. All state is
  // ephemeral per session and discarded on unload; nothing is written to the log.
  const gate = createGate(() => settings)
  // Maintenance-only session availability resolver. Never called from the
  // pre-step hot path; a 30s memo bounds the unpaginated session enumeration.
  const availability = createSessionAvailability(ctx)
  /** Shared inputs for every maintenance report (tool, CLI, GUI, on-load). */
  async function maintenanceInputs(store) {
    const knownSessions = await availability.knownSessionIds()
    // Human-readable titles for the sessions that own stored nodes. Best effort:
    // a missing/failed title simply leaves the id as the display label. Kept out
    // of the hot path (maintenance/GC/UI only) and batched/cached in availability.
    const ownerIds = new Set()
    for (const node of store.listNodes()) {
      if (typeof node.sessionId === 'string' && node.sessionId !== '') ownerIds.add(node.sessionId)
    }
    const sessionTitles = await availability.titlesFor(ownerIds)
    return {
      sessionSeen: readSessionSeen(store),
      retiredSessions: readRetiredSessions(store),
      knownSessions,
      sessionTitles,
    }
  }
  /** Resolve the portable space identity for a live session. */
  const spaceOf = (session) => spaceIdFor(session, settings, directoryOfSession)
  /**
   * Resolve the space identity for a bare session id. Compaction hands us an id
   * rather than a live session, and a synthetic `{ id }` has no working
   * directory, so the live session list is consulted first; an id that is not
   * live keeps the legacy `session:<id>` space rather than guessing a folder.
   * @param {string} sessionId - session identity.
   * @returns {string} the space id, possibly empty.
   */
  const spaceForId = (sessionId) => {
    if (sessionId === '') return ''
    let live
    try { live = ctx.sessions?.list?.() ?? [] } catch { live = [] }
    const match = Array.isArray(live)
      ? live.find(candidate => String(candidate?.id) === String(sessionId))
      : undefined
    return match === undefined ? spaceOf({ id: sessionId }) : spaceOf(match)
  }
  /**
   * Re-home legacy `session:<id>` nodes into the folder space their session ran in.
   *
   * Runs once at startup and on demand via `/lazymemory backfill`. Only nodes
   * whose owning session has a recorded directory move, so sessions from
   * different folders are never merged and unknown sessions keep their private
   * space instead of being guessed into the wrong one.
   * @param {object} options - run controls.
   * @param {boolean} options.apply - write the plan instead of only counting it.
   * @param {boolean} [options.quiet] - suppress the info log for a no-op run.
   * @returns {Promise<{moved: number, skipped: number, spaces: number}>} counts.
   */
  async function runBackfill({ apply, quiet = false }) {
    const store = await hub.openHome()
    // The pure planner takes a synchronous reader, so resolve every distinct
    // legacy owner's directory first and hand it a map lookup.
    const owners = new Set()
    for (const node of store.listNodes()) {
      if (isLegacySpace(node.spaceId) && node.scope !== 'permanent') owners.add(String(node.sessionId ?? ''))
    }
    const directories = new Map()
    for (const owner of owners) {
      if (owner === '') continue
      directories.set(owner, await directoryOfSessionId(owner))
    }
    const plan = planBackfill(store.listNodes(), id => directories.get(id) ?? '')
    if (!apply) return { moved: plan.moves.length, skipped: plan.skipped, spaces: plan.spaces }
    const applied = await applyBackfill(store, plan.moves)
    if (!quiet && applied.moved > 0) {
      info(`backfilled ${applied.moved} legacy node(s) into ${applied.spaces} folder space(s)`)
    }
    return { moved: applied.moved, skipped: plan.skipped, spaces: applied.spaces }
  }

  ctx.effect(() => () => gate.forget())

  // Standing system-level cue to consult the injected memory index. The text is
  // static (no per-step facts), so the system-prompt assembly stays byte-identical
  // across steps and keeps its KV-cache prefix. Skip when the service is absent.
  ctx.effect(() => {
    // Cordis guards direct service-property access: `ctx.systemPrompt` throws
    // "cannot get property without inject" unless the row declares it. Resolve
    // the optional service through ctx.get() in try/catch instead, matching the
    // plugin's other optional-service seams (`sessionPersistence`).
    let systemPrompt
    try {
      systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    } catch {
      systemPrompt = undefined
    }
    if (typeof systemPrompt?.section !== 'function') return undefined
    // A provider function is still prefix-safe: it returns a byte-identical
    // string for every step while the flag is unchanged. This lets the GUI
    // opt-out take effect on the next assembly (a section change rebuilds the
    // system node once) without a plugin reload.
    const dispose = systemPrompt.section({
      name: GUIDANCE_SECTION_NAME,
      order: GUIDANCE_SECTION_ORDER,
      text: () => guidanceText(settings),
    })
    return typeof dispose === 'function' ? dispose : undefined
  })

  /**
   * Read stored session headers as `[id, cwd]` pairs. This is the only async
   * source of truth; sessions created after load appear here, which the old
   * load-time-only map never saw.
   * @returns {Promise<Array<[string,string]>>} session directory pairs.
   */
  async function readStoredDirectories() {
    const service = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
    const snapshots = typeof service?.list === 'function' ? await service.list() : []
    const pairs = []
    for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
      const header = snapshot?.header
      const id = header?.id === undefined || header?.id === null ? '' : String(header.id)
      const cwd = typeof header?.cwd === 'string' ? header.cwd : ''
      if (id !== '' && cwd !== '') pairs.push([id, cwd])
    }
    return pairs
  }

  /** Directory cache bridging the async header store to the sync write path. */
  const directoryCache = createDirectoryCache({ readStored: readStoredDirectories })

  /**
   * Resolve a session's directory asynchronously. A live session's own cwd is
   * preferred; otherwise an unknown session forces a fresh stored-header scan
   * instead of trusting a stale load-time cache.
   * @param {string} sessionId - session identity.
   * @returns {Promise<string>} the directory, or `''`.
   */
  async function directoryOfSessionId(sessionId) {
    const id = String(sessionId ?? '')
    if (id === '') return ''
    let liveDirectory = ''
    let live
    try { live = ctx.sessions?.get?.(id) } catch { live = undefined }
    if (live !== undefined) liveDirectory = sessionDirectory(ctx, live)
    return directoryCache.resolve(id, liveDirectory)
  }

  /**
   * Synchronous directory reader for the write path (`spaceOf`). Answers from
   * the cache, which is warmed at load and refreshed for new sessions in the
   * async pre-step before any node is written.
   * @param {any} session - live session.
   * @returns {string} the directory, or `''`.
   */
  function directoryOfSession(session) {
    const direct = sessionDirectory(ctx, session)
    if (direct !== '') return direct
    const id = session?.id === undefined || session?.id === null ? '' : String(session.id)
    return id === '' ? '' : directoryCache.peek(id)
  }

  // Local maintenance on load: report-only unless explicitly opted in. No model
  // call, so it cannot fail the row or add latency beyond a graph scan.
  if (settings.maintenanceOnLoad) {
    try {
      const report = analyze({
        nodes: store.listNodes(),
        orphanImportanceThreshold: settings.orphanImportanceThreshold,
        pruneCandidateImportanceMax: settings.pruneCandidateImportanceMax,
        pruneCandidateMissThreshold: settings.pruneCandidateMissThreshold,
        orphanMinAgeMs: settings.orphanMinAgeMs,
        reportLimit: settings.maintenanceReportLimit,
        config: settings,
        ...await maintenanceInputs(store),
        sessionGcUnseenMs: settings.sessionGcUnseenMs,
      })
      if (report.counts.nodes > 0 && (report.counts.dangling || report.counts.orphans || report.counts.pruneCandidates)) {
        info(renderMaintenanceReport(report).split('\n').slice(0, 3).join(' | '))
      }
    } catch (error) {
      warn(`maintenance on load failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  ctx.effect(() => () => {
    life.abort()
    void hub.closeAll()
  })

  // ---- Soft compaction takeover (temporary, reversible) ------------------------
  // Replaces only `compaction-basic`'s summarize() hook: the shipped replay-safe
  // transaction, retention, overflow recovery and /compact are untouched. Every
  // region about to be discarded is persisted as a memory node; the checkpoint is
  // built from nodes without an LLM call unless the material is too thin. The
  // patch is reference-counted and restored to the exact original on disable or
  // uninstall — the default plugin's config and enabled state are never edited.
  let compactionHandle = { installed: false, restore() {} }
  {
    /** Resolve a session/store pair for a compaction call, using the hub cache. */
    const resolveCompactionStore = (sessionId) => {
      // The patch gives us an id, not a live session. Find a store that already
      // knows it: workspace stores are keyed by folder, so prefer any cached
      // store whose nodes carry the id; otherwise fall back to the home store.
      const cached = hub.stores()
      if (Array.isArray(cached)) {
        for (const candidate of cached) {
          if (candidate?.nodesForSession?.(sessionId).some(node => node.sessionId === sessionId)) {
            return candidate
          }
        }
      }
      return hub.home() ?? null
    }
    let liveCompaction
    // `compaction` is not in this row's `inject`; a bare `ctx.compaction` throws
    // "cannot get property without inject" (same guard documented for
    // systemPrompt above). Resolve the optional service through ctx.get(), which
    // is the supported seam for undeclared services. Without this the patch was
    // silently never installed and every compaction used the shipped defaults:
    // our own threshold cap and model-free checkpoints never took effect.
    try { liveCompaction = typeof ctx.get === 'function' ? ctx.get('compaction') : undefined } catch { liveCompaction = undefined }
    // Last context-window resolution outcome, kept for the Memory panel. It is
    // written by engineConfigFor and read by the state route so a dropped
    // absolute cap is diagnosable without a Host log file.
    let lastWindowResolution = { contextWindow: undefined, reason: undefined }
    compactionHandle = installCompactionPatch({
      compaction: liveCompaction,
      // Volatile toggle: consulted on every call, so switching soft compaction
      // on/off in the settings panel takes effect without a plugin reload.
      enabled() { return settings.softCompaction === true },
      // Delegated sessions are a SEPARATE opt-in. When it is off, a child's
      // compaction falls straight through to the shipped engine; no node
      // checkpoints, no config swap, no region persistence for that child.
      appliesTo(agent) {
        return softCompactionAllowed({
          agent,
          compactDelegatedSessions: settings.compactDelegatedSessions,
        })
      },
      sessionIdFor(agent) {
        const id = agent?.session?.id
        return id === undefined || id === null ? '' : String(id)
      },
      nodesFor(sessionId) {
        try {
          // The patch hands us an id, not a live session, so the space must be
          // resolved from whatever session the id names. Passing a synthetic
          // `{ id }` cannot reach a working directory and silently produced a
          // `session:` space, which hid these nodes from the session's own
          // folder-space index.
          return resolveCompactionStore(sessionId)?.nodesForSession(sessionId, spaceForId(sessionId)) ?? []
        } catch {
          return []
        }
      },
      async persistRegion(sessionId, text) {
        if (settings.compactStoreRegion !== true) return
        const target = resolveCompactionStore(sessionId)
        if (target === null) return
        const meta = deriveMetadata(text, { tagMinLength: settings.tagMinLength })
        await target.addNode({
          prefix: 'n',
          kind: 'episode',
          scope: sessionId === '' ? 'permanent' : 'session',
          sessionId,
          spaceId: sessionId === '' ? '' : spaceForId(sessionId),
          tier: 'short',
          title: meta.title,
          abstract: meta.abstract,
          tags: meta.tags,
          body: text,
          // Derived from the text, never a constant: a fixed 0 made every node
          // rank identically and reduced the tier gate to pure recency.
          importance: importanceFromText(text),
          state: 'active',
        })
        info(`compaction persisted a memory node for session ${sessionId}`)
      },
      // Non-inverted on purpose: `false` forbids the shipped LLM summarizer, so
      // even thin node material gets a deterministic, model-free checkpoint.
      allowModelFallback() {
        return settings.compactFallbackToModel === true
      },
      minNodes() { return settings.compactSummaryMinNodes },
      minChars() { return settings.compactSummaryMinChars },
      summaryMaxChars() { return settings.compactSummaryMaxChars },
      // Own trigger: return the config fragment to swap in, or undefined to let
      // compaction-basic keep its own threshold policy. The absolute token cap
      // is folded into the ratio using the routed model's context window, so
      // the smaller of ratio-based and token-based thresholds always wins.
      async engineConfigFor(agent) {
        if (settings.compactOwnTrigger !== true) return undefined
        const fragment = engineConfigFromSettings(settings)
        if (effectiveTokenCap(settings.compactThresholdTokens) === 0) return fragment
        const { contextWindow, reason } = await resolveContextWindow({ agent, llm: ctx.llm })
        lastWindowResolution = { contextWindow, reason }
        // A configured absolute cap that cannot be folded into a ratio is
        // silently ignored by withTokenCap(). Surface that instead of leaving
        // the session to run on ratio-only thresholds with no explanation.
        if (reason !== undefined) {
          const cap = effectiveTokenCap(settings.compactThresholdTokens)
          warnOnce('context-window', `compactThresholdTokens=${cap} ignored: ${reason}`
            + '; using compactThresholdRatio only')
        }
        return withTokenCap(fragment, settings, contextWindow)
      },
      // Every compaction path calls summarize(), so this is the reliable drain
      // point regardless of whether compactOwnTrigger is enabled.
      beforeSummarize() { return drainDistillation() },
      onSummary(_agent, mode) {
        // 'nodes' = substantial node summary, 'nodes-thin' = offline fallback
        // because the model is not allowed, 'persisted' = region was archived.
        if (mode !== 'nodes' && mode !== 'nodes-thin' && mode !== 'persisted') {
          warn(`soft compaction: ${mode}`)
        }
      },
      // The shipped pre-step listener catches trigger errors and logs only a
      // generic "continuing the turn" warning. Surface the real cause once so a
      // bad headroom/contextWindow config is diagnosable instead of looking like
      // compaction simply never fires.
      onTriggerError(_agent, trigger, error) {
        const message = error instanceof Error ? error.message : String(error)
        warnOnce(`trigger-error:${trigger}`, `soft compaction ${trigger} failed: ${message}`)
      },
    })
    if (compactionHandle.installed) {
      info('soft compaction hook installed (reversible); enabled state is live-editable')
    } else {
      warn(`soft compaction hook not installed: ${compactionHandle.reason ?? 'unavailable'}`)
    }
  }
  ctx.effect(() => () => compactionHandle.restore())

  // The browser half renders its own settings page, so ask the Settings service
  // not to generate one from the schema as well.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    })
  }


  /** Last payload hash injected per session, plus its injection ordinal. */
  const injectionState = new Map()
  /** In-flight distillation tasks keyed by `sessionId:turn`. */
  const inFlight = new Map()
  /** Distillations waiting for a concurrency slot. */
  const pending = []

  /**
   * Read a finished turn out of the log and resolve its route. Everything here
   * is synchronous and runs while the turn is still open, so the background
   * model call never reads a session that was already torn down.
   * @param {any} agent - the finishing agent.
   * @param {number} [turn] - turn number; defaults to the newest recorded turn.
   * @returns {{reused: any} | {skipped: string} | {sessionId: string, turn: number, transcript: any, route: {provider: string, model: string}}}
   *   the prepared work, an existing block, or a reason to skip.
   * @throws when there is no session or no recorded turn at all.
   */
  async function prepareTurn(agent, turn, options) {
    const session = agent?.session
    if (session === undefined || session === null) throw new Error('no session to distill')
    const sessionId = String(session.id)
    // Distillation writes episode nodes with `spaceOf(session)`; make sure this
    // session's directory is cached first, even on a path that never ran the
    // pre-step hook (delegated turns, manual distill, post-turn flush).
    if (sessionId !== '') await directoryOfSessionId(sessionId)
    if (!distillationAllowed({
      session,
      distillDelegatedSessions: settings.distillDelegatedSessions,
      allowDelegated: options?.allowDelegated,
    })) {
      return { ignored: 'delegated session' }
    }
    const resolved = Number.isSafeInteger(turn) ? turn : latestTurnOf(session)
    if (!Number.isSafeInteger(resolved) || resolved < 1) throw new Error('no completed turn to distill')
    // Read the transcript before the first await: the turn may close while the
    // store resolves, and only the log read must happen while it is still open.
    // `text` is the full transcript for rule scoring; `bounded` is the head/tail
    // cut reserved for the model prompt (see `distillPrepared`).
    const transcript = collectTurn(session, resolved, {
      maxChars: settings.maxTranscriptChars,
      selfKind: SOURCE_KIND,
    })
    if (!transcript.found) return { skipped: `turn ${resolved} has no readable messages yet` }
    if (transcript.chars < settings.minTurnChars) {
      return { skipped: `turn ${resolved} is ${transcript.chars} chars, below minTurnChars ${settings.minTurnChars}` }
    }
    // The route is resolved lazily: a rule-only distillation needs no model,
    // so a session with no recorded provider/model must still be distilled.
    const sessionStore = await hub.resolve(session)
    const existing = sessionStore.findBlockByTurn(sessionId, resolved)
    if (existing !== undefined) return { reused: existing, store: sessionStore }
    return { sessionId, turn: resolved, transcript, session, store: sessionStore, spaceId: spaceOf(session) }
  }

  /**
   * Run one prepared distillation and store its block.
   * @param {object} prepared - an output of {@link prepareTurn} that carries work.
   * @param {AbortSignal} [signal] - cancellation.
   * @returns {Promise<any>} the stored block.
   */
  async function distillPrepared(prepared, signal) {
    const target = prepared.store ?? store
    const mode = settings.distillMode
    let result

    // Rules first: deterministic, free, offline. `hybrid` only reaches the LLM
    // when the rule output is too thin; `model` keeps the original behaviour.
    if (mode !== 'model') {
      const ruled = deterministicDistill(prepared.transcript.text)
      if (mode === 'rules' || ruled.text.length >= settings.distillRuleMinChars) {
        result = ruled
      }
    }
    if (result === undefined) {
      // Resolve the route only now, so rule-only sessions without a model still
      // succeed. A hybrid fallback with no route stays rule-based rather than
      // failing the whole distillation.
      let route = prepared.route
      if (route === undefined) {
        try {
          route = resolveRoute(settings, prepared.session)
        } catch {
          route = undefined
        }
      }
      if (route === undefined) {
        result = deterministicDistill(prepared.transcript.text)
        warn('distillation model fallback skipped: no provider/model route; used rules')
      } else {
        result = await runDistillation({
          llm: ctx.llm,
          config: settings,
          turn: prepared.turn,
          // Model prompts need a fixed input size; rules score the full transcript.
          transcript: prepared.transcript.bounded ?? prepared.transcript.text,
          provider: route.provider,
          model: route.model,
          signal,
        })
      }
    }
    // Delegated turns must clear a low-value floor before they create a node.
    // The check is deliberately AFTER scoring: rules are free, and the whole
    // point is to keep a child's durable findings while dropping trivial noise.
    // Root turns are never filtered by this floor (see delegatedValueAllowed).
    if (!delegatedValueAllowed({
      session: prepared.session,
      importance: importanceFromText(result.text),
      minImportance: settings.delegatedMinImportance,
    })) {
      return { ignored: 'delegated turn below delegatedMinImportance', text: result.text }
    }
    const block = await target.addBlock({
      sessionId: prepared.sessionId,
      turn: prepared.turn,
      fromSeq: prepared.transcript.fromSeq,
      toSeq: prepared.transcript.toSeq,
      text: result.text,
      provider: result.provider,
      model: result.model,
      active: true,
      keepBlocks: settings.keepBlocks,
    })
    target.lastError = ''
    target.lastOutcome = ''
    info(`stored ${block.id} from turn ${prepared.turn} (~${block.tokens} tokens)`)
    await createEpisodeNode(prepared, target, result.text, block)
    return block
  }

  /**
   * Materialize a distilled result as a tiered episode node, linked to the
   * previous episode of the same session.
   * @param {object} prepared - the prepared distillation.
   * @param {import('./lib/store.js').Store} target - destination store.
   * @param {string} text - distilled text.
   * @param {any} block - the block just stored.
   * @returns {Promise<any|undefined>} the node.
   */
  async function createEpisodeNode(prepared, target, text, block) {
    const meta = deriveMetadata(text, { tagMinLength: settings.tagMinLength })
    // Serialize the whole read→write→link sequence per store. Concurrent tasks
    // must not both read the same newest episode: the second `next` write would
    // clobber the first and break the chain.
    return withLinkLock(target, async () => {
      const prior = target.listNodes()
        .filter(node => node.kind === 'episode' && node.sessionId === prepared.sessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0]
      const node = await target.addNode({
        prefix: 'n',
        kind: 'episode',
        scope: 'session',
        sessionId: prepared.sessionId,
        spaceId: prepared.spaceId ?? spaceOf({ id: prepared.sessionId }),
        tier: 'short',
        turn: prepared.turn,
        fromSeq: prepared.transcript.fromSeq,
        toSeq: prepared.transcript.toSeq,
        title: meta.title,
        abstract: meta.abstract,
        tags: meta.tags,
        body: text,
        importance: importanceFromText(text),
        state: 'active',
        tokens: block.tokens,
        provider: resultProvider(block),
        model: resultModel(block),
        source: prepared.sessionId !== ''
          ? { sessionId: prepared.sessionId, fromSeq: prepared.transcript.fromSeq, toSeq: prepared.transcript.toSeq }
          : null,
        // Top-level, not inside `source`: normalizeNode only keeps known keys in
        // `source`, so a nested parentSession would be silently dropped. Clear
        // provenance lets maintenance group a child's nodes by its parent.
        parentSession: parentSessionOf(prepared.session) ?? '',
      })
      if (prior !== undefined && settings.autoLinkTurns) {
        await target.putNode({ ...prior, links: { ...(prior.links ?? {}), next: node.id } })
        await target.putNode({ ...node, links: { ...(node.links ?? {}), prev: prior.id } })
      }
      // Tag-based `related` edges give traversal real branches: without them the
      // store is only a chronological linked list and rankFrontier never has a
      // choice to make. Bound the fan-out so a common tag cannot turn the graph
      // into a hub. Reciprocal edges make a node reachable from either side.
      if (settings.autoRelatedLinks !== false) {
        const candidates = target.listNodes().filter(candidate => candidate.id !== node.id)
        const related = planRelatedLinks({ node, candidates, max: settings.relatedLinksMax ?? 3 })
        for (const id of related) {
          const other = target.getNode(id)
          if (other === undefined) continue
          addLink(node, 'related', id)
          addLink(other, 'related', node.id)
          await target.putNode(other)
        }
        if (related.length > 0) await target.putNode(node)
      }
      return node
    })
  }

  /** Provider recorded on a block, if any. */
  function resultProvider(block) { return typeof block?.provider === 'string' ? block.provider : '' }
  /** Model recorded on a block, if any. */
  function resultModel(block) { return typeof block?.model === 'string' ? block.model : '' }

  /**
   * Queue prepared work without waiting for it. Work is deduplicated per
   * session turn, runs at most `observerConcurrency` at a time, and waits in
   * order instead of being dropped. The turn's own signal is deliberately not
   * used — it aborts when the turn closes, while this call is meant to outlive
   * the turn; `life` bounds it to the plugin instead.
   * @param {object} prepared - an output of {@link prepareTurn} that carries work.
   */
  function schedule(prepared) {
    const key = `${prepared.sessionId}:${prepared.turn}${prepared.keySuffix ?? ''}`
    if (inFlight.has(key) || pending.some(entry => entry.key === key)) return
    pending.push({ key, prepared })
    pump()
  }

  /**
   * Live concurrency limit. A config value below 1 would leave `pump` unable to
   * start any task, so `drainDistillation` would spin forever and hang the host.
   * @returns {number} a positive worker count.
   */
  function concurrencyLimit() {
    const configured = Number(settings.observerConcurrency)
    return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 1
  }

  /** Start queued distillations while a concurrency slot is free. */
  function pump() {
    while (inFlight.size < concurrencyLimit() && pending.length > 0) {
      const entry = pending.shift()
      const key = entry.key
      const task = (async () => {
        try {
          await distillPrepared(entry.prepared, life.signal)
        } catch (error) {
          const target = entry.prepared.store ?? store
          target.lastError = error instanceof Error ? error.message : String(error)
          warn(target.lastError)
        } finally {
          inFlight.delete(key)
          pump()
        }
      })()
      inFlight.set(key, task)
    }
  }

  /**
   * Wait for every queued and in-flight distillation to settle. Called before
   * compaction builds a checkpoint so freshly closed step groups are already
   * stored as nodes. Bounded by the caller's compaction abort signal indirectly
   * through the model call, and by `life` for teardown.
   * @returns {Promise<void>}
   */
  async function drainDistillation() {
    // New work can be scheduled while we wait (a step/end fires mid-turn), so
    // loop until both queues are empty rather than taking one snapshot.
    // Bound the loop too: if a task ever failed to release its slot, spinning
    // here would block the turn forever instead of degrading to a stale index.
    const idle = concurrencyLimit() * 64 + 64
    let spins = 0
    while (pending.length > 0 || inFlight.size > 0) {
      pump()
      const tasks = [...inFlight.values()]
      if (tasks.length === 0) {
        if (pending.length === 0) break
        if (++spins > idle) {
          warn(`distillation queue stalled with ${pending.length} pending; compaction continues with what is stored`)
          break
        }
        continue
      }
      spins = 0
      await Promise.allSettled(tasks)
    }
  }

  /**
   * Schedule one transcript window, skipping windows already covered by a
   * stored node. Shared by the mid-turn and turn-end paths so a window distilled
   * early is not distilled again in the final flush.
   * @returns {boolean} whether work was actually scheduled.
   */
  function scheduleWindow(session, sessionId, turn, target, window) {
    // The hub can hand back either backend. Treat a store without the window
    // guard as "nothing recorded yet" instead of letting a missing method throw
    // out of a background callback, where it would surface as an unhandled
    // rejection and take the whole host down.
    const recorded = typeof target.findNodeByWindow === 'function'
      ? target.findNodeByWindow(sessionId, window.fromSeq, window.toSeq)
      : undefined
    if (recorded !== undefined) return false
    const text = readWindow(session, window.fromSeq, window.toSeq, {
      maxChars: settings.maxTranscriptChars,
      selfKind: SOURCE_KIND,
    })
    if (text.chars < settings.batchMinChars) return false
    schedule({
      sessionId,
      turn,
      session,
      store: target,
      transcript: { fromSeq: window.fromSeq, toSeq: window.toSeq, text: text.text, bounded: text.bounded, chars: text.chars, found: true },
      batch: true,
      keySuffix: `:${window.fromSeq}`,
    })
    return true
  }

  // ---- 1a. mid-turn pre-distillation ------------------------------------------------
  // Distil a sealed step group as soon as its `step/end` commits, so a long turn
  // that triggers compaction mid-way already has nodes for its earlier work.
  // Only fully closed groups are scheduled; an open step is never read.
  ctx.on('session/event', async (session, event) => {
    if (!settings.distillOnTurnEnd) return
    if (event?.type !== 'step/end') return
    const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn
      : Number.isSafeInteger(session?.meta?.turn) ? session.meta.turn : undefined
    const step = Number.isSafeInteger(event.data?.step) ? event.data.step : undefined
    if (!Number.isSafeInteger(turn) || turn < 1 || step === undefined) return
    const window = planStepWindow(session, turn, step, settings)
    if (window === undefined) return
    let target
    try {
      target = await hub.resolve(session)
    } catch (error) {
      warn(`mid-turn distillation: no store: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    try {
      scheduleWindow(session, String(session.id), turn, target, window)
    } catch (error) {
      // `session/event` listeners run detached from the turn, so a throw here
      // would become an unhandled rejection and abort the host.
      warn(`mid-turn distillation: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // ---- 1b. turn-end pre-distillation ------------------------------------------------
  ctx.on('agent/turn-stopping', (payload) => {
    if (!settings.distillOnTurnEnd) return
    let prepared
    try {
      prepared = prepareTurn(payload?.agent, payload?.turn)
    } catch (error) {
      store.lastError = error instanceof Error ? error.message : String(error)
      warn(store.lastError)
      return
    }
    void prepared.then(async (value) => {
      if (value.reused !== undefined || value.ignored !== undefined) return
      if (value.skipped !== undefined) {
        const target = value.store ?? store
        target.lastOutcome = value.skipped
        return
      }
      // Step batching: split this turn into step windows, each its own
      // distillation. Windows already distilled mid-turn are skipped by the
      // persistent source-seq guard, so this is an authoritative flush rather
      // than a duplicate producer.
      const session = payload?.agent?.session
      const windows = planBatches(session, value.turn, settings)
      if (windows.length > 0) {
        // Route every sealed window through the guarded scheduler, including a
        // single window. The old `> 1` check let a one-window turn fall back to
        // plain `schedule(value)` (key `s:<turn>`), which raced with a mid-turn
        // `scheduleWindow` task (key `s:<turn>:<seq>`) still in flight and could
        // distil the same turn twice. `scheduleWindow` adds the `:fromSeq` key
        // and the persistent findNodeByWindow guard, so both paths dedup alike.
        for (const window of windows) {
          scheduleWindow(session, value.sessionId, value.turn, value.store, window)
        }
        return
      }
      // No sealed step windows (e.g. a step-less/empty turn): the whole-turn
      // fallback remains the only thing to distil.
      schedule(value)
    }, (error) => {
      store.lastError = error instanceof Error ? error.message : String(error)
      warn(store.lastError)
    // This callback runs off the turn's own stack, so an exception here is not
    // delivered to a caller: it becomes an unhandled rejection and aborts the
    // host. Report it and keep the plugin alive instead.
    }).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      store.lastError = message
      warn(`turn-end distillation: ${message}`)
    })
  })

  // ---- 2. swap the active set into the next step -----------------------------------
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!settings.injectEnabled) return decision
    if (decision.kind === 'reject' || payload.signal.aborted) return decision
    const session = payload.agent?.session
    if (session === undefined || session === null) return decision
    const sessionId = String(session.id)
    let store
    try {
      store = await hub.resolve(session)
    } catch (error) {
      warn(`no store for this session: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
    // Tiered-only: the pre-step always injects the index, never full bodies.
    return await tieredPreStep({ decision, store, session, sessionId })
  }, { prepend: true })

  /** Marker hash for the "nothing is swapped in" snapshot. */
  const EMPTY_HASH = 'empty'

  /**
   * Tiered pre-step: inject a bounded index and, at most, one small reminder.
   *
   * These are two independent streams, each with its own dedup:
   *   - the index is a `snapshot`-form message keyed on its stable content hash,
   *     so an unchanged node set is never re-sent;
   *   - a periodic reminder is a `notice`-form message of its own, so a reminder
   *     cycle can nudge about a few nodes without dragging the whole index back
   *     into context. Sharing `kind: 'lazy-memory'` keeps self-ingestion
   *     filtering, while the different `form` stops the notice from superseding
   *     (or being superseded by) the snapshot.
   * @param {object} input - decision, store, and session identity.
   * @param {any} input.decision - the waterfall decision from `next()`.
   * @param {import('./lib/store.js').Store} input.store - resolved store.
   * @param {any} input.session - live session.
   * @param {string} input.sessionId - session id.
   * @returns {Promise<any>} the (possibly augmented) decision.
   */
  async function tieredPreStep({ decision, store, session, sessionId }) {
    // Resolve this session's directory before the sync `spaceOf` below. The
    // cache forces a fresh stored-header scan when the session is unknown, so
    // a session created after load resolves its folder space on its very first
    // turn instead of writing private nodes for the rest of its life.
    if (sessionId !== '') {
      await directoryOfSessionId(sessionId)
    }
    const spaceId = spaceOf(session)
    const query = recentUserText(session)
    // Persist liveness so scope-aware maintenance can distinguish an ended
    // session from an idle one. Bounded, deterministic, no model call.
    if (sessionId) {
      await touchSessionSeen(store, sessionId, Date.now(), settings.sessionSeenMax).catch(() => {})
    }
    const turn = typeof decision?.turn === 'number' ? decision.turn
      : Number.isSafeInteger(session?.meta?.turn) ? session.meta.turn : 0

    // Deterministic gate: tier transitions, then this step's focus and reminder.
    if (settings.tieringEnabled === true) {
      try { await gate.maintainTiers({ store, sessionId, spaceId }) } catch (error) { warn(`gate maintenance: ${error instanceof Error ? error.message : String(error)}`) }
    }
    const nodes = store.nodesForSession(sessionId, spaceId)

    const built = buildIndex({
      sessionId,
      nodes,
      maxTokens: settings.injectIndexMaxTokens,
      maxNodes: settings.indexMaxNodes,
      config: settings,
      externalMaxNodes: settings.indexExternalMaxNodes,
      externalMaxRatio: settings.indexExternalMaxRatio,
      maturity: maturityOf(settings),
    })
    // Built BEFORE planStep so the reminder planner can exclude nodes this step's
    // index already renders: a reminder that repeats a visible line pays for the
    // same content twice.
    const plan = gate.planStep({
      store, sessionId, spaceId, turn, step: decision?.step ?? 0, query, indexIds: built.ids,
    })
    const previous = injectionState.get(sessionId)
    const messages = []

    // --- Index stream -------------------------------------------------------
    // Pure decision: `contentHash` ignores line order and carries no step
    // number, so a reminder cycle cannot make the index look "new".
    const decision$ = indexDecision({
      contentHash: built.contentHash,
      textHash: built.hash,
      ids: built.ids,
      emptyHash: EMPTY_HASH,
      injectOnChangeOnly: settings.injectOnChangeOnly,
      previous,
    })
    injectionState.set(sessionId, {
      ...previous,
      hash: decision$.hash,
      bumpKey: built.ids.length === 0 ? EMPTY_HASH : built.hash,
      count: decision$.count,
    })
    if (decision$.emit && built.ids.length === 0) {
      messages.push(buildIndexMessage({
        sessionId,
        payload: { text: renderEmptyIndexText(sessionId), hash: EMPTY_HASH, ids: [] },
        nonce: decision$.count,
      }))
    } else if (decision$.emit) {
      // Re-injection is a mechanical signal: charge it only when the ordered
      // index text genuinely changed, never for a repeated display or reminder.
      if (decision$.bump) await store.bumpInject(built.ids).catch(() => {})
      gate.recordInjection(sessionId, spaceId, built.ids)
      messages.push(buildIndexMessage({
        sessionId,
        payload: { text: built.text, hash: decision$.hash, ids: built.ids },
        nonce: decision$.count,
      }))
    }

    // --- Reminder stream ----------------------------------------------------
    // Standalone, bounded notice. It never alters the index identity, so the
    // full index is no longer re-sent on every reminder cycle.
    const reminderText = settings.tieringEnabled === true && plan.reminder.length > 0
      ? gate.renderReminder({ nodes: plan.reminder, step: plan.state.globalStep, cfg: plan.cfg })
      : ''
    if (reminderText !== '') {
      const current = injectionState.get(sessionId) ?? { hash: EMPTY_HASH, bumpKey: EMPTY_HASH, count: 0 }
      const reminderCount = (current.reminderCount ?? 0) + 1
      injectionState.set(sessionId, { ...current, reminderCount })
      messages.push(buildReminderMessage({
        sessionId,
        text: reminderText,
        ids: plan.reminder.map(node => node.id),
        nonce: reminderCount,
      }))
    }

    if (messages.length === 0) return decision
    return { ...decision, messages: [...decision.messages, ...messages] }
  }

  /** Read a bounded concatenation of the newest user messages in a session. */
  function recentUserText(session, limit = 3) {
    if (!session || typeof session.eventAt !== 'function') return ''
    const lines = []
    for (let seq = Math.max(0, (session.seq ?? 0) - 1); seq >= 0 && lines.length < limit; seq -= 1) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const text = (event.data?.content ?? [])
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join(' ')
      if (text !== '') lines.push(text.slice(0, 400))
    }
    return lines.reverse().join('\n')
  }

  // ---- 3. model-facing tools -------------------------------------------------------
  const runtime = {
    distillNow: async ({ agent, turn, signal }) => {
      const prepared = await prepareTurn(agent, turn, { allowDelegated: true })
      if (prepared.reused !== undefined) return { block: prepared.reused, reused: true }
      if (prepared.skipped !== undefined) throw new Error(prepared.skipped)
      return { block: await distillPrepared(prepared, signal), reused: false }
    },
  }
  ctx.effect(() => {
    const resolve = (exec) => hub.resolve(exec?.agent?.session ?? undefined)
    // All surfaces are always registered; the gate below is controlled by the
    // volatile `tieringEnabled` flag so it can be toggled without a reload.
    const definitions = [
      ...createToolDefinitions({ resolveStore: resolve, runtime, config: () => settings }),
      ...createTieredTools({
        resolveStore: resolve,
        config: () => settings,
        sessionSeq: (id, liveSession) => (liveSession && String(liveSession.id) === String(id) && typeof liveSession.seq === 'number' ? liveSession.seq : undefined),
        spaceIdOf: (session) => spaceOf(session),
        sessionSeenOf: (target) => readSessionSeen(target),
        maintenanceInputsOf: (target) => maintenanceInputs(target),
        // Refund the unused part of a trace's up-front hop charge. Resolved lazily
        // so the seam never captures a stale session state object.
        settleTraceOf: (session, visited, execution) => {
          const sessionId = String(session?.id ?? '')
          if (sessionId === '') return
          const state = gate.stateOf(sessionId, spaceOf(session))
          // Refund against the same budget the guard charged — a PTC trace lands
          // on a per-root overlay, a native trace on the step guard.
          settleTrace({ state: gate.budgetFor(state, execution), visited })
        },
        // Cumulative per-session lookup tally for the UI. Resolved lazily so it
        // always reaches the state object the guard is charging, including after
        // a step boundary rebuilds the per-step guard counters.
        recordLookupOf: (session, name) => {
          const sessionId = String(session?.id ?? '')
          if (sessionId === '') return
          gate.recordLookup(gate.stateOf(sessionId, spaceOf(session)), name)
        },
      }),
    ]
    const disposers = definitions.map(definition => ctx.tools.register(definition))
    return () => {
      for (const dispose of disposers) dispose()
    }
  })

  // ---- 3a. lookup frequency guard (monotonic, cannot be overridden) ---------------
  // Registered on the plugin's own ctx, so unload removes it cleanly. It reads
  // the focus set computed at the last pre-step and charges the whole trace walk
  // against the same per-turn budget as a plain recall.
  ctx.effect(() => {
    if (typeof ctx.tools?.guard !== 'function') return undefined
    return ctx.tools.guard((execution) => {
      if (settings.tieringEnabled !== true) return undefined
      const name = String(execution?.name ?? '')
      if (name !== 'memory_recall' && name !== 'memory_trace') return undefined
      const sessionId = String(execution?.agent?.session?.id ?? '')
      const spaceId = spaceOf(execution?.agent?.session)
      const state = gate.stateOf(sessionId, spaceId)
      const args = execution?.arguments ?? {}
      // PTC batches many tool calls into one run_code execution between two
      // pre-steps. Meter each root call separately so a batch gets one coherent
      // recall allowance; native calls keep the ordinary per-step guard.
      const budget = gate.budgetFor(state, execution)
      return guardLookup({ state: budget, name, args, cfg: settings })
    })
  })

  // ---- 4. human surface, when the profile mounts the command registry --------------
  const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
  if (commands !== undefined && commands !== null) {
    /** Build one command definition under a chosen name. */
    const commandDefinition = (name) => ({
      name,
      description: 'Inspect and control lazy memory.',
      input: { hint: 'status | index | maintain | swap <id> | promote <id> | forget <block|memory> <id> | export | import <json> | adopt | help' },
      async handler(invocation) {
        try {
          return await runCommand(String(invocation?.rawInput ?? ''), invocation?.agent)
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
        }
      },
    })
    ctx.effect(() => {
      // Namespaced command only. The former `/memory` short alias collided with
      // other plugins and confused users; `/lazymemory` is the single entry.
      return commands.register(commandDefinition('lazymemory'))
    })
  }

  /**
   * Execute one `/lazymemory` invocation.
   * @param {string} rawInput - text after the command name.
   * @param {any} agent - calling agent, when one is attached.
   * @returns {Promise<{kind: 'success', text: string} | {kind: 'error', text: string}>} the result.
   */
  async function runCommand(rawInput, agent) {
    const store = await hub.resolve(agent?.session ?? undefined)
    const parts = rawInput.trim().split(/\s+/).filter(part => part !== '')
    const action = parts[0] ?? 'status'
    if (action === 'status') {
      return {
        kind: 'success',
        text: renderStatusText({ store, settings, sessionId: agent?.session?.id, session: agent?.session }),
      }
    }
    if (action === 'swap') {
      const id = parts[1]
      if (id === undefined) throw new Error('usage: /lazymemory swap <id> [active|parked]')
      const block = store.getBlock(id)
      if (block === undefined) throw new Error(`unknown block ${id}`)
      const requested = parts[2]
      if (requested !== undefined && requested !== 'active' && requested !== 'parked') {
        throw new Error(`unknown state '${requested}'; use active or parked`)
      }
      const state = requested ?? (block.state === 'active' ? 'parked' : 'active')
      await store.setBlockState(id, state)
      return { kind: 'success', text: `Swapped ${id} to ${state}; the next step renders the new active set.` }
    }
    if (action === 'promote') {
      const id = parts[1]
      if (id === undefined) throw new Error('usage: /lazymemory promote <id>')
      const block = store.getBlock(id)
      if (block === undefined) throw new Error(`unknown block ${id}`)
      const existing = block.memoryId !== undefined && block.memoryId !== ''
        ? store.getMemory(block.memoryId)
        : store.findMemoryBySource(block.id)
      if (existing !== undefined) {
        return { kind: 'success', text: `Already promoted as ${existing.id}; nothing changed.` }
      }
      const memory = await store.addMemory({ text: block.text, sourceBlock: block.id })
      await store.setBlockState(block.id, 'promoted', { memoryId: memory.id })
      return {
        kind: 'success',
        text: `Promoted ${block.id} to permanent memory ${memory.id} (~${estimateTokens(memory.text)} tokens). `
          + 'It is rendered in every session until forgotten.',
      }
    }
    if (action === 'forget') {
      const kind = parts[1]
      const id = parts[2]
      if ((kind !== 'block' && kind !== 'memory') || id === undefined) {
        throw new Error('usage: /lazymemory forget <block|memory> <id>')
      }
      const existed = kind === 'block'
        ? await store.deleteBlock(id)
        : await store.deleteMemory(id)
      if (!existed) return { kind: 'error', text: `Unknown ${kind} ${id}; nothing deleted.` }
      return { kind: 'success', text: `Deleted ${kind} ${id}.` }
    }
    if (action === 'index') {
      const sessionId = agent?.session?.id ?? ''
      const built = buildIndex({
        sessionId,
        // FIX: pass the live session's space so the command index agrees with
        // the injected index in workspace/shared-space mode.
        nodes: store.nodesForSession(sessionId, spaceOf(agent?.session)),
        maxTokens: settings.injectIndexMaxTokens,
        maxNodes: settings.indexMaxNodes,
        config: settings,
        externalMaxNodes: settings.indexExternalMaxNodes,
        externalMaxRatio: settings.indexExternalMaxRatio,
        maturity: maturityOf(settings),
      })
      return { kind: 'success', text: built.ids.length === 0 ? renderEmptyIndexText(sessionId) : built.text }
    }
    if (action === 'maintain') {
      const report = analyze({
        nodes: store.listNodes(),
        orphanImportanceThreshold: settings.orphanImportanceThreshold,
        pruneCandidateImportanceMax: settings.pruneCandidateImportanceMax,
        pruneCandidateMissThreshold: settings.pruneCandidateMissThreshold,
        orphanMinAgeMs: settings.orphanMinAgeMs,
        reportLimit: settings.maintenanceReportLimit,
        config: settings,
        ...await maintenanceInputs(store),
        sessionGcUnseenMs: settings.sessionGcUnseenMs,
      })
      return { kind: 'success', text: renderMaintenanceReport(report) }
    }
    if (action === 'gc') {
      const apply = parts[1] === '--apply'
      // Same visibility rule as the GUI route and every other mutation: a
      // session may only expire what it can see. Pricing still runs against the
      // full population so the reported value matches the panel.
      const spaceId = spaceOf(agent?.session)
      const liveSessionId = String(agent?.session?.id ?? '')
      const all = store.listNodes()
      const visible = all.filter(node => visibleInSpace(node, spaceId, liveSessionId))
      const plan = planExpiry({
        nodes: visible, allNodes: all, store, config: settings,
        ...await maintenanceInputs(store),
      })
      if (!plan.enabled) {
        return { kind: 'success', text: 'Node expiry is disabled (gcEnabled: false). Nothing was changed.' }
      }
      const lines = [
        `GC ${plan.dryRun ? 'dry run' : 'apply'}: ${plan.planned.length} candidate(s)`,
        ...plan.planned.map(node => `- ${node.id} (${node.sessionId}, ${node.tier}, value ${effectiveImportance(node, all, Date.now(), settings)})`),
      ]
      if (plan.dryRun || !apply) {
        // Name the specific missing opt-in: telling the user to "pass --apply
        // with gcDryRun:false" when they already passed --apply is misleading.
        lines.push(plan.dryRun
          ? 'Preview only: gcDryRun is true. Set gcDryRun:false and pass --apply to delete.'
          : 'Preview only: pass --apply to delete.')
        return { kind: 'success', text: lines.join('\n') }
      }
      const result = await applyExpiry({ store, planned: plan.planned })
      lines.push(`Deleted ${result.deleted.length} node(s); audited in ${'gcDeletions'}.`)
      return { kind: 'success', text: lines.join('\n') }
    }
    if (action === 'export') {
      const doc = exportDocument(store)
      return { kind: 'success', text: JSON.stringify(doc) }
    }
    if (action === 'import') {
      const raw = parts.slice(1).join(' ')
      if (raw === '') throw new Error('usage: /lazymemory import <json document>')
      let doc
      try { doc = normalizeDocument(JSON.parse(raw)) } catch (error) {
        throw new Error(`import: ${error instanceof Error ? error.message : String(error)}`)
      }
      const counts = await applyDocument(store, doc)
      return { kind: 'success', text: `Imported ${counts.nodes} node(s), ${counts.blocks} block(s), ${counts.memories} memory/memories.` }
    }
    if (action === 'backfill') {
      const apply = parts.includes('--apply')
      const report = await runBackfill({ apply })
      const lines = [
        `Backfill ${apply ? 'applied' : 'dry run'}: ${report.moved} node(s) in ${report.spaces} folder space(s)`,
      ]
      if (report.skipped > 0) {
        lines.push(`${report.skipped} legacy node(s) left alone: their session has no recorded working directory.`)
      }
      if (!apply && report.moved > 0) lines.push('Preview only: pass --apply to rewrite these spaces.')
      return { kind: 'success', text: lines.join('\n') }
    }
    if (action === 'adopt') {
      const session = agent?.session
      if (session === undefined || session === null) throw new Error('adopt needs a live session')
      const sessionId = String(session.id)
      const spaceId = spaceOf(session)
      const doc = normalizeDocument(exportDocument(store))
      const changed = adoptSpace(doc, spaceId, sessionId)
      const counts = await applyDocument(store, doc)
      return {
        kind: 'success',
        text: `Adopted ${changed.nodes} node(s) and ${changed.blocks} block(s) into space ${spaceId || '(session)'} `
          + `(${counts.memories} permanent memory/memories left untouched). Raw source ranges were dropped; distilled bodies remain.`,
      }
    }
    if (action === 'help') {
      return {
        kind: 'success',
        text: 'usage: /lazymemory status | index | maintain | swap <id> | promote <id> | forget <block|memory> <id> | export | import <json> | backfill [--apply] | adopt | help',
      }
    }
    throw new Error(`unknown action '${action}'; try /lazymemory status`)
  }

  // ---- 5. Web UI state route (read-only Memory view) --------------------------------
  // Mounted only in profiles that provide a webServer. A child plugin lets the
  // row stay loadable in headless/TUI profiles; its effect owns the route and
  // is disposed with the plugin.
  ctx.plugin({
    name: 'lazy-memory-ui-routes',
    inject: ['webServer', 'sessions', 'agents', 'sessionController'],
    apply(webCtx) {
      // The hardened resolver also consults stored session headers, so the panel
      // resolves the same folder space the write path does.
      const directoryOf = (session) => directoryOfSession(session)
      // Reveal the memory folder in the OS file manager. The route resolves the
      // path itself; this callback only performs the native hand-off, so the
      // browser can never choose an arbitrary directory.
      const revealStorage = (request, signal) => webCtx.sessionController.openWorkspacePath(request, signal)
      webCtx.effect(() => registerUIRoutes(webCtx, {
        config: () => settings,
        storeFor: (session) => hub.resolve(session),
        gateState: (sessionId, spaceId) => gate.stateOf(sessionId, spaceId),
        directoryOf,
        revealStorage,
        knownSessions: () => availability.knownSessionIds(),
        maintenanceInputs,
        // Read-only compaction policy diagnostic for the Memory panel. Reuses
        // the last resolution the engine performed when available; otherwise
        // resolves from the live session header on demand.
        compactionInfo: async (session) => {
          let { contextWindow, reason } = lastWindowResolution
          if (contextWindow === undefined && reason === undefined) {
            // Use webCtx.agents: the child plugin injects `agents`, the parent
            // does not. Accessing ctx.agents throws "without inject", which used
            // to turn the whole state route into a 500 ("could not load").
            const agent = webCtx.agents?.get?.(String(session?.id))
            const resolved = await resolveContextWindow({ agent, llm: ctx.llm })
            contextWindow = resolved.contextWindow
            reason = resolved.reason
          }
          return compactionDiagnostic({ settings, contextWindow, reason })
        },
      }), 'lazy-memory UI routes')
    },
  })

  // Warm the stored-directory cache before anything writes. `spaceOf` runs on
  // every turn and cannot await. Sessions created later are handled by the
  // forced refresh in the async pre-step, not by this one-time warm.
  try {
    await directoryCache.refresh()
  } catch (error) {
    warn(`could not warm stored session directories: ${error instanceof Error ? error.message : String(error)}`)
  }

  // One-time legacy re-home: a store written before folder spaces existed is
  // full of `session:<id>` spaces, which the visibility rule deliberately hides
  // from neighbours. Doing this on load makes the shared folder memory actually
  // shared without the user having to know the command exists.
  if (settings.legacyBackfillOnLoad !== false) {
    try {
      await runBackfill({ apply: true })
    } catch (error) {
      warn(`legacy space backfill failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  info(`ready; store ${hub.describe()}`)
}

/**
 * Read a session's effective working directory.
 * @param {any} ctx - plugin context.
 * @param {any} session - live session.
 * @param {any} [service] - pre-resolved `workingDirectory` service.
 * @returns {string} the absolute directory, or `''` when it cannot be known.
 */
function sessionDirectory(ctx, session, service) {
  return sessionDirectoryOf(ctx, session, service)
}

/**
 * Read the newest turn number recorded in a session log.
 * @param {any} session - live session.
 * @returns {number} the latest turn, or 0 when none started.
 */
function latestTurnOf(session) {
  if (session === undefined || session === null || typeof session.eventAt !== 'function') return 0
  const count = typeof session.seq === 'number' ? session.seq : 0
  for (let seq = count - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'turn/start') continue
    const turn = event.data?.turn
    if (Number.isSafeInteger(turn)) return turn
  }
  return 0
}
