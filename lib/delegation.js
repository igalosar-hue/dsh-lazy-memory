/**
 * Policy for delegated (subagent) sessions.
 *
 * A delegated session is identified by a `meta.parentSession` string on the
 * live session. DSH gives children the parent's working directory, so memory
 * they write lands in the SHARED folder space and is visible to the parent as
 * workspace memory — it does not stay private to the child. These helpers keep
 * that reality explicit and gate the two behaviours independently:
 *
 *   - distillation (on by default, with a low-value floor);
 *   - soft compaction (a separate opt-in, off by default).
 *
 * All helpers are pure so they can be tested without a host.
 * @module dsh-lazy-memory/lib/delegation
 */

/**
 * Return the parent session id when this session is delegated.
 * @param {any} session - a live DSH session.
 * @returns {string|undefined} the parent id, or undefined for a root session.
 */
export function parentSessionOf(session) {
  const id = session?.meta?.parentSession
  return typeof id === 'string' ? id : undefined
}

/**
 * Is this agent a delegated session?
 * @param {any} agent - an agent carrying a `session`.
 * @returns {boolean} true when the session has a parent session.
 */
export function isDelegatedAgent(agent) {
  return parentSessionOf(agent?.session) !== undefined
}

/**
 * Should a finished turn be distilled?
 *
 * Root sessions always distill (subject to the caller's own turn/size gates).
 * Delegated sessions distill only when `distillDelegatedSessions` is enabled,
 * unless `allowDelegated` is explicitly set (the manual `distillNow` path).
 *
 * @param {object} input - inputs.
 * @param {any} input.session - the live session.
 * @param {boolean|undefined} input.distillDelegatedSessions - config flag.
 * @param {boolean} [input.allowDelegated] - explicit override for manual calls.
 * @returns {boolean} whether distillation may proceed.
 */
export function distillationAllowed({ session, distillDelegatedSessions, allowDelegated }) {
  if (parentSessionOf(session) === undefined) return true
  return allowDelegated === true || distillDelegatedSessions === true
}

/**
 * Does this delegated turn clear the low-value floor?
 *
 * Only delegated turns are filtered: a root turn that would be skipped here
 * must keep the existing behaviour. The floor is a coarse importance bucket
 * (0-3) derived from the distilled text by `importanceFromText`.
 *
 * @param {object} input - inputs.
 * @param {any} input.session - the live session.
 * @param {number} input.importance - the distilled body's importance bucket.
 * @param {number|undefined} input.minImportance - configured floor (0-3).
 * @returns {boolean} true when the node should be stored.
 */
export function delegatedValueAllowed({ session, importance, minImportance }) {
  if (parentSessionOf(session) === undefined) return true
  const floor = Number.isFinite(minImportance) ? minImportance : 0
  const value = Number.isFinite(importance) ? importance : 0
  return value >= floor
}

/**
 * Should soft compaction apply to this agent?
 *
 * Root sessions follow `softCompaction` (checked by the caller). Delegated
 * sessions need the separate `compactDelegatedSessions` opt-in as well; this
 * keeps the untested child trigger/window path out of the default experience.
 *
 * @param {object} input - inputs.
 * @param {any} input.agent - the agent being compacted.
 * @param {boolean|undefined} input.compactDelegatedSessions - config flag.
 * @returns {boolean} false when this agent must use shipped compaction.
 */
export function softCompactionAllowed({ agent, compactDelegatedSessions }) {
  if (!isDelegatedAgent(agent)) return true
  return compactDelegatedSessions === true
}
