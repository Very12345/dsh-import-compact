/**
 * dsh-import-compact —— 导入会话的上下文预算把关。
 * ============================================================================
 * 导入的会话可能远超模型窗口（Codex 压缩后只留摘要 + 用户原话，而 DSH 格式
 * 要求工具输出挂在表面上）。本插件在**导入之后**把关：
 *
 *   1. 判定：把会话分成三档
 *        ok       —— 未达 DSH 压缩阈值，什么都不做
 *        suggest  —— 达到阈值但未超窗口：提示用户用原生 `/compact`
 *        over     —— 超过模型窗口：提供按钮，由用户决定是否压缩
 *
 *   2. 压缩：**只有用户点了按钮才执行**。从最前面往下压到阈值，压完重新测量，
 *      仍超就再压一次，直到低于阈值。
 *
 * 为什么必须用户点：压缩要调模型写摘要。用户可能不希望某个供应商看到对话内容，
 * 所以插件绝不自动压缩 —— 按钮不点，模型一次都不会被调用。
 *
 * 摘要用**当前会话自己路由的模型**，不会换成别家。
 *
 * 关于压缩实现：直接执行宿主原生的 `/compact` 命令。压缩服务（`ctx.compaction`）
 * 被 `isolate` 在 preset 的 group 内，顶层插件取不到；但命令注册表跨层共享，
 * 所以执行已注册的 `/compact` 才是受支持的入口 —— 范围选择、摘要模型、
 * 事件序列全部由宿主决定。
 * ============================================================================
 */

export const name = 'import-compact'

/**
 * Only the services the plugin cannot work without.
 *
 * `tokenMeter` is resolved lazily through `ctx.get()`: the profile composes it
 * inside a nested scope, so declaring it in `inject` left the plugin stuck in
 * `fiberPhase: pending`. `compaction` is not used at all — compression runs
 * through the shared command registry.
 */
export const inject = ['commands', 'llm', 'sessions', 'webServer', 'agents']

// The host's own defaults, so the threshold matches `/compact`.
const DEFAULT_THRESHOLD_RATIO = 0.8
const DEFAULT_HEADROOM_TOKENS = 65536
const RESERVED_COMPLETION_TOKENS = 32000
const MAX_PASSES = 12

/** Current session's provider/model — also the summarizer, so no other vendor sees it. */
function routedTarget(agent) {
  try {
    const config = agent?.session?.requestHeader?.()?.config
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  } catch { /* fall through */ }
  const options = agent?.options ?? {}
  if (typeof options.provider === 'string' && typeof options.model === 'string') {
    return { provider: options.provider, model: options.model }
  }
  return undefined
}

/** Visible tokens as measured by the host's own meter. */
function visibleTokens(ctx, session) {
  try {
    const meter = ctx.get?.('tokenMeter') ?? ctx.tokenMeter
    if (!meter) return undefined
    const measured = meter.measure(session)
    const total = measured?.totalTokens
    return typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.round(total)) : undefined
  } catch {
    return undefined
  }
}

async function contextWindowOf(ctx, target) {
  if (!target) return undefined
  try {
    const info = await ctx.llm.resolveModelInfo(target.provider, target.model)
    const window = info?.context?.contextWindow
    return typeof window === 'number' && window > 0 ? window : undefined
  } catch {
    return undefined
  }
}

/** compaction-basic's own formula: min(window * ratio, window - reserved - headroom). */
function thresholdOf(contextWindow, headroomTokens = DEFAULT_HEADROOM_TOKENS) {
  const messageBudget = contextWindow - RESERVED_COMPLETION_TOKENS
  if (messageBudget <= 0) return undefined
  const pressureBudget = messageBudget - headroomTokens
  if (pressureBudget <= 0) return undefined
  return Math.floor(Math.min(contextWindow * DEFAULT_THRESHOLD_RATIO, pressureBudget))
}

async function assess(ctx, agent) {
  const session = agent?.session
  if (!session) return { level: 'unknown', reason: 'no session' }

  const target = routedTarget(agent)
  const contextWindow = await contextWindowOf(ctx, target)
  const tokens = visibleTokens(ctx, session)

  if (contextWindow === undefined || tokens === undefined) {
    return { level: 'unknown', reason: '拿不到模型窗口或 token 数', tokens, contextWindow, target }
  }
  const threshold = thresholdOf(contextWindow)
  if (threshold === undefined) {
    return { level: 'unknown', reason: '窗口太小，算不出压缩阈值', tokens, contextWindow, target }
  }

  const level = tokens > contextWindow ? 'over' : tokens >= threshold ? 'suggest' : 'ok'
  return { level, tokens, contextWindow, threshold, target }
}

