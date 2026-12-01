/**
 * Browser half: the settings page for the lazy-memory row.
 *
 * It registers into two keyed slots on the Plugins page, like the shipped
 * compaction-tower bundle:
 *   - `plugins.row.config` under `<package>#<row id>` (the row detail page);
 *   - `plugins.bundle.config` under the package name (the bundle page itself),
 *     so the settings sit in the Plugins section just like Tower's panel.
 * The row slot receives a `form` from the page owner; the bundle slot receives
 * none, so there we build one from the `configForms` service. Only the fields
 * the Host half marks `.volatile()` reach that form, so edits apply live.
 */

const NS = 'dsh-lazy-memory'
/** React handle assigned inside the module factory; shared by view helpers. */
let React
const ROW_KEY = `${NS}#lazy-memory`
/** Settings namespaces the Host may expose for this entry; resolved live via `whileServed`. */
const CONFIG_NAMESPACES = ['include:lazy-memory', 'lazy-memory']

const TEXT = {
  en: {
    intro: 'Changes apply without reloading the plugin. Every other setting lives in the profile patch and is edited from this entry page.',
    groupLLM: 'LLM calls',
    groupInject: 'Context injection (legacy estimates)',
    groupTiered: 'Tiered memory',
    groupTrace: 'Recall & tracing',
    groupSoft: 'Soft compaction',
    groupCompact: 'Context compaction',
    groupGate: 'Memory tiers (deterministic gate)',
    distillMode: 'Distillation mode',
    distillModeHint: 'Rules: deterministic, free, offline. Hybrid: use the LLM only when rule output is too thin. Model: always call the LLM.',
    distillRuleMinChars: 'Hybrid model threshold',
    distillRuleMinCharsHint: 'In hybrid mode, fall back to the LLM only when rule output is shorter than this many characters.',
    tieringEnabled: 'Enable deterministic gate',
    tieringEnabledHint: 'Run tier transitions, reminders, and lookup limits by rule instead of model choice.',
    activationDecay: 'Activation decay',
    activationDecayHint: 'How quickly unaccessed memory cools; higher cools faster.',
    shortMaxNodes: 'Short-tier node limit',
    shortMaxNodesHint: 'Nodes above this move to the long tier.',
    shortMaxTokens: 'Short-tier token limit',
    shortMaxTokensHint: 'Token budget that forces short-to-long demotion.',
    shortMinNodes: 'Minimum short nodes',
    shortMinNodesHint: 'Always retained, even under pressure.',
    shortBudgetPerOwner: 'Budget short memory per session',
    shortBudgetPerOwnerHint: 'In shared spaces, give each session its own short-tier budget so one agent cannot demote another.',
    perSessionUsage: 'Rank usage per session',
    perSessionUsageHint: 'Score a memory by this session\'s own usage, so heavy use elsewhere does not make it hot here.',
    indexExternalMaxNodes: 'Shared index: other-session node cap',
    indexExternalMaxNodesHint: 'Maximum nodes from other sessions reserved in this session\'s index.',
    indexExternalMaxRatio: 'Shared index: other-session share',
    indexExternalMaxRatioHint: 'Fraction of the index budget reserved for other sessions (0-1) in a steady session.',
    indexColdOwnMax: 'Cold start: own-node limit',
    indexColdOwnMaxHint: 'At or below this many own nodes, the session is cold and favours workspace memory.',
    indexMatureOwnMin: 'Mature: own-node threshold',
    indexMatureOwnMinHint: 'At or above this many own nodes, other-session memory is dropped from the index.',
    indexColdMaxNodes: 'Cold start: other-session cap',
    indexColdMaxNodesHint: 'Maximum other-session nodes allowed on a cold start.',
    indexColdMaxRatio: 'Cold start: other-session share',
    indexColdMaxRatioHint: 'Fraction of the index budget other sessions may use on a cold start (0-1).',
    indexMatureMaxNodes: 'Mature: other-session cap',
    indexMatureMaxNodesHint: 'Other-session nodes reserved once mature; 0 means none.',
    keepBlocks: 'Blocks kept per store',
    keepBlocksHint: 'Non-active distillation blocks beyond this count are pruned oldest first.',
    gcEnabled: 'Enable node expiry (GC)',
    gcEnabledHint: 'Opt in to deleting cold, low-value session nodes. Off by default; the GUI action still decides when to run.',
    gcDryRun: 'GC dry run',
    gcDryRunHint: 'When on, the Run GC action only previews candidates and deletes nothing.',
    gcUnseenMs: 'GC unseen age (ms)',
    gcUnseenMsHint: 'A session must be unseen this long before its nodes may expire.',
    gcMaxImportance: 'GC importance ceiling',
    gcMaxImportanceHint: 'Only nodes at or below this bucket may expire (0-3). Higher-value memory is safe.',
    gcRequireArchived: 'GC requires archived tier',
    gcRequireArchivedHint: 'Only already-archived nodes may expire, as a second stage after archiving.',
    gcMaxPerRun: 'GC max per run',
    gcMaxPerRunHint: 'Hard cap on deletions in a single GC run.',
    extensionEnabled: 'Enable budget extensions',
    extensionEnabledHint: 'Off by default. When on, a node with high-value unvisited neighbours may explicitly request extra recall/body budget.',
    extensionMinNeighborValue: 'Extension: neighbour value',
    extensionMinNeighborValueHint: 'Minimum effective value a linked neighbour must have to justify an extension (0-3).',
    extensionMinNeighbors: 'Extension: neighbour count',
    extensionMinNeighborsHint: 'How many qualifying high-value unvisited neighbours a node needs.',
    extensionMaxPerStep: 'Extension: max per step',
    extensionMaxPerStepHint: 'Hard cap on extensions granted in one step.',
    extensionBodyTokens: 'Extension: body tokens',
    extensionBodyTokensHint: 'Extra body-token allowance granted by one extension.',
    sessionGcUnseenMs: 'Stale-session age (ms)',
    sessionGcUnseenMsHint: 'Age after an unseen session\'s scoped nodes are reported as GC candidates.',
    archiveAfterMs: 'Archive age (ms)',
    archiveAfterMsHint: 'Age before an unused long node may be archived.',
    archiveActivationMax: 'Archive activation ceiling',
    archiveActivationMaxHint: 'Activation at or below which an old node is archived.',
    archiveMissMin: 'Archive miss threshold',
    archiveMissMinHint: 'Misses required before archiving.',
    archiveImportanceMax: 'Archive importance ceiling (0-3)',
    archiveImportanceMaxHint: 'Importance at or below which a node may be archived.',
    reminderEveryNSteps: 'Reminder every N steps',
    reminderEveryNStepsHint: 'Periodic short-tier reminder cadence.',
    reminderCooldownSteps: 'Reminder cooldown steps',
    reminderCooldownStepsHint: 'Steps before the same node can be reminded again.',
    reminderMaxNodes: 'Reminder max nodes',
    reminderMaxNodesHint: 'Maximum nodes in one reminder.',
    reminderMaxTokens: 'Reminder token budget',
    reminderMaxTokensHint: 'Token budget for one reminder.',
    reminderMaxPerWindow: 'Reminders per window',
    reminderMaxPerWindowHint: 'Maximum reminders in one sliding step window.',
    budgetWindowSteps: 'Budget window steps',
    budgetWindowStepsHint: 'Length of the sliding window for lookup budgets; independent of turn length.',
    maxRecallsPerStep: 'Recall/trace calls per step',
    maxRecallsPerStepHint: 'Hard cap on lookup calls per step.',
    maxTraceNodesPerWindow: 'Trace nodes per window',
    maxTraceNodesPerWindowHint: 'Total nodes a trace may visit in one sliding step window (needs 8 for a desire-3 trace).',
    maxBodyTokensPerStep: 'Body tokens per step',
    maxBodyTokensPerStepHint: 'Hard cap on memory body text loaded in one step.',
    softCompaction: 'Use memory-native compaction',
    softCompactionHint: 'Temporarily replaces compaction-basic\'s summary step: no extra model call, restored automatically when disabled.',
    compactDelegatedSessions: 'Soft-compact subagent sessions',
    compactDelegatedSessionsHint: 'Separate opt-in. Off by default: a child that hits its context limit uses shipped compaction until the child trigger path is verified live.',
    compactStoreRegion: 'Remember discarded regions',
    compactStoreRegionHint: 'Save the region compaction removes as a memory node, so nothing is lost.',
    compactFallbackToModel: 'Compaction: allow the LLM when memory is thin',
    compactFallbackToModelHint: 'On: fall back to the host model summarizer when node material is too thin. Off: compaction never calls the LLM; a thin node checkpoint is still emitted.',
    compactSummaryMinNodes: 'Compaction: minimum nodes before skipping the LLM',
    compactSummaryMinNodesHint: 'Below this node count the host summarizer is used.',
    compactSummaryMinChars: 'Compaction: minimum material before skipping the LLM',
    compactSummaryMinCharsHint: 'Below this much abstract/body text the host summarizer is used.',
    compactSummaryMaxChars: 'Compaction summary character cap',
    compactSummaryMaxCharsHint: 'Maximum characters of the memory-native summary that replaces a compacted region (default matches the hardcoded 3000).',
    compactOwnTrigger: 'Use lazy-memory thresholds',
    compactOwnTriggerHint: 'Trigger compaction from the settings below instead of compaction-basic config.',
    compactThresholdRatio: 'Trigger at window fraction',
    compactThresholdRatioHint: 'Compaction starts when pressure reaches this share of the context window (0-1).',
    compactThresholdTokens: 'Trigger at token size',
    compactThresholdTokensHint: 'Absolute token threshold; the smaller of this and the window fraction wins. 0 disables; values below 8192 are raised to 8192.',
    compactHeadroomTokens: 'Trigger headroom tokens',
    compactHeadroomTokensHint: 'Tokens left unused beyond the output reservation before the trigger.',
    compactRetainRatio: 'Retain recent tail fraction',
    compactRetainRatioHint: 'Newest messages kept verbatim as a share of the message budget (0-1).',
    compactRetries: 'Compaction retries',
    compactRetriesHint: 'Extra attempts when pressure stays above the trigger.',
    compactOverflowRetries: 'Overflow retries',
    compactOverflowRetriesHint: 'Retries after a confirmed context-window overflow.',
    batchStrategy: 'Step batching',
    batchStrategyHint: 'Step is the only strategy: each turn splits into consecutive step groups. The former turn and move modes were removed.',
    batchStepsPerNode: 'Steps per batch node',
    batchStepsPerNodeHint: 'In step mode, group N consecutive steps into one node (1 = one node per step).',
    injectIndexMaxTokens: 'Index token budget',
    injectIndexMaxTokensHint: 'Token budget for the injected memory index.',
    indexMaxNodes: 'Maximum index lines',
    indexMaxNodesHint: 'Most important nodes shown at once.',
    hideNoiseInIndex: 'Hide noise from index',
    hideNoiseInIndexHint: 'Off shows timestamp lines, harness boilerplate, and narration too. Stored memory is never removed.',
    autoLinkTurns: 'Link consecutive episodes',
    autoLinkTurnsHint: 'Chain episode nodes with prev/next links.',
    groupTraceHint: 'Importance and desire are coarse buckets 0-3. Desire maps to hops: 3→8, 2→4, 1→2, 0→1.',
    trivialFloor: 'Trivial-detail floor (0-3)',
    trivialFloorHint: 'Predicted bucket at or below which a long trace gives up.',
    fullScanPredictedMin: 'Full-scan predicted value (0-3)',
    fullScanPredictedMinHint: 'Predicted value that qualifies a full scan.',
    fullScanDesireMin: 'Full-scan desire',
    fullScanDesireMinHint: 'Desire that qualifies a full scan.',
    distillOnTurnEnd: 'Distil every finished turn',
    distillOnTurnEndHint: 'Runs in the background after the turn closes; it never delays the turn.',
    distillDelegatedSessions: 'Distil subagent sessions',
    distillDelegatedSessionsHint: 'On by default. Children inherit this workspace, so their nodes go into the SHARED folder space and are visible to the parent as workspace memory — they do not stay private to the child.',
    delegatedMinImportance: 'Subagent memory: minimum value (0-3)',
    delegatedMinImportanceHint: 'Skip a child turn whose distilled value is below this bucket. Keeps trivial turns out of the shared index.',
    minTurnChars: 'Skip turns shorter than this',
    minTurnCharsHint: 'Characters of session log. 0 distils every turn.',
    injectEnabled: 'Render the active set into the next step',
    injectEnabledHint: 'Parking a block removes it from the next step.',
    memoryGuidanceEnabled: 'Cue the model to consult memory',
    memoryGuidanceEnabledHint: 'Adds a static system-prompt instruction to check the injected index when relevant.',
    injectOnChangeOnly: 'Inject only when the set changed',
    injectOnChangeOnlyHint: 'Off re-sends the snapshot on every step.',
    injectMaxTokens: 'Block token budget',
    injectMaxTokensHint: 'Tokens of swapped-in blocks rendered at once.',
    memoryMaxTokens: 'Permanent-memory token budget',
    memoryMaxTokensHint: 'Tokens of promoted facts rendered at once.',
    maxActiveBlocks: 'Largest number of blocks rendered',
    maxActiveBlocksHint: 'Newest blocks win when the set is larger.',
    provider: 'Provider',
    providerHint: 'Empty follows the session route.',
    model: 'Model',
    modelHint: 'Empty follows the session route.',
    maxOutputTokens: 'Distillation output token budget',
    maxOutputTokensHint: 'Output tokens for one distillation call. Raise it if distilled text is cut short.',
    save: 'Save',
    discard: 'Discard changes',
    reset: 'Reset',
    resetField: 'Reset {field} to default',
    overridden: 'Overridden',
    loading: 'Loading settings…',
    unavailable: 'This entry has no settings form yet. Enable the plugin first.',
    readOnly: 'This deployment stores settings read-only.',
    saved: 'Saved.',
    savedSkipped: 'Saved. {count} empty field(s) were left unchanged; use Reset to restore a default.',
    refused: 'The Host refused the change; your edits were kept.',
    failed: 'The change could not be sent: {reason}',
    summaryOn: 'Distils every finished turn and injects the active set into the next step.',
    summaryOff: 'Automatic distillation is off.',
    summaryDistillMode: 'Distillation: {mode}',
    summaryBudgets: 'Blocks ≤{blocks}t · memories ≤{memory}t · up to {count} blocks.',
    summaryRoute: 'Model: {route}',
    sessionRoute: 'session route',
    viewTitle: 'Lazy memory',
    viewRefresh: 'Refresh',
    viewLoading: 'Loading memory…',
    viewOverview: 'Overview',
    viewNodes: '{count} nodes · {blocks} blocks · {pinned} pinned',
    viewNodesTokens: '{tokens} tokens stored',
    viewTokensPerTier: 'Tokens per tier',
    viewTokensPerTierLegend: 'thin bar = body tokens per tier · {tokens} stored',
    viewColIndex: 'Index',
    viewInIndex: 'injected',
    viewNotInIndex: 'not injected',
    viewIndexLine: 'index {lines}/{maxNodes} lines · {tokens}/{maxTokens} tokens · {hidden} hidden',
    viewRegimeCold: 'cold start',
    viewRegimeSteady: 'steady',
    viewRegimeMature: 'mature',
    viewRegimeLine: 'workspace share: {regime} · cap {cap}',
    viewCompaction: 'compaction: {status} · trigger at {threshold} tokens (ratio {ratio}{capNote})',
    viewCompactionWindow: 'window {window} · headroom {headroom}',
    viewCompactionReason: 'cap ignored: {reason}',
    viewCompactionCapBinds: ' · cap binds',
    viewCompactionOff: 'off',
    viewCompactionOn: 'on',
    viewBudgets: 'trace {trace}/{traceMax} nodes in window · recalls {recalls}/{max} · step {step}',
    viewSessionLookups: 'session lookups: recall {recall} · search {search} · trace {trace}',
    viewTable: 'Memory nodes',
    viewColTier: 'Tier',
    viewColValue: 'Value',
    viewColScope: 'Scope',
    viewColTags: 'Tags',
    viewScopeOwn: 'own',
    viewScopeWorkspace: 'shared',
    viewScopeGlobal: 'global',
    viewExternal: 'external',
    viewDetailSignals: 'access {access} · miss {miss} · inject {inject}',
    viewMaintenance: 'Maintenance',
    viewMaintenanceNone: 'No maintenance data available.',
    viewMaintenanceHint: 'Expand a category to act on its nodes: Pin protects, Delete prunes.',
    viewMaintNodes: 'nodes',
    viewMaintPrune: 'prune',
    viewMaintOrphans: 'Orphans',
    viewMaintStale: 'Stale sessions',
    viewMaintProtected: 'Protected orphans',
    viewMaintDangling: 'Dangling links',
    viewMaintCycles: 'Cycles',
    viewMaintOwners: 'Sessions with memory',
    viewMaintOwnerId: 'id: {id}',
    viewMaintOwnerRetired: 'retired',
    viewMaintOwnerMissing: 'not in storage',
    viewMaintOwnerFilter: 'Filter sessions by title or id',
    viewMaintOwnerStatus: 'Filter by status',
    viewMaintOwnerAll: 'All',
    viewMaintOwnerActive: 'Active',
    viewMaintOwnerRetiredOnly: 'Retired',
    viewMaintOwnerMissingOnly: 'Missing',
    viewMaintOwnerShown: '{shown} / {total} sessions',
    viewMaintOwnerNone: 'No sessions match the current filter.',
    viewMaintRetire: 'Retire',
    viewMaintUnretire: 'Unretire',
    viewMaintRetireConfirm: 'Retire session {id}? Its nodes become eligible for GC (nothing is deleted yet).',
    viewMaintUnretireConfirm: 'Unretire session {id}? Its nodes will no longer be prioritised for GC.',
    viewMaintArchiveSession: 'Archive all',
    viewMaintDeleteSession: 'Delete all',
    viewMaintArchiveLabel: 'Archive all memory for {id}',
    viewMaintDeleteLabel: 'Delete all memory for {id}',
    viewMaintArchiveConfirm: 'Archive all memory for "{id}" ({count} nodes)? Bodies move to the archive where supported; pinned and global nodes are skipped.',
    viewMaintDeleteConfirm: 'Delete all memory for "{id}" ({count} nodes)? This cannot be undone. Pinned and global nodes are skipped.',
    viewMaintDeleteMissing: 'Delete deleted session memory',
    viewMaintDeleteMissingConfirm: 'Session "{id}" is gone from storage but still has {count} nodes. Delete them now? This cannot be undone. Pinned and global nodes are skipped.',
    viewMaintDeleteMissingDone: 'Deleted {count} node(s) for that session.',
    viewMaintBatchHint: 'Bulk actions affect every node this session can see in the current space and skip pinned/global nodes.',
    viewMaintArchiveAllSpaces: 'Archive all (all spaces)',
    viewMaintDeleteAllSpaces: 'Delete all (all spaces)',
    viewMaintArchiveAllSpacesLabel: 'Archive all memory for {id} across all spaces',
    viewMaintDeleteAllSpacesLabel: 'Delete all memory for {id} across all spaces',
    viewMaintArchiveAllSpacesConfirm: 'Archive ALL {count} node(s) for "{id}" across every workspace space? Bodies move to the archive where supported; pinned and global nodes are skipped.',
    viewMaintDeleteAllSpacesConfirm: 'Delete ALL {count} node(s) for "{id}" across every workspace space? This cannot be undone. Pinned and global nodes are skipped.',
    viewMaintBatchAllSpacesHint: 'This owner lives in another workspace; these actions affect its nodes in ALL spaces.',
    viewMaintRerun: 'Re-run audit',
    viewGCLabel: 'Expiry (GC)',
    viewGCPreview: 'Preview expiry',
    viewGCApply: 'Delete {count} nodes',
    viewGCConfirm: 'Delete the expired nodes above? This cannot be undone.',
    viewGCDone: 'Expiry applied: {count} node(s) deleted.',
    viewGCNotApplied: 'Nothing was deleted: {reason}',
    viewGCConfigOff: 'Expiry is disabled (gcEnabled: false). Retire flags nodes, but nothing is deleted until you enable it.',
    viewGCConfigDry: 'Expiry is in dry-run mode (gcDryRun: true). Preview works; deletion is blocked until you turn dry-run off.',
    viewStorage: 'Storage',
    viewStoragePath: 'Location: {path}',
    viewStorageReveal: 'Open folder',
    viewStorageRevealing: 'Opening…',
    viewStorageRevealDone: 'Folder opened in the file manager.',
    viewStorageRevealFailed: 'Could not open the folder: {error}',
    viewStorageUnknown: 'Storage location is not available on this host.',
    viewStorageSize: 'Database: {bytes} · reclaimable: {free} ({ratio})',
    viewVacuumLabel: 'Compact database',
    viewVacuumHint: 'Deleting memory frees space inside the file but does not shrink it. Compacting rebuilds the database to return that space to the OS. All memory is preserved.',
    viewVacuumConfirm: 'Compact the database now? This briefly locks storage; no memory is deleted. It may take a moment on large stores.',
    viewVacuumRunning: 'Compacting…',
    viewVacuumDone: 'Compacted: {before} → {after} ({reclaimed} reclaimed).',
    viewVacuumUnavailable: 'Compacting is available only for the SQLite (home) store.',
    viewActions: 'Actions',
    viewActionPin: 'Pin',
    viewActionGlobalize: 'Make global',
    viewActionLocalize: 'Make session-only',
    viewActionGlobalHint: 'Global = permanent scope: visible and injectable in every session and workspace, exempt from expiry.',
    viewActionUnpin: 'Unpin',
    viewActionForget: 'Delete',
    viewActionConfirm: 'Delete {id}? This cannot be undone.',
    viewActionDone: 'Done: {text}',
    viewActionFailed: 'Action failed: {error}',
    viewTierShort: 'short',
    viewTierLong: 'long',
    viewTierArchived: 'archived',
    viewDetail: 'Node detail',
    viewDetailNone: 'Select a node to see its detail.',
    viewDetailSource: 'seq {from}–{to}',
    viewBodyTruncated: '… (body truncated)',
    viewArchivedHint: 'Archived: recall the body to reactivate it.',
    viewEmpty: 'No memory nodes yet. They appear here when turns are distilled.',
    viewFilterPlaceholder: 'Filter by id, text or tag…',
    viewFilterScope: 'Filter by scope',
    viewFilterTier: 'Filter by tier',
    viewSort: 'Sort nodes',
    viewColorBy: 'Color blocks by',
    viewColorValue: 'Value',
    viewColorTier: 'Tier',
    viewColorScope: 'Scope',
    viewColorLegend: 'blue short · amber long · grey archived · 🌐 global',
    viewColorLegendTitle: 'Default color = tier. A dimmed square is not in the injected index; 🌐 marks a global (permanent) node. Hover any square for details.',
    viewFilterAll: 'All',
    viewSortValue: 'Value',
    viewSortAge: 'Newest',
    viewSortAccess: 'Most used',
    viewSortId: 'Id',
    viewShown: 'showing {shown} of {total}',
    viewMore: '+{count} more (narrow the filters)',
    viewCardValue: 'value {value}',
    viewError: 'Could not load memory state: {error}',
    viewMode: 'Distill: {mode}',
    viewIndex: 'L0 index',
    bundleLabel: 'Lazy memory settings',
    viewModeRules: 'rules',
    viewModeHybrid: 'hybrid',
    viewModeModel: 'model',
    viewDetailMetrics: '{value} (imp {imp}, pin {pin})',
    viewPinned: '★',
    viewUnpinned: '—',
    viewAgeUnknown: '—',
    viewAgeSec: '{n}s',
    viewAgeMin: '{n}m',
    viewAgeHour: '{n}h',
    viewAgeDay: '{n}d',
  },
  zh: {
    intro: '改动即时生效，不需要重载插件。其余配置保存在 profile 补丁里，从这个入口页编辑。',
    groupLLM: 'LLM 调用',
    groupInject: '上下文注入（仅用于旧版估算）',
    groupTiered: '分层记忆',
    groupTrace: '召回与追溯',
    groupSoft: '软压缩',
    groupCompact: '上下文压缩',
    groupGate: '记忆分层（确定性闸门）',
    distillMode: '蒸馏方式',
    distillModeHint: '规则：确定性、免费、离线。混合：仅当规则结果过短时才调用模型。模型：始终调用 LLM。',
    distillRuleMinChars: '混合模式模型阈值',
    distillRuleMinCharsHint: '混合模式下，规则结果短于该字符数时才回退到 LLM。',
    tieringEnabled: '启用确定性闸门',
    tieringEnabledHint: '用规则而非模型决定分层、提醒和查找限制。',
    activationDecay: '激活衰减',
    activationDecayHint: '未访问记忆冷却速度，越大冷却越快。',
    shortMaxNodes: '短期层节点上限',
    shortMaxNodesHint: '超出后降为长期层。',
    shortMaxTokens: '短期层 token 上限',
    shortMaxTokensHint: '触发短期降为长期的 token 预算。',
    shortMinNodes: '最少短期节点',
    shortMinNodesHint: '压力下仍保留的最少节点数。',
    shortBudgetPerOwner: '按会话分配短期预算',
    shortBudgetPerOwnerHint: '共享空间中每个会话独立预算，避免一个 agent 把另一个的热点降为长期。',
    perSessionUsage: '按会话统计使用热度',
    perSessionUsageHint: '用本会话自己的使用记录排序，避免别处的高频使用让它在这里也被当作热点。',
    indexExternalMaxNodes: '共享索引：其他会话节点上限',
    indexExternalMaxNodesHint: '本会话索引中为其他会话节点保留的最大数量。',
    indexExternalMaxRatio: '共享索引：其他会话占比',
    indexExternalMaxRatioHint: '稳定会话中索引预算分配给其他会话的比例（0-1）。',
    indexColdOwnMax: '冷启动：本会话节点上限',
    indexColdOwnMaxHint: '本会话节点数小于等于此值时视为冷启动，索引优先使用工作区记忆。',
    indexMatureOwnMin: '成熟：本会话节点阈值',
    indexMatureOwnMinHint: '本会话节点数大于等于此值时视为成熟，索引不再保留其他会话记忆。',
    indexColdMaxNodes: '冷启动：其他会话上限',
    indexColdMaxNodesHint: '冷启动允许的其他会话节点最大数量。',
    indexColdMaxRatio: '冷启动：其他会话占比',
    indexColdMaxRatioHint: '冷启动时其他会话可使用的索引预算比例（0-1）。',
    indexMatureMaxNodes: '成熟：其他会话上限',
    indexMatureMaxNodesHint: '成熟后保留的其他会话节点数；0 表示不保留。',
    keepBlocks: '每存储保留的块数',
    keepBlocksHint: '超过此数量的非活跃蒸馏块将按时间从旧到新清理。',
    gcEnabled: '启用节点过期清理（GC）',
    gcEnabledHint: '选择启用删除冷门、低价值会话节点。默认关闭；仍需通过界面操作触发。',
    gcDryRun: 'GC 试运行',
    gcDryRunHint: '开启时“运行 GC”仅预览候选，不执行删除。',
    gcUnseenMs: 'GC 未使用时长（毫秒）',
    gcUnseenMsHint: '会话未被使用超过此时间后，其节点才可能过期。',
    gcMaxImportance: 'GC 价值上限',
    gcMaxImportanceHint: '仅价值不高于此等级的节点可过期（0-3），更高价值记忆安全。',
    gcRequireArchived: 'GC 仅清理已归档节点',
    gcRequireArchivedHint: '仅已归档节点可过期，作为归档之后的第二阶段。',
    gcMaxPerRun: 'GC 单次上限',
    gcMaxPerRunHint: '单次 GC 最多删除的节点数。',
    extensionEnabled: '启用预算扩展',
    extensionEnabledHint: '默认关闭。开启后，拥有高价值未访问邻居的节点可显式申请额外的召回/正文预算。',
    extensionMinNeighborValue: '扩展：邻居价值门槛',
    extensionMinNeighborValueHint: '链接邻居要满足扩展条件所需的最低有效价值（0-3）。',
    extensionMinNeighbors: '扩展：邻居数量',
    extensionMinNeighborsHint: '节点需要多少个合格的高价值未访问邻居。',
    extensionMaxPerStep: '扩展：每步上限',
    extensionMaxPerStepHint: '单步内允许授予的扩展次数硬上限。',
    extensionBodyTokens: '扩展：正文 token',
    extensionBodyTokensHint: '一次扩展授予的额外正文 token 额度。',
    sessionGcUnseenMs: '陈旧会话年龄（毫秒）',
    sessionGcUnseenMsHint: '会话多久未见后，其作用域节点被报告为 GC 候选。',
    archiveAfterMs: '归档年龄（毫秒）',
    archiveAfterMsHint: '长期节点多久未用后可归档。',
    archiveActivationMax: '归档激活上限',
    archiveActivationMaxHint: '激活低于该值的旧节点会被归档。',
    archiveMissMin: '归档未命中阈值',
    archiveMissMinHint: '归档所需的未命中次数。',
    archiveImportanceMax: '归档重要度上限（0-3）',
    archiveImportanceMaxHint: '低于或等于该档位才允许归档。',
    reminderEveryNSteps: '提醒周期（步）',
    reminderEveryNStepsHint: '周期性短期提醒的频率。',
    reminderCooldownSteps: '提醒冷却步数',
    reminderCooldownStepsHint: '同一节点再次提醒前需间隔的步数。',
    reminderMaxNodes: '提醒节点上限',
    reminderMaxNodesHint: '单次提醒的最大节点数。',
    reminderMaxTokens: '提醒 token 预算',
    reminderMaxTokensHint: '单次提醒的 token 预算。',
    reminderMaxPerWindow: '每窗口提醒次数',
    reminderMaxPerWindowHint: '一个滑动步数窗口内最多提醒次数。',
    budgetWindowSteps: '预算窗口步数',
    budgetWindowStepsHint: '查找预算滑动窗口的长度，与 turn 长度无关。',
    maxRecallsPerStep: '每步召回/追溯次数',
    maxRecallsPerStepHint: '每步查找调用的硬上限。',
    maxTraceNodesPerWindow: '每窗口追溯节点数',
    maxTraceNodesPerWindowHint: '一个滑动步数窗口内追溯可访问的总节点数（8 才能运行 desire 3 的追溯）。',
    maxBodyTokensPerStep: '每步正文 token 上限',
    maxBodyTokensPerStepHint: '一步内可加载记忆正文的硬上限。',
    softCompaction: '使用记忆原生压缩',
    softCompactionHint: '临时替换 compaction-basic 的摘要步骤：不额外调用模型，禁用后自动恢复。',
    compactDelegatedSessions: '对子代理会话启用记忆原生压缩',
    compactDelegatedSessionsHint: '独立开关，默认关闭：子代理触发上下文压缩时先沿用宿主默认压缩，待子会话触发路径验证后再开启。',
    compactStoreRegion: '记住被丢弃的区段',
    compactStoreRegionHint: '把压缩移除的区段存成记忆节点，避免丢失。',
    compactFallbackToModel: '压缩：记忆不足时允许调用模型',
    compactFallbackToModelHint: '开：记忆节点太少时回退到宿主的模型摘要。关：压缩永不调用模型，即使素材很少也会生成确定性的节点摘要。',
    compactSummaryMinNodes: '压缩：跳过模型所需的最少节点数',
    compactSummaryMinNodesHint: '低于该节点数时使用宿主摘要器。',
    compactSummaryMinChars: '压缩：跳过模型所需的最少字数',
    compactSummaryMinCharsHint: '摘要/正文字符数不足时使用宿主摘要器。',
    compactSummaryMaxChars: '压缩摘要字符上限',
    compactSummaryMaxCharsHint: '替换压缩区段的记忆原生摘要的最大字符数（默认与原先硬编码的 3000 一致）。',
    compactOwnTrigger: '使用惰性记忆阈值',
    compactOwnTriggerHint: '用下面的设置触发压缩，而不是 compaction-basic 的配置。',
    compactThresholdRatio: '触发窗口比例',
    compactThresholdRatioHint: '压力达到上下文窗口的这一比例时开始压缩（0-1）。',
    compactThresholdTokens: '按 token 大小触发',
    compactThresholdTokensHint: '绝对 token 阈值；与窗口比例取较小者生效。0 表示禁用；小于 8192 的值会被提升到 8192。',
    compactHeadroomTokens: '触发预留 token',
    compactHeadroomTokensHint: '在输出预留之外还留空的 token 数。',
    compactRetainRatio: '保留近期尾部的比例',
    compactRetainRatioHint: '按消息预算的比例原样保留最新消息（0-1）。',
    compactRetries: '压缩重试次数',
    compactRetriesHint: '压力仍高于阈值时的额外尝试次数。',
    compactOverflowRetries: '溢出重试次数',
    compactOverflowRetriesHint: '确认上下文溢出后的重试次数。',
    batchStrategy: '按 step 分批',
    batchStrategyHint: '只支持 step：每个 turn 按连续 step 分组。原有的 turn 和 move 模式已移除。',
    batchStepsPerNode: '每节点步数',
    batchStepsPerNodeHint: '按 step 分批时，每 N 个连续 step 合成一个节点（1 = 每步一个节点）。',
    injectIndexMaxTokens: '索引 token 预算',
    injectIndexMaxTokensHint: '注入记忆索引的 token 预算。',
    indexMaxNodes: '索引最大行数',
    indexMaxNodesHint: '一次显示最重要节点的条数。',
    hideNoiseInIndex: '从索引中隐藏噪声',
    hideNoiseInIndexHint: '关闭后也会显示时间戳、系统样板文字和叙述性文字。不会删除已存储的记忆。',
    autoLinkTurns: '连接相邻情景',
    autoLinkTurnsHint: '用 prev/next 把情景节点串成链。',
    groupTraceHint: '重要度和意愿都是 0-3 档位；意愿对应跳数：3→8、2→4、1→2、0→1。',
    trivialFloor: '琐碎阈值（0-3）',
    trivialFloorHint: '预测档位低于或等于此值时，长追溯放弃。',
    fullScanPredictedMin: '全扫描预测值（0-3）',
    fullScanPredictedMinHint: '触发全量扫描所需的预测价值。',
    fullScanDesireMin: '全扫描意愿',
    fullScanDesireMinHint: '触发全量扫描所需的意愿。',
    distillOnTurnEnd: '每个 turn 结束后自动蒸馏',
    distillOnTurnEndHint: '在 turn 收尾后于后台运行，不会拖慢这一个 turn。',
    distillDelegatedSessions: '同时蒸馏子代理会话',
    distillDelegatedSessionsHint: '默认开启。子代理继承当前工作区，记忆节点写入共享目录空间，父代理会以工作区记忆的形式看到；不会只留在子会话里。',
    delegatedMinImportance: '子代理记忆最低价值（0-3）',
    delegatedMinImportanceHint: '低于该价值档位的子代理 turn 不生成节点，避免琐碎内容污染共享索引。',
    minTurnChars: '跳过短于该长度的 turn',
    minTurnCharsHint: '以会话日志字符计，0 表示每轮都蒸馏。',
    injectEnabled: '把当前集合渲染进下一步',
    injectEnabledHint: 'park 一个块就会把它从下一步移除。',
    memoryGuidanceEnabled: '提示模型查阅记忆',
    memoryGuidanceEnabledHint: '添加一条静态系统提示，让模型在相关时查看注入的索引。',
    injectOnChangeOnly: '仅在集合变化时注入',
    injectOnChangeOnlyHint: '关闭后每一步都会重新发送快照。',
    injectMaxTokens: '记忆块 token 预算',
    injectMaxTokensHint: '一次最多渲染多少 token 的在用记忆块。',
    memoryMaxTokens: '永久记忆 token 预算',
    memoryMaxTokensHint: '一次最多渲染多少 token 的已提升事实。',
    maxActiveBlocks: '同时渲染的最大块数',
    maxActiveBlocksHint: '集合超出时保留最新的块。',
    provider: '服务商',
    providerHint: '留空则跟随会话路由。',
    model: '模型',
    modelHint: '留空则跟随会话路由。',
    maxOutputTokens: '蒸馏输出 token 预算',
    maxOutputTokensHint: '单次蒸馏调用的输出 token 数；文本被截断时调高它。',
    save: '保存',
    discard: '放弃修改',
    reset: '重置',
    resetField: '将 {field} 重置为默认值',
    overridden: '已覆盖',
    loading: '正在读取设置…',
    unavailable: '该入口还没有设置表单，请先启用插件。',
    readOnly: '该部署以只读方式保存设置。',
    saved: '已保存。',
    savedSkipped: '已保存。{count} 个空字段保持不变；如需恢复默认值请使用“重置”。',
    refused: '宿主拒绝了这次修改，你的改动仍保留着。',
    failed: '修改未能送达：{reason}',
    summaryOn: '每个 turn 结束后蒸馏，并把在用集合注入下一步。',
    summaryOff: '自动蒸馏已关闭。',
    summaryDistillMode: '蒸馏方式：{mode}',
    summaryBudgets: '块 ≤{blocks}t · 永久记忆 ≤{memory}t · 最多 {count} 块。',
    summaryRoute: '模型：{route}',
    sessionRoute: '跟随会话路由',
    viewTitle: '惰性记忆',
    viewRefresh: '刷新',
    viewLoading: '正在加载记忆…',
    viewOverview: '概览',
    viewNodes: '{count} 个节点 · {blocks} 个块 · {pinned} 个置顶',
    viewNodesTokens: '正文共 {tokens} tokens',
    viewTokensPerTier: '各层 token 占用',
    viewTokensPerTierLegend: '细条 = 各层正文 token 占比 · 共 {tokens}',
    viewColIndex: '索引',
    viewInIndex: '已注入',
    viewNotInIndex: '未注入',
    viewIndexLine: '索引 {lines}/{maxNodes} 行 · {tokens}/{maxTokens} tokens · 隐藏 {hidden}',
    viewRegimeCold: '冷启动',
    viewRegimeSteady: '稳定',
    viewRegimeMature: '成熟',
    viewRegimeLine: '工作区共享：{regime} · 上限 {cap}',
    viewCompaction: '压缩：{status} · 在 {threshold} tokens 触发（比例 {ratio}{capNote}）',
    viewCompactionWindow: '窗口 {window} · 预留 {headroom}',
    viewCompactionReason: '上限已忽略：{reason}',
    viewCompactionCapBinds: ' · 上限生效',
    viewCompactionOff: '关',
    viewCompactionOn: '开',
    viewBudgets: '本窗口追溯 {trace}/{traceMax} 节点 · 召回 {recalls}/{max} · 步 {step}',
    viewSessionLookups: '本会话查找：召回 {recall} · 搜索 {search} · 追溯 {trace}',
    viewTable: '记忆节点',
    viewColTier: '层',
    viewColValue: '价值',
    viewColScope: '作用域',
    viewColTags: '标签',
    viewScopeOwn: '本会话',
    viewScopeWorkspace: '共享',
    viewScopeGlobal: '全局',
    viewExternal: '外部',
    viewDetailSignals: '访问 {access} · 未命中 {miss} · 注入 {inject}',
    viewMaintenance: '维护检查',
    viewMaintenanceNone: '暂无维护数据。',
    viewMaintenanceHint: '审计报告：展开分类即可操作节点；固定可保护，删除可清理。',
    viewMaintNodes: '节点',
    viewMaintPrune: '可清理候选',
    viewMaintOrphans: '孤立节点',
    viewMaintStale: '陈旧会话',
    viewMaintProtected: '受保护孤立节点',
    viewMaintDangling: '悬空链接',
    viewMaintCycles: '循环',
    viewMaintOwners: '有记忆的会话',
    viewMaintOwnerId: 'ID：{id}',
    viewMaintOwnerRetired: '已退役',
    viewMaintOwnerMissing: '不在存储中',
    viewMaintOwnerFilter: '按标题或 ID 筛选会话',
    viewMaintOwnerStatus: '按状态筛选',
    viewMaintOwnerAll: '全部',
    viewMaintOwnerActive: '使用中',
    viewMaintOwnerRetiredOnly: '已退役',
    viewMaintOwnerMissingOnly: '不在存储中',
    viewMaintOwnerShown: '显示 {shown} / {total} 个会话',
    viewMaintOwnerNone: '没有符合当前筛选的会话。',
    viewMaintRetire: '退役',
    viewMaintUnretire: '取消退役',
    viewMaintRetireConfirm: '退役会话 {id}？其节点将成为 GC 候选（现在不会删除任何内容）。',
    viewMaintUnretireConfirm: '取消退役会话 {id}？其节点将不再优先进入 GC。',
    viewMaintArchiveSession: '全部归档',
    viewMaintDeleteSession: '全部删除',
    viewMaintArchiveLabel: '归档“{id}”的全部记忆',
    viewMaintDeleteLabel: '删除“{id}”的全部记忆',
    viewMaintArchiveConfirm: '归档“{id}”的全部记忆（{count} 个节点）？支持时正文移入归档文件；置顶和全局节点会跳过。',
    viewMaintDeleteConfirm: '删除“{id}”的全部记忆（{count} 个节点）？此操作无法撤销。置顶和全局节点会跳过。',
    viewMaintDeleteMissing: '删除已删除会话的记忆',
    viewMaintDeleteMissingConfirm: '会话“{id}”已不在存储中，但其记忆仍有 {count} 个节点。现在删除这些节点？此操作无法撤销；置顶和全局节点会跳过。',
    viewMaintDeleteMissingDone: '已删除该会话的 {count} 个节点。',
    viewMaintBatchHint: '批量操作作用于当前空间中本会话可见的全部节点，并跳过置顶/全局节点。',
    viewMaintArchiveAllSpaces: '全部归档（所有空间）',
    viewMaintDeleteAllSpaces: '全部删除（所有空间）',
    viewMaintArchiveAllSpacesLabel: '跨所有空间归档“{id}”的全部记忆',
    viewMaintDeleteAllSpacesLabel: '跨所有空间删除“{id}”的全部记忆',
    viewMaintArchiveAllSpacesConfirm: '跨所有工作区空间归档“{id}”的全部 {count} 个节点？支持时正文移入归档文件；置顶和全局节点会跳过。',
    viewMaintDeleteAllSpacesConfirm: '跨所有工作区空间删除“{id}”的全部 {count} 个节点？此操作无法撤销。置顶和全局节点会跳过。',
    viewMaintBatchAllSpacesHint: '该所有者位于其他工作区；这些操作会影响其在所有空间中的节点。',
    viewMaintRerun: '重新审计',
    viewGCLabel: '过期清理（GC）',
    viewGCPreview: '预览过期节点',
    viewGCApply: '删除 {count} 个节点',
    viewGCConfirm: '删除上方过期节点？此操作无法撤销。',
    viewGCDone: '过期清理完成：已删除 {count} 个节点。',
    viewGCNotApplied: '未删除任何节点：{reason}',
    viewGCConfigOff: '过期清理已禁用（gcEnabled: false）。退役只会标记节点，启用后才会真正删除。',
    viewGCConfigDry: '过期清理处于演练模式（gcDryRun: true）。可以预览；关闭演练后才会删除。',
    viewStorage: '存储位置',
    viewStoragePath: '位置：{path}',
    viewStorageReveal: '打开文件夹',
    viewStorageRevealing: '正在打开…',
    viewStorageRevealDone: '已在文件管理器中打开文件夹。',
    viewStorageRevealFailed: '无法打开文件夹：{error}',
    viewStorageUnknown: '当前主机无法获取存储位置。',
    viewStorageSize: '数据库：{bytes} · 可回收：{free}（{ratio}）',
    viewVacuumLabel: '压缩数据库',
    viewVacuumHint: '删除记忆只会释放文件内部空间，不会缩小文件。压缩会重建数据库，把这部分空间归还给系统，记忆不会丢失。',
    viewVacuumConfirm: '现在压缩数据库？此操作会短暂锁定存储，不会删除任何记忆。大型存储可能需要一点时间。',
    viewVacuumRunning: '正在压缩…',
    viewVacuumDone: '压缩完成：{before} → {after}（回收 {reclaimed}）。',
    viewVacuumUnavailable: '仅 SQLite（主目录）存储支持压缩。',
    viewActions: '操作',
    viewActionPin: '固定',
    viewActionGlobalize: '设为全局',
    viewActionLocalize: '恢复会话级',
    viewActionGlobalHint: '全局＝永久作用域：对所有会话和工作区可见并可注入，且不受过期清理影响。',
    viewActionUnpin: '取消固定',
    viewActionForget: '删除',
    viewActionConfirm: '删除 {id}？此操作无法撤销。',
    viewActionDone: '完成：{text}',
    viewActionFailed: '操作失败：{error}',
    viewTierShort: '短期',
    viewTierLong: '长期',
    viewTierArchived: '归档',
    viewDetail: '节点详情',
    viewDetailNone: '选择一个节点查看详情。',
    viewDetailSource: 'seq {from}–{to}',
    viewBodyTruncated: '…（正文已截断）',
    viewArchivedHint: '已归档：召回正文可重新激活。',
    viewEmpty: '还没有记忆节点。蒸馏 turn 后会出现在这里。',
    viewFilterPlaceholder: '按 ID、文本或标签筛选…',
    viewFilterScope: '按作用域筛选',
    viewFilterTier: '按层级筛选',
    viewSort: '节点排序',
    viewColorBy: '方块着色依据',
    viewColorValue: '价值',
    viewColorTier: '层级',
    viewColorScope: '作用域',
    viewColorLegend: '蓝=短期 · 黄=长期 · 灰=归档 · 🌐=全局',
    viewColorLegendTitle: '默认按层级着色；方块变暗表示未进入注入索引；🌐 表示全局（永久）节点；悬停方块查看详情。',
    viewFilterAll: '全部',
    viewSortValue: '价值',
    viewSortAge: '最新',
    viewSortAccess: '最常用',
    viewSortId: 'ID',
    viewShown: '显示 {shown} / {total}',
    viewMore: '还有 {count} 条（请缩小筛选范围）',
    viewCardValue: '价值 {value}',
    viewError: '无法加载记忆状态：{error}',
    viewMode: '蒸馏：{mode}',
    viewIndex: 'L0 索引',
    bundleLabel: '蒸馏记忆设置',
    viewModeRules: '规则',
    viewModeHybrid: '混合',
    viewModeModel: '模型',
    viewDetailMetrics: '{value}（重要度 {imp}，置顶 {pin}）',
    viewPinned: '★',
    viewUnpinned: '—',
    viewAgeUnknown: '—',
    viewAgeSec: '{n}秒',
    viewAgeMin: '{n}分',
    viewAgeHour: '{n}小时',
    viewAgeDay: '{n}天',
  },
}

