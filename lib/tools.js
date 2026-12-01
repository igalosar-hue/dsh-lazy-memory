/**
 * Model-facing tools.
 *
 * Definitions are plain objects (the registry consumes the shape, not the
 * `defineTool` helper), so the bundle stays import-free. Each tool returns a
 * single bounded `text` value; nothing here can grow without a budget.
 * @module dsh-lazy-memory/lib/tools
 */

import { bound, estimateTokens } from './util.js'
import { buildPayload } from './payload.js'

/** Shared canonical output contract: one bounded model-facing text. */
const OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  /**
   * Render the canonical value for the model.
   * @param {unknown} _args - accepted arguments (unused).
   * @param {{text?: string}} value - validated canonical value.
   * @returns {Array<{type: 'text', text: string}>} message content.
   */
  render(_args, value) {
    return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '(no result)' }]
  },
}

/** Longest model-facing text one tool result may carry. */
const MAX_OUTPUT_CHARS = 3000

/**
 * Wrap a value as the tool's canonical output.
 * @param {string} text - model-facing text.
 * @returns {{text: string}} the canonical value.
 */
function output(text) {
  return { text: bound(text, MAX_OUTPUT_CHARS) }
}

/**
 * Reject anything that is not an object argument map.
 * @param {unknown} args - model-supplied arguments.
 * @returns {Record<string, unknown>} the argument map.
 */
function argumentsOf(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('arguments must be an object')
  }
  return args
}

/**
 * Format one stored block for a listing.
 * @param {any} block - stored block.
 * @param {string} [sessionId] - calling session, used to flag foreign blocks.
 * @returns {string} one line.
 */
function blockLine(block, sessionId) {
  const turn = Number.isFinite(block.turn) && block.turn > 0 ? ` turn ${block.turn}` : ''
  const foreign = typeof sessionId === 'string' && sessionId !== '' && block.sessionId !== sessionId
    ? ' · other session'
    : ''
  return `${block.id} [${block.state}]${turn} · ${block.tokens}t${foreign} · ${firstLine(block.text)}`
}

/**
 * Resolve a block only when the calling session may act on it.
 *
 * The block tools resolved ids with a bare `store.getBlock`, so another
 * session's block text could be promoted into PERMANENT memory (rendered in
 * every later session) or deleted outright. Reads stay open by design, but a
 * write needs the block to belong to the caller.
 * @param {any} store - the store.
 * @param {string} id - block id.
 * @param {any} exec - tool execution context.
 * @returns {any} the block, or undefined when absent or out of scope.
 */
function visibleBlock(store, id, exec) {
  const block = store.getBlock(id)
  if (block === undefined) return undefined
  const sessionId = exec?.agent?.session?.id
  // No calling session (a maintenance context) may act on any block.
  if (typeof sessionId !== 'string' || sessionId === '') return block
  return block.sessionId === sessionId ? block : undefined
}

/**
 * Plural form for a counted noun.
 * @param {number} count - item count.
 * @param {string} singular - singular noun.
 * @returns {string} `1 block` or `2 blocks`.
 */
function plural(count, singular) {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

/**
 * First non-empty line of a text, bounded.
 * @param {string} text - source text.
 * @returns {string} the compact one-line preview.
 */
function firstLine(text) {
  const line = String(text ?? '').split('\n').map(part => part.trim()).find(part => part !== '') ?? ''
  return bound(line.replace(/^[*-]\s*/, ''), 110)
}

/**
 * Render the human- and model-facing status report.
 * @param {{store: import('./store.js').Store, settings: object, sessionId?: string}} input
 *   store, validated config, and the calling session when there is one.
 * @returns {string} the status text.
 */
/**
 * True when an event is a lazy-memory snapshot message in the live surface.
 * @param {any} event - session log event.
 * @returns {boolean} whether it should be counted.
 */
function isSnapshotEvent(event) {
  if (event?.type !== 'user/message') return false
  const source = event?.data?.message?.source ?? event?.data?.source
  return source?.kind === 'lazy-memory' && (source?.form === undefined || source.form === 'snapshot')
}

/**
 * Count lazy-memory snapshot messages still retained in a live session's
 * surface. This is the number of injected index/snapshot updates that have not
 * yet been shadowed by compaction — the messages the model re-pays every step.
 * Read-only and bounded: it never reconstructs message text. Returns -1 when
 * the session exposes no readable surface, so callers can hide the line.
 * @param {any} session - live session.
 * @returns {number} retained snapshot count, or -1 when unknown.
 */
export function retainedSnapshotCount(session) {
  if (session === undefined || session === null) return -1
  // Preferred: the agent-loop's own flattened snapshot of live events.
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents()
    if (Array.isArray(events)) return events.filter(isSnapshotEvent).length
  }
  // Fallback: walk the surface node list and resolve each event by sequence.
  const nodes = session.surface?.nodes
  if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
    let count = 0
    for (const node of nodes) {
      const seq = typeof node === 'number' ? node : node?.seq
      if (!Number.isSafeInteger(seq)) continue
      if (isSnapshotEvent(session.eventAt(seq))) count += 1
    }
    return count
  }
  return -1
}

