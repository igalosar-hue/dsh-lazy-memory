/**
 * Model-facing tools for tiered memory: index, search, recall, trace, give-up,
 * pin, link, write, rate, maintain, and compact. All return one bounded text
 * value through the same output contract as the flat tools.
 *
 * The tools never auto-follow chains and never delete by default — the model
 * drives every hop and every repair.
 * @module dsh-lazy-memory/lib/tiered-tools
 */

import { bound, estimateTokens } from './util.js'
import {
  bucketOf, effectiveImportance, desireToHops, deriveMetadata, NODE_KINDS, LINK_RELATIONS,
} from './nodes.js'
import {
  buildIndex, indexLine, renderRecall, searchNodes, chooseMode, decideTrace,
  renderEmptyIndexText,
} from './tiered.js'
import { analyze, renderMaintenanceReport } from './maintenance.js'

/** Shared output contract, identical to the flat tools. */
const OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render(_args, value) {
    return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '(no result)' }]
  },
}
const MAX_OUTPUT_CHARS = 4000
const output = text => ({ text: bound(text, MAX_OUTPUT_CHARS) })

/**
 * Reject non-object argument maps.
 * @param {unknown} args - model arguments.
 * @returns {Record<string, unknown>} the map.
 */
function argsOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
  return args
}

/**
 * A bounded source reader over a live session's log.
 * @param {any} session - live session.
 * @returns {(sessionId: string, fromSeq: number, toSeq: number) => string} reader.
 */
function sourceReaderFor(session) {
  return (sessionId, fromSeq, toSeq) => {
    if (!session || String(session.id) !== String(sessionId) || typeof session.eventAt !== 'function') return ''
    const lines = []
    for (let seq = Math.max(0, fromSeq); seq <= toSeq; seq += 1) {
      const event = session.eventAt(seq)
      if (event === undefined || event === null) continue
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        const text = (event.data?.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
        if (text !== '') lines.push(`${event.type}: ${bound(text, 400)}`)
      } else if (event.type === 'tool/call') {
        lines.push(`tool call: ${bound(event.data?.name ?? 'tool', 80)}(${bound(event.data?.arguments ?? '', 200)})`)
      }
      if (lines.length >= 200) break
    }
    return lines.join('\n')
  }
}

/**
 * Create tiered-memory tool definitions.
 * @param {object} input - runtime seams.
 * @param {(exec: any) => Promise<import('./store.js').Store>} input.resolveStore
 * @param {() => object} input.config - live settings.
 * @param {(session: any) => number} [input.sessionSeq] - current log length for stale sources.
 * @returns {Array<object>} registry-ready definitions.
 */
