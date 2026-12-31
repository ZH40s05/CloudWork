// The entire document belongs to the web manager, including empty states,
// navigation, shortcuts, icons, dialogs, responsive layout and motion.
(() => {
  'use strict'
  const wire = window.chrome?.webview
  if (!wire || top !== window || location.protocol !== 'http:' || location.hostname !== '127.0.0.1' || location.pathname !== '/') return
  // Seed the page’s own preference before its startup script. Never force a theme afterwards.
  if (initialTheme === 'dark' || initialTheme === 'light') {
    try { localStorage.setItem('cw-theme', initialTheme) } catch {}
  }
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement
    // Only the embedded window reserves space for native controls. Use the
    // real web header and mast as caption surfaces, never their buttons.
    const header = document.querySelector('main > header')
    const mast = document.querySelector('aside > .mast')
    if (header && mast && typeof frame !== 'undefined') {
      const caption = new CSSStyleSheet()
      caption.replaceSync(`
        main > header, aside > .mast { height: ${frame.height}px; -webkit-app-region: drag; user-select: none }
        main > header { padding-right: ${frame.wide}px }
        aside > .mast { padding-top: 0 }
        :is(main > header, aside > .mast) :is(button, a, input, select) { -webkit-app-region: no-drag }
        main > header .crumb { overflow: hidden; white-space: nowrap }
        main > header #back { flex-shrink: 0 }
        @media (max-width: ${frame.breakpoint - 15}px) {
          main > header { padding-right: ${frame.compact}px; padding-left: 16px; gap: 8px }
        }
      `)
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, caption]
    }
    const modal = () => !!document.querySelector('dialog[open]')
    let last = null
    function sync() {
      const theme = root.dataset.theme === 'dark' ? 'dark' : 'light'
      const open = modal()
      if (last && last.modal === open && last.theme === theme) return
      last = {type:'workspace', modal:open, theme}
      wire.postMessage(last)
    }
    new MutationObserver(sync).observe(root, {attributes:true, attributeFilter:['data-theme']})
    new MutationObserver(records => {
      if (records.some(r => r.type === 'attributes' || [...r.addedNodes, ...r.removedNodes].some(n => n.nodeName === 'DIALOG' || n.querySelector?.('dialog[open]')))) sync()
    }).observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['open']})
    function refresh() {
      if (!modal()) document.getElementById('refresh')?.click()
    }
    document.addEventListener('keydown', e => {
      if (modal() || e.defaultPrevented) return
      if (e.key === 'F1') { e.preventDefault(); wire.postMessage({type:'help'}) }
      if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) { e.preventDefault(); refresh() }
    })
    wire.addEventListener('message', ({data}) => {
      if (data?.command === 'refresh') refresh()
      if (data?.command === 'theme' && (data.theme === 'dark' || data.theme === 'light') && root.dataset.theme !== data.theme) {
        document.getElementById('theme')?.click()
      }
    })
    sync()
  }, {once:true})
})()