function describe(verdict) {
  if (verdict.level === 'unknown') return `无法判定：${verdict.reason}`
  const ratio = Math.round((verdict.tokens / verdict.contextWindow) * 100)
  if (verdict.level === 'ok') {
    return `上下文 ${verdict.tokens} tokens（窗口 ${verdict.contextWindow} 的 ${ratio}%），低于压缩阈值 ${verdict.threshold}。`
  }
  if (verdict.level === 'suggest') {
    return `上下文 ${verdict.tokens} tokens 已达压缩阈值 ${verdict.threshold}（窗口 ${verdict.contextWindow} 的 ${ratio}%）。建议执行 /compact。`
  }
  return `上下文 ${verdict.tokens} tokens 超过模型窗口 ${verdict.contextWindow}（${ratio}%），必须压缩后才能继续对话。`
}

// ---------------------------------------------------------------------------
// Compression: run the host's own /compact
// ---------------------------------------------------------------------------

/**
 * One pass of the host's native `/compact`.
 *
 * The compaction SERVICE is isolated inside a preset group, so `ctx.compaction`
 * is not reachable from a top-level plugin. The commands registry is shared
 * across those layers, so running the registered `/compact` command is the
 * supported way in — it uses the host's own span selection, summarizer and
 * durable event sequence.
 *
 * @returns the command result, or `undefined` when `/compact` is unknown.
 */
async function compactOnce(ctx, agent, signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener?.('abort', abort)
  try {
    return await ctx.commands.execute(agent, '/compact', [], controller.signal)
  } finally {
    signal?.removeEventListener?.('abort', abort)
  }
}

// ---------------------------------------------------------------------------
// Pre-shrinking, so the summarizer request itself can fit in the window
// ---------------------------------------------------------------------------

/**
 * Shadow a prefix of the surface WITHOUT calling a model.
 *
 * Why this exists: `/compact` asks the model to summarize everything it shadows,
 * so when a session is 206% of the window the summarization request is itself
 * over the window and the host answers "Compaction could not produce a useful
 * summary". Shadowing is only a projection — the events stay in the log — so a
 * placeholder summary costs nothing and brings the request back under the limit.
 *
 * @returns the number of shadowed nodes, or 0 when nothing could be shadowed.
 */
