/**
 * Where a session's store comes from: the profile-wide SQLite home store, or a
 * JSON document inside the session's work folder.
 *
 * `apply` runs before any session exists, so the location cannot be decided at
 * load time. A hub resolves it per session, caches one {@link Store} per
 * resolved location (so one folder has exactly one write chain in this process),
 * and falls back to the home store when the folder cannot be used.
 * @module dsh-lazy-memory/lib/store-hub
 */

import fs from 'node:fs'
import path from 'node:path'
import { Store, UNIT } from './store.js'
import { openFolderUnit } from './folder-unit.js'
import { SqliteStore, homeStorageDir, sqliteModule } from './sqlite-store.js'

/**
 * Create the resolver used by the plugin's seams and tools.
 * @param {object} input - plugin runtime.
 * @param {any} input.ctx - plugin context carrying `storage`.
 * @param {object} input.settings - validated config (a live proxy).
 * @param {(message: string) => void} input.warn - diagnostic sink.
 * @param {(session: any) => string} [input.sessionDirectory]
 *   reads a session's effective working directory; defaults to its stored header.
 * @returns {{openHome: () => Promise<Store>, home: () => (Store | undefined),
 *   resolve: (session: any) => Promise<Store>, closeAll: () => Promise<void>,
 *   describe: () => string}} the hub.
 */
