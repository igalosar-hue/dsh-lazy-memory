/**
 * Durable plugin store over the host storage service.
 *
 * The storage hub's `kv` facet is used directly (unit `lazy_memory`) instead
 * of the domain form, because the domain form validates records with zod and
 * this bundle intentionally imports nothing. Validation therefore happens here,
 * at the durable boundary: a stored record that does not match the expected
 * shape is logged and skipped rather than failing the whole unit.
 * @module dsh-lazy-memory/lib/store
 */

import { estimateTokens, isPlainObject, maxIdSuffix } from './util.js'
import { importanceFromText } from './distill-rules.js'
import {
  NODE_SCHEMA_VERSION, formatNodeId, normalizeNode, deriveMetadata, bucketFromLegacy,
  visibleInSpace, USAGE_FALLBACK_KEY, withUsageBump,
} from './nodes.js'
/** Backend unit descriptor for this plugin's records. The name must match the
 * host's `UNIT_NAME_RE` (`/^[a-z][a-z0-9_]*$/`), so no hyphen. The physical
 * version stays 1; the logical node schema is tracked in `global.schemaVersion`
 * so home and workspace units migrate through identical code. */
export const UNIT = Object.freeze({
  name: 'lazy_memory',
  version: 1,
  tables: ['blocks', 'memories', 'nodes', 'trace_failures'],
  hasGlobal: true,
  layout: 'single',
})

/** Table name that carried trace failures before the descriptor was validated. */
export const LEGACY_TRACE_TABLE = 'traceFailures'

/**
 * Mark a failure as a misconfiguration rather than a transient fault, so the
 * plugin fails its row loudly instead of standing inert with a log line nobody
 * reads.
 * @param {string} message - what is wrong.
 * @returns {Error} the marked error.
 */
function configError(message) {
  const error = new Error(message)
  error.code = 'LAZY_MEMORY_CONFIG'
  return error
}

/** Longest accepted stored block text. */
const MAX_BLOCK_TEXT = 12000
/** Longest accepted stored memory text. */
const MAX_MEMORY_TEXT = 4000

/** Block states that may be stored. */
const BLOCK_STATES = new Set(['active', 'parked', 'promoted'])
/** Memory states that may be stored. */
const MEMORY_STATES = new Set(['active', 'parked'])

/**
 * Validate one stored block.
 * @param {unknown} raw - stored record.
 * @param {string} key - record key on the medium.
 * @returns {any} the normalized block, or undefined when invalid.
 */
export function normalizeBlock(raw, key) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.text !== 'string' || raw.text.trim() === '') return undefined
  if (raw.text.length > MAX_BLOCK_TEXT) return undefined
  if (typeof raw.state !== 'string' || !BLOCK_STATES.has(raw.state)) return undefined
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : key
  if (typeof id !== 'string' || id === '') return undefined
  return {
    id,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    turn: Number.isSafeInteger(raw.turn) ? raw.turn : 0,
    fromSeq: Number.isSafeInteger(raw.fromSeq) ? raw.fromSeq : -1,
    toSeq: Number.isSafeInteger(raw.toSeq) ? raw.toSeq : -1,
    text: raw.text.trim(),
    tokens: Number.isFinite(raw.tokens) ? raw.tokens : estimateTokens(raw.text),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    state: raw.state,
    provider: typeof raw.provider === 'string' ? raw.provider : '',
    model: typeof raw.model === 'string' ? raw.model : '',
  }
}

/**
 * Validate one stored permanent memory.
 * @param {unknown} raw - stored record.
 * @param {string} key - record key on the medium.
 * @returns {any} the normalized memory, or undefined when invalid.
 */
export function normalizeMemory(raw, key) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.text !== 'string' || raw.text.trim() === '') return undefined
  if (raw.text.length > MAX_MEMORY_TEXT) return undefined
  if (typeof raw.state !== 'string' || !MEMORY_STATES.has(raw.state)) return undefined
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : key
  if (typeof id !== 'string' || id === '') return undefined
  return {
    id,
    text: raw.text.trim(),
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
    state: raw.state,
    sourceBlock: typeof raw.sourceBlock === 'string' ? raw.sourceBlock : '',
  }
}

