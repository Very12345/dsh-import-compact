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
| `suggest` | 达阈值但未超窗口 | 只提示「建议 `/compact`」，**不出按钮** |
| `over` | 超过模型窗口 | 出现按钮 |

## 分段压缩

只有点了按钮（或执行 `/import-compact`）才运行：

```
从最前面往下压到阈值 → 交给 DSH 原生 ctx.compaction.compactNow
    → 重新测量 → 仍超就再压一次 → 直到低于阈值
```

每一轮都走原生 `compactNow`，插件不自己拼压缩事件。

## 摘要用哪个供应商

沿用 DSH 的选择顺序：`summarizationProvider` 配置 > 会话自己路由的模型。
默认就是当前会话的供应商，不会换成别家。

## 为什么要用户点

压缩要调模型写摘要。插件绝不自动压缩 —— 不点，模型一次都不会被调用。
