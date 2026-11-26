# Lazy memory

Lazy memory keeps continuity across a long session without waiting for
context pressure to force a compaction. It has three parts that work together:

1. **Pre-distill.** When a turn finishes, the plugin reads that turn out of the
   session log and distils it into durable memory: decisions made, facts
   established, open threads, and anything a later turn must not re-derive. By
   default (`distillMode: rules`) this is a deterministic, model-free rule pass
   over the structured transcript — no network call, no tokens, reproducible.
   `hybrid` falls back to the LLM only when rule output is too thin, and `model`
   keeps the original always-LLM behaviour. The result is stored twice: as a
   *block* (the raw turn text) and as an *episode node* (the graph row the index
   is built from), both in a durable local store. Distillation runs off the
   critical path, so the turn closes immediately.

2. **Index injection.** Before each model step the plugin renders a bounded
   *index* of the session's nodes — one line per node, each carrying its id and
   importance bucket — and injects it as plugin-attributed content, the same way
   the built-in time context is injected. No node body is injected: the model
   spends a `memory_recall` call to load one, and the deterministic gate decides
   whether that call is allowed. Nothing in the session log is rewritten, and a
   periodic reminder line re-surfaces a few short-tier nodes independently of the
   index.

3. **Permanent memory.** A distilled block can be promoted into permanent local
   memory, a second artifact that survives restarts and new sessions. In tiered
   mode neither blocks nor promoted memories are injected; they stay inspectable
   through `memory_status`, the GUI Memory view, and export. Forgetting a block
   or a memory removes it.

## What it does not do

- It does not replace history or shadow it. The index costs a bounded number of
  tokens every step; a node body costs tokens only when it is recalled. Compaction
  still owns token reduction for the raw log.
- It does not append new session event types, and it does not use
  `appendPluginRecord()`. All durable plugin data lives in the storage service,
  and everything the model sees is an ordinary injected message.
- It does not require a model call on the turn path, and it never blocks a turn
  to write a block, because blocks do not depend on the session staying open.

## Control

Model-facing tools, in registration order:

| Group | Tools | Purpose |
|---|---|---|
| Index and lookup | `memory_index`, `memory_search`, `memory_recall`, `memory_trace`, `memory_write`, `memory_giveup` | Read the index, find ids, load a body within budget, walk the graph, write a node, end a lookup. |
| Curation | `memory_rate`, `memory_pin`, `memory_link`, `memory_maintain` | Raise importance, pin, link, audit the graph. |
| Flat bookkeeping | `memory_status`, `memory_swap`, `memory_promote`, `memory_forget`, `memory_distill` | Blocks and promoted memories; `memory_forget` is the only delete path. |

Arguments and exact output strings are in `README.md`; every tool result is bound
to 4000 characters.

Human surface: `/lazymemory status`, `index`, `maintain`, `swap <id>`,
`promote <id>`, `forget <block|memory> <id>`, `export`, `import <json>`,
`backfill [--apply]`, `adopt`, `help`.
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
every exposed control, including the tiered-memory and
tracing controls:
distillation, context injection, route, tiered mode and batching, and recall /
tracing thresholds. Because the page is a client half, a full Web GUI reload is
needed once after the package is installed or `client.js` changes.

## Storage

Records live in one store unit named `lazy_memory` (physical version 1,
single-document layout): tables `blocks`, `memories`, `nodes` and
`trace_failures`, plus a global counter holding the id allocator and the
`schemaVersion` stamp (and `migratedFrom` once a folder store inherited the home
facts). `nodes` and `trace_failures` carry the logical node schema, currently v4,
and v1–v3 node documents migrate in place on load. Table names are
lower_snake_case because the host backend validates them against
`/^[a-z][a-z0-9_]*$/`; a rejected descriptor fails the row loudly instead of
leaving it active but inert. A v1 store is migrated in place on load; the physical
unit version stays 1 so the home and workspace units migrate identically.

`memoryScope` decides where that unit is:

- `home` (default) — always SQLite under
  `$DSH_HOME/storages/lazy_memory/`: `lazy_memory.sqlite`, plus
  `lazy_memory_archive.sqlite` opened lazily for archived bodies. The JSON unit file
  is only an environmental fallback for hosts without `node:sqlite`. Without a
  usable storage backend the plugin fails its row loudly instead of standing
  active and doing nothing.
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

`memoryScope` decides where the store lives; it does not decide visibility.
Every node carries a portable `spaceId`, and the space is the session's working
folder (`ws:<normalized cwd>`) unless `memorySpaceId` names one explicitly
(`home:<name>`). That ordering is the same in both scopes, so sessions opened in
one directory share memory under the default `home` scope exactly as they do
under `workspace`; switching scopes relocates the file without changing what a
session can see. A session with no known folder falls back to `session:<id>`,
which is what every session used to get — that fallback was the default, so
cross-session sharing was unreachable and the reserved external index slot could
never select anything. Nodes already stored under `session:<id>` remain visible
to their owning session (`visibleInSpace`) rather than being dropped on upgrade.
They are also re-homed on load by `lib/backfill.js`: each legacy node is rewritten
into the `ws:` space of its owning session's recorded directory. Only sessions with
a resolvable directory move, so different folders are never merged and an unknown
session keeps its private space. `/lazymemory backfill [--apply]` runs the same
migration on demand, and `/lazymemory adopt` re-tags a whole document into the
current space.

## Tiered memory

The injected context is an index: one bounded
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

Separate from those per-step budgets, the gate keeps a **cumulative per-session
lookup tally** — how many times `memory_recall`, `memory_search`, and
`memory_trace` have actually run. It never resets on a step boundary or a space
change, and the Memory view shows it as "session lookups" alongside the live
window counts, so the panel can distinguish current pressure from total usage.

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
(`shortMaxNodes`, `shortMaxTokens`), and `planShortDemotion` demotes the
least-activated short nodes to `long` on every pre-step, and that is the only
short-to-long path. Importance does not protect a node from it; only
`pinned: true` does. Protection does apply to archiving (`planArchiving`: pin,
importance, age, activation, misses), which moves a long node to `archived` by
writing its body to the archive file and leaving a marker in the row. Archiving
is staging, not deletion. Demoted nodes keep their bodies and index lines, and
recall can re-activate them. Restoring refuses when the archive file no longer
holds the body: the node stays archived instead of coming back as an indexed row
whose body is the marker.

Compaction proper is separate from tiering: the built-in `compaction-basic`
compacts the raw session log, untouched. Soft compaction (`softCompaction`,
opt-in) is the only seam that touches the built-in engine at all: it wraps
`summarize()` so the discarded region is persisted and the replacement
checkpoint is built from memory nodes. With `compactFallbackToModel: false` the
patch never falls back to the LLM, not even when node material is thin. The
node summary's character cap is `compactSummaryMaxChars` (3000), wired into the
patch; previously it was a hardcoded literal. No dependency on
`dsh-compaction-tower`.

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
  the raw log. The index costs tokens every step; a body costs tokens only when it
  is recalled, and only within the per-step budgets.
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
