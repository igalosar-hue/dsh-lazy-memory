/**
 * Soft compaction for lazy-memory.
 *
 * DSH's shipped `compaction-basic` owns the safe, replay-durable transaction
 * (bracket markers, retention selection, surface shrink validation, overflow
 * recovery). Its one expensive step is `summarize()`, a second LLM call that
 * forces the agent to wait at a step boundary. This module replaces ONLY that
 * hook — on `BasicCompactionEngine.prototype` — so that:
 *
 *   1. The region about to be discarded is PERSISTED as a lazy-memory node
 *      ("compaction produces memory" — nothing compacted is lost).
 *   2. The replacement checkpoint is assembled from the session's memory nodes
 *      with no LLM call, falling back to the original summarizer when the node
 *      material is too thin to be a faithful checkpoint.
 *
 * Why patch the prototype rather than provide a new service:
 *   - `ctx.provide('compaction')` throws while the shipped engine is registered,
 *     and `reflect.set` only works from the providing fiber. A prototype patch
 *     is the only seam that overrides every isolated engine instance without
 *     disabling or editing the default plugin.
 *   - Every call site re-reads `this.summarize(...)`, so changing the prototype
 *     method changes all instances at once.
 *
 * The patch is reference-counted and fully reversible: disposing the handle
 * restores the exact original method when no other lazy-memory row still holds
 * it. Disabled rows never install it.
 *
 * @module dsh-lazy-memory/lib/compaction-engine
 */

/**
 * Resolve the prototype that owns the shipped `summarize()` method.
 *
 * We deliberately do NOT import `@deepseek-ai/dsh-compaction-basic` by name: a
 * bare ESM import from a profile-installed bundle is not resolvable through
 * plain Node resolution. Instead we start from the LIVE `ctx.compaction` service
 * — which the base bundle always provides as a BasicCompactionEngine instance —
 * and walk its prototype chain to the object that declares `summarize`. That is
 * the shared `BasicCompactionEngine.prototype` every isolated engine instance
 * inherits, so patching it changes all of them at once. No module resolution,
 * no peer dependency, works on any DSH build that mounts compaction.
 *
 * @param {any} compaction - the live `ctx.compaction` service instance.
 * @returns {any} the prototype owning summarize(), or undefined.
 */
function summarizeProtoOf(compaction) {
  if (compaction == null) return undefined
  // getTraceable may hand back a Proxy; Object.getPrototypeOf still follows the
  // real chain, which is all we need.
  let proto = Object.getPrototypeOf(compaction)
  while (proto !== null && proto !== Object.prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'summarize')
    if (descriptor && typeof descriptor.value === 'function') return proto
    proto = Object.getPrototypeOf(proto)
  }
  return undefined
}

/** Symbols shared across module re-instances (survive plugin reload). */
const PATCHED = Symbol.for('dsh-lazy-memory.compaction.patched')
const HOST = Symbol.for('dsh-lazy-memory.compaction.host')

/**
 * Flatten the replayed region messages into bounded text.
 * The summarizer input carries plain DSH messages (role + content blocks), the
 * same shape `textOf` already consumes for sessions.
 * @param {any} input - SummarizationInput with a `messages` array.
 * @param {number} [maxChars] - character cap.
 * @returns {string} joined region text, empty when there is nothing usable.
 */