function shadowPrefix(session, maxChars, reason) {
  const surface = session.surface?.nodes ?? []
  if (surface.length < 3) return 0

  const events = session.eventsSnapshot?.() ?? []
  const bySeq = new Map(events.map((e) => [e.seq, e]))
  // A system/message that opens the surface is protected by the format.
  const headProtected = bySeq.get(surface[0])?.type === 'system/message'
  const firstIdx = headProtected ? 1 : 0
  if (firstIdx >= surface.length - 1) return 0

  const textLength = (event) => {
    if (!event) return 0
    const content = event.type === 'tool/result'
      ? (event.data?.message?.content ?? event.data?.content)
      : event.type === 'user/message' ? event.data?.content : event.data?.message?.content
    if (typeof content === 'string') return content.length
    if (!Array.isArray(content)) return 0
    return content
      .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .join('').length
  }

  // Walk from the end, keeping the newest nodes that fit maxChars; shadow the rest.
  let kept = 0
  let keepFrom = surface.length
  while (keepFrom > firstIdx) {
    const next = textLength(bySeq.get(surface[keepFrom - 1]))
    if (kept + next > maxChars && keepFrom < surface.length) break
    kept += next
    keepFrom -= 1
  }
  if (keepFrom <= firstIdx) return 0

  const seqs = surface.slice(firstIdx, keepFrom)
  const shadowedChars = seqs.reduce((total, seq) => total + textLength(bySeq.get(seq)), 0)
  const compactionId = `import-compact-shrink-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

  const summary = [
    '<compacted-summary>',
    '',
    `较早的 ${seqs.length} 条历史在此处折叠（约 ${shadowedChars} 字符），原始记录仍保存在会话日志中。`,
    reason,
    '',
    '需要这段内容时，请用户指明要回溯的范围。',
    '',
    '</compacted-summary>',
  ].join('\n')

  session.append('compaction/start', { compactionId, turn: null })
  session.append('compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: summary }],
    shadowedRange: { start: seqs[0], end: seqs[seqs.length - 1] },
    shadowedSeqs: seqs,
    shadowedTokenCount: Math.round(shadowedChars / 3.6),
    provider: 'import-compact',
    model: 'shrink',
  })
  session.append('compaction/end', { compactionId, turn: null })
  return seqs.length
}

/**
 * Compress until the session fits: each pass runs the native `/compact`, then
 * re-measures; still over → repeat.
 */
async function compressUntilUnder(ctx, agent, signal) {
  const passes = []
  let previousTokens = null
  let lastPassWasShrink = false
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    signal?.throwIfAborted?.()
    const before = await assess(ctx, agent)
    if (before.level !== 'over' && before.level !== 'suggest') return { done: true, passes, verdict: before }

    // A summarizing pass that frees almost nothing will not free more on the
    // next one, and each one costs a model call. Stop instead of burning tokens.
    // A model-free shrink is exempt: it costs nothing and exists precisely to
    // make the next summarization request fit.
    if (!lastPassWasShrink && previousTokens !== null && typeof before.tokens === 'number') {
      const freed = previousTokens - before.tokens
      if (freed < previousTokens * 0.01) {
        return {
          done: false,
          passes,
          verdict: before,
          reason: `第 ${pass + 1} 轮只释放了 ${freed} tokens（${((freed / previousTokens) * 100).toFixed(1)}%），继续压缩没有意义`,
        }
      }
    }
    previousTokens = typeof before.tokens === 'number' ? before.tokens : null
    lastPassWasShrink = false

    const result = await compactOnce(ctx, agent, signal)
    if (result === undefined) {
      return { done: false, passes, verdict: before, reason: '当前会话没有 /compact 命令' }
    }
    if (result && result.kind === 'error') {
      // The summarization request was itself over the window: shrink the session
      // with a model-free projection first, then let /compact summarize what is
      // left. Nothing is deleted — the events stay in the log.
      const failed = String(result.text ?? '压缩失败')
      if (/could not produce a useful summary/i.test(failed) && typeof before.contextWindow === 'number') {
        const target = Math.floor(before.contextWindow * 0.5)
        const shadowed = shadowPrefix(
          agent.session,
          target,
          '这是为了把会话压回模型窗口而做的先行折叠，尚未生成模型摘要。',
        )
        await ctx.sessions?.flush?.(agent.session)
        if (shadowed > 0) {
          passes.push({ text: `先行折叠 ${shadowed} 条历史（未调用模型）` })
          lastPassWasShrink = true
          continue
        }
      }
      return { done: false, passes, verdict: before, reason: failed }
    }
    // "No compactable history yet." means there is nothing left to fold.
    if (typeof result?.text === 'string' && /No compactable history/i.test(result.text)) {
      return { done: false, passes, verdict: before, reason: '没有可压缩的历史了' }
    }
    passes.push({ text: typeof result?.text === 'string' ? result.text : '' })
  }
  const after = await assess(ctx, agent)
  return { done: after.level === 'ok', passes, verdict: after, reason: `已达 ${MAX_PASSES} 轮上限` }
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { resolve(raw.trim() === '' ? {} : JSON.parse(raw)) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

function sendJson(res, status, value) {
  const text = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

export function apply(ctx) {
  const resolveAgent = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return ctx.agents?.get?.(sessionId)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/import-compact/status',
    handler: async (req, res) => {
      try {
        const body = await readJson(req)
        const agent = resolveAgent(body?.sessionId)
        if (!agent) { sendJson(res, 200, { ok: false, message: '找不到该会话（可能未打开）。' }); return }
        const verdict = await assess(ctx, agent)
        sendJson(res, 200, { ok: true, ...verdict, text: describe(verdict), showButton: verdict.level === 'over' })
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }), 'import-compact: status route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/import-compact/compress',
    handler: async (req, res) => {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, message: '只支持 POST' }); return }
      try {
        const body = await readJson(req)
        const agent = resolveAgent(body?.sessionId)
        if (!agent) { sendJson(res, 200, { ok: false, message: '找不到该会话（可能未打开）。' }); return }
        const outcome = await compressUntilUnder(ctx, agent)
        sendJson(res, 200, {
          ok: outcome.done,
          passes: outcome.passes,
          ...outcome.verdict,
          text: describe(outcome.verdict),
          message: outcome.reason,
          showButton: outcome.verdict.level === 'over',
        })
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }), 'import-compact: compress route')

  ctx.effect(() => ctx.commands.register({
    definitionId: '@very12345/dsh-import-compact',
    name: 'import-compact',
    description: '导入会话上下文超窗时分段压缩（从最前面往下压到阈值，循环到低于阈值）',
    handler: async (invocation) => {
      const outcome = await compressUntilUnder(ctx, invocation.agent, invocation.signal)
      const rounds = outcome.passes.length
      const detail = rounds === 0
        ? '无需压缩'
        : `压缩 ${rounds} 轮，遮蔽 ${outcome.passes.reduce((a, p) => a + p.shadowed, 0)} 条历史`
      return {
        kind: outcome.done ? 'success' : 'error',
        text: `${detail}。${describe(outcome.verdict)}${outcome.reason ? `（${outcome.reason}）` : ''}`,
      }
    },
  }), 'import-compact: command')
}
