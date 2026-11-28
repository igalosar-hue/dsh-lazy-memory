/**
 * Deterministic distillation checks: no LLM, no network, reproducible bullets.
 * Run with: node test/distill-rules.mjs
 */

import assert from 'node:assert/strict'
import { deterministicDistill, scoreLine, importanceFromText, MAX_RESULT_CHARS } from '../lib/distill-rules.js'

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

console.log(`\n${passed} deterministic distillation checks passed`)
