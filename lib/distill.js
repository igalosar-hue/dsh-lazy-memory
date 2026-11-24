/**
 * One distillation call: prompt in, bounded bullet list out.
 *
 * The call is ordinary model traffic through the host `llm` service, so it
 * honors the session's own adapters, retry policy, and credentials. It runs off
 * the turn path and is bounded by a timeout and by the caller's abort signal.
 * @module dsh-lazy-memory/lib/distill
 */

import { bound } from './util.js'
import { latestSelection, renderDistillRequest } from './transcript.js'

/** System instruction for the distillation call. */
export const DISTILL_SYSTEM = 'You distill one turn of a coding session into durable memory that a later turn can rely on. '
  + 'Be terse and concrete. Keep identifiers, paths, versions, commands, decisions, and open threads; '
  + 'drop greetings, restatements, and narration. Never invent facts. '
  + 'Answer with plain single-line bullet points and nothing else.'

/** Largest accepted distillation result, in characters. */
const MAX_RESULT_CHARS = 4000

/**
 * Turn raw model output into a clean bullet list.
 * @param {string} raw - accumulated text deltas.
 * @returns {string} cleaned bullets, or an empty string.
 */
export function cleanupDistillation(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.replace(/\r\n/g, '\n').trim()
  text = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '').trim()
  const lines = text.split('\n').map(line => line.trim())
  const bullets = []
  for (const line of lines) {
    if (line === '') continue
    if (/^(here is|here are|sure[,!:])/i.test(line)) continue
    bullets.push(line.startsWith('-') || line.startsWith('*') ? `- ${line.slice(1).trim()}` : `- ${line}`)
    if (bullets.length >= 12) break
  }
  return bound(bullets.join('\n').trim(), MAX_RESULT_CHARS)
}

/**
 * Resolve the provider/model route for a distillation call.
 * @param {{provider?: string, model?: string}} config - pinned route, empty to follow the session.
 * @param {any} session - live session whose latest request header is the fallback.
 * @returns {{provider: string, model: string}} the resolved route.
 * @throws when neither the config nor the session history names one.
 */
export function resolveRoute(config, session) {
  const recorded = latestSelection(session)
  const provider = typeof config?.provider === 'string' && config.provider !== ''
    ? config.provider
    : recorded.provider
  const model = typeof config?.model === 'string' && config.model !== ''
    ? config.model
    : recorded.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    throw new Error('no provider/model route: set `provider` and `model`, or distill after one recorded request')
  }
  return { provider, model }
}

/**
 * Run one distillation, with one wider retry when an adapter spends the whole
 * output budget on reasoning and returns no text.
 * @param {object} input - call inputs.
 * @param {any} input.llm - the host `llm` service.
 * @param {{timeoutMs: number, maxOutputTokens: number}} input.config - bounds.
 * @param {number} input.turn - distilled turn number.
 * @param {string} input.transcript - the turn's bounded transcript.
 * @param {string} input.provider - route provider.
 * @param {string} input.model - route model.
 * @param {AbortSignal} [input.signal] - caller cancellation.
 * @returns {Promise<{text: string, provider: string, model: string}>} the distillation.
 * @throws on timeout, cancellation, adapter failure, or an empty result.
 */
export async function runDistillation(input) {
  const controller = new AbortController()
  const timeoutMs = Number.isFinite(input.config?.timeoutMs) ? input.config.timeoutMs : 60000
  const timer = setTimeout(() => {
    controller.abort(new Error(`distillation timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  if (typeof timer?.unref === 'function') timer.unref()
  const outer = input.signal
  const onAbort = () => controller.abort(outer?.reason)
  if (outer !== undefined && outer !== null) {
    if (outer.aborted) controller.abort(outer.reason)
    else outer.addEventListener('abort', onAbort, { once: true })
  }
  const budget = Number.isFinite(input.config?.maxOutputTokens) ? input.config.maxOutputTokens : 1200
  try {
    const first = await attempt(input, controller.signal, budget)
    if (first.text !== '') return { text: first.text, provider: input.provider, model: input.model }
    if (first.failure !== undefined) throw first.failure
    const wider = Math.max(budget * 2, 1600)
    const second = await attempt(input, controller.signal, wider)
    if (second.text !== '') return { text: second.text, provider: input.provider, model: input.model }
    if (second.failure !== undefined) throw second.failure
    throw new Error(second.diagnostic)
  } finally {
    clearTimeout(timer)
    if (outer !== undefined && outer !== null) outer.removeEventListener('abort', onAbort)
  }
}

/**
 * One model call, collecting text from both incremental deltas and terminal
 * text blocks (some adapters only emit the latter).
 * @param {object} input - call inputs.
 * @param {AbortSignal} signal - fused cancellation.
 * @param {number} maxTokens - this attempt's output budget.
 * @returns {Promise<{text: string, failure?: Error, diagnostic: string}>} the attempt result.
 */
async function attempt(input, signal, maxTokens) {
  const stream = input.llm.stream({
    provider: input.provider,
    model: input.model,
    system: DISTILL_SYSTEM,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: renderDistillRequest(input.turn, input.transcript) }],
    }],
    maxTokens,
    signal,
  })
  let deltas = ''
  let terminal = ''
  let sawDelta = false
  let reasoningChars = 0
  let finishKind = 'none'
  let failure
  for await (const chunk of stream) {
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
      sawDelta = true
      deltas += chunk.text
      continue
    }
    if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      reasoningChars += chunk.text.length
      continue
    }
    if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      if (!sawDelta) terminal += chunk.block.text
      continue
    }
    if (chunk?.type !== 'finish') continue
    finishKind = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : 'unknown'
    if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') failure = chunk.reason.failure
  }
  if (signal.aborted) {
    return { text: '', failure: new Error('distillation aborted'), diagnostic: 'cancelled' }
  }
  if (failure !== undefined) {
    const code = typeof failure?.code === 'string' ? failure.code : 'unknown'
    const message = typeof failure?.message === 'string' ? failure.message : 'model call failed'
    return { text: '', failure: new Error(`distillation failed: ${message} (${code})`), diagnostic: 'model error' }
  }
  const text = cleanupDistillation(deltas !== '' ? deltas : terminal)
  const diagnostic = `distillation produced no text (finish=${finishKind}, budget=${maxTokens} tokens, `
    + `reasoning≈${reasoningChars} chars). Raise \`maxOutputTokens\` or pin a non-reasoning \`model\`.`
  return { text, diagnostic }
}
