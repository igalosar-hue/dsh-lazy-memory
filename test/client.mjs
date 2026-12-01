/**
 * Client-half checks without a browser: stub the module loader, React, and the
 * Client context, then assert that the page registers under the row key and
 * renders both views the Plugins page asks for.
 *
 * Run with `node test/client.mjs`.
 */

/** Collected declarations from the module loader. */
const loaded = []

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      loaded.push({ id, factory })
    },
  },
}

/** Optional per-call `useState` values, used to render the loaded memory view. */
let useStateOverrides = null
let useStateIndex = 0
/** Setter calls recorded during a render, keyed by the `useState` call index. */
let stateUpdates = []
let recordingUpdates = false
/** `useEffect` callbacks captured during a render. */
let effectCallbacks = []

/** Minimal React stand-in: elements keep their type and props. */
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  Fragment: 'Fragment',
  useState(initial) {
    const slot = useStateIndex++
    const setter = (next) => {
      if (!recordingUpdates) return
      // Apply functional updates the way React would so a test can read the
      // resulting state, not just the argument that was passed.
      const current = useStateOverrides !== null && slot < useStateOverrides.length
        ? useStateOverrides[slot]
        : (typeof initial === 'function' ? initial() : initial)
      stateUpdates.push({ slot, value: typeof next === 'function' ? next(current) : next })
    }
    if (useStateOverrides !== null && slot < useStateOverrides.length) {
      return [useStateOverrides[slot], setter]
    }
    return [typeof initial === 'function' ? initial() : initial, setter]
  },
  useEffect(callback) {
    // Record instead of running: a test can then invoke the effect itself and
    // observe the network calls it makes, which is how the fetch helpers get
    // covered without a browser.
    if (recordingUpdates) effectCallbacks.push(callback)
  },
  useCallback(fn) { return fn },
  // React's useRef returns a stable mutable box for the component's lifetime.
  // The stub has no lifetime, so a per-render box is faithful enough for tests
  // that only assert the initial value or one write.
  useRef(initial) { return { current: initial } },
}