/**
 * Render the human-facing status text.
 * @param {object} input - render inputs.
 */
export function renderStatusText({ store, settings, sessionId, session }) {
  const summary = store.status()
  const scope = typeof sessionId === 'string' ? sessionId : ''
  // Report what the next step will really inject, not the whole profile's set.
  const injected = scope === ''
    ? undefined
    : buildPayload({
      sessionId: scope,
      blocks: store.listBlocks().filter(block => block.sessionId === scope),
      memories: store.listMemories(),
      maxBlocks: settings.maxActiveBlocks,
      maxBlockTokens: settings.injectMaxTokens,
      maxMemoryTokens: settings.memoryMaxTokens,
    })
  const cost = injected === undefined ? summary.tokens : injected.tokens
  const costScope = injected === undefined ? 'every session' : 'this session'
  const last = summary.lastError !== ''
    ? `Last distillation error: ${summary.lastError}`
    : summary.lastOutcome !== ''
      ? `Last distillation: skipped — ${summary.lastOutcome}`
      : 'Last distillation: ok'
  const lines = [
    `Storage: ${summary.backend}`,
    ...(summary.note === '' ? [] : [`Storage note: ${summary.note}`]),
    ...(Number.isFinite(summary.archivedBodies) && summary.archiveFile
      ? [`Archive bodies: ${summary.archivedBodies} in ${summary.archiveFile}`]
      : []),
    ...(() => {
      const retained = retainedSnapshotCount(session)
      return retained < 0 ? [] : [`Retained memory snapshots: ${retained} (not yet shadowed by compaction)`]
    })(),
    `Blocks: ${summary.blocks} total (${summary.activeBlocks} swapped in, ${summary.parkedBlocks} parked, `
    + `${summary.promotedBlocks} promoted)`,
    `Permanent memories: ${summary.memories} total, ${summary.activeMemories} active`,
    `Active context cost (${costScope}): ~${cost} tokens, budgets ${settings.injectMaxTokens} block / `
    + `${settings.memoryMaxTokens} memory`,
    `Distillation: ${settings.distillOnTurnEnd ? 'on turn end' : 'manual only'}, `
    + `${settings.provider && settings.model ? `${settings.provider}/${settings.model}` : 'following the session route'}`,
    last,
    'States: swapped in = rendered into the next step; parked = kept but not rendered; '
    + 'promoted = copied into permanent memory.',
  ]
  const blocks = store.listBlocks()
  if (blocks.length === 0) {
    lines.push('', `No blocks stored: one appears after a turn ends if it is at least ${settings.minTurnChars} chars.`)
  } else {
    lines.push('', 'Recent blocks (newest first):')
    for (const block of blocks.slice(0, 10)) lines.push(blockLine(block, scope))
    if (blocks.length > 10) lines.push(`… ${blocks.length - 10} older ${blocks.length - 10 === 1 ? 'block' : 'blocks'} not shown`)
  }
  const memories = store.listMemories()
  if (memories.length > 0) {
    lines.push('', 'Permanent memory:')
    for (const memory of memories.slice(0, 10)) {
      lines.push(`${memory.id} [${memory.state}] · ${firstLine(memory.text)}`)
    }
    if (memories.length > 10) lines.push(`… ${memories.length - 10} older memory records not shown`)
  }
  return lines.join('\n')
}

/**
 * Create the plugin's tool definitions.
 * @param {object} input - plugin runtime.
 * @param {(exec: any) => Promise<import('./store.js').Store>} input.resolveStore
 *   resolves the store of the calling session (home or work folder).
 * @param {{distillNow: (request: {agent: any, turn?: number, signal?: AbortSignal}) => Promise<{block: any, reused: boolean}>}} input.runtime
 *   distillation entry point.
 * @param {() => object} input.config - current validated config.
 * @returns {Array<object>} registry-ready tool definitions.
 */