export function regionText(input, maxChars = 6000) {
  const messages = Array.isArray(input?.messages) ? input.messages : []
  const lines = []
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) continue
    const parts = []
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        parts.push(block.text.trim())
      }
    }
    if (parts.length === 0) continue
    const role = message.role === 'assistant' ? 'Assistant' : message.role === 'user' ? 'User' : 'Context'
    // The leading replayed system message is context, not new material.
    if (role === 'Context' && message === messages[0]) continue
    lines.push(`${role}: ${parts.join(' ').replace(/\s+/g, ' ')}`)
  }
  let text = lines.join('\n\n')
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 20)}\n… (truncated)`
  return text.trim()
}

/**
 * Build the text-only summary blocks for a model-free checkpoint from nodes.
 *
 * The output is a self-contained checkpoint: a short header plus, per ranked
 * node, an addressable heading and a bounded slice of that node's distilled
 * body. Bodies matter — a title-only list makes the model spend a recall
 * round-trip per node, which is the cost compaction exists to remove.
 *
 * `maxChars` is a hard cap, not a target: the caller derives it from the span
 * being shadowed (see {@link summaryBudgetChars}) because the shipped
 * transaction rejects a replacement that is not strictly smaller than what it
 * replaces.
 *
 * @param {object} input - options.
 * @param {string} input.sessionId - owning session id.
 * @param {any[]} input.nodes - visible memory nodes (session-filtered).
 * @param {number} [input.maxChars] - character cap for the whole summary.
 * @returns {Array<{type:'text', text:string}>} text content blocks.
 */
export function buildNodeSummary({ sessionId, nodes, maxChars = 3000 }) {
  const list = Array.isArray(nodes) ? nodes : []
  const valueOf = node => {
    const bucket = Number.isFinite(node?.importance) ? node.importance : 0
    const floor = (Date.now() - (node?.lastAccessedAt || node?.createdAt || 0) <= 86400000) ? 1 : 0
    return Math.min(3, Math.max(bucket, floor))
  }
  const ranked = list
    .filter(node => node && typeof node.body === 'string' && node.state !== 'parked')
    .sort((a, b) => {
      const va = valueOf(a)
      const vb = valueOf(b)
      if (va !== vb) return vb - va
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return (b.lastAccessedAt || b.createdAt || 0) - (a.lastAccessedAt || a.createdAt || 0)
    })
    .slice(0, 12)

  const header = [
    '# Memory checkpoint (lazy-memory)',
    `Session ${String(sessionId || '').slice(0, 24)} — durable memory distilled from earlier turns.`,
    'Each entry carries its own distilled content; memory_recall(id) loads the full body.',
    '',
  ]
  const headerText = header.join('\n')
  if (ranked.length === 0) {
    const empty = `${headerText}(no durable memory nodes available for this session)`
    return [{ type: 'text', text: empty.slice(0, maxChars) }]
  }

  // Budget the entry bodies against the whole cap so the checkpoint carries the
  // distilled CONTENT, not just node titles. Titles alone are pointers: the model
  // would have to spend a recall round-trip per node to learn anything, which is
  // exactly the cost compaction exists to avoid. Each entry gets an equal share,
  // and unused share is redistributed by the simple cap at the end.
  const perNode = Math.max(80, Math.floor((maxChars - headerText.length) / ranked.length) - 40)
  const lines = []
  for (const node of ranked) {
    const tags = Array.isArray(node.tags) && node.tags.length > 0
      ? ` tags:[${node.tags.slice(0, 4).join(',')}]`
      : ''
    const heading = `- [${node.id}] value=${valueOf(node)} ${node.kind || 'episode'}${tags}`
    // Prefer the body: it is the distilled bullets. Fall back to title/abstract
    // for legacy nodes that predate bodies.
    const content = String(node.body || node.abstract || node.title || '')
      .replace(/\s+/g, ' ').trim()
    const bounded = content.length > perNode ? `${content.slice(0, Math.max(0, perNode - 1))}…` : content
    lines.push(heading)
    if (bounded !== '') lines.push(`  ${bounded}`)
  }

  let text = `${headerText}${lines.join('\n')}`
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 20)}\n… (truncated)`
  return [{ type: 'text', text }]
}

// Fixed framing the shipped transaction wraps around every checkpoint:
// `frameSummary` emits `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>`, the body,
// then `</compacted-summary>`. Measured against the shipped constants (300 + 2
// + 18, and 19); rounded up so the estimate stays conservative.
/** Framing prepended to every checkpoint. */
const CHECKPOINT_PREAMBLE_CHARS = 320
/** Closing tag appended after every checkpoint. */
const CHECKPOINT_TAG_CHARS = 24

/** Smallest checkpoint worth emitting: header plus a couple of entries. */
const MIN_CHECKPOINT_CHARS = 200