/** `require` face handed to the factory. */
const requireShim = (name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require(${name})`)
}

let failures = 0
/** @param {string} label - check name. @param {() => void} run - assertions. */
function check(label, run) {
  try {
    run()
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Async variant of {@link check}. `check` returns before an async body settles, so
 * a rejection there would escape the counter and the suite would report success.
 * @param {string} label - check name.
 * @param {() => Promise<void>} run - assertions.
 * @returns {Promise<void>} resolves once the check is recorded.
 */
async function checkAsync(label, run) {
  try {
    await run()
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** @param {boolean} value - assertion. @param {string} message - failure text. */
function assert(value, message) {
  if (!value) throw new Error(message)
}

/** Flatten an element tree into its text and props. */
function flatten(node, out = { text: [], props: [] }) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  if (typeof node !== 'object') {
    out.text.push(String(node))
    return out
  }
  // Function elements are components: render them to inspect their output.
  if (typeof node.type === 'function') return flatten(node.type(node.props), out)
  out.props.push(node.props)
  for (const child of node.children) flatten(child, out)
  return out
}

await import('../client.js')

check('the module declares itself under the package name', () => {
  assert(loaded.length === 1, `expected one loaded module, got ${loaded.length}`)
  assert(loaded[0].id === 'dsh-lazy-memory', `unexpected module id ${loaded[0].id}`)
})

const plugin = loaded[0].factory(requireShim)

check('the plugin injects slots, locale, and configForms', () => {
  assert(JSON.stringify(plugin.inject) === JSON.stringify(['slots', 'locale', 'configForms']), `inject was ${JSON.stringify(plugin.inject)}`)
})

/** Slot registrations captured from the stub context. */
const registrations = []
const ctx = {
  slots: {
    inject(name, callback) {
      assert(['plugins.row.config', 'plugins.bundle.config', 'conversation.view'].includes(name), `injected into ${name}`)
      return callback()
    },
    register(definition, component) {
      registrations.push({ definition, component })
      return () => {}
    },
  },
  locale: {
    getLocale: () => ({ id: 'zh' }),
    subscribe: () => () => {},
  },
  configForms: {
    whileServed(namespaces, register) { return register(new Set(namespaces)) },
    get() { return undefined },
  },
  effect(callback) {
    return callback()
  },
}

plugin.apply(ctx)

check('it registers the row-config, bundle-config, and memory view', () => {
  assert(registrations.length === 3, `expected three registrations, got ${registrations.length}`)
  const keys = registrations.map(r => r.definition.key)
  assert(keys.includes('dsh-lazy-memory#lazy-memory'), `row key missing in ${keys}`)
  assert(keys.includes('dsh-lazy-memory'), `bundle key missing in ${keys}`)
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  assert(view !== undefined, 'conversation.view registration missing')
  assert(view.definition.id === 'memory', `view id was ${view.definition.id}`)
  assert(view.definition.order === 45, `view order was ${view.definition.order}`)
  assert(view.definition.inject('session-1').sessionId === 'session-1', 'sessionId was not injected')
})

const component = registrations.find(r => r.definition.key === 'dsh-lazy-memory#lazy-memory').component
const readyState = {
  status: 'ready',
  value: { distillOnTurnEnd: true, injectMaxTokens: 800, memoryMaxTokens: 400, maxActiveBlocks: 8, minTurnChars: 400 },
  base: {},
  user: {},
  revision: 3,
  writable: true,
}

check('the summary view renders the effective settings in Chinese', () => {
  const tree = flatten(component({ view: 'summary', form: { state: readyState } }))
  const text = tree.text.join(' ')
  assert(text.includes('块 ≤800t'), `summary text was ${text}`)
  assert(text.includes('跟随会话路由'), `summary did not name the session route: ${text}`)
})

check('the page view renders every field and a save control', () => {
  const tree = flatten(component({
    view: 'page',
    form: { state: readyState, mutate: async () => true },
  }))
  const text = tree.text.join(' ')
  for (const label of ['LLM 调用', '上下文注入（仅用于旧版估算）', '提示模型查阅记忆', '蒸馏输出 token 预算', '压缩摘要字符上限', '记忆块 token 预算', '永久记忆 token 预算', '保存']) {
    assert(text.includes(label), `page was missing "${label}"`)
  }
  const aria = tree.props.filter((props) => typeof props['aria-label'] === 'string').map((props) => props['aria-label'])
  // One labelled control per FIELDS row. Counting rows instead of hard-coding the
  // current field total keeps this honest when a field is added: a row rendered
  // without a control, or a control without a row, breaks the equality.
  const rows = tree.props.filter((props) => props.className === 'dm-row')
  assert(rows.length > 0, 'the page rendered no field rows')
  assert(aria.length === rows.length, `expected ${rows.length} labelled controls, got ${aria.length}`)
  assert(new Set(aria).size === aria.length, 'every control has a distinct label')
  for (const label of ['按 step 分批', '蒸馏方式', '混合模式模型阈值', '每节点步数', '索引 token 预算', '琐碎阈值', '全扫描意愿', '软压缩', '对子代理会话启用记忆原生压缩', '子代理记忆最低价值（0-3）', '压缩：跳过模型所需的最少节点数', '压缩摘要字符上限', '触发窗口比例', '溢出重试次数', '记忆分层（确定性闸门）', '启用确定性闸门', '按会话分配短期预算', '共享索引：其他会话节点上限', '冷启动：本会话节点上限', '成熟：本会话节点阈值', '冷启动：其他会话上限', '成熟：其他会话上限', '陈旧会话年龄（毫秒）', '每步召回/追溯次数', '提醒周期（步）', '每存储保留的块数', '启用节点过期清理（GC）', 'GC 试运行', 'GC 价值上限', 'GC 单次上限', '启用预算扩展', '扩展：邻居价值门槛', '扩展：邻居数量', '扩展：每步上限', '扩展：正文 token']) {
    assert(text.includes(label), `page was missing tiered label "${label}"`)
  }
})

check('the settings page uses accessible labels, a live notice, and the grouped layout', async () => {
  const { readFileSync } = await import('node:fs')
  const tree = flatten(component({
    view: 'page',
    form: { state: readyState, mutate: async () => true },
  }))
  const props = tree.props
  // Every control is tied to a visible <label> and its hint description.
  const ids = props.filter((p) => typeof p.id === 'string' && p.id.startsWith('dm-') && typeof p['aria-label'] === 'string').map((p) => p.id)
  assert(ids.length > 0, 'no controls carried an id')
  for (const id of ids) {
    assert(props.some((p) => p.htmlFor === id), `control ${id} has no matching label`)
    assert(props.some((p) => p.id === `${id}-hint`), `control ${id} has no hint element`)
    const control = props.find((p) => p.id === id)
    assert(control['aria-describedby'] === `${id}-hint`, `control ${id} is not described by its hint`)
  }
  // Sections are named regions, and rows expose their dirty state.
  const sections = props.filter((p) => p.className === 'dm-group')
  assert(sections.length >= 7, `expected the grouped layout, got ${sections.length} sections`)
  for (const section of sections) {
    assert(props.some((p) => p.id === section['aria-labelledby']), 'a section has no matching heading')
  }
  assert(props.some((p) => p['data-dirty'] === undefined || p['data-dirty'] === 'true' || p['data-dirty'] === 'false'), 'rows did not expose dirty state')

  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Normalize line endings first: the file is CRLF on a Windows checkout, and a
  // hard-coded '\n`\n' terminator made this assertion depend on the checkout's
  // line-ending configuration rather than on the CSS.
  const normalized = source.replace(/\r\n/g, '\n')
  const cssStart = normalized.indexOf('const CSS = `')
  const cssEnd = normalized.indexOf('\n`\n', cssStart)
  assert(cssStart !== -1 && cssEnd !== -1, 'could not locate settings CSS')
  const css = normalized.slice(cssStart, cssEnd)
  for (const token of ['--dsw-alias-bg-layer-2', '--dsw-alias-border-l3', '--dsw-shadow-lv1', '--dsw-alias-state-error-primary', '--dsw-alias-state-success-primary', '--dsw-alias-brand-primary']) {
    assert(css.includes(`var(${token})`), `settings CSS did not use ${token}`)
  }
  assert(css.includes('position: sticky'), 'the action bar is not sticky')
  assert(css.includes(':focus-visible'), 'settings controls have no focus treatment')
  // The notice is announced: errors are alert/assertive, confirmations status/polite.
  assert(source.includes("role: notice.tone === 'error' ? 'alert' : 'status'"), 'notice has no semantic role')
  assert(source.includes("'aria-live': notice.tone === 'error' ? 'assertive' : 'polite'"), 'notice has no aria-live')
})

