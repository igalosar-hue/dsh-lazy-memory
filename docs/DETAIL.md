# Lazy memory

Lazy memory keeps continuity across a long session without waiting for
context pressure to force a compaction. It has three parts that work together:

1. **Pre-distill.** When a turn finishes, the plugin reads that turn out of the
   session log and distils it into durable memory: decisions made, facts
   established, open threads, and anything a later turn must not re-derive. By
   default (`distillMode: rules`) this is a deterministic, model-free rule pass
   over the structured transcript — no network call, no tokens, reproducible.
   `hybrid` falls back to the LLM only when rule output is too thin, and `model`
   keeps the original always-LLM behaviour. The result is stored as a *block* in
   a durable local store. Distillation runs off the critical path, so the turn
   closes immediately.

2. **Swappable context.** Before each model step the plugin renders the
   *active* blocks (and the active permanent memories) into one context
   snapshot. That snapshot is injected as plugin-attributed content, the same
   way the built-in time context is injected. Parking a block removes it from
   the next step; activating it puts it back. Nothing in the session log is
   rewritten.

3. **Permanent memory.** A distilled block can be promoted into permanent
   local memory, which is a second, smaller tier that is surfaced with its own
   token budget and survives restarts and new sessions. Forgetting a memory
   removes it.

## What it does not do

- It does not replace history or shadow it. Blocks add context; token
  reduction stays with the host's compaction policy. A block therefore costs
  tokens rather than saving them.
- It does not append new session event types, and it does not use
  `appendPluginRecord()`. All durable plugin data lives in the storage service,
  and everything the model sees is an ordinary injected message.
- It does not require a model call on the turn path, and it never blocks a turn
  to write a block, because blocks do not depend on the session staying open.

## Control

Model-facing tools:

| Tool | Purpose |
|---|---|
| `memory_status` | Counts, recent blocks with their state, active memories, budget in use, last distillation error. |
| `memory_swap` | Activate or park blocks: one id, several ids, or all at once. |
| `memory_promote` | Copy a block's distilled facts into permanent memory. |
| `memory_forget` | Delete a block or a memory. |
| `memory_distill` | Distill a specific turn immediately instead of waiting for turn end. |

Human surface: `/lazymemory status`, `/lazymemory swap <id> [active|parked]`,
`/lazymemory promote <id>`, `/lazymemory forget <block|memory> <id>`.
`/lazymemory` is the only registered command; the former `/memory` alias was removed.

## Configuration

The row's `config` map in `cordis.patch.yml` accepts the keys documented in
`README.md`. Values are validated when the plugin loads; an invalid value fails
the load with a message naming the key.

## Settings page

The plugin ships a browser half: a plain-JS module (no bundler) registered in two
Plugins page slots, like the compaction-tower bundle: `plugins.row.config` under
`dsh-lazy-memory#lazy-memory` and `plugins.bundle.config` under the package
name, so the settings panel appears on the bundle's own page in the Plugins
section as well as on the row's page. It renders a one-line summary in the row
and a grouped form on both pages.

The row slot is handed a form by the page owner; the bundle slot receives none,
so the component builds one from the host's shared `configForms` service
(`get`/`subscribe`/`mutate`), guarded by `whileServed` so it only registers while
the namespace is served. The page owns no persistent state: it reads a settings
snapshot and submits staged edits as one atomic, revision-fenced `mutate`, so a
concurrent change elsewhere cannot be silently overwritten. No custom HTTP
routes or config file are involved.

Fields declared `.volatile()` in `config.schema.js` apply live (read through the
config ref on every access); the rest apply when the row reloads. The panel shows
every exposed control (58 labelled fields), including the tiered-memory and
tracing controls:
distillation, context injection, route, tiered mode and batching, and recall /
tracing thresholds. Because the page is a client half, a full Web GUI reload is
needed once after the package is installed or `client.js` changes.

## Storage

Records live in one store unit named `lazy_memory` (version 1, single-document
layout): tables `blocks`, `memories`, and — from the logical v2 layer — `nodes`
and `trace_failures`, plus a global counter holding the id allocator and the
`schemaVersion` stamp (and `migratedFrom` once a folder store inherited the home
facts). Table names are lower_snake_case because the host backend validates
them against `/^[a-z][a-z0-9_]*$/`; a rejected descriptor fails the row loudly
instead of leaving it active but inert. A v1 store is migrated in place on
load; the physical unit version stays 1 so the home and workspace units migrate
identically.

`memoryScope` decides where that unit is:

- `home` (default) — the host storage service, backend named by
  `storageBackend`, else `json`, else the first registered backend. On the JSON
  backend the document is `$DSH_HOME/storages/lazy_memory.json`. Without a
  storage backend the plugin fails its row loudly instead of standing active and
  doing nothing.
- `workspace` — `<session working directory>/<memoryDir>/lazy_memory.json`,
  written by the plugin itself because the storage service's `kv` facet cannot
  take a per-call root. The directory is read from the host `workingDirectory`
  service, falling back to the session header `cwd`; the document is replaced
  atomically on every write, writes are serialized per folder, a corrupt or newer
  document is moved aside rather than deleted, and an unusable folder falls back
  to the home store with a note in `memory_status`.

