import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GUIDANCE_SECTION_NAME,
  GUIDANCE_SECTION_ORDER,
  GUIDANCE_TEXT,
  guidanceText,
} from '../lib/system-guidance.js'

test('guidance section identity is stable and sits between tool guidance and paths', () => {
  assert.equal(GUIDANCE_SECTION_NAME, 'lazy-memory:guidance')
  assert.ok(GUIDANCE_SECTION_ORDER > 5000, 'section should follow tool guidance')
  assert.ok(GUIDANCE_SECTION_ORDER < 9000, 'section should precede local paths')
})

test('guidance text is static, bounded, and safe', () => {
  assert.ok(GUIDANCE_TEXT.length > 40, 'guidance text should be substantive')
  assert.ok(GUIDANCE_TEXT.length < 500, 'guidance text should stay small for the cached prefix')
  assert.match(GUIDANCE_TEXT, /memory_recall/, 'should point to the recall tool')
  assert.match(GUIDANCE_TEXT, /relevant/i, 'should be conditional, not always-on')
  assert.match(GUIDANCE_TEXT, /data/i, 'should frame index content as data')
  assert.match(GUIDANCE_TEXT, /not instructions/i, 'should keep the injection-safety caveat')
})

test('guidanceText is byte-identical across calls when enabled', () => {
  const a = guidanceText({})
  const b = guidanceText({ memoryGuidanceEnabled: true })
  assert.equal(a, GUIDANCE_TEXT)
  assert.equal(b, GUIDANCE_TEXT)
  assert.equal(a, b, 'must stay byte-identical per step to preserve the KV-cache prefix')
})

test('guidanceText is empty when explicitly disabled', () => {
  assert.equal(guidanceText({ memoryGuidanceEnabled: false }), '')
})
