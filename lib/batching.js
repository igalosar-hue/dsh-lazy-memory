/**
 * Turn batching: split one finished turn's log into meaningful material units
 * for distillation. Uses only existing session event fields (`step/start`,
 * `step/end`, `tool/call`, `tool/result`, `request/header`) — no new event type.
 * @module dsh-lazy-memory/lib/batching
 */

import { messageOf, textOf } from './transcript.js'
import { truncateMiddle } from './util.js'

/**
 * Plan the seq windows that make up one turn's batches.
 *
 * Step batching is the only strategy: a turn is split into consecutive step
 * groups (`batchStepsPerNode`), each becoming one episode node. The `turn` and
 * `move` strategies were removed because they were not properly designed and
 * produced unstable boundaries that broke mid-turn dedup.
 *
 * @param {any} session - live session with `seq` and `eventAt`.
 * @param {number} turn - turn number.
 * @param {object} settings - strategy settings.
 * @param {number} settings.batchMaxPerTurn - maximum batches returned.
 * @param {number} settings.batchStepsPerNode - steps grouped per node
 *   (default 1 = one node per step; N>1 groups N consecutive steps).
 * @returns {Array<{fromSeq: number, toSeq: number, reason: string}>} windows.
 */
export function planBatches(session, turn, settings = {}) {
  if (!session || typeof session.eventAt !== 'function') return []
  const count = typeof session.seq === 'number' ? session.seq : 0
  let currentTurn = 0
  let currentStep = 0
  let stepStart = -1
  const steps = []

  const closeStep = (endSeq) => {
    if (stepStart < 0) return
    steps.push({ fromSeq: stepStart, toSeq: endSeq, step: currentStep })
    stepStart = -1
  }

  for (let seq = 0; seq < count; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    if (event.type === 'turn/start') {
      if (Number.isSafeInteger(event.data?.turn)) currentTurn = event.data.turn
      continue
    }
    if (currentTurn !== turn) continue
    if (event.type === 'step/start') {
      closeStep(seq - 1)
      currentStep = Number.isSafeInteger(event.data?.step) ? event.data.step : currentStep + 1
      stepStart = seq
      continue
    }
    if (event.type === 'step/end') {
      closeStep(seq)
      continue
    }
    if (stepStart < 0) stepStart = seq
  }
  closeStep(count - 1)
  if (steps.length === 0) return []

  // Group N consecutive steps per node. Default 1 preserves one node per step;
  // N>1 merges each run of N steps into one window.
  const perNodeRaw = Number(settings.batchStepsPerNode)
  const perNode = Number.isFinite(perNodeRaw) && perNodeRaw >= 1 ? Math.floor(perNodeRaw) : 1
  const windows = []
  for (let i = 0; i < steps.length; i += perNode) {
    const group = steps.slice(i, i + perNode)
    windows.push({
      fromSeq: group[0].fromSeq,
      toSeq: group[group.length - 1].toSeq,
      reason: perNode > 1 ? 'step-group' : 'step',
    })
  }

  const max = Number.isFinite(settings.batchMaxPerTurn) ? settings.batchMaxPerTurn : 8
  if (windows.length <= max) return windows
  // Over the cap: keep the first (max - 1) fixed groups and fold every dropped
  // group into ONE tail window. `windows` is contiguous, so the tail spans from
  // the first DROPPED group's start to the end of the turn and every seq is
  // covered exactly once — nothing falls between the last kept group and it.
  //
  // The tail's `fromSeq` is therefore fixed at the first dropped group, while its
  // `toSeq` grows with the turn. That is only safe because `planStepWindow`
  // refuses to schedule it: an earlier version let the tail be distilled
  // mid-turn, so each `step/end` minted a new (fromSeq, toSeq) pair, each passed
  // the persistent dedup, and each re-distilled a growing prefix of the same
  // turn. A 143-step turn minted 47 overlapping nodes holding the same content.
  const kept = windows.slice(0, max - 1)
  kept.push({
    fromSeq: windows[max - 1].fromSeq,
    toSeq: windows[windows.length - 1].toSeq,
    reason: 'tail',
  })
  return kept
}