/**
 * Character budget for a checkpoint, sized against the span it replaces.
 *
 * A node checkpoint has a fixed shape, so a constant cap is wrong in both
 * directions: too large for a small span (rejected by the shrink rule, see
 * {@link summaryCanShrink}) and needlessly terse for a huge one. Reserving the
 * fixed framing and a safety margin keeps the replacement strictly cheaper.
 *
 * @param {string} region - the region being shadowed.
 * @param {number} configuredCap - the user-configured upper bound.
 * @returns {number} character cap to pass to {@link buildNodeSummary}.
 */
export function summaryBudgetChars(region, configuredCap = 3000) {
  const cap = Number.isFinite(configuredCap) && configuredCap > 0 ? configuredCap : 3000
  // No readable region: no evidence to size against, so keep the configured cap.
  if (typeof region !== 'string' || region === '') return cap
  // Leave room for the preamble, the tags, and a margin so the framed result is
  // clearly under the shadowed price rather than a coin flip at the boundary.
  const headroom = CHECKPOINT_PREAMBLE_CHARS + CHECKPOINT_TAG_CHARS + 64
  const fits = Math.floor((region.length - headroom) * 0.8)
  return Math.max(MIN_CHECKPOINT_CHARS, Math.min(cap, fits))
}

/**
 * Estimate whether a candidate summary can actually shrink the span it replaces.
 *
 * `compactSurfaceRegion` builds the replacement message, measures it, and throws
 * `summary is not smaller than the shadowed content` when the framed summary is
 * not strictly cheaper than the shadowed route tokens (`region.ts`). A node
 * checkpoint has a FIXED size: its header plus one line per ranked node. Against
 * a small span it therefore loses, and the whole compaction aborts — the region
 * stays in context and the agent pays a second summarize attempt for nothing.
 *
 * The framing is not visible to `summarize()`, so the floor is derived from the
 * region we WERE handed: its own text plus the fixed preamble. Being
 * conservative (assuming the cheaper route price) means we only bail out when
 * the summary is clearly too large.
 *
 * @param {string} summaryText - the candidate checkpoint text.
 * @param {string} region - the region text that would be shadowed.
 * An empty region is treated as "no evidence" and returns true: the guard exists
 * to stop a certain rejection, not to second-guess a span we could not read.
 *
 * @param {number} [charsPerToken] - estimator, matching `estimateTokens`.
 * @returns {boolean} true when the summary is plausibly smaller.
 */
export function summaryCanShrink(summaryText, region, charsPerToken = 4) {
  if (typeof summaryText !== 'string') return false
  if (typeof region !== 'string' || region === '') return true
  const ratio = Number.isFinite(charsPerToken) && charsPerToken > 0 ? charsPerToken : 4
  // The framed replacement carries the preamble and tags the summary text does
  // not; the shadowed span is priced at its route cost, which is at worst its
  // own length. Compare those two conservative quantities.
  const framed = Math.ceil((summaryText.length + CHECKPOINT_PREAMBLE_CHARS + CHECKPOINT_TAG_CHARS) / ratio)
  const shadowed = Math.max(1, Math.floor(region.length / ratio))
  return framed < shadowed
}

/**
 * Build a deterministic checkpoint that is guaranteed to be smaller than the
 * span it shadows, for the offline path (`compactFallbackToModel=false`) where
 * the LLM summarizer must never be called.
 *
 * The normal node summary may lose the shrink race against a small span (its
 * header has a fixed cost). Retrying with tighter budgets preserves as much
 * distilled content as fits; when even the smallest honest summary is too big,
 * fall back to a compact pointer list of node ids so the transaction still wins
 * and the region is still replaced instead of aborting or calling the model.
 *
 * @param {object} input - checkpoint inputs.
 * @param {string} input.sessionId - session identity.
 * @param {any[]} input.nodes - visible memory nodes.
 * @param {number} input.budget - preferred character budget.
 * @param {string} input.region - the region being shadowed.
 * @returns {Array<{type:'text', text:string}> | null} the smallest checkpoint we
 *   can build, or `null` when even the pointer-only form cannot shrink this
 *   region. A `null` is a real answer — the region is below
 *   {@link MIN_SHRINKABLE_REGION} and the caller must skip compaction instead of
 *   handing the host a summary it will reject.
 */