/** The plugin's durable store: in-memory maps mirrored onto one unit. */
export class Store {
  /**
   * @param {any} unit - opened unit (host storage unit or folder unit).
   * @param {{label: string}} options - where the unit lives, for status output.
   * @param {(message: string) => void} [warn] - diagnostic sink.
   */
  constructor(unit, options, warn) {
    this.unit = unit
    this.label = typeof options?.label === 'string' && options.label !== '' ? options.label : 'store'
    this.warn = typeof warn === 'function' ? warn : () => {}
    this.blocks = new Map()
    this.memories = new Map()
    this.nodes = new Map()
    this.traceFailures = []
    this.global = { counter: { block: 0, memory: 0, node: 0 } }
    this.lastError = ''
    /** Last skipped/refused automatic distillation, surfaced by status. */
    this.lastOutcome = ''
    /** Fallback notice from the resolver, surfaced by status. */
    this.note = ''
    this.closed = false
  }

  /**
   * Resolve a backend, open the unit, and load every valid record.
   * @param {any} ctx - plugin context carrying `storage`.
   * @param {{storageBackend?: string}} config - validated plugin config.
   * @param {(message: string) => void} warn - diagnostic sink.
   * @returns {Promise<Store>} the opened store.
   * @throws when no backend with a kv facet is available.
   */
  static async open(ctx, config, warn) {
    const registry = ctx?.storage?.backend
    const names = typeof registry?.names === 'function' ? registry.names() : []
    const wanted = typeof config?.storageBackend === 'string' ? config.storageBackend.trim() : ''
    const backendName = wanted !== '' && names.includes(wanted)
      ? wanted
      : names.includes('json')
        ? 'json'
        : names[0]
    if (typeof backendName !== 'string' || backendName === '') {
      throw configError('no storage backend is registered')
    }
    const backend = registry.get(backendName)
    if (backend?.kv === undefined || backend.kv === null) {
      throw configError(`storage backend '${backendName}' has no kv facet`)
    }
    // A descriptor the backend rejects is OUR bug, not a transient medium
    // fault: surface it as a config error so the row fails visibly instead of
    // standing active with no tools and no commands registered.
    let unit
    try {
      unit = await backend.kv.open(UNIT)
    } catch (error) {
      const code = error?.code ?? ''
      if (code === 'malformed-medium' || code === 'version-mismatch') {
        throw configError(`storage rejected the unit descriptor for '${UNIT.name}': ${error instanceof Error ? error.message : String(error)}`)
      }
      throw error
    }
    return Store.fromUnit(unit, { label: `${backendName} (home, unit ${UNIT.name})` }, warn)
  }

  /**
   * Load an already opened unit, whatever medium backs it.
   * @param {any} unit - opened unit exposing `loadAll` and `close`.
   * @param {{label: string}} options - where the unit lives.
   * @param {(message: string) => void} warn - diagnostic sink.
   * @returns {Promise<Store>} the loaded store.
   */
  static async fromUnit(unit, options, warn) {
    const store = new Store(unit, options, warn)
    try {
      await store.load()
    } catch (error) {
      await unit.close().catch(() => {})
      throw error
    }
    return store
  }

