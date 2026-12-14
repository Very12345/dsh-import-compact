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

/**
 * The checkpoint frame the host wraps a summary in.
 *
 * Copied verbatim from compaction-basic so a resumed model reads the same
 * framing it would get from the host's own compaction.
 */
const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow.'
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Current session's provider/model — also the summarizer, so no other vendor sees it. */
function routedTarget(agent) {
  try {
    // AgentModel.current() covers a restored session before its first turn:
    // it reads the durable model/selection, then the live route fallback from
    // Agent.options. A freshly imported conversation has no request/header yet,
    // so relying on requestHeader() alone made the initial status "unknown".
    const selected = agent?.model?.current?.()
    if (typeof selected?.provider === 'string' && typeof selected?.model === 'string') {
      return { provider: selected.provider, model: selected.model }
    }
  } catch { /* fall through */ }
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
// Segmented compression
// ---------------------------------------------------------------------------
//
// The host's /compact summarizes EVERYTHING it shadows in one request. When a
// session sits at 206% of the window, that request is itself over the limit, so
// the host answers "Compaction could not produce a useful summary" and nothing
// shrinks. Compression therefore runs in segments: each pass takes the oldest
// span that still fits inside the window, summarizes just that span, shadows it,
// then re-measures and repeats. Every request stays under the limit and the
// session converges without ever asking the model to swallow the whole history.

/**
 * Every event in the session log.
 *
 * The public API is `snapshotEvents()`; `eventsSnapshot` is an internal cache
 * field, so calling it as a function yielded an empty list and made every node
 * price as zero characters.
 */
function sessionEvents(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  } catch { /* fall through to the deprecated accessors */ }
  try {
    if (Array.isArray(session?.eventsSnapshot)) return session.eventsSnapshot
  } catch { /* nothing else to try */ }
  return []
}