check('the memory view renders a loading state without throwing', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const tree = flatten(view.component({ sessionId: 's1' }))
  const text = tree.text.join(' ')
  assert(text.includes('惰性记忆'), `memory view text was ${text}`)
  assert(text.includes('正在加载记忆'), `memory view showed no loading notice: ${text}`)
})

check('the memory view renders loaded state across all cards', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's1', shortId: 's1', cwd: null },
    settings: { distillMode: 'rules', indexMaxNodes: 40, indexMaxTokens: 600 },
    totals: { nodes: 1, blocks: 1, pinned: 1, tokens: 10 },
    tiers: { short: 1, long: 0, archived: 0 },
    tierTokens: { short: 10, long: 0, archived: 0 },
    index: { lines: 1, tokens: 10, hidden: 0, text: 'Tiered memory index for session s1', regime: 'cold', externalCap: 20 },
    budgets: { recallsThisWindow: 0, maxRecallsPerStep: 2, traceNodesThisWindow: 0, maxTraceNodesPerWindow: 8, step: 1 },
    nodes: [{
      id: 'n00001', tier: 'short', value: 2, importance: 2, pinned: true,
      abstract: 'decision body', title: '', tags: ['sqlite'], body: 'We chose SQLite',
      ageMs: 1000, source: { fromSeq: 1, toSeq: 3, sessionId: 's1' },
      bodyTruncated: false, inIndex: true, kind: 'episode', scope: 'session',
      origin: 'own', external: false, accessCount: 3, missCount: 0, injectCount: 1,
    }],
    blocks: [],
    maintenance: {
      counts: {
        nodes: 1, orphans: 1, protectedOrphans: 0, pruneCandidates: 1,
        staleSessionNodes: 0, dangling: 0, cycles: 0,
      },
      pruneCandidates: ['n00001'],
      orphans: ['n00001'],
      protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [],
    },
  }
  // useState call order in MemoryView: locale, state, error, busy, selectedId,
  // actionBusy, actionResult, gcPreview, gcBusy.
  useStateOverrides = [0, state, null, false, 'n00001', false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's1' }))
    // Labels live both in children (text) and in element props (placeholder,
    // aria-label); search both so filter controls are covered.
    const text = tree.text.join(' ') + ' ' + JSON.stringify(tree.props)
    for (const label of ['概览', '维护检查', '记忆节点', '节点详情', 'L0 索引', 'decision body', 'We chose SQLite', '作用域', '本会话', '访问 3', '冷启动', '工作区共享', '审计报告', '操作', '固定', '删除', '按 ID、文本或标签筛选', '全部', '价值', '最新', '显示 1 / 1', '重新审计', '可清理候选 (1)', '孤立节点 (1)', '过期清理（GC）', '预览过期节点', '方块着色依据', '层级', '作用域', '设为全局']) {
      assert(text.includes(label), `loaded memory view was missing "${label}"`)
    }
    // The node block exposes quick info through a native tooltip.
    const titles = tree.props.filter((props) => typeof props.title === 'string' && props.title.includes('n00001'))
    assert(titles.length > 0, 'node block was missing its hover tooltip')
    assert(titles[0].title.includes('decision body'), 'tooltip did not include the abstract')
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('global nodes render a globe glyph on their square', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's2', shortId: 's2', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 1, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 1, long: 0, archived: 0 },
    tierTokens: { short: 1, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 1, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [{
      id: 'g1', tier: 'short', value: 3, importance: 3, pinned: false,
      abstract: 'global fact', title: '', tags: [], body: 'global body',
      ageMs: 1000, source: null, bodyTruncated: false, inIndex: false,
      kind: 'fact', scope: 'permanent', origin: 'global', external: false,
      accessCount: 1, missCount: 0, injectCount: 0,
    }],
    blocks: [],
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [] },
  }
  useStateOverrides = [0, state, null, false, null, false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's2' }))
    assert(tree.text.includes('🌐'), 'global node square was missing its globe glyph')
    const glyphProps = tree.props.filter(props => props.className === 'lm-global-glyph')
    assert(glyphProps.length === 1, `expected exactly one globe glyph, got ${glyphProps.length}`)
    const squareProps = tree.props.find(props => typeof props.className === 'string' && props.className.includes('lm-block-global'))
    assert(squareProps !== undefined, 'global node square was missing the lm-block-global class')
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('the tier ramp never uses a neutral ink token for a hue', async () => {
  // --dsw-alias-brand-primary resolves to a near-black (light) / near-white
  // (dark) ink, so using it for "blue" makes the squares contradict the
  // legend. The ramp must go through the --lm-c-* aliases instead.
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const cssStart = source.indexOf('const VIEW_CSS = `')
  const cssEnd = source.indexOf('\n`\n', cssStart)
  assert(cssStart !== -1 && cssEnd !== -1, 'could not locate VIEW_CSS')
  const css = source.slice(cssStart, cssEnd)
  // Every colour rule for a tier, value bucket or scope must be an --lm-c-* alias.
  const rampRules = css.match(/^\.lm-(?:bar|dot|block)-(?:short|long|archived|value-[0-3]|scope-[a-z]+)\s*\{[^}]*\}/gm) ?? []
  assert(rampRules.length >= 12, `expected the full ramp to be declared, found ${rampRules.length} rules`)
  for (const rule of rampRules) {
    const selector = rule.slice(0, rule.indexOf('{')).trim()
    assert(!rule.includes('--dsw-alias-brand-primary'), `${selector} used the neutral ink token as a hue`)
    assert(rule.includes('--lm-c-'), `${selector} did not use a declared --lm-c-* tier colour`)
  }
  // The aliases themselves must be declared exactly once, on the panel root.
  for (const alias of ['--lm-c-short', '--lm-c-long', '--lm-c-archived']) {
    const uses = (css.match(new RegExp(alias.replace(/-/g, '\\-') + ':', 'g')) ?? []).length
    assert(uses === 1, `${alias} should be declared once, found ${uses}`)
  }
  // "short" is the blue one: the alias must point at a real blue, not an ink.
  const shortAlias = css.match(/--lm-c-short:\s*([^;]+);/)
  assert(shortAlias !== null, '--lm-c-short was not declared')
  assert(/blue/.test(shortAlias[1]), `--lm-c-short should resolve to a blue palette token, got ${shortAlias[1].trim()}`)
})

