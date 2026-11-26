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

/**
 * Retention floor, deliberately *below* {@link RATIO_MIN}.
 *
 * The engine rejects a spec whose retention is not strictly below the threshold.
 * A retention floor equal to the threshold floor made that impossible to satisfy
 * once the absolute token cap pinned the threshold to its minimum: both numbers
 * collapsed to 0.02 and every trigger was rejected. Keeping the retention floor
 * at half the threshold floor leaves room for the gap below.
 * @type {number}
 */
const RETAIN_MIN = RATIO_MIN / 2

/** Minimum distance kept between retention and threshold. */
const RETAIN_GAP = 0.01

/**
 * Clamp a retention ratio to `[RETAIN_MIN, threshold - RETAIN_GAP]`, so the
 * result is always strictly below the threshold.
 * @param {number} threshold - the threshold ratio in effect.
 * @param {unknown} desired - configured retention ratio.
 * @param {number} [fallback] - used when `desired` is not finite.
 * @returns {number} a retention ratio strictly below `threshold`.
 */
function retainBelow(threshold, desired, fallback = 0.1) {
  const ceiling = Math.max(RETAIN_MIN, threshold - RETAIN_GAP)
  const n = Number(desired)
  const base = Number.isFinite(n) ? n : fallback
  const clamped = Math.max(RETAIN_MIN, Math.min(ceiling, base))
  // Belt and braces: a future change to RATIO_MIN must not be able to resurrect
  // `retain === threshold`, which the engine treats as an invalid spec.
  return clamped < threshold ? clamped : RETAIN_MIN
}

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
 * `W - output - headroom` cap on top, exactly as shipped. Retention is re-derived
 * against the capped threshold so the two stay strictly ordered (see
 * {@link retainBelow}).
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
  return {
    ...fragment,
    thresholdRatio: ratio,
    retainRatio: retainBelow(ratio, fragment.retainRatio),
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
  const retain = retainBelow(ratio, settings.compactRetainRatio)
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