/** Text of one surface event. */
function textOfEvent(event) {
  if (!event) return ''
  const content = event.type === 'tool/result'
    ? (event.data?.message?.content ?? event.data?.content)
    : event.type === 'user/message' ? event.data?.content : event.data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/** Tool-call ids a node advertises or settles, so a span never splits a pair. */
function callIdsOf(event) {
  if (event?.type === 'assistant/message') {
    const ids = new Set()
    for (const block of event.data?.message?.content ?? []) {
      if (block?.type === 'tool-call' && typeof block.id === 'string') ids.add(block.id)
    }
    return ids
  }
  if (event?.type === 'tool/result') {
    const id = event.data?.message?.toolCallId
    return typeof id === 'string' ? new Set([id]) : new Set()
  }
  return new Set()
}

/**
 * Pick the oldest span to compress: start at the first shadowable node and grow
 * until one more node would exceed the per-segment budget, then walk back so the
 * span never ends between a tool call and its result.
 *
 * @returns `{ start, end, seqs }`, or `null` when nothing can be taken.
 */
function selectSegment(session, budgetChars) {
  const surface = session.surface?.nodes ?? []
  if (surface.length < 2) return null

  const bySeq = new Map(sessionEvents(session).map((e) => [e.seq, e]))

  // A system/message that opens the surface is protected by the format.
  const headProtected = bySeq.get(surface[0])?.type === 'system/message'
  const firstIdx = headProtected ? 1 : 0
  // Never shadow the newest node: the latest context must stay visible.
  const lastIdx = surface.length - 2
  if (firstIdx > lastIdx) return null

  let endIdx = firstIdx
  let chars = 0
  while (endIdx <= lastIdx) {
    const next = textOfEvent(bySeq.get(surface[endIdx])).length
    // Always take at least one node, otherwise one oversized node stalls forever.
    if (endIdx > firstIdx && chars + next > budgetChars) break
    chars += next
    endIdx += 1
  }
  if (endIdx === firstIdx) return null

  // Walk back while the node just past the cut settles a call advertised inside.
  while (endIdx > firstIdx + 1) {
    const settledAfter = callIdsOf(bySeq.get(surface[endIdx]))
    if (settledAfter.size === 0) break
    let advertisedInside = false
    for (let index = endIdx - 1; index >= firstIdx; index -= 1) {
      for (const id of settledAfter) {
        if (callIdsOf(bySeq.get(surface[index])).has(id)) { advertisedInside = true; break }
      }
      if (advertisedInside) break
    }
    if (!advertisedInside) break
    endIdx -= 1
  }
  if (endIdx <= firstIdx) return null

  return { start: surface[firstIdx], end: surface[endIdx - 1], seqs: surface.slice(firstIdx, endIdx) }
}

/** Summarize one segment with the session's own model. */
async function summarizeSegment(ctx, session, seqs, target, signal) {
  const { BlockAssembler, createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const bySeq = new Map(sessionEvents(session).map((e) => [e.seq, e]))

  const transcript = seqs
    .map((seq) => {
      const event = bySeq.get(seq)
      const text = textOfEvent(event)
      if (text === '') return ''
      const role = event.type === 'user/message' ? '用户'
        : event.type === 'assistant/message' ? '助手'
          : event.type === 'tool/result' ? '工具输出'
            : '系统'
      return role + '：' + text.slice(0, 6000)
    })
    .filter((line) => line !== '')
    .join('\n\n')

  const system = [
    '你在为一个被导入的长对话生成压缩摘要，供后续对话继续使用。',
    '只输出摘要正文，不要标题、寒暄或代码块围栏。',
    '必须保留：用户的目标与约束、已做出的关键决定与理由、当前进度与未完成事项、',
    '重要的文件路径、参数与编号。工具输出的细节可以概括，但结论必须保留。',
    '用中文，条理清晰，尽量紧凑。',
  ].join('')

  const call = await ctx.llm.prepareCall({ ...target, maxTokens: 8192 }, signal)
  const assembler = new BlockAssembler()
  const messages = [createUserMessage({
    content: [{ type: 'text', text: '请为以下对话片段生成压缩摘要：\n\n' + transcript }],
    source: { kind: 'import-compact' },
  })]
  for await (const chunk of call.stream({ ...call.config, messages, system, purpose: 'import-compact', signal })) {
    assembler.push(chunk)
  }
  const text = assembler
    .blocks()
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()
  if (text === '') throw new Error('摘要模型没有返回内容')
  return text
}

/**
 * Compress one segment: summarize it with the session's model, then shadow it.
 * The start/summary/end triple stays balanced even when the summary fails.
 *
 * @returns the number of shadowed nodes, or 0 when no segment could be taken.
 */
async function compressSegment(ctx, agent, budgetChars, signal) {
  const session = agent.session
  const target = routedTarget(agent)
  if (!target) throw new Error('拿不到当前会话的 provider/model，无法用同一来源写摘要')

  const segment = selectSegment(session, budgetChars)
  if (segment === null) return 0

  const bySeq = new Map(sessionEvents(session).map((e) => [e.seq, e]))
  const shadowedChars = segment.seqs.reduce((total, seq) => total + textOfEvent(bySeq.get(seq)).length, 0)
  const compactionId = 'import-compact-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10)

  const startEvent = session.append('compaction/start', { compactionId, turn: null })
  let summaryText
  try {
    summaryText = await summarizeSegment(ctx, session, segment.seqs, target, signal)
  } catch (error) {
    // A failed summary must still close the block, or the unmatched start makes
    // every later compaction fail.
    session.append('compaction/end', { compactionId, turn: null })
    throw error
  }

  const summaryEvent = session.append('compaction/summary', {
    compactionId,
    summary: [{ type: 'text', text: '<compacted-summary>\n\n' + summaryText + '\n\n</compacted-summary>' }],
    shadowedRange: { start: segment.start, end: segment.end },
    shadowedSeqs: segment.seqs,
    shadowedTokenCount: Math.round(shadowedChars / 3.6),
    provider: target.provider,
    model: target.model,
  })

  // The checkpoint message, and the reason it is not optional.
  //
  // The token meter settles a compaction through its shadow-price protocol: the
  // `compaction/summary` ARMS a claim for the shadowed range, and the surface
  // replacement immediately AFTER it settles that claim. Without this event the
  // claim is never consumed, so `tokenMeter.measure()` keeps reporting the
  // pre-compaction size and the loop concludes that nothing was freed.
  //
  // The host's own engine appends exactly this: a user message framed as the
  // checkpoint, carrying `surfaceOp: { op: 'replace', startSeq, endSeq }`.
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const checkpoint = createUserMessage({
    content: [
      { type: 'text', text: CHECKPOINT_PREAMBLE + '\n\n' + SUMMARY_OPEN_TAG },
      { type: 'text', text: summaryText },
      { type: 'text', text: SUMMARY_CLOSE_TAG },
    ],
    source: { kind: 'compact-checkpoint', compactionId },
  })
  session.append('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: segment.start, endSeq: segment.end },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...segment.seqs],
  })

  session.append('compaction/end', { compactionId, turn: null })
  await ctx.sessions?.flush?.(session)
  return segment.seqs.length
}

/**
 * Compress segment by segment until the session fits.
 *
 * Each segment is sized so its summarization request stays inside the window,
 * which is what makes a 206% session compressible at all.
 */
async function compressUntilUnder(ctx, agent, signal) {
  const passes = []
  let previousTokens = null
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    signal?.throwIfAborted?.()
    const before = await assess(ctx, agent)
    if (before.level !== 'over' && before.level !== 'suggest') return { done: true, passes, verdict: before }
    if (typeof before.contextWindow !== 'number') {
      return { done: false, passes, verdict: before, reason: '拿不到模型窗口，无法确定分段大小' }
    }

    // A pass that frees almost nothing will not free more on the next one, and
    // each pass costs a summarization call. Stop instead of burning tokens.
    if (previousTokens !== null && typeof before.tokens === 'number') {
      const freed = previousTokens - before.tokens
      if (freed < previousTokens * 0.01) {
        return {
          done: false,
          passes,
          verdict: before,
          reason: '第 ' + (pass + 1) + ' 段只释放了 ' + freed + ' tokens（' + ((freed / previousTokens) * 100).toFixed(1) + '%），继续压缩没有意义',
        }
      }
    }
    previousTokens = typeof before.tokens === 'number' ? before.tokens : null

    // The segment must fit inside a summarization request: half the window
    // leaves room for the system head, the tools and the summary output.
    const budgetChars = Math.floor(before.contextWindow * 0.5 * 3.6)
    let shadowed
    try {
      shadowed = await compressSegment(ctx, agent, budgetChars, signal)
    } catch (error) {
      return { done: false, passes, verdict: before, reason: '第 ' + (pass + 1) + ' 段摘要失败：' + String(error?.message ?? error) }
    }
    if (shadowed === 0) {
      return { done: false, passes, verdict: before, reason: '没有可压缩的历史了' }
    }
    passes.push({ text: '压缩第 ' + (pass + 1) + ' 段：遮蔽 ' + shadowed + ' 条历史' })
  }
  const after = await assess(ctx, agent)
  return { done: after.level === 'ok', passes, verdict: after, reason: '已达 ' + MAX_PASSES + ' 段上限' }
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
    auth: 'required',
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
    auth: 'required',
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