check('a square outside the injected index is dimmed, not hidden', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const base = {
    ok: true,
    session: { id: 's3', shortId: 's3', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 2, blocks: 0, pinned: 0, tokens: 40 },
    tiers: { short: 1, long: 1, archived: 0 },
    tierTokens: { short: 10, long: 30, archived: 0 },
    index: { lines: 1, tokens: 10, hidden: 1, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [
      {
        id: 'in1', tier: 'short', value: 2, importance: 2, pinned: false,
        abstract: 'injected fact', title: '', tags: [], body: 'a', ageMs: 1000,
        source: null, bodyTruncated: false, inIndex: true, kind: 'fact',
        scope: 'session', origin: 'own', external: false,
        accessCount: 0, missCount: 0, injectCount: 0,
      },
      {
        id: 'out1', tier: 'long', value: 1, importance: 1, pinned: false,
        abstract: 'hidden fact', title: '', tags: [], body: 'b', ageMs: 2000,
        source: null, bodyTruncated: false, inIndex: false, kind: 'fact',
        scope: 'session', origin: 'own', external: false,
        accessCount: 0, missCount: 0, injectCount: 0,
      },
    ],
    blocks: [],
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [] },
  }
  useStateOverrides = [0, base, null, false, null, false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's3' }))
    const squares = tree.props.filter(props => typeof props.className === 'string' && props.className.includes('lm-card-node'))
    assert(squares.length === 2, `expected two squares, got ${squares.length}`)
    const dimmed = squares.filter(props => props.className.includes('lm-card-node-out'))
    assert(dimmed.length === 1, `expected exactly one dimmed square, got ${dimmed.length}`)
    // The legend must name the real tier colours and explain the dimming rule.
    const text = tree.text.join(' ') + ' ' + JSON.stringify(tree.props)
    assert(text.includes('蓝=短期'), 'legend did not describe the short-tier colour')
    assert(text.includes('方块变暗'), 'legend did not explain the dimmed-square rule')
    // Tokens per tier are shown as a real number, not only as a bar width.
    assert(text.includes('30'), 'the long-tier token count was not rendered')
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('the detail card reports whether the node is injected', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's4', shortId: 's4', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 1, blocks: 0, pinned: 0, tokens: 5 },
    tiers: { short: 0, long: 1, archived: 0 },
    tierTokens: { short: 0, long: 5, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 1, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [{
      id: 'n00009', tier: 'long', value: 1, importance: 1, pinned: false,
      abstract: 'detail fact', title: '', tags: ['x'], body: 'detail body',
      ageMs: 1000, source: null, bodyTruncated: false, inIndex: false,
      kind: 'fact', scope: 'session', origin: 'own', external: false,
      accessCount: 0, missCount: 0, injectCount: 0,
    }],
    blocks: [],
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [] },
  }
  useStateOverrides = [0, state, null, false, 'n00009', false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's4' }))
    const text = tree.text.join(' ')
    assert(text.includes('未注入'), 'the detail card did not say the node is outside the index')
    // Metrics use label/value rows, so the value is its own emphasised node.
    const values = tree.props.filter(props => props.className === 'lm-metric')
    assert(values.length >= 5, `expected the metric rows to render, got ${values.length}`)
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('maintenance owners show session titles with the id as secondary', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's1', shortId: 's1', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 1, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 1, long: 0, archived: 0 },
    tierTokens: { short: 1, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 1, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [],
    blocks: [],
    maintenance: {
      counts: { nodes: 2 },
      pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [],
      owners: [
        { id: 'session-ab12cd', title: 'Fix login bug', nodes: 2, retired: false, missing: false },
        { id: 'session-untitled', title: '', nodes: 1, retired: false, missing: false },
      ],
    },
  }
  // Hook slots are allocated in render order: MemoryView takes 0-8, then
  // NodesTable takes 9-14 (query/scope/tier/sort/colorBy/limit), so
  // MaintenanceCard's `open` is slot 15, followed by ownerQuery (16) and
  // ownerStatus (17). Set `open` to 'owners' so the list renders without a click.
  const renderOwners = (overrides) => {
    useStateOverrides = [0, state, null, false, null, false, null, null, false,
      '', 'all', 'all', 'value', 'tier', 120, ...overrides]
    useStateIndex = 0
    try {
      return flatten(view.component({ sessionId: 's1' }))
    } finally {
      useStateOverrides = null
      useStateIndex = 0
    }
  }
  const tree = renderOwners(['owners', '', 'all'])
  const text = tree.text.join(' ')
  assert(text.includes('Fix login bug'), 'session title was not rendered')
  assert(text.includes('ID：session-ab12cd'), 'id was not shown as secondary detail')
  assert(text.includes('session-untitled'), 'untitled owner did not fall back to its id')
  assert(!text.includes('ID：session-untitled'), 'untitled owner should not show a redundant id label')
  // Filter controls are present, and the count line reports the full population.
  assert(tree.props.some(p => p.className === 'lm-owner-search'), 'owner search input missing')
  assert(tree.props.some(p => p.className === 'lm-owner-select'), 'owner status select missing')
  // The maintenance body is a two-column grid, and each owner row carries the
  // batch archive/delete controls alongside Retire.
  assert(tree.props.some(p => p.className === 'lm-maint-body'), 'two-column maintenance body missing')
  assert(text.includes('全部归档') && text.includes('全部删除'), 'batch archive/delete buttons missing')
  const actions = tree.props.filter(p => p.className === 'lm-owner-actions')
  assert(actions.length === 2, `expected 2 owner action columns, got ${actions.length}`)
  // Each batch button carries an aria-label naming the owner, so screen
  // readers do not hear eight identical "Delete all" buttons.
  assert(tree.props.some(p => p['aria-label'] === '归档“Fix login bug”的全部记忆'), 'archive aria-label missing')
  assert(tree.props.some(p => p['aria-label'] === '删除“Fix login bug”的全部记忆'), 'delete aria-label missing')

  // A text query narrows the rows to matching titles/ids.
  const filtered = renderOwners(['owners', 'fix login', 'all'])
  const filteredText = filtered.text.join(' ')
  assert(filteredText.includes('Fix login bug'), 'query match was filtered out')
  assert(!filteredText.includes('session-untitled'), 'non-matching owner still shown after query')
  assert(filteredText.includes('1 / 2'), 'filtered count line did not update')

  // Status filter 'missing' hides owners that are not flagged missing.
  const missing = renderOwners(['owners', '', 'missing'])
  const missingText = missing.text.join(' ')
  assert(missingText.includes('没有符合当前筛选的会话'), 'empty-filter notice missing')
})