export function createToolDefinitions({ resolveStore, runtime, config }) {
  const status = {
    name: 'memory_status',
    description: 'Report distilled-memory state for this profile: block and permanent-memory counts, '
      + 'recent blocks with their swap state, the active token budget in use, and the last distillation error.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT,
    async execute(_args, exec) {
      const store = await resolveStore(exec)
      return output(renderStatusText({
        store,
        settings: config(),
        sessionId: exec?.agent?.session?.id,
        session: exec?.agent?.session,
      }))
    },
  }

  const swap = {
    name: 'memory_swap',
    description: 'Swap distilled blocks in or out of the model context. An active block is rendered into the '
      + 'next step; a parked block is kept but not rendered. Changes take effect on the next step and never rewrite history.',
    parameters: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Block ids to change, for example ["b00003"].',
        },
        all: {
          type: 'boolean',
          description: 'Change every block of the calling session instead of naming ids.',
        },
        state: {
          type: 'string',
          enum: ['active', 'parked'],
          description: 'Target state: `active` swaps in, `parked` swaps out.',
        },
      },
      required: ['state'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argumentsOf(rawArgs)
      const state = args.state
      if (state !== 'active' && state !== 'parked') throw new Error('`state` must be "active" or "parked"')
      let targets = []
      if (Array.isArray(args.ids) && args.ids.length > 0) {
        // Resolve each id through the visibility guard: `all: true` already
        // filtered by session, but an explicit id list did not, so one session
        // could swap another session's blocks.
        const requested = args.ids.filter(id => typeof id === 'string')
        if (requested.length === 0) throw new Error('`ids` must contain block id strings')
        targets = requested.filter(id => visibleBlock(store, id, exec) !== undefined)
        if (targets.length === 0) throw new Error('no supplied block id belongs to this session')
      } else if (args.all === true) {
        const sessionId = exec?.agent?.session?.id
        targets = store.listBlocks()
          .filter(block => typeof sessionId !== 'string' || block.sessionId === sessionId)
          .map(block => block.id)
      } else {
        throw new Error('pass `ids`, or `all: true` with a calling session')
      }
      const before = new Map()
      for (const id of targets) before.set(id, store.getBlock(id))
      const changed = []
      const missing = []
      for (const id of targets) {
        const updated = await store.setBlockState(id, state)
        if (updated === undefined) missing.push(id)
        else changed.push(id)
      }
      const duplicated = []
      if (state === 'active') {
        for (const id of changed) {
          if (before.get(id)?.state !== 'promoted') continue
          const memoryId = before.get(id)?.memoryId !== '' && before.get(id)?.memoryId !== undefined
            ? before.get(id).memoryId
            : store.findMemoryBySource(id)?.id
          if (typeof memoryId === 'string' && memoryId !== '') {
            duplicated.push(`${id} is already in permanent memory as ${memoryId}`)
          }
        }
      }
      const lines = []
      lines.push(changed.length === 0
        ? 'No block changed.'
        : `Swapped ${plural(changed.length, 'block')} to ${state}: ${changed.join(', ')}`)
      if (missing.length > 0) lines.push(`Unknown block id${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`)
      if (duplicated.length > 0) {
        lines.push(`Warning: ${duplicated.join('; ')} — the same facts are now rendered twice, `
          + 'once as a block and once as permanent memory.')
      }
      lines.push(changed.length > 0 ? 'The next step renders the new active set.' : 'Use memory_status to list block ids.')
      return output(lines.join('\n'))
    },
  }

  const promote = {
    name: 'memory_promote',
    description: 'Copy a distilled block into durable local memory: the facts then outlive this session and are '
      + 'rendered in every later session\'s context until memory_forget removes them.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Block id to promote, for example "b00003".',
        },
        text: {
          type: 'string',
          description: 'Optional replacement text: the durable facts to keep, instead of the block\'s own text.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argumentsOf(rawArgs)
      if (typeof args.id !== 'string' || args.id === '') throw new Error('`id` must be a block id')
      const block = visibleBlock(store, args.id, exec)
      if (block === undefined) throw new Error(`unknown block id ${args.id}`)
      const text = typeof args.text === 'string' && args.text.trim() !== '' ? args.text : block.text
      if (text.trim() === '') throw new Error('nothing to promote: the block has no text')
      const existing = block.memoryId !== undefined && block.memoryId !== ''
        ? store.getMemory(block.memoryId)
        : store.findMemoryBySource(block.id)
      if (existing !== undefined) {
        return output(
          `Already promoted as ${existing.id} (~${estimateTokens(existing.text)} tokens); nothing changed.\n`
          + 'Promoting again would duplicate those facts in the context.',
        )
      }
      const memory = await store.addMemory({ text, sourceBlock: block.id })
      await store.setBlockState(block.id, 'promoted', { memoryId: memory.id })
      return output(
        `Promoted ${block.id} to permanent memory ${memory.id} (~${estimateTokens(memory.text)} tokens).\n`
        + 'It is now rendered in every session until memory_forget removes it.',
      )
    },
  }

  const forget = {
    name: 'memory_forget',
    description: 'Delete one stored block or one permanent memory. Deleting a block also empties its slot in the '
      + 'active context; deleting a memory removes it from every later session.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Record id, for example "b00003" or "m00001".' },
        kind: {
          type: 'string',
          enum: ['block', 'memory'],
          description: 'Which record family `id` names.',
        },
      },
      required: ['id', 'kind'],
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const store = await resolveStore(exec)
      const args = argumentsOf(rawArgs)
      if (typeof args.id !== 'string' || args.id === '') throw new Error('`id` must be a record id')
      if (args.kind === 'block') {
        // Deleting is a write: require the block to belong to the caller.
        if (visibleBlock(store, args.id, exec) === undefined) {
          return output(`Unknown block ${args.id}; nothing deleted.`)
        }
        const existed = await store.deleteBlock(args.id)
        return output(existed ? `Deleted block ${args.id}.` : `Unknown block ${args.id}; nothing deleted.`)
      }
      if (args.kind === 'memory') {
        const existed = await store.deleteMemory(args.id)
        return output(existed ? `Deleted permanent memory ${args.id}.` : `Unknown memory ${args.id}; nothing deleted.`)
      }
      throw new Error('`kind` must be "block" or "memory"')
    },
  }

  const distillNow = {
    name: 'memory_distill',
    description: 'Distill a turn of this session immediately instead of waiting for turn end. Useful after a long '
      + 'turn, or to retry a turn whose automatic distillation failed.',
    parameters: {
      type: 'object',
      properties: {
        turn: {
          type: 'number',
          description: 'Turn number to distill; defaults to the latest completed turn.',
        },
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    async execute(rawArgs, exec) {
      const args = argumentsOf(rawArgs)
      const agent = exec?.agent
      if (agent === undefined || agent === null) throw new Error('memory_distill needs a calling agent session')
      const turn = Number.isSafeInteger(args.turn) ? args.turn : undefined
      const result = await runtime.distillNow({ agent, turn, signal: exec?.signal })
      const block = result.block
      // A delegated turn below `delegatedMinImportance` yields `{ignored, text}`
      // with no block fields. Reading `block.state` then rendered "Distilled
      // undefined from turn undefined ... State: undefined", so branch on the
      // marker first and state the reason.
      if (block?.ignored !== undefined) {
        const reason = typeof block.ignored === 'string' && block.ignored !== ''
          ? block.ignored
          : 'the turn produced nothing worth storing'
        return output(`Nothing stored: ${reason}.`)
      }
      if (block?.id === undefined) return output('Nothing stored: the turn produced no block.')
      const effect = block.state === 'active'
        ? 'It is rendered from the next step.'
        : block.state === 'parked'
          ? 'It is parked, so it is not rendered; activate it with memory_swap.'
          : 'It is promoted, so permanent memory is rendered instead.'
      // Render only fields that are actually present, so a block without token
      // or window metadata cannot print "undefined" or "NaN" at the model.
      const tokens = Number.isFinite(block.tokens) ? `~${block.tokens} tokens` : 'unknown size'
      const entries = Number.isFinite(block.toSeq) && Number.isFinite(block.fromSeq)
        ? ` over ${Math.max(0, block.toSeq - block.fromSeq + 1)} log entries`
        : ''
      const turnText = Number.isFinite(block.turn) ? ` from turn ${block.turn}` : ''
      return output(
        `${result.reused ? 'Distillation already stored' : 'Distilled'} ${block.id}${turnText}: `
        + `${tokens}${entries}.\n`
        + `State: ${block.state ?? 'unknown'}. ${effect}`,
      )
    },
  }

  return [status, swap, promote, forget, distillNow]
}
