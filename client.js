window.__ModuleLoader__.load({
  id: 'dsh-import-compact',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const RED = 'rgba(255, 71, 71, 0.55)'
    const RED_SOFT = 'rgba(255, 71, 71, 0.28)'

    const styles = {
      wrap: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      button: {
        display: 'inline-flex', alignItems: 'center', gap: 6,
        height: 28, padding: '0 12px', borderRadius: 999,
        border: `1px solid ${RED}`,
        background: 'linear-gradient(180deg, rgba(255,71,71,.16), rgba(255,71,71,.06))',
        color: 'inherit',
        font: 'inherit', fontSize: 12, fontWeight: 600,
        cursor: 'pointer', whiteSpace: 'nowrap',
        boxShadow: `0 0 0 1px ${RED_SOFT}, 0 0 10px ${RED_SOFT}`,
      },
      dot: {
        width: 6, height: 6, borderRadius: 999,
        background: '#ff4747', boxShadow: '0 0 6px #ff4747',
        display: 'inline-block',
      },
      panel: {
        position: 'absolute', bottom: 34, left: 0, zIndex: 40, width: 340,
        padding: 12, borderRadius: 12,
        border: `1px solid ${RED_SOFT}`,
        background: 'var(--dsh-surface, #1b1b1f)', color: 'inherit',
        boxShadow: `0 10px 30px rgba(0,0,0,.4), 0 0 18px ${RED_SOFT}`,
      },
      text: { fontSize: 12, lineHeight: 1.6, opacity: 0.85 },
      note: { marginTop: 8, fontSize: 11, opacity: 0.65, lineHeight: 1.5 },
      row: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 },
      primary: {
        height: 28, padding: '0 12px', borderRadius: 999,
        border: `1px solid ${RED}`,
        background: 'linear-gradient(180deg, rgba(255,71,71,.28), rgba(255,71,71,.12))',
        color: 'inherit', font: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer',
      },
      ghost: {
        height: 28, padding: '0 12px', borderRadius: 999,
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, cursor: 'pointer',
      },
    }

    async function post(path, sessionId) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      return response.json()
    }

    function ImportCompact(props) {
      const sessionId = props?.sessionId
      const [state, setState] = useState(null)
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState('')

      const refresh = useCallback(async () => {
        if (!sessionId) return
        try {
          const data = await post('/plugins/import-compact/status', sessionId)
          setState(data?.ok === true ? data : null)
        } catch {
          setState(null)
        }
      }, [sessionId])

      useEffect(() => {
        let cancelled = false
        refresh().catch(() => {})
        return () => { cancelled = true }
      }, [refresh])

      async function compress() {
        setBusy(true)
        setResult('')
        try {
          const data = await post('/plugins/import-compact/compress', sessionId)
          if (data?.ok) {
            setResult(data.text ?? '压缩完成。')
            // 压到阈值以下后按钮就消失。
            await refresh()
            setOpen(false)
          } else {
            setResult(`未完成：${data?.message ?? data?.text ?? '未知原因'}`)
          }
        } catch (error) {
          setResult(`失败：${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }

      // 只在「超过模型窗口」时渲染；达到阈值只由插件在命令输出里提示。
      if (!state || state.showButton !== true) return null

      return h('div', { style: styles.wrap },
        h('button', {
          type: 'button',
          style: styles.button,
          title: '导入的会话超过了模型窗口，需要压缩后才能继续',
          onClick: () => { setOpen((v) => !v); setResult('') },
        },
          h('span', { style: styles.dot }),
          '导入会话超窗',
        ),
        open ? h('div', { style: styles.panel },
          h('div', { style: styles.text }, state.text ?? ''),
          h('div', { style: styles.note },
            '压缩要调用模型写摘要，沿用当前会话的供应商。',
            h('br'),
            '从最前面往下压到阈值，压完重新测量，仍超就继续压。',
          ),
          h('div', { style: styles.row },
            h('button', { type: 'button', style: styles.ghost, onClick: () => setOpen(false) }, '取消'),
            h('button', { type: 'button', style: styles.primary, disabled: busy, onClick: compress },
              busy ? '压缩中…' : '分段压缩',
            ),
          ),
          result === '' ? null : h('div', { style: styles.note }, result),
        ) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'import-compact',
          order: -9,
          // The slot's inject callback receives the session id, and whatever it
          // returns becomes the component's props. The dock itself renders with
          // no props, so this is the only way to learn the current session.
          inject: (sessionId) => ({ sessionId }),
        }, ImportCompact))
      },
    }
  },
})
