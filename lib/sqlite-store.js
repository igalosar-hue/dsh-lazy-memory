/**
 * A store implementation backed by one SQLite database plus a detachable
 * archive file.
 *
 * It mirrors the public surface of {@link module:dsh-lazy-memory/lib/store.Store}
 * so the gate, tools, portability helpers, and compaction patch keep working
 * unchanged. Persistence differs: every write is a single prepared statement
 * inside one small transaction (no whole-document rewrite), WAL keeps lookups
 * from blocking writes, and archived bodies live in a separate file that can be
 * ignored or deleted by hand without making the main store unreadable.
 *
 * The store is deliberately NOT loaded lazily: the in-memory Maps are the
 * read model the existing synchronous call sites expect. Startup cost is one
 * bounded scan; the write amplification that motivated this backend is gone.
 * @module dsh-lazy-memory/lib/sqlite-store
 */

import fs from 'node:fs'
import { statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { estimateTokens, isPlainObject, maxIdSuffix } from './util.js'
import {
  NODE_SCHEMA_VERSION, normalizeNode, visibleInSpace, USAGE_FALLBACK_KEY, normalizeUsage,
  withUsageBump,
} from './nodes.js'
import { normalizeBlock, normalizeMemory, LEGACY_TRACE_TABLE } from './store.js'

const require = createRequire(import.meta.url)

/** Body kept in the main database when the real body moved to the archive. */
export const ARCHIVED_BODY_MARKER = '[archived: body stored in the archive file]'
/** Body shown when the archive file is missing. */
const ARCHIVE_MISSING_BODY = '[archived body unavailable: the archive file is missing]'

/** Maximum trace-failure rows retained in memory and on disk. */
const TRACE_LIMIT = 200

/**
 * Load `node:sqlite` lazily so a runtime without it can keep using JSON.
 * @returns {any|undefined} the module, when available.
 */
export function sqliteModule() {
  try {
    return require('node:sqlite')
  } catch {
    return undefined
  }
}

/** Default home storage directory for this plugin's SQLite files. */
export function homeStorageDir() {
  const base = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  // Keep all SQLite files together in their own folder, separate from the
  // host's other storage units. The old top-level lazy_memory.json is legacy.
  return path.join(base, 'storages', 'lazy_memory')
}

/** Stable FTS query: quote every token so user text cannot alter the syntax. */
function ftsQuery(text) {
  const tokens = String(text ?? '').trim().split(/\s+/).filter(Boolean)
  return tokens.map(token => `"${token.replace(/"/g, '""')}"`).join(' AND ')
}

/**
 * The archive file: one row per archived node body. Opened only when an
 * archive write or a hydrate read actually needs it.
 */
class SqliteArchive {
  /**
   * @param {any} db - opened archive database.
   */
  constructor(db) {
    this.db = db
    db.exec('CREATE TABLE IF NOT EXISTS archived_nodes (id TEXT PRIMARY KEY, body TEXT NOT NULL, archived_at INTEGER NOT NULL)')
    this.write = db.prepare('INSERT INTO archived_nodes(id, body, archived_at) VALUES(?,?,?) '
      + 'ON CONFLICT(id) DO UPDATE SET body=excluded.body, archived_at=excluded.archived_at')
    this.read = db.prepare('SELECT body FROM archived_nodes WHERE id=?')
    this.countStmt = db.prepare('SELECT count(*) AS n FROM archived_nodes')
  }

  /** @param {string} id - node id. @param {string} body - full body. @param {number} at - timestamp. */
  put(id, body, at) {
    this.write.run(id, body, Number.isFinite(at) ? at : Date.now())
  }

  /** @param {string} id - node id. @returns {string|undefined} stored body. */
  getBody(id) {
    return this.read.get(id)?.body
  }

  /** @returns {number} number of archived bodies. */
  count() {
    return Number(this.countStmt.get()?.n ?? 0)
  }

  close() {
    this.db.close()
  }
}

/**
 * SQLite-backed store with the same read model as the JSON Store.
 */
export class SqliteStore {
  /**
   * @param {any} db - opened main database.
   * @param {{file: string, archiveFile: string, label: string}} options - locations.
   * @param {(message: string) => void} warn - diagnostic sink.
   */
  constructor(db, options, warn) {
    this.db = db
    this.file = options.file
    this.archiveFile = options.archiveFile
    this.label = options.label
    this.warn = typeof warn === 'function' ? warn : () => {}
    this.blocks = new Map()
    this.memories = new Map()
    this.nodes = new Map()
    this.traceFailures = []
    this.global = { counter: { block: 0, memory: 0, node: 0 }, schemaVersion: NODE_SCHEMA_VERSION }
    this.lastError = ''
    this.lastOutcome = ''
    this.note = ''
    this.closed = false
    this.archive = undefined
    this.unit = this.#makeUnitShim()
  }

  /**
   * Open a file-backed SQLite store, or fail loudly when the runtime lacks
   * `node:sqlite` so the caller can fall back to JSON.
   * @param {{file: string, archiveFile: string, label?: string}} options - locations.
   * @param {(message: string) => void} [warn] - diagnostic sink.
   * @returns {Promise<SqliteStore>} the open store.
   */
  static async openFile({ file, archiveFile, label }, warn) {
    const sqlite = sqliteModule()
    if (sqlite === undefined) throw new Error('node:sqlite is unavailable in this runtime')
    const db = new sqlite.DatabaseSync(file)
    try {
      db.exec('PRAGMA busy_timeout=5000')
      db.exec('PRAGMA journal_mode=WAL')
      db.exec('PRAGMA synchronous=NORMAL')
      db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS blocks (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS nodes ('
        + 'id TEXT PRIMARY KEY, tier TEXT NOT NULL, space_id TEXT NOT NULL, '
        + 'scope TEXT NOT NULL, body TEXT NOT NULL, payload TEXT NOT NULL)')
      db.exec(`CREATE TABLE IF NOT EXISTS trace_failures (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`)
      db.exec('CREATE INDEX IF NOT EXISTS idx_nodes_tier ON nodes(tier, space_id, scope)')
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(id UNINDEXED, title, abstract, body, tags)")
      const store = new SqliteStore(db, {
        file,
        archiveFile,
        label: typeof label === 'string' && label !== '' ? label : `sqlite (home, ${path.basename(file)})`,
      }, warn)
      await store.load()
      return store
    } catch (error) {
      db.close()
      throw error
    }
  }

  /** Read every table into the in-memory read model. */
  async load() {
    const globalRow = this.db.prepare("SELECT value FROM meta WHERE key='global'").get()
    if (globalRow?.value) {
      try {
        const parsed = JSON.parse(globalRow.value)
        if (isPlainObject(parsed)) this.global = {
          ...this.global,
          ...parsed,
          counter: { ...this.global.counter, ...(isPlainObject(parsed.counter) ? parsed.counter : {}) },
        }
      } catch {
        this.warn(`ignoring malformed global record in ${this.file}`)
      }
    }
    // One corrupt payload must not take down the whole store. Mirror the
    // global/trace_failures paths: parse defensively, warn, and skip the row.
    const parseRow = (payload, normalize, label) => {
      try {
        return normalize(JSON.parse(payload), '')
      } catch {
        this.warn(`ignoring malformed stored ${label} in ${this.file}`)
        return undefined
      }
    }
    for (const row of this.db.prepare('SELECT payload FROM blocks').all()) {
      const block = parseRow(row.payload, normalizeBlock, 'block')
      if (block === undefined) continue
      this.blocks.set(block.id, block)
    }
    for (const row of this.db.prepare('SELECT payload FROM memories').all()) {
      const memory = parseRow(row.payload, normalizeMemory, 'memory')
      if (memory === undefined) continue
      this.memories.set(memory.id, memory)
    }
    for (const row of this.db.prepare('SELECT payload FROM nodes').all()) {
      const node = parseRow(row.payload, normalizeNode, 'node')
      if (node === undefined) continue
      // v5: seed legacy scalars into the author's usage bucket when the node
      // carries no usage map yet (same behavior as Store's v4→v5 migration).
      if (Object.keys(node.usage ?? {}).length === 0) {
        const key = String(node.sessionId || USAGE_FALLBACK_KEY)
        node.usage = normalizeUsage({
          [key]: {
            accessCount: node.accessCount ?? 0,
            missCount: node.missCount ?? 0,
            lastAccessedAt: node.lastAccessedAt ?? 0,
          },
        })
      }
      this.nodes.set(node.id, node)
    }
    this.traceFailures = this.db.prepare('SELECT payload FROM trace_failures ORDER BY id DESC LIMIT ?')
      .all(TRACE_LIMIT)
      .map(row => {
        try { return JSON.parse(row.payload) } catch { return undefined }
      })
      .filter(isPlainObject)
      .reverse()
    // Reconcile the id counters against the rows that actually loaded. A
    // counter restored only from its own `meta` row is not trustworthy: if that
    // row is lost or malformed the counter restarts at 0 while the tables still
    // hold `n00001…`, and the next allocation would overwrite a live record.
    this.global.counter.block = maxIdSuffix(this.blocks.keys(), this.global.counter.block)
    this.global.counter.memory = maxIdSuffix(this.memories.keys(), this.global.counter.memory)
    this.global.counter.node = maxIdSuffix(this.nodes.keys(), this.global.counter.node)
    this.global.schemaVersion = NODE_SCHEMA_VERSION
  }

  /** Minimal KvUnit shim so the portability helpers work unchanged. */
  #makeUnitShim() {
    return {
      putRecord: async (table, key, value) => this.#putRaw(table, key, value),
      deleteRecord: async (table, key) => { this.#deleteRaw(table, key) },
      deleteRecords: async (table, keys) => { for (const key of keys) this.#deleteRaw(table, key) },
      setGlobal: async (value) => {
        this.global = isPlainObject(value) ? value : this.global
        await this.persistGlobal()
      },
      loadAll: async () => ({
        tables: {
          blocks: Object.fromEntries(this.blocks),
          memories: Object.fromEntries(this.memories),
          nodes: Object.fromEntries(this.nodes),
          trace_failures: [...this.traceFailures],
          [LEGACY_TRACE_TABLE]: [],
        },
        global: this.global,
      }),
      close: async () => this.close(),
    }
  }

  /** Direct record upsert used by the portability shim. */
  #putRaw(table, key, value) {
    if (this.closed) throw new Error('lazy-memory store is closed')
    if (table === 'nodes') return this.putNode(value)
    if (table === 'blocks') {
      this.db.prepare('INSERT INTO blocks(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
        .run(key, JSON.stringify(value))
      this.blocks.set(key, value)
      return Promise.resolve(value)
    }
    if (table === 'memories') {
      this.db.prepare('INSERT INTO memories(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
        .run(key, JSON.stringify(value))
      this.memories.set(key, value)
      return Promise.resolve(value)
    }
    return Promise.resolve(undefined)
  }

  /** Direct record delete used by the portability shim. */
  #deleteRaw(table, key) {
    if (this.closed) throw new Error('lazy-memory store is closed')
    if (table === 'nodes') {
      this.db.prepare('DELETE FROM nodes WHERE id=?').run(key)
      this.db.prepare('DELETE FROM node_fts WHERE id=?').run(key)
      this.nodes.delete(key)
      return
    }
    if (table === 'blocks') {
      this.db.prepare('DELETE FROM blocks WHERE id=?').run(key)
      this.blocks.delete(key)
      return
    }
    if (table === 'memories') {
      this.db.prepare('DELETE FROM memories WHERE id=?').run(key)
      this.memories.delete(key)
    }
  }

  /** Open the archive file, creating it only when `create` is true. */
  #archive(create) {
    if (this.archive !== undefined) return this.archive
    if (!create && !fs.existsSync(this.archiveFile)) return undefined
    const sqlite = sqliteModule()
    if (sqlite === undefined) return undefined
    const db = new sqlite.DatabaseSync(this.archiveFile)
    db.exec('PRAGMA busy_timeout=5000')
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=NORMAL')
    this.archive = new SqliteArchive(db)
    return this.archive
  }

  assertOpen() {
    if (this.closed) throw new Error('lazy-memory store is closed')
  }

  findBlockByTurn(sessionId, turn) {
    for (const block of this.blocks.values()) {
      if (block.sessionId === sessionId && block.turn === turn) return block
    }
    return undefined
  }

  /**
   * Whether an episode node already covers one exact transcript window.
   * Mirrors `Store#findNodeByWindow` so the mid-turn and turn-end schedulers
   * behave identically on either backend; the persisted `source` seq range is
   * used rather than ephemeral state, so the guard survives a plugin reload.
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

  listBlocks() {
    return [...this.blocks.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  listMemories() {
    return [...this.memories.values()].sort((a, b) => a.createdAt - b.createdAt)
  }

  getBlock(id) { return this.blocks.get(id) }
  getMemory(id) { return this.memories.get(id) }

  /**
   * Allocate the next durable id for one kind.
   *
   * Never returns an id that is already present. Two DSH instances can share
   * one database, and a restored backup can leave the counter behind the data;
   * returning a live id would overwrite that record via the upsert.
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

  async persistGlobal() {
    this.assertOpen()
    this.db.prepare("INSERT INTO meta(key,value) VALUES('global',?) "
      + "ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(this.global))
  }

  async addBlock(input) {
    const id = await this.allocateId('block')
    const block = {
      id, sessionId: input.sessionId, turn: input.turn,
      fromSeq: input.fromSeq, toSeq: input.toSeq,
      text: String(input.text ?? '').trim().slice(0, 12000),
      tokens: estimateTokens(input.text),
      createdAt: Date.now(),
      state: input.active === false ? 'parked' : 'active',
      provider: input.provider ?? '', model: input.model ?? '', memoryId: '',
    }
    await this.#putRaw('blocks', id, block)
    await this.pruneBlocks(input.keepBlocks)
    return block
  }

  async setBlockState(id, state, extra) {
    this.assertOpen()
    const block = this.blocks.get(id)
    if (block === undefined) return undefined
    const next = { ...block, ...(extra ?? {}), state }
    await this.#putRaw('blocks', id, next)
    return next
  }

  findMemoryBySource(blockId) {
    for (const memory of this.memories.values()) {
      if (memory.sourceBlock === blockId) return memory
    }
    return undefined
  }

  async deleteBlock(id) {
    this.assertOpen()
    if (!this.blocks.has(id)) return false
    this.#deleteRaw('blocks', id)
    return true
  }

  async addMemory(input) {
    const id = await this.allocateId('memory')
    const memory = {
      id, text: String(input.text ?? '').trim().slice(0, 4000),
      createdAt: Date.now(), state: 'active',
      sourceBlock: typeof input.sourceBlock === 'string' ? input.sourceBlock : '',
    }
    await this.#putRaw('memories', id, memory)
    return memory
  }

  async setMemoryState(id, state) {
    this.assertOpen()
    const memory = this.memories.get(id)
    if (memory === undefined) return undefined
    const next = { ...memory, state }
    await this.#putRaw('memories', id, next)
    return next
  }

  async deleteMemory(id) {
    this.assertOpen()
    if (!this.memories.has(id)) return false
    this.#deleteRaw('memories', id)
    return true
  }

  /**
   * Allocate the next node id, skipping ids already present.
   * @param {string} [prefix] - id prefix.
   * @returns {Promise<string>} an unused node id.
   */
  async allocateNodeId(prefix = 'n') {
    this.assertOpen()
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      this.global.counter.node = (this.global.counter.node ?? 0) + 1
      const id = `${prefix}${String(this.global.counter.node).padStart(5, '0')}`
      if (!this.nodes.has(id)) {
        await this.persistGlobal()
        return id
      }
    }
    throw new Error('cannot allocate a free node id after 1000 attempts')
  }

  /**
   * Upsert one node in a single transaction, keeping the indexed columns and
   * the FTS table in step with the JSON payload.
   * @param {any} node - normalized node.
   * @returns {any} the stored node.
   */
  #writeNode(node) {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('INSERT INTO nodes(id,tier,space_id,scope,body,payload) VALUES(?,?,?,?,?,?) '
        + 'ON CONFLICT(id) DO UPDATE SET tier=excluded.tier, space_id=excluded.space_id, '
        + 'scope=excluded.scope, body=excluded.body, payload=excluded.payload')
        .run(node.id, node.tier, node.spaceId ?? '', node.scope, node.body, JSON.stringify(node))
      this.db.prepare('DELETE FROM node_fts WHERE id=?').run(node.id)
      this.db.prepare('INSERT INTO node_fts(id,title,abstract,body,tags) VALUES(?,?,?,?,?)')
        .run(node.id, node.title ?? '', node.abstract ?? '', node.body, (node.tags ?? []).join(' '))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    this.nodes.set(node.id, node)
    return node
  }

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
    return this.#writeNode(node)
  }

  getNode(id) { return this.nodes.get(id) }
  listNodes() { return [...this.nodes.values()] }

  /**
   * Nodes visible to one session. Kept identical to the JSON store's rule by
   * delegating to {@link visibleInSpace}: this class used to carry its own copy
   * of the filter, and a store-specific drift here is invisible to the other
   * backend's tests while being the only path that runs in production.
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

  async putNode(node) {
    this.assertOpen()
    const normalized = normalizeNode(node, node.id)
    if (normalized === undefined) return undefined
    return this.#writeNode(normalized)
  }

  /**
   * Read the real body of an archived node from the archive file. Other nodes
   * are returned unchanged, so callers can use this uniformly.
   * @param {string} id - node id.
   * @returns {Promise<any|undefined>} hydrated node.
   */
  async hydrateNode(id) {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    if (node.tier !== 'archived' || node.body !== ARCHIVED_BODY_MARKER) return node
    const archived = this.#archive(false)
    const body = archived?.getBody(id)
    return { ...node, body: typeof body === 'string' ? body : ARCHIVE_MISSING_BODY }
  }

  async touchNode(id, at = Date.now(), sessionId = '') {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    return this.putNode(withUsageBump(node, sessionId, { access: true, at }))
  }

  async setNodeState(id, state, extra = {}) {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    return this.putNode({ ...node, ...extra, state })
  }

  /**
   * Change tier. Moving to `archived` copies the body into the archive file
   * before replacing it with a small marker in the main database; moving back
   * restores the body. Both operations are idempotent.
   */
  async setNodeTier(id, tier, extra = {}) {
    const node = this.nodes.get(id)
    if (node === undefined) return undefined
    if (tier === 'archived' && node.tier !== 'archived') {
      const archive = this.#archive(true)
      archive?.put(id, node.body, Date.now())
      return this.putNode({ ...node, ...extra, tier, body: ARCHIVED_BODY_MARKER })
    }
    if (node.tier === 'archived' && tier !== 'archived') {
      const hydrated = await this.hydrateNode(id)
      // The archive file is gone, so the real body cannot be recovered. Leaving the
      // tier as `archived` keeps that fact visible and the node recoverable if the
      // file comes back; silently promoting it to `short` with the placeholder body
      // would leave an indexed node that is effectively empty and unfixable.
      if (hydrated?.body === ARCHIVE_MISSING_BODY) {
        throw new Error(`cannot restore ${id}: its archive file is missing, so the body is unavailable. The node stays archived.`)
      }
      const body = hydrated?.body ?? node.body
      return this.putNode({ ...node, ...extra, body, tier })
    }
    return this.putNode({ ...node, ...extra, tier })
  }

  async deleteNode(id) {
    this.assertOpen()
    if (!this.nodes.has(id)) return false
    this.#deleteRaw('nodes', id)
    return true
  }

  async recordTraceFailure(entry) {
    this.assertOpen()
    const record = { ...entry, at: Number.isFinite(entry?.at) ? entry.at : Date.now() }
    this.traceFailures.push(record)
    if (this.traceFailures.length > TRACE_LIMIT) this.traceFailures = this.traceFailures.slice(-TRACE_LIMIT)
    const nextId = (this.db.prepare('SELECT coalesce(max(id),0)+1 AS n FROM trace_failures').get()?.n ?? 1)
    this.db.exec('BEGIN')
    try {
      this.db.prepare('INSERT INTO trace_failures(id,payload) VALUES(?,?)').run(nextId, JSON.stringify(record))
      this.db.prepare('DELETE FROM trace_failures WHERE id <= ?')
        .run((this.db.prepare('SELECT coalesce(max(id),0) AS n FROM trace_failures').get()?.n ?? 0) - TRACE_LIMIT)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return record
  }

  /** Increment miss counts in one transaction instead of one write per node. */
  async bumpMiss(ids, sessionId = '') {
    this.assertOpen()
    const targets = ids.map(id => this.nodes.get(id)).filter(node => node !== undefined)
    if (targets.length === 0) return
    this.db.exec('BEGIN')
    try {
      for (const node of targets) {
        const next = withUsageBump(node, sessionId, { miss: true })
        this.#writeNodeInTransaction(next)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    // Publish to the read model only after the transaction is durable: setting
    // the map inside the transaction left memory ahead of disk on a ROLLBACK.
    for (const node of targets) {
      this.nodes.set(node.id, withUsageBump(node, sessionId, { miss: true }))
    }
  }

  /** Increment injection counts in one transaction. Injection is a display
   * event, not a recall, so only `injectCount` changes; touching the LRU key
   * would make a stable index appear to change and re-inject in a loop. */
  async bumpInject(ids) {
    this.assertOpen()
    const targets = ids.map(id => this.nodes.get(id)).filter(node => node !== undefined)
    if (targets.length === 0) return
    this.db.exec('BEGIN')
    try {
      for (const node of targets) {
        const next = { ...node, injectCount: (node.injectCount ?? 0) + 1 }
        this.#writeNodeInTransaction(next)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    // Publish after COMMIT, so a ROLLBACK cannot leave the read model ahead.
    for (const node of targets) {
      this.nodes.set(node.id, { ...node, injectCount: (node.injectCount ?? 0) + 1 })
    }
  }

  /** Node write used inside an already-open transaction. */
  #writeNodeInTransaction(node) {
    this.db.prepare('UPDATE nodes SET tier=?, space_id=?, scope=?, body=?, payload=? WHERE id=?')
      .run(node.tier, node.spaceId ?? '', node.scope, node.body, JSON.stringify(node), node.id)
  }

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

  /**
   * Deterministic full-text search over node bodies, backed by FTS5. The
   * ranking is a plain numeric score; no model call is involved.
   * @param {string} text - query text.
   * @param {number} limit - maximum rows.
   * @returns {Array<{id: string, score: number}>} matches, best first.
   */
  searchFts(text, limit = 20) {
    const query = ftsQuery(text)
    if (query === '') return []
    try {
      return this.db.prepare('SELECT id, bm25(node_fts) AS score FROM node_fts WHERE node_fts MATCH ? '
        + 'ORDER BY score LIMIT ?').all(query, limit)
        .map(row => ({ id: row.id, score: Number(row.score) }))
    } catch {
      return []
    }
  }

  status() {
    const blocks = this.listBlocks()
    const memories = this.listMemories()
    const count = state => blocks.filter(block => block.state === state).length
    const nodes = [...this.nodes.values()]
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
      nodes: nodes.length,
      activeNodes: nodes.filter(node => node.tier === 'short').length,
      archivedNodes: nodes.filter(node => node.tier === 'archived').length,
      longNodes: nodes.filter(node => node.tier === 'long').length,
      // Number of bodies parked in the archive file. When the archive is not
      // open yet we approximate from the archived tier; that count is exact for
      // a store that has not restored any archived node.
      archivedBodies: this.archive?.count() ?? nodes.filter(node => node.tier === 'archived').length,
      traceFailures: this.traceFailures.length,
      lastError: this.lastError,
      lastOutcome: this.lastOutcome,
      file: this.file,
      archiveFile: this.archiveFile,
    }
  }

  /**
   * Report physical storage usage for this SQLite store. Deleting rows frees
   * pages onto SQLite's freelist for reuse but never shrinks the file; this is
   * what tells the maintenance panel how much is reclaimable by VACUUM.
   *
   * Read-only and host-free. Non-SQLite callers (the JSON store) simply lack
   * this method, so the route can feature-detect it.
   * @returns {{bytes: number, pageCount: number, pageSize: number,
   *   freelistPages: number, freelistBytes: number, autoVacuum: number,
   *   reclaimableRatio: number}|undefined} stats, or undefined when unavailable.
   */
  storageStats() {
    if (this.closed || this.db === undefined) return undefined
    try {
      const pageCount = Number(this.db.prepare('PRAGMA page_count').get()?.page_count ?? 0)
      const pageSize = Number(this.db.prepare('PRAGMA page_size').get()?.page_size ?? 0)
      const freelistPages = Number(this.db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
      const autoVacuum = Number(this.db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0)
      let bytes = 0
      try { bytes = statSync(this.file).size } catch { bytes = pageCount * pageSize }
      const logical = pageCount * pageSize
      const total = bytes > 0 ? bytes : logical
      const freelistBytes = freelistPages * pageSize
      return {
        bytes: total,
        pageCount,
        pageSize,
        freelistPages,
        freelistBytes,
        autoVacuum,
        reclaimableRatio: total > 0 ? freelistBytes / total : 0,
      }
    } catch {
      return undefined
    }
  }

  /**
   * Reclaim freelist pages by checkpointing WAL and running VACUUM.
   *
   * VACUUM cannot run inside a transaction and needs an exclusive lock, while
   * this store's connection is shared and may hold prepared statements. So we
   * open a *separate* short-lived connection to the same file, checkpoint the
   * WAL, and VACUUM there. A `busy_timeout` keeps a concurrent write from
   * failing outright; if the lock still cannot be taken the call throws and the
   * GUI reports it rather than corrupting anything. No row is read or rewritten
   * by plugin code — VACUUM copies the live database verbatim, so all in-memory
   * maps remain valid and need no reload.
   *
   * @param {{busyTimeoutMs?: number}} [options] - tuning.
   * @returns {Promise<{before: object, after: object, reclaimedBytes: number}>}
   *   before/after stats and bytes returned to the OS.
   * @throws {Error} when this is not a file-backed SQLite store or VACUUM fails.
   */
  async compact({ busyTimeoutMs = 5000 } = {}) {
    if (this.closed || this.db === undefined) throw new Error('store is closed')
    if (typeof this.file !== 'string' || this.file === '') throw new Error('store has no database file')
    const sqlite = sqliteModule()
    if (sqlite === undefined) throw new Error('node:sqlite is unavailable')

    const before = this.storageStats() ?? { bytes: 0, freelistBytes: 0 }
    const db = new sqlite.DatabaseSync(this.file)
    try {
      db.exec(`PRAGMA busy_timeout=${Number.isFinite(busyTimeoutMs) ? Math.max(0, Math.floor(busyTimeoutMs)) : 5000}`)
      // Truncate the WAL so VACUUM sees a single, current database image.
      try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() } catch { /* best effort */ }
      db.exec('VACUUM')
      // In WAL mode VACUUM writes its rebuilt pages into the WAL; the main file
      // does not shrink until those pages are checkpointed back. A checkpoint
      // after VACUUM is what actually returns the freed pages to the OS.
      try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() } catch { /* best effort */ }
    } finally {
      db.close()
    }
    const after = this.storageStats() ?? { bytes: 0, freelistBytes: 0 }
    return {
      before,
      after,
      reclaimedBytes: Math.max(0, Number(before.bytes ?? 0) - Number(after.bytes ?? 0)),
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.archive?.close()
    this.archive = undefined
    this.db.close()
  }
}
