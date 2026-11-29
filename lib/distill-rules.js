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
const NOISE = /^(sure|ok|okay|thanks|thank you|got it|yes|no|done|hi|hello|let me|i'll|i will|here is|here are|here's|that worked|now the key|the following|now let|next i|first i|finally|in summary|to summarize)[,!.:;'’\s]/i
/**
 * Harness-injected boilerplate that reaches the transcript as `User:` lines but
 * carries no durable user intent. Left unfiltered, these become "User
 * decided/asked" bullets at value 3 and crowd the injected index. Matched on
 * the role-stripped body so the `User:` prefix does not hide them.
 */
const MECHANICAL = /^(time sampled while preparing turn|browser time zone for this request|elapsed since the preceding|this is an automatically generated checkpoint|the available skill catalog changed|tiered memory index for session|current dsh file policy|approval prompts are disabled|you are the root agent|to message other agents)/i
/** Lines that are themselves a bullet from a previous distillation. */
const BULLET = /^[-*]\s+/
/**
 * Synthetic prefix inserted by {@link toBullet}. When re-scoring an already
 * distilled bullet, this must be stripped: it contains the word "decided",
 * which would otherwise trigger the DECISION bonus and inflate boilerplate.
 */
const SYNTHETIC_USER = /^user decided\/asked:\s*/i

/**
 * Whether a stored node's display text is mechanical residue rather than a
 * durable memory. Used by the index builder to keep noise out of the surface
 * index, and exported so a one-time external cleanup can apply the same rule.
 * Pinned nodes are never noise (a deliberate keep always outranks the rule).
 * @param {{title?: string, abstract?: string, body?: string, pinned?: boolean}} node - node.
 * @returns {boolean} true when the node should be hidden from the index.
 */
export function isNoiseNode(node) {
  if (!node || node.pinned === true || node.scope === 'permanent') return false
  const text = `${node.title ?? ''}\n${node.abstract ?? ''}\n${node.body ?? ''}`
  const lines = text.split('\n').map(line => line.trim().replace(BULLET, '')).filter(line => line !== '')
  if (lines.length === 0) return false
  // Only flag a node when EVERY display line matches an explicit mechanical
  // signature. Generic but legitimate memory ("body of n1", "title of x") has
  // no signature and therefore stays visible — scoring it as noise would hide
  // ordinary nodes whose text simply lacks a decision keyword.
  return lines.every(line => {
    const scored = line.replace(SYNTHETIC_USER, '')
    return MECHANICAL.test(scored) || NOISE.test(scored)
  })
}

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
  if (text === '' || NOISE.test(bodyForNoise) || MECHANICAL.test(bodyForNoise)) return 0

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

  const isAssistant = /^Assistant:/.test(text)
  // Assistant narration is prose ABOUT the work, not durable signal. Require a
  // concrete marker (decision/open thread/constraint/path/version) before an
  // assistant line contributes any score; otherwise lines like "Here's the
  // honest picture after cleanup" survive at value 1 and crowd the index.
  if (isAssistant
    && !DECISION.test(text) && !OPEN_THREAD.test(text)
    && !CONSTRAINT.test(text) && !CONCRETE.test(text)) {
    return 0
  }

  let score = 0
  if (DECISION.test(text)) score += SCORE.decision
  if (OPEN_THREAD.test(text)) score += SCORE.openThread
  if (CONSTRAINT.test(text)) score += SCORE.constraint
  if (CONCRETE.test(text)) score += SCORE.concrete
  if (/^User:/.test(text)) score += SCORE.user
  else if (isAssistant) score += SCORE.assistant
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
    // Bullets are already distilled. Strip the synthetic "User decided/asked:"
    // prefix before re-scoring: it contains the word "decided", which would
    // otherwise earn the DECISION bonus and rate a pure system-reminder as a
    // value-3 decision. A real user request keeps a small fixed weight instead.
    const bullet = line.replace(BULLET, '')
    const isUserBullet = SYNTHETIC_USER.test(bullet)
    const scored = bullet.replace(SYNTHETIC_USER, '')
    // Boilerplate stays at 0 even behind a synthetic user prefix; a user line
    // with no durable content otherwise keeps a small fixed weight so a real
    // request is still findable, but can no longer ride the +6 decision bonus.
    if (MECHANICAL.test(scored)) continue
    const raw = scoreLine(scored)
    const score = isUserBullet ? Math.max(raw, SCORE.user) : raw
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