/**
 * The step-group window that ends at `endStep`, when that group is sealed.
 *
 * `planBatches` groups steps as `slice(i, i + perNode)` from the first step, so
 * a sealed group can never change its boundaries later. Mid-turn distillation
 * uses this to schedule only windows whose `(fromSeq, toSeq)` will still match
 * the turn-end flush, which is what makes the persistent window dedup safe.
 *
 * The cap-merge tail (`reason: 'tail'`) is deliberately never returned: its
 * `toSeq` tracks the end of the turn and therefore grows on every step, so
 * scheduling it mid-turn would re-distil a growing prefix of the same turn
 * under a new `(fromSeq, toSeq)` each time — exactly what the dedup cannot
 * catch. The tail is left to the single turn-end flush.
 *
 * @param {any} session - live session with `seq` and `eventAt`.
 * @param {number} turn - turn number.
 * @param {number} endStep - step number of the just-closed `step/end`.
 * @param {object} settings - strategy settings.
 * @returns {{fromSeq: number, toSeq: number, reason: string} | undefined}.
 */
export function planStepWindow(session, turn, endStep, settings = {}) {
  if (!session || typeof session.eventAt !== 'function') return undefined
  const perNodeRaw = Number(settings.batchStepsPerNode)
  const perNode = Number.isFinite(perNodeRaw) && perNodeRaw >= 1 ? Math.floor(perNodeRaw) : 1
  // A group is sealed only when the just-closed step ends a complete group.
  if (!Number.isSafeInteger(endStep) || endStep < perNode || endStep % perNode !== 0) return undefined
  // Resolve this step's own `step/end` seq from the log rather than trusting an
  // event field. Only an already-committed `step/end` can be found here, so an
  // open step is never turned into a window.
  const count = typeof session.seq === 'number' ? session.seq : 0
  let currentTurn = 0
  let endSeq = -1
  for (let seq = 0; seq < count; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    if (event.type === 'turn/start') {
      if (Number.isSafeInteger(event.data?.turn)) currentTurn = event.data.turn
      continue
    }
    if (currentTurn !== turn || event.type !== 'step/end') continue
    const step = Number.isSafeInteger(event.data?.step) ? event.data.step : -1
    if (step === endStep) endSeq = seq
  }
  if (endSeq < 0) return undefined
  // Reuse the authoritative window list so the cap-merge tail and every other
  // boundary match the turn-end flush exactly; that identity is what the
  // persistent source-seq dedup relies on.
  const windows = planBatches(session, turn, settings)
  const index = windows.findIndex(window => window.toSeq === endSeq)
  if (index < 0) return undefined
  // Only a group that is guaranteed to keep its boundaries may be distilled
  // mid-turn. Two things disqualify a window here: the cap-merge tail (its
  // `toSeq` tracks the end of the turn, so it would re-distil a growing prefix
  // under a fresh `(fromSeq, toSeq)` on every step), and the group that the tail
  // swallows once the turn exceeds the cap (scheduling it early would duplicate
  // material the tail later covers again). `undefined` simply means "the
  // turn-end flush will handle it".
  const max = Number.isFinite(settings.batchMaxPerTurn) ? settings.batchMaxPerTurn : 8
  if (windows[index].reason === 'tail') return undefined
  if (index >= max - 1) return undefined
  return windows[index]
}

/**
 * Read one seq window into a bounded transcript, skipping this plugin's own
 * snapshots. Mirrors `collectTurn` but for an arbitrary range.
 * @param {any} session - live session.
 * @param {number} fromSeq - first seq.
 * @param {number} toSeq - last seq (inclusive).
 * @param {object} options - bounds and self kind.
 * @returns {{text: string, bounded: string, chars: number}} the full transcript,
 *   plus a bounded variant for model prompts. Rules score `text` before any cut.
 */
export function readWindow(session, fromSeq, toSeq, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : 12000
  const selfKind = typeof options.selfKind === 'string' ? options.selfKind : 'lazy-memory'
  const lines = []
  for (let seq = fromSeq; seq <= toSeq; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    if (event.type === 'user/message') {
      const message = messageOf(event)
      if (message?.source?.kind === selfKind) continue
      const text = textOf(message)
      if (text !== '') lines.push(`User: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = textOf(messageOf(event))
      if (text !== '') lines.push(`Assistant: ${text}`)
    } else if (event.type === 'tool/result') {
      const text = textOf(messageOf(event)).replace(/\s+/g, ' ')
      const failed = event.data?.isError === true || event.data?.message?.isError === true
      lines.push(`Tool${failed ? ' failed' : ''}: ${text}`)
    }
  }
  const joined = lines.join('\n\n')
  return { text: joined, bounded: truncateMiddle(joined, maxChars), chars: joined.length }
}