/** Ordered form fields; `kind` decides the control. */
const FIELDS = [
  { group: 'groupLLM', key: 'distillOnTurnEnd', kind: 'boolean' },
  { group: 'groupLLM', key: 'distillDelegatedSessions', kind: 'boolean' },
  { group: 'groupLLM', key: 'delegatedMinImportance', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupLLM', key: 'distillMode', kind: 'select', options: ['rules', 'hybrid', 'model'] },
  { group: 'groupLLM', key: 'distillRuleMinChars', kind: 'number', min: 0 },
  { group: 'groupLLM', key: 'minTurnChars', kind: 'number' },
  { group: 'groupLLM', key: 'provider', kind: 'text' },
  { group: 'groupLLM', key: 'model', kind: 'text' },
  { group: 'groupLLM', key: 'maxOutputTokens', kind: 'number' },
  { group: 'groupInject', key: 'injectEnabled', kind: 'boolean' },
  { group: 'groupInject', key: 'memoryGuidanceEnabled', kind: 'boolean' },
  { group: 'groupInject', key: 'injectOnChangeOnly', kind: 'boolean' },
  { group: 'groupInject', key: 'injectMaxTokens', kind: 'number' },
  { group: 'groupInject', key: 'memoryMaxTokens', kind: 'number' },
  { group: 'groupInject', key: 'maxActiveBlocks', kind: 'number' },
  { group: 'groupInject', key: 'keepBlocks', kind: 'number', min: 1, step: 1 },
  { group: 'groupTiered', key: 'batchStrategy', kind: 'select', options: ['step'] },
  { group: 'groupTiered', key: 'batchStepsPerNode', kind: 'number', min: 1, step: 1 },
  { group: 'groupTiered', key: 'injectIndexMaxTokens', kind: 'number' },
  { group: 'groupTiered', key: 'indexMaxNodes', kind: 'number' },
  { group: 'groupTiered', key: 'hideNoiseInIndex', kind: 'boolean' },
  { group: 'groupTiered', key: 'autoLinkTurns', kind: 'boolean' },
  { group: 'groupTrace', key: 'trivialFloor', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupTrace', key: 'fullScanPredictedMin', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupTrace', key: 'fullScanDesireMin', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupSoft', key: 'softCompaction', kind: 'boolean' },
  { group: 'groupSoft', key: 'compactDelegatedSessions', kind: 'boolean' },
  { group: 'groupSoft', key: 'compactStoreRegion', kind: 'boolean' },
  { group: 'groupSoft', key: 'compactOwnTrigger', kind: 'boolean' },
  { group: 'groupSoft', key: 'compactThresholdRatio', kind: 'number', step: 0.05, min: 0.05, max: 0.98 },
  { group: 'groupSoft', key: 'compactThresholdTokens', kind: 'number', min: 0, step: 1024 },
  { group: 'groupSoft', key: 'compactHeadroomTokens', kind: 'number' },
  { group: 'groupSoft', key: 'compactRetainRatio', kind: 'number', step: 0.01, min: 0.02, max: 0.97 },
  { group: 'groupSoft', key: 'compactRetries', kind: 'number' },
  { group: 'groupSoft', key: 'compactOverflowRetries', kind: 'number' },
  { group: 'groupGate', key: 'tieringEnabled', kind: 'boolean' },
  { group: 'groupGate', key: 'activationDecay', kind: 'number', step: 0.05, min: 0, max: 1 },
  { group: 'groupGate', key: 'shortMaxNodes', kind: 'number' },
  { group: 'groupGate', key: 'shortMaxTokens', kind: 'number' },
  { group: 'groupGate', key: 'shortMinNodes', kind: 'number' },
  { group: 'groupGate', key: 'shortBudgetPerOwner', kind: 'boolean' },
  { group: 'groupGate', key: 'perSessionUsage', kind: 'boolean' },
  { group: 'groupGate', key: 'indexExternalMaxNodes', kind: 'number' },
  { group: 'groupGate', key: 'indexExternalMaxRatio', kind: 'number', step: 0.05, min: 0, max: 1 },
  { group: 'groupGate', key: 'indexColdOwnMax', kind: 'number', min: 0, step: 1 },
  { group: 'groupGate', key: 'indexMatureOwnMin', kind: 'number', min: 1, step: 1 },
  { group: 'groupGate', key: 'indexColdMaxNodes', kind: 'number', min: 0, step: 1 },
  { group: 'groupGate', key: 'indexColdMaxRatio', kind: 'number', step: 0.05, min: 0, max: 1 },
  { group: 'groupGate', key: 'indexMatureMaxNodes', kind: 'number', min: 0, step: 1 },
  { group: 'groupGate', key: 'sessionGcUnseenMs', kind: 'number' },
  { group: 'groupGate', key: 'archiveAfterMs', kind: 'number' },
  { group: 'groupGate', key: 'archiveActivationMax', kind: 'number', step: 0.05, min: 0, max: 1 },
  { group: 'groupGate', key: 'archiveMissMin', kind: 'number' },
  { group: 'groupGate', key: 'archiveImportanceMax', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupGate', key: 'reminderEveryNSteps', kind: 'number' },
  { group: 'groupGate', key: 'reminderCooldownSteps', kind: 'number' },
  { group: 'groupGate', key: 'reminderMaxNodes', kind: 'number' },
  { group: 'groupGate', key: 'reminderMaxTokens', kind: 'number' },
  { group: 'groupGate', key: 'reminderMaxPerWindow', kind: 'number' },
  { group: 'groupGate', key: 'budgetWindowSteps', kind: 'number' },
  { group: 'groupGate', key: 'maxRecallsPerStep', kind: 'number' },
  { group: 'groupGate', key: 'maxTraceNodesPerWindow', kind: 'number' },
  { group: 'groupGate', key: 'maxBodyTokensPerStep', kind: 'number' },
  { group: 'groupGate', key: 'gcEnabled', kind: 'boolean' },
  { group: 'groupGate', key: 'gcDryRun', kind: 'boolean' },
  { group: 'groupGate', key: 'gcUnseenMs', kind: 'number' },
  { group: 'groupGate', key: 'gcMaxImportance', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupGate', key: 'gcRequireArchived', kind: 'boolean' },
  { group: 'groupGate', key: 'gcMaxPerRun', kind: 'number', min: 1, step: 1 },
  { group: 'groupGate', key: 'extensionEnabled', kind: 'boolean' },
  { group: 'groupGate', key: 'extensionMinNeighborValue', kind: 'select', options: [0, 1, 2, 3] },
  { group: 'groupGate', key: 'extensionMinNeighbors', kind: 'number', min: 1, step: 1 },
  { group: 'groupGate', key: 'extensionMaxPerStep', kind: 'number', min: 1, step: 1 },
  { group: 'groupGate', key: 'extensionBodyTokens', kind: 'number', min: 100, step: 100 },
  { group: 'groupCompact', key: 'compactFallbackToModel', kind: 'boolean' },
  { group: 'groupCompact', key: 'compactSummaryMinNodes', kind: 'number' },
  { group: 'groupCompact', key: 'compactSummaryMinChars', kind: 'number' },
  { group: 'groupCompact', key: 'compactSummaryMaxChars', kind: 'number' },
]

const CSS = `
.dm-settings { display: flex; flex-direction: column; gap: 16px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.dm-intro { margin: 0; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dm-summary { margin: 0; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dm-group { display: flex; flex-direction: column; gap: 10px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); padding: 12px 14px; box-shadow: var(--dsw-shadow-lv1); }
.dm-group > h3 { margin: 0 0 2px; padding-bottom: 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dm-row { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; padding: 4px 0; }
.dm-row[data-dirty="true"] { border-left: 2px solid var(--dsw-alias-brand-primary); padding-left: 8px; margin-left: -10px; }
.dm-label { display: flex; flex: 1 1 220px; flex-direction: column; gap: 2px; min-width: 0; }
.dm-hint { color: var(--dsw-alias-label-tertiary); line-height: 18px; }
.dm-control { display: flex; align-items: center; gap: 8px; }
.dm-control input[type="number"], .dm-control input[type="text"], .dm-control select { min-height: 32px; width: 170px; max-width: 100%; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); padding: 0 8px; font: inherit; }
.dm-control input[type="checkbox"] { width: 16px; height: 16px; flex: none; }
.dm-tag { align-self: flex-start; font-size: 11px; padding: 0 6px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-tertiary); }
.dm-footer { position: sticky; bottom: 0; z-index: 1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 0; background: var(--dsw-alias-bg-layer-2); border-top: 0.5px solid var(--dsw-alias-border-l3); }
.dm-actions { display: flex; align-items: center; gap: 8px; }
.dm-actions button { min-height: 30px; padding: 0 12px; border-radius: var(--dsw-radius-md); border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: inherit; cursor: pointer; }
.dm-actions button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.dm-actions button[data-primary] { border-color: transparent; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }
.dm-actions button:disabled { opacity: 0.5; cursor: default; }
.dm-status { margin: 0; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dm-status[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }
.dm-status[data-tone="ok"] { color: var(--dsw-alias-state-success-primary); }
.dm-settings :is(button, input, select):focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
`

/** Styles for the read-only Memory conversation view. Prefixed `lm-`, theme tokens only. */
const VIEW_CSS = `
/* The tier ramp is declared once here and referenced everywhere, so the legend,
   the bar, the dots and the squares cannot drift apart. --dsw-alias-brand-primary
   is NOT a hue: it resolves to a near-black (light) / near-white (dark) ink, so it
   must never stand in for "blue". --dsw-static-blue-500 (#3b82f6) is the palette
   blue and is identical in both themes. */
.lm-root {
  --lm-c-short: var(--dsw-static-blue-500);
  --lm-c-long: var(--dsw-alias-state-warn-primary);
  --lm-c-archived: var(--dsw-alias-label-tertiary);
  --lm-c-hot: var(--dsw-alias-state-error-primary);
  --lm-c-ok: var(--dsw-alias-state-success-primary);
  display: flex; flex-direction: column; gap: 16px; padding: 14px 14px 40px; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-primary); height: 100%; overflow: auto; box-sizing: border-box;
}
/* Thin, theme-colored scrollbars for the long panels and the square grid. */
.lm-root *, .lm-root { scrollbar-width: thin; scrollbar-color: var(--dsw-alias-border-l4) transparent; }
.lm-root ::-webkit-scrollbar, .lm-root::-webkit-scrollbar { width: 8px; height: 8px; }
.lm-root ::-webkit-scrollbar-thumb, .lm-root::-webkit-scrollbar-thumb { background: var(--dsw-alias-border-l4); border-radius: 4px; }
.lm-root ::-webkit-scrollbar-track, .lm-root::-webkit-scrollbar-track { background: transparent; }
.lm-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.lm-title { font-weight: 600; font-size: 14px; }
.lm-muted { color: var(--dsw-alias-label-secondary); }
.lm-btn { border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; }
.lm-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.lm-btn:disabled { opacity: 0.5; cursor: default; }
/* The theme defines no danger label token: the old rule fell back to a hard-coded red that ignored dark mode. */
.lm-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); }
.lm-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
/* The irreversible bulk delete needs more weight than a normal danger button. */
.lm-owner-actions .lm-btn-danger { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, var(--dsw-alias-bg-base)); border-color: var(--dsw-alias-state-error-primary); font-weight: 600; margin-left: 4px; }
.lm-owner-actions .lm-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 22%, var(--dsw-alias-bg-base)); }
/* One focus treatment for every interactive control in the panel. */
.lm-root button:focus-visible, .lm-root input:focus-visible, .lm-root select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.lm-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.lm-card { border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-shadow-lv1); }
/* Node browser and detail sit side by side once the column is wide enough. */
.lm-split { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
@media (min-width: 980px) {
  .lm-split { grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); align-items: start; }
  .lm-card-detail { position: sticky; top: 8px; }
}
/* Overview splits into the tier picture and the diagnostics that explain it. */
.lm-ovgrid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px 18px; }
@media (min-width: 640px) { .lm-ovgrid { grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); } }
.lm-ovcol { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.lm-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11px; color: var(--dsw-alias-label-tertiary); margin-top: 6px; }
.lm-legend b { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }
.lm-bars-thin { height: 5px; border-radius: 3px; margin-top: 4px; opacity: 0.65; }
/* Card headers get a real boundary so stacked panels read as distinct surfaces. */
.lm-card-title { font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; justify-content: space-between; align-items: center; gap: 8px; padding-bottom: 6px; border-bottom: 0.5px solid var(--dsw-alias-border-l4); }
.lm-card-title::before { content: ''; width: 3px; height: 12px; border-radius: 2px; background: var(--dsw-alias-brand-primary); margin-right: -2px; flex: none; }
/* Selected-node detail is the focal panel: a left accent border draws the eye. */
.lm-card-detail { border-left: 3px solid var(--dsw-alias-brand-primary); }
.lm-card-detail .lm-card-title::before { display: none; }
.lm-bars { display: flex; height: 14px; border-radius: 7px; overflow: hidden; background: var(--dsw-alias-bg-base); }
.lm-bar-short { background: var(--lm-c-short); }
.lm-bar-long { background: var(--lm-c-long); }
.lm-bar-archived { background: var(--lm-c-archived); }
.lm-stats { display: flex; flex-wrap: wrap; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.lm-chip { display: inline-block; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-base); border: 0.5px solid var(--dsw-alias-border-l4); font-variant-numeric: tabular-nums; line-height: 1.4; }
.lm-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
.lm-dot-short { background: var(--lm-c-short); }
.lm-dot-long { background: var(--lm-c-long); }
.lm-dot-archived { background: var(--lm-c-archived); }
.lm-filters { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.lm-filters input, .lm-filters select { font: inherit; font-size: 12px; padding: 3px 6px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.lm-filters input { flex: 1 1 140px; min-width: 100px; }
.lm-grid { display: grid; grid-template-rows: repeat(7, 30px); grid-auto-flow: column; grid-auto-columns: 30px; gap: 3px; width: 100%; overflow-x: auto; overflow-y: hidden; padding: 2px 2px 6px; }
.lm-card-node { cursor: pointer; width: 30px; height: 30px; border-radius: var(--dsw-radius-xs); border: 0.5px solid var(--dsw-alias-border-l4); padding: 0; transition: transform 0.12s ease, box-shadow 0.12s ease; }
.lm-card-node:hover { transform: scale(1.08); box-shadow: 0 0 0 1.5px var(--dsw-alias-brand-primary); }
.lm-card-node:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
/* Out-of-index nodes stay visible but recede: dimmed means "not injected". */
.lm-card-node-out { opacity: 0.42; }
/* A ring, not a thicker border, so selecting never changes the square's size. */
.lm-card-node-selected { box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-2), 0 0 0 3.5px var(--dsw-alias-brand-primary); }
@media (prefers-reduced-motion: reduce) { .lm-card-node { transition: none; } .lm-card-node:hover { transform: none; } }
/* The value scale reuses the same declared hues, so it cannot drift either. */
.lm-block-value-0 { background: var(--lm-c-archived); }
.lm-block-value-1 { background: var(--lm-c-short); }
.lm-block-value-2 { background: var(--lm-c-long); }
.lm-block-value-3 { background: var(--lm-c-hot); }
/* Tier colours are one language: short/long/archived match the bar, the dots and the pills. */
.lm-block-tier-short { background: var(--lm-c-short); }
.lm-block-tier-long { background: var(--lm-c-long); }
.lm-block-tier-archived { background: var(--lm-c-archived); opacity: 0.7; }
.lm-block-scope-own { background: var(--lm-c-short); }
.lm-block-scope-workspace { background: var(--lm-c-long); }
.lm-block-scope-global { background: var(--lm-c-ok); }
.lm-block-global { position: relative; }
.lm-global-glyph { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 13px; line-height: 1; pointer-events: none; text-shadow: 0 0 2px var(--dsw-alias-bg-base); }
.lm-more { font-size: 11px; color: var(--dsw-alias-label-tertiary); padding: 4px 2px; }
/* Maintenance body: the session-owner list and the audit controls are two
   columns on wide panels. Previously the owner list sat inside a flex-wrap row
   and only grew as wide as its longest title, leaving a large empty area to the
   right. Each column owns its full width and collapses to one column when the
   panel is too narrow for two. */
.lm-maint-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; align-items: start; }
@media (min-width: 980px) {
  .lm-maint-body { grid-template-columns: minmax(0, 1.2fr) minmax(280px, 0.8fr); }
}
.lm-maint-left, .lm-maint-right { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.lm-maint-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.lm-maint-section-title { font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; justify-content: space-between; align-items: center; gap: 8px; padding-bottom: 6px; border-bottom: 0.5px solid var(--dsw-alias-border-l4); }
.lm-maint-groups { display: flex; flex-wrap: wrap; gap: 4px; }
.lm-maint-group { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
.lm-maint-list { font-size: 11px; color: var(--dsw-alias-label-secondary); max-height: 160px; overflow: auto; display: flex; flex-direction: column; gap: 3px; }
.lm-maint-item { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-family: monospace; }
.lm-maint-gc { display: flex; flex-direction: column; gap: 4px; border-top: 0.5px solid var(--dsw-alias-border-l3); padding-top: 6px; }
/* Storage location row: the path can be long, so it wraps before the button. */
.lm-storage { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.lm-storage .lm-hint { overflow-wrap: anywhere; }
/* ---- Sessions-with-memory owner list ------------------------------------
   A compact two-column row: the label flexes and truncates, the action column
   has a fixed width so the retire button sits at the same x for every session
   regardless of how long its title is. Retired/missing rows are colour-coded
   in addition to their text badges so they stand out in a long list. */
.lm-owner-list { max-height: 300px; width: 100%; }
.lm-owner-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-family: inherit; }
.lm-owner-search, .lm-owner-select { border: 0.5px solid var(--dsw-alias-border-l4); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-radius: 6px; padding: 2px 7px; font: inherit; font-size: 11px; min-width: 0; }
.lm-owner-search { flex: 1 1 120px; }
.lm-owner-select { flex: 0 0 auto; }
.lm-owner-item { flex-wrap: nowrap; gap: 8px; font-family: inherit; border-left: 2px solid transparent; padding-left: 6px; }
/* At mid widths the two-column grid squeezes the owner column; let the three
   actions drop to a second line rather than truncating the title to nothing. */
@media (min-width: 980px) and (max-width: 1180px) {
  .lm-owner-item { flex-wrap: wrap; }
  .lm-owner-actions { justify-content: flex-start; width: 100%; }
}
.lm-owner-main { flex: 1 1 auto; min-width: 0; overflow: hidden; }
.lm-owner-title { font-size: 11px; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lm-owner-meta { font-size: 10px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lm-owner-actions { flex: 0 0 auto; display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 4px; }
.lm-owner-actions .lm-btn { min-width: 0; padding: 2px 6px; font-size: 11px; }
.lm-owner-retired { border-left-color: var(--dsw-alias-state-warn-primary); }
.lm-owner-retired .lm-owner-title { color: var(--dsw-alias-state-warn-primary); }
.lm-owner-missing { border-left-color: var(--dsw-alias-state-error-primary); }
.lm-owner-missing .lm-owner-title { color: var(--dsw-alias-state-error-primary); }
.lm-owner-count { font-size: 10px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
/* One chip per audit category, so a non-zero count is visible at a glance. */
.lm-mchips { display: flex; flex-wrap: wrap; gap: 5px; }
.lm-mchip { border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px; padding: 1px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.lm-mchip b { color: var(--dsw-alias-label-primary); font-weight: 600; }
.lm-mchip-hot { color: var(--dsw-alias-state-error-primary); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent); }
.lm-mchip-hot b { color: var(--dsw-alias-state-error-primary); }
/* Detail metrics: label whispers, value speaks. */
.lm-metrics { display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
.lm-metric { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
.lm-metric > span { color: var(--dsw-alias-label-secondary); }
.lm-metric > b { font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; word-break: break-word; }
/* Footer actions: destructive control is separated from the safe ones. */
.lm-actions-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l3); }
.lm-actions-footer .lm-push { margin-left: auto; }
.lm-body { white-space: pre-wrap; font-family: inherit; background: var(--dsw-alias-bg-base); border-radius: 6px; padding: 8px; max-height: 200px; overflow: auto; }
.lm-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.lm-err { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.lm-empty { color: var(--dsw-alias-label-tertiary); font-size: 12px; text-align: center; padding: 16px 12px; border: 0.5px dashed var(--dsw-alias-border-l4); border-radius: 6px; }
.lm-index { white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-base); border-radius: 6px; padding: 10px; max-height: 160px; overflow: auto; }
`

/**
 * Pick a dictionary from the live client locale.
 * @param {any} locale - the client locale service.
 * @returns {(key: string, params?: object) => string} translator.
 */
function bindText(locale) {
  const snapshot = locale?.getLocale?.() ?? locale?.getSnapshot?.()
  const id = String(snapshot?.id ?? snapshot?.locale ?? 'en')
  const dict = id.toLowerCase().startsWith('zh') ? TEXT.zh : TEXT.en
  return (key, params) => {
    const template = dict[key] ?? TEXT.en[key] ?? key
    return params === undefined ? template : template.replace(/\{(\w+)\}/g, (_match, name) => String(params[name] ?? ''))
  }
}

/**
 * @param {any} state - settings snapshot.
 * @param {string} key - field name.
 * @returns {boolean} whether the field carries a user override.
 */
function isOverridden(state, key) {
  const user = state?.user
  return user !== null && typeof user === 'object' && Object.prototype.hasOwnProperty.call(user, key)
}

/**
 * Build the compact one-liner the row shows on the bundle page.
 * @param {any} React - React runtime.
 * @param {Function} t - translator.
 * @param {any} state - accepted settings snapshot.
 * @returns {any} summary element.
 */
function summaryElement(React, t, state) {
  const value = state?.value ?? {}
  const route = value.provider && value.model ? `${value.provider}/${value.model}` : t('sessionRoute')
  const lines = [
    value.distillOnTurnEnd === false ? t('summaryOff') : t('summaryOn'),
    t('summaryDistillMode', { mode: value.distillMode ?? 'rules' }),
    t('summaryBudgets', {
      blocks: value.injectMaxTokens ?? '?',
      memory: value.memoryMaxTokens ?? '?',
      count: value.maxActiveBlocks ?? '?',
    }),
    t('summaryRoute', { route }),
  ]
  return React.createElement('div', { className: 'dm-settings' },
    React.createElement('style', null, CSS),
    lines.map((line, index) => React.createElement('p', { className: 'dm-summary', key: index }, line)))
}

/**
 * Build the full configuration page.
 * @param {any} React - React runtime.
 * @param {Function} t - translator.
 * @param {any} form - page-owner form: `{state, mutate}`.
 * @returns {any} page element.
 */
function pageElement(React, t, form) {
  const [drafts, setDrafts] = React.useState({})
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState(null)
  const state = form.state
  const revision = state?.revision

  // A settled write replaces the owner's snapshot; drop drafts that landed.
  React.useEffect(() => { setDrafts({}) }, [revision])

  const value = state?.value ?? {}
  const status = state?.status ?? 'loading'
  const writable = state?.writable !== false
  const disabled = !writable || busy
  const draftKeys = Object.keys(drafts)

  const submit = async (ops, onAccepted) => {
    setBusy(true)
    setNotice(null)
    try {
      const accepted = await form.mutate(ops, revision)
      if (accepted) onAccepted()
      else setNotice({ tone: 'error', text: t('refused') })
    } catch (error) {
      setNotice({ tone: 'error', text: t('failed', { reason: error instanceof Error ? error.message : String(error) }) })
    } finally {
      setBusy(false)
    }
  }

  // An emptied numeric input is a draft with no value. It must not be submitted as
  // `0` (below the schema minimum) and it is not an `unset` either — that is what
  // Reset is for — so it is skipped and the field keeps its stored value.
  const pending = draftKeys.filter((key) => drafts[key] !== '')
  const emptied = draftKeys.length - pending.length

  const save = () => submit(
    pending.map((key) => ({ op: 'set', path: [key], value: drafts[key] })),
    () => {
      setDrafts({})
      setNotice({
        tone: 'ok',
        text: emptied > 0
          ? t('savedSkipped', { count: emptied })
          : t('saved'),
      })
    },
  )

  const reset = (key) => submit([{ op: 'unset', path: [key] }], () => {
    setDrafts((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })
  })

  const rows = FIELDS.map((field) => {
    const dirty = Object.prototype.hasOwnProperty.call(drafts, field.key)
    const current = dirty ? drafts[field.key] : value[field.key]
    const edit = (next) => {
      setNotice(null)
      setDrafts((existing) => ({ ...existing, [field.key]: next }))
    }
    const controlId = `dm-${field.key}`
    const common = { id: controlId, 'aria-label': t(field.key), 'aria-describedby': `${controlId}-hint`, disabled }
    let control
    if (field.kind === 'boolean') {
      control = React.createElement('input', {
        type: 'checkbox',
        checked: current === true,
        ...common,
        onChange: (event) => edit(event.target.checked),
      })
    } else if (field.kind === 'number') {
      control = React.createElement('input', {
        type: 'number',
        value: current === undefined || current === null ? '' : String(current),
        ...common,
        ...(field.step === undefined ? {} : { step: field.step }),
        ...(field.min === undefined ? {} : { min: field.min }),
        ...(field.max === undefined ? {} : { max: field.max }),
        onChange: (event) => {
          const raw = event.target.value
          // An emptied input stays empty in the draft. Mapping it to 0 submitted a
          // value below every `minimum` in the schema, so the Host clamped or
          // refused it and the edit could never stick. `save` skips empty drafts.
          if (raw === '') edit('')
          else if (Number.isFinite(Number(raw))) edit(Number(raw))
        },
      })
    } else if (field.kind === 'select') {
      control = React.createElement('select', {
        value: current === undefined || current === null ? '' : String(current),
        ...common,
        onChange: (event) => {
          const raw = event.target.value
          const match = (field.options ?? []).find(option => String(option) === raw)
          edit(match !== undefined ? match : raw)
        },
      }, (field.options ?? []).map(option => React.createElement('option', {
        key: String(option),
        value: String(option),
      }, String(option))))
    } else {
      control = React.createElement('input', {
        type: 'text',
        value: current === undefined || current === null ? '' : String(current),
        ...common,
        onChange: (event) => edit(event.target.value),
      })
    }
    return React.createElement('div', { className: 'dm-row', key: field.key, 'data-dirty': dirty ? 'true' : undefined },
      React.createElement('div', { className: 'dm-label' },
        React.createElement('label', { htmlFor: controlId }, t(field.key)),
        React.createElement('span', { className: 'dm-hint', id: `${controlId}-hint` }, t(`${field.key}Hint`)),
        dirty ? React.createElement('span', { className: 'dm-tag' }, t('overridden')) : null),
      React.createElement('div', { className: 'dm-control' },
        control,
        isOverridden(state, field.key)
          ? React.createElement('button', {
            type: 'button',
            disabled,
            'aria-label': t('resetField', { field: t(field.key) }),
            onClick: () => { void reset(field.key) },
          }, t('reset'))
          : null))
  })

  const groups = []
  let openGroup = null
  for (let index = 0; index < rows.length; index += 1) {
    const field = FIELDS[index]
    if (openGroup === null || openGroup.name !== field.group) {
      openGroup = { name: field.group, rows: [] }
      groups.push(openGroup)
    }
    openGroup.rows.push(rows[index])
  }

  const body = status === 'loading'
    ? React.createElement('p', { className: 'dm-status' }, t('loading'))
    : status === 'unavailable'
      ? React.createElement('p', { className: 'dm-status' }, t('unavailable'))
      : React.createElement(React.Fragment, null,
        groups.map((group) => {
          const headingId = `dm-group-${group.name}`
          return React.createElement('section', { className: 'dm-group', key: group.name, 'aria-labelledby': headingId },
            React.createElement('h3', { id: headingId }, t(group.name)),
            group.rows)
        }),
        React.createElement('div', { className: 'dm-footer' },
          notice === null ? null : React.createElement('p', {
            className: 'dm-status',
            'data-tone': notice.tone,
            role: notice.tone === 'error' ? 'alert' : 'status',
            'aria-live': notice.tone === 'error' ? 'assertive' : 'polite',
          }, notice.text),
          React.createElement('div', { className: 'dm-actions' },
            React.createElement('button', {
              type: 'button',
              'data-primary': true,
              disabled: disabled || pending.length === 0,
              onClick: () => { void save() },
            }, t('save')),
            React.createElement('button', {
              type: 'button',
              disabled: disabled || draftKeys.length === 0,
              onClick: () => { setDrafts({}); setNotice(null) },
            }, t('discard')))))

  return React.createElement('div', { className: 'dm-settings' },
    React.createElement('style', null, CSS),
    React.createElement('p', { className: 'dm-intro' }, t('intro')),
    writable ? null : React.createElement('p', { className: 'dm-status' }, t('readOnly')),
    body)
}

/** Fetch the read-only Memory snapshot from the same-origin host route. */
async function loadMemoryState(sessionId) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const response = await fetch(`/lazymemory/state${query}`, { headers: { accept: 'application/json' } })
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (body?.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
  return body
}

/** POST one maintenance action to the same-origin host route. */
async function postMemoryAction(sessionId, action, id, kind) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const body = kind === undefined ? { action, id } : { action, id, kind }
  const response = await fetch(`/lazymemory/action${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`)
  return result
}

/** Preview or apply opt-in node expiry through the GC route. */
async function postMemoryGC(sessionId, apply) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const response = await fetch(`/lazymemory/gc${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ apply: apply === true }),
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`)
  return result
}

/** Ask the host to reveal the memory folder in the OS file manager. */
async function postMemoryReveal(sessionId) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const response = await fetch(`/lazymemory/reveal${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({}),
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`)
  return result
}

/** Reclaim SQLite freelist pages (VACUUM) through the dedicated route. */
async function postMemoryVacuum(sessionId) {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
  const response = await fetch(`/lazymemory/vacuum${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({}),
  })
  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}`)
  }
  if (result?.ok !== true) throw new Error(result?.error ?? `HTTP ${response.status}`)
  return result
}

