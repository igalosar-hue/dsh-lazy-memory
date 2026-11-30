/**
 * Tunable defaults and validation, kept free of every import so the unit tests
 * can load it without the host's module resolution.
 * @module dsh-lazy-memory/lib/settings
 */

import { bool, isPlainObject, positiveNumber, readString } from './util.js'

/** Keys whose values are coarse buckets: integer 0..3. */
const BUCKET_KEYS = new Set([
  'trivialFloor', 'fullScanPredictedMin', 'fullScanDesireMin',
  'orphanImportanceThreshold', 'pruneCandidateImportanceMax', 'gcMaxImportance',
  'extensionMinNeighborValue', 'delegatedMinImportance',
])

/** Keys that accept a finite float ratio (not an integer). */
const RATIO_KEYS = new Set([
  'compactThresholdRatio', 'compactRetainRatio',
  'activationDecay', 'archiveActivationMax', 'indexExternalMaxRatio', 'indexColdMaxRatio',
])

/**
 * Coerce one field to the type of its default.
 * @param {string} key - field name.
 * @param {unknown} value - raw value, already unwrapped from a config ref.
 * @returns {unknown} the usable value.
 */
function coerce(key, value) {
  const fallback = DEFAULTS[key]
  if (value === undefined) return fallback
  if (typeof fallback === 'boolean') return bool(value, fallback)
  if (RATIO_KEYS.has(key)) {
    return typeof value === 'number' && Number.isFinite(value)
      && value >= (MINIMUMS[key] ?? 0) && value <= 1 ? value : fallback
  }
  if (BUCKET_KEYS.has(key)) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3
      ? value
      : fallback
  }
  if (typeof fallback === 'number') return positiveNumber(value, fallback, MINIMUMS[key] ?? 0)
  return readString(value, fallback)
}

