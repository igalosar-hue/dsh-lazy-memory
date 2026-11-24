# dsh-lazy-memory

A DeepSeek Harness plugin that distills finished turns into memory and injects
a bounded **index** at step start; the model **recalls** node bodies on demand
and follows links through a memory chain. Nodes carry an **importance value**,
  **desire** that decays with each hop, and traces give up when the target looks
  trivial. Local maintenance finds orphaned nodes with no model call, and
  standalone compaction demotes least-recently-used nodes to long-term memory
  without touching the built-in `compaction-basic`.

The complete design is in [docs/TIERED_MEMORY.md](docs/TIERED_MEMORY.md).

### Deterministic gate (v4)

With `tieringEnabled` on (the default) the plugin, not the model, owns memory
selection. Memory is split into four tiers:

| Tier | Stored | Injected | How it moves |
|---|---|---|---|
| **live** | no — derived each step | index + reminder section | computed from short-tier activation |
| **short** | `tier:'short'` | yes | new nodes enter here; hottest retained |
| **long** | `tier:'long'` | index-only | demoted from short when over `shortMaxNodes`/`shortMaxTokens` |
| **archived** | `tier:'archived'` | no | long nodes that are old, unused, low-value, and unreferenced |

Activation is ACT-R-like and computed from persisted signals — access count,
age, incoming references, misses, importance, and permanence — with no model
call. On the first step of a session the index snapshot is always emitted;
every `reminderEveryNSteps` steps the gate re-surfaces a bounded
set of short nodes with a cooldown. The model can no longer walk the whole graph:
`memory_recall` only accepts ids in the computed **focus set**, and
`memory_trace` is charged per visited node against the same per-step and
sliding-window budgets (`maxRecallsPerStep`, `maxTraceNodesPerWindow`,
`maxBodyTokensPerStep`). The window length is `budgetWindowSteps`, independent
of turn length, so short and long turns are bounded by activity rather than by
arbitrary turn boundaries. `memory_recall({override:true, reason:'…'})` escapes
the focus set a limited number of times per window and is logged. All of this is
enforced by `ctx.tools.guard()`, which cannot be overridden by tool-listener
order.

**Portability.** Nodes and blocks carry a portable `spaceId`. In `workspace`
scope it is the normalized working directory, so copying a project folder to
another PC carries its memory with no id remap. In `home` scope set
`memorySpaceId` to a stable name. Record ids (`n00007`) are store-local and
never need remapping for a whole-file move. `/lazymemory export` prints the whole
document as JSON, `/lazymemory import <json>` loads it, and `/lazymemory adopt`
re-tags session-scoped records to the current space/session (permanent records
and graph links are untouched; raw source ranges are dropped because the old
log does not travel). Archived is a staging tier for review — nothing is
auto-deleted; `memory_forget` remains the only delete path.

## Settings in the Plugins page

Like the compaction-tower bundle, this plugin contributes its own settings
panel to the Plugins page in two places:

- the **bundle's own page** (`plugins.bundle.config`) — click the plugin card,
  the panel appears under its description;
- the row's detail page (`plugins.row.config`).

The panel is built from the host's shared `configForms` service, so saves are
atomic and revision-fenced; no custom HTTP routes or config file are involved.
All 55 labelled controls are editable there, including the tiered ones
(`batchStrategy`, index budget, desire-decay and full-scan thresholds). Fields
marked volatile in the Config schema apply live; the rest apply on the next
reload.

Host half: plain JS ESM, no build step. Browser half: one plain-JS settings page
(no bundler, no duplicate React). The only dependency is `@deepseek-ai/schemastery`,
declared for the Config schema the settings form is derived from.

## How it works

1. `agent/turn-stopping` starts a distillation of the finished turn off the turn
   path. The transcript is read from the session log; the model call goes through
   the host `llm` service, so the session's own provider, model, credentials, and
   retry policy apply.
2. `agent/pre-step` renders the **active** blocks of this session plus the active
   permanent memories into one plugin-attributed `snapshot` message and appends it
   to the step. Parking a block removes it from the next step; activating it puts
   it back. History is never rewritten.
