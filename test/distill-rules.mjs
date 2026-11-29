/**
 * Deterministic distillation checks: no LLM, no network, reproducible bullets.
 * Run with: node test/distill-rules.mjs
 */

import assert from 'node:assert/strict'
import { deterministicDistill, scoreLine, importanceFromText, isNoiseNode, MAX_RESULT_CHARS } from '../lib/distill-rules.js'

let passed = 0
/** @param {string} label - test label. @param {() => void} body - assertions. */
function test(label, body) {
  try {
    body()
    passed += 1
    console.log(`ok   ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}\n${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  }
}

test('empty transcripts produce empty results with no route', () => {
  const result = deterministicDistill('')
  assert.equal(result.text, '')
  assert.equal(result.kept, 0)
  assert.equal(result.provider, '')
  assert.equal(result.model, '')
})

test('decisions and constraints outrank plain narration', () => {
  const transcript = [
    'Assistant: I will now read the file.',
    'User: We decided to move the store to SQLite. It must never use JSON again.',
    'Assistant: Ok.',
  ].join('\n')
  const result = deterministicDistill(transcript)
  assert.match(result.text, /decided to move the store to SQLite/)
  assert.doesNotMatch(result.text, /I will now read the file/)
  assert.doesNotMatch(result.text, /^-\s*Ok\.?$/m)
})

test('failed tools and concrete paths/versions are kept', () => {
  const transcript = [
    'Assistant: Working on it.',
    'Tool(apply_patch failed): could not edit package.json at v0.8.0',
    'User: bump the version to 0.8.1 please',
  ].join('\n')
  const result = deterministicDistill(transcript)
  assert.match(result.text, /Failed tool apply_patch failed/)
  assert.match(result.text, /package\.json/)
  assert.match(result.text, /0\.8\.1/)
})

test('near-duplicate points are collapsed', () => {
  const transcript = [
    'User: We decided to switch the backend to SQLite.',
    'Assistant: We decided to switch the backend to SQLite.',
    'User: We decided to switch the backend to SQLite!',
  ].join('\n')
  const result = deterministicDistill(transcript)
  assert.equal(result.kept, 1, `expected one bullet, got ${result.text}`)
})

test('output is bounded to 12 bullets and a char cap', () => {
  const lines = []
  for (let i = 0; i < 30; i += 1) {
    lines.push(`User: decision ${i}: must keep this durable fact about item ${i} in the store.`)
  }
  const result = deterministicDistill(lines.join('\n'))
  assert.equal(result.kept, 12)
  assert.equal(result.text.split('\n').length, 12)
  assert(result.text.length <= MAX_RESULT_CHARS)
  assert(result.text.split('\n').every(line => line.startsWith('- ')))
})

test('scoring is deterministic and role-aware', () => {
  const decision = 'User: We decided to keep the SQLite backend; v0.8.0 is confirmed.'
  const chatter = 'Assistant: Sure, here is the thing.'
  assert(scoreLine(decision) > scoreLine(chatter))
  assert.equal(scoreLine(decision), scoreLine(decision))
})

test('results preserve transcript order, not score order', () => {
  const transcript = [
    'User: decided first item must stay',
    'Assistant: decided second item must stay too',
  ].join('\n')
  const first = deterministicDistill(transcript).text
  const second = deterministicDistill(transcript).text
  assert.equal(first, second, 'deterministic across runs')
  assert(first.indexOf('first item') < first.indexOf('second item'), 'chronological order retained')
})

test('importanceFromText spreads nodes across buckets instead of pinning 0', () => {
  // The regression: every distilled node was stored with `importance: 0`, so the
  // tier gate had nothing but recency to rank on.
  assert.equal(importanceFromText(''), 0)
  assert.equal(importanceFromText('   '), 0)
  // Pure narration with no signal stays low but is not the only possible value.
  const narration = importanceFromText('- looked at the file\n- read the output')
  assert.ok(narration <= 1, `narration should stay low, got ${narration}`)
  // A decision plus a constraint is exactly what memory exists for.
  const decision = importanceFromText('- decided to switch to token auth because sessions leaked')
  assert.ok(decision >= 2, `a decision should outrank narration, got ${decision}`)
  const heavy = importanceFromText([
    '- decided to never store secrets in the workspace store',
    '- must keep retainRatio below thresholdRatio or the engine throws',
    '- fixed the inverted compactFallbackToModel flag in v0.7.1',
  ].join('\n'))
  assert.equal(heavy, 3)
  // Monotone: more signal never lowers the bucket.
  assert.ok(heavy >= decision && decision >= narration)
})

test('tool results are data, not decisions, even when full of code keywords', () => {
  // A grep result naturally contains "changed", "removed", "added", "error",
  // paths and versions. Those are reports ABOUT the work, so they must never
  // outrank a genuine user decision for durable signal.
  const decision = 'User: We decided to keep the SQLite backend; v0.8.0 is confirmed.'
  const grep = 'Tool(bash): Found 9 matches in lib/settings.js Line 18: changed removed added error fails 0.8.0'
  assert.equal(scoreLine(grep), 0, 'a successful tool result should carry no durable signal')
  assert.ok(scoreLine(decision) > scoreLine(grep))
  // A failed tool is worth remembering that something broke, but not more than
  // a decision. Both the raw and the rewritten (`Failed tool …`) forms count.
  const rawFailed = 'Tool(bash failed): command not found'
  const rewritten = 'Failed tool bash: command not found'
  assert.equal(scoreLine(rawFailed), 4)
  assert.equal(scoreLine(rewritten), 4)
  assert.ok(scoreLine(decision) > scoreLine(rawFailed))
  // A body made only of tool output must not be rated as high-value memory.
  const toolBody = [
    '- Tool(bash): Found 9 matches changed removed added error fails',
    '- Tool(read): <path>lib/settings.js</path> Line 18: v0.8.0',
    '- Tool(grep): error fails broken unresolved',
  ].join('\n')
  assert.ok(importanceFromText(toolBody) <= 1,
    `tool-only body should stay low, got ${importanceFromText(toolBody)}`)
})

test('importanceFromText is stable for identical text', () => {
  const text = '- decided to keep the tail window out of mid-turn scheduling'
  assert.equal(importanceFromText(text), importanceFromText(text))
})

test('long bullets keep head and tail so a trailing reason survives the cap', () => {
  const reason = 'because the session log is the source of truth and must stay authoritative'
  const line = `User: decided to keep the full transcript for scoring ${'x'.repeat(700)} ${reason}`
  const result = deterministicDistill(line)
  assert.match(result.text, /decided to keep the full transcript for scoring/)
  assert.match(result.text, /source of truth/)
  assert.match(result.text, /truncated/, 'a cut is marked rather than silent')
})

test('harness boilerplate never becomes a durable node', () => {
  const boilerplate = [
    'User: Time sampled while preparing turn 122, step 1: 2026-11-29T13:24:20+07:00[Asia/Bangkok]',
    'User: Browser time zone for this request: Asia/Bangkok. Interpret otherwise-unqualified dates.',
    'User: Elapsed since the preceding model-visible message: 2m 43s.',
    'User: This is an automatically generated checkpoint condensing an earlier span of the conversation.',
    'User: The available skill catalog changed. This complete catalog replaces every earlier list.',
    'User: Tiered memory index for session fcd6b677 (producer: lazy-memory).',
  ]
  for (const line of boilerplate) {
    assert.equal(scoreLine(line), 0, `boilerplate should score 0: ${line}`)
  }
  const result = deterministicDistill(boilerplate.join('\n'))
  // The defensive fallback keeps one line when everything is noise; that is
  // acceptable, but it must not be rated as high-value durable memory.
  assert.ok(importanceFromText(result.text) <= 1,
    `boilerplate-only body should stay low, got ${importanceFromText(result.text)}: ${result.text}`)
})

test('synthetic User decided/asked prefix does not inflate importance to 3', () => {
  // The regression: toBullet() rewrites "User: …" to "User decided/asked: …",
  // and importanceFromText re-scored it, so the word "decided" triggered the
  // +6 DECISION bonus and rated pure boilerplate as value 3.
  const boilerplate = '- User decided/asked: Time sampled while preparing turn 122, step 1: 2026-11-29T13:24:20+07:00'
  assert.ok(importanceFromText(boilerplate) <= 1,
    `synthetic prefix must not inflate boilerplate, got ${importanceFromText(boilerplate)}`)
  // A genuine user request still keeps at least the small user weight.
  const realRequest = '- User decided/asked: add maintenance controls to the GUI and make the nodes tab usable'
  assert.ok(importanceFromText(realRequest) >= 1,
    `a real user request should stay findable, got ${importanceFromText(realRequest)}`)
  // A real decision in the body still earns a high bucket.
  const decision = '- User decided/asked: switched the store to SQLite and fixed the inverted flag'
  assert.ok(importanceFromText(decision) >= 2,
    `a real decision should stay high, got ${importanceFromText(decision)}`)
})

test('assistant narration without durable signal is dropped', () => {
  const narration = [
    'Assistant: Here\'s the honest picture after cleanup.',
    'Assistant: That worked. Let me confirm the effect and check that nothing else is noisy.',
    'Assistant: Now the key: importanceFromText and deriveMetadata.',
  ]
  for (const line of narration) {
    assert.equal(scoreLine(line), 0, `narration should score 0: ${line}`)
  }
  // Assistant lines WITH concrete signal still survive.
  const substantive = 'Assistant: fixed the bug in lib/store.js and decided to keep importanceFromText'
  assert.ok(scoreLine(substantive) > 0, 'substantive assistant line should still score')
})

test('isNoiseNode flags only explicit mechanical signatures', () => {
  const noise = {
    title: 'User decided/asked: Time sampled while preparing turn 122',
    abstract: 'User decided/asked: Elapsed since the preceding step context: unavailable',
    body: '- User decided/asked: Time sampled while preparing turn 122, step 1',
  }
  assert.equal(isNoiseNode(noise), true)
  const narration = {
    title: "Here's the honest picture after cleanup",
    abstract: 'That worked. Let me confirm the effect',
    body: "- Here's the honest picture after cleanup.",
  }
  assert.equal(isNoiseNode(narration), true)
  // Generic but legitimate memory has no mechanical signature and stays visible.
  const ordinary = { title: 'title n1', abstract: 'abstract n1', body: '- body of n1' }
  assert.equal(isNoiseNode(ordinary), false)
  // One durable line anywhere keeps the whole node visible.
  const mixed = { ...noise, body: '- decided to switch the store to SQLite' }
  assert.equal(isNoiseNode(mixed), false)
  // Pinned and global nodes are never noise.
  assert.equal(isNoiseNode({ ...noise, pinned: true }), false)
  assert.equal(isNoiseNode({ ...noise, scope: 'permanent' }), false)
})

console.log(`\n${passed} deterministic distillation checks passed`)