/** Format a byte count for display in the storage/vacuum panel. */
function formatBytes(value) {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1048576).toFixed(2)} MB`
}

/** Format an age in ms as a short human string. */
function formatAge(ms, t) {
  if (!Number.isFinite(ms)) return t('viewAgeUnknown')
  if (ms < 60000) return t('viewAgeSec', { n: Math.max(0, Math.round(ms / 1000)) })
  if (ms < 3600000) return t('viewAgeMin', { n: Math.round(ms / 60000) })
  if (ms < 86400000) return t('viewAgeHour', { n: Math.round(ms / 3600000) })
  return t('viewAgeDay', { n: Math.round(ms / 86400000) })
}

/** Localized mode label with a raw fallback for unknown modes. */
function modeLabel(t, mode) {
  const key = `viewMode${String(mode ?? '').charAt(0).toUpperCase()}${String(mode ?? '').slice(1)}`
  return TEXT.en[key] !== undefined ? t(key) : String(mode ?? '—')
}

/** Localized maturity-regime label with a raw fallback. */
function regimeLabel(t, regime) {
  const key = `viewRegime${String(regime ?? '').charAt(0).toUpperCase()}${String(regime ?? '').slice(1)}`
  return TEXT.en[key] !== undefined ? t(key) : String(regime ?? '—')
}

/** Render one tier bar segment. */
function TierBar({ t, tiers, tokens, total, tokenTotal }) {
  const h = React.createElement
  const parts = [
    { key: 'short', cls: 'lm-bar-short', dot: 'lm-dot-short', count: tiers.short ?? 0 },
    { key: 'long', cls: 'lm-bar-long', dot: 'lm-dot-long', count: tiers.long ?? 0 },
    { key: 'archived', cls: 'lm-bar-archived', dot: 'lm-dot-archived', count: tiers.archived ?? 0 },
  ]
  const labelOf = (part) => t(`viewTier${part.key.charAt(0).toUpperCase()}${part.key.slice(1)}`)
  const share = (count, sum) => `${sum > 0 ? (count / sum) * 100 : 0}%`
  return h(React.Fragment, null,
    h('div', { className: 'lm-bars', role: 'img', 'aria-label': t('viewOverview') },
      parts.map(part => part.count > 0
        ? h('div', {
          key: part.key,
          className: part.cls,
          style: { width: share(part.count, total) },
          title: `${labelOf(part)}: ${part.count}`,
        })
        : null)),
    // The same split again by stored body size: counts alone hide how much of
    // the budget a tier actually costs.
    tokenTotal > 0
      ? h('div', { className: 'lm-bars lm-bars-thin', role: 'img', 'aria-label': t('viewTokensPerTier') },
        parts.map(part => (tokens?.[part.key] ?? 0) > 0
          ? h('div', {
            key: part.key,
            className: part.cls,
            style: { width: share(tokens[part.key], tokenTotal) },
            title: `${labelOf(part)}: ${tokens[part.key]} tokens`,
          })
          : null))
      : null,
    // A legend the eye can read, instead of the meaning living only in a title.
    h('div', { className: 'lm-legend' },
      parts.map(part => h('span', { key: part.key },
        h('span', { className: `lm-dot ${part.dot}`, 'aria-hidden': true }),
        labelOf(part), ' ',
        h('b', null, part.count)))),
    h('div', { className: 'lm-legend' }, t('viewTokensPerTierLegend', { tokens: tokenTotal })))
}

/** Overview card: tier distribution, index budget and lookup budgets. */
function OverviewCard({ t, state, onRevealStorage, revealBusy }) {
  const h = React.createElement
  const storage = state.storage
  const tiers = state.tiers ?? {}
  const tokens = state.tierTokens ?? {}
  const total = state.totals?.nodes ?? 0
  const tokenTotal = state.totals?.tokens ?? 0
  return h('section', { className: 'lm-card' },
    h('div', { className: 'lm-card-title' }, t('viewOverview'),
      h('span', { className: 'lm-hint' }, t('viewMode', { mode: modeLabel(t, state.settings?.distillMode ?? 'rules') }))),
    h('div', { className: 'lm-ovgrid' },
      // Left: the tier picture, which is what the panel is about.
      h('div', { className: 'lm-ovcol' },
        h(TierBar, { t, tiers, tokens, total, tokenTotal }),
        h('div', { className: 'lm-stats' },
          h('span', { className: 'lm-chip' }, t('viewNodes', {
            count: total,
            blocks: state.totals?.blocks ?? 0,
            pinned: state.totals?.pinned ?? 0,
          })),
          h('span', { className: 'lm-chip' }, t('viewNodesTokens', { tokens: tokenTotal })))),
      // Right: the diagnostics that explain the picture above.
      h('div', { className: 'lm-ovcol' },
        h('div', { className: 'lm-hint' }, t('viewIndexLine', {
          lines: state.index?.lines ?? 0,
          maxNodes: state.settings?.indexMaxNodes ?? 0,
          tokens: state.index?.tokens ?? 0,
          maxTokens: state.settings?.indexMaxTokens ?? 0,
          hidden: state.index?.hidden ?? 0,
        })),
        h('div', { className: 'lm-hint' }, t('viewRegimeLine', {
          regime: regimeLabel(t, state.index?.regime),
          cap: state.index?.externalCap ?? 0,
        })),
        state.compaction ? h('div', { className: 'lm-hint' },
          t('viewCompaction', {
            status: t(state.compaction.softCompaction ? 'viewCompactionOn' : 'viewCompactionOff'),
            threshold: state.compaction.usable ? state.compaction.thresholdTokens : '—',
            ratio: state.compaction.effectiveRatio,
            capNote: state.compaction.capBinds ? t('viewCompactionCapBinds') : '',
          }),
          h('br'),
          t('viewCompactionWindow', {
            window: state.compaction.contextWindow || '—',
            headroom: state.compaction.headroom,
          }),
          state.compaction.reason ? h(React.Fragment, null,
            h('br'),
            t('viewCompactionReason', { reason: state.compaction.reason }),
          ) : null,
        ) : null,
        h('div', { className: 'lm-hint' }, t('viewBudgets', {
          trace: state.budgets?.traceNodesThisWindow ?? 0,
          traceMax: state.budgets?.maxTraceNodesPerWindow ?? 0,
          recalls: state.budgets?.recallsThisWindow ?? 0,
          max: state.budgets?.maxRecallsPerStep ?? 0,
          step: state.budgets?.step ?? 0,
        })),
        h('div', { className: 'lm-hint' }, t('viewSessionLookups', {
          recall: state.budgets?.totalLookups?.recalls ?? 0,
          search: state.budgets?.totalLookups?.search ?? 0,
          trace: state.budgets?.totalLookups?.trace ?? 0,
        })),
        storage ? h('div', { className: 'lm-storage' },
          h('span', { className: 'lm-hint' }, t('viewStoragePath', { path: storage.path || storage.folder || '—' })),
          storage.stats
            ? h('span', { className: 'lm-hint' }, t('viewStorageSize', {
              bytes: formatBytes(storage.stats.bytes),
              free: formatBytes(storage.stats.freelistBytes),
              ratio: `${Math.round((storage.stats.reclaimableRatio ?? 0) * 100)}%`,
            }))
            : null,
          storage.canReveal && typeof onRevealStorage === 'function'
            ? h('button', {
              type: 'button', className: 'lm-btn', disabled: revealBusy === true,
              onClick: onRevealStorage,
            }, t(revealBusy === true ? 'viewStorageRevealing' : 'viewStorageReveal'))
            : null) : null)))
}

/**
 * Node browser: a filterable card grid instead of a wide table. Each card
 * selects a node for the detail card. Filters are local UI state; they never
 * change the injected index or the stored nodes.
 */
function NodesTable({ t, state, selectedId, onSelect }) {
  const h = React.createElement
  const all = state.nodes ?? []
  const [query, setQuery] = React.useState('')
  const [scope, setScope] = React.useState('all')
  const [tier, setTier] = React.useState('all')
  const [sort, setSort] = React.useState('value')
  const [colorBy, setColorBy] = React.useState('tier')
  const [limit, setLimit] = React.useState(120)

  const q = query.trim().toLowerCase()
  const filtered = all.filter(node => {
    if (scope !== 'all' && (node.origin ?? 'own') !== scope) return false
    if (tier !== 'all' && node.tier !== tier) return false
    if (q === '') return true
    const haystack = [node.id, node.abstract, node.title, node.body, ...(node.tags ?? [])]
      .filter(part => typeof part === 'string').join(' ').toLowerCase()
    return haystack.includes(q)
  })
  const sorted = [...filtered].sort((a, b) => {
    if (sort === 'age') return (a.ageMs ?? 0) - (b.ageMs ?? 0)
    if (sort === 'id') return String(a.id).localeCompare(String(b.id))
    if (sort === 'access') return (b.accessCount ?? 0) - (a.accessCount ?? 0)
    return (b.value ?? 0) - (a.value ?? 0)
  })
  const shown = sorted.slice(0, limit)

  const tooltipOf = (node) => {
    const origin = node.origin ?? 'own'
    const parts = [
      `${node.id} · ${node.kind}`,
      `${t(`viewTier${node.tier.charAt(0).toUpperCase()}${node.tier.slice(1)}`)} · ${t(`viewScope${origin.charAt(0).toUpperCase()}${origin.slice(1)}`)}`,
      t('viewCardValue', { value: node.value ?? 0 }),
      t('viewDetailMetrics', { value: node.value ?? 0, imp: node.importance ?? 0, pin: node.pinned ? t('viewPinned') : t('viewUnpinned') }),
      t('viewDetailSignals', { access: node.accessCount ?? 0, miss: node.missCount ?? 0, inject: node.injectCount ?? 0 }),
      formatAge(node.ageMs, t),
      (node.abstract || node.title || (node.body ?? '')).slice(0, 200),
    ]
    if ((node.tags ?? []).length > 0) parts.push((node.tags ?? []).join(', '))
    if (node.external) parts.push(t('viewExternal'))
    return parts.join('\n')
  }
  const colorClassOf = (node) => {
    if (colorBy === 'tier') return `lm-block-tier-${node.tier}`
    if (colorBy === 'scope') return `lm-block-scope-${node.origin ?? 'own'}`
    return `lm-block-value-${node.value ?? 0}`
  }

  if (all.length === 0) return h('p', { className: 'lm-empty' }, t('viewEmpty'))
  const options = (current, values, labelOf) => values.map(option => h('option', {
    key: option, value: option, selected: current === option,
  }, labelOf(option)))
  return h(React.Fragment, null,
    h('div', { className: 'lm-filters' },
      h('input', {
        type: 'search', value: query, placeholder: t('viewFilterPlaceholder'),
        'aria-label': t('viewFilterPlaceholder'),
        onChange: (event) => setQuery(event.target.value),
      }),
      h('select', {
        value: scope, 'aria-label': t('viewFilterScope'),
        onChange: (event) => setScope(event.target.value),
      }, options(scope, ['all', 'own', 'workspace', 'global'], v => v === 'all' ? t('viewFilterAll') : t(`viewScope${v.charAt(0).toUpperCase()}${v.slice(1)}`))),
      h('select', {
        value: tier, 'aria-label': t('viewFilterTier'),
        onChange: (event) => setTier(event.target.value),
      }, options(tier, ['all', 'short', 'long', 'archived'], v => v === 'all' ? t('viewFilterAll') : t(`viewTier${v.charAt(0).toUpperCase()}${v.slice(1)}`))),
      h('select', {
        value: sort, 'aria-label': t('viewSort'),
        onChange: (event) => setSort(event.target.value),
      }, options(sort, ['value', 'age', 'access', 'id'], v => t(`viewSort${v.charAt(0).toUpperCase()}${v.slice(1)}`))),
      h('select', {
        value: colorBy, 'aria-label': t('viewColorBy'),
        onChange: (event) => setColorBy(event.target.value),
      }, options(colorBy, ['value', 'tier', 'scope'], v => t(`viewColor${v.charAt(0).toUpperCase()}${v.slice(1)}`))),
      h('span', { className: 'lm-hint', title: t('viewColorLegendTitle') }, t('viewColorLegend')),
      h('span', { className: 'lm-hint' }, t('viewShown', { shown: shown.length, total: all.length }))),
    h('div', { className: 'lm-grid' }, shown.map(node => h('div', {
      key: node.id,
      className: `lm-card-node ${colorClassOf(node)}${node.scope === 'permanent' ? ' lm-block-global' : ''}${node.inIndex === false ? ' lm-card-node-out' : ''}${node.id === selectedId ? ' lm-card-node-selected' : ''}`,
      tabIndex: 0,
      role: 'button',
      title: tooltipOf(node),
      'aria-label': tooltipOf(node),
      // `aria-selected` is only valid on roles that support selection (option, row,
      // tab). This square is `role="button"`, whose pressed state is `aria-pressed`.
      'aria-pressed': node.id === selectedId,
      onClick: () => onSelect(node.id),
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(node.id)
        }
      },
    }, node.scope === 'permanent' ? h('span', { className: 'lm-global-glyph', 'aria-hidden': true }, '🌐') : null))),
    sorted.length > shown.length
      ? h('div', { className: 'lm-more' }, t('viewMore', { count: sorted.length - shown.length }))
      : null)
}

/** Detail card for the selected node. */
function DetailCard({ t, node, sessionId, onAction, actionBusy }) {
  const h = React.createElement
  if (node === undefined || node === null) {
    // Same shell as the populated card so the empty state keeps the split
    // layout and the accent border instead of collapsing to a plain panel.
    return h('section', { className: 'lm-card lm-card-detail' },
      h('div', { className: 'lm-card-title' }, t('viewDetail')),
      h('p', { className: 'lm-empty' }, t('viewDetailNone')))
  }
  const source = node.source !== null && typeof node.source === 'object' ? node.source : null
  const origin = node.origin ?? 'own'
  const originLabel = t(`viewScope${origin.charAt(0).toUpperCase()}${origin.slice(1)}`)
  // One label/value row per metric: the label whispers, the value carries.
  const metric = (key, label, value) => h('div', { className: 'lm-metric', key },
    h('span', null, label), h('b', null, value))
  return h('section', { className: 'lm-card lm-card-detail' },
    h('div', { className: 'lm-card-title' }, t('viewDetail'), h('span', { className: 'lm-hint' }, node.id)),
    h('div', { className: 'lm-metrics' },
      metric('tier', t('viewColTier'), t(`viewTier${node.tier.charAt(0).toUpperCase()}${node.tier.slice(1)}`)),
      metric('scope', t('viewColScope'), `${originLabel}${node.external ? ` · ${t('viewExternal')}` : ''}`),
      metric('value', t('viewColValue'), t('viewDetailMetrics', {
        value: node.value ?? 0,
        imp: node.importance ?? 0,
        pin: node.pinned ? t('viewPinned') : t('viewUnpinned'),
      })),
      metric('signals', t('viewDetailSignals'), t('viewDetailSignals', {
        access: node.accessCount ?? 0,
        miss: node.missCount ?? 0,
        inject: node.injectCount ?? 0,
      })),
      metric('index', t('viewColIndex'), node.inIndex === false ? t('viewNotInIndex') : t('viewInIndex')),
      source === null ? null : metric('source', t('viewDetailSource', { from: source.fromSeq, to: source.toSeq }), source.sessionId),
      (node.tags ?? []).length > 0 ? metric('tags', t('viewColTags'), node.tags.join(', ')) : null),
    h('div', { className: 'lm-body' }, node.body ?? ''),
    node.bodyTruncated ? h('div', { className: 'lm-hint' }, t('viewBodyTruncated')) : null,
    node.tier === 'archived' ? h('div', { className: 'lm-hint' }, t('viewArchivedHint')) : null,
    h('div', { className: 'lm-actions-footer' },
      h('span', { className: 'lm-hint' }, t('viewActions')),
      h('button', {
        type: 'button', className: 'lm-btn', disabled: actionBusy,
        onClick: () => onAction(node.pinned ? 'unpin' : 'pin', node.id),
      }, node.pinned ? t('viewActionUnpin') : t('viewActionPin')),
      h('button', {
        type: 'button', className: 'lm-btn', disabled: actionBusy,
        title: t('viewActionGlobalHint'),
        onClick: () => onAction(node.scope === 'permanent' ? 'localize' : 'globalize', node.id),
      }, node.scope === 'permanent' ? t('viewActionLocalize') : t('viewActionGlobalize')),
      h('button', {
        type: 'button', className: 'lm-btn lm-btn-danger lm-push', disabled: actionBusy,
        onClick: () => {
          if (typeof window === 'undefined' || window.confirm(t('viewActionConfirm', { id: node.id }))) {
            onAction('forget', node.id, 'node')
          }
        },
      }, t('viewActionForget'))))
}

/**
 * "Sessions with memory" list: filterable, colour-coded, bounded-height view of
 * the owners. Kept separate from MaintenanceCard so the filter state and the
 * row rendering do not bloat the audit card, and so each row has a fixed action
 * column (the retire button no longer shifts with title length).
 */
function OwnerList({ t, owners, busy, onAction, ownerQuery, setOwnerQuery, ownerStatus, setOwnerStatus }) {
  const h = React.createElement
  const query = ownerQuery.trim().toLowerCase()
  const filtered = owners.filter(owner => {
    if (ownerStatus === 'retired' && !owner.retired) return false
    if (ownerStatus === 'missing' && !owner.missing) return false
    if (ownerStatus === 'active' && (owner.retired || owner.missing)) return false
    if (query === '') return true
    return `${owner.title ?? ''} ${owner.id}`.toLowerCase().includes(query)
  })
  // Stable order: active first, then retired, then missing; within a status the
  // biggest node count leads so the most relevant sessions stay at the top.
  const ordered = [...filtered].sort((a, b) => {
    const rank = (owner) => owner.retired ? 1 : owner.missing ? 2 : 0
    return (rank(a) - rank(b)) || ((b.nodes ?? 0) - (a.nodes ?? 0)) || a.id.localeCompare(b.id)
  })

  return h('div', { className: 'lm-owner-list' },
    h('div', { className: 'lm-owner-tools' },
      h('input', {
        type: 'search', className: 'lm-owner-search', value: ownerQuery,
        placeholder: t('viewMaintOwnerFilter'), 'aria-label': t('viewMaintOwnerFilter'),
        onInput: (event) => setOwnerQuery(event.target.value ?? ''),
      }),
      h('select', {
        className: 'lm-owner-select', value: ownerStatus, 'aria-label': t('viewMaintOwnerStatus'),
        onChange: (event) => setOwnerStatus(event.target.value ?? 'all'),
      },
        h('option', { value: 'all' }, t('viewMaintOwnerAll')),
        h('option', { value: 'active' }, t('viewMaintOwnerActive')),
        h('option', { value: 'retired' }, t('viewMaintOwnerRetiredOnly')),
        h('option', { value: 'missing' }, t('viewMaintOwnerMissingOnly')))),
    h('div', { className: 'lm-hint' }, t('viewMaintOwnerShown', { shown: ordered.length, total: owners.length })),
    h('div', { className: 'lm-maint-list' }, ordered.length === 0
      ? h('div', { className: 'lm-hint' }, t('viewMaintOwnerNone'))
      : ordered.map(owner => {
        const statusClass = owner.retired ? ' lm-owner-retired' : owner.missing ? ' lm-owner-missing' : ''
        // A human-facing label for confirms and aria-labels: the row shows the
        // title prominently, so the confirmation must name the same thing.
        const label = owner.title || owner.id
        // Prefer the reachable count for confirms: that is what the action
        // actually touches, not the store-wide count shown in the row.
        const affected = Number.isFinite(owner.visibleNodes) ? owner.visibleNodes : (owner.nodes ?? 0)
        return h('div', { key: owner.id, className: `lm-maint-item lm-owner-item${statusClass}` },
          h('span', { className: 'lm-owner-main' },
            h('div', { className: 'lm-owner-title' }, owner.title || owner.id,
              h('span', { className: 'lm-owner-count' }, ` · ${owner.nodes ?? 0}`)),
            h('div', { className: 'lm-owner-meta' },
              `${owner.title ? t('viewMaintOwnerId', { id: owner.id }) : owner.id}`
              + `${owner.retired ? ` · ${t('viewMaintOwnerRetired')}` : ''}`
              + `${owner.missing ? ` · ${t('viewMaintOwnerMissing')}` : ''}`)),
          h('span', { className: 'lm-owner-actions' },
            h('button', {
              type: 'button', className: 'lm-btn', disabled: busy,
              onClick: () => {
                const message = owner.retired ? t('viewMaintUnretireConfirm', { id: owner.id }) : t('viewMaintRetireConfirm', { id: owner.id })
                if (typeof window === 'undefined' || window.confirm(message)) {
                  onAction(owner.retired ? 'unretireSession' : 'retireSession', owner.id)
                }
              },
            }, owner.retired ? t('viewMaintUnretire') : t('viewMaintRetire')),
            // A session confirmed gone from storage still owns nodes here, but
            // those nodes are unreachable from every live space — that is why
            // the normal batch buttons are hidden. Offer a dedicated action that
            // deletes them space-independently (host-side it re-verifies the
            // owner is genuinely absent before deleting anything).
            owner.missing === true && (owner.nodes ?? 0) > 0
              ? h('button', {
                type: 'button', className: 'lm-btn lm-btn-danger', disabled: busy,
                title: t('viewMaintBatchHint'),
                'aria-label': t('viewMaintDeleteMissing', { id: label }),
                onClick: () => {
                  if (typeof window === 'undefined' || window.confirm(t('viewMaintDeleteMissingConfirm', { id: label, count: owner.nodes ?? 0 }))) {
                    onAction('deleteMissingOwnerNodes', owner.id)
                  }
                },
              }, t('viewMaintDeleteMissing'))
              : null,
            // Owners whose nodes live only in another workspace space: the
            // space-confined batch buttons below are hidden (they always fail),
            // so offer explicit all-spaces variants behind a strong confirm.
            owner.visibleNodes === 0 && (owner.nodes ?? 0) > 0 && !owner.missing
              ? h(React.Fragment, null,
                h('button', {
                  type: 'button', className: 'lm-btn', disabled: busy,
                  title: t('viewMaintBatchAllSpacesHint'),
                  'aria-label': t('viewMaintArchiveAllSpacesLabel', { id: label }),
                  onClick: () => {
                    if (typeof window === 'undefined' || window.confirm(t('viewMaintArchiveAllSpacesConfirm', { id: label, count: owner.nodes ?? 0 }))) {
                      onAction('archiveOwnerNodesAllSpaces', owner.id)
                    }
                  },
                }, t('viewMaintArchiveAllSpaces')),
                h('button', {
                  type: 'button', className: 'lm-btn lm-btn-danger', disabled: busy,
                  title: t('viewMaintBatchAllSpacesHint'),
                  'aria-label': t('viewMaintDeleteAllSpacesLabel', { id: label }),
                  onClick: () => {
                    if (typeof window === 'undefined' || window.confirm(t('viewMaintDeleteAllSpacesConfirm', { id: label, count: owner.nodes ?? 0 }))) {
                      onAction('deleteOwnerNodesAllSpaces', owner.id)
                    }
                  },
                }, t('viewMaintDeleteAllSpaces')))
              : null,
            // The owner list is store-wide, but bulk delete/archive is confined
            // to this session's visible space. Hide both destructive controls for
            // unreachable owners instead of offering an action that always fails.
            owner.visibleNodes === 0 ? null : h(React.Fragment, null,
              h('button', {
                type: 'button', className: 'lm-btn', disabled: busy,
                title: t('viewMaintBatchHint'),
                'aria-label': t('viewMaintArchiveLabel', { id: label }),
                onClick: () => {
                  if (typeof window === 'undefined' || window.confirm(t('viewMaintArchiveConfirm', { id: label, count: affected }))) {
                    onAction('archiveSessionNodes', owner.id)
                  }
                },
              }, t('viewMaintArchiveSession')),
              h('button', {
                type: 'button', className: 'lm-btn lm-btn-danger', disabled: busy,
                title: t('viewMaintBatchHint'),
                'aria-label': t('viewMaintDeleteLabel', { id: label }),
                onClick: () => {
                  if (typeof window === 'undefined' || window.confirm(t('viewMaintDeleteConfirm', { id: label, count: affected }))) {
                    onAction('deleteSessionNodes', owner.id)
                  }
                },
              }, t('viewMaintDeleteSession')))))
      })))
}

/**
 * Maintenance card: audit counts from analyze() plus per-item controls.
 * Each category can be expanded to act on the listed nodes directly — Pin
 * protects an orphan, Delete prunes it. Both reuse the guarded action route.
 */
function MaintenanceCard({
  t, maintenance, onAction, onRefresh, busy,
  gcPreview, gcBusy, onGCPreview, onGCApply, gcConfig,
  storage, onVacuum, vacuumBusy,
}) {
  const h = React.createElement
  const counts = maintenance?.counts
  // Owners open by default so the wide left column is never an empty shell;
  // the other categories stay collapsed until asked for.
  const [open, setOpen] = React.useState('owners')
  const [ownerQuery, setOwnerQuery] = React.useState('')
  const [ownerStatus, setOwnerStatus] = React.useState('all')

  const groups = [
    { key: 'pruneCandidates', label: t('viewMaintPrune'), ids: maintenance?.pruneCandidates ?? [], actions: true },
    { key: 'orphans', label: t('viewMaintOrphans'), ids: maintenance?.orphans ?? [], actions: true },
    { key: 'staleSessionNodes', label: t('viewMaintStale'), ids: maintenance?.staleSessionNodes ?? [], actions: true },
    { key: 'protectedOrphans', label: t('viewMaintProtected'), ids: maintenance?.protectedOrphans ?? [], actions: false },
    { key: 'dangling', label: t('viewMaintDangling'), ids: maintenance?.dangling ?? [], actions: false },
    { key: 'cycles', label: t('viewMaintCycles'), ids: (maintenance?.cycles ?? []).map(cycle => cycle.join(' → ')), actions: false },
  ]

  return h('section', { className: 'lm-card' },
    h('div', { className: 'lm-card-title' }, t('viewMaintenance'),
      h('button', {
        type: 'button', className: 'lm-btn', disabled: busy, onClick: onRefresh,
      }, t('viewMaintRerun'))),
    counts === undefined || counts === null
      ? h('p', { className: 'lm-empty' }, t('viewMaintenanceNone'))
      : h(React.Fragment, null,
        // One chip per category: a non-zero audit finding is visible at a
        // glance instead of hidden inside a single run-on sentence.
        h('div', { className: 'lm-mchips' },
          [
            { key: 'nodes', label: t('viewMaintNodes'), count: counts.nodes ?? 0 },
            { key: 'orphans', label: t('viewMaintOrphans'), count: counts.orphans ?? 0, hot: true },
            { key: 'protected', label: t('viewMaintProtected'), count: counts.protectedOrphans ?? 0 },
            { key: 'prune', label: t('viewMaintPrune'), count: counts.pruneCandidates ?? 0, hot: true },
            { key: 'stale', label: t('viewMaintStale'), count: counts.staleSessionNodes ?? 0, hot: true },
            { key: 'dangling', label: t('viewMaintDangling'), count: counts.dangling ?? 0, hot: true },
            { key: 'cycles', label: t('viewMaintCycles'), count: counts.cycles ?? 0, hot: true },
          ].map(item => h('span', {
            key: item.key,
            className: `lm-mchip${item.hot === true && item.count > 0 ? ' lm-mchip-hot' : ''}`,
          }, item.label, ' ', h('b', null, item.count)))),
        h('div', { className: 'lm-maint-body' },
          // Left column: the owner list gets the full column width so the long
          // session rows and their three actions fill the panel instead of
          // leaving empty space to the right.
          h('div', { className: 'lm-maint-left' },
            (maintenance?.owners ?? []).length > 0 ? h('div', { className: 'lm-maint-section' },
              h('button', {
                type: 'button', className: 'lm-btn', disabled: busy,
                onClick: () => setOpen(open === 'owners' ? null : 'owners'),
              }, `${t('viewMaintOwners')} (${maintenance.owners.length}) ${open === 'owners' ? '▾' : '▸'}`),
              open === 'owners' ? h(OwnerList, {
                t, owners: maintenance.owners, busy, onAction, ownerQuery, setOwnerQuery, ownerStatus, setOwnerStatus,
              }) : null) : null),
          // Right column: audit categories and the bounded expiry controls.
          h('div', { className: 'lm-maint-right' },
            h('div', { className: 'lm-maint-groups' }, groups.map(group => {
              if (group.ids.length === 0) return null
              const expanded = open === group.key
              return h('div', { key: group.key, className: 'lm-maint-group' },
                h('button', {
                  type: 'button', className: 'lm-btn', disabled: busy,
                  onClick: () => setOpen(expanded ? null : group.key),
                }, `${group.label} (${group.ids.length}) ${expanded ? '▾' : '▸'}`),
                expanded ? h('div', { className: 'lm-maint-list' }, group.ids.map((id, index) => {
                  // `dangling` and `brokenChains` entries are `{id, target}`
                  // objects, not ids: String(entry) rendered "[object Object]".
                  // Show the relation the report actually describes.
                  const entry = id !== null && typeof id === 'object' ? id : null
                  const label = entry === null
                    ? String(id)
                    : `${entry.id ?? '?'} → ${entry.target ?? entry.missing ?? '?'}`
                  const nodeId = group.actions ? String(label).split(' → ')[0] : null
                  return h('div', { key: `${group.key}-${index}`, className: 'lm-maint-item' },
                    h('span', null, label),
                    group.actions ? h('span', { className: 'lm-actions' },
                      h('button', {
                        type: 'button', className: 'lm-btn', disabled: busy,
                        onClick: () => onAction('pin', nodeId),
                      }, t('viewActionPin')),
                      h('button', {
                        type: 'button', className: 'lm-btn lm-btn-danger', disabled: busy,
                        onClick: () => {
                          if (typeof window === 'undefined' || window.confirm(t('viewActionConfirm', { id: nodeId }))) {
                            onAction('forget', nodeId, 'node')
                          }
                        },
                      }, t('viewActionForget'))) : null)
                })) : null)
            }))),
            h('div', { className: 'lm-maint-gc' },
          gcConfig && gcConfig.enabled === false
            ? h('div', { className: 'lm-hint' }, t('viewGCConfigOff'))
            : gcConfig && gcConfig.dryRun === true
              ? h('div', { className: 'lm-hint' }, t('viewGCConfigDry'))
              : null,
          h('div', { className: 'lm-actions' },
            h('span', { className: 'lm-hint' }, t('viewGCLabel')),
            h('button', {
              type: 'button', className: 'lm-btn', disabled: busy || gcBusy,
              onClick: onGCPreview,
            }, t('viewGCPreview')),
            // Deleting needs BOTH opt-ins. Offering the button while gcDryRun is
            // on produced a click that silently changed nothing.
            gcPreview !== null && gcPreview.candidates?.length > 0 && gcPreview.enabled
              && gcPreview.dryRun === false && !gcPreview.applied
              ? h('button', {
                type: 'button', className: 'lm-btn lm-btn-danger', disabled: busy || gcBusy,
                onClick: onGCApply,
              }, t('viewGCApply', { count: gcPreview.candidates.length }))
              : null),
          gcPreview === null ? null : h('div', { className: 'lm-maint-list' },
            h('div', { className: 'lm-hint' }, gcPreview.text),
            (gcPreview.candidates ?? []).map((candidate, index) => h('div', {
              key: `${candidate.id}-${index}`, className: 'lm-maint-item',
            }, `${candidate.id} · ${candidate.sessionId} · ${candidate.tier} · value ${candidate.value ?? candidate.importance}`)))),
          ),
          // Compact: store-wide, SQLite only. Show only when the backend exposes
          // stats so the JSON store never offers an action it cannot perform.
          storage?.stats ? h('div', { className: 'lm-maint-gc' },
            h('div', { className: 'lm-hint' }, t('viewVacuumHint')),
            h('div', { className: 'lm-actions' },
              h('button', {
                type: 'button', className: 'lm-btn', 'data-action': 'vacuum',
                title: t('viewVacuumLabel'),
                disabled: busy || gcBusy || vacuumBusy === true,
                onClick: onVacuum,
              }, t(vacuumBusy === true ? 'viewVacuumRunning' : 'viewVacuumLabel')))) : null,
        ),
    h('div', { className: 'lm-hint' }, t('viewMaintenanceHint')))
}

/** The read-only Memory view mounted in the `conversation.view` slot. */
function MemoryView(props) {
  const h = React.createElement
  const ctx = props.ctx
  const sessionId = typeof props?.sessionId === 'string' && props.sessionId.length > 0 ? props.sessionId : null
  const locale = ctx.locale
  const [, bump] = React.useState(0)
  React.useEffect(() => locale?.subscribe?.(() => bump((value) => value + 1)), [locale])
  const t = bindText(locale)

  const [state, setState] = React.useState(null)
  const [error, setError] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [selectedId, setSelectedId] = React.useState(null)
  const [actionBusy, setActionBusy] = React.useState(false)
  const [actionResult, setActionResult] = React.useState(null)
  const [gcPreview, setGCPreview] = React.useState(null)
  const [gcBusy, setGCBusy] = React.useState(false)

  // Drop every piece of panel state that belongs to the PREVIOUS session. Without
  // this, switching sessions left the old node selected, the old action result
  // and the old GC preview on screen until the next poll replaced them - and a
  // stale preview could be confirmed against the new session's store.
  React.useEffect(() => {
    setState(null)
    setError(null)
    setSelectedId(null)
    setActionResult(null)
    setGCPreview(null)
  }, [sessionId])

  // Sequence the polls: a slow response must not overwrite a newer one. Each
  // request takes a ticket and only the newest ticket may commit.
  const requestSeq = React.useRef(0)

  const refresh = React.useCallback((background = false) => {
    if (background !== true) setBusy(true)
    // Only the newest request may commit: a background poll that resolves after a
    // manual refresh would otherwise replace the fresher snapshot with an older
    // one, and a late failure could clear a successful load.
    const ticket = requestSeq.current + 1
    requestSeq.current = ticket
    loadMemoryState(sessionId)
      .then((next) => {
        if (ticket !== requestSeq.current) return
        setState(next)
        setError(null)
        setSelectedId((current) => (current !== null && (next.nodes ?? []).some(node => node.id === current) ? current : null))
      })
      .catch((cause) => {
        if (ticket !== requestSeq.current) return
        setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => { if (background !== true) setBusy(false) })
  }, [sessionId])

  const runAction = React.useCallback((action, id, kind) => {
    setActionBusy(true)
    setActionResult(null)
    postMemoryAction(sessionId, action, id, kind)
      .then((result) => {
        setActionResult({ ok: true, text: t('viewActionDone', { text: result.text }) })
        setSelectedId(null)
        refresh(true)
      })
      .catch((cause) => setActionResult({
        ok: false,
        text: t('viewActionFailed', { error: cause instanceof Error ? cause.message : String(cause) }),
      }))
      .finally(() => setActionBusy(false))
  }, [sessionId, t, refresh])

  const runGCPreview = React.useCallback(() => {
    setGCBusy(true)
    postMemoryGC(sessionId, false)
      .then((result) => setGCPreview(result))
      .catch((cause) => setActionResult({
        ok: false,
        text: t('viewActionFailed', { error: cause instanceof Error ? cause.message : String(cause) }),
      }))
      .finally(() => setGCBusy(false))
  }, [sessionId, t])

  const runGCApply = React.useCallback(() => {
    if (typeof window !== 'undefined' && !window.confirm(t('viewGCConfirm'))) return
    setGCBusy(true)
    postMemoryGC(sessionId, true)
      .then((result) => {
        // Trust `applied`, not the HTTP status: a dry-run store answers 200
        // with applied:false, and reporting that as success hid the no-op.
        if (result?.applied !== true) {
          setGCPreview(result)
          setActionResult({ ok: false, text: t('viewGCNotApplied', { reason: result?.text ?? '' }) })
          return
        }
        setGCPreview(null)
        setActionResult({ ok: true, text: t('viewGCDone', { count: (result.deleted ?? []).length }) })
        setSelectedId(null)
        refresh(true)
      })
      .catch((cause) => setActionResult({
        ok: false,
        text: t('viewActionFailed', { error: cause instanceof Error ? cause.message : String(cause) }),
      }))
      .finally(() => setGCBusy(false))
  }, [sessionId, t, refresh])

  const runRevealStorage = React.useCallback(() => {
    setActionBusy(true)
    postMemoryReveal(sessionId)
      .then(() => setActionResult({ ok: true, text: t('viewStorageRevealDone') }))
      .catch((cause) => setActionResult({
        ok: false,
        text: t('viewStorageRevealFailed', { error: cause instanceof Error ? cause.message : String(cause) }),
      }))
      .finally(() => setActionBusy(false))
  }, [sessionId, t])

  const runVacuum = React.useCallback(() => {
    if (typeof window !== 'undefined' && !window.confirm(t('viewVacuumConfirm'))) return
    setActionBusy(true)
    postMemoryVacuum(sessionId)
      .then((result) => {
        setActionResult({
          ok: true,
          text: t('viewVacuumDone', {
            before: formatBytes(result.before?.bytes),
            after: formatBytes(result.after?.bytes),
            reclaimed: formatBytes(result.reclaimedBytes),
          }),
        })
        refresh(true)
      })
      .catch((cause) => setActionResult({
        ok: false,
        text: t('viewActionFailed', { error: cause instanceof Error ? cause.message : String(cause) }),
      }))
      .finally(() => setActionBusy(false))
  }, [sessionId, t, refresh])

  React.useEffect(() => {
    refresh(false)
    // Poll only while the tab is visible; a stale snapshot on a hidden tab is
    // harmless because the next focus refresh picks up the latest state.
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') refresh(true)
    }, 5000)
    return () => clearInterval(timer)
  }, [refresh])

  const selected = (state?.nodes ?? []).find(node => node.id === selectedId) ?? null
  return h('div', { className: 'lm-root' },
    h('style', null, VIEW_CSS),
    h('div', { className: 'lm-head' },
      h('span', { className: 'lm-title' }, t('viewTitle')),
      state?.session?.shortId ? h('span', { className: 'lm-muted' }, state.session.shortId) : null,
      h('button', {
        type: 'button', className: 'lm-btn', disabled: busy, onClick: () => refresh(),
      }, t('viewRefresh'))),
    error !== null ? h('div', { className: 'lm-err', role: 'alert' }, t('viewError', { error })) : null,
    // Announce batch-action results (including skipped pinned/global counts)
    // to screen readers; the click target lives far below this summary line.
    actionResult !== null ? h('div', {
      className: actionResult.ok ? 'lm-hint' : 'lm-err',
      role: actionResult.ok ? 'status' : 'alert',
      'aria-live': actionResult.ok ? 'polite' : 'assertive',
    }, actionResult.text) : null,
    state === null && error === null
      ? h('p', { className: 'lm-muted' }, t('viewLoading'))
      : state === null
        ? null
        : h(React.Fragment, null,
        h(OverviewCard, { t, state, onRevealStorage: runRevealStorage, revealBusy: actionBusy }),
        // Browser and detail lead: they are what the panel exists for. The
        // detail panel is sticky beside the grid on wide viewports.
        h('div', { className: 'lm-split' },
          h('section', { className: 'lm-card' },
            h('div', { className: 'lm-card-title' }, t('viewTable')),
            h(NodesTable, { t, state, selectedId, onSelect: setSelectedId })),
          h(DetailCard, {
            t, node: selected, sessionId, onAction: runAction, actionBusy,
          })),
        h(MaintenanceCard, {
          t, maintenance: state.maintenance, onAction: runAction,
          onRefresh: () => refresh(true), busy: actionBusy,
          gcPreview, gcBusy, onGCPreview: runGCPreview, onGCApply: runGCApply,
          gcConfig: state.gcConfig,
          storage: state.storage, onVacuum: runVacuum, vacuumBusy: actionBusy,
        }),
        h('section', { className: 'lm-card' },
          h('div', { className: 'lm-card-title' }, t('viewIndex')),
          h('div', { className: 'lm-index' }, state.index?.text ?? ''))))
}

window.__ModuleLoader__.load({
  id: NS,
  factory(require) {
    React = require('react')

    /**
     * Compact row summary; mounted only for `view: 'summary'`.
     * @param {{t: Function, state: any}} props - translator and accepted values.
     * @returns {any} summary element.
     */
    function SummaryView(props) {
      return summaryElement(React, props.t, props.state)
    }

    /**
     * Full configuration page; mounted only for `view: 'page'`.
     * @param {{t: Function, form: any}} props - translator and page form.
     * @returns {any} page element.
     */
    function PageView(props) {
      return pageElement(React, props.t, props.form)
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        /**
         * Resolve which namespace the Host actually serves for this row. The
         * same entry appears as `include:lazy-memory` or `lazy-memory`
         * across builds; pick whichever is live so the bundle page can build
         * its own form (the bundle slot receives no owner form).
         */
        const served = { namespace: CONFIG_NAMESPACES[0] }
        ctx.effect(() => ctx.configForms.whileServed(CONFIG_NAMESPACES, (available) => {
          served.namespace = CONFIG_NAMESPACES.find(name => available.has(name)) ?? CONFIG_NAMESPACES[0]
          return () => {}
        }))
        /**
         * Subscribe to either an owner-supplied form (row slot) or a form we
         * build from `configForms` (bundle slot). Both expose an identical
         * `{state, mutate}` page contract to the renderer.
         */
        function usePageForm(ownerForm, namespace) {
          const [snapshot, setSnapshot] = React.useState(() => ownerForm?.state)
          React.useEffect(() => {
            if (ownerForm !== undefined && ownerForm !== null) {
              setSnapshot(ownerForm.state)
              return undefined
            }
            const form = ctx.configForms?.get?.(namespace)
            if (form === undefined || form === null) return undefined
            setSnapshot(form.getSnapshot())
            return form.subscribe(() => setSnapshot(form.getSnapshot()))
          }, [ownerForm, namespace])
          if (ownerForm !== undefined && ownerForm !== null) return ownerForm
          if (snapshot === undefined) return undefined
          const form = ctx.configForms?.get?.(namespace)
          if (form === undefined || form === null) return undefined
          return {
            state: snapshot,
            mutate: (ops, revision) => form.mutate(ops, revision),
          }
        }

        /** Route the owner's requested view to the component that owns its hooks. */
        function LazyMemorySettings(props) {
          const [, bump] = React.useState(0)
          React.useEffect(() => ctx.locale.subscribe(() => bump((value) => value + 1)), [])
          const t = bindText(ctx.locale)
          const bundlePage = props?.slot === 'bundle'
          const form = usePageForm(props?.form, served.namespace)
          if (props?.view === 'summary' && !bundlePage) {
            return React.createElement(SummaryView, { t, state: form?.state })
          }
          if (form === undefined || form === null) {
            return React.createElement('div', { className: 'dm-settings' },
              React.createElement('style', null, CSS),
              React.createElement('p', { className: 'dm-status' }, t('unavailable')))
          }
          return React.createElement(PageView, { t, form })
        }

        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
        }, (props) => React.createElement(LazyMemorySettings, { ...props, slot: 'row' }))))

        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: NS,
          label: () => bindText(ctx.locale)('bundleLabel'),
        }, (props) => React.createElement(LazyMemorySettings, { ...props, slot: 'bundle' }))))

        // Read-only memory dashboard as a conversation-scoped tab beside
        // Chat / Trajectory. The slot owner does not pass sessionId, so pin it
        // through the registration's inject option (same pattern as Tower).
        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'memory',
          order: 45,
          label: () => bindText(ctx.locale)('viewTitle'),
          inject: (sessionId) => ({ sessionId }),
        }, (props) => React.createElement(MemoryView, { ...props, ctx }))))
      },
    }
  },
})
