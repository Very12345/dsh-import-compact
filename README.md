# dsh-import-compact

导入会话的上下文预算把关。**压缩只在用户点击后发生**。

## 三档判定

插件用 DSH 自己的数字判断，不自己发明阈值：

- 可见 token：`ctx.tokenMeter.measure(session).totalTokens`
- 模型窗口：`ctx.llm.resolveModelInfo(provider, model).context.contextWindow`
- 压缩阈值：`min(窗口 × 0.8, 窗口 − 预留输出 − headroom)`，与 `compaction-basic` 同一算法

| 档位 | 条件 | 行为 |
|---|---|---|
| `ok` | 未达阈值 | 无 |
| `suggest` | 达阈值但未超窗口 | 只提示建议压缩，**不出按钮** |
| `over` | 超过模型窗口 | 出现「导入会话超窗」按钮 |

## 分段压缩

只有点了按钮（或执行 `/import-compact`）才运行：

```
从最前面往下压到阈值 → 用当前会话的模型写本段摘要，遮蔽这一段
    → 重新测量 → 仍超就再压一次 → 直到低于阈值
```

每一轮只把能放进窗口的旧历史段交给模型，不再把整段超长历史塞给原生 `/compact`。
工具调用与结果成对保留，事件按 DSH v4 的 `compaction/start → summary → replace checkpoint → end` 写入。

## 摘要用哪个供应商

优先使用会话当前模型选择（`agent.model.current()`），兼容刚恢复、还没发出首条请求的导入会话；
其次读最后一次 `request/header`，再退到 `agent.options`。不会换成别家。

## 按钮出现的时机

客户端只在 `over` 时渲染按钮。刚打开会话时 Agent 或模型路由可能尚未就绪，且 `CONTEXT_WINDOW_EXCEEDED` 失败会记录第一个 `request/header`；客户端现在订阅运行状态并在页面可见时重试状态查询，因此打开成功或一次失败后按钮会自动出现，无需刷新页面。

## 为什么要用户点

压缩要调模型写摘要。插件绝不自动压缩 —— 不点，模型一次都不会被调用。
