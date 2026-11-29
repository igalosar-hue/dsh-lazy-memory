/**
 * Deterministic, model-free distillation of a collected transcript.
 *
 * `collectTurn` already hands us structured lines (`User: …`, `Assistant: …`,
 * `Tool(name): …`). This module turns those lines into the same terse bullet
 * list the LLM path used to produce, using only scoring and selection rules:
 * no network, no tokens, fully reproducible.
 *
 * The output format intentionally matches `cleanupDistillation` (`- ` bullets,
 * at most 12 lines, bounded characters) so `deriveMetadata` and the store need
 * no changes. A body produced here carries no provider/model — the node records
 * an empty route, which `resultProvider`/`resultModel` already accept.
 * @module dsh-lazy-memory/lib/distill-rules
 */

import { bound, truncateMiddle } from './util.js'

/** Maximum bullets emitted, matching the LLM path. */
const MAX_BULLETS = 12
/** Maximum characters in the result, matching the LLM path. */
export const MAX_RESULT_CHARS = 4000
/** Maximum characters kept from one selected line. */
const MAX_LINE_CHARS = 400

/** Signal words that mark a decision, change, or established fact. */
const DECISION = /\b(decided|decision|chose|chose to|switched|reverted|fixed|created|deleted|moved|changed|removed|added|implemented|agreed|will use|from now on|keep|drop|set|bumped|resolved|confirmed)\b/i
/** Words that mark an open thread or dependency. */
const OPEN_THREAD = /\b(todo|pending|blocked|waiting|next|need to|should|open thread|unresolved|revisit|not sure|bug|issue|fails?|error|broken|unverified)\b/i
/** Words that mark a durable constraint or preference. */
const CONSTRAINT = /\b(must|never|always|require[sd]?|constraint|do not|don't|only|forbid|prefer|important|note that|rule|cannot|can't|instead of)\b/i
/** Paths, versions, commands, ids — concrete material worth keeping. */
const CONCRETE = /(\b[\w.-]*[/\\][\w./\\-]+\b|\bv?\d+\.\d+(\.\d+)?\b|`[^`]+`|\b[A-Z]{2,}[-_]\d+\b)/
/** Greetings, acknowledgements, and narration that carry no durable fact. */
const NOISE = /^(sure|ok|okay|thanks|thank you|got it|yes|no|done|hi|hello|let me|i'll|i will|here is|here are|the following|now let|next i|first i|finally|in summary|to summarize)[,!.:;\s]/i
/** Lines that are themselves a bullet from a previous distillation. */
const BULLET = /^[-*]\s+/

/** Weight per rule, so selection is stable and explainable. */
const SCORE = {
  decision: 6,
  openThread: 5,
  constraint: 5,
  toolFailure: 4,
  concrete: 3,
  user: 2,
  assistant: 1,
  tool: 0,
}

/**
 * Score one structured transcript line for durability.
 * @param {string} line - a line from `collectTurn` (`User: …` etc.).
 * @returns {number} a non-negative score; higher means more worth keeping.
 */
export function scoreLine(line) {
  if (typeof line !== 'string') return 0
  const text = line.trim()
  const bodyForNoise = text.replace(BULLET, '').replace(/^(User|Assistant|Tool\([^)]*\)):\s*/, '')
  if (text === '' || NOISE.test(bodyForNoise)) return 0

  // Tool results are reports ABOUT the work, not the work itself. They are full
  // of code keywords ("changed", "removed", "error", paths, versions), so the
  // content bonuses above would otherwise rate a grep result higher than a real
  // decision. Score them structurally only: a failed tool is worth remembering
  // (that something broke), a successful tool result is not durable signal.
  // Forms: `Tool(name): …` from collectTurn, `Tool: …` from a re-abstracted
  // body, and `Failed tool …` after toBullet() rewrites a failed-tool line.
  if (/^Tool(?:\(|\s*:)/i.test(text) || /^Failed\s+tool\b/i.test(text)) {
    const failed = /\bfailed\b/i.test(text)
    return failed ? SCORE.toolFailure : 0
  }

  let score = 0
  if (DECISION.test(text)) score += SCORE.decision
  if (OPEN_THREAD.test(text)) score += SCORE.openThread
  if (CONSTRAINT.test(text)) score += SCORE.constraint
  if (CONCRETE.test(text)) score += SCORE.concrete
  if (/^User:/.test(text)) score += SCORE.user
  else if (/^Assistant:/.test(text)) score += SCORE.assistant
  // A very short line is almost always narration, not a durable fact.
  const body = text.replace(/^(User|Assistant):\s*/, '').trim()
  if (body.length < 12) score -= 3
  return Math.max(0, score)
}

/**
 * Normalize a selected transcript line into one output bullet.
 * Keeps the prefix where it carries meaning (`User:` / failed tool) and strips
 * it where it is just narration.
 * @param {string} line - structured transcript line.
 * @returns {string} a `- ` bullet with no newline.
 */
function toBullet(line) {
  let text = line.trim().replace(BULLET, '').replace(/\s+/g, ' ')
  const failedTool = /^Tool\(([^)]*\bfailed\b[^)]*)\):\s*(.*)$/i.exec(text)
  if (failedTool !== null) {
    text = `Failed tool ${failedTool[1]}: ${failedTool[2]}`
  } else {
    text = text
      .replace(/^Assistant:\s*/i, '')
      .replace(/^User:\s*/i, 'User decided/asked: ')
  }
  // Keep head AND tail: a line that opens with a decision but explains its
  // reason at the end must not lose that reason to a plain head-only cut.
  if (text.length > MAX_LINE_CHARS) text = truncateMiddle(text, MAX_LINE_CHARS)
  return `- ${text}`
}

/**
 * Near-duplicate key: lowercase, strip punctuation and the role prefix. This
 * prevents "decided X" from appearing once as a user line and again as an
 * assistant restatement.
 * @param {string} bullet - a `- ` bullet.
 * @returns {string} comparison key.
 */
function dedupeKey(bullet) {
  return bullet.toLowerCase()
    .replace(/^-\s*/, '')
    .replace(/^user decided\/asked:\s*/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Distill a transcript without any model call.
 *
 * @param {string} transcript - bounded text from `collectTurn`.
 * @param {{minChars?: number, maxChars?: number}} [config] - optional bounds.
 * @returns {{text: string, kept: number, scanned: number, provider: string, model: string}}
 *   the bullet list and diagnostics; `provider`/`model` are always empty.
 */
export function deterministicDistill(transcript, config = {}) {
  if (typeof transcript !== 'string' || transcript.trim() === '') {
    return { text: '', kept: 0, scanned: 0, provider: '', model: '' }
  }
  const lines = transcript.split('\n').map(line => line.trim()).filter(line => line !== '')
  const maxChars = Number.isFinite(config.maxChars) ? config.maxChars : MAX_RESULT_CHARS
  const ranked = lines
    .map((line, index) => ({ line, index, score: scoreLine(line) }))
    .filter(entry => entry.score > 0)
    // Stable order: higher score first, then original position for ties. This
    // makes the result reproducible and keeps a decision ahead of narration.
    .sort((a, b) => b.score - a.score || a.index - b.index)

  const seen = new Set()
  const chosen = []
  for (const entry of ranked) {
    const bullet = toBullet(entry.line)
    const key = dedupeKey(bullet)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    chosen.push({ bullet, key, index: entry.index })
    if (chosen.length >= MAX_BULLETS) break
  }
  // Defensive fallback: a long turn made entirely of noise still deserves one
  // memory line. Keep the first substantive-looking original verbatim.
  if (chosen.length === 0) {
    const first = lines.find(line => !NOISE.test(line.replace(BULLET, ''))) ?? lines[0]
    chosen.push({ bullet: toBullet(first), index: 0 })
  }
  // Present kept bullets in transcript order so the node reads chronologically.
  chosen.sort((a, b) => a.index - b.index)
  const bullets = chosen.map(entry => entry.bullet)
  const text = bound(bullets.join('\n'), maxChars)
  return { text, kept: bullets.length, scanned: lines.length, provider: '', model: '' }
}

/** Score thresholds at which a distilled body earns a higher importance bucket. */
const IMPORTANCE_AT = Object.freeze({ one: 2, two: 6, three: 10 })

/**
 * Derive an importance bucket from distilled text, deterministically.
 *
 * Every distilled node used to be stored with `importance: 0`, which made the
 * whole tiered design collapse into recency ranking: `effectiveImportance` takes
 * the max of the stored bucket and the mechanical floor, and the floor alone
 * contributes at most the recency point for a freshly written node. A decision
 * node and a narration node therefore scored identically.
 *
 * This reuses the same rule weights that selected the material, so the bucket
 * reflects how much durable signal survived distillation: a body whose best
 * line is a decision plus a constraint outranks one that merely mentions a path.
 *
 * @param {string} text - distilled body (bullets) or any bounded transcript.
 * @returns {number} integer bucket 0..3.
 */
export function importanceFromText(text) {
  if (typeof text !== 'string' || text.trim() === '') return 0
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  if (lines.length === 0) return 0
  let best = 0
  let strong = 0
  for (const line of lines) {
    // Bullets are already distilled; score them as the line they represent.
    const score = scoreLine(line.replace(BULLET, ''))
    if (score > best) best = score
    if (score >= IMPORTANCE_AT.two) strong += 1
  }
  // A body that keeps several strong lines is worth more than one lucky line.
  const total = best + Math.min(2, Math.max(0, strong - 1))
  if (total >= IMPORTANCE_AT.three) return 3
  if (total >= IMPORTANCE_AT.two) return 2
  if (total >= IMPORTANCE_AT.one) return 1
  return 0
}
