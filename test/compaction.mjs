/**
 * Unit tests for soft-compaction helpers. The prototype patch itself needs a
 * live BasicCompactionEngine and is not installed here; the pure pieces are
 * exercised directly. Run with: node test/compaction.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  regionText, buildNodeSummary, nodesAreSubstantial, installCompactionPatch, enginePatched,
  summaryCanShrink, summaryBudgetChars, offlineCheckpoint, MIN_SHRINKABLE_REGION,
} from '../lib/compaction-engine.js'
import { engineConfigFromSettings, previewThresholds, effectiveTokenCap, withTokenCap, resolveContextWindow, compactionDiagnostic, COMPACT_TOKEN_FLOOR } from '../lib/compaction-policy.js'

let passed = 0
async function test(label, body) {
  try {
    await body()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}`)
    console.error(error)
    process.exitCode = 1
  }
}

await test('regionText extracts message blocks and skips the leading system head', () => {
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are a helper.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Fix the auth bug' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Switched to token auth' }, { type: 'text', text: 'and updated tests' }] },
      { role: 'assistant', content: [] },
    ],
  }
  const text = regionText(input)
  assert.match(text, /User: Fix the auth bug/)
  assert.match(text, /Assistant: Switched to token auth and updated tests/)
  assert.doesNotMatch(text, /You are a helper/)
  assert.doesNotMatch(text, /Assistant: $/)
})

await test('regionText bounds very long regions', () => {
  const input = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(9000) }] }],
  }
  const text = regionText(input, 1000)
  assert.ok(text.length <= 1001)
  assert.match(text, /truncated/)
})

await test('regionText tolerates junk input', () => {
  assert.equal(regionText(null), '')
  assert.equal(regionText({ messages: null }), '')
  assert.equal(regionText({ messages: [{ role: 'user' }] }), '')
})

await test('buildNodeSummary ranks by bucket and renders node ids', () => {
  const now = Date.now()
  const nodes = [
    { id: 'n00001', kind: 'episode', importance: 1, title: 'Low item', body: 'a'.repeat(100), createdAt: now - 9e6 },
    { id: 'n00002', kind: 'fact', importance: 3, title: 'Critical decision', body: 'b'.repeat(100), createdAt: now - 8e6, tags: ['auth'] },
  ]
  const blocks = buildNodeSummary({ sessionId: 'session-123', nodes })
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  const text = blocks[0].text
  assert.match(text, /Memory checkpoint/)
  assert.match(text, /n00002/)
  assert.ok(text.indexOf('n00002') < text.indexOf('n00001'), 'higher bucket comes first')
  assert.match(text, /value=3/)
  assert.match(text, /tags:\[auth\]/)
  assert.match(text, /memory_recall\(id\)/)
})

await test('buildNodeSummary marks empty memory and caps length', () => {
  const empty = buildNodeSummary({ sessionId: 's', nodes: [] })[0].text
  assert.match(empty, /no durable memory nodes/)
  const long = buildNodeSummary({
    sessionId: 's',
    nodes: Array.from({ length: 20 }, (_, i) => ({
      id: `n${String(i).padStart(5, '0')}`, kind: 'episode', importance: 0,
      title: 'x'.repeat(200), body: 'y'.repeat(200), createdAt: 0,
    })),
    maxChars: 500,
  })[0].text
  assert.ok(long.length <= 500)
  assert.match(long, /truncated/)
})

await test('nodesAreSubstantial requires enough nodes and material', () => {
  const node = (id, chars) => ({ id, kind: 'episode', body: 'b'.repeat(chars), createdAt: 0, state: 'active' })
  assert.equal(nodesAreSubstantial([]), false)
  assert.equal(nodesAreSubstantial([node('a', 500)]), false, 'one node is too thin')
  assert.equal(nodesAreSubstantial([node('a', 100), node('b', 100)]), false, 'too little material')
  assert.equal(nodesAreSubstantial([node('a', 200), node('b', 200)]), true)
  assert.equal(nodesAreSubstantial([node('a', 100), node('b', 100), node('c', 100)]), true)
  assert.equal(nodesAreSubstantial([node('a', 200), { id: 'b', body: '   ' }]), false, 'blank node ignored')
  assert.equal(nodesAreSubstantial([node('a', 200), { id: 'b', body: 'x', state: 'parked' }]), false, 'parked node ignored')
})

await test('engineConfigFromSettings mirrors our ratios and clears model overrides', () => {
  const cfg = engineConfigFromSettings({
    compactThresholdRatio: 0.55,
    compactHeadroomTokens: 8192,
    compactRetainRatio: 0.12,
    compactRetries: 2,
    compactOverflowRetries: 0,
  })
  assert.equal(cfg.thresholdRatio, 0.55)
  assert.equal(cfg.headroomTokens, 8192)
  assert.equal(cfg.retainRatio, 0.12)
  assert.equal(cfg.compactionRetries, 2)
  assert.equal(cfg.maxOverflowRetries, 0)
  assert.deepEqual(cfg.modelPolicies, [])
  assert.equal(cfg.summarizationProvider, '')
  assert.equal(cfg.auto, true)
  // An inherited absolute retention must be cleared, or the engine prefers it.
  assert.ok('retainTokens' in cfg)
  assert.equal(cfg.retainTokens, undefined)
})

await test('engineConfigFromSettings clamps bad values and keeps retain below threshold', () => {
  const cfg = engineConfigFromSettings({
    compactThresholdRatio: 0.1,
    compactRetainRatio: 0.9,
    compactHeadroomTokens: -5,
    compactRetries: -3,
  })
  assert.ok(cfg.thresholdRatio >= 0.02 && cfg.thresholdRatio <= 0.98)
  assert.ok(cfg.retainRatio < cfg.thresholdRatio, `retain ${cfg.retainRatio} must be below ${cfg.thresholdRatio}`)
  assert.equal(cfg.headroomTokens, 0)
  assert.equal(cfg.compactionRetries, 0)
})

await test('previewThresholds reproduces the engine trigger math', () => {
  const settings = { compactThresholdRatio: 0.6, compactHeadroomTokens: 16384, compactRetainRatio: 0.1 }
  // W=200k, O=8k: messageBudget=192k, pressureBudget=192k-16k=176k,
  // threshold=min(120k,176k)=120k, retain=floor(192k*0.1)=19.2k
  const out = previewThresholds({ contextWindow: 200000, reservedOutput: 8000, settings })
  assert.equal(out.thresholdTokens, 120000)
  assert.equal(out.retainTokens, 19200)
})

await test('previewThresholds returns null when the window leaves no budget', () => {
  const settings = { compactThresholdRatio: 0.6, compactHeadroomTokens: 16384, compactRetainRatio: 0.1 }
  assert.equal(previewThresholds({ contextWindow: 0, settings }), null)
  assert.equal(previewThresholds({ contextWindow: 10000, reservedOutput: 9000, settings }), null)
  // headroom larger than the message budget leaves no pressure budget
  assert.equal(previewThresholds({ contextWindow: 10000, reservedOutput: 0, settings }), null)
})

await test('effectiveTokenCap disables at zero and raises small values to the floor', () => {
  assert.equal(effectiveTokenCap(0), 0)
  assert.equal(effectiveTokenCap(undefined), 0)
  assert.equal(effectiveTokenCap(-5), 0)
  assert.equal(effectiveTokenCap(1000), COMPACT_TOKEN_FLOOR)
  assert.equal(effectiveTokenCap(4096), COMPACT_TOKEN_FLOOR)
  assert.equal(effectiveTokenCap(50000), 50000)
})

await test('resolveContextWindow reports the routed window and explains failures', async () => {
  const agent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }
  const ok = await resolveContextWindow({
    agent,
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 500000 } }) },
  })
  assert.equal(ok.contextWindow, 500000)
  assert.equal(ok.reason, undefined)

  const none = await resolveContextWindow({ agent, llm: { resolveModelInfo: async () => ({}) } })
  assert.equal(none.contextWindow, undefined)
  assert.match(none.reason, /reported no context window/)

  const thrown = await resolveContextWindow({
    agent,
    llm: { resolveModelInfo: async () => { throw new Error('offline') } },
  })
  assert.equal(thrown.contextWindow, undefined)
  assert.match(thrown.reason, /offline/)

  const noHeader = await resolveContextWindow({ agent: { session: { requestHeader: () => undefined } }, llm: {} })
  assert.equal(noHeader.contextWindow, undefined)
  assert.match(noHeader.reason, /no routed provider\/model/)
})

await test('withTokenCap picks the smaller of ratio- and token-based thresholds', () => {
  const settings = { compactThresholdRatio: 0.6, compactThresholdTokens: 30000, compactRetainRatio: 0.1 }
  const base = engineConfigFromSettings(settings)
  // cap 30k on a 200k window => 0.15 ratio, smaller than 0.6
  const capped = withTokenCap(base, settings, 200000)
  assert.equal(capped.thresholdRatio, 0.15)
  assert.ok(capped.retainRatio < capped.thresholdRatio)
  // cap larger than the ratio threshold => unchanged
  const loose = withTokenCap(base, { ...settings, compactThresholdTokens: 200000 }, 200000)
  assert.equal(loose.thresholdRatio, base.thresholdRatio)
  // zero cap => unchanged
  assert.equal(withTokenCap(base, { ...settings, compactThresholdTokens: 0 }, 200000), base)
})

await test('the token cap can never collapse retention onto the threshold', () => {
  // Regression: RATIO_MIN floored both the threshold and the retention ceiling,
  // so a token cap at the 8192 floor on a huge window produced
  // {thresholdRatio: 0.02, retainRatio: 0.02}. The engine rejects a spec whose
  // retention is not strictly below the threshold, so every trigger failed.
  const settings = { compactThresholdRatio: 0.6, compactThresholdTokens: 8192, compactRetainRatio: 0.1 }
  const base = engineConfigFromSettings(settings)
  // 8192 / W falls below RATIO_MIN (0.02) once W > 409600, which is exactly the
  // case that used to collapse both ratios onto 0.02.
  for (const W of [500000, 1000000, 2000000]) {
    const capped = withTokenCap(base, settings, W)
    assert.equal(capped.thresholdRatio, 0.02, `W=${W} threshold pinned to the floor`)
    assert.ok(capped.retainRatio < capped.thresholdRatio,
      `W=${W}: retain ${capped.retainRatio} must be strictly below ${capped.thresholdRatio}`)
  }
  // Just above the floor the cap still wins, and retention must follow it down.
  const mid = withTokenCap(base, settings, 200000)
  assert.equal(mid.thresholdRatio, 0.04096)
  assert.ok(mid.retainRatio < mid.thresholdRatio)
  // The same invariant must hold with no cap at all, at both ends of the range.
  for (const ratio of [0.02, 0.05, 0.6, 0.98]) {
    const cfg = engineConfigFromSettings({ compactThresholdRatio: ratio, compactRetainRatio: 0.98 })
    assert.ok(cfg.retainRatio < cfg.thresholdRatio,
      `threshold ${cfg.thresholdRatio}: retain ${cfg.retainRatio} must be below it`)
    assert.ok(cfg.retainRatio >= 0.01, 'retention keeps a sane floor')
  }
})

await test('previewThresholds honours a smaller absolute token cap', () => {
  const settings = { compactThresholdRatio: 0.6, compactHeadroomTokens: 16384, compactRetainRatio: 0.1, compactThresholdTokens: 50000 }
  // W=200k, cap=50k => ratio 0.25 => min(50k, pressure 176k) = 50k
  const out = previewThresholds({ contextWindow: 200000, reservedOutput: 8000, settings })
  assert.equal(out.thresholdTokens, 50000)
})

await test('concurrent triggers on one engine each run under their own config', async () => {
  // `self.config` is one slot. Two concurrent calls used to share the FIRST
  // caller's config, so the second ran with the wrong thresholds.
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model' } }
    async compactIfNeeded(agent) {
      const seen = this.config
      // Yield so a second call can interleave if the patch does not serialize.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { seen, during: this.config, agent }
    }
  }
  const engine = new Engine()
  engine.config = { base: true }
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return [] },
    allowModelFallback() { return true },
    async engineConfigFor(agent) { return { owner: agent?.owner } },
  })
  const [first, second] = await Promise.all([
    engine.compactIfNeeded({ owner: 'a' }, undefined, undefined),
    engine.compactIfNeeded({ owner: 'b' }, undefined, undefined),
  ])
  // Each call must observe its OWN owner, both at entry and after the await.
  assert.equal(first.seen.owner, 'a')
  assert.equal(first.during.owner, 'a')
  assert.equal(second.seen.owner, 'b')
  assert.equal(second.during.owner, 'b')
  // The original config is restored exactly once at the end.
  assert.deepEqual(engine.config, { base: true })
  handle.restore()
})

await test('patch delegates to the shipped methods when enabled() is false', async () => {
  // Synthetic engine proto with the two methods our patch wraps.
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model' } }
    async compactIfNeeded() { return { original: true } }
  }
  const engine = new Engine()
  let enabled = false
  let nodeCalls = 0
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return enabled },
    sessionIdFor() { return 's1' },
    nodesFor() { nodeCalls += 1; return [] },
    allowModelFallback() { return true },
  })
  assert.equal(handle.installed, true)
  assert.equal(enginePatched(engine), true)
  // Disabled: summarize must fall straight through to the shipped method.
  const off = await engine.summarize({ messages: [] }, {}, undefined)
  assert.equal(off.summary, 'original')
  assert.equal(nodeCalls, 0)
  // Enabled: our host is consulted (nodesFor runs).
  enabled = true
  await engine.summarize({ messages: [] }, {}, undefined)
  assert.ok(nodeCalls >= 1)
  handle.restore()
  assert.equal(enginePatched(engine), false)
})

await test('beforeSummarize is awaited before nodes are read for the checkpoint', async () => {
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model' } }
  }
  const engine = new Engine()
  const order = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    async beforeSummarize() {
      order.push('drain:start')
      await Promise.resolve()
      order.push('drain:end')
    },
    nodesFor() { order.push('nodes'); return [] },
    allowModelFallback() { return false },
  })
  assert.equal(handle.installed, true)
  await engine.summarize({ messages: [] }, {}, undefined)
  assert.deepEqual(order, ['drain:start', 'drain:end', 'nodes'], 'drain completes before the checkpoint reads nodes')
  handle.restore()
})

await test('thin material with the model allowed falls through to the shipped summarizer', async () => {
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return [{ id: 'n1', body: 'too thin' }] },
    allowModelFallback() { return true },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  const out = await engine.summarize({ messages: [] }, {}, undefined)
  assert.equal(out.summary, 'original')
  assert.equal(out.provider, 'model')
  assert.deepEqual(modes, [])
  handle.restore()
})

await test('compactFallbackToModel=false keeps compaction model-free even when thin', async () => {
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return [{ id: 'n1', title: 'thin', body: 'too thin', state: 'active' }] },
    allowModelFallback() { return false },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  const out = await engine.summarize({ messages: [] }, {}, undefined)
  // Not the model's summary: a deterministic node checkpoint replaced it.
  assert.notEqual(out.summary, 'original')
  assert.equal(out.provider, '')
  assert.equal(out.model, '')
  assert.deepEqual(modes, ['nodes-thin'])
  handle.restore()
})

await test('offline checkpoint always shrinks below a tiny span without the model', async () => {
  // Regression: with compactFallbackToModel=false an oversized checkpoint used
  // to be returned unconditionally, so the host threw `summary is not smaller
  // than the shadowed content` and aborted compaction.
  const nodes = [
    { id: 'n1', title: 'one', body: 'x'.repeat(400), state: 'active' },
    { id: 'n2', title: 'two', body: 'y'.repeat(400), state: 'active' },
  ]
  // The fixed ~344-char framing sets a hard floor: no replacement of ANY shape
  // can be cheaper than a span shorter than MIN_SHRINKABLE_REGION, so the
  // contract is "wins for every compactable region", not "wins for every span".
  for (const region of ['z'.repeat(2000), 'w'.repeat(MIN_SHRINKABLE_REGION + 400)]) {
    const summary = offlineCheckpoint({ sessionId: 's1', nodes, budget: 3000, region })
    const text = summary.map(block => block.text ?? '').join('')
    assert.equal(summaryCanShrink(text, region), true, `region length ${region.length}`)
  }
  // Below the floor nothing can shrink, so the helper reports that honestly
  // instead of returning a summary the host is certain to reject.
  const tiny = 'x'.repeat(MIN_SHRINKABLE_REGION - 300)
  assert.equal(offlineCheckpoint({ sessionId: 's1', nodes, budget: 3000, region: tiny }), null)
  // A 120-char span is far below the floor and must also report null.
  assert.equal(offlineCheckpoint({ sessionId: 's1', nodes, budget: 3000, region: 'x'.repeat(120) }), null)
  // Regression: a long pointer list used to be returned un-shrunk for spans in
  // the middle band. The offline path must trim ids until the framed checkpoint
  // actually fits rather than aborting the transaction.
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: `n${String(i).padStart(5, '0')}`, body: 'x'.repeat(200), state: 'active',
  }))
  for (const length of [MIN_SHRINKABLE_REGION, MIN_SHRINKABLE_REGION + 100, 500]) {
    const region = 'z'.repeat(length)
    const text = offlineCheckpoint({ sessionId: 's1', nodes: many, budget: 200, region })
      .map(block => block.text ?? '').join('')
    assert.equal(summaryCanShrink(text, region), true, `middle band region length ${length}`)
  }
  // End to end, compactable span: the model must never be called even when the
  // node summary loses the shrink race.
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return nodes },
    allowModelFallback() { return false },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(2000) }] }] }
  const out = await engine.summarize(input, {}, undefined)
  assert.notEqual(out.summary, 'original')
  assert.equal(out.provider, '')
  assert.equal(modes.some(mode => mode.startsWith('nodes')), true)
  handle.restore()
})

await test('an unshrinkable offline region calls the model instead of returning a bad summary', async () => {
  // Approved policy: below MIN_SHRINKABLE_REGION no deterministic checkpoint is
  // cheaper than the span, so the choice is an un-shrunk summary (rejected by
  // the host) or the model. Falling back is the only way the turn still
  // compacts, and it must be announced rather than done silently.
  const nodes = [{ id: 'n1', title: 'one', body: 'x'.repeat(400), state: 'active' }]
  class Engine {
    async summarize() { return { summary: 'from-model', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return nodes },
    allowModelFallback() { return false },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(80) }] }] }
  const out = await engine.summarize(input, {}, undefined)
  assert.equal(out.summary, 'from-model', 'the host summarizer must be used as the last resort')
  assert.equal(modes.includes('nodes-offline-model-fallback'), true, `modes: ${modes.join(',')}`)
  handle.restore()
})

await test('the offline last resort still sees the region it is sizing against', async () => {
  // Regression: `fullRegion` was declared inside the active-host branch but read
  // by the last-resort fallback after it, so any call that reached that fallback
  // threw ReferenceError instead of returning a checkpoint. The fallback is now
  // reached when the node-summary attempt itself throws, so that is what this
  // drives — the region must still be in scope and still size the checkpoint.
  const nodes = [
    { id: 'n1', title: 'one', body: 'x'.repeat(400), state: 'active' },
    { id: 'n2', title: 'two', body: 'y'.repeat(400), state: 'active' },
  ]
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  let reads = 0
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() {
      reads += 1
      // Fail the first (inside-the-try) read so the fallback is exercised.
      if (reads === 1) throw new Error('store unavailable')
      return nodes
    },
    allowModelFallback() { return false },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(2000) }] }] }
  const out = await engine.summarize(input, {}, undefined)
  assert.equal(out.provider, '', 'the last resort must stay deterministic')
  assert.notEqual(out.summary, 'original', 'the checkpoint must replace the model summary')
  assert.equal(modes.some(mode => mode.startsWith('node summary failed')), true, `modes: ${modes.join(',')}`)
  assert.equal(modes.includes('nodes-offline-last-resort'), true, `modes: ${modes.join(',')}`)
  handle.restore()
})

await test('substantial nodes bypass the model regardless of the fallback flag', async () => {
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model' } }
  }
  const engine = new Engine()
  const nodes = [
    { id: 'n1', title: 'one', body: 'x'.repeat(200), state: 'active' },
    { id: 'n2', title: 'two', body: 'y'.repeat(200), state: 'active' },
  ]
  for (const allow of [true, false]) {
    const modes = []
    const handle = installCompactionPatch({
      compaction: engine,
      enabled() { return true },
      sessionIdFor() { return 's1' },
      nodesFor() { return nodes },
      allowModelFallback() { return allow },
      onSummary(_agent, mode) { modes.push(mode) },
    })
    const out = await engine.summarize({ messages: [] }, {}, undefined)
    assert.equal(out.provider, '')
    assert.deepEqual(modes, ['nodes'])
    handle.restore()
    assert.equal(enginePatched(engine), false)
  }
})

await test('the checkpoint carries node bodies, not only their titles', () => {
  // Regression: the summary rendered `title || abstract || body` sliced to 160,
  // so the replacement checkpoint was a pointer list. The model then had to
  // spend a recall round-trip per node to learn anything, which is the exact
  // cost compaction exists to avoid.
  const nodes = [
    {
      id: 'n00001', kind: 'episode', importance: 2, title: 'short title', createdAt: 0,
      body: '- decided to switch the store to SQLite WAL because JSON rewrites were slow',
    },
    {
      id: 'n00002', kind: 'episode', importance: 1, title: 'another', createdAt: 0,
      body: '- fixed the inverted compactFallbackToModel flag',
    },
  ]
  const text = buildNodeSummary({ sessionId: 's', nodes, maxChars: 3000 })[0].text
  assert.match(text, /SQLite WAL because JSON rewrites were slow/, 'body content is present')
  assert.match(text, /inverted compactFallbackToModel/, 'second body is present too')
  // Titles alone would not carry this; the body must be the rendered material.
  assert.match(text, /\[n00001\]/, 'the id is still addressable')
})

await test('summaryCanShrink rejects a checkpoint larger than its span', () => {
  // Regression: 793 real compactions failed with `summary is not smaller than
  // the shadowed content` because a fixed-size checkpoint was offered for a
  // fixed-size span and the framing floor tipped it over.
  const checkpoint = '# Memory checkpoint (lazy-memory)\n- [n1] value=1 episode\n  some body'
  // A span far smaller than the checkpoint can never be replaced by it.
  assert.equal(summaryCanShrink(checkpoint, 'User: hi'), false)
  // A large span is comfortably replaceable.
  assert.equal(summaryCanShrink(checkpoint, 'User: ' + 'x'.repeat(20000)), true)
  // No region to measure means no evidence: do not second-guess.
  assert.equal(summaryCanShrink(checkpoint, ''), true)
  assert.equal(summaryCanShrink(null, 'x'.repeat(100)), false)
})

await test('summaryBudgetChars fits the budget to the span and honours the cap', () => {
  // A big span may use the full configured cap.
  assert.equal(summaryBudgetChars('x'.repeat(100000), 3000), 3000)
  // A small span gets a proportionally smaller budget, never below the floor.
  const small = summaryBudgetChars('x'.repeat(1200), 3000)
  assert.ok(small < 3000, `a small span must shrink the budget, got ${small}`)
  assert.ok(small >= 200, 'the budget never collapses to nothing')
  // No region: keep the configured cap.
  assert.equal(summaryBudgetChars('', 3000), 3000)
  // A budget derived from a span always yields a checkpoint that fits it.
  const region = 'User: ' + 'y'.repeat(4000)
  const nodes = Array.from({ length: 6 }, (_, i) => ({
    id: `n${i}`, kind: 'episode', importance: 1, createdAt: 0,
    title: 't', body: 'body '.repeat(200),
  }))
  const budget = summaryBudgetChars(region, 3000)
  const text = buildNodeSummary({ sessionId: 's', nodes, maxChars: budget })[0].text
  assert.ok(text.length <= budget, `checkpoint ${text.length} exceeds budget ${budget}`)
  assert.equal(summaryCanShrink(text, region), true, 'the sized checkpoint is accepted by the shrink rule')
})

await test('a too-small span falls back to the model instead of a doomed checkpoint', async () => {
  class Engine {
    async summarize() { return { summary: 'original', provider: 'model', model: 'm' } }
  }
  const engine = new Engine()
  const modes = []
  const nodes = [
    { id: 'n1', title: 'one', body: 'x'.repeat(200), state: 'active' },
    { id: 'n2', title: 'two', body: 'y'.repeat(200), state: 'active' },
  ]
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return nodes },
    allowModelFallback() { return true },
    onSummary(_agent, mode) { modes.push(mode) },
  })
  // A one-line region cannot hold a 2-node checkpoint plus framing.
  const out = await engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    {}, undefined,
  )
  assert.equal(out.summary, 'original', 'the model path was used')
  assert.deepEqual(modes, ['nodes-too-large'], 'the doomed checkpoint is reported, not returned')
  handle.restore()
})

await test('compactPressure (model-switch path) also runs under our trigger config', async () => {
  // The shipped agent/request listener calls compactPressure() directly, not
  // compactIfNeeded(); without a wrapper it kept the shipped thresholds.
  class Engine {
    async summarize() { return { summary: 'original' } }
    async compactIfNeeded() { return { via: 'compactIfNeeded' } }
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      return { seen: this.config, agent, header, requireBelowThreshold }
    }
  }
  const engine = new Engine()
  engine.config = { base: true }
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return [] },
    allowModelFallback() { return true },
    async engineConfigFor(agent) { return { owner: agent?.owner } },
  })
  const out = await engine.compactPressure({ owner: 'm' }, { config: {} }, undefined, true)
  assert.equal(out.seen.owner, 'm', 'model-switch uses our config fragment')
  assert.equal(out.requireBelowThreshold, true, 'all original args are forwarded')
  assert.deepEqual(engine.config, { base: true }, 'config restored after the call')
  handle.restore()
  assert.equal(engine.compactPressure.name, 'compactPressure', 'original method restored')
})

await test('trigger failures are reported through onTriggerError without changing the outcome', async () => {
  class Engine {
    async summarize() { return { summary: 'original' } }
    async compactIfNeeded() { throw new Error('no pressure budget') }
    async compactPressure() { throw new Error('no context capacity') }
  }
  const engine = new Engine()
  const errors = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    sessionIdFor() { return 's1' },
    nodesFor() { return [] },
    allowModelFallback() { return true },
    onTriggerError(_agent, trigger, error) { errors.push([trigger, error.message]) },
  })
  await assert.rejects(() => engine.compactIfNeeded({}, 'pressure', undefined), /no pressure budget/)
  await assert.rejects(() => engine.compactPressure({}, {}, undefined, true), /no context capacity/)
  // The hook is called off the returned promise's catch, so yield one tick.
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(errors, [['pressure', 'no pressure budget'], ['model-switch', 'no context capacity']])
  handle.restore()
})

await test('compactionDiagnostic explains which threshold actually binds', () => {
  const settings = { compactOwnTrigger: true, softCompaction: true, compactThresholdRatio: 0.7, compactThresholdTokens: 150000, compactHeadroomTokens: 16384, compactRetainRatio: 0.1 }
  // Small window: cap cannot bind, pressure budget lowers the ratio-derived threshold.
  const small = compactionDiagnostic({ settings, contextWindow: 65536, reservedOutput: 8000 })
  assert.equal(small.capBinds, false)
  assert.equal(small.thresholdTokens, 41152)
  assert.equal(small.usable, true)
  // Large window: the absolute cap binds and becomes the trigger point.
  const large = compactionDiagnostic({ settings, contextWindow: 262144, reservedOutput: 8000 })
  assert.equal(large.capBinds, true)
  assert.equal(large.thresholdTokens, 150000)
  // Unresolved window: cap is dropped, reason is surfaced for the panel.
  const dropped = compactionDiagnostic({ settings, contextWindow: undefined, reason: 'no routed provider/model on the session' })
  assert.equal(dropped.usable, false)
  assert.equal(dropped.contextWindow, 0)
  assert.match(dropped.reason, /no routed provider/)
})

await test('appliesTo gates the patch per agent so delegated sessions can opt out', async () => {
  class Engine {
    async summarize() { return { summary: 'original' } }
    // The original trigger reports the config it actually ran under.
    async compactIfNeeded() { return { seen: this.config } }
  }
  const engine = new Engine()
  engine.config = { base: true }
  const seenAgents = []
  const handle = installCompactionPatch({
    compaction: engine,
    enabled() { return true },
    appliesTo(agent) { seenAgents.push(agent?.kind); return agent?.kind !== 'child' },
    sessionIdFor() { return 's1' },
    nodesFor() { return [] },
    allowModelFallback() { return true },
    async engineConfigFor() { return { ours: true } },
  })
  assert.equal(handle.installed, true)
  // Child: appliesTo false -> no config swap, shipped trigger runs untouched.
  const childOut = await engine.compactIfNeeded({ kind: 'child' }, 'pressure', undefined)
  assert.deepEqual(childOut.seen, { base: true }, 'no config swap for the excluded child')
  // Root: appliesTo true -> our fragment is installed for the duration.
  const rootOut = await engine.compactIfNeeded({ kind: 'root' }, 'pressure', undefined)
  assert.equal(rootOut.seen.ours, true, 'root agent runs under OUR config fragment')
  assert.deepEqual(engine.config, { base: true }, 'config restored after call')
  assert.deepEqual(seenAgents, ['child', 'root'], 'appliesTo was consulted with the agent on each call')
  handle.restore()
})

await test('index.js wires the delegated soft-compaction opt-in into appliesTo', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /appliesTo\(agent\)\s*\{/, 'patch host must expose appliesTo(agent)')
  assert.match(source, /softCompactionAllowed\(\{[\s\S]*?compactDelegatedSessions/,
    'appliesTo must consult softCompactionAllowed with the compactDelegatedSessions flag')
})

await test('the compaction service is resolved via ctx.get, not bare ctx.compaction', () => {
  // `compaction` is not declared in this row's inject list. A bare
  // `ctx.compaction` throws "cannot get property without inject", which used to
  // leave liveCompaction undefined so the patch was silently never installed
  // and the shipped trigger/checkpoints ran instead of ours.
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const line = source.split('\n').find(l => /liveCompaction\s*=\s*ctx\b/.test(l))
  assert.equal(line, undefined, 'must never read ctx.compaction directly')
  assert.match(source, /ctx\.get\('compaction'\)|ctx\.get\("compaction"\)/,
    'must resolve the optional compaction service through ctx.get()')
})

console.log(`\n${passed} compaction checks passed`)