/**
 * Field defaults, in the order the settings form shows the hot ones.
 * @type {Readonly<Record<string, unknown>>}
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  distillOnTurnEnd: true,
  // Children inherit the parent's workspace, so their nodes land in the SHARED
  // folder space and are visible to the parent as workspace memory. On by
  // default: a child's findings are usually worth keeping. The low-value floor
  // below stops trivial child turns from filling the index with noise.
  distillDelegatedSessions: true,
  delegatedMinImportance: 1,
  // How finished turns become memory. Rules are deterministic and free;
  // `hybrid` falls back to the LLM only when rules produce too little;
  // `model` keeps the original always-LLM behaviour.
  distillMode: 'rules',
  distillRuleMinChars: 80,
  provider: '',
  model: '',
  maxOutputTokens: 1200,
  timeoutMs: 60000,
  minTurnChars: 400,
  maxTranscriptChars: 12000,
  observerConcurrency: 1,
  injectEnabled: true,
  // Standing system-prompt cue to consult the injected index during work.
  // Static text only, so the system prompt stays byte-identical and cached.
  memoryGuidanceEnabled: true,
  injectOnChangeOnly: true,
  injectMaxTokens: 800,
  memoryMaxTokens: 400,
  maxActiveBlocks: 8,
  keepBlocks: 200,
  storageBackend: '',
  memoryScope: 'home',
  memoryDir: '.dsh-memory',
  workspaceMigrate: true,
  workspaceGitignore: true,
  // Tiered memory + standalone compaction. The deterministic gate is on by
  // default; tiered injection is the only path.
  injectIndexMaxTokens: 1500,
  indexMaxNodes: 40,
  // Keep mechanical residue (timestamp lines, harness boilerplate, narration
  // with no durable signal) out of the injected surface index. Stored nodes are
  // untouched and remain reachable via recall/search; set false to show all.
  hideNoiseInIndex: true,
  recallMaxChars: 4000,
  sourceMaxChars: 8000,
  chainDepth: 3,
  searchLimit: 5,
  tagMinLength: 3,
  autoLinkTurns: true,
  autoRelatedLinks: true,
  relatedLinksMax: 3,
  batchStrategy: 'step',
  batchMaxPerTurn: 8,
  batchMinChars: 400,
  batchStepsPerNode: 1,
  // Importance, desire, and thresholds are coarse buckets 0..3, not 0..1
  // scores. Desire maps to max hops via DESIRE_HOPS (3→8, 2→4, 1→2, 0→1).
  trivialFloor: 1,
  trivialGiveupHops: 5,
  fullScanPredictedMin: 3,
  fullScanDesireMin: 3,
  fullScanBudget: 500,
  // Mechanical-importance floor knobs (non-LLM baseline).
  floorRecencyWindowMs: 86400000,
  floorRefThreshold: 1,
  floorInjectThreshold: 2,
  floorMaxBucket: 1,
  maintenanceOnLoad: true,
  legacyBackfillOnLoad: true,
  orphanMinAgeMs: 604800000,
  orphanImportanceThreshold: 2,
  pruneCandidateMissThreshold: 3,
  pruneCandidateImportanceMax: 0,
  maintenanceReportLimit: 100,
  // Opt-in expiry for cold, low-value, archived session memory. Dry-run by default.
  gcEnabled: false,
  gcDryRun: true,
  gcUnseenMs: 2592000000,
  gcMaxImportance: 0,
  gcRequireArchived: true,
  gcMaxPerRun: 20,
  softCompaction: false,
  // Soft compaction for delegated sessions is a SEPARATE opt-in: a child that
  // hits its own context limit would otherwise run our node checkpoints on a
  // session whose trigger/window resolution has not been tested live.
  compactDelegatedSessions: false,
  compactStoreRegion: true,
  compactSummaryMinNodes: 2,
  compactSummaryMinChars: 240,
  compactSummaryMaxChars: 3000,
  compactFallbackToModel: true,
  compactOwnTrigger: true,
  compactThresholdRatio: 0.6,
  compactThresholdTokens: 0,
  compactHeadroomTokens: 16384,
  compactRetainRatio: 0.1,
  compactRetries: 1,
  compactOverflowRetries: 1,
  // Deterministic gate: four tiers, activation, reminders, and lookup limits.
  // On by default; tiered injection is the only path.
  tieringEnabled: true,
  // Empty shares per working folder: sessions opened in the same directory see
  // each other's nodes. Set a name only to share across different folders.
  memorySpaceId: '',
  activationDecay: 0.15,
  shortMaxNodes: 8,
  shortMaxTokens: 4000,
  shortMinNodes: 1,
  shortBudgetPerOwner: true,
  // Rank activation on each session's own usage signals instead of the global
  // totals, so memory hot in one session is not ranked hot in another.
  perSessionUsage: true,
  indexExternalMaxNodes: 4,
  indexExternalMaxRatio: 0.15,
  // Maturity-aware external slot: cold sessions may fill most of the index with
  // workspace memory, mature sessions reserve none (stale neighbour memory).
  indexColdOwnMax: 3,
  indexMatureOwnMin: 12,
  indexColdMaxNodes: 20,
  indexColdMaxRatio: 1,
  indexMatureMaxNodes: 0,
  sessionSeenMax: 500,
  sessionGcUnseenMs: 2592000000,
  archiveAfterMs: 2592000000,
  archiveActivationMax: 0.2,
  archiveMissMin: 3,
  archiveImportanceMax: 0,
  reminderEveryNSteps: 6,
  reminderCooldownSteps: 12,
  reminderMaxNodes: 3,
  reminderMaxTokens: 300,
  reminderMaxPerWindow: 2,
  budgetWindowSteps: 8,
  maxRecallsPerStep: 2,
  maxTraceNodesPerWindow: 8,
  maxBodyTokensPerStep: 1500,
  // Explicit, hard-capped budget extensions. Off by default; the model must
  // ask with extend:true, and only a node with high-value unvisited neighbours
  // can qualify. Never extends the trace-walk budget.
  extensionEnabled: false,
  extensionMinNeighborValue: 2,
  extensionMinNeighbors: 1,
  extensionMaxPerStep: 1,
  extensionBodyTokens: 1000,
})

/**
 * Smallest usable value per numeric field.
 * @type {Readonly<Record<string, number>>}
 */