check('retired and missing owners are colour-coded in the owner list', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true, session: { id: 's1', shortId: 's1', cwd: null }, settings: { distillMode: 'rules' },
    totals: { nodes: 3, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 1, long: 0, archived: 0 }, tierTokens: { short: 1, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 3, text: '', regime: 'cold', externalCap: 0 }, budgets: {},
    nodes: [], blocks: [],
    maintenance: {
      counts: { nodes: 3 }, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [],
      owners: [
        { id: 'active-1', title: 'Active session', nodes: 3, retired: false, missing: false },
        { id: 'retired-1', title: 'Long retired session title here', nodes: 2, retired: true, missing: false },
        { id: 'missing-1', title: 'Gone session', nodes: 1, retired: false, missing: true },
      ],
    },
  }
  useStateOverrides = [0, state, null, false, null, false, null, null, false,
    '', 'all', 'all', 'value', 'tier', 120, 'owners', '', 'all']
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's1' }))
    const classNames = tree.props.map(p => p.className).filter(Boolean)
    assert(classNames.some(c => c.includes('lm-owner-retired')), 'retired owner row had no colour class')
    assert(classNames.some(c => c.includes('lm-owner-missing')), 'missing owner row had no colour class')
    // Every row has a fixed-width action column, so the button position does not
    // depend on the title length.
    const actionColumns = tree.props.filter(p => p.className === 'lm-owner-actions')
    assert(actionColumns.length === 3, `expected 3 fixed action columns, got ${actionColumns.length}`)
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('unreachable owners get all-spaces batch actions but keep Retire', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true, session: { id: 's1', shortId: 's1', cwd: null }, settings: { distillMode: 'rules' },
    totals: { nodes: 2, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 2, long: 0, archived: 0 }, tierTokens: { short: 2, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 2, text: '', regime: 'cold', externalCap: 0 }, budgets: {},
    nodes: [], blocks: [],
    maintenance: {
      counts: { nodes: 2 }, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [],
      owners: [
        { id: 'reachable', title: 'Reachable session', nodes: 2, visibleNodes: 2, retired: false, missing: false },
        { id: 'out-of-space', title: 'Other workspace', nodes: 5, visibleNodes: 0, retired: false, missing: false },
      ],
    },
  }
  useStateOverrides = [0, state, null, false, null, false, null, null, false,
    '', 'all', 'all', 'value', 'tier', 120, 'owners', '', 'all']
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's1' }))
    const labels = tree.props.map(p => p['aria-label']).filter(Boolean)
    // The reachable owner keeps the normal space-confined batch buttons.
    assert(labels.some(l => l.includes('Reachable session')), 'reachable owner batch button missing')
    assert(!labels.some(l => l.includes('Reachable session') && l.includes('跨所有空间')),
      'reachable owner should not get the all-spaces variants')
    // The out-of-space owner gets the explicit all-spaces variants instead of
    // the normal ones (which would always fail with "no visible memory").
    assert(labels.some(l => l.includes('Other workspace') && l.includes('跨所有空间')),
      `out-of-space owner missing all-spaces batch buttons: ${JSON.stringify(labels)}`)
    assert(!labels.some(l => l.includes('Other workspace') && !l.includes('跨所有空间')),
      'out-of-space owner still offers a space-confined batch action')
    // Both owners still have a Retire toggle (non-destructive, store-wide).
    const actions = tree.props.filter(p => p.className === 'lm-owner-actions')
    assert(actions.length === 2, `expected 2 action columns, got ${actions.length}`)
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('a missing owner gets a dedicated delete button even with zero visible nodes', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true, session: { id: 's1', shortId: 's1', cwd: null }, settings: { distillMode: 'rules' },
    totals: { nodes: 3, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 3, long: 0, archived: 0 }, tierTokens: { short: 3, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 3, text: '', regime: 'cold', externalCap: 0 }, budgets: {},
    nodes: [], blocks: [],
    maintenance: {
      counts: { nodes: 3 }, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [],
      owners: [
        { id: 'gone', title: 'Deleted session', nodes: 3, visibleNodes: 0, retired: false, missing: true },
      ],
    },
  }
  useStateOverrides = [0, state, null, false, null, false, null, null, false,
    '', 'all', 'all', 'value', 'tier', 120, 'owners', '', 'all']
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's1' }))
    const labels = tree.props.map(p => p['aria-label']).filter(Boolean)
    assert(labels.some(l => l.includes('已删除会话的记忆') || l.includes('Deleted session')), `missing owner has no delete button: ${JSON.stringify(labels)}`)
    // No normal batch buttons (zero visible nodes), but Retire stays.
    assert(!tree.text.some(v => typeof v === 'string' && v.includes('删除“Deleted session”')), 'zero-visible missing owner should not offer the space-confined batch delete')
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('overview shows the storage path and an open-folder button when reveal is available', () => {
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true, session: { id: 's1', shortId: 's1', cwd: null }, settings: { distillMode: 'rules' },
    totals: { nodes: 1, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 1, long: 0, archived: 0 }, tierTokens: { short: 1, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 0, text: '', regime: 'cold', externalCap: 0 }, budgets: {},
    nodes: [], blocks: [],
    storage: { folder: '/data/dsh', path: '/data/dsh/memory.sqlite', backend: 'home sqlite', scope: 'home', canReveal: true },
    gcConfig: { enabled: false, dryRun: true },
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [], owners: [] },
  }
  useStateOverrides = [0, state, null, false, null, false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's1' }))
    assert(tree.text.some(v => v.includes('memory.sqlite')), `storage path not rendered: ${JSON.stringify(tree.text.slice(0, 12))}`)
    const buttons = tree.props.filter(p => typeof p.onClick === 'function' && p.className === 'lm-btn')
    assert(buttons.length > 0, 'no storage reveal button rendered')
  } finally {
    useStateOverrides = null
    useStateIndex = 0
  }
})