export function createStoreHub({ ctx, settings, warn, sessionDirectory }) {
  /** @param {any} session - live session. @returns {string} absolute directory or `''`. */
  const directoryOf = typeof sessionDirectory === 'function'
    ? sessionDirectory
    : (session) => {
      const stored = session?.header?.cwd ?? session?.meta?.cwd
      return typeof stored === 'string' ? stored : ''
    }
  /** Cached stores keyed by resolved location. */
  const stores = new Map()
  /** In-flight opens, so concurrent resolves share one medium handle. */
  const opening = new Map()
  /** Locations that could not be opened, with the reason, so we warn once. */
  const failed = new Map()

  /**
   * Open once per key; return the cached store afterwards.
   * @param {string} key - resolved location identity.
   * @param {() => Promise<Store>} factory - opener.
   * @returns {Promise<Store>} the store.
   */
  async function memo(key, factory) {
    const cached = stores.get(key)
    if (cached !== undefined) return cached
    const inFlight = opening.get(key)
    if (inFlight !== undefined) return inFlight
    const task = (async () => {
      try {
        const store = await factory()
        stores.set(key, store)
        return store
      } finally {
        opening.delete(key)
      }
    })()
    opening.set(key, task)
    return task
  }

  /**
   * The home store is SQLite by default. The old `sqliteEnabled` toggle was
   * removed once the backend switched, but `storageBackend` remains as an
   * explicit override so a deployment can force the JSON unit — for example to
   * read a store with a runtime whose `node:sqlite` is unusable. It was
   * previously documented but ignored, which made the setting a lie.
   *
   * The only remaining automatic fallback is environmental: a runtime without
   * `node:sqlite` still gets a working JSON unit rather than a dead plugin.
   * @returns {'json' | 'sqlite'} the concrete backend to open.
   */
  let warnedNoSqlite = false
  function desiredBackend() {
    const wanted = typeof settings.storageBackend === 'string' ? settings.storageBackend.trim().toLowerCase() : ''
    if (sqliteModule() === undefined) {
      if (wanted === 'sqlite') {
        warn('storageBackend asks for sqlite but node:sqlite is unavailable; falling back to the JSON store')
      } else if (!warnedNoSqlite) {
        warn('node:sqlite is unavailable; falling back to the JSON store')
        warnedNoSqlite = true
      }
      return 'json'
    }
    return wanted === 'json' ? 'json' : 'sqlite'
  }

  /**
   * Open (once) the concrete home store for the resolved backend.
   * @param {'json' | 'sqlite'} backend - backend key.
   * @returns {Promise<Store|SqliteStore>} the concrete store.
   */
  async function openHomeReal(backend) {
    if (backend === 'sqlite') {
      return memo('home:sqlite', async () => {
        const dir = homeStorageDir()
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        const file = path.join(dir, 'lazy_memory.sqlite')
        const archiveFile = path.join(dir, 'lazy_memory_archive.sqlite')
        const store = await SqliteStore.openFile({
          file,
          archiveFile,
          label: `sqlite (home, ${path.basename(file)})`,
        }, warn)
        store.note = ''
        return store
      })
    }
    return memo('home:json', async () => {
      const store = await Store.open(ctx, settings, warn)
      store.note = ''
      return store
    })
  }

  /** Concrete store currently serving the home proxy. */
  let currentReal = null

  /**
   * Stable proxy that always forwards to the concrete store for the live
   * backend. Methods are bound to the concrete store so private fields and
   * `this` work; plain data access (`.blocks`, `.nodes`, `.global`) passes
   * through. index.js captures this once, so a volatile toggle needs no reload.
   */
  const homeProxy = new Proxy({}, {
    get(_target, prop) {
      const real = currentReal
      if (real === null) return undefined
      const value = Reflect.get(real, prop)
      return typeof value === 'function' ? value.bind(real) : value
    },
    set(_target, prop, value) {
      if (currentReal !== null) Reflect.set(currentReal, prop, value)
      return true
    },
    has(_target, prop) {
      return currentReal !== null && Reflect.has(currentReal, prop)
    },
  })

  /**
   * Ensure the home proxy points at the concrete home store, opening it on
   * first use. Returns the stable proxy; the backend never flips at runtime.
   * @returns {Promise<Store|SqliteStore>} the home proxy.
   */
  async function openHome() {
    if (currentReal !== null) return homeProxy
    currentReal = await openHomeReal(desiredBackend())
    return homeProxy
  }

  /** The concrete home store currently in use (for callers wanting a raw handle). */
  function home() {
    return currentReal
  }

  /**
   * Absolute folder that holds a session's workspace store.
   * @param {string} cwd - session working directory.
   * @returns {string} the absolute folder.
   */
  function folderOf(cwd) {
    const configured = typeof settings.memoryDir === 'string' && settings.memoryDir.trim() !== ''
      ? settings.memoryDir.trim()
      : '.dsh-memory'
    return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(cwd, configured)
  }

  /**
   * Copy the promoted facts of the home store into a freshly created folder
   * store, once. Blocks are session-scoped, so they are deliberately not copied.
   * @param {Store} store - the new folder store.
   */
  async function migrate(store) {
    const source = await openHome()
    const memories = source.listMemories()
    if (memories.length === 0) return
    for (const memory of memories) {
      await store.addMemory({ text: memory.text, sourceBlock: memory.sourceBlock })
    }
    store.global.migratedFrom = 'home'
    await store.persistGlobal()
    warn(`copied ${memories.length} permanent ${memories.length === 1 ? 'memory' : 'memories'} from the home store into ${store.label}`)
  }

  /**
   * Resolve the store for one session.
   * @param {any} session - live session, or undefined for a caller with none.
   * @returns {Promise<Store>} the store that session should read and write.
   */
  async function resolve(session) {
    if (settings.memoryScope !== 'workspace') return openHome()
    const cwd = directoryOf(session)
    if (typeof cwd !== 'string' || cwd.trim() === '') {
      const store = await openHome()
      store.note = 'this session has no working directory; using the home store'
      return store
    }
    const folder = folderOf(cwd)
    const key = `workspace:${folder}`
    const known = failed.get(key)
    if (known !== undefined) {
      const store = await openHome()
      store.note = `workspace store unavailable (${known}); using the home store`
      return store
    }
    try {
      const store = await memo(key, async () => {
        const opened = openFolderUnit({
          directory: folder,
          name: UNIT.name,
          version: UNIT.version,
          tables: UNIT.tables,
          hasGlobal: UNIT.hasGlobal,
          label: `workspace: ${path.join(folder, `${UNIT.name}.json`)}`,
          warn,
        })
        const created = await Store.fromUnit(opened.unit, { label: `workspace: ${opened.file}`, warn })
        if (settings.workspaceGitignore === true) ensureGitignore(folder, warn)
        if (!opened.existed && settings.workspaceMigrate === true) await migrate(created)
        return created
      })
      store.note = ''
      return store
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failed.set(key, reason)
      warn(`workspace store '${folder}' is unusable (${reason}); falling back to the home store`)
      const store = await openHome()
      store.note = `workspace store unavailable (${reason}); using the home store`
      return store
    }
  }

  /**
   * Human-facing description of the configured location, for the ready log line.
   * @returns {string} the description.
   */
  function describe() {
    if (settings.memoryScope !== 'workspace') return 'home store'
    return `work folder (${settings.memoryDir || '.dsh-memory'})`
  }

  /** Every store currently cached, for plugin-internal cross-session lookups. */
  function allStores() {
    return [...stores.values()]
  }

  /** Close every resolved store and drop the proxy's current handle. */
  async function closeAll() {
    const all = [...stores.values()]
    stores.clear()
    currentReal = null
    for (const store of all) {
      await store.close().catch(() => {})
    }
  }

  return { openHome, home, resolve, stores: allStores, closeAll, describe }
}

/**
 * Keep a workspace store out of version control unless the user turned that off.
 * @param {string} folder - workspace memory folder.
 * @param {(message: string) => void} warn - diagnostic sink.
 */
function ensureGitignore(folder, warn) {
  const file = path.join(folder, '.gitignore')
  try {
    if (!fs.existsSync(file)) fs.writeFileSync(file, '*\n', { mode: 0o600 })
  } catch (error) {
    // A missing ignore file is not a failure: memory still works.
    warn(`could not write '${file}': ${error instanceof Error ? error.message : String(error)}`)
  }
}
