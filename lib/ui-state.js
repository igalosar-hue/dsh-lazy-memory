/**
 * Plain-JSON snapshot for the Memory conversation view.
 *
 * This module is deliberately host-free: it takes already-collected nodes,
 * blocks and gate state and returns a JSON-safe object. The HTTP route resolves
 * the live store and calls this builder; the unit tests can call it directly.
 * No value here is trusted as instructions by the model — it is display data
 * for a read-only panel.
 * @module dsh-lazy-memory/lib/ui-state
 */

import { buildIndex, maturityOf } from './tiered.js'
import { effectiveImportance } from './nodes.js'
import { estimateTokens, shortId } from './util.js'

/** Longest body preview shipped to the panel. */
const BODY_PREVIEW_CHARS = 1200
/** Longest block text preview shipped to the panel. */
const BLOCK_PREVIEW_CHARS = 400

/**
 * Build a read-only snapshot for one session.
 *
 * @param {object} input - collected data.
 * @param {string} input.sessionId - session identity.
 * @param {string} [input.cwd] - session working directory, for display.
 * @param {any[]} [input.nodes] - nodes visible to this session.
 * @param {any[]} [input.blocks] - blocks belonging to this session.
 * @param {object} [input.config] - live settings.
 * @param {object} [input.gateState] - ephemeral gate state for the session.
 * @param {object} [input.maintenance] - precomputed read-only maintenance report.
 * @param {number} [input.now] - clock, for deterministic tests.
 * @returns {object} a JSON-safe snapshot.
 */
export function buildUIState(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const sessionId = String(input.sessionId ?? '')
  const config = input.config ?? {}
  const nodes = Array.isArray(input.nodes) ? input.nodes : []
  const blocks = Array.isArray(input.blocks) ? input.blocks : []

  const index = buildIndex({
    sessionId,
    nodes,
    maxTokens: config.injectIndexMaxTokens ?? 1500,
    maxNodes: config.indexMaxNodes ?? 40,
    config,
    now,
    maturity: maturityOf(config),
  })

  const externalIds = new Set(index.externalIds ?? [])
  const tiers = { short: 0, long: 0, archived: 0 }
  const tierTokens = { short: 0, long: 0, archived: 0 }
  let pinned = 0
  const nodeRows = nodes.map((node) => {
    const tier = tiers[node.tier] === undefined ? 'short' : node.tier
    tiers[tier] += 1
    const tokens = estimateTokens(node.body ?? '')
    tierTokens[tier] += tokens
    if (node.pinned === true) pinned += 1
    const body = typeof node.body === 'string' ? node.body : ''
    const scope = node.scope ?? 'session'
    // Session/workspace/global split, derived purely from stored fields:
    // permanent = global; same sessionId = own; otherwise another session in
    // the same folder space, which is exactly what `workspace` now means here.
    // Every row shown has already passed the visibility filter, so `workspace`
    // can only be a genuine neighbour rather than an unrelated private node.
    const origin = scope === 'permanent' ? 'global'
      : !node.sessionId || String(node.sessionId) === sessionId ? 'own' : 'workspace'
    return {
      id: node.id,
      kind: node.kind ?? 'episode',
      tier,
      value: effectiveImportance(node, nodes, now, config),
      importance: node.importance ?? 0,
      pinned: node.pinned === true,
      scope,
      origin,
      external: externalIds.has(node.id),
      title: node.title ?? '',
      abstract: node.abstract ?? '',
      tags: Array.isArray(node.tags) ? node.tags.slice(0, 12) : [],
      ageMs: Number.isFinite(node.createdAt) ? Math.max(0, now - node.createdAt) : null,
      accessCount: node.accessCount ?? 0,
      missCount: node.missCount ?? 0,
      injectCount: node.injectCount ?? 0,
      source: node.source ?? null,
      body: body.slice(0, BODY_PREVIEW_CHARS),
      bodyTruncated: body.length > BODY_PREVIEW_CHARS,
      inIndex: index.ids.includes(node.id),
    }
  })

  const indexed = new Set(index.ids)
  nodeRows.sort((a, b) => {
    if (indexed.has(a.id) !== indexed.has(b.id)) return indexed.has(a.id) ? -1 : 1
    if (b.value !== a.value) return b.value - a.value
    return String(a.id).localeCompare(String(b.id))
  })

  const blockRows = blocks.map((block) => ({
    id: block.id,
    turn: block.turn ?? 0,
    state: block.state ?? 'active',
    tokens: block.tokens ?? estimateTokens(block.text ?? ''),
    createdAt: block.createdAt ?? null,
    provider: block.provider ?? '',
    model: block.model ?? '',
    text: String(block.text ?? '').slice(0, BLOCK_PREVIEW_CHARS),
  })).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 30)

  const gate = input.gateState ?? {}
  const guard = gate.guard ?? {}
  const windows = guard.windows ?? {}
  // Mirror the gate's own windowUsage: overrides/traceNodes keep sliding-window
  // histories, but `recalls` is a flat per-step counter with no `windows` array.
  // Without the fallback the panel reported `recallsThisWindow: 0` forever.
  const windowUsage = (kind) => {
    if (!Array.isArray(windows[kind])) return Number(guard[kind]) || 0
    const horizon = Number(guard.windowSteps) || 0
    return windows[kind].reduce((sum, entry) => (
      (Number(guard.step) || 0) - (Number(entry?.step) || 0) < horizon
        ? sum + (Number(entry?.value) || 0)
        : sum
    ), 0)
  }

  return {
    ok: true,
    generatedAt: now,
    session: { id: sessionId, shortId: shortId(sessionId), cwd: input.cwd ?? null },
    settings: {
      distillMode: config.distillMode ?? 'rules',
      tieringEnabled: config.tieringEnabled !== false,
      indexMaxNodes: config.indexMaxNodes ?? 40,
      indexMaxTokens: config.injectIndexMaxTokens ?? 1500,
      softCompaction: config.softCompaction === true,
      compactRetainRatio: config.compactRetainRatio ?? 0.1,
      compactFallbackToModel: config.compactFallbackToModel !== false,
    },
    totals: {
      nodes: nodes.length,
      blocks: blocks.length,
      pinned,
      tokens: tierTokens.short + tierTokens.long + tierTokens.archived,
    },
    tiers,
    tierTokens,
    index: {
      lines: index.ids.length,
      tokens: index.tokens,
      hidden: Math.max(0, nodes.length - index.ids.length),
      text: index.text,
      regime: index.regime ?? 'steady',
      externalCap: index.externalCap ?? 0,
    },
    budgets: {
      recallsThisWindow: windowUsage('recalls'),
      maxRecallsPerStep: config.maxRecallsPerStep ?? 2,
      traceNodesThisWindow: windowUsage('traceNodes'),
      maxTraceNodesPerWindow: config.maxTraceNodesPerWindow ?? 8,
      windowSteps: guard.windowSteps ?? config.budgetWindowSteps ?? 8,
      step: guard.step ?? gate.globalStep ?? 0,
      // Cumulative for the whole session, unlike the per-step counters above.
      // These survive step resets on purpose so the panel shows real usage.
      totalLookups: {
        recalls: Number(gate.lookups?.recalls) || 0,
        search: Number(gate.lookups?.search) || 0,
        trace: Number(gate.lookups?.trace) || 0,
      },
    },
    nodes: nodeRows,
    blocks: blockRows,
    maintenance: input.maintenance ?? null,
  }
}
