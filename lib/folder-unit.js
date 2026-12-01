/**
 * A durable key-value unit backed by one JSON document inside a work folder.
 *
 * The storage service cannot serve this: `KvFacet.open(descriptor)` receives no
 * root, so a per-folder store would need one registered backend per folder and
 * would route a shared service by session. This unit therefore implements the
 * subset of `KvUnit` that {@link Store} calls, keeping the same document shape
 * the JSON backend writes (`unit` / `global` / `tables`) so a store file can be
 * moved between the home location and a folder by hand.
 *
 * Layout: `<directory>/<name>.json`, replaced atomically through a temporary
 * file in the same directory. Writes are serialized on one promise chain, so
 * two sessions that resolved the same folder cannot interleave rewrites.
 * @module dsh-lazy-memory/lib/folder-unit
 */

import fs from 'node:fs'
import path from 'node:path'

/** File mode for the store document: owner-only, like the JSON backend. */
const FILE_MODE = 0o600

/**
 * Clone a JSON-ish value so callers cannot mutate the unit's live document.
 * @param {unknown} value - value to copy.
 * @returns {any} a detached copy.
 */
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * Move a document aside instead of deleting it, so a corrupt or foreign file is
 * still inspectable.
 * @param {string} file - absolute path of the document.
 * @param {string} reason - why it was quarantined.
 * @returns {string} the path it was moved to, or `''` when nothing was moved.
 */
function quarantine(file, reason) {
  const target = `${file}.${reason}-${Date.now()}.json`
  try {
    fs.renameSync(file, target)
    return target
  } catch {
    return ''
  }
}

/**
 * Open (or create) one folder-backed unit.
 * @param {object} input - unit identity and location.
 * @param {string} input.directory - absolute folder that holds the document.
 * @param {string} input.name - unit name, also the file stem.
 * @param {number} input.version - format version this caller writes.
 * @param {readonly string[]} input.tables - declared table names.
 * @param {boolean} input.hasGlobal - whether the global slot is declared.
 * @param {string} [input.label] - human-facing location for status output.
 * @param {(message: string) => void} [input.warn] - diagnostic sink.
 * @returns {{unit: object, existed: boolean, file: string, reason: string}} the opened unit, whether the
 *   document already existed, its path, and the quarantine reason when one applied.
 */
export function openFolderUnit({ directory, name, version, tables, hasGlobal, label, warn }) {
  const report = typeof warn === 'function' ? warn : () => {}
  const file = path.join(directory, `${name}.json`)
  const document = {
    unit: { name, version },
    tables: Object.fromEntries(tables.map(table => [table, {}])),
    global: null,
  }
  let existed = false
  let reason = ''

  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new Error(`cannot create memory folder '${directory}': ${error instanceof Error ? error.message : String(error)}`)
  }

  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
    existed = true
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  if (raw !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      reason = 'corrupt'
    }
    if (reason === '' && (parsed === null || typeof parsed !== 'object')) reason = 'corrupt'
    const stamp = parsed?.unit
    if (reason === '') {
      if (stamp === null || typeof stamp !== 'object' || stamp.name !== name) reason = 'foreign'
      else if (!Number.isSafeInteger(stamp.version) || stamp.version > version) reason = 'newer'
    }
    if (reason === '') {
      const storedTables = parsed.tables !== null && typeof parsed.tables === 'object' ? parsed.tables : {}
      for (const table of tables) {
        const rows = storedTables[table]
        document.tables[table] = rows !== null && typeof rows === 'object' ? { ...rows } : {}
      }
      if (hasGlobal && parsed.global !== undefined && parsed.global !== null) document.global = parsed.global
      document.unit.version = stamp.version
    } else {
      const moved = quarantine(file, reason)
      report(`workspace memory '${file}' was ${reason}; moved to '${moved || 'nowhere'}' and started empty`)
      existed = false
    }
  }

  let closed = false
  let pending = Promise.resolve()

  /** Whether this unit was declared with a global slot. */
  const hasGlobalSlot = hasGlobal === true

  /**
   * Run one mutation after every earlier one settled, then rewrite the document.
   * @param {() => void} mutate - in-memory change.
   * @returns {Promise<void>} resolution after the file holds the new state.
   */
  function write(mutate) {
    const run = async () => {
      if (closed) throw new Error('closed')
      mutate()
      document.unit.version = version
      const temporary = `${file}.tmp`
      // fsync before the rename: without it the rename can be durable while the
      // data is not, and a power loss yields a truncated document that the next
      // open quarantines and replaces with an empty store.
      const fd = fs.openSync(temporary, 'w', FILE_MODE)
      try {
        fs.writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(temporary, file)
      // Fsync the directory so the rename itself is durable. Not portable on
      // Windows (opening a directory for fsync fails there), so this is best
      // effort and never fails the write.
      try {
        const dirFd = fs.openSync(path.dirname(file), 'r')
        try {
          fs.fsyncSync(dirFd)
        } finally {
          fs.closeSync(dirFd)
        }
      } catch {
        // Directory fsync is unavailable on this platform; the file fsync above
        // still guarantees the data is on disk before the rename is issued.
      }
    }
    pending = pending.catch(() => {}).then(run)
    return pending
  }

  const unit = {
    /** File this unit reads and writes. */
    get file() {
      return file
    },
    /** Human-facing location, for status output. */
    get label() {
      return typeof label === 'string' && label !== '' ? label : file
    },
    /** Whether the document existed before this open. */
    existed,
    /** Quarantine reason (`''`, `corrupt`, `foreign`, or `newer`). */
    reason,

    async loadAll() {
      return { tables: clone(document.tables), global: clone(document.global) }
    },

    async putRecord(table, key, value) {
      return write(() => {
        document.tables[table] ??= {}
        document.tables[table][key] = clone(value)
      })
    },

    async deleteRecord(table, key) {
      return write(() => {
        delete document.tables[table]?.[key]
      })
    },

    async deleteRecords(table, keys) {
      return write(() => {
        for (const key of keys) delete document.tables[table]?.[key]
      })
    },

    async setGlobal(value) {
      if (!hasGlobalSlot) throw new Error(`unit '${name}' did not declare a global slot`)
      return write(() => {
        document.global = clone(value)
      })
    },

    async backupRecord() {
      throw new Error('the folder unit has no per-record document to move')
    },

    async close() {
      if (closed) return
      closed = true
      await pending.catch(() => {})
    },
  }

  return { unit, existed, file, reason }
}