  /** Load and validate the whole unit snapshot. */
  async load() {
    const snapshot = await this.unit.loadAll()
    const tables = isPlainObject(snapshot?.tables) ? snapshot.tables : {}
    for (const [key, raw] of Object.entries(tables.blocks ?? {})) {
      const block = normalizeBlock(raw, key)
      if (block === undefined) {
        this.warn(`ignoring malformed stored block '${key}'`)
        continue
      }
      this.blocks.set(block.id, block)
    }
    for (const [key, raw] of Object.entries(tables.memories ?? {})) {
      const memory = normalizeMemory(raw, key)
      if (memory === undefined) {
        this.warn(`ignoring malformed stored memory '${key}'`)
        continue
      }
      this.memories.set(memory.id, memory)
    }
    const global = snapshot?.global
    if (isPlainObject(global) && isPlainObject(global.counter)) {
      const block = global.counter.block
      const memory = global.counter.memory
      const node = global.counter.node
      this.global.counter = {
        block: Number.isSafeInteger(block) && block >= 0 ? block : 0,
        memory: Number.isSafeInteger(memory) && memory >= 0 ? memory : 0,
        node: Number.isSafeInteger(node) && node >= 0 ? node : 0,
      }
    }
    for (const [key, raw] of Object.entries(tables.nodes ?? {})) {
      const node = normalizeNode(raw, key)
      if (node === undefined) {
        this.warn(`ignoring malformed stored node '${key}'`)
        continue
      }
      this.nodes.set(node.id, node)
    }
    // Read the current table, and the pre-validation name for units written by
    // a build whose descriptor the backend would have rejected anyway.
    const traceTable = Array.isArray(tables.trace_failures)
      ? tables.trace_failures
      : Array.isArray(tables[LEGACY_TRACE_TABLE])
        ? tables[LEGACY_TRACE_TABLE]
        : undefined
    if (Array.isArray(traceTable)) {
      this.traceFailures = traceTable
        .filter(item => isPlainObject(item))
        .slice(-200)
    }
    // Reconcile the id counters against the records that actually loaded. A
    // counter restored only from its own slot is not trustworthy: if that slot
    // is lost or malformed the counter restarts at 0 while the tables still
    // hold `n00001…`, and the next allocation would overwrite a live record.
    this.#seedCounters()
    const schemaVersion = isPlainObject(global) && Number.isSafeInteger(global.schemaVersion)
      ? global.schemaVersion
      : 1
    this.global.schemaVersion = schemaVersion
    if (schemaVersion < NODE_SCHEMA_VERSION) {
      // A v1 store has blocks and memories but no nodes. Materialize nodes from
      // them, then stamp the logical version. The completeness test is "every
      // block has an episode", not "no nodes exist": a migration interrupted
      // half way used to look complete (nodes were non-empty), so the remaining
      // blocks stayed un-migrated forever while the version was stamped 5.
      // `#migrateToNodes` is idempotent per block, so re-running is safe.
      if (this.nodes.size === 0 || this.#sourceRecordsMissingNodes() > 0) await this.#migrateToNodes()
      if (schemaVersion === 2) await this.#migrateImportanceBuckets()
      if (schemaVersion < 4) await this.#migrateTiers()
      if (schemaVersion < 5) await this.#migrateUsage()
      this.global.schemaVersion = NODE_SCHEMA_VERSION
      await this.persistGlobal()
    }
  }

  /**
   * Raise each id counter to the highest suffix present in the loaded records.
   *
   * Counters are persisted in their own slot, so a lost or malformed slot used
   * to leave them at 0 while the tables still held live ids; the next
   * `allocateId` then handed back an id that already existed and the write
   * silently overwrote that record. Seeding from the data makes the counter
   * self-healing and is a no-op for a healthy store.
   * @returns {void}
   */
  #seedCounters() {
    const counter = this.global.counter ?? {}
    counter.block = maxIdSuffix(this.blocks.keys(), counter.block)
    counter.memory = maxIdSuffix(this.memories.keys(), counter.memory)
    counter.node = maxIdSuffix(this.nodes.keys(), counter.node)
    this.global.counter = counter
  }

