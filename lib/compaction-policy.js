/**
 * Own-trigger policy for lazy-memory soft compaction.
 *
 * The shipped engine derives its trigger from four numbers on its config:
 *
 *   thresholdTokens = floor(min(W * thresholdRatio, W - output - headroom))
 *   retainTokens    = floor((W - output) * retainRatio)
 *
 * `W` (the adapter context window) and the output reservation are resolved by
 * the engine at call time, so we only need to supply the four policy numbers.
 * They come from lazy-memory's own settings instead of the profile patch; the
 * engine's measurement, retention selection, retries and overflow handling stay
 * untouched.
 *
 * @module dsh-lazy-memory/lib/compaction-policy
 */

/** Bounds for the ratio fields. */
const RATIO_MIN = 0.02
const RATIO_MAX = 0.98

/** Floor for the absolute token cap: below this a threshold is unsafe. */
export const COMPACT_TOKEN_FLOOR = 8192

/**
 * Minimum allowed value for the absolute token cap. A configured value below
 * the floor and above zero is raised to the floor; zero disables the cap.
 * @param {unknown} value - configured token cap.
 * @returns {number} the effective cap, or 0 when disabled.
 */
export function effectiveTokenCap(value) {
  const n = Math.floor(Number(value) || 0)
  if (n <= 0) return 0
  return Math.max(COMPACT_TOKEN_FLOOR, n)
}

/**
 * Merge the absolute token cap into the ratio: `min(ratio, cap / W)` so the
 * smaller of the two thresholds wins. The engine then applies its own
 * `W - output - headroom` cap on top, exactly as shipped.
 * @param {object} fragment - config fragment from {@link engineConfigFromSettings}.
 * @param {object} settings - lazy-memory settings.
 * @param {number} [contextWindow] - resolved adapter context window W.
 * @returns {object} the fragment with the effective ratio applied.
 */
export function withTokenCap(fragment, settings, contextWindow) {
  const cap = effectiveTokenCap(settings.compactThresholdTokens)
  if (cap === 0 || !Number.isFinite(contextWindow) || contextWindow <= 0) return fragment
  const cappedRatio = cap / contextWindow
  if (cappedRatio >= fragment.thresholdRatio) return fragment
  const ratio = Math.max(RATIO_MIN, Math.min(fragment.thresholdRatio, cappedRatio))
  const retainMax = Math.max(RATIO_MIN, ratio - 0.01)
  return {
    ...fragment,
    thresholdRatio: ratio,
    retainRatio: Math.min(fragment.retainRatio, retainMax),
  }
}

/** Clamp a number into [lo, hi], falling back to `fallback` when not finite. */
function clamp(value, lo, hi, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, n))
}

/**
 * Build the engine config fragment that carries our trigger policy.
 *
 * Only the fields the trigger reads are overridden; summarization stays on the
 * routed model (empty pair) so the LLM fallback still works, and per-model
 * overrides are cleared so our ratios win for every route.
 *
 * @param {object} settings - lazy-memory settings (live proxy is fine).
 * @returns {object} BasicCompactionConfig-compatible fragment.
 */
export function engineConfigFromSettings(settings = {}) {
  const ratio = clamp(settings.compactThresholdRatio, RATIO_MIN, RATIO_MAX, 0.6)
  // Keep retention strictly below the threshold or the engine rejects the spec.
  const retainMax = Math.max(RATIO_MIN, ratio - 0.01)
  const retain = clamp(settings.compactRetainRatio, RATIO_MIN, retainMax, Math.min(0.1, retainMax))
  return {
    thresholdRatio: ratio,
    headroomTokens: Math.max(0, Math.floor(Number(settings.compactHeadroomTokens) || 0)),
    // Explicitly clear an absolute retention inherited from the profile: the
    // engine prefers retainTokens over retainRatio when both are present.
    retainTokens: undefined,
    retainRatio: retain,
    summarizationProvider: '',
    summarizationModel: '',
    compactionRetries: Math.max(0, Math.floor(Number(settings.compactRetries) || 0)),
    maxOverflowRetries: Math.max(0, Math.floor(Number(settings.compactOverflowRetries) || 0)),
    modelPolicies: [],
    auto: true,
  }
}

/**
 * Resolve the routed model's context window at compaction-trigger time.
 *
 * Returns a *reason* when resolution fails so callers can surface a warning
 * instead of silently falling back to the ratio-only threshold. A pure helper
 * keeps this testable without bootstrapping the whole plugin.
 *
 * @param {object} input - inputs.
 * @param {any} input.agent - agent supplying the live request header.
 * @param {any} input.llm - host LLM service with `resolveModelInfo`.
 * @returns {Promise<{contextWindow: number|undefined, reason: string|undefined}>}
 *   the resolved window, or a human-readable failure reason.
 */
export async function resolveContextWindow({ agent, llm }) {
  const header = agent?.session?.requestHeader?.()
  const target = header?.config
  if (!target || typeof target.provider !== 'string' || typeof target.model !== 'string'
    || target.provider === '' || target.model === '') {
    return { contextWindow: undefined, reason: 'no routed provider/model on the session' }
  }
  let info
  try {
    info = await llm?.resolveModelInfo?.(target.provider, target.model)
  } catch (error) {
    return { contextWindow: undefined, reason: error instanceof Error ? error.message : String(error) }
  }
  const contextWindow = info?.context?.contextWindow
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { contextWindow: undefined, reason: `${target.provider}/${target.model} reported no context window` }
  }
  return { contextWindow, reason: undefined }
}

/**
 * Pure preview of the resolved budgets for tests and diagnostics.
 *
 * Mirrors the engine math so a user can see when compaction would fire without
 * inspecting the shipped code.
 *
 * @param {object} input - inputs.
 * @param {number} input.contextWindow - adapter-owned capacity W.
 * @param {number} [input.reservedOutput] - output tokens the request reserves.
 * @param {object} input.settings - lazy-memory settings.
 * @returns {{thresholdTokens: number, retainTokens: number} | null} budgets, or
 *   null when the window leaves no usable pressure budget.
 */
export function previewThresholds({ contextWindow, reservedOutput = 0, settings = {} }) {
  const W = Number(contextWindow)
  const O = Math.max(0, Number(reservedOutput) || 0)
  if (!Number.isFinite(W) || W <= 0) return null
  const fragment = withTokenCap(
    engineConfigFromSettings(settings),
    settings,
    contextWindow,
  )
  const messageBudget = W - O
  if (messageBudget <= 0) return null
  const pressureBudget = messageBudget - fragment.headroomTokens
  if (pressureBudget <= 0) return null
  const thresholdTokens = Math.floor(Math.min(W * fragment.thresholdRatio, pressureBudget))
  const retainTokens = Math.floor(messageBudget * fragment.retainRatio)
  if (retainTokens >= thresholdTokens) return null
  return { thresholdTokens, retainTokens }
}