export function offlineCheckpoint({ sessionId, nodes, budget, region }) {
  const cap = Number.isFinite(budget) && budget > 0 ? budget : MIN_CHECKPOINT_CHARS
  const textOf = (summary) => summary.map(block => block.text ?? '').join('')
  // Try the requested budget first, then shrink toward the hard floor. Each
  // candidate is measured with the same guard the host applies.
  for (const candidate of [cap, Math.floor(cap * 0.6), MIN_CHECKPOINT_CHARS]) {
    if (candidate < 1) continue
    const summary = buildNodeSummary({ sessionId, nodes, maxChars: candidate })
    if (summaryCanShrink(textOf(summary), region)) return summary
  }
  // Last resort: the smallest pointer-only checkpoint that can actually shrink
  // this span. A full pointer list can still be larger than a small region, so
  // trim ids until the framed replacement fits.
  const ids = (Array.isArray(nodes) ? nodes : [])
    .filter(node => node && typeof node.body === 'string' && node.state !== 'parked')
    .map(node => String(node.id))
    .slice(0, 12)
  const full = pointerCheckpoint(ids)
  if (summaryCanShrink(full, region)) return [{ type: 'text', text: full }]
  for (let keep = ids.length - 1; keep >= 0; keep -= 1) {
    const text = pointerCheckpoint(ids.slice(0, keep))
    if (summaryCanShrink(text, region)) return [{ type: 'text', text }]
  }
  // Nothing we can produce is cheaper than the span. Report that honestly: the
  // previous version returned the un-shrunk empty marker, so the host threw
  // `summary is not smaller than the shadowed content` and aborted compaction.
  return null
}

/**
 * The smallest checkpoint {@link offlineCheckpoint} can produce: node ids only.
 * @param {any[]|string[]} nodesOrIds - visible memory nodes, or already-extracted ids.
 * @returns {string} the pointer text.
 */
function pointerCheckpoint(nodesOrIds) {
  const list = Array.isArray(nodesOrIds) ? nodesOrIds : []
  const ids = list.map(value => typeof value === 'string' ? value : value?.id)
    .filter(id => typeof id === 'string' && id !== '')
    .slice(0, 12)
  return ids.length === 0
    ? '# Memory checkpoint (lazy-memory)\n(no durable nodes)'
    : `# Memory checkpoint (lazy-memory)\nids: ${ids.join(', ')}\nmemory_recall(id) loads each body.`
}

/**
 * The smallest region any checkpoint can shrink, in characters.
 *
 * The shipped transaction frames every summary with a fixed preamble and tags
 * before pricing it, so a replacement always costs that framing plus its own
 * text. Below this region size no summary of any shape is strictly cheaper, and
 * compaction of such a region is not worth attempting — the caller should skip
 * it rather than spend a summarize attempt that is guaranteed to be rejected.
 * This is the absolute floor (empty memory); a real pointer list is longer.
 * @type {number}
 */
export const MIN_SHRINKABLE_REGION = (() => {
  const framed = Math.ceil(
    (pointerCheckpoint([]).length + CHECKPOINT_PREAMBLE_CHARS + CHECKPOINT_TAG_CHARS) / 4,
  )
  // shadowed = floor(region / 4) must EXCEED framed, i.e. region >= 4*(framed+1).
  return 4 * (framed + 1)
})()

/**
 * Decide whether the node material is rich enough to replace the LLM summary.
 * A single thin node is not a faithful checkpoint; fall back to the model.
 * @param {any[]} nodes - visible nodes.
 * @param {number} [minNodes] - minimum number of usable nodes.
 * @param {number} [minChars] - minimum total abstract/body characters.
 * @returns {boolean} true when the node summary is substantial.
 */
export function nodesAreSubstantial(nodes, minNodes = 2, minChars = 240) {
  const usable = (Array.isArray(nodes) ? nodes : []).filter(node =>
    node && typeof node.body === 'string' && node.body.trim() !== '' && node.state !== 'parked')
  if (usable.length < minNodes) return false
  const chars = usable.reduce((total, node) =>
    total + String(node.abstract || node.body || '').length, 0)
  return chars >= minChars
}