export function createTieredTools({ resolveStore, config, sessionSeq, spaceIdOf, sessionSeenOf }) {
  const sessionSeen = (store) => typeof sessionSeenOf === 'function' ? sessionSeenOf(store) : {}
  const space = (exec) => typeof spaceIdOf === 'function' ? spaceIdOf(exec?.agent?.session) : undefined
  const visibleNodes = (store, sessionId, exec) => store.nodesForSession(sessionId, space(exec))
  /**
   * Resolve a node by id ONLY when it is visible in this session's space.
   * By-id tools used to call store.getNode directly, letting an agent in one
   * session read or mutate another session's node just by knowing its id.
   * `override:true` is the deliberate escape hatch (already budgeted by the
   * gate for recall); pass it through so cross-session curation stays possible.
   */
  const visibleNode = (store, id, exec, allowOverride = false) => {
    const node = store.getNode(id)
    if (node === undefined) return undefined
    if (allowOverride === true) return node
    const sessionId = exec?.agent?.session?.id ?? ''
    const spaceId = space(exec)
    return store.nodesForSession(sessionId, spaceId).some(candidate => candidate.id === id) ? node : undefined
  }

  const index = {
    name: 'memory_index',
    description: 'Print the tiered memory index for this session: one bounded line per node with its '
      + 'importance bucket (0-3), before any body is loaded. Use memory_recall to load a node.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT,
    async execute(_args, exec) {
      const store = await resolveStore(exec)
      const sessionId = exec?.agent?.session?.id ?? ''
      const settings = config()
      const built = buildIndex({
        sessionId,
        nodes: visibleNodes(store, sessionId, exec),
        maxTokens: settings.injectIndexMaxTokens,
        maxNodes: settings.indexMaxNodes,
        config: settings,
        externalMaxNodes: settings.indexExternalMaxNodes,
        externalMaxRatio: settings.indexExternalMaxRatio,
      })
      return output(built.text === '' ? renderEmptyIndexText(sessionId) : built.text)
    },
  }

  const search = {
    name: 'memory_search',
    description: 'Search memory metadata (title, abstract, tags) by keyword. Returns ranked node ids and '
      + 'importance values without loading bodies. No embeddings and no model call.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords to look for.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags that must preferably match.' },
        limit: { type: 'number', description: 'Maximum results; defaults to the configured search limit.' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      const sessionId = exec?.agent?.session?.id ?? ''
      const settings = config()
      const results = searchNodes({
        nodes: visibleNodes(store, sessionId, exec),
        query: typeof args.query === 'string' ? args.query : '',
        tags: Array.isArray(args.tags) ? args.tags.filter(tag => typeof tag === 'string') : [],
        limit: Number.isFinite(args.limit) ? args.limit : settings.searchLimit,
      })
      if (results.length === 0) return output('No memory nodes matched those keywords.')
      const lines = results.map(node =>
        indexLine(node) + (Number.isFinite(node.score) ? ` score=${node.score}` : ''))
      return output(lines.join('\n'))
    },
  }

  const recall = {
    name: 'memory_recall',
    description: 'Load one memory node. State your desire bucket (0..3) for the lookup; the node importance '
      + 'bucket is shown before its body. depth value|abstract|body|source; source reads the raw log range '
      + 'when available. Only nodes in this step\'s focus set are addressable; pass override:true with a '
      + 'reason to load a node outside it (spends a limited override budget). Set extend:true when a recall is blocked by the recall/body budget and this node leads to high-value unvisited neighbours; extensions are explicit and hard-capped. Activate re-activates an archived node.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Node id, for example "n00007".' },
        desire: { type: 'number', enum: [0, 1, 2, 3], description: 'Lookup desire bucket 0..3. Defaults to 3.' },
        depth: { type: 'string', enum: ['value', 'abstract', 'body', 'source'], description: 'Detail level; defaults to body.' },
        activate: { type: 'boolean', description: 'Re-activate an archived node into the short tier.' },
        override: { type: 'boolean', description: 'Load an id outside the focus set; spends the override budget.' },
        extend: { type: 'boolean', description: 'Request a bounded budget extension when this node has high-value unvisited neighbours. Disabled by default; limited to extensionMaxPerStep per step.' },
        reason: { type: 'string', description: 'Required explanation when override is true; recorded in memory_trace logs.' },
        step: { type: 'number', description: 'Current step number, used by the frequency guard.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      if (typeof args.id !== 'string' || args.id === '') throw new Error('`id` must be a node id')
      const node = visibleNode(store, args.id, exec, args.override === true)
      if (node === undefined) return output(`unknown or out-of-scope node ${args.id}; nothing loaded`)
      const settings = config()
      let current = node
      if (typeof store.hydrateNode === 'function') current = await store.hydrateNode(args.id) ?? node
      if (args.override === true) {
        await store.recordTraceFailure({
          mode: 'override', id: args.id, reason: typeof args.reason === 'string' ? args.reason : 'no reason given',
        })
      }
      // The gate archives by setting the TIER, leaving state='active'. Accept
      // either marker so reactivation actually works for gate-archived nodes.
      if (args.activate === true && (current.tier === 'archived' || current.state === 'archived')) {
        current = await store.setNodeState(current.id, 'active') ?? current
        current = await store.setNodeTier(current.id, 'short') ?? current
      }
      const touched = await store.touchNode(current.id)
      const all = store.listNodes()
      const value = effectiveImportance(touched ?? current, all, Date.now(), settings)
      // touchNode rewrites the stored node, restoring the archived-body marker.
      // Re-hydrate for display: an activated node is already short (no-op), while
      // a still-archived node reads its real body back from the archive file.
      let display = touched ?? current
      if (typeof store.hydrateNode === 'function') display = await store.hydrateNode(current.id) ?? display
      const text = renderRecall({
        node: display,
        value,
        depth: ['value', 'abstract', 'body', 'source'].includes(args.depth) ? args.depth : 'body',
        recallMaxChars: settings.recallMaxChars,
        sourceMaxChars: settings.sourceMaxChars,
        chainDepth: settings.chainDepth,
        readSource: sourceReaderFor(exec?.agent?.session),
      })
      return output(text)
    },
  }

  const rate = {
    name: 'memory_rate',
    description: 'Raise a memory node\'s importance bucket (0-3). The score can only go up — a mechanical '
      + 'floor already prevents it drifting down. A high bucket preserves an orphan from cleanup and demotion.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Node id.' },
        importance: { type: 'number', enum: [0, 1, 2, 3], description: 'Importance bucket 0-3. Lower than current is ignored.' },
      },
      required: ['id', 'importance'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      const node = visibleNode(store, args.id, exec)
      if (node === undefined) throw new Error(`unknown or out-of-scope node ${args.id}`)
      const requested = bucketOf(args.importance, 0)
      const current = bucketOf(node.importance, 0)
      if (requested <= current) {
        return output(`${node.id} stays at bucket ${current}; memory_rate can only raise importance.`)
      }
      const updated = await store.putNode({ ...node, importance: requested })
      return output(`Raised ${node.id} to importance bucket ${requested}/3 (state ${updated.state}).`)
    },
  }

  const pin = {
    name: 'memory_pin',
    description: 'Pin or unpin a node. Pinned nodes rank first at equal importance and are never demoted or archived; '
      + 'they can still be crowded out of a budgeted index by higher-importance nodes.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Node id.' },
        pinned: { type: 'boolean', description: 'True to pin, false to unpin.' },
      },
      required: ['id', 'pinned'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      const node = visibleNode(store, args.id, exec)
      if (node === undefined) throw new Error(`unknown or out-of-scope node ${args.id}`)
      await store.putNode({ ...node, pinned: args.pinned === true })
      return output(`${node.id} ${args.pinned === true ? 'pinned' : 'unpinned'}.`)
    },
  }

  const link = {
    name: 'memory_link',
    description: 'Add a link between memory nodes so the chain can be traced later: parent, child, related, '
      + 'supersedes, prev, or next.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source node id.' },
        to: { type: 'string', description: 'Target node id.' },
        relation: { type: 'string', enum: [...LINK_RELATIONS], description: 'Link relation.' },
      },
      required: ['from', 'to', 'relation'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      if (!LINK_RELATIONS.has(args.relation)) throw new Error('unknown relation')
      const from = visibleNode(store, args.from, exec)
      const to = visibleNode(store, args.to, exec)
      if (from === undefined || to === undefined) throw new Error('both link endpoints must exist and be in scope')
      const links = { ...(from.links ?? {}) }
      const current = links[args.relation]
      if (Array.isArray(current)) links[args.relation] = [...new Set([...current, args.to])]
      else if (typeof current === 'string' && current !== args.to) links[args.relation] = [current, args.to]
      else links[args.relation] = args.to
      await store.putNode({ ...from, links })
      // Keep prev/next reciprocal.
      if (args.relation === 'next' && to.links?.prev !== from.id) {
        await store.putNode({ ...to, links: { ...(to.links ?? {}), prev: from.id } })
      }
      if (args.relation === 'prev' && to.links?.next !== from.id) {
        await store.putNode({ ...to, links: { ...(to.links ?? {}), next: from.id } })
      }
      return output(`Linked ${args.from} -${args.relation}-> ${args.to}.`)
    },
  }

  const write = {
    name: 'memory_write',
    description: 'Write a new fact or topic node directly, with an optional importance value. Useful for '
      + 'durable facts that did not come from a distilled turn.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short headline shown in the index.' },
        body: { type: 'string', description: 'Full memory text.' },
        abstract: { type: 'string', description: 'Optional one-line teaser.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional keywords.' },
        importance: { type: 'number', enum: [0, 1, 2, 3], description: 'Optional importance bucket 0-3; defaults to lowest.' },
        scope: { type: 'string', enum: ['session', 'permanent'], description: 'Session or durable; defaults to permanent.' },
        kind: { type: 'string', enum: ['fact', 'topic'], description: 'Node kind; defaults to fact.' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      if (typeof args.body !== 'string' || args.body.trim() === '') throw new Error('`body` must not be empty')
      const node = await store.addNode({
        kind: NODE_KINDS.has(args.kind) && args.kind !== 'episode' ? args.kind : 'fact',
        scope: args.scope === 'session' ? 'session' : 'permanent',
        sessionId: exec?.agent?.session?.id ?? '',
        spaceId: space(exec),
        tier: 'short',
        title: typeof args.title === 'string' ? args.title : '',
        abstract: typeof args.abstract === 'string' ? args.abstract : '',
        body: args.body,
        tags: Array.isArray(args.tags) ? args.tags.filter(tag => typeof tag === 'string') : [],
        importance: bucketOf(args.importance, 0),
      })
      return output(`Wrote ${node.id} (${node.scope}, value bucket ${node.importance}/3).`)
    },
  }

  const trace = {
    name: 'memory_trace',
    description: 'Trace a chain of memory nodes looking for a target. State desire bucket (0..3) and predicted '
      + 'importance bucket (0..3). Desire maps deterministically to a hop budget: 3→8, 2→4, 1→2, 0→1. '
      + 'Mode chain follows links and gives up when the target looks trivial; mode full scans the store when '
      + 'the target is important enough.',
    parameters: {
      type: 'object',
      properties: {
        desire: { type: 'number', enum: [0, 1, 2, 3], description: 'How strongly you want to find this, bucket 0..3. Defaults to 3.' },
        predictedValue: { type: 'number', enum: [0, 1, 2, 3], description: 'Expected importance bucket 0..3.' },
        query: { type: 'string', description: 'Optional keywords to focus the trace.' },
        startId: { type: 'string', description: 'Optional node id to start from; otherwise search by query.' },
        mode: { type: 'string', enum: ['chain', 'full', 'auto'], description: 'auto chooses full when desire and predicted value are both 3.' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      const settings = config()
      const sessionId = exec?.agent?.session?.id ?? ''
      const nodes = visibleNodes(store, sessionId, exec)
      const desire = bucketOf(args.desire, 3)
      const predictedValue = bucketOf(args.predictedValue, 0)
      const mode = chooseMode({ mode: args.mode, desire, predictedValue, settings })
      const visited = []

      if (mode === 'full') {
        const budget = Number.isFinite(settings.fullScanBudget) ? settings.fullScanBudget : 500
        const targets = nodes.slice(0, budget)
        let found
        for (const node of targets) {
          await store.touchNode(node.id)
          visited.push(node.id)
          if (typeof args.query === 'string' && args.query !== '') {
            const haystack = `${node.title} ${node.abstract} ${(node.tags ?? []).join(' ')}`.toLowerCase()
            if (haystack.includes(args.query.toLowerCase())) { found = node; break }
          }
        }
        if (found) {
          return output(`full scan found ${found.id} after ${visited.length} nodes.\n`
            + renderRecall({ node: found, value: effectiveImportance(found, nodes, Date.now(), settings), depth: 'abstract', recallMaxChars: settings.recallMaxChars, chainDepth: settings.chainDepth }))
        }
        await store.recordTraceFailure({ mode, query: args.query ?? '', desire, predictedValue, steps: visited.length, reason: 'full scan exhausted' })
        await store.bumpMiss(visited)
        return output(`full scan examined ${visited.length} nodes and found no match. Recorded a trace failure.`)
      }

      // chain mode: walk from startId or the best search hit, following links.
      let current = typeof args.startId === 'string' ? store.getNode(args.startId) : undefined
      if (current === undefined && typeof args.query === 'string' && args.query !== '') {
        const hits = searchNodes({ nodes, query: args.query, limit: 1 })
        current = hits[0] ? store.getNode(hits[0].id) : undefined
      }
      if (current === undefined) {
        await store.recordTraceFailure({ mode, query: args.query ?? '', desire, predictedValue, steps: 0, reason: 'no starting node' })
        return output('chain trace found no starting node; recorded a trace failure.')
      }
      let steps = 0
      let found
      const hopBudget = desireToHops(desire)
      while (current !== undefined && steps < hopBudget) {
        await store.touchNode(current.id)
        visited.push(current.id)
        const decision = decideTrace({
          desire,
          nodeImportance: effectiveImportance(current, nodes, Date.now(), settings),
          predictedValue,
          steps,
          settings,
        })
        if (decision.stop) {
          await store.recordTraceFailure({ mode, query: args.query ?? '', desire, predictedValue, steps, reason: decision.reason })
          await store.bumpMiss(visited)
          return output(`trace gave up after ${steps} hops: ${decision.reason}. Visited ${visited.join(', ')}. Recorded a trace failure.`)
        }
        const haystack = `${current.title} ${current.abstract} ${(current.tags ?? []).join(' ')}`.toLowerCase()
        if (typeof args.query === 'string' && args.query !== '' && haystack.includes(args.query.toLowerCase())) {
          found = current
          break
        }
        const nextId = typeof current.links?.next === 'string' ? current.links.next : undefined
        if (nextId === undefined) break
        current = store.getNode(nextId)
        steps += 1
      }
      await store.bumpMiss(visited)
      if (found) {
        return output(`trace found ${found.id} after ${steps} hops.\n`
          + renderRecall({ node: found, value: effectiveImportance(found, nodes, Date.now(), settings), depth: 'abstract', recallMaxChars: settings.recallMaxChars, chainDepth: settings.chainDepth }))
      }
      await store.recordTraceFailure({ mode, query: args.query ?? '', desire, predictedValue, steps, reason: 'chain ended' })
      return output(`trace ended after ${steps} hops without a match. Visited ${visited.join(', ')}.`)
    },
  }

  const giveup = {
    name: 'memory_giveup',
    description: 'Explicitly end a lookup, logging why so unused memory can be reviewed later. Does not delete anything.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why you gave up.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Node ids you examined.' },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argsOf(rawArgs)
      const ids = Array.isArray(args.ids) ? args.ids.filter(id => typeof id === 'string') : []
      await store.recordTraceFailure({ mode: 'manual', reason: typeof args.reason === 'string' ? args.reason : 'manual give-up', ids, steps: ids.length })
      if (ids.length > 0) await store.bumpMiss(ids)
      return output(`Recorded give-up for ${ids.length} node${ids.length === 1 ? '' : 's'}. Nothing was deleted.`)
    },
  }

  const maintain = {
    name: 'memory_maintain',
    description: 'Read-only local inspection of the memory graph: orphaned nodes, dangling links, broken '
      + 'chains, cycles, stale sources, and prune candidates. No model call, no writes. Clearing memory is a '
      + 'separate manual action (memory_forget).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      argsOf(rawArgs)
      const settings = config()
      const report = analyze({
        nodes: store.listNodes(),
        orphanMinAgeMs: settings.orphanMinAgeMs,
        orphanImportanceThreshold: settings.orphanImportanceThreshold,
        pruneCandidateMissThreshold: settings.pruneCandidateMissThreshold,
        pruneCandidateImportanceMax: settings.pruneCandidateImportanceMax,
        reportLimit: settings.maintenanceReportLimit,
        config: settings,
        sessionSeq: sessionSeq ? (id) => sessionSeq(id, exec?.agent?.session) : undefined,
        sessionSeen: sessionSeen(store),
        sessionGcUnseenMs: settings.sessionGcUnseenMs,
      })
      return output(renderMaintenanceReport(report))
    },
  }

  return [index, search, recall, rate, pin, link, write, trace, giveup, maintain]
}