The first folder store copies the home store's permanent memories once
(`workspaceMigrate`, stamped as `migratedFrom`); blocks are session-scoped and
are not copied. Both locations share the same document shape, so a file can be
moved between them by hand.

## Tiered memory

The injected snapshot is an index: one bounded
line per node with its importance value, shown before any body is loaded.
`memory_search` finds node ids by keyword over metadata; `memory_recall(id,
desire, depth)` loads a node at the value/abstract/body/source depth and becomes
its most-recent access. Nodes link through `prev`/`next` (a session's episode
chain) and `parent`/`children`/`related`/`supersedes` (depth chains); recall
never auto-follows, so the model drives every hop.

Tracing is a budgeted lookup. The model supplies `desire` and `predictedValue`
as **coarse buckets 0–3** (LLMs calibrate buckets far better than continuous
scores). Desire maps deterministically to a hop budget — 3→8, 2→4, 1→2, 0→1 —
so the model never has to calibrate desire against graph topology. `decideTrace`
stops at that hop cap, on a low-value node late in the trace, or on the
"trivial detail" rule: even high desire gives up after many hops when the
predicted value is low. Every give-up writes a `trace_failures` record and bumps
`missCount` on visited nodes — local usage signals for later cleanup; nothing is
deleted automatically. When both desire and predicted value are bucket 3,
`memory_trace` uses a bounded full scan instead of a chain.

Importance is also a bucket 0–3, with a deterministic mechanical floor computed
from recency, incoming references, re-injection count, and whether another node
cites it. The model may only **raise** importance (`memory_rate`); the floor
keeps it from drifting down across cycles. Every comparison — index order,
prune candidates, compaction demotion, and trace give-up — uses the effective
value (max of model bucket and floor).

Step batching (`batchStrategy: step`, the only strategy) splits a finished turn
into several episode nodes from existing `step/start` and `step/end` events — no
new event type. `batchStepsPerNode` (default 1) groups N consecutive steps into
one node; window boundaries stay contiguous and the whole turn remains covered.
Each batch keeps its own source seq window. The former `turn` and `move`
strategies were removed because their boundaries were not stable enough for
mid-turn dedup.

Local maintenance (`memory_maintain`, plus a cheap read-only summary on load)
analyzes the node graph with no model call: unreachable orphans, dangling links,
broken chains, cycles, stale sources, and prune candidates. An orphan at or
above `orphanImportanceThreshold` (or pinned) is **protected** — the
old-but-important nickname survives. Maintenance is **read-only by design**;
it never writes, repairs, or deletes. Clearing memory is a deliberate manual
action (`memory_forget`). Automatic work is limited to the cheap report,
because with bounded stores and LRU demotion the system rarely grows enough to
need more.

Tier demotion is not part of compaction. The short tier is already budgeted
(`shortMaxNodes`, `shortMaxTokens`), and `planShortDemotion` demotes
least-recently-used short nodes to `long` on every pre-step — that is the one and
only demotion path. Importance does not protect a node from short-to-long
demotion; protection applies only to archiving, which maintenance alone
performs. Demoted nodes keep their bodies and index lines, and recall can
re-activate them.

Compaction proper is separate from tiering: the built-in `compaction-basic`
compacts the raw session log, untouched. Soft compaction (`softCompaction`,
opt-in) is the only seam that touches the built-in engine at all: it wraps
`summarize()` so the discarded region is persisted and the replacement
checkpoint is built from memory nodes. With `compactFallbackToModel: false` the
patch never falls back to the LLM, not even when node material is thin. No
dependency on `dsh-compaction-tower`.

The checkpoint is a real summary, not a pointer list: each ranked node renders an
addressable heading plus a bounded slice of its distilled body, so the model does
not have to spend a recall round-trip per node to learn what was compacted. Its
size is derived from the span it replaces (`summaryBudgetChars`), because the
shipped transaction rejects any replacement that is not strictly smaller than the
content it shadows (`summary is not smaller than the shadowed content`). When a
span is too small to hold even a minimal checkpoint and the model is allowed, the
patch defers to the shipped summarizer instead of offering a replacement that is
guaranteed to be refused. With the model forbidden it degrades to a pointer
checkpoint (node ids plus a recall hint) rather than breaking the no-LLM promise,
and below `MIN_SHRINKABLE_REGION` — where the fixed framing alone already costs
more than the span — no replacement of any shape can win, so that case is
reported instead of retried.

## Limitations

- Tiered mode saves by injecting an index instead of bodies, not by compressing
  the raw log; blocks always add context and cost tokens.
- Tiered mode's controls are on the Plugins-page settings panel; the patch file
  is an alternative, and a patch-only change needs a reload.
- Trace arithmetic and maintenance use simple heuristics and keyword matching,
  no embeddings and no model call.
- Cross-process concurrent writes to one workspace folder are last-writer-wins.
- A distillation failure is reported through `memory_status` and the host log,
  not stored as a block, so a failed model call leaves no junk to clean up.
- Blocks are per turn (or per batch in tiered mode). Old parked blocks are
  pruned at `keepBlocks`.
- `/lazymemory` appears only when the
  profile mounts the command registry.