/**
 * Install a reversible `summarize()` patch on the shipped engine prototype.
 *
 * `host` supplies callbacks consulted on each call:
 *   - `enabled?()` → false disables all overrides for this host at call time;
 *   - `sessionIdFor(agent)` → session id from an agent/context object;
 *   - `nodesFor(sessionId)` → visible nodes for that session;
 *   - `persistRegion(sessionId, text)` → store the discarded region as a node;
 *   - `allowModelFallback(agent)` → false forbids the shipped LLM summarizer for
 *     this call. When the model is not allowed a thin node checkpoint is still
 *     returned, so the region is replaced deterministically instead of being
 *     handed back to the model. The one exception is a region so small that no
 *     checkpoint can be cheaper than it ({@link MIN_SHRINKABLE_REGION}): there
 *     the model is called as a documented last resort, because the only other
 *     options are an un-shrunk summary the host rejects or leaving the region in
 *     context. The `onSummary` mode `nodes-offline-model-fallback` announces it;
 *   - `engineConfigFor?(agent)` → own-trigger config fragment, or undefined;
 *   - `summaryMaxChars?.(agent)` → cap for the node summary;
 *   - `onSummary?.(agent, mode)` → optional diagnostics;
 *   - `onTriggerError?.(agent, trigger, error)` → optional hook for trigger-path
 *     failures the shipped listener swallows into a generic "continuing the
 *     turn" warning (pressure-budget/config errors, summary rejections).
 *
 * @param {object} host - callbacks described above; `host.compaction` is the
 *   live `ctx.compaction` service used to locate the shared prototype.
 * @returns {{installed: boolean, reason?: string, restore: () => void}} handle.
 */