  /**
   * Count source records that no node represents yet.
   *
   * Used as the migration completeness test: "nodes exist" is not proof that
   * the migration finished, only that it started. Both blocks (episodes) and
   * memories (facts) are checked — a crash during the facts loop used to look
   * complete because every block had an episode, leaving facts un-migrated
   * forever while the version was stamped.
   * @returns {number} source records still needing a node.
   */
  #sourceRecordsMissingNodes() {
    const coveredEpisodes = new Set()
    const coveredFacts = new Set()
    const episodeByKey = new Map()
    for (const node of this.nodes.values()) {
      if (node.kind === 'episode') {
        const source = node.source && typeof node.source === 'object'
          ? node.source
          : { sessionId: node.sessionId, fromSeq: node.fromSeq, toSeq: node.toSeq }
        const key = this.#episodeSourceKey(source.sessionId, source.fromSeq, source.toSeq)
        coveredEpisodes.add(key)
        episodeByKey.set(key, node)
      } else if (node.kind === 'fact') {
        coveredFacts.add(`${node.sourceBlock ?? ''}\u0000${node.body}`)
        if (typeof node.links?.parent === 'string') {
          coveredFacts.add(`${node.links.parent}\u0000${node.body}`)
        }
      }
    }
    // A fact's sourceBlock may still name the legacy block id before the
    // migration rewrites it to the episode id. Accept either spelling.
    const blockToEpisodeId = new Map()
    for (const block of this.blocks.values()) {
      const key = this.#episodeSourceKey(block.sessionId, block.fromSeq, block.toSeq)
      const episode = episodeByKey.get(key)
      if (episode !== undefined) blockToEpisodeId.set(block.id, episode.id)
    }
    let missing = 0
    for (const block of this.blocks.values()) {
      if (!coveredEpisodes.has(this.#episodeSourceKey(
        block.sessionId, block.fromSeq, block.toSeq,
      ))) missing += 1
    }
    for (const memory of this.memories.values()) {
      const source = memory.sourceBlock ?? ''
      const episodeId = blockToEpisodeId.get(source)
      if (!coveredFacts.has(`${source}\u0000${memory.text}`)
        && !coveredFacts.has(`${episodeId}\u0000${memory.text}`)) missing += 1
    }
    return missing
  }

  /**
   * Durable signature of a block for migration coverage. Blocks with an empty
   * sessionId have no `source` on their node (they are orphan episodes), but
   * still need a stable key so a resumed migration does not duplicate them.
   */
  #episodeSourceKey(sessionId, fromSeq, toSeq) {
    return `${sessionId ?? ''}\u0000${fromSeq}\u0000${toSeq}`
  }

  /**
   * v4 adds `tier` and `accessCount`. v3 nodes have a state (`active` or one
   * of the cooler states) but no tier; re-normalizing each raw record through
   * the current node model derives the tier and defaults accessCount to zero.
   * Permanent/session scope and session id are untouched, so nothing becomes
   * invisible after the migration.
   */
  async #migrateTiers() {
    const snapshot = await this.unit.loadAll()
    const rawNodes = snapshot?.tables?.nodes ?? {}
    for (const [key, raw] of Object.entries(rawNodes)) {
      const node = normalizeNode(raw, key)
      if (node === undefined) continue
      const next = { ...node, accessCount: node.accessCount ?? 0 }
      await this.unit.putRecord('nodes', key, next)
      this.nodes.set(key, next)
    }
    if (this.nodes.size > 0) this.warn(`assigned memory tiers to ${this.nodes.size} node(s)`)
  }
  /**
   * v5 adds per-session usage counters. Seed each node's historical scalars
   * into the usage bucket of its author (or the shared fallback), so a node's
   * accumulated popularity is attributed rather than discarded. Scalars stay
   * untouched; the map is bounded by normalizeNode.
   */
  async #migrateUsage() {
    const snapshot = await this.unit.loadAll()
    const rawNodes = snapshot?.tables?.nodes ?? {}
    for (const [key, raw] of Object.entries(rawNodes)) {
      const node = this.nodes.get(key)
      if (node === undefined) continue
      const usageKey = String(node.sessionId || USAGE_FALLBACK_KEY)
      const next = {
        ...node,
        usage: {
          ...(isPlainObject(node.usage) ? node.usage : {}),
          [usageKey]: {
            accessCount: node.accessCount ?? 0,
            missCount: node.missCount ?? 0,
            lastAccessedAt: node.lastAccessedAt ?? 0,
          },
        },
      }
      await this.unit.putRecord('nodes', key, next)
      this.nodes.set(key, normalizeNode(next, key))
    }
    if (this.nodes.size > 0) this.warn(`seeded per-session usage for ${this.nodes.size} node(s)`)
  }
  /**
   * v2 stored importance as a float in [0,1]; v3 uses integer buckets 0..3.
   * Re-read the raw table (not the already-normalized map) so the original
   * float is still available, convert it, and rewrite each node.
   */
  async #migrateImportanceBuckets() {
    const snapshot = await this.unit.loadAll()
    const rawNodes = snapshot?.tables?.nodes ?? {}
    for (const [key, raw] of Object.entries(rawNodes)) {
      const node = this.nodes.get(key)
      if (node === undefined || !isPlainObject(raw)) continue
      const bucket = bucketFromLegacy(raw.importance)
      const next = { ...node, importance: bucket }
      await this.unit.putRecord('nodes', key, next)
      this.nodes.set(key, next)
    }
    this.warn(`converted node importance to 0..3 buckets (${this.nodes.size} nodes)`)
  }

  /**
   * One-time logical migration: turn stored blocks and memories into nodes.
   * Blocks become session-scoped episodes linked oldest→newest; memories become
   * permanent facts linked to the episode they came from when one exists.
   */
  async #migrateToNodes() {
    const episodes = [...this.blocks.values()].sort((a, b) => a.createdAt - b.createdAt)
    // Windows already materialized into an episode, so a re-run after an
    // interrupted migration only creates what is missing. The guard used to be
    // "no nodes at all", which made a half-finished migration permanent: the
    // remaining blocks were never materialized but the version was still
    // stamped. `source` is the durable signature, so this survives a reload.
    const covered = new Set()
    const episodeByKey = new Map()
    for (const node of this.nodes.values()) {
      if (node.kind !== 'episode') continue
      const source = node.source && typeof node.source === 'object'
        ? node.source
        : { sessionId: node.sessionId, fromSeq: node.fromSeq, toSeq: node.toSeq }
      const key = this.#episodeSourceKey(source.sessionId, source.fromSeq, source.toSeq)
      covered.add(key)
      episodeByKey.set(key, node)
    }
    let created = 0
    // Legacy blocks pointed at their memory via `memoryId`, and memories at
    // their block via `sourceBlock`. Neither survives normalization as a link
    // on the block, so map block id -> episode node here and use it when
    // materializing facts.
    const episodeByBlock = new Map()
    for (const block of episodes) {
      const key = this.#episodeSourceKey(block.sessionId, block.fromSeq, block.toSeq)
      let node = episodeByKey.get(key)
      if (node === undefined) {
        covered.add(key)
        created += 1
        const meta = deriveMetadata(block.text)
        node = await this.addNode({
          prefix: 'n',
          kind: 'episode',
          scope: 'session',
          sessionId: block.sessionId,
          turn: block.turn,
          fromSeq: block.fromSeq,
          toSeq: block.toSeq,
          title: meta.title,
          abstract: meta.abstract,
          tags: meta.tags,
          body: block.text,
          importance: importanceFromText(block.text),
          state: block.state === 'parked' ? 'parked' : block.state === 'promoted' ? 'archived' : 'active',
          createdAt: block.createdAt,
          tokens: block.tokens,
          provider: block.provider,
          model: block.model,
          source: typeof block.sessionId === 'string' && block.sessionId !== ''
            ? { sessionId: block.sessionId, fromSeq: block.fromSeq, toSeq: block.toSeq }
            : null,
        })
        episodeByKey.set(key, node)
      }
      episodeByBlock.set(block.id, node)
    }
    const episodesByTurn = [...this.nodes.values()]
      .filter(node => node.kind === 'episode')
      .sort((a, b) => a.createdAt - b.createdAt)
    for (let index = 1; index < episodesByTurn.length; index += 1) {
      const previous = episodesByTurn[index - 1]
      const current = episodesByTurn[index]
      previous.links.next = current.id
      current.links.prev = previous.id
      await this.unit.putRecord('nodes', previous.id, previous)
      await this.unit.putRecord('nodes', current.id, current)
    }
    const factsByKey = new Map()
    for (const node of this.nodes.values()) {
      if (node.kind !== 'fact') continue
      // Fact nodes carry their source in `links.parent` (normalizeNode does not
      // keep sourceBlock), while the legacy memory uses `sourceBlock`. Key by
      // both so a resumed pass recognizes the fact it already created.
      factsByKey.set(`${node.sourceBlock ?? ''}\u0000${node.body}`, node)
      if (typeof node.links?.parent === 'string') {
        factsByKey.set(`${node.links.parent}\u0000${node.body}`, node)
      }
    }
    let factsCreated = 0
    for (const memory of [...this.memories.values()].sort((a, b) => a.createdAt - b.createdAt)) {
      // Idempotence rule: a fact is identified by its source block + body.
      // Body-only dedup collapsed distinct memories that happened to share text.
      const legacyBlock = memory.sourceBlock
      const source = this.nodes.get(legacyBlock) ?? episodeByBlock.get(legacyBlock)
      if (source !== undefined && memory.sourceBlock !== source.id) {
        memory.sourceBlock = source.id
        // Persist the rewritten link: without this, a resumed pass reloads the
        // legacy block id, derives a different fact key, and duplicates the fact.
        await this.unit.putRecord('memories', memory.id, memory)
      }
      const key = `${memory.sourceBlock ?? ''}\u0000${memory.text}`
      if (factsByKey.has(key)) continue
      const meta = deriveMetadata(memory.text)
      const fact = await this.addNode({
        prefix: 'm',
        kind: 'fact',
        scope: 'permanent',
        title: meta.title,
        abstract: meta.abstract,
        tags: meta.tags,
        body: memory.text,
        importance: importanceFromText(memory.text),
        state: memory.state === 'parked' ? 'parked' : 'active',
        createdAt: memory.createdAt,
      })
      factsByKey.set(key, fact)
      factsCreated += 1
      if (source) {
        source.links.child = fact.id
        fact.links.parent = source.id
        await this.unit.putRecord('nodes', source.id, source)
        await this.unit.putRecord('nodes', fact.id, fact)
      }
    }
    if (created > 0 || factsCreated > 0) {
      this.warn(`migrated ${created} of ${episodes.length} blocks and ${factsCreated} facts into tiered nodes`)
    }
  }

  /**
   * Refuse writes after teardown, so a distillation that outlives the plugin
   * fails with a clear message instead of reaching a closed unit.
   * @throws when the store is closed.
   */
  assertOpen() {
    if (this.closed) throw new Error('lazy-memory store is closed')
  }

  /** Whether a stored block/record already covers this session turn. */
  findBlockByTurn(sessionId, turn) {
    for (const block of this.blocks.values()) {
      if (block.sessionId === sessionId && block.turn === turn) return block
    }
    return undefined
  }

  /**
   * Whether an episode node already covers one exact transcript window.
   * Mid-turn and turn-end distillation both call this before scheduling, so a
   * window distilled in-flight is not distilled a second time during the flush.
   * Uses the persisted `source` seq range, not ephemeral in-memory state, so the
   * guard survives a plugin reload.
   * @param {string} sessionId - owning session id.
   * @param {number} fromSeq - first seq of the window.
   * @param {number} toSeq - last seq of the window (inclusive).
   * @returns {any|undefined} the covering node, if any.
   */
  findNodeByWindow(sessionId, fromSeq, toSeq) {
    for (const node of this.nodes.values()) {
      if (node.sessionId !== sessionId || node.kind !== 'episode') continue
      const source = node.source
      if (source !== null && typeof source === 'object'
        && source.sessionId === sessionId
        && source.fromSeq === fromSeq && source.toSeq === toSeq) return node
    }
    return undefined
  }

  /** All blocks, newest first. */
  listBlocks() {
    return [...this.blocks.values()].sort((left, right) => right.createdAt - left.createdAt)
  }

  /** All permanent memories, oldest first. */
  listMemories() {
    return [...this.memories.values()].sort((left, right) => left.createdAt - right.createdAt)
  }

  /** One block by id. */
  getBlock(id) {
    return this.blocks.get(id)
  }

  /** One memory by id. */
  getMemory(id) {
    return this.memories.get(id)
  }

  /**
   * Allocate the next durable id for one kind.
   *
   * Never returns an id that is already present: a counter can still be behind
   * the data (a concurrent writer, a restored backup), and returning a live id
   * would overwrite the existing record. The bounded loop turns that into a
   * skip instead of data loss.
   * @param {'block'|'memory'} kind - counter to advance.
   * @returns {Promise<string>} an unused id.
   */
  async allocateId(kind) {
    this.assertOpen()
    const prefix = kind === 'memory' ? 'm' : 'b'
    const taken = kind === 'memory' ? this.memories : this.blocks
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      this.global.counter[kind] = (this.global.counter[kind] ?? 0) + 1
      const id = `${prefix}${String(this.global.counter[kind]).padStart(5, '0')}`
      if (!taken.has(id)) {
        await this.persistGlobal()
        return id
      }
    }
    throw new Error(`cannot allocate a free ${kind} id after 1000 attempts`)
  }

  /** Persist the global counter slot. */
  async persistGlobal() {
    this.assertOpen()
    await this.unit.setGlobal(this.global)
  }

  /**
   * Store a new block and prune the keep-window.
   * @param {object} input - distilled turn.
   * @param {string} input.sessionId - owning session.
   * @param {number} input.turn - distilled turn.
   * @param {number} input.fromSeq - first covered log seq.
   * @param {number} input.toSeq - last covered log seq.
   * @param {string} input.text - distilled text.
   * @param {string} input.provider - route used.
   * @param {string} input.model - route used.
   * @param {boolean} input.active - whether it enters the context immediately.
   * @param {number} input.keepBlocks - keep-window size.
   * @returns {Promise<any>} the stored block.
   */
  async addBlock(input) {
    const id = await this.allocateId('block')
    const block = {
      id,
      sessionId: input.sessionId,
      turn: input.turn,
      fromSeq: input.fromSeq,
      toSeq: input.toSeq,
      text: input.text.trim().slice(0, MAX_BLOCK_TEXT),
      tokens: estimateTokens(input.text),
      createdAt: Date.now(),
      state: input.active === false ? 'parked' : 'active',
      provider: input.provider ?? '',
      model: input.model ?? '',
      memoryId: '',
    }
    // Write first, then publish to the read model, so a rejected write cannot
    // leave a phantom block that survives until restart.
    await this.unit.putRecord('blocks', id, block)
    this.blocks.set(id, block)
    await this.pruneBlocks(input.keepBlocks)
    return block
  }

  /**
   * Change one block's state, optionally recording extra fields on the same write.
   * @param {string} id - block id.
   * @param {string} state - `active`, `parked`, or `promoted`.
   * @param {Record<string, unknown>} [extra] - fields merged into the record.
   * @returns {Promise<any>} the updated block, or undefined when unknown.
   */
  async setBlockState(id, state, extra) {
    this.assertOpen()
    const block = this.blocks.get(id)
    if (block === undefined) return undefined
    const next = { ...block, ...(extra ?? {}), state }
    await this.unit.putRecord('blocks', id, next)
    this.blocks.set(id, next)
    return next
  }

  /**
   * The memory a block was promoted into, if it still exists.
   * @param {string} blockId - source block id.
   * @returns {any} the memory record, or undefined.
   */
  findMemoryBySource(blockId) {
    for (const memory of this.memories.values()) {
      if (memory.sourceBlock === blockId) return memory
    }
    return undefined
  }

  /**
   * Delete one block.
   * @param {string} id - block id.
   * @returns {Promise<boolean>} whether it existed.
   */
  async deleteBlock(id) {
    this.assertOpen()
    if (!this.blocks.delete(id)) return false
    await this.unit.deleteRecord('blocks', id)
    return true
  }

  /**
   * Store a permanent memory.
   * @param {{text: string, sourceBlock?: string}} input - promoted facts.
   * @returns {Promise<any>} the stored memory.
   */
  async addMemory(input) {
    const id = await this.allocateId('memory')
    const memory = {
      id,
      text: input.text.trim().slice(0, MAX_MEMORY_TEXT),
      createdAt: Date.now(),
      state: 'active',
      sourceBlock: typeof input.sourceBlock === 'string' ? input.sourceBlock : '',
    }
    await this.unit.putRecord('memories', id, memory)
    this.memories.set(id, memory)
    return memory
  }

  /**
   * Change one memory's state.
   * @param {string} id - memory id.
   * @param {string} state - `active` or `parked`.
   * @returns {Promise<any>} the updated memory, or undefined when unknown.
   */
  async setMemoryState(id, state) {
    this.assertOpen()
    const memory = this.memories.get(id)
    if (memory === undefined) return undefined
    const next = { ...memory, state }
    await this.unit.putRecord('memories', id, next)
    this.memories.set(id, next)
    return next
  }

  /**
   * Delete one memory.
   * @param {string} id - memory id.
   * @returns {Promise<boolean>} whether it existed.
   */
  async deleteMemory(id) {
    this.assertOpen()
    if (!this.memories.delete(id)) return false
    await this.unit.deleteRecord('memories', id)
    return true
  }

  /**
   * Allocate the next node id and persist the counter.
   *
   * Skips ids already present for the same reason as {@link allocateId}: a
   * stale counter must not produce an id that would overwrite a live node.
   * @param {string} [prefix] - id prefix.
   * @returns {Promise<string>} an unused node id.
   */
  async allocateNodeId(prefix = 'n') {
    this.assertOpen()
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      this.global.counter.node = (this.global.counter.node ?? 0) + 1
      const id = formatNodeId(prefix, this.global.counter.node)
      if (!this.nodes.has(id)) {
        await this.persistGlobal()
        return id
      }
    }
    throw new Error('cannot allocate a free node id after 1000 attempts')
  }

  /**
   * Store a new node.
   * @param {object} input - node fields (see {@link normalizeNode}).
   * @returns {Promise<any>} the stored node.
   */
  async addNode(input) {
    const id = typeof input.id === 'string' && input.id !== ''
      ? input.id
      : await this.allocateNodeId(input.prefix ?? 'n')
    const node = normalizeNode({
      ...input,
      id,
      createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
      tokens: Number.isFinite(input.tokens) ? input.tokens : estimateTokens(input.body ?? ''),
    }, id)
    if (node === undefined) throw new Error('cannot store a node without a body')
    // Write first, then publish to the read model. Mutating the map before the
    // durable write meant a rejected write (disk full, read-only folder) left a
    // record visible to injection and search until restart, then it vanished.
    await this.unit.putRecord('nodes', id, node)
    this.nodes.set(id, node)
    return node
  }

  /** One node by id. */
  getNode(id) {
    return this.nodes.get(id)
  }

  /** All nodes. */
  listNodes() {
    return [...this.nodes.values()]
  }

  /**
   * Nodes visible to one session: permanent nodes, nodes in the same portable
   * space, and legacy nodes of the same session. `spaceId` is optional; when it
   * is absent the legacy session equality is used, preserving old callers.
   *
   * Delegates to {@link visibleInSpace} so this method and the GUI/GC route
   * cannot disagree about what a session may see — they used to be two
   * independently maintained rules for the same question.
   * @param {string} sessionId - session identity.
   * @param {string} [spaceId] - portable space identity.
   * @returns {any[]} visible nodes.
   */
  nodesForSession(sessionId, spaceId) {
    if (spaceId === undefined) {
      return this.listNodes().filter(node =>
        node.scope === 'permanent'
        || node.sessionId === sessionId
        || (node.spaceId === '' && sessionId === ''))
    }
    return this.listNodes().filter(node => visibleInSpace(node, spaceId, sessionId))
  }

  /** Persist one node after an in-place field change. */
  async putNode(node) {
    this.assertOpen()
    const normalized = normalizeNode(node, node.id)
    if (normalized === undefined) return undefined
    await this.unit.putRecord('nodes', node.id, normalized)
    this.nodes.set(node.id, normalized)
    return normalized
  }

  /**
   * Touch a node's last-access time and increment its monotonic access count,
   * both globally and for the calling session.
   * @param {string} id - node id.
   * @param {number} [at] - access timestamp (kept as second arg for callers).
   * @param {string} [sessionId] - session doing the touch; third arg so existing
   *   `(id, at)` callers keep working unchanged.
   */
  async touchNode(id, at = Date.now(), sessionId = '') {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    return this.putNode(withUsageBump(node, sessionId, { access: true, at }))
  }

  /** Set a node's state, with optional extra fields. */
  async setNodeState(id, state, extra = {}) {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    return this.putNode({ ...node, ...extra, state })
  }

  /**
   * Change one node's storage tier without touching its importance or state.
   * @param {string} id - node id.
   * @param {string} tier - `short`, `long`, or `archived`.
   * @param {Record<string, unknown>} [extra] - fields merged into the record.
   * @returns {Promise<any|undefined>} the updated node, or undefined when unknown.
   */
  async setNodeTier(id, tier, extra = {}) {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    return this.putNode({ ...node, ...extra, tier })
  }

  /** Delete a node. */
  async deleteNode(id) {
    this.assertOpen()
    if (!this.nodes.delete(id)) return false
    await this.unit.deleteRecord('nodes', id)
    return true
  }

  /** Append a bounded trace-failure record. */
  async recordTraceFailure(entry) {
    this.assertOpen()
    const record = { ...entry, at: Number.isFinite(entry?.at) ? entry.at : Date.now() }
    this.traceFailures.push(record)
    if (this.traceFailures.length > 200) this.traceFailures = this.traceFailures.slice(-200)
    await this.unit.putRecord('trace_failures', 'log', this.traceFailures)
    return record
  }

  /** Increment missCount on each named node, globally and per session. */
  async bumpMiss(ids, sessionId = '') {
    for (const id of ids) {
      const node = this.nodes.get(id)
      if (node !== undefined) await this.putNode(withUsageBump(node, sessionId, { miss: true }))
    }
  }

  /**
   * Record a mechanical re-injection signal. Injection is a display event, not
   * a recall: it bumps only `injectCount`. Touching `lastAccessedAt`/`accessCount`
   * here would rewrite the LRU sort key and activation that recall relies on,
   * so an unchanged index would appear to change after every injection and
   * re-inject itself in a loop.
   */
  async bumpInject(ids) {
    for (const id of ids) {
      const node = this.nodes.get(id)
      if (node !== undefined) {
        await this.putNode({ ...node, injectCount: (node.injectCount ?? 0) + 1 })
      }
    }
  }

  /**
   * Keep the store bounded: remove the oldest non-active blocks beyond the
   * keep-window, so parked history cannot grow without limit.
   * @param {number} keep - number of blocks to retain.
   */
  async pruneBlocks(keep) {
    if (!Number.isSafeInteger(keep) || keep <= 0) return
    if (this.blocks.size <= keep) return
    const removable = [...this.blocks.values()]
      .filter(block => block.state !== 'active')
      .sort((left, right) => left.createdAt - right.createdAt)
    let excess = this.blocks.size - keep
    for (const block of removable) {
      if (excess <= 0) break
      await this.deleteBlock(block.id)
      excess -= 1
    }
  }

  /** Compact status used by the status tool and the slash command. */
  status() {
    const blocks = this.listBlocks()
    const memories = this.listMemories()
    const count = (state) => blocks.filter(block => block.state === state).length
    return {
      backend: this.label,
      note: this.note,
      blocks: blocks.length,
      activeBlocks: count('active'),
      parkedBlocks: count('parked'),
      promotedBlocks: count('promoted'),
      memories: memories.length,
      activeMemories: memories.filter(memory => memory.state === 'active').length,
      tokens: blocks.filter(block => block.state === 'active').reduce((sum, block) => sum + block.tokens, 0)
        + memories.filter(memory => memory.state === 'active').reduce((sum, memory) => sum + estimateTokens(memory.text), 0),
      nodes: this.nodes.size,
      activeNodes: [...this.nodes.values()].filter(node => node.tier === 'short').length,
      archivedNodes: [...this.nodes.values()].filter(node => node.tier === 'archived').length,
      longNodes: [...this.nodes.values()].filter(node => node.tier === 'long').length,
      traceFailures: this.traceFailures.length,
      lastError: this.lastError,
      lastOutcome: this.lastOutcome,
    }
  }

  /** Release the storage unit. */
  async close() {
    if (this.closed) return
    this.closed = true
    await this.unit.close()
  }
}
