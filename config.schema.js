/**
 * Settings schema for the Plugins page form.
 *
 * The host projects this schema into a settings form, so the field names must
 * match {@link module:dsh-lazy-memory/lib/settings.DEFAULTS} exactly. Fields
 * marked `.volatile()` are re-read from the live config ref on every access,
 * which lets the form apply an edit without restarting the plugin; the rest
 * take effect when the row reloads.
 * @module dsh-lazy-memory/config.schema
 */

import z from '@deepseek-ai/schemastery'

/** Settings form schema; also the loader's validation contract. */
export const Config = z.object({
  enabled: z.boolean().default(true)
    .description('Distil finished turns and render the active set. Off leaves the profile untouched.'),
  distillOnTurnEnd: z.boolean().default(true).volatile()
    .description('Distil every finished turn in the background.'),
  distillDelegatedSessions: z.boolean().default(true).volatile()
    .description('Also distil subagent sessions. Children inherit the workspace, so their nodes go into the SHARED folder space and are visible to the parent as workspace memory.'),
  delegatedMinImportance: z.number().min(0).max(3).step(1).default(1).volatile()
    .description('Importance bucket (0-3) a delegated turn must reach to produce a memory node; lower-scoring child turns are skipped.'),
  distillMode: z.union([z.const('rules'), z.const('hybrid'), z.const('model')]).default('rules').volatile()
    .description('How a finished turn becomes memory: deterministic rules (free, offline), '
      + 'rules with an LLM fallback when too thin, or always LLM.'),
  distillRuleMinChars: z.number().default(80).volatile()
    .description('In hybrid mode, use the LLM only when rule output is shorter than this.'),
  provider: z.string().default('').volatile()
    .description('Model provider for distillation. Leave empty to follow the session route.'),
  model: z.string().default('').volatile()
    .description('Model for distillation. Leave empty to follow the session route.'),
  maxOutputTokens: z.number().default(1200).volatile()
    .description('Output budget for one distillation.'),
  injectEnabled: z.boolean().default(true).volatile()
    .description('Render the active blocks and memories into the next step.'),
  memoryGuidanceEnabled: z.boolean().default(true).volatile()
    .description('Add a static system-prompt cue to consult the injected memory index during work.'),
  injectOnChangeOnly: z.boolean().default(true).volatile()
    .description('Inject only when the active set changed, instead of on every step.'),
  injectMaxTokens: z.number().default(800).volatile()
    .description('Token budget for swapped-in blocks.'),
  memoryMaxTokens: z.number().default(400).volatile()
    .description('Token budget for permanent memories.'),
  maxActiveBlocks: z.number().default(8).volatile()
    .description('Largest number of blocks rendered at once.'),
  minTurnChars: z.number().default(400).volatile()
    .description('Skip turns shorter than this many characters.'),
  timeoutMs: z.number().default(60000)
    .description('Give up on one distillation after this many milliseconds.'),
  maxTranscriptChars: z.number().default(12000)
    .description('Longest turn transcript handed to the distillation model.'),
  observerConcurrency: z.number().default(1)
    .description('How many distillations may run at once. Clamped to at least 1: a zero would stall the queue forever.'),
  keepBlocks: z.number().default(200).volatile()
    .description('How many non-active blocks to keep before pruning the oldest.'),
  storageBackend: z.string().default('')
    .description('Force the home record store backend: `sqlite` (default) or `json`. Empty auto-selects. '
      + 'Forcing `json` makes an existing SQLite store invisible, so switch back to see it again.'),
  memoryScope: z.union([z.const('home'), z.const('workspace')]).default('home')
    .description('Where the store lives: the profile storage service (`home`) or a folder inside each '
      + "session's working directory (`workspace`). Sharing is the same in both: sessions in one folder "
      + 'share memory. Changing it reloads the row\'s effect.'),
  memoryDir: z.string().default('.dsh-memory')
    .description('Folder used by `workspace` scope. A relative path joins the session working directory.'),
  workspaceMigrate: z.boolean().default(true)
    .description('Copy the home store permanent memories into a workspace store the first time it is created.'),
  workspaceGitignore: z.boolean().default(true)
    .description('Write `.gitignore` next to a workspace store so memory is not committed by accident.'),
  // Tiered memory + standalone compaction. Tiered is the only injection path;
  // the deterministic gate is on by default for new profiles.
  injectIndexMaxTokens: z.number().default(1500).volatile()
    .description('Token budget for the tiered memory index.'),
  indexMaxNodes: z.number().default(40).volatile()
    .description('Largest number of index lines shown at once.'),
  hideNoiseInIndex: z.boolean().default(true).volatile()
    .description('Hide mechanical residue (timestamp lines, harness boilerplate, narration) from the injected index.'),
  recallMaxChars: z.number().default(4000).volatile()
    .description('Maximum characters returned by one node recall.'),
  sourceMaxChars: z.number().default(8000).volatile()
    .description('Maximum characters returned by one source-range read.'),
  chainDepth: z.number().default(3).volatile()
    .description('Deprecated and ignored: link ids are always listed in full, bounded by characters.'),
  searchLimit: z.number().default(5).volatile()
    .description('Maximum keyword-search results; search is the fallback, so this stays small.'),
  tagMinLength: z.number().default(3).volatile()
    .description('Shortest keyword kept by the local tag tokenizer.'),
  autoLinkTurns: z.boolean().default(true).volatile()
    .description('Link consecutive episode nodes into a prev/next chain.'),
  autoRelatedLinks: z.boolean().default(true).volatile()
    .description('Link new nodes to recent nodes that share tags, giving traversal real branches.'),
  relatedLinksMax: z.number().default(3).volatile()
    .description('Maximum related edges written per node, to bound graph fan-out.'),
  batchStrategy: z.const('step').default('step').volatile()
    .description('Step batching is the only strategy: each turn splits into consecutive step groups.'),
  batchMaxPerTurn: z.number().default(8).volatile()
    .description('Maximum nodes created from a single turn.'),
  batchMinChars: z.number().default(400).volatile()
    .description('Steps smaller than this merge into a neighbour.'),
  batchStepsPerNode: z.number().min(1).step(1).default(1).volatile()
    .description('Steps grouped per node in step strategy: 1 keeps one node per step; higher groups N consecutive steps.'),
  // Importance, desire and thresholds are coarse buckets 0..3. Desire maps to
  // a hop budget deterministically (3→8, 2→4, 1→2, 0→1); there is no continuous
  // decay or model-calibrated score.
  trivialFloor: z.number().min(0).max(3).step(1).default(1).volatile()
    .description('Predicted-value bucket at or below which a long trace gives up (0-3).'),
  trivialGiveupHops: z.number().default(5).volatile()
    .description('Hops after which a trivial-looking target is given up on.'),
  fullScanPredictedMin: z.number().min(0).max(3).step(1).default(3).volatile()
    .description('Predicted-value bucket that qualifies a lookup for a full scan (0-3).'),
  fullScanDesireMin: z.number().min(0).max(3).step(1).default(3).volatile()
    .description('Desire bucket that qualifies a lookup for a full scan (0-3).'),
  fullScanBudget: z.number().default(500).volatile()
    .description('Maximum nodes a single full scan may examine.'),
  // Mechanical importance floor (non-LLM): the model may only raise above it.
  floorRecencyWindowMs: z.number().default(86400000)
    .description('A node accessed within this window gains one importance floor bucket.'),
  floorRefThreshold: z.number().default(1)
    .description('Incoming link count that gains one importance floor bucket.'),
  floorInjectThreshold: z.number().default(2)
    .description('Legacy re-injection threshold; retained for config compatibility but no longer scored (the floor must not feed on index injection).'),
  floorMaxBucket: z.number().min(0).max(3).step(1).default(1)
    .description('Maximum bucket the mechanical floor may add. Keep at 1 so text-derived importance discriminates; raise only to restore legacy additive behaviour.'),
  // Maintenance is a manual operation. Only the cheap, read-only report runs
  // automatically; clearing memory is always an explicit user/tool action.
  maintenanceOnLoad: z.boolean().default(true)
    .description('Print a cheap, read-only maintenance summary on load. Never deletes.'),
  legacyBackfillOnLoad: z.boolean().default(true)
    .description('Re-home legacy per-session memory into its folder space on load, so one workspace sees its own history. Never merges different folders.'),
  maintenanceReportLimit: z.number().default(100).volatile()
    .description('Maximum ids listed in a maintenance report.'),
  gcEnabled: z.boolean().default(false).volatile()
    .description('Opt into node expiry. Off by default; nothing is ever deleted automatically.'),
  gcDryRun: z.boolean().default(true).volatile()
    .description('When true, the GC action reports candidates but deletes nothing.'),
  gcUnseenMs: z.number().default(2592000000).volatile()
    .description('How long a session must be unseen before its scoped nodes may expire.'),
  gcMaxImportance: z.number().min(0).max(3).step(1).default(0).volatile()
    .description('Importance ceiling for expiry (0-3). Higher-value nodes are never expired.'),
  gcRequireArchived: z.boolean().default(true).volatile()
    .description('Only allow expiry of already-archived nodes.'),
  gcMaxPerRun: z.number().min(1).default(20).volatile()
    .description('Maximum nodes a single GC run may delete.'),
  orphanImportanceThreshold: z.number().min(0).max(3).step(1).default(2)
    .description('Orphans at or above this importance bucket are preserved (0-3).'),
  pruneCandidateImportanceMax: z.number().min(0).max(3).step(1).default(0)
    .description('Importance bucket ceiling for a prune candidate (0-3). Manual only.'),
  pruneCandidateMissThreshold: z.number().default(3)
    .description('Misses above which an orphan is listed as a prune candidate. Manual only.'),
  orphanMinAgeMs: z.number().default(604800000)
    .description('Age before an unreachable node may be considered an orphan.'),
  // Soft compaction: temporary, reversible takeover of compaction-basic's
  // summarize() hook. The default plugin is never disabled or reconfigured.
  softCompaction: z.boolean().default(false).volatile()
    .description('Use a memory-native, model-free checkpoint when compaction runs. Reversible, applies live.'),
  compactDelegatedSessions: z.boolean().default(false).volatile()
    .description('Separate opt-in: also apply soft compaction inside subagent sessions. Off by default because child trigger/window resolution is not yet verified live.'),
  compactStoreRegion: z.boolean().default(true).volatile()
    .description('Persist the region compaction discards as a lazy-memory node, so nothing compacted is lost.'),
  compactSummaryMinNodes: z.number().default(2).volatile()
    .description('Fewest usable memory nodes before a model-free checkpoint is trusted; below this falls back to the LLM.'),
  compactSummaryMinChars: z.number().default(240).volatile()
    .description('Least abstract/body material before a model-free checkpoint is trusted.'),
  compactSummaryMaxChars: z.number().default(3000).volatile()
    .description('Character cap for the memory-native summary that replaces a compacted region.'),
  compactFallbackToModel: z.boolean().default(true).volatile()
    .description('Allow the shipped LLM summarizer when node material is too thin. '
      + 'Off means compaction stays deterministic even then: a thin node checkpoint replaces the region.'),
  compactOwnTrigger: z.boolean().default(true).volatile()
    .description('Use lazy-memory thresholds instead of compaction-basic config. Off keeps the engine defaults.'),
  compactThresholdRatio: z.number().min(0.05).max(1).default(0.6).volatile()
    .description('Context-window fraction that triggers compaction (own trigger).'),
  compactThresholdTokens: z.number().default(0).volatile()
    .description('Absolute token cap for the trigger: the smaller of this and the ratio threshold wins. '
      + '0 disables the cap; any positive value below 8192 is raised to 8192.'),
  compactHeadroomTokens: z.number().default(16384).volatile()
    .description('Headroom reserved beyond the routed output cap (own trigger).'),
  compactRetainRatio: z.number().default(0.1).volatile()
    .description('Recent message tail retained verbatim as a window fraction (own trigger).'),
  compactRetries: z.number().default(1).volatile()
    .description('Extra compaction attempts when pressure stays above threshold.'),
  compactOverflowRetries: z.number().default(1).volatile()
    .description('Retries after a confirmed context-window overflow.'),
  // Deterministic gate: four storage tiers, ACT-R-style activation, reminders,
  // and frequency limits on model-facing lookups. On by default.
  tieringEnabled: z.boolean().default(true).volatile()
    .description('Run the deterministic tier/activation/reminder gate.'),
  memorySpaceId: z.string().default('')
    .description('Explicit shared-space name. Empty shares memory per working folder, so sessions in the same directory see each other.'),
  activationDecay: z.number().default(0.15).volatile()
    .description('How quickly unaccessed memory cools: higher means faster decay.'),
  shortMaxNodes: z.number().default(8).volatile()
    .description('Maximum short-tier nodes; the rest are demoted to long.'),
  shortMaxTokens: z.number().default(4000).volatile()
    .description('Maximum short-tier injected tokens.'),
  shortMinNodes: z.number().default(1).volatile()
    .description('Minimum short-tier nodes always retained.'),
  shortBudgetPerOwner: z.boolean().default(true).volatile()
    .description('Budget short-tier nodes per owning session so shared spaces cannot demote a neighbour. '
      + 'Permanent nodes join the running session\'s budget rather than getting one of their own.'),
  perSessionUsage: z.boolean().default(true).volatile()
    .description('Rank activation on each session\'s own usage signals instead of global totals, so memory '
      + 'heavily used in one session is not ranked as hot in another.'),
  indexExternalMaxNodes: z.number().default(4).volatile()
    .description('Maximum other-session nodes reserved in each session\'s index.'),
  indexExternalMaxRatio: z.number().default(0.15).volatile()
    .description('Fraction of the index budget reserved for other-session nodes in a steady session.'),
  indexColdOwnMax: z.number().default(3).volatile()
    .description('Own-node count at or below which the index is cold and favours workspace memory.'),
  indexMatureOwnMin: z.number().default(12).volatile()
    .description('Own-node count at or above which the index is mature and drops external memory.'),
  indexColdMaxNodes: z.number().default(20).volatile()
    .description('Maximum other-session nodes on a cold start.'),
  indexColdMaxRatio: z.number().default(1).volatile()
    .description('Fraction of the index budget other-session nodes may use on a cold start.'),
  indexMatureMaxNodes: z.number().default(0).volatile()
    .description('Other-session nodes reserved once the session is mature (0 disables the slot).'),
  sessionSeenMax: z.number().default(500).volatile()
    .description('Maximum session last-seen records kept for scope-aware maintenance.'),
  sessionGcUnseenMs: z.number().default(2592000000).volatile()
    .description('Age after an unseen session\'s scoped nodes become GC candidates.'),
  archiveAfterMs: z.number().default(2592000000).volatile()
    .description('Age before a low-value long-tier node may be archived.'),
  archiveActivationMax: z.number().default(0.2).volatile()
    .description('Activation at or below which an old, unused node is archived.'),
  archiveMissMin: z.number().default(3).volatile()
    .description('Misses required before a long-tier node is archived.'),
  archiveImportanceMax: z.number().min(0).max(3).step(1).default(0).volatile()
    .description('Importance ceiling for archiving (0-3).'),
  reminderEveryNSteps: z.number().default(6).volatile()
    .description('Emit a short-tier reminder every N gate steps.'),
  reminderCooldownSteps: z.number().default(12).volatile()
    .description('Minimum steps before the same node can be reminded again.'),
  reminderMaxNodes: z.number().default(3).volatile()
    .description('Maximum nodes in one periodic reminder.'),
  reminderMaxTokens: z.number().default(300).volatile()
    .description('Token budget for one periodic reminder.'),
  reminderMaxPerWindow: z.number().default(2).volatile()
    .description('Maximum reminders within the sliding step window.'),
  budgetWindowSteps: z.number().default(8).volatile()
    .description('Length of the sliding step window for lookup and reminder budgets; independent of turn length.'),
  maxRecallsPerStep: z.number().default(2).volatile()
    .description('Maximum recall/trace calls per step.'),
  maxTraceNodesPerWindow: z.number().default(8).volatile()
    .description('Maximum nodes a trace may visit within the sliding step window (charged per visited node). Must be at least 8 for a desire-3 trace to run.'),
  maxBodyTokensPerStep: z.number().default(1500).volatile()
    .description('Maximum body tokens a model may load in one step.'),
  extensionEnabled: z.boolean().default(false).volatile()
    .description('Allow explicit, hard-capped budget extensions when a node has high-value unvisited neighbours.'),
  extensionMinNeighborValue: z.number().min(0).max(3).step(1).default(2).volatile()
    .description('Minimum effective value a neighbour must have to justify an extension (0-3).'),
  extensionMinNeighbors: z.number().min(1).default(1).volatile()
    .description('How many qualifying high-value unvisited neighbours a node needs.'),
  extensionMaxPerStep: z.number().min(1).default(1).volatile()
    .description('Hard cap on budget extensions granted per step.'),
  extensionBodyTokens: z.number().min(100).default(1000).volatile()
    .description('Extra body-token allowance granted by one extension.'),
})
