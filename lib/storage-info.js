/**
 * Describe where a session's memory store physically lives.
 *
 * Read-only and host-free so the web route can expose it as display data and
 * tests can call it directly. The returned `folder` is the directory a file
 * manager should reveal; `path` is the most useful file/folder to show in the
 * panel. Nothing here opens anything.
 *
 * @module dsh-lazy-memory/lib/storage-info
 */

import path from 'node:path'

/**
 * Resolve the storage location for a resolved store.
 *
 * Home scope (the default) is the profile-wide SQLite directory. Workspace
 * scope is the per-folder `.dsh-memory` (or configured `memoryDir`) directory.
 *
 * @param {object} input - inputs.
 * @param {any} input.store - resolved store from the hub.
 * @param {object} input.config - live settings.
 * @param {string} [input.cwd] - acting session working directory.
 * @param {(folder: string) => string} [input.folderOf] - workspace folder resolver.
 * @returns {{folder: string, path: string, backend: string, label: string, scope: string}}
 *   JSON-safe location details. Empty strings mean "unknown".
 */
export function storageInfo({ store, config = {}, cwd, folderOf } = {}) {
  const scope = config.memoryScope === 'workspace' ? 'workspace' : 'home'
  if (scope === 'workspace') {
    const configured = typeof config.memoryDir === 'string' && config.memoryDir.trim() !== ''
      ? config.memoryDir.trim()
      : '.dsh-memory'
    const folder = typeof folderOf === 'function'
      ? folderOf(configured)
      : (typeof cwd === 'string' && cwd.trim() !== ''
        ? (path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(cwd, configured))
        : '')
    return {
      folder,
      path: folder,
      backend: 'workspace json',
      label: typeof store?.label === 'string' ? store.label : '',
      scope,
    }
  }
  // Home scope: SqliteStore exposes `file`; its directory is the reveal target.
  const file = typeof store?.file === 'string' ? store.file : ''
  const folder = file ? path.dirname(file) : ''
  return {
    folder,
    path: file || folder,
    backend: 'home sqlite',
    label: typeof store?.label === 'string' ? store.label : '',
    scope,
  }
}
