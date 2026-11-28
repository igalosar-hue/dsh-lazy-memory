/**
 * Pure policy tests for delegated (subagent) sessions.
 * Run with: node test/delegation.mjs
 */
import assert from 'node:assert/strict'
import {
  parentSessionOf, isDelegatedAgent, distillationAllowed,
  delegatedValueAllowed, softCompactionAllowed,
} from '../lib/delegation.js'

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

const root = { session: { id: 's-root', meta: {} } }
const child = { session: { id: 's-child', meta: { parentSession: 's-root' } } }

await test('parentSessionOf returns the id only for a real parent string', () => {
  assert.equal(parentSessionOf(child.session), 's-root')
  assert.equal(parentSessionOf(root.session), undefined)
  assert.equal(parentSessionOf({ meta: { parentSession: 7 } }), undefined)
  assert.equal(parentSessionOf(undefined), undefined)
})

await test('isDelegatedAgent follows the session, not the agent object', () => {
  assert.equal(isDelegatedAgent(child), true)
  assert.equal(isDelegatedAgent(root), false)
  assert.equal(isDelegatedAgent({}), false)
})

await test('root sessions always distill regardless of flags', () => {
  assert.equal(distillationAllowed({ session: root.session, distillDelegatedSessions: false }), true)
  assert.equal(distillationAllowed({ session: root.session, distillDelegatedSessions: undefined }), true)
})

await test('delegated distillation is on by default and can be turned off', () => {
  assert.equal(distillationAllowed({ session: child.session, distillDelegatedSessions: true }), true)
  assert.equal(distillationAllowed({ session: child.session, distillDelegatedSessions: false }), false)
  assert.equal(distillationAllowed({ session: child.session, distillDelegatedSessions: undefined }), false)
})

await test('allowDelegated is an explicit escape hatch for manual distill', () => {
  assert.equal(distillationAllowed({ session: child.session, distillDelegatedSessions: false, allowDelegated: true }), true)
  assert.equal(distillationAllowed({ session: child.session, distillDelegatedSessions: true, allowDelegated: false }), true)
})

await test('low-value floor filters only delegated turns', () => {
  assert.equal(delegatedValueAllowed({ session: child.session, importance: 0, minImportance: 1 }), false)
  assert.equal(delegatedValueAllowed({ session: child.session, importance: 1, minImportance: 1 }), true)
  assert.equal(delegatedValueAllowed({ session: child.session, importance: 3, minImportance: 1 }), true)
  // A root turn is never held back by the child floor.
  assert.equal(delegatedValueAllowed({ session: root.session, importance: 0, minImportance: 3 }), true)
  // Missing/non-finite values degrade to 0, so a floor of 0 allows everything.
  assert.equal(delegatedValueAllowed({ session: child.session, importance: undefined, minImportance: 0 }), true)
  assert.equal(delegatedValueAllowed({ session: child.session, importance: 2, minImportance: undefined }), true)
})

await test('soft compaction for children is a separate opt-in', () => {
  assert.equal(softCompactionAllowed({ agent: root, compactDelegatedSessions: false }), true)
  assert.equal(softCompactionAllowed({ agent: root, compactDelegatedSessions: undefined }), true)
  assert.equal(softCompactionAllowed({ agent: child, compactDelegatedSessions: false }), false)
  assert.equal(softCompactionAllowed({ agent: child, compactDelegatedSessions: undefined }), false)
  assert.equal(softCompactionAllowed({ agent: child, compactDelegatedSessions: true }), true)
})

console.log(`\n${passed} delegation checks passed`)