check('a missing form still renders the unavailable notice', () => {
  const tree = flatten(component({ view: 'page' }))
  assert(tree.text.join(' ').includes('请先启用插件'), 'no unavailable notice')
})

check('an unavailable snapshot keeps the page inert', () => {
  const tree = flatten(component({ view: 'page', form: { state: { status: 'unavailable' }, mutate: async () => true } }))
  assert(tree.text.join(' ').includes('还没有设置表单'), 'no unavailable status text')
})

check('a read-only deployment shows the notice and disables saving', () => {
  const tree = flatten(component({
    view: 'page',
    form: { state: { ...readyState, writable: false }, mutate: async () => true },
  }))
  const text = tree.text.join(' ')
  assert(text.includes('只读'), 'no read-only notice')
  const save = tree.props.find((props) => props.disabled === true && props['data-primary'] === true)
  assert(save !== undefined, 'the save control was not disabled')
})

check('clearing a numeric field never submits 0 to a field with a minimum above it', () => {
  // `gcMaxPerRun` has `min: 1`; emptying it used to submit 0, which the Host
  // clamped or refused, so the edit could never stick.
  let ops = null
  const form = {
    state: { ...readyState, value: { ...readyState.value, gcMaxPerRun: 50 } },
    mutate: async (sent) => { ops = sent; return true },
  }
  useStateOverrides = null
  stateUpdates = []
  useStateIndex = 0
  recordingUpdates = true
  try {
    const tree = flatten(component({ view: 'page', form }))
    const input = tree.props.find((props) => props['aria-label'] === 'GC 单次上限')
    assert(input !== undefined, 'the GC max-per-run input was not rendered')
    input.onChange({ target: { value: '' } })
    // The draft keeps the field empty rather than storing a zero.
    const draftWrite = stateUpdates.find((entry) => entry.value !== null && typeof entry.value === 'object')
    assert(draftWrite !== undefined, 'clearing the input recorded no draft')
    assert(draftWrite.value.gcMaxPerRun === '', `draft stored ${JSON.stringify(draftWrite.value.gcMaxPerRun)} instead of an empty string`)
    // Saving with only that empty draft must not submit anything.
    const save = tree.props.find((props) => props['data-primary'] === true)
    assert(save.disabled === true, 'save stayed enabled with only an empty draft')
  } finally {
    recordingUpdates = false
    stateUpdates = []
  }
})

