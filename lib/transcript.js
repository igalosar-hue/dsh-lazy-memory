/**
 * Turn reading over the live session log: a finished turn becomes a bounded
 * transcript for distillation, and the latest request header supplies the
 * provider/model route when the plugin does not pin one.
 * @module dsh-lazy-memory/lib/transcript
 */

import { truncateMiddle } from './util.js'

/**
 * Pull the conversation message out of a session event, tolerating both the
 * bare-message and wrapped (`{ message, usage }`) shapes the log can carry.
 * @param {any} event - session event.
 * @returns {any} the message, or undefined.
 */
export function messageOf(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  if (Array.isArray(data.content)) return data
  if (Array.isArray(data.message?.content)) return data.message
  return undefined
}

/**
 * Flatten one message's text blocks.
 * @param {any} message - conversation message.
 * @returns {string} trimmed text (empty when the message has none).
 */
export function textOf(message) {
  if (message === null || typeof message !== 'object') return ''
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Resolve the tool name owning one tool result, from the call map built while
 * scanning the same turn.
 * @param {any} event - `tool/result` session event.
 * @param {Map<string, string>} callNames - callId → tool name.
 * @returns {string} the tool name, or `tool`.
 */
export function toolNameOf(event, callNames) {
  const data = event?.data
  const callId = data?.source?.callId ?? data?.message?.source?.callId
  if (typeof callId === 'string' && callNames.has(callId)) return callNames.get(callId)
  return 'tool'
}

/**
 * Read the newest recorded request header so a distillation call can follow the
 * session's own route when no provider/model is configured.
 * @param {any} session - live session with `seq` and `eventAt`.
 * @returns {{provider?: string, model?: string}} the recorded route, possibly empty.
 */
export function latestSelection(session) {
  const empty = {}
  if (!session || typeof session.eventAt !== 'function') return empty
  const count = typeof session.seq === 'number' ? session.seq : 0
  for (let seq = count - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'request/header') continue
    const config = event.data?.header?.config
    if (config === null || typeof config !== 'object') continue
    const route = {}
    if (typeof config.provider === 'string' && config.provider !== '') route.provider = config.provider
    if (typeof config.model === 'string' && config.model !== '') route.model = config.model
    if (route.provider !== undefined || route.model !== undefined) return route
  }
  return empty
}

/**
 * Collect one turn's readable conversation: user text, assistant text, tool
 * calls and bounded tool results. Plugin-injected context is left out so the
 * plugin never distills its own snapshots back into memory.
 * @param {any} session - live session with `seq` and `eventAt`.
 * @param {number} turn - turn number to collect.
 * `text` is the FULL joined transcript: deterministic distillation must score
 * every line before selecting, so nothing is dropped ahead of scoring. `bounded`
 * is the head/tail-truncated variant reserved for model prompts, which do need
 * a fixed input size. Callers that only need one transcript should prefer `text`
 * and let `deterministicDistill` apply its own output bounds.
 *
 * @param {{maxChars?: number, selfKind?: string}} options - model-prompt bound and this plugin's source kind.
 * @returns {{found: boolean, fromSeq: number, toSeq: number, text: string, bounded: string, chars: number, events: number}}
 *   the full transcript, its bounded variant, and its log range.
 */
export function collectTurn(session, turn, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : 12000
  const selfKind = typeof options.selfKind === 'string' ? options.selfKind : 'lazy-memory'
  const result = { found: false, fromSeq: -1, toSeq: -1, text: '', bounded: '', chars: 0, events: 0 }
  if (!session || typeof session.eventAt !== 'function' || !Number.isSafeInteger(turn) || turn < 1) {
    return result
  }
  const count = typeof session.seq === 'number' ? session.seq : 0
  const callNames = new Map()
  const lines = []
  let current = 0
  for (let seq = 0; seq < count; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    if (event.type === 'turn/start') {
      const started = event.data?.turn
      if (Number.isSafeInteger(started)) current = started
      if (current > turn) break
      continue
    }
    if (current !== turn) continue
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      const name = event.data?.name
      if (typeof callId === 'string' && typeof name === 'string') callNames.set(callId, name)
      continue
    }
    let line
    if (event.type === 'user/message') {
      const message = messageOf(event)
      if (message?.source?.kind === selfKind) continue
      const text = textOf(message)
      if (text === '') continue
      line = `User: ${text}`
    } else if (event.type === 'assistant/message') {
      const text = textOf(messageOf(event))
      if (text === '') continue
      line = `Assistant: ${text}`
    } else if (event.type === 'tool/result') {
      const text = textOf(messageOf(event))
      const name = toolNameOf(event, callNames)
      const failed = event.data?.isError === true || event.data?.message?.isError === true
      if (text === '') {
        line = `Tool(${name}${failed ? ' failed' : ''}): (no text)`
      } else {
        // Flatten whitespace so a tool result stays one scoring line, but keep
        // its FULL text for scoring; the selected bullet is bounded later.
        line = `Tool(${name}${failed ? ' failed' : ''}): ${text.replace(/\s+/g, ' ')}`
      }
    } else {
      continue
    }
    result.found = true
    if (result.fromSeq < 0) result.fromSeq = seq
    result.toSeq = seq
    result.events += 1
    lines.push(line)
  }
  const joined = lines.join('\n\n')
  result.text = joined
  result.bounded = truncateMiddle(joined, maxChars)
  result.chars = joined.length
  return result
}

/**
 * Render the instruction block prepended to a distilled turn.
 * @param {number} turn - turn number being distilled.
 * @param {string} transcript - the turn's transcript.
 * @returns {string} the user message body.
 */
export function renderDistillRequest(turn, transcript) {
  return `Distill turn ${turn} of this working session into durable memory.\n\n`
    + 'Keep only what a future turn would otherwise have to re-derive or might get wrong: '
    + 'decisions and their reasons, established facts (paths, names, versions, commands, '
    + 'constraints), open threads and what they wait on, and the user\'s stated preferences. '
    + 'Drop greetings, restatements, and anything visible in the current request.\n\n'
    + 'Reply with plain bullet points, at most 12, each one line. No preamble, no headings.\n\n'
    + '<transcript>\n'
    + transcript
    + '\n</transcript>'
}
