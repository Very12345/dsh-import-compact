window.__ModuleLoader__.load({
  id: 'dsh-import-compact',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    // Shared with the sibling dock panel so only one can be open at a time.
    const PANEL_EVENT = 'dsh-dock-panel-open'

    const RED = 'rgba(255, 71, 71, 0.55)'
    const RED_SOFT = 'rgba(255, 71, 71, 0.28)'

    // Explicit colours: the panel sits on its own dark surface, so inheriting the
    // page's text colour made the copy nearly invisible in a light theme.
    const PANEL_BG = '#1b1c20'
    const PANEL_FG = '#e8e9ed'
    const PANEL_MUTED = 'rgba(232,233,237,0.68)'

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
        position: 'absolute', bottom: 34, right: 0, zIndex: 40, width: 340,
        padding: 12, borderRadius: 12,
        border: `1px solid ${RED_SOFT}`,
        background: PANEL_BG, color: PANEL_FG,
        boxShadow: `0 10px 30px rgba(0,0,0,.45), 0 0 18px ${RED_SOFT}`,
      },
      text: { fontSize: 12, lineHeight: 1.6, color: PANEL_FG },
      note: { marginTop: 8, fontSize: 11, opacity: 1, color: PANEL_MUTED, lineHeight: 1.5 },
      row: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 10 },
      primary: {
        height: 28, padding: '0 12px', borderRadius: 999,
        border: `1px solid ${RED}`,
        background: 'linear-gradient(180deg, rgba(255,71,71,.28), rgba(255,71,71,.12))',
        color: '#ffd9d9', font: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer',
      },
      ghost: {
        height: 28, padding: '0 12px', borderRadius: 999,
        border: '1px solid rgba(232,233,237,.24)',
        background: 'transparent', color: PANEL_MUTED, font: 'inherit', fontSize: 12, cursor: 'pointer',
      },
    }

    function endpointUrl(path) {
      const base = typeof document !== 'undefined' && typeof document.baseURI === 'string' ? document.baseURI : 'http://localhost/'
      return new URL(String(path).replace(/^\/+/, ''), base).toString()
    }

    async function post(path, sessionId) {
      const response = await fetch(endpointUrl(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    function ImportCompact(props) {
      const sessionId = props?.sessionId
      const useSession = props?.useSession
      // The live Agent may not exist yet when the page first mounts. Subscribe
      // to its run state so a turn ending (including a CONTEXT_WINDOW_EXCEEDED
      // failure) immediately re-checks the budget instead of leaving the
      // button hidden behind the unknown result from the first mount.
      const running = typeof useSession === 'function' ? useSession((snapshot) => snapshot.running) : undefined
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
        refresh().catch(() => {})
      }, [running, refresh])

      useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        const check = () => { if (!cancelled) refresh().catch(() => {}) }
        // A restored Agent and its first request/header can arrive a moment
        // after the session view. Keep probing while the page is visible so a
        // missing Agent or model route on mount can recover without a reload.
        const timer = setInterval(check, 2500)
        const onFocus = () => check()
        const onVisibility = () => { if (document.visibilityState === 'visible') check() }
        window.addEventListener('focus', onFocus)
        window.addEventListener('online', onFocus)
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          cancelled = true
          clearInterval(timer)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('online', onFocus)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [sessionId, refresh])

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

      // Only one dock panel should be open at a time, otherwise the two overlap.
      // The sibling force-approve panel listens for the same event.
      //
      // This hook MUST sit above the early return below: a hook placed after a
      // conditional return changes the hook count between renders, which makes
      // React unmount the component as soon as state arrives — that is why the
      // button vanished.
      useEffect(() => {
        const onOther = (event) => { if (event.detail !== 'import-compact') setOpen(false) }
        window.addEventListener(PANEL_EVENT, onOther)
        return () => window.removeEventListener(PANEL_EVENT, onOther)
      }, [])

      const openPanel = () => {
        window.dispatchEvent(new CustomEvent(PANEL_EVENT, { detail: 'import-compact' }))
        setOpen((v) => !v)
        setResult('')
      }

      // 只在「超过模型窗口」时渲染；达到阈值只由插件在命令输出里提示。
      if (!state || state.showButton !== true) return null

      return h('div', { style: styles.wrap },
        h('button', {
          type: 'button',
          style: styles.button,
          title: '导入的会话超过了模型窗口，需要压缩后才能继续',
          onClick: openPanel,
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
          // No inject callback: the slot contract lists `sessionId` among its
          // standardProps, so it arrives on the component's props by itself.
          // Declaring inject here overrode it with the callback's argument,
          // which is not the session id, and left the component with undefined.
        }, ImportCompact))
      },
    }
  },
})