const MINIMUMS = Object.freeze({
  maxOutputTokens: 64,
  timeoutMs: 5000,
  minTurnChars: 0,
  distillRuleMinChars: 0,
  maxTranscriptChars: 1000,
  observerConcurrency: 1,
  injectMaxTokens: 100,
  memoryMaxTokens: 100,
  maxActiveBlocks: 1,
  keepBlocks: 1,
  injectIndexMaxTokens: 100,
  indexMaxNodes: 1,
  recallMaxChars: 500,
  sourceMaxChars: 500,
  chainDepth: 1,
  searchLimit: 1,
  tagMinLength: 1,
  batchMaxPerTurn: 1,
  batchMinChars: 0,
  batchStepsPerNode: 1,
  trivialGiveupHops: 1,
  fullScanBudget: 1,
  floorRecencyWindowMs: 0,
  floorRefThreshold: 1,
  floorInjectThreshold: 1,
  floorMaxBucket: 3,
  orphanMinAgeMs: 0,
  orphanImportanceThreshold: 0,
  pruneCandidateMissThreshold: 1,
  pruneCandidateImportanceMax: 0,
  maintenanceReportLimit: 1,
  gcUnseenMs: 0,
  gcMaxImportance: 0,
  gcMaxPerRun: 1,
  compactSummaryMinNodes: 1,
  compactSummaryMinChars: 0,
  compactSummaryMaxChars: 200,
  compactThresholdRatio: 0.05,
  compactThresholdTokens: 0,
  compactHeadroomTokens: 0,
  compactRetainRatio: 0.01,
  compactRetries: 0,
  compactOverflowRetries: 0,
  activationDecay: 0,
  archiveActivationMax: 0,
  shortMaxNodes: 1,
  shortMaxTokens: 100,
  shortMinNodes: 1,
  shortBudgetPerOwner: false,
  perSessionUsage: false,
  indexExternalMaxNodes: 0,
  indexExternalMaxRatio: 0,
  indexColdOwnMax: 0,
  indexMatureOwnMin: 1,
  indexColdMaxNodes: 0,
  indexColdMaxRatio: 0,
  indexMatureMaxNodes: 0,
  sessionSeenMax: 1,
  sessionGcUnseenMs: 0,
  archiveAfterMs: 0,
  archiveMissMin: 1,
  archiveImportanceMax: 0,
  reminderEveryNSteps: 1,
  reminderCooldownSteps: 1,
  reminderMaxNodes: 1,
  reminderMaxTokens: 50,
  reminderMaxPerWindow: 1,
  budgetWindowSteps: 1,
  maxRecallsPerStep: 1,
  maxTraceNodesPerWindow: 1,
  maxBodyTokensPerStep: 100,
  extensionMinNeighborValue: 0,
  extensionMinNeighbors: 1,
  extensionMaxPerStep: 1,
  extensionBodyTokens: 100,
  delegatedMinImportance: 0,
})

/**
 * Validate the row's config, failing the load on an unusable value.
 * @param {unknown} raw - the row's `config` mapping, whose volatile fields may be refs.
 * @returns {object} the validated settings.
 * @throws when a supplied value is present but unusable.
 */
export function validateConfig(raw) {
  const source = isPlainObject(raw) ? raw : {}
  const settings = {}
  for (const key of Object.keys(DEFAULTS)) {
    const rawValue = source[key]
    // Volatile fields arrive as refs; ordinary fields arrive as plain values.
    const unwrapped = typeof rawValue?.get === 'function' ? rawValue.get() : rawValue
    settings[key] = coerce(key, unwrapped)
  }
  if (settings.provider === '' !== (settings.model === '')) {
    throw new Error('`provider` and `model` must be set together, or both left empty to follow the session route')
  }
  if (settings.memoryScope !== 'home' && settings.memoryScope !== 'workspace') {
    throw new Error(`\`memoryScope\` must be "home" or "workspace", not "${settings.memoryScope}"`)
  }
  if (settings.memoryDir.trim() === '') {
    throw new Error('`memoryDir` must not be empty; use ".dsh-memory" for the default folder name')
  }
  const enums = {
    distillMode: ['rules', 'hybrid', 'model'],
    batchStrategy: ['step'],
  }
  for (const [key, allowed] of Object.entries(enums)) {
    if (!allowed.includes(settings[key])) {
      throw new Error(`\`${key}\` must be ${allowed.map(value => `"${value}"`).join(' or ')}, not "${settings[key]}"`)
    }
  }
  return settings
}

/**
 * A live view over the row's config: volatile fields are re-read on every
 * access, so a settings-form edit applies without a reload.
 * @param {unknown} raw - the row's `config` mapping.
 * @returns {object} the settings view.
 * @throws when the initial values are unusable.
 */
export function liveSettings(raw) {
  const source = isPlainObject(raw) ? raw : {}
  const initial = validateConfig(source)
  return new Proxy(initial, {
    get(target, key) {
      if (typeof key !== 'string' || !(key in DEFAULTS)) return Reflect.get(target, key)
      const rawValue = source[key]
      const unwrapped = typeof rawValue?.get === 'function' ? rawValue.get() : rawValue
      return coerce(key, unwrapped)
    },
  })
}