3. `memory_promote` (tool) or `/lazymemory promote` copies a block's facts into
   permanent memory, a second tier with its own budget that outlives the session.

All durable state lives in one store unit named `lazy_memory` (version 1,
single-document layout): tables `blocks`, `memories`, `nodes`, and
`trace_failures`, plus a global id counter. Table names are lower_snake_case
because the host backend validates them against `/^[a-z][a-z0-9_]*$/`. The
logical node schema is v4 (tiers, access count, portable space id); v1–v3
stores migrate in place on load. No session event types are added and nothing
reserved by the host is used.

## Where memory lives

`memoryScope` picks the location; the document shape is identical in both, so a
file can be moved between them by hand.

| Scope | Location | Shared by |
|---|---|---|
| `home` (default) | `$DSH_HOME/storages/lazy_memory.json` through the host `storage` service | every session of every profile on this `DSH_HOME` |
| `workspace` | `<session working directory>/.dsh-memory/lazy_memory.json` written directly | every session opened in that folder |

Workspace mode:

- The directory comes from the host `workingDirectory` service (the single owner
  of a session's effective directory), falling back to the session header's
  `cwd`. A session with neither keeps using the home store and says so in
  `memory_status`.
- A `.gitignore` containing `*` is written next to the document on first use
  (`workspaceGitignore`), so memory is not committed by accident. Set it to
  `false` when you want to commit the facts with the repository.
- The first time a folder store is created, the **permanent memories** of the
  home store are copied into it once and `global.migratedFrom` is stamped
  (`workspaceMigrate`). Blocks are session-scoped and are not copied. The home
  file is never modified or deleted.
- Writes are atomic (temporary file + rename) and serialized per folder in this
  process. Two app instances writing the same folder is last-writer-wins; there
  is no cross-process lock.
- A corrupt, foreign, or newer document is moved aside as
  `lazy_memory.json.<reason>-<epoch>.json` and a fresh store is started, so
  nothing is silently lost. An unusable folder (read-only checkout, a file in
  the way) falls back to the home store and reports it.

### SQLite home store

The JSON unit rewrites its whole document on every `putRecord`, so write cost
grows with total memory. The `home` scope therefore uses one SQLite database:

| File | Contents |
|---|---|
| `$DSH_HOME/storages/lazy_memory/lazy_memory.sqlite` | authoritative store: blocks, memories, nodes, counters, FTS index |
| `$DSH_HOME/storages/lazy_memory/lazy_memory_archive.sqlite` | archived node bodies only; opened lazily |

All SQLite files are grouped in their own folder, separate from the host's other
storage units. The legacy `$DSH_HOME/storages/lazy_memory.json` is not imported
or modified (move it aside yourself if you want it out of the way).

- **One hot/warm store.** Blocks, short-tier and long-tier nodes live in the
  same database, so a `short -> long` promotion is a single indexed column
  update. Archived bodies are the only thing moved to a second file, so you can
  ignore, back up, or delete that file by hand without making the main store
  unreadable (an archived recall then reports the body is unavailable).
- **Fast writes and lookups.** Every write is one prepared statement in a short
  transaction; `bumpInject`/`bumpMiss` batch their updates. WAL mode plus
  `synchronous=NORMAL` and a 5 s `busy_timeout` keep reads from blocking the
  single writer. A FTS5 index backs `memory_search`-style keyword queries.
- **Portability caveat.** SQLite WAL keeps recent committed data in `-wal` files.
  To move a store to another machine, copy the `.sqlite` file **together with**
  its `-wal`/`-shm` siblings, or close the app first so the WAL is checkpointed.
- **Always on for `home`.** There is no backend toggle: the home store is always
  SQLite. A runtime without `node:sqlite` falls back to the JSON unit so the
  plugin still works, but that is an environmental fallback, not a setting.
- SQLite only affects the `home` scope; `workspace` scope keeps its single-file
  folder store. `memory_status` reports `Storage: sqlite (home, …)` plus the
  archive-body count.

## Install

Author's path in this workspace: `D:\SHARE\WORKTEMP\memoryplugintest\dsh-lazy-memory`.

- **Plugins page**: Settings → Plugins → install, pointing at the package
  directory.
- **API**: `plugin_manager` `action: install_bundle`, `target` = the absolute
  package directory.
- A restart may be needed for a fresh module generation to load.

A locally linked package cannot resolve bare specifiers from the profile, so this
checkout carries a junction at `node_modules/@deepseek-ai/schemastery` pointing at
the profile's own copy. A normal (`pnpm add <dir>`) install resolves the declared
dependency instead; delete the junction in that case.

## Settings page

The browser half registers the row's own configuration page in
`plugins.row.config` under `dsh-lazy-memory#lazy-memory`:

1. Sidebar **Plugins** → the `dsh-lazy-memory` bundle → the **lazy-memory**
   row now shows a one-line summary and a configure control.
2. The control opens the entry page with grouped controls: *Distillation*,
   *Context injection*, *Distillation route*.
3. **Save** submits every staged field as one atomic, revision-fenced write;
   **Reset** on a field clears the override so the composition value returns.

Only fields declared `.volatile()` in `config.schema.js` appear there and apply
without reloading the plugin. The rest of the table below stays in the profile
patch and takes effect when the row reloads. The page is a client half, so a
full page reload of the Web GUI (or an app restart) is needed once after
installing or changing `client.js`.


## Configuration

Edit the row's `config` map in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: lazy-memory
      name: dsh-lazy-memory
      config:
        distillOnTurnEnd: true
        injectMaxTokens: 800
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Load the plugin at all. |
| `distillOnTurnEnd` | `true` | Distill every finished turn automatically. |
| `distillDelegatedSessions` | `false` | Also distil turns of delegated (subagent) sessions; their blocks stay inside their own sessions. |
| `distillMode` | `'rules'` | `rules` (default, deterministic and model-free), `hybrid` (LLM only when rule output is thinner than `distillRuleMinChars`), or `model` (always LLM, the legacy behaviour). |
| `distillRuleMinChars` | `80` | Minimum rule-output length in `hybrid` mode before the LLM is skipped. |
| `provider`, `model` | `''` | Distillation route for `hybrid` fallback / `model` mode. Empty means follow the session's latest request header. Set both or neither. Unused in `rules` mode. |
| `maxOutputTokens` | `1200` | Output cap for one distillation; raised once automatically when a reasoning model spends the budget before answering. |
| `timeoutMs` | `60000` | Distillation timeout. |
| `minTurnChars` | `400` | Skip turns smaller than this transcript; avoids creating blocks for one-liners. |
| `maxTranscriptChars` | `12000` | Transcript bound; long turns keep a head and tail. |
| `observerConcurrency` | `1` | Simultaneous distillations. |
| `injectEnabled` | `true` | Inject the active set at all. |
| `injectOnChangeOnly` | `true` | Inject only when the rendered payload changed. The dedup key is step-independent: a periodic reminder of an unchanged node set is not re-sent just because its header shows a new step number. |
| `injectMaxTokens` | `800` | Block budget per step. |
| `memoryMaxTokens` | `400` | Permanent-memory budget per step. |
| `maxActiveBlocks` | `8` | Largest number of blocks swapped in at once. |
| `keepBlocks` | `200` | Blocks retained; the oldest non-active blocks beyond this are pruned. |
| `storageBackend` | `''` | Storage backend used by `home` scope; the home store is always SQLite, with JSON only as an environmental fallback. |
| `batchStrategy` | `'step'` | Only `step` is supported: each turn splits into consecutive step groups (`batchStepsPerNode`). The old `turn` and `move` modes were removed. |
| `memoryScope` | `'home'` | `home` or `workspace`: see [Where memory lives](#where-memory-lives). Read at load time. |
| `memoryDir` | `'.dsh-memory'` | Folder used by `workspace` scope. A relative path joins the session directory. |
| `workspaceMigrate` | `true` | Copy the home store's permanent memories into a freshly created folder store. |
| `workspaceGitignore` | `true` | Write `.dsh-memory/.gitignore` so the folder store is not committed by accident. |
| `distillPrompt` | `''` | Reserved for a custom distillation prompt. |

Invalid values fail the load with a message naming the key, rather than being
silently ignored.

## Tools

| Tool | Purpose |
|---|---|
| `memory_status` | Counts, recent blocks and states, active cost, last error. |
| `memory_swap` | Activate/park blocks by id, or every block of the calling session. |
| `memory_promote` | Promote a block into permanent memory (optionally with replacement text). |
| `memory_forget` | Delete a block or a memory. |
| `memory_distill` | Distill a turn immediately. |

Human surface: `/lazymemory status`, `/lazymemory swap <id> [active|parked]`,
`/lazymemory promote <id>`, `/lazymemory forget <block|memory> <id>`, `/lazymemory export`,
`/lazymemory import <json>`, `/lazymemory adopt` (plus `index`/`maintain`/`compact` in
tiered mode). `/lazymemory` is the only registered alias; the former short
`/memory` alias was removed to avoid collisions and confusion.

## Verify it works

1. Send two substantive turns in a new session.
2. Ask for `memory_status`: one block should be listed as `[active]`.
3. Ask the model to quote the `[bNNNNN · turn N]` header it sees in its context.
4. `memory_swap` with `{"ids":["bNNNNN"],"state":"parked"}`: the next turn no
   longer carries that block.
5. `memory_promote`: `memory_status` lists a permanent memory; restart the app and
   it is still surfaced.
6. `memory_forget`: the record disappears.
7. Refresh the Web GUI once, then Plugins → `dsh-lazy-memory` → the row's
   configure control: change **Block token budget** and save. The next
   `memory_status` call reports the new budget without a reload.
8. Press **Reset** on that field: the value returns to the composition default and
   the control disappears from the page's overridden set.
9. Set `memoryScope: workspace` in the row config and reload: `memory_status`
   reports `Storage: workspace: <dir>\.dsh-memory\lazy_memory.json`, that file
   appears, and the home file is untouched. Set it back to `home` and reload: the
   home records are surfaced again.

## Tiered memory

The injected snapshot is an **index**, not full bodies: one bounded line per
node, so the model pays for a body only when it recalls one. `tieringEnabled`
(default `true`) makes the plugin own tier transitions, reminders, and lookup
limits by rule instead of by model choice; turn it off to let the model drive
recall freely. Both are settable in the Plugins-page settings panel (they are
volatile, so they apply live) or in the row config below (applies on reload).

```yaml
config:
  enabled: true
  distillOnTurnEnd: true
  distillMode: rules          # rules | hybrid | model
  tieringEnabled: true        # deterministic gate, on by default
  batchStrategy: step         # step is the only strategy
  injectIndexMaxTokens: 600   # index budget
  indexMaxNodes: 40
  trivialFloor: 1             # importance/desire are buckets 0..3, not 0..1
  fullScanDesireMin: 3        # desire 3 -> 8 hops, 2 -> 4, 1 -> 2, 0 -> 1
  maxTraceNodesPerWindow: 8   # >= 8 so a desire-3 trace can actually run
  orphanImportanceThreshold: 2
  compactFallbackToModel: true  # false = never call the LLM, not even when thin
```

Importance and desire are **coarse buckets 0–3**, not continuous scores. A
deterministic mechanical floor (recency, incoming references, re-injections)
prevents a memory's importance from drifting down across cycles; the model can
only raise it (`memory_rate`). Maintenance (`memory_maintain`) is a read-only
report; clearing memory is always an explicit manual action (`memory_forget`).

Injection is deliberately cheap and stable: a re-injection only increments a
node's `injectCount` — it never touches `lastAccessedAt` or `accessCount`. Those
two fields are the LRU key and activation signal used by recall and demotion;
letting injection rewrite them made a stable index appear to change on every
step, which re-sent the whole index in a self-sustaining loop. The dedup key is
also step-independent (reminders contribute only their node ids, never the
"step N" header), so `injectOnChangeOnly` genuinely suppresses an unchanged set.

Model-facing tools in tiered mode (in addition to `memory_status` /
`memory_distill`): `memory_index`, `memory_search`, `memory_recall`,
`memory_rate`, `memory_pin`, `memory_link`, `memory_write`, `memory_trace`,
`memory_giveup`, `memory_maintain`. `/lazymemory index` and
`/lazymemory maintain` mirror the common ones for the human. Tier demotion is
not exposed as a command: short-tier budgeting performs it automatically.

Storage: the same `lazy_memory` unit gains logical v2 `nodes` and
`trace_failures` tables. A v1 store is migrated in place on first load (blocks →
episodes linked `prev`/`next`; memories → permanent facts linked to their
source). Home and workspace stores share this migration. Corrupt or newer
workspace documents are still quarantined as before.

Coexistence: the plugin leaves `compaction-basic`'s own configuration at its
defaults and does not depend on `dsh-compaction-tower`. Its own standalone
compaction only demotes its injected nodes to the `long` tier; only maintenance
archives nodes, and only maintenance applies importance protection.

Soft compaction (`softCompaction`, opt-in): a temporary, reversible patch of
`compaction-basic`'s `summarize()` hook only — the shipped replay-safe bracket,
retention, overflow recovery and `/compact` are untouched. When compaction runs,
the region about to be discarded is first saved as a lazy-memory node
(`compactStoreRegion`); the replacement checkpoint is then built from the
session's memory nodes with no model call. When the material is too thin
(`compactSummaryMinNodes` / `compactSummaryMinChars`), the original LLM
summarizer runs — unless `compactFallbackToModel` is `false`, in which case a
thin node checkpoint is still emitted so compaction stays deterministic and
never reaches the model. Disabling the plugin or the option restores the exact
original method and removes the patch. Nothing is written to the profile patch
to achieve this. The patch is the only seam: `softCompaction` gates it, and no
second flag exists to configure it.

Own trigger (`compactOwnTrigger`, default on): the plugin also supplies the
pressure policy, so the profile's `compaction-basic` config is not edited. The
engine still resolves the model's context window and output reservation; the
plugin swaps in `compactThresholdRatio`, `compactHeadroomTokens`,
`compactRetainRatio`, `compactRetries` and `compactOverflowRetries` for the
duration of one call and restores the engine's own config afterwards (spreading
over the instance's config, reentrancy-safe, with the exact object restored in
`finally`). The resolved trigger reproduces DSH's own math:
`floor(min(W × ratio, W − output − headroom))`.

`compactThresholdTokens` adds an absolute size threshold alongside the ratio:
the **smaller** of `W × compactThresholdRatio` and this token cap wins (the cap
is folded into an effective ratio using the routed model's resolved context
window `W`, then the engine applies its own headroom ceiling). `0` disables the
cap; any positive value below **8192** is raised to 8192 so a too-small
threshold cannot cause thrashing. This is especially useful for large-context
models where a fixed ratio would postpone compaction too long.

Both `softCompaction` and every `compact*` threshold field are **volatile**
settings: they are writable from the Plugins settings panel and take effect on
the next step without a plugin reload. The prototype patch is installed
unconditionally but consulted live, so toggling `softCompaction` off makes
compaction behave exactly as shipped again; disabling/uninstalling the plugin
restores the original method and removes the patch. The two real seams are
`softCompaction` (is the patch consulted?) and `compactOwnTrigger` (does the
plugin also supply the pressure policy?); there is no third compaction flag.

## Limits

- Blocks add context; they do not replace history, so they cost tokens instead of
  saving them. Token reduction remains the host compaction policy's job.
- A failed distillation is reported in `memory_status` and the host log; it does
  not create a block.
- Blocks are per turn; older blocks are pruned, not merged into higher tiers.
- `/lazymemory` exists only when the profile mounts the command registry.
- `memoryScope`, `memoryDir`, `workspaceMigrate`, and `workspaceGitignore` are not
  on the settings page: they decide where the store lives, so they take effect
  when the row reloads. The settings page lists only the live (volatile) fields.

## Design: tiered / chainable memory

A design for on-demand memory — inject a small index at step start, let the model
recall node bodies and follow links through deeper memory instead of receiving
everything up front — is documented in [docs/TIERED_MEMORY.md](docs/TIERED_MEMORY.md).
It is **a proposal only**: the shipped plugin still injects full block bodies
as described above. No runtime code was changed to implement it.