export function installCompactionPatch(host) {
  const proto = summarizeProtoOf(host?.compaction)
  if (proto == null) {
    return { installed: false, reason: 'no live compaction engine / summarize() hook', restore() {} }
  }

  let restoredFlag = false

  if (proto[PATCHED] === true) {
    const existing = proto[HOST]
    if (existing && typeof existing.add === 'function') existing.add(host)
    return {
      installed: true,
      restore() {
        if (restoredFlag) return
        restoredFlag = true
        existing?.remove?.(host)
      },
    }
  }

  const originalSummarize = proto.summarize
  const originalCompactIfNeeded = proto.compactIfNeeded
  const originalCompactPressure = proto.compactPressure
  // The shipped model-switch listener calls `compactPressure()` DIRECTLY, not
  // through `compactIfNeeded()`. Wrapping only the latter left model switches on
  // the shipped thresholds, ignoring our own trigger policy. Wrap any direct
  // pressure entry point the engine declares, reporting its failures through
  // the same hook so a swallowed config error becomes visible.
  const wrappedTriggers = [['compactIfNeeded', originalCompactIfNeeded], ['compactPressure', originalCompactPressure]]
    .filter(([, method]) => typeof method === 'function')
  // Per-engine saved config, so concurrent engines never share a swap.
  const savedConfigs = new WeakMap()
  const configDepth = new WeakMap()
  // Per-engine queue tail. `self.config` is one slot, so two concurrent calls with
  // different owners cannot both have their config installed; the depth counter
  // alone let the second call run under the FIRST call's config. Calls now wait
  // for the tail, which gives each its own window. Genuine re-entry (a nested call
  // made synchronously from inside the body) still short-circuits on depth.
  const configTails = new WeakMap()
  const hosts = new Set([host])
  const registry = {
    add(value) { hosts.add(value) },
    remove(value) { hosts.delete(value) },
    size() { return hosts.size },
  }

  /**
   * Find the most recently registered host that is currently enabled, applies
   * to this agent, and implements `predicate`. Consulting `enabled()` at call
   * time is what makes the volatile `softCompaction` toggle take effect without
   * a plugin reload: when it is off the patched methods delegate straight to
   * the shipped ones. `agent` (when supplied) lets a host exclude delegated
   * sessions when its separate child-compaction opt-in is off, so a child uses
   * shipped compaction until that path has been verified live.
   */
  function activeHost(predicate, agent) {
    if (hosts.size === 0) return undefined
    const values = [...hosts]
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const value = values[index]
      if (value?.enabled?.() === false) continue
      if (value?.appliesTo?.(agent) === false) continue
      if (predicate(value)) return value
    }
    return undefined
  }

  /**
   * Run the shipped trigger with our config swapped in, restoring it after.
   *
   * `self.config` is a single slot, so the swap is serialized per engine: a second
   * concurrent call must wait rather than run under the first call's config. A
   * nested call from inside the body (depth > 0) already has the right config
   * installed, so it proceeds immediately instead of deadlocking on the queue.
   */
  async function withOwnTrigger(self, args, original, active) {
    const agent = args[0]
    const own = await active?.engineConfigFor?.(agent)
    if (own == null) {
      return original.apply(self, args)
    }
    // Re-entrant call: the outer frame owns the swap and its config is live.
    if ((configDepth.get(self) ?? 0) > 0) {
      return original.apply(self, args)
    }
    const previous = configTails.get(self) ?? Promise.resolve()
    let release
    const tail = new Promise((resolve) => { release = resolve })
    const chained = previous.then(() => tail)
    configTails.set(self, chained)
    await previous
    try {
      const saved = self.config
      savedConfigs.set(self, saved)
      configDepth.set(self, 1)
      self.config = { ...(self.config ?? {}), ...own }
      try {
        return await original.apply(self, args)
      } finally {
        self.config = saved
        savedConfigs.delete(self)
        configDepth.set(self, 0)
      }
    } finally {
      release()
      // Drop the entry once nothing else is queued behind us, so the WeakMap does
      // not pin a resolved chain for the engine's lifetime.
      if (configTails.get(self) === chained) configTails.delete(self)
    }
  }

  for (const [name, original] of wrappedTriggers) {
    proto[name] = function lazyTrigger(...args) {
      const agent = args[0]
      const active = activeHost(value => typeof value.engineConfigFor === 'function', agent)
      const promise = withOwnTrigger(this, args, original, active)
      // Report failures regardless of whether a config swap happened. The
      // shipped pre-step listener downgrades these to a generic warning that
      // hides the actual cause ("no pressure budget", missing contextWindow,
      // summary rejected). `onTriggerError` is best-effort and never changes
      // the returned outcome.
      const trigger = name === 'compactPressure' ? (args[3] ? 'model-switch' : 'pressure') : args[1]
      void promise.catch((error) => {
        try {
          activeHost(value => typeof value.onTriggerError === 'function', agent)
            ?.onTriggerError?.(agent, trigger, error)
        } catch {
          // Diagnostics must never turn into a rejection or abort the host.
        }
      })
      return promise
    }
  }

  proto.summarize = async function lazySummarize(input, agent, signal) {
    const active = activeHost(value => typeof value.nodesFor === 'function', agent)
    // Hoisted so the offline guard after the checkpoint branch can see it.
    // `false` forbids the shipped LLM summarizer for this call.
    const allowModel = active?.allowModelFallback?.(agent) !== false
    // Declared here, not inside the branch below: the offline last resort after
    // it still needs the full-length region to size (and justify) its checkpoint.
    let fullRegion = ''
    if (active != null) {
      // Drain any off-path mid-turn distillation first, so a step group that
      // just closed is already stored before the checkpoint reads nodes.
      if (typeof active.beforeSummarize === 'function') await active.beforeSummarize()
      const sessionId = active.sessionIdFor?.(agent) ?? ''
      // Measure the region once, at full length: the checkpoint budget depends
      // on how much material is actually being shadowed, not on the truncated
      // copy we persist.
      try {
        fullRegion = regionText(input, Number.MAX_SAFE_INTEGER)
      } catch {
        fullRegion = ''
      }
      // 1. Nothing compacted is lost: persist the region before it is replaced.
      try {
        const persistCap = active.regionMaxChars?.(agent) ?? 6000
        const text = fullRegion.length > persistCap
          ? `${fullRegion.slice(0, persistCap - 20)}\n… (truncated)`
          : fullRegion
        if (text !== '' && typeof active.persistRegion === 'function') {
          await active.persistRegion(sessionId, text)
          active.onSummary?.(agent, 'persisted')
        }
      } catch (error) {
        active.onSummary?.(agent, `persist failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      // 2. Model-free checkpoint from memory nodes. `allowModelFallback`
      // returning false forbids the shipped LLM summarizer, so even thin
      // material gets a deterministic node summary instead.
      const configuredCap = active.summaryMaxChars?.(agent) ?? 3000
      // Fit the checkpoint to the span it replaces. A node checkpoint has a
      // FIXED size, so a constant cap loses against a small span and the shipped
      // transaction rejects it with `summary is not smaller than the shadowed
      // content` — leaving the region in context and burning the attempt. Sizing
      // the budget from the region keeps the replacement strictly cheaper.
      const budget = summaryBudgetChars(fullRegion, configuredCap)
      try {
        const nodes = active.nodesFor?.(sessionId) ?? []
        const substantial = nodesAreSubstantial(nodes, active.minNodes?.(agent), active.minChars?.(agent))
        if (substantial || allowModel !== true) {
          // Offline mode must never reach the shipped LLM summarizer *while a
          // deterministic checkpoint can still win*. Use the offline checkpoint,
          // which retries at tighter budgets and finally a pointer list so the
          // replacement is smaller than the span; returning an oversized
          // checkpoint here used to abort the whole transaction.
          const summary = allowModel !== true
            ? offlineCheckpoint({ sessionId, nodes, budget, region: fullRegion })
            : buildNodeSummary({ sessionId, nodes, maxChars: budget })
          if (summary == null) {
            // Nothing deterministic fits this span. Record the reason and fall
            // through: the last-resort block below decides what to do, and for
            // an offline session that means asking the model after all rather
            // than handing the host a summary it is certain to reject.
            active.onSummary?.(agent, 'nodes-offline-unshrinkable')
          } else {
            const summaryText = summary.map(block => block.text ?? '').join('')
            if (summaryCanShrink(summaryText, fullRegion)) {
              active.onSummary?.(agent, substantial ? 'nodes' : 'nodes-thin')
              return { summary, provider: '', model: '', rawOutput: summary }
            }
            // Only the model-allowed path may fall through to the shipped
            // summarizer; the offline path has already tried its smallest form.
            active.onSummary?.(agent, 'nodes-too-large')
          }
        }
      } catch (error) {
        active.onSummary?.(agent, `node summary failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Thin material or forced: use the shipped LLM summarizer unchanged — but
    // prefer a deterministic pointer checkpoint even in offline mode.
    if (allowModel !== true) {
      const sessionId = active.sessionIdFor?.(agent) ?? ''
      const nodes = active.nodesFor?.(sessionId) ?? []
      const summary = offlineCheckpoint({ sessionId, nodes, budget: MIN_CHECKPOINT_CHARS, region: fullRegion })
      if (summary != null) {
        active.onSummary?.(agent, 'nodes-offline-last-resort')
        return { summary, provider: '', model: '', rawOutput: summary }
      }
      // The region is at or below MIN_SHRINKABLE_REGION: every checkpoint we can
      // build is larger than the span, so the transaction would reject it and
      // the region would stay in context. Calling the model is the lesser evil —
      // it is the only remaining way to compact this turn — so say so loudly and
      // delegate instead of returning an un-shrunk summary.
      active.onSummary?.(agent, 'nodes-offline-model-fallback')
      return originalSummarize.call(this, input, agent, signal)
    }
    return originalSummarize.call(this, input, agent, signal)
  }

  Object.defineProperty(proto, PATCHED, { value: true, configurable: true })
  Object.defineProperty(proto, HOST, { value: registry, configurable: true, writable: true })

  return {
    installed: true,
    restore() {
      if (restoredFlag) return
      restoredFlag = true
      hosts.delete(host)
      if (hosts.size === 0 && proto.summarize !== originalSummarize) {
        proto.summarize = originalSummarize
        for (const [name, original] of wrappedTriggers) {
          if (proto[name] !== original) proto[name] = original
        }
        delete proto[PATCHED]
        delete proto[HOST]
      }
    },
  }
}

/** Whether a live engine's prototype currently carries our patch. */
export function enginePatched(compaction) {
  const proto = summarizeProtoOf(compaction)
  return proto?.[PATCHED] === true
}
