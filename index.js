/**
 * dsh-import-compact —— 导入会话的上下文预算把关。
 * ============================================================================
 * 导入的会话可能远超模型窗口（Codex 压缩后只留摘要 + 用户原话，而 DSH 格式
 * 要求工具输出挂在表面上）。本插件在**导入之后**把关，只做两件事：
 *
 *   1. 判定：把会话分成三档
 *        ok       —— 未达 DSH 压缩阈值，什么都不做
 *        suggest  —— 达到阈值但未超窗口：提示用户用原生 `/compact`
 *        over     —— 超过模型窗口：提供按钮，由用户决定是否压缩
 *
 *   2. 压缩：**只有用户点了按钮才执行**。从最前面往下累加到阈值，交给 DSH
 *      原生 `ctx.compaction.compactNow` 压一次；然后重新测量，仍超就再压一次，
 *      直到低于阈值。
 *
 * 为什么必须用户点：压缩要调模型写摘要。用户可能不希望某个供应商看到对话内容，
 * 所以插件绝不自动压缩 —— 按钮不点，模型一次都不会被调用。
 *
 * 摘要模型沿用 DSH 的选择顺序（`summarizationProvider` 配置 > 会话自己路由的
 * 模型），所以默认就是当前会话的供应商，不会偷偷换别家。
 * ============================================================================
 */
/**
 * Brand one command-definition identity.
 *
 * Inlined on purpose. The host's copy is `CommandDefinitionId(id) => id` — a
 * type brand with no validation — but `~/.dsh/profiles/node_modules/@deepseek-ai`
 * holds symlinks into an older dev workspace whose `dsh-commands` root does not
 * export it, so importing it makes the plugin fail to activate depending on how
 * the profile resolves. The identity string itself is what the registry stores.
 */
const CommandDefinitionId = (id) => id

export const name = 'import-compact'

/**
 * Only the services the plugin cannot work without are declared here.
 *
 * `tokenMeter` and `compaction` are resolved lazily through `ctx.get()` instead.
 * The profile composes them inside a nested scope (compaction-basic brings the
 * meter along), so declaring them in `inject` left the plugin stuck in
 * `fiberPhase: pending` waiting for services that never appear in its own scope.
 */
export const inject = ['commands', 'llm', 'sessions', 'webServer', 'agents']

/** 与 dsh-compaction-basic 的默认值保持一致。 */
const DEFAULT_THRESHOLD_RATIO = 0.8
const DEFAULT_HEADROOM_TOKENS = 65536

/** 单次请求保留给模型输出的 token；DSH 用实际路由的 maxTokens，这里取保守值。 */
const RESERVED_COMPLETION_TOKENS = 32000

/** 一轮分段压缩最多压几次，防止异常会话把 token 烧光。 */
const MAX_PASSES = 12

/** 当前会话的 provider/model。 */
function routedTarget(agent) {
  try {
    const config = agent?.session?.requestHeader?.()?.config
    if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  } catch { /* 落到 agent.options */ }
  const options = agent?.options ?? {}
  if (typeof options.provider === 'string' && typeof options.model === 'string') {
    return { provider: options.provider, model: options.model }
  }
  return undefined
}

/** 宿主自己测出来的当前可见 token 数。 */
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

/** 模型窗口；拿不到时返回 undefined，判定降级为「只提示不压缩」。 */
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

/**
 * DSH 的压缩阈值：`min(窗口 × thresholdRatio, 窗口 − 预留输出 − headroom)`。
 * 与 compaction-basic 的 resolveCompactSpec 同一算法，插件不自己发明阈值。
 */
function thresholdOf(contextWindow, headroomTokens = DEFAULT_HEADROOM_TOKENS) {
  const messageBudget = contextWindow - RESERVED_COMPLETION_TOKENS
  if (messageBudget <= 0) return undefined
  const pressureBudget = messageBudget - headroomTokens
  if (pressureBudget <= 0) return undefined
  return Math.floor(Math.min(contextWindow * DEFAULT_THRESHOLD_RATIO, pressureBudget))
}

/** 三档判定。 */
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

/** 把一次判定说成人话。 */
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

/**
 * 分段压缩：从最前面往下压到阈值，每次压完重新测量，直到低于阈值。
 * 每一轮都走 DSH 原生 `compactNow`，不自己拼压缩事件。
 */
async function compressUntilUnder(ctx, agent, signal) {
  const passes = [];
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    signal?.throwIfAborted()
    const before = await assess(ctx, agent)
    if (before.level !== 'over' && before.level !== 'suggest') {
      return { done: true, passes, verdict: before }
    }

    const compaction = ctx.get?.('compaction') ?? ctx.compaction
    if (!compaction) {
      return { done: false, passes, verdict: before, reason: '当前环境没有压缩服务（compaction-basic 未启用）' }
    }
    const result = await compaction.compactNow(agent, signal)
    if (result === null || result === undefined) {
      return { done: false, passes, verdict: before, reason: '没有可压缩的历史了' }
    }
    passes.push({
      shadowed: result.shadowedSeqs?.length ?? 0,
      tokens: result.shadowedTokenCount ?? 0,
    })
  }
  const after = await assess(ctx, agent)
  return { done: after.level === 'ok', passes, verdict: after, reason: `已达 ${MAX_PASSES} 轮上限` }
}

export function apply(ctx) {
  const resolveAgent = (sessionId) => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const exact = ctx.agents?.get?.(sessionId)
      if (exact) return exact
    }
    return undefined
  }

  // ---- 判定：前端拿 sessionId 来问要不要显示按钮 -------------------------
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/plugins/import-compact/status',
    handler: async (req, res) => {
      try {
        const body = await readJson(req)
        const agent = resolveAgent(body?.sessionId)
        if (!agent) { sendJson(res, 200, { ok: false, message: '找不到该会话（可能未打开）。' }); return }
        const verdict = await assess(ctx, agent)
        sendJson(res, 200, {
          ok: true,
          ...verdict,
          text: describe(verdict),
          // 按钮只在「超窗口」时出现；达到阈值只提示，不给按钮。
          showButton: verdict.level === 'over',
        })
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }), 'import-compact: status route')

  // ---- 压缩：只有用户点了按钮才会走到这里 --------------------------------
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

  // ---- 命令：键盘路径，等价于点按钮 --------------------------------------
  ctx.effect(() => ctx.commands.register({
    definitionId: CommandDefinitionId('@very12345/dsh-import-compact'),
    name: 'import-compact',
    description: '导入会话上下文超窗时分段压缩（从最前面往下压到阈值，循环到低于阈值）',
    handler: async (invocation) => {
      const outcome = await compressUntilUnder(ctx, invocation.agent, invocation.signal)
      const rounds = outcome.passes.length
      const detail = rounds === 0 ? '无需压缩' : `压缩 ${rounds} 轮，遮蔽 ${outcome.passes.reduce((a, p) => a + p.shadowed, 0)} 条历史`
      return {
        kind: outcome.done ? 'success' : 'error',
        text: `${detail}。${describe(outcome.verdict)}${outcome.reason ? `（${outcome.reason}）` : ''}`,
      }
    },
  }), 'import-compact: command')
}