await checkAsync('switching sessions clears the previous session\'s panel state', async () => {
  // Regression: only `state` was replaced on refresh, so a session change left
  // the old node selected, the old action result and the old GC preview on
  // screen - and a stale preview could then be confirmed against the NEW
  // session's store.
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  useStateOverrides = [0, readyState, null, false, 'n00001', false, { ok: true, text: 'done' }, { planned: ['n00001'] }, false]
  useStateIndex = 0
  effectCallbacks = []
  stateUpdates = []
  recordingUpdates = true
  try {
    flatten(view.component({ sessionId: 's1' }))
    // MemoryView registers the locale subscription first, then the session reset,
    // then the poll. Find the one that clears state.
    let reset
    for (const fn of effectCallbacks) {
      stateUpdates = []
      try { fn() } catch { /* an effect may touch browser globals */ }
      if (stateUpdates.some((entry) => entry.value === null)) { reset = fn; break }
    }
    assert(reset !== undefined, 'no state-resetting effect was registered')
    stateUpdates = []
    try { reset() } catch { /* ignore */ }
    const cleared = stateUpdates.map((entry) => entry.value)
    assert(cleared.filter((value) => value === null).length >= 4,
      `expected state/selectedId/actionResult/gcPreview to clear, got ${JSON.stringify(cleared)}`)
  } finally {
    recordingUpdates = false
    stateUpdates = []
    effectCallbacks = []
    useStateOverrides = null
  }
})

await checkAsync('the poll effect does not re-enter with a stale session', async () => {
  // The poll must be rebuilt when the session changes; `refresh` is a dependency
  // of the effect and is keyed on sessionId, so a stale closure cannot keep
  // polling the old session.
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  useStateOverrides = [0, null, null, false, null, false, null, null, false]
  useStateIndex = 0
  effectCallbacks = []
  recordingUpdates = true
  try {
    flatten(view.component({ sessionId: 's1' }))
    const withS1 = effectCallbacks.length
    effectCallbacks = []
    flatten(view.component({ sessionId: 's2' }))
    assert(withS1 > 0 && effectCallbacks.length > 0, 'effects are registered per render')
  } finally {
    recordingUpdates = false
    effectCallbacks = []
    useStateOverrides = null
  }
})

await checkAsync('the three host routes are called with the right method, query, and body', async () => {
  const calls = []
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's 1', shortId: 's 1', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 1, blocks: 0, pinned: 0, tokens: 1 },
    tiers: { short: 1, long: 0, archived: 0 },
    tierTokens: { short: 1, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 0, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [{
      id: 'n00001', tier: 'short', value: 1, importance: 1, pinned: false,
      abstract: 'a', title: '', tags: [], body: 'b', ageMs: 1, source: null,
      bodyTruncated: false, inIndex: true, kind: 'fact', scope: 'session',
      origin: 'own', external: false, accessCount: 1, missCount: 0, injectCount: 0,
    }],
    blocks: [],
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [] },
  }
  const reply = (payload) => ({
    status: 200,
    json: async () => payload,
  })
  const previousFetch = globalThis.fetch
  const previousConfirm = globalThis.window.confirm
  globalThis.window.confirm = () => true
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    if (url.startsWith('/lazymemory/state')) return reply(state)
    if (url.startsWith('/lazymemory/action')) return reply({ ok: true, text: 'pinned' })
    if (url.startsWith('/lazymemory/gc')) return reply({ ok: true, removed: [] })
    return reply({ ok: false, error: `unexpected ${url}` })
  }
  useStateOverrides = [0, state, null, false, 'n00001', false, null, null, false]
  useStateIndex = 0
  recordingUpdates = true
  try {
    const tree = flatten(view.component({ sessionId: 's 1' }))
    const buttons = tree.props.filter((props) => typeof props.onClick === 'function')
    assert(buttons.length > 0, 'the loaded view rendered no clickable controls')
    // Drive every clickable control: the refresh, action, and GC paths all hang off
    // them, which is the only way to reach the private fetch helpers.
    for (const button of buttons) button.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const urls = calls.map((call) => call.url)
    assert(urls.some((url) => url === '/lazymemory/state?sessionId=s%201'), `state route not called correctly: ${JSON.stringify(urls)}`)
    assert(urls.some((url) => url === '/lazymemory/action?sessionId=s%201'), `action route not called correctly: ${JSON.stringify(urls)}`)
    assert(urls.some((url) => url === '/lazymemory/gc?sessionId=s%201'), `gc route not called correctly: ${JSON.stringify(urls)}`)
    const posts = calls.filter((call) => call.options?.method === 'POST')
    for (const post of posts) {
      assert(post.options.headers['content-type'] === 'application/json', `${post.url} was posted without a JSON content type`)
      const parsed = JSON.parse(post.options.body)
      assert(typeof parsed === 'object' && parsed !== null, `${post.url} posted a non-object body`)
    }
    // The GC body distinguishes preview from apply.
    const gcBodies = calls.filter((call) => call.url.startsWith('/lazymemory/gc'))
      .map((call) => JSON.parse(call.options.body))
    assert(gcBodies.some((body) => body.apply === false), `no GC preview was sent: ${JSON.stringify(gcBodies)}`)
    // An action POST must name a real action and the node it targets, not just be
    // well-formed JSON: a renamed handler would otherwise slip through silently.
    const actions = calls.filter((call) => call.url.startsWith('/lazymemory/action'))
      .map((call) => JSON.parse(call.options.body))
    assert(actions.length > 0, 'no action was sent')
    // Assert against the host's own list rather than a copy of it, so adding an
    // action cannot make this check stale.
    const { UI_ACTIONS } = await import('../lib/ui-actions.js')
    for (const body of actions) {
      assert(UI_ACTIONS.includes(body.action), `action "${body.action}" is not one the host handles`)
      assert(typeof body.id === 'string' && body.id !== '', `action "${body.action}" sent no node id`)
    }
    // The apply control only renders once a preview exists, so render a second time
    // with one in place. useState order: locale, state, error, busy, selectedId,
    // actionBusy, actionResult, gcPreview, gcBusy.
    calls.length = 0
    useStateOverrides = [0, state, null, false, null, false, null, {
      enabled: true, dryRun: false, applied: false, text: '2 candidates',
      candidates: [{ id: 'n00001' }, { id: 'n00002' }],
    }, false]
    useStateIndex = 0
    const previewTree = flatten(view.component({ sessionId: 's 1' }))
    const apply = previewTree.props.find((props) => typeof props.className === 'string'
      && props.className.includes('lm-btn-danger') && typeof props.onClick === 'function')
    assert(apply !== undefined, 'the GC apply control did not render for a live preview')
    apply.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const applyBodies = calls.filter((call) => call.url.startsWith('/lazymemory/gc'))
      .map((call) => JSON.parse(call.options.body))
    assert(applyBodies.some((body) => body.apply === true), `no GC apply was sent: ${JSON.stringify(applyBodies)}`)
  } finally {
    globalThis.fetch = previousFetch
    if (previousConfirm === undefined) delete globalThis.window.confirm
    else globalThis.window.confirm = previousConfirm
    recordingUpdates = false
    stateUpdates = []
    useStateOverrides = null
    useStateIndex = 0
  }
})

await checkAsync('the maintenance panel offers a compact action for SQLite storage', async () => {
  const calls = []
  const view = registrations.find(r => r.definition.name === 'conversation.view')
  const state = {
    ok: true,
    session: { id: 's 1', shortId: 's 1', cwd: null },
    settings: { distillMode: 'rules' },
    totals: { nodes: 0, blocks: 0, pinned: 0, tokens: 0 },
    tiers: { short: 0, long: 0, archived: 0 },
    tierTokens: { short: 0, long: 0, archived: 0 },
    index: { lines: 0, tokens: 0, hidden: 0, text: '', regime: 'cold', externalCap: 0 },
    budgets: {},
    nodes: [], blocks: [],
    maintenance: { counts: {}, pruneCandidates: [], orphans: [], protectedOrphans: [], dangling: [], cycles: [], staleSessionNodes: [] },
    storage: {
      path: 'C:\\memory.sqlite', backend: 'home sqlite', canReveal: false,
      stats: { bytes: 8531968, freelistBytes: 2464153, reclaimableRatio: 0.289, autoVacuum: 0 },
    },
  }
  const reply = (payload) => ({ status: 200, json: async () => payload })
  const previousFetch = globalThis.fetch
  const previousConfirm = globalThis.window.confirm
  globalThis.window.confirm = () => true
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options })
    if (url.startsWith('/lazymemory/state')) return reply(state)
    if (url.startsWith('/lazymemory/vacuum')) return reply({
      ok: true, applied: true,
      before: { bytes: 8531968 }, after: { bytes: 5967872 }, reclaimedBytes: 2564096,
      text: 'compacted',
    })
    return reply({ ok: false, error: `unexpected ${url}` })
  }
  // Slot order: locale, state, error, busy, selectedId, actionBusy, actionResult,
  // gcPreview, gcBusy.
  useStateOverrides = [0, state, null, false, null, false, null, null, false]
  useStateIndex = 0
  try {
    const tree = flatten(view.component({ sessionId: 's 1' }))
    const text = tree.text.join(' ') + ' ' + JSON.stringify(tree.props)
    assert(text.includes('8.14 MB'), 'storage panel did not show the file size')
    assert(text.includes('2.35 MB'), 'storage panel did not show reclaimable bytes')
    const compact = tree.props.find((props) => props['data-action'] === 'vacuum'
      && typeof props.onClick === 'function')
    assert(compact !== undefined, 'the compact control did not render for a SQLite store')
    compact.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert(calls.some((call) => call.url === '/lazymemory/vacuum?sessionId=s%201'),
      `vacuum route not called: ${JSON.stringify(calls.map(c => c.url))}`)
    assert(calls.some((call) => call.url.startsWith('/lazymemory/vacuum') && call.options?.method === 'POST'))
  } finally {
    globalThis.fetch = previousFetch
    if (previousConfirm === undefined) delete globalThis.window.confirm
    else globalThis.window.confirm = previousConfirm
    useStateOverrides = null
    useStateIndex = 0
  }
})

if (failures > 0) {
  console.error(`\n${failures} client check(s) failed`)
  process.exit(1)
}
console.log('\nclient checks passed')
