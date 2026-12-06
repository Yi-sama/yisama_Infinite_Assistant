import { readFileSync } from 'node:fs'

// Kept self-contained because this function is serialized into Codex through CDP.
export function installThreadScrollFix() {
  const key = '__yisamaThreadScrollFix'
  if (window[key]?.active) return window[key]
  const threadAttribute = 'data-app-action-sidebar-thread-id'
  const readSession = () => {
    const node = document.querySelector(`[${threadAttribute}][aria-current="page"]`)
    return node ? `${node.getAttribute('data-app-action-sidebar-thread-host-id') || ''}:${node.getAttribute(threadAttribute)}` : null
  }
  let session = readSession()
  let container = document.querySelector('.thread-scroll-container')
  let expires = 0
  let frame = 0
  let timeout = 0
  let touchY = null
  const stop = () => {
    expires = 0
    window.clearTimeout(timeout)
    window.cancelAnimationFrame(frame)
    frame = 0
    resize.disconnect()
  }
  const queue = () => {
    if (!expires || frame) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      if (performance.now() >= expires) { stop(); return }
      if (!container?.isConnected) return
      const bottom = Math.max(0, container.scrollHeight - container.clientHeight)
      if (Math.abs(container.scrollTop - bottom) > 1) container.scrollTop = bottom
    })
  }
  const resize = new ResizeObserver(queue)
  const refresh = () => {
    const nextSession = readSession()
    // A temporarily missing sidebar selection is not a new conversation.
    if (nextSession !== null && nextSession !== session) {
      session = nextSession
      stop()
      expires = performance.now() + 3000
      timeout = window.setTimeout(stop, 3000)
    }
    container = document.querySelector('.thread-scroll-container')
    if (expires && container) {
      resize.observe(container)
      for (const child of container.children) resize.observe(child)
      queue()
    }
  }
  const observer = new MutationObserver(refresh)
  observer.observe(document.body, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['aria-current', threadAttribute, 'data-app-action-sidebar-thread-host-id'] })
  const inConversation = (event) => {
    container = document.querySelector('.thread-scroll-container')
    return container && event.target instanceof Node && container.contains(event.target)
  }
  const interrupt = () => {
    // Capture a switch in this same event turn before cancelling its queued scroll.
    refresh()
    stop()
  }
  const onWheel = (event) => { if (inConversation(event) && event.deltaY < 0) interrupt() }
  const onKeyDown = (event) => {
    if (!inConversation(event) || event.target.closest('input,textarea,[contenteditable="true"]')) return
    if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) interrupt()
  }
  const onPointerDown = (event) => {
    if (!inConversation(event)) return
    const rect = container.getBoundingClientRect()
    const width = container.offsetWidth - container.clientWidth
    if (event.button === 1 || (width > 0 && event.clientX >= rect.right - width)) interrupt()
  }
  const onTouchStart = (event) => { touchY = inConversation(event) ? event.touches[0]?.clientY ?? null : null }
  const onTouchMove = (event) => {
    const nextY = event.touches[0]?.clientY ?? null
    if (inConversation(event) && touchY !== null && nextY !== null && nextY > touchY) interrupt()
    touchY = nextY
  }
  const listeners = { wheel: onWheel, keydown: onKeyDown, pointerdown: onPointerDown,
    touchstart: onTouchStart, touchmove: onTouchMove }
  for (const [type, listener] of Object.entries(listeners)) {
    document.addEventListener(type, listener, { capture: true, passive: true })
  }
  const runtime = {
    active: true,
    dispose() {
      if (!runtime.active) return
      runtime.active = false
      stop()
      observer.disconnect()
      for (const [type, listener] of Object.entries(listeners)) document.removeEventListener(type, listener, true)
      if (window[key] === runtime) delete window[key]
    },
  }
  window[key] = runtime
  return runtime
}

// Kept self-contained because this function is serialized into Codex through CDP.
export function installAssistantUI(options = {}, installScroll) {
  const ROOT_ID = 'yisama-infinite-assistant-ui'
  const topFrame = (() => {
    try { return window.top === window } catch { return false }
  })()
  if (!topFrame || (window.location.href !== 'app://-/index.html' && options.allowTestLocation !== true)) return null

  const existing = window.__yisamaInfiniteAssistant
  if (existing?.receive && document.getElementById(ROOT_ID)) {
    existing.consumeNativeReloadRequest?.()
    installScroll?.()
    return existing
  }
  existing?.dispose?.()
  installScroll?.()

  const cleanups = []
  const pending = new Map()
  // An order requested while its amount is still being priced is created once pricing settles.
  let payAfterAmount = false
  const storageKey = 'yisama-infinite-assistant-ui-position-v1'
  const state = {
    open: false,
    loggedIn: false,
    configured: false,
    username: '',
    quota: '',
    balanceMode: 'available',
    pendingSettlement: false,
    group: '',
    groupLabel: '',
    groups: [],
    model: '',
    models: [],
    message: '',
    restartRequired: false,
    restarting: false,
    update: null,
    updateOpen: false,
    setupPending: false,
    staleQuota: false,
    pendingGroup: '',
    error: '',
    authReady: false,
    statusKnown: false,
    authMode: 'login',
    registrationEnabled: false,
    phoneLoginEnabled: false,
    smsPasswordResetEnabled: false,
    smsRegistrationEnabled: false,
    smsSent: false,
    passwordLoginEnabled: false,
    emailVerificationEnabled: false,
    googleLoginEnabled: false,
    githubLoginEnabled: false,
    oauthLoginId: '',
    oauthProvider: '',
    loginId: '',
    verificationRetryAt: 0,
    passwordResetRetryAt: 0,
    nativeSync: '',
    nativeCheckOpen: false,
    nativeCheck: null,
    nativeRepairAt: 0,
    view: 'main',
    rechargeInfo: null,
    rechargeAmount: '',
    rechargePaymentMethod: '',
    rechargePaymentAmount: '',
    rechargePayment: null,
    walletTab: 'pay',
    redeemCode: '',
  }
  let disposed = false
  let sequence = 0
  let foregroundVersion = 0
  let latestStatusId = 0
  let latestBalanceId = 0
  let balanceRequest = null
  let dailyUpdateRequest = null
  let dailyUpdate = null
  let oauthPollTimer = null
  let dailyUpdateAttempted = false
  let nextBalanceAt = Date.now() + 15000
  let nativeReloadRequested = false
  let autoOpened = false
  const gateKey = 'yisama-infinite-assistant-login-hint-dismissed-v1'
  let dragging = null
  let suppressClick = false

  const safe = (fn, fallback) => { try { return fn() } catch { return fallback } }
  const nativeCheckKey = 'yisama-codex-self-check-v1'
  const repairReceipt = safe(() => JSON.parse(window.sessionStorage.getItem(nativeCheckKey)), null)
  if (repairReceipt?.startedAt > Date.now() - 90000 && repairReceipt.startedAt <= Date.now()) {
    state.nativeRepairAt = repairReceipt.startedAt
    state.nativeCheckOpen = true
    state.nativeCheck = { status: 'repairing', canRepair: false, updates: repairReceipt.updates,
      fast: repairReceipt.fast === true, ultra: repairReceipt.ultra === true }
    state.open = true
  } else safe(() => window.sessionStorage.removeItem(nativeCheckKey))
  let gateDismissed = safe(() => window.localStorage.getItem(gateKey) === '1', false)
  const addListener = (node, event, listener, options) => {
    node.addEventListener(event, listener, options)
    cleanups.push(() => node.removeEventListener(event, listener, options))
  }
  const el = (tag, attributes = {}, content = null) => {
    const node = document.createElement(tag)
    for (const [name, value] of Object.entries(attributes)) {
      if (value === null || value === undefined) continue
      if (name === 'className') node.className = value
      else if (name === 'text') node.textContent = value
      else node.setAttribute(name, String(value))
    }
    if (content !== null) node.textContent = content
    return node
  }
  const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value))
  const restartConsent = (testId) => {
    const label = el('label', { className: 'y-restart-consent' })
    const input = el('input', { type: 'checkbox', 'data-testid': testId })
    label.append(input, document.createTextNode('允许中断运行中的任务并丢弃未发送草稿'))
    return { label, input }
  }
  const timeoutFor = (action) => {
    const override = options.requestTimeouts?.[action]
    if (Number.isFinite(override) && override > 0) return override
    if (action === 'status') return 90 * 1000
    return 120 * 1000
  }
  const cleanText = (value, maximum = 240) => typeof value === 'string' ? value.slice(0, maximum) : ''
  const selectValues = (values, mapper) => Array.isArray(values) ? values.map(mapper).filter(Boolean) : []

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const svg = (viewBox, paths, className) => {
    const node = document.createElementNS(SVG_NS, 'svg')
    node.setAttribute('viewBox', viewBox)
    node.setAttribute('aria-hidden', 'true')
    node.setAttribute('focusable', 'false')
    if (className) node.setAttribute('class', className)
    for (const attributes of paths) {
      const path = document.createElementNS(SVG_NS, attributes.tag || 'path')
      for (const [name, value] of Object.entries(attributes)) if (name !== 'tag') path.setAttribute(name, value)
      node.appendChild(path)
    }
    return node
  }
  // The site's mark: two crescents around a four-point star. While requests run, the crescents orbit.
  const brandMark = (className) => svg('0 0 24 24', [
    { tag: 'g', class: 'y-mark__orbit' },
    { d: 'M12 9.2Q12.5 11.5 14.8 12 12.5 12.5 12 14.8 11.5 12.5 9.2 12 11.5 11.5 12 9.2Z', class: 'y-mark__star' },
  ], `y-mark ${className}`)
  const fillMark = (node) => {
    const orbit = node.querySelector('.y-mark__orbit')
    for (const [d, fill] of [
      ['M11.4 2.02A10 10 0 0 0 11.4 21.98 5.2 5.2 0 0 0 9.6 13.6 4.6 4.6 0 0 1 11.4 2.02Z', 'url(#yisama-grad-cool)'],
      ['M12.6 21.98A10 10 0 0 0 12.6 2.02 5.2 5.2 0 0 0 14.4 10.4 4.6 4.6 0 0 1 12.6 21.98Z', 'url(#yisama-grad-warm)'],
    ]) {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', d)
      path.setAttribute('fill', fill)
      orbit.appendChild(path)
    }
    return node
  }
  const defs = svg('0 0 0 0', [], 'y-defs')
  defs.innerHTML = '<defs>'
    + '<linearGradient id="yisama-grad-cool" x1="0" y1="0" x2=".4" y2="1"><stop offset="0" stop-color="#20d8f0"/><stop offset="1" stop-color="#8a4ff0"/></linearGradient>'
    + '<linearGradient id="yisama-grad-warm" x1="1" y1="0" x2=".6" y2="1"><stop offset="0" stop-color="#ff7ab8"/><stop offset="1" stop-color="#e050c8"/></linearGradient>'
    + '<linearGradient id="yisama-grad-star" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#20c0e0"/><stop offset="1" stop-color="#8060e0"/></linearGradient>'
    + '</defs>'

  const root = el('div', { id: ROOT_ID, className: 'yisama-assistant-ui' })
  const style = el('style')
  const R = `#${ROOT_ID}`
  const SHOP_URL = 'https://wzyp.cn/shop/IIIYMQU4'
  const QQ_GROUP = { name: 'Yisama的ai群', number: '1125690897', qr: 'data:image/png;base64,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' }
  const GRAIN = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='140' height='140'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .55 0'/></filter><rect width='100%25' height='100%25' filter='url(%23n)'/></svg>")`
  // Always dark: the panel is a small piece of api.yisama.asia, using that site's own tokens.
  style.textContent = `
    ${R}{--y-bg:#07070b;--y-bg2:#0d0d13;--y-bg3:#15151e;--y-line:rgba(255,255,255,.08);--y-line2:rgba(255,255,255,.14);--y-fg:#f3efe8;--y-fg2:rgba(243,239,232,.66);--y-fg3:rgba(243,239,232,.42);--y-mag:#e060c0;--y-vio:#8060e0;--y-cyan:#20c0e0;--y-grad:linear-gradient(100deg,#e060c0 0%,#8060e0 48%,#20c0e0 100%);--y-amber:#f2b45c;--y-red:#ff8a7a;--y-ease:cubic-bezier(.16,1,.3,1);--y-sans:"Inter Tight","Noto Sans SC","PingFang SC","Microsoft YaHei UI","Segoe UI",system-ui,sans-serif;--y-mono:"JetBrains Mono",ui-monospace,"Cascadia Mono",Consolas,monospace;position:fixed;inset:0;z-index:2147483000;pointer-events:none;color:var(--y-fg);font:13px/1.45 var(--y-sans);-webkit-font-smoothing:antialiased;color-scheme:dark}
    ${R} *{box-sizing:border-box}
    ${R} .y-native-check{border-top:1px solid var(--y-line);padding:14px 0 4px;display:grid;gap:12px}
    ${R} .y-native-check p{margin:0;color:var(--y-fg2);font-size:12px;font-weight:400;line-height:1.6;overflow-wrap:anywhere}
    ${R} .y-native-check small{color:var(--y-fg2);line-height:1.6;overflow-wrap:anywhere}
    ${R} .y-native-check__actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
    ${R} .y-native-check__confirmation{display:grid;gap:14px}
    ${R} .y-native-check .y-button{width:72px;min-width:0;height:32px;min-height:0;padding:0 12px;border-radius:6px;font-size:12px;font-weight:500;box-shadow:none}
    ${R} .y-native-check .y-button--quiet{border-color:var(--y-line);background:transparent;color:var(--y-fg2)}
    ${R} .y-native-check .y-button--accent{background:var(--y-fg);color:var(--y-bg)}
    ${R} .y-native-check .y-button:focus-visible{outline:2px solid var(--y-cyan);outline-offset:3px}
    ${R} [hidden]{display:none!important}
    ${R} button,${R} input{font:inherit;color:inherit}
    ${R} button{margin:0;border:0;background:none;cursor:pointer}
    ${R} button:disabled{cursor:not-allowed}
    ${R} :focus-visible{outline:2px solid var(--y-cyan);outline-offset:2px}
    ${R} .y-defs{position:absolute;width:0;height:0}
    ${R} .y-mark{display:block;flex:0 0 auto;overflow:visible}
    ${R} .y-mark__orbit{transform-origin:12px 12px}
    ${R} .y-mark__star{fill:url(#yisama-grad-star);transform-origin:12px 12px}
    ${R} [data-busy="true"] .y-mark__orbit{animation:y-orbit 1.6s var(--y-ease) infinite}
    ${R} [data-busy="true"] .y-mark__star{animation:y-twinkle 1.6s ease-in-out infinite}
    @keyframes y-orbit{to{transform:rotate(360deg)}}
    @keyframes y-twinkle{50%{transform:scale(1.7) rotate(45deg);fill:#fff}}
    ${R} .y-grad-text{background:var(--y-grad);-webkit-background-clip:text;background-clip:text;color:transparent}

    ${R} .yisama-gate{position:fixed;inset:0;--gx:100%;--gy:50%;background:radial-gradient(circle at var(--gx) var(--gy),rgba(7,7,11,.45) 0,rgba(7,7,11,.64) 320px,rgba(7,7,11,.82) 760px);-webkit-backdrop-filter:blur(2px);backdrop-filter:blur(2px);pointer-events:auto;cursor:default;-webkit-app-region:no-drag;animation:y-gate-in .32s var(--y-ease)}
    ${R} .yisama-gate__tip{position:absolute;width:268px;padding:18px 18px 14px;border:1px solid var(--y-line2);border-radius:16px;background:var(--y-bg2);box-shadow:0 24px 60px -20px rgba(0,0,0,.9);color:var(--y-fg);font-family:var(--y-sans)}
    ${R} .yisama-gate__tip::after{content:'';position:absolute;top:var(--ay,32px);right:-7px;width:12px;height:12px;border:solid var(--y-line2);border-width:1px 1px 0 0;background:var(--y-bg2);transform:rotate(45deg)}
    ${R} .yisama-gate__tip[data-side="below"]::after{display:none}
    ${R} .yisama-gate__step{display:flex;align-items:center;gap:8px;color:var(--y-fg3);font:500 10.5px/1 var(--y-mono);letter-spacing:.08em;text-transform:uppercase}
    ${R} .yisama-gate__step::before{content:'';width:6px;height:6px;border-radius:99px;background:var(--y-mag);box-shadow:0 0 0 4px rgba(224,96,192,.16)}
    ${R} .yisama-gate__tip strong{display:block;margin-top:12px;font:700 17px/1.35 var(--y-sans)}
    ${R} .yisama-gate__tip p{margin:8px 0 0;color:var(--y-fg2);font:12.5px/1.65 var(--y-sans)}
    ${R} .yisama-gate__tip s{color:var(--y-fg3);text-decoration-color:rgba(255,138,122,.7)}
    ${R} .yisama-gate__ok{display:block;margin:14px 0 0 auto;padding:7px 14px;border:1px solid var(--y-line2);border-radius:99px;color:var(--y-fg);font-size:12px;transition:background .2s,border-color .2s}
    ${R} .yisama-gate__ok:hover{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.24)}
    @keyframes y-gate-in{from{opacity:0}}
    @media (prefers-reduced-motion:reduce){${R} .yisama-gate{animation:none}}
    ${R} .yisama-badge{position:fixed;display:inline-flex;align-items:center;gap:7px;max-width:min(128px,calc(100vw - 16px));height:32px;padding:0 12px 0 7px;border:1px solid transparent;border-radius:99px;background:linear-gradient(var(--y-bg2),var(--y-bg2)) padding-box,linear-gradient(var(--y-line2),var(--y-line2)) border-box;color:var(--y-fg);box-shadow:0 10px 30px -12px rgba(0,0,0,.7),0 0 0 1px rgba(0,0,0,.25);font:600 12px/1 var(--y-mono);font-variant-numeric:tabular-nums;letter-spacing:-.01em;pointer-events:auto;touch-action:none;user-select:none;-webkit-app-region:no-drag;transition:transform .3s var(--y-ease),box-shadow .3s var(--y-ease),background .3s}
    ${R} .yisama-badge:hover,${R} .yisama-badge[aria-expanded="true"]{background:linear-gradient(var(--y-bg2),var(--y-bg2)) padding-box,var(--y-grad) border-box;box-shadow:0 12px 34px -10px rgba(224,96,192,.55),0 0 0 1px rgba(0,0,0,.25)}
    ${R} .yisama-badge:hover{transform:translateY(-1px)}
    ${R} .yisama-badge .y-mark{width:19px;height:19px}
    ${R} .yisama-badge .y-mark path[fill]{stroke:var(--y-bg2);stroke-width:1.1}
    ${R} .yisama-badge[data-stale="true"]{color:var(--y-amber)}
    ${R} .yisama-badge__text{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    ${R} .yisama-badge__stale{width:6px;height:6px;flex:0 0 auto;border-radius:50%;background:var(--y-amber);box-shadow:0 0 8px var(--y-amber)}

    ${R} .yisama-panel{position:fixed;display:flex;width:min(320px,calc(100vw - 16px));flex-direction:column;border:1px solid var(--y-line2);border-radius:22px;background:radial-gradient(120% 60% at 85% -10%,rgba(128,96,224,.28),transparent 60%),radial-gradient(90% 50% at 0% 0%,rgba(224,96,192,.16),transparent 55%),var(--y-bg2);box-shadow:0 40px 80px -24px rgba(0,0,0,.8),0 30px 60px -30px rgba(224,96,192,.35),inset 0 1px 0 rgba(255,255,255,.06);pointer-events:auto;overflow:hidden;isolation:isolate;-webkit-app-region:no-drag}
    ${R} .yisama-panel:before{position:absolute;inset:0;z-index:-1;background-image:${GRAIN};opacity:.07;mix-blend-mode:overlay;pointer-events:none;content:""}
    ${R} .yisama-panel:after{position:absolute;top:0;left:22px;right:22px;height:1px;background:var(--y-grad);opacity:.85;box-shadow:0 0 18px 1px rgba(224,96,192,.6);content:""}
    ${R} .y-head{display:flex;align-items:center;gap:9px;height:52px;padding:0 10px 0 16px;flex:0 0 auto}
    ${R} .y-head .y-mark{width:24px;height:24px}
    ${R} .y-head .y-mark path[fill]{stroke:var(--y-bg2);stroke-width:1}
    ${R} .y-wordmark{display:flex;align-items:baseline;gap:7px;min-width:0;flex:1 1 auto;white-space:nowrap;overflow:hidden}
    ${R} .y-wordmark strong{font-weight:750;font-size:15px;letter-spacing:0}
    ${R} .y-wordmark small{color:var(--y-fg3);font:500 10px/1 var(--y-mono);letter-spacing:0;text-transform:uppercase}
    ${R} .y-icon{display:grid;place-items:center;width:30px;height:30px;flex:0 0 30px;border-radius:99px;color:var(--y-fg3);transition:background .2s,color .2s,transform .4s var(--y-ease)}
    ${R} .y-update p{white-space:pre-wrap;overflow-wrap:anywhere}
    ${R} .y-update h3{margin:0 0 8px;font-size:15px;letter-spacing:0}
    ${R} .y-update-notice{position:fixed;right:16px;bottom:56px;width:min(300px,calc(100vw - 32px));padding:16px;border:1px solid var(--y-line2);border-radius:8px;background:var(--y-bg2);color:var(--y-fg);pointer-events:auto;box-shadow:0 12px 36px #0006;-webkit-app-region:no-drag}
    ${R} .y-update-notice strong{font-size:14px;letter-spacing:0}
    ${R} .y-update-notice p{margin:8px 0 12px;font-size:12px;line-height:1.5;overflow-wrap:anywhere;letter-spacing:0}
    ${R} .y-update-notice footer{display:flex;justify-content:flex-end;gap:8px}
    ${R} .y-restart-consent{display:flex;align-items:flex-start;gap:8px;margin:10px 0;color:var(--y-fg2);font-size:11px;line-height:1.6;letter-spacing:0}
    ${R} .y-restart-consent input{appearance:auto;flex:0 0 14px;width:14px;height:14px;margin-top:2px;accent-color:var(--y-cyan)}
    ${R} .y-icon:hover:not(:disabled){background:rgba(255,255,255,.06);color:var(--y-fg)}
    ${R} .y-icon:disabled{opacity:.35}
    ${R} .y-icon[data-testid="refresh"]:active:not(:disabled){transform:rotate(-120deg)}
    ${R} .y-icon svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
    ${R} .y-body{min-height:0;flex:1 1 auto;overflow:auto;padding:4px 16px 16px;scrollbar-width:thin;scrollbar-color:var(--y-line2) transparent}
    ${R} .y-account-footer{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;min-width:0}
    ${R} .y-account-footer>.y-link{grid-column:2;grid-row:1;padding-inline:0}
    ${R} .y-account-footer>.y-version{grid-column:3;grid-row:1;justify-self:end}
    ${R} .y-version{color:var(--y-fg3);font-size:11px;line-height:16px;letter-spacing:0;white-space:nowrap}
    ${R} .y-view[hidden]{display:none}
    ${R} .y-wallet{display:flex;flex-direction:column;gap:12px;padding:2px 0 0}
    ${R} .y-wallet__head{display:flex;align-items:center;gap:8px}
    ${R} .y-wallet__back{flex:0 0 auto;margin-left:-6px}
    ${R} .y-wallet__title{min-width:0}
    ${R} .y-wallet__title h2{margin:0;font-size:18px;line-height:1.2;letter-spacing:-.02em}
    ${R} .y-wallet__title p{display:none}
    ${R} .y-wallet__balance{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:10px 14px;border:1px solid var(--y-line);border-radius:14px;background:rgba(255,255,255,.035)}
    ${R} .y-wallet__balance-label{color:var(--y-fg3);font:500 10px/1.4 var(--y-mono);letter-spacing:.1em;text-transform:uppercase}
    ${R} .y-wallet__balance strong{display:block;margin-top:2px;background:var(--y-grad);-webkit-background-clip:text;background-clip:text;color:transparent;font:750 22px/1.1 var(--y-sans);font-variant-numeric:tabular-nums}
    ${R} .y-wallet__account{max-width:110px;overflow:hidden;color:var(--y-fg3);font:500 11px/1.4 var(--y-mono);text-overflow:ellipsis;white-space:nowrap}
    ${R} .y-tabs{position:relative;display:grid;grid-template-columns:1fr 1fr;padding:3px;border:1px solid var(--y-line);border-radius:99px;background:rgba(255,255,255,.03)}
    ${R} .y-tabs:before{position:absolute;top:3px;bottom:3px;left:3px;width:calc(50% - 3px);border-radius:99px;background:rgba(128,96,224,.22);box-shadow:inset 0 0 0 1px rgba(128,96,224,.5);transition:transform .35s var(--y-ease);content:""}
    ${R} .y-tabs[data-tab="redeem"]:before{transform:translateX(100%)}
    ${R} .y-tab{position:relative;height:30px;border-radius:99px;color:var(--y-fg3);font-size:12px;font-weight:650;transition:color .2s}
    ${R} .y-tab[aria-selected="true"]{color:var(--y-fg)}
    ${R} .y-redeem{display:grid;gap:10px}
    ${R} .y-redeem[hidden]{display:none}
    ${R} .y-redeem__tip{margin:0;color:var(--y-fg3);font-size:11px;line-height:1.5}
    ${R} .y-shop{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;border:1px dashed var(--y-line2);border-radius:14px;color:var(--y-fg2);font-size:12px;text-decoration:none;transition:background .2s,border-color .2s,color .2s}
    ${R} .y-shop:hover{border-color:var(--y-vio);background:rgba(128,96,224,.1);color:var(--y-fg)}
    ${R} .y-shop small{display:block;margin-top:2px;color:var(--y-fg3);font-size:10.5px}
    ${R} .y-shop svg{width:14px;height:14px;flex:0 0 auto;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    ${R} .y-help{justify-self:center;display:inline-flex;align-items:center;gap:6px;margin-top:2px;padding:6px 10px;border-radius:99px;color:var(--y-fg3);font-size:11.5px;transition:color .2s,background .2s}
    ${R} .y-help:hover{color:var(--y-fg);background:rgba(255,255,255,.05)}
    ${R} .y-help svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
    ${R} .y-qq{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center}
    ${R} .y-qq img{width:176px;height:176px;border-radius:14px;image-rendering:auto;box-shadow:0 14px 36px -14px rgba(32,192,224,.5)}
    ${R} .y-qq strong{font-size:14px}
    ${R} .y-qq p{margin:0;color:var(--y-fg3);font-size:11px;line-height:1.5}
    ${R} .y-qq__number{display:inline-flex;align-items:center;gap:8px;padding:6px 6px 6px 14px;border:1px solid var(--y-line2);border-radius:99px;font:600 13px var(--y-mono);letter-spacing:.04em}
    ${R} .y-qq__number button{height:24px;padding:0 10px;border-radius:99px;background:rgba(255,255,255,.07);color:var(--y-fg2);font:600 11px var(--y-sans);transition:background .2s,color .2s}
    ${R} .y-qq__number button:hover{background:rgba(255,255,255,.14);color:var(--y-fg)}

    ${R} .y-meter{padding:4px 2px 18px}
    ${R} .y-kicker{display:flex;align-items:center;justify-content:space-between;gap:10px;color:var(--y-fg3);font:500 10px/1.4 var(--y-mono);letter-spacing:.1em;text-transform:uppercase}
    ${R} .y-kicker strong{min-width:0;overflow:hidden;color:var(--y-fg2);font-weight:500;letter-spacing:0;text-transform:none;text-overflow:ellipsis;white-space:nowrap}
    ${R} .y-meter__value{display:flex;align-items:flex-end;gap:10px;min-width:0;margin-top:6px}
    ${R} .y-balance{display:block;min-width:0;overflow:hidden;padding-bottom:2px;font:800 42px/1.05 var(--y-sans);font-variant-numeric:tabular-nums;letter-spacing:-.045em;white-space:nowrap;background:linear-gradient(100deg,#e060c0 0%,#8060e0 24%,#20c0e0 50%,#e060c0 75%,#8060e0 100%) 0 0/200% 100%;-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 6px 22px rgba(224,96,192,.28))}
    ${R} .y-balance[data-long="true"]{font-size:22px;letter-spacing:-.02em}
    ${R} .y-quota-note{display:block;margin:8px 0 0;color:var(--y-fg3);font-size:11px;line-height:1.5}
        ${R} .y-meter__value small{flex:0 0 auto;margin-bottom:8px;padding:2px 7px;border:1px solid rgba(242,180,92,.35);border-radius:99px;color:var(--y-amber);font:600 10px/1.4 var(--y-mono)}
    ${R} .y-status{display:flex;align-items:center;gap:8px;margin-top:12px;color:var(--y-fg2);font-size:12px}
    ${R} .y-pill{flex:0 0 auto;padding:2px 8px;border-radius:99px;background:var(--y-grad);color:#fff;font:700 10px/1.4 var(--y-sans);letter-spacing:.04em}
    ${R} .y-status[data-kind="busy"] .y-pill{background-size:200% 100%;animation:y-flow 1.2s linear infinite}
    ${R} .y-status[data-kind="warning"] .y-pill{background:rgba(242,180,92,.16);color:var(--y-amber);box-shadow:inset 0 0 0 1px rgba(242,180,92,.35)}
    ${R} .y-status[data-kind="off"] .y-pill{background:rgba(255,255,255,.08);color:var(--y-fg3)}
    @keyframes y-flow{to{background-position:-200% 0}}

    ${R} .y-section-label{display:flex;align-items:baseline;justify-content:space-between;margin:2px 2px 8px;color:var(--y-fg3);font:500 10px/1.4 var(--y-mono);letter-spacing:.1em;text-transform:uppercase}
    ${R} .y-section-hint{letter-spacing:0;text-transform:none}
    ${R} .y-groups{position:relative;max-height:216px;overflow:auto;overscroll-behavior:contain;border-top:1px solid var(--y-line);border-bottom:1px solid var(--y-line);scrollbar-width:thin;scrollbar-color:var(--y-line2) transparent}
    ${R} .y-groups[data-edge="top"]{-webkit-mask-image:linear-gradient(to bottom,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(to bottom,#000 calc(100% - 28px),transparent)}
    ${R} .y-groups[data-edge="middle"]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 28px,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 28px,#000 calc(100% - 28px),transparent)}
    ${R} .y-groups[data-edge="bottom"]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 28px);mask-image:linear-gradient(to bottom,transparent,#000 28px)}
    ${R} .y-groups__track{position:relative;display:grid;gap:2px;padding:4px 0}
    ${R} .y-groups__empty{padding:14px 10px 14px 30px;color:var(--y-fg3);font-size:12px}
    ${R} .y-search{position:relative;margin-bottom:8px}
    ${R} .y-search svg{position:absolute;top:50%;left:11px;width:14px;height:14px;margin-top:-7px;fill:none;stroke:var(--y-fg3);stroke-width:1.8;stroke-linecap:round;pointer-events:none}
    ${R} .y-search input{width:100%;height:34px;padding:0 12px 0 32px;border:1px solid var(--y-line);border-radius:99px;background:rgba(255,255,255,.03);color:var(--y-fg);font-size:12.5px;transition:border-color .2s,box-shadow .2s}
    ${R} .y-search input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
    ${R} .y-search input::placeholder{color:var(--y-fg3)}
    ${R} .y-search input:focus{outline:none;border-color:var(--y-vio);box-shadow:0 0 0 3px rgba(128,96,224,.22)}
    ${R} .y-groups[aria-disabled="true"]{cursor:progress}
    ${R} .y-rail{position:absolute;top:24px;bottom:24px;left:13px;width:1px;background:repeating-linear-gradient(to bottom,var(--y-line2) 0 3px,transparent 3px 7px);pointer-events:none}
    ${R} .y-trail{position:absolute;left:12px;width:3px;border-radius:3px;background:linear-gradient(to bottom,var(--y-cyan),var(--y-vio),var(--y-mag));opacity:0;box-shadow:0 0 12px rgba(224,96,192,.7);pointer-events:none}
    ${R} .y-comet{position:absolute;top:0;left:7.5px;width:12px;height:12px;border-radius:50%;background:radial-gradient(circle at 35% 35%,#fff 0 18%,var(--y-mag) 45%,var(--y-vio) 100%);box-shadow:0 0 0 3px rgba(224,96,192,.18),0 0 16px 2px rgba(224,96,192,.75);pointer-events:none;z-index:1}
    ${R} .y-comet:after{position:absolute;inset:-6px;border:1.5px solid var(--y-mag);border-radius:50%;opacity:0;content:""}
    ${R} .y-comet[data-pending="true"]:after{animation:y-sonar 1.1s var(--y-ease) infinite}
    ${R} .y-comet[data-landed="true"]:after{animation:y-sonar .7s var(--y-ease) 1}
    @keyframes y-sonar{0%{opacity:.9;transform:scale(.5)}100%{opacity:0;transform:scale(2.1)}}
    ${R} .y-group{position:relative;display:flex;align-items:center;gap:10px;min-height:38px;padding:0 10px 0 30px;border-radius:12px;text-align:left;color:var(--y-fg2);transition:color .25s,background .25s}
    ${R} .y-group:hover:not(:disabled){background:rgba(255,255,255,.035);color:var(--y-fg)}
    ${R} .y-group[aria-checked="true"]{background:linear-gradient(90deg,rgba(128,96,224,.16),rgba(128,96,224,0) 75%);color:var(--y-fg)}
    ${R} .y-group__node{position:absolute;top:50%;left:10px;width:7px;height:7px;margin-top:-3.5px;border:1px solid var(--y-fg3);border-radius:50%;background:var(--y-bg2);transition:border-color .25s}
    ${R} .y-group:hover .y-group__node{border-color:var(--y-fg2)}
    ${R} .y-group__name{min-width:0;flex:1 1 auto;overflow:hidden;font-weight:550;text-overflow:ellipsis;white-space:nowrap}
    ${R} .y-group[aria-checked="true"] .y-group__name{font-weight:700}
    ${R} .y-group__ratio{flex:0 0 auto;color:var(--y-fg3);font:500 11px/1 var(--y-mono)}
    ${R} .y-group[aria-checked="true"] .y-group__ratio{color:var(--y-fg2)}
    ${R} .y-group__ratio[data-cheap="true"]{color:var(--y-cyan)}
    ${R} .y-group__tag{flex:0 0 auto;font:600 10px/1 var(--y-mono);letter-spacing:.04em}
    ${R} .y-group__tag:empty{display:none}
    ${R} .y-group[data-state="current"] .y-group__tag{color:transparent;background:var(--y-grad);-webkit-background-clip:text;background-clip:text}
    ${R} .y-group[data-state="pending"] .y-group__tag{color:var(--y-fg3);animation:y-blink 1s steps(2) infinite}
    @keyframes y-blink{50%{opacity:.35}}
    ${R} .y-group[data-failed="true"]{animation:y-shake .45s var(--y-ease)}
    @keyframes y-shake{20%{transform:translateX(-5px)}40%{transform:translateX(5px)}60%{transform:translateX(-2px)}80%{transform:translateX(2px)}}

    ${R} .y-notice{position:relative;margin:12px 0 0;padding:9px 12px 9px 14px;border-radius:12px;background:rgba(255,255,255,.04);color:var(--y-fg2);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
    ${R} .y-notice:before{position:absolute;top:10px;bottom:10px;left:0;width:2px;border-radius:2px;background:var(--y-grad);content:""}
    ${R} .y-notice[data-error="true"]{background:rgba(242,180,92,.08);color:var(--y-amber)}
    ${R} .y-notice[data-error="true"]:before{background:var(--y-amber)}
    ${R} .y-notice--wallet{margin:0}
    ${R} .y-button{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:42px;padding:0 16px;border-radius:99px;font-weight:650;font-size:13px;transition:transform .2s var(--y-ease),box-shadow .3s var(--y-ease),filter .2s,background .2s}
    ${R} .y-button:active:not(:disabled){transform:scale(.97)}
    ${R} .y-button:disabled{opacity:.45}
    ${R} .y-button--primary{background:var(--y-fg);color:#0a0a0f;box-shadow:0 10px 40px -10px rgba(224,96,192,.55),inset 0 0 0 1px rgba(255,255,255,.2)}
    ${R} .y-button--primary:disabled{opacity:1;background:rgba(255,255,255,.06);color:var(--y-fg3);box-shadow:inset 0 0 0 1px var(--y-line)}
    ${R} .y-button--primary:hover:not(:disabled){box-shadow:0 14px 44px -8px rgba(224,96,192,.75),inset 0 0 0 1px rgba(255,255,255,.2)}
    ${R} .y-button--primary svg{transition:transform .3s var(--y-ease)}
    ${R} .y-button--primary:hover:not(:disabled) svg{transform:translate(2px,-2px)}
    ${R} .y-button--accent{background:var(--y-grad);color:#fff;box-shadow:0 10px 30px -10px rgba(128,96,224,.8)}
    ${R} .y-button--accent:hover:not(:disabled){filter:brightness(1.1)}
    ${R} .y-button--quiet{border:1px solid var(--y-line2);background:rgba(255,255,255,.03);color:var(--y-fg)}
    ${R} .y-button--quiet:hover:not(:disabled){background:rgba(255,255,255,.07)}
    ${R} .y-button--wide{width:100%}
    ${R} .y-button svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
    ${R} .y-apply{margin-top:12px}
    ${R} .y-takeover{margin-top:12px}
    ${R} .y-actions{display:grid;gap:6px;margin-top:16px}
    ${R} .y-recharge{display:grid;gap:10px;padding:0}
    ${R} .y-recharge__title{display:none}
    ${R} .y-recharge__field{display:grid;gap:6px;color:var(--y-fg3);font:500 10px/1.4 var(--y-mono)}
    ${R} .y-recharge__input,${R} .y-recharge__select{width:100%;height:36px;padding:0 10px;border:1px solid var(--y-line2);border-radius:10px;background:rgba(7,7,11,.6);color:var(--y-fg);font-size:12px}
    ${R} .y-recharge__input:focus,${R} .y-recharge__select:focus{outline:none;border-color:var(--y-vio);box-shadow:0 0 0 3px rgba(128,96,224,.2)}
    ${R} .y-recharge__estimate{display:flex;justify-content:space-between;gap:8px;color:var(--y-fg3);font-size:11px}
    ${R} .y-recharge__estimate strong{color:var(--y-fg2);font-weight:650}
    ${R} .y-recharge__payment{display:grid;gap:8px;padding-top:8px;border-top:1px solid var(--y-line);color:var(--y-fg2);font-size:11px}
    ${R} .y-recharge__payment[hidden]{display:none}
    ${R} .y-link{justify-self:center;padding:6px 10px;border-radius:99px;color:var(--y-fg3);font-size:11.5px;transition:color .2s}
    ${R} .y-link:hover:not(:disabled){color:var(--y-red)}
    ${R} .y-confirm{margin-top:14px;padding:14px;border:1px solid rgba(255,138,122,.3);border-radius:16px;background:rgba(255,138,122,.05)}
    ${R} .y-confirm p{margin:0;color:var(--y-fg2);font-size:12px;line-height:1.55}
    ${R} .y-confirm div{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
    ${R} .y-confirm .y-button{min-height:34px;padding:0 14px;font-size:12px}
    ${R} .y-button--danger{background:var(--y-red);color:#1a0806}

    ${R} .y-auth{display:grid;gap:14px;padding-top:6px}
    ${R} .y-auth__intro h2{margin:0;font-size:26px;font-weight:850;letter-spacing:-.03em;line-height:1.15}
    ${R} .y-auth__intro p{margin:6px 0 0;color:var(--y-fg3);font:500 11px/1.4 var(--y-mono)}
    ${R} .y-tabs{position:relative;display:grid;grid-template-columns:1fr 1fr;padding:4px;border:1px solid var(--y-line);border-radius:99px;background:rgba(255,255,255,.025)}
    ${R} .y-tabs:before{position:absolute;top:3px;bottom:3px;left:3px;width:calc(50% - 3px);border:1px solid rgba(224,96,192,.45);border-radius:99px;background:linear-gradient(100deg,rgba(224,96,192,.32),rgba(128,96,224,.32));content:"";transition:transform .45s var(--y-ease)}
    ${R} .y-tabs[data-mode="register"]:before{transform:translateX(100%)}
    ${R} .y-tabs button{position:relative;min-height:30px;border-radius:99px;color:var(--y-fg3);font-size:12.5px;font-weight:650;transition:color .25s}
    ${R} .y-tabs button[aria-selected="true"]{color:var(--y-fg)}
    ${R} .y-tabs button:disabled:not([aria-selected="true"]){opacity:.5}
    ${R} .yisama-auth-form{display:grid;gap:12px;margin:0}
    ${R} .yisama-auth-form h2{margin:0;font-size:18px;font-weight:800;letter-spacing:-.02em}
    ${R} .yisama-field{display:grid;gap:6px}
    ${R} .yisama-field label{color:var(--y-fg2);font-size:11.5px;font-weight:550}
    ${R} .yisama-auth-form input{width:100%;min-width:0;height:40px;padding:0 13px;border:1px solid var(--y-line2);border-radius:12px;background:rgba(7,7,11,.6);color:var(--y-fg);transition:border-color .2s,box-shadow .2s}
    ${R} .yisama-auth-form input:hover:not(:disabled){border-color:rgba(255,255,255,.22)}
    ${R} .yisama-auth-form input:focus{outline:none;border-color:var(--y-vio);box-shadow:0 0 0 3px rgba(128,96,224,.25)}
    ${R} .yisama-auth-form input:disabled{opacity:.5}
    ${R} .yisama-verification-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px}
    ${R} .yisama-verification-row .y-button{min-height:40px;padding:0 13px;font-size:12px}
    ${R} .y-reset-row{display:flex;align-items:center;min-width:0;border:1px solid var(--y-line2);border-radius:12px;background:rgba(7,7,11,.6)}
    ${R} .y-reset-row:focus-within{border-color:var(--y-vio);box-shadow:0 0 0 3px rgba(128,96,224,.25)}
    ${R} .yisama-auth-form .y-reset-row input{flex:1;height:38px;border:0;border-radius:0;background:transparent;box-shadow:none}
    ${R} .y-reset-row input::-ms-reveal{display:none}
    ${R} .y-reset-prefix{flex:none;margin-inline-start:12px;padding-inline-end:10px;border-inline-end:1px solid var(--y-line2);color:var(--y-fg2);font-size:12px}
    ${R} .y-reset-row .y-reset-send{flex:0 0 92px;min-height:28px;margin-inline-end:4px;padding:0 4px;border:0;border-inline-start:1px solid var(--y-line2);border-radius:0;background:transparent;color:var(--y-fg2);font-size:11px;white-space:nowrap}
    ${R} .y-reset-toggle{display:grid;place-items:center;flex:0 0 36px;height:36px;color:var(--y-fg2);border-radius:8px}
    ${R} .y-reset-toggle:hover:not(:disabled){color:var(--y-fg)}
    ${R} .y-reset-toggle svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
    ${R} .yisama-auth-form .y-button--wide{margin-top:4px}
    ${R} .yisama-auth-form .y-notice{margin:0}
    ${R} .y-oauth{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
    ${R} .y-oauth .y-button{min-width:0;height:42px;padding:0 8px;border-radius:8px;white-space:normal;line-height:1.3}
    ${R} .y-oauth-pending{display:grid;gap:10px}
    ${R} .y-oauth-pending p{margin:0;color:var(--y-fg2);font-size:13px;line-height:1.5}
    @media (max-height:540px){${R} .y-balance{font-size:32px}${R} .y-meter{padding-bottom:12px}${R} .y-group{min-height:34px}}
    @media (prefers-reduced-motion:reduce){${R} *,${R} *:before,${R} *:after{animation:none!important;transition:none!important}}
  `
  root.append(style, defs)

  const badge = el('button', {
    type: 'button', className: 'yisama-badge', 'aria-label': '打开 yisama 无限助手', 'aria-expanded': 'false',
    'data-testid': 'assistant-badge',
  })
  const badgeText = el('span', { className: 'yisama-badge__text', 'data-testid': 'badge-balance' }, '登录')
  const badgeStale = el('span', { className: 'yisama-badge__stale', hidden: '', title: '余额可能已过期', 'aria-label': '余额可能已过期', 'data-testid': 'badge-stale' })
  badge.append(fillMark(brandMark('yisama-badge__mark')), badgeText, badgeStale)

  const panel = el('aside', {
    className: 'yisama-panel', role: 'dialog', 'aria-label': 'yisama 无限助手', 'aria-modal': 'false',
    hidden: '', 'data-testid': 'assistant-panel',
  })
  const header = el('header', { className: 'y-head' })
  const wordmark = el('div', { className: 'y-wordmark' })
  wordmark.append(el('strong', {}, 'YisamaAPI'), el('small', {}, '无限助手'))
  const updateButton = el('button', {
    type: 'button', className: 'y-icon', title: '检查更新', 'aria-label': '检查更新', 'data-testid': 'update',
  })
  updateButton.append(svg('0 0 24 24', [
    { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3' },
  ]))
  const refreshButton = el('button', {
    type: 'button', className: 'y-icon', title: '刷新账户状态', 'aria-label': '刷新账户状态', 'data-testid': 'refresh',
  })
  refreshButton.append(svg('0 0 24 24', [{ d: 'M20 11a8 8 0 1 0-2.3 5.7' }, { d: 'M20 5v6h-6' }]))
  const closeButton = el('button', {
    type: 'button', className: 'y-icon', title: '关闭', 'aria-label': '关闭', 'data-testid': 'close',
  })
  closeButton.append(svg('0 0 24 24', [{ d: 'M6 6l12 12M18 6L6 18' }]))
  header.append(fillMark(brandMark('y-head__mark')), wordmark, updateButton, refreshButton, closeButton)

  const content = el('div', { className: 'y-body' })
  const updateConfirmation = el('section', {
    className: 'y-confirm y-update', hidden: '', 'data-testid': 'update-confirmation',
  })
  const updateHeading = el('h3', {}, '检查更新')
  const updateDescription = el('p', { role: 'status', 'data-testid': 'update-description' })
  const updateConsent = restartConsent('update-allow-interrupt')
  const updateActions = el('div')
  const cancelUpdate = el('button', {
    type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'cancel-update',
  }, '取消')
  const confirmUpdate = el('button', {
    type: 'button', className: 'y-button y-button--accent', 'data-testid': 'confirm-update',
  }, '更新并重启 Codex')
  updateActions.append(cancelUpdate, confirmUpdate)
  updateConfirmation.append(updateHeading, updateDescription, updateConsent.label, updateActions)
  const balance = el('section', { className: 'y-meter', 'aria-label': '账户' })
  const quotaExplanation = () => state.balanceMode === 'settled'
    ? '已结算余额不扣除进行中请求的预扣，实际费用结算后自动更新；额度校验仍以后台可用余额为准。'
    : '当前服务端返回可用余额，可能包含进行中请求的预扣；最终费用以调用日志为准。'
  const meterTop = el('div', { className: 'y-kicker' })
  const account = el('strong', { 'data-testid': 'username', title: '账号' })
  const balanceLabel = el('span', {}, 'Balance · 余额')
  meterTop.append(balanceLabel, account)
  const meterValue = el('div', { className: 'y-meter__value' })
  const balanceValue = el('strong', { className: 'y-balance', 'data-testid': 'panel-balance' }, '—')
  const balanceStale = el('small', { hidden: '', 'data-testid': 'stale-note' }, '余额可能已过期')
  meterValue.append(balanceValue, balanceStale)
  const statusLine = el('div', { className: 'y-status', role: 'status', 'data-testid': 'status-line' })
  const statusPill = el('span', { className: 'y-pill', 'aria-hidden': 'true' }, 'LIVE')
  const statusText_ = el('span', {}, '正在读取账户状态')
  statusLine.append(statusPill, statusText_)
  const quotaNote = el('small', { className: 'y-quota-note', 'data-testid': 'quota-note' })
  balance.append(meterTop, meterValue, quotaNote, statusLine)

  const fields = el('section', { className: 'y-fields', hidden: '' })
  const groupLabel = el('div', { className: 'y-section-label', id: 'yisama-assistant-group-label' })
  const groupCount = el('span', { className: 'y-section-hint' }, '点选即切换')
  groupLabel.append(el('span', {}, 'Models · 模型'), groupCount)
  const groupSearch = el('label', { className: 'y-search', hidden: '' })
  const groupSearchInput = el('input', { type: 'search', placeholder: '搜索模型', 'aria-label': '搜索模型', 'data-testid': 'group-search', autocomplete: 'off', maxlength: 60 })
  groupSearch.append(svg('0 0 24 24', [{ d: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4' }]), groupSearchInput)
  const groupSelect = el('div', {
    className: 'y-groups', role: 'radiogroup', 'aria-labelledby': 'yisama-assistant-group-label',
    'data-testid': 'group-select', 'data-value': '', 'aria-disabled': 'false',
  })
  const groupRail = el('span', { className: 'y-rail', 'aria-hidden': 'true' })
  const groupTrail = el('span', { className: 'y-trail', 'aria-hidden': 'true' })
  const groupComet = el('span', { className: 'y-comet', 'aria-hidden': 'true', hidden: '' })
  const groupTrack = el('div', { className: 'y-groups__track' })
  const groupEmpty = el('div', { className: 'y-groups__empty', hidden: '' }, '没有匹配的模型')
  groupTrack.append(groupRail, groupTrail, groupComet)
  groupSelect.append(groupTrack, groupEmpty)
  const applyButton = el('button', {
    type: 'button', className: 'y-button y-button--accent y-button--wide y-apply', 'data-testid': 'apply-selection',
  }, '使用此模型')
  const takeoverButton = el('button', {
    type: 'button', className: 'y-button y-button--accent y-button--wide y-takeover', 'data-testid': 'takeover',
  }, '重启 Codex 并应用登录')
  takeoverButton.append(svg('0 0 24 24', [{ d: 'M5 12h13M13 6l6 6-6 6' }]))
  const nativeReloadButton = el('button', {
    type: 'button', className: 'y-button y-button--accent y-button--wide y-takeover',
    'data-testid': 'native-reload', hidden: '',
  }, '刷新并加载控件')
  const restartConfirmation = el('section', { className: 'y-confirm', hidden: '', 'data-testid': 'restart-confirmation' })
  const restartConfirmationText = el('p', {}, '将应用当前登录和模型配置，并自动关闭、重新打开 Codex。请先保存草稿并等待任务完成。')
  const takeoverConsent = restartConsent('restart-allow-interrupt')
  const restartActions = el('div')
  const cancelRestart = el('button', { type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'cancel-restart' }, '取消')
  const confirmRestart = el('button', { type: 'button', className: 'y-button y-button--accent', 'data-testid': 'confirm-restart' }, '确认并自动重启')
  restartActions.append(cancelRestart, confirmRestart)
  restartConfirmation.append(restartConfirmationText, takeoverConsent.label, restartActions)
  fields.append(groupLabel, groupSearch, groupSelect, applyButton, takeoverButton, nativeReloadButton, restartConfirmation)

  const notice = el('div', { className: 'y-notice', role: 'status', hidden: '', 'data-testid': 'message' })

  const actions = el('section', { className: 'y-actions', hidden: '' })
  const rechargeButton = el('button', { type: 'button', className: 'y-button y-button--primary y-button--wide', 'data-testid': 'recharge' }, '充值')
  rechargeButton.append(svg('0 0 24 24', [{ d: 'M8 16L16 8M9 8h7v7' }]))
  const rechargePanel = el('section', { className: 'y-recharge', hidden: '', 'data-testid': 'recharge-panel' })
  const rechargeTitle = el('div', { className: 'y-recharge__title' })
  rechargeTitle.append(el('span', {}, '充值'))
  const rechargeAmountInput = el('input', {
    className: 'y-recharge__input', type: 'number', min: '1', step: '1', placeholder: '请输入充值额度',
    'aria-label': '充值金额', 'data-testid': 'recharge-amount',
  })
  const rechargeAmountField = el('label', { className: 'y-recharge__field' })
  rechargeAmountField.append(el('span', {}, '充值额度'), rechargeAmountInput)
  const rechargeMethodSelect = el('select', { className: 'y-recharge__select', 'aria-label': '支付方式', 'data-testid': 'recharge-method' })
  const rechargeMethodField = el('label', { className: 'y-recharge__field' })
  rechargeMethodField.append(el('span', {}, '支付方式'), rechargeMethodSelect)
  const rechargeEstimate = el('div', { className: 'y-recharge__estimate' })
  const rechargeEstimateLabel = el('span', {}, '预计支付')
  const rechargeEstimateValue = el('strong', { 'data-testid': 'recharge-payment-amount' }, '—')
  rechargeEstimate.append(rechargeEstimateLabel, rechargeEstimateValue)
  const rechargeSubmit = el('button', {
    type: 'button', className: 'y-button y-button--accent y-button--wide', 'data-testid': 'recharge-submit',
  }, '创建订单')
  const rechargePayment = el('div', { className: 'y-recharge__payment', hidden: '', 'data-testid': 'recharge-payment' })
  const rechargePaymentText = el('span')
  const rechargePaymentButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet y-button--wide', 'data-testid': 'continue-payment',
  }, '继续支付')
  rechargePayment.append(rechargePaymentText, rechargePaymentButton)
  rechargePanel.append(rechargeTitle, rechargeAmountField, rechargeMethodField,
    rechargeEstimate, rechargeSubmit, rechargePayment)
  const walletTabs = el('div', { className: 'y-tabs', role: 'tablist', 'data-tab': 'pay', 'data-testid': 'wallet-tabs' })
  const payTab = el('button', { type: 'button', className: 'y-tab', role: 'tab', 'data-testid': 'tab-pay' }, '在线支付')
  const redeemTab = el('button', { type: 'button', className: 'y-tab', role: 'tab', 'data-testid': 'tab-redeem' }, '兑换码')
  walletTabs.append(payTab, redeemTab)
  const redeemPane = el('section', { className: 'y-redeem', hidden: '', 'data-testid': 'redeem-pane' })
  const redeemInput = el('input', {
    className: 'y-recharge__input', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '128',
    placeholder: '粘贴兑换码', 'aria-label': '兑换码', 'data-testid': 'redeem-code',
  })
  const redeemSubmit = el('button', {
    type: 'button', className: 'y-button y-button--accent y-button--wide', 'data-testid': 'redeem-submit',
  }, '兑换')
  const shopLink = el('a', {
    className: 'y-shop', href: SHOP_URL, target: '_blank', rel: 'noopener noreferrer', 'data-testid': 'shop-link',
  })
  const shopText = el('span')
  shopText.append(el('b', {}, '没有兑换码？去小铺购买'), el('small', {}, '支持微信、支付宝，面额 10 / 20 / 30 / 50'))
  shopLink.append(shopText, svg('0 0 24 24', [{ d: 'M8 16L16 8M9 8h7v7' }]))
  redeemPane.append(redeemInput, redeemSubmit, shopLink)
  const helpButton = el('button', { type: 'button', className: 'y-help', 'data-testid': 'help' }, '遇到问题？加入交流群')
  helpButton.prepend(svg('0 0 24 24', [{ d: 'M12 21a9 9 0 1 0-8-4.9L3 21l4.2-1A9 9 0 0 0 12 21z' }, { d: 'M9.5 9.5a2.5 2.5 0 1 1 3.4 2.3c-.6.3-.9.8-.9 1.4M12 16.5h.01' }]))
  const restoreButton = el('button', { type: 'button', className: 'y-link', 'data-testid': 'restore' }, '退出登录并恢复原配置')
  const version = typeof options.version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(options.version)
    ? `v.${options.version}` : ''
  const versionLabel = el('span', {
    className: 'y-version', 'data-testid': 'assistant-version', title: `当前版本 ${version}`,
  }, version)
  const accountFooter = el('div', { className: 'y-account-footer' })
  accountFooter.append(restoreButton, versionLabel)
  const nativeCheckButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet y-button--wide',
    'data-testid': 'codex-check', title: '检查 Fast 和 Ultra',
  }, 'Codex 自检')
  const nativeCheckPanel = el('section', {
    className: 'y-native-check', hidden: '', 'data-testid': 'codex-check-panel', 'aria-label': 'Codex 自检',
  })
  const nativeCheckResult = el('p', { role: 'status', 'data-testid': 'codex-check-result' })
  const nativeCheckActions = el('div', { className: 'y-native-check__actions' })
  const nativeCheckClose = el('button', {
    type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'codex-check-close',
  }, '收起')
  nativeCheckActions.append(nativeCheckClose)
  const nativeRepairConfirmation = el('section', {
    className: 'y-native-check__confirmation', hidden: '', 'data-testid': 'codex-repair-confirmation',
  })
  const nativeRepairConfirmText = el('p', { 'data-testid': 'codex-check-cost' },
    '自检会消耗一定额度，是否继续？')
  const nativeRepairConfirmActions = el('div', { className: 'y-native-check__actions' })
  const nativeRepairCancel = el('button', {
    type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'codex-repair-cancel',
  }, '取消')
  const nativeRepairConfirm = el('button', {
    type: 'button', className: 'y-button y-button--accent', 'data-testid': 'codex-repair-confirm',
  }, '确定')
  nativeRepairConfirmActions.append(nativeRepairCancel, nativeRepairConfirm)
  nativeRepairConfirmation.append(nativeRepairConfirmText, nativeRepairConfirmActions)
  nativeCheckPanel.append(nativeCheckResult, nativeCheckActions, nativeRepairConfirmation)
  actions.append(rechargeButton, nativeCheckButton, nativeCheckPanel, helpButton, accountFooter)
  const confirmation = el('section', { className: 'y-confirm', hidden: '', 'data-testid': 'restore-confirmation' })
  const confirmationText = el('p', {}, '将退出 yisama 登录、停用助手线路，并恢复使用助手之前的配置。确认后会自动关闭并重新打开 Codex，请先保存草稿并等待任务完成。')
  const restoreConsent = restartConsent('restore-allow-interrupt')
  const confirmationActions = el('div')
  const cancelRestore = el('button', { type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'cancel-restore' }, '取消')
  const confirmRestore = el('button', { type: 'button', className: 'y-button y-button--danger', 'data-testid': 'confirm-restore' }, '确认退出并重启')
  confirmationActions.append(cancelRestore, confirmRestore)
  confirmation.append(confirmationText, restoreConsent.label, confirmationActions)

  const loggedOut = el('section', { className: 'y-auth', 'data-testid': 'logged-out' })
  const authIntro = el('div', { className: 'y-auth__intro' })
  const authTitle = el('h2')
  authTitle.append(document.createTextNode('一个账号，'), el('br'), el('span', { className: 'y-grad-text' }, '通往所有模型。'))
  authIntro.append(authTitle, el('p', {}, '与 api.yisama.asia 账号互通'))
  const authTabs = el('div', { className: 'y-tabs', role: 'tablist', 'aria-label': '账号', 'data-testid': 'auth-tabs', 'data-mode': 'login' })
  const loginTab = el('button', { type: 'button', role: 'tab', 'aria-selected': 'true', 'data-testid': 'login-tab' }, '登录')
  const registerTab = el('button', { type: 'button', role: 'tab', 'aria-selected': 'false', 'data-testid': 'register-tab' }, '注册')
  authTabs.append(loginTab, registerTab)
  const authForm = el('form', { className: 'yisama-auth-form', 'data-testid': 'auth-form' })
  const oauthButtons = el('div', { className: 'y-oauth', hidden: '', 'data-testid': 'oauth-buttons' })
  const googleLoginButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet', hidden: '', 'data-testid': 'google-login',
  }, 'Google 登录')
  const githubLoginButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet', hidden: '', 'data-testid': 'github-login',
  }, 'GitHub 登录')
  oauthButtons.append(googleLoginButton, githubLoginButton)
  const oauthPending = el('section', {
    className: 'y-oauth-pending', hidden: '', 'data-testid': 'oauth-pending',
  })
  const oauthPendingText = el('p', { role: 'status', 'data-testid': 'oauth-status' })
  const oauthCancelButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'oauth-cancel',
  }, '取消登录')
  oauthPending.append(oauthPendingText, oauthCancelButton)
  const inputField = (name, label, attributes) => {
    const field = el('div', { className: 'yisama-field' })
    const id = `yisama-auth-${name}`
    const input = el('input', { id, name, 'data-testid': `auth-${name}`, ...attributes })
    const caption = el('label', { for: id }, label)
    field.append(caption, input)
    return { field, input, caption }
  }
  const usernameField = inputField('username', '用户名或邮箱', { type: 'text', autocomplete: 'username', maxlength: 200, required: '' })
  const passwordField = inputField('password', '密码', { type: 'password', autocomplete: 'current-password', maxlength: 1024, required: '' })
  const forgotPasswordButton = el('button', {
    type: 'button', className: 'y-link', title: '找回密码',
    'data-testid': 'forgot-password',
  }, '忘记密码？')
  const confirmField = inputField('confirm-password', '确认密码', { type: 'password', autocomplete: 'new-password', maxlength: 20 })
  const emailField = inputField('email', '邮箱', { type: 'email', autocomplete: 'email', maxlength: 254 })
  const verificationField = inputField('verification-code', '邮箱验证码', { type: 'text', autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: 6 })
  const verificationRow = el('div', { className: 'yisama-verification-row' })
  const sendVerificationButton = el('button', { type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'send-verification' }, '发送验证码')
  const smsAgreement = el('input', { type: 'checkbox', 'data-testid': 'sms-agreement' })
  const smsAgreementLabel = el('label', { hidden: '' }, '同意使用手机号创建账号')
  smsAgreementLabel.prepend(smsAgreement)
  verificationRow.append(verificationField.input, sendVerificationButton)
  verificationField.field.append(verificationRow)
  const loginButton = el('button', { type: 'submit', className: 'y-button y-button--accent y-button--wide', 'data-testid': 'login' }, '登录')
  authForm.append(usernameField.field, passwordField.field, forgotPasswordButton,
    confirmField.field, emailField.field, verificationField.field, smsAgreementLabel, loginButton)
  const twoFactorForm = el('form', { className: 'yisama-auth-form', hidden: '', 'data-testid': 'two-factor-form' })
  const twoFactorField = inputField('two-factor', '二次验证码或备用码', { type: 'text', autocomplete: 'one-time-code', maxlength: 100, required: '' })
  const twoFactorButton = el('button', { type: 'submit', className: 'y-button y-button--accent y-button--wide', 'data-testid': 'verify-login' }, '验证并登录')
  const backToLogin = el('button', { type: 'button', className: 'y-button y-button--quiet y-button--wide', 'data-testid': 'back-to-login' }, '返回登录')
  twoFactorForm.append(el('h2', {}, '二次验证'), twoFactorField.field, twoFactorButton, backToLogin)
  const passwordResetForm = el('form', { className: 'yisama-auth-form', hidden: '', 'data-testid': 'password-reset-form' })
  const passwordResetEmail = inputField('reset-email', '注册邮箱', { type: 'email', autocomplete: 'email', maxlength: 254, required: '' })
  const resetPhonePrefix = el('span', { className: 'y-reset-prefix', hidden: '', 'aria-hidden': 'true' }, '+86')
  const resetIdentifierRow = el('div', { className: 'y-reset-row', 'data-testid': 'reset-identifier-row' })
  resetIdentifierRow.append(resetPhonePrefix, passwordResetEmail.input)
  passwordResetEmail.field.append(resetIdentifierRow)
  const passwordResetCode = inputField('reset-code', '邮箱验证码', {
    type: 'text', inputmode: 'numeric', pattern: '[0-9]{6}', autocomplete: 'one-time-code', maxlength: 6, required: '',
  })
  const passwordResetCodeRow = el('div', { className: 'y-reset-row', 'data-testid': 'reset-code-row' })
  const sendPasswordResetButton = el('button', {
    type: 'button', className: 'y-button y-button--quiet y-reset-send', 'data-testid': 'send-password-reset-verification',
  }, '发送验证码')
  passwordResetCodeRow.append(passwordResetCode.input, sendPasswordResetButton)
  passwordResetCode.field.append(passwordResetCodeRow)
  const passwordResetPassword = inputField('reset-password', '新密码', { type: 'password', autocomplete: 'new-password', minlength: 8, maxlength: 20, required: '' })
  const passwordResetConfirm = inputField('reset-confirm-password', '确认新密码', { type: 'password', autocomplete: 'new-password', minlength: 8, maxlength: 20, required: '' })
  const resetPasswordToggles = [passwordResetPassword, passwordResetConfirm].map(({ field, input }, index) => {
    const row = el('div', { className: 'y-reset-row' })
    const button = el('button', { type: 'button', className: 'y-reset-toggle', 'aria-controls': input.id })
    const subject = index === 0 ? '新密码' : '确认新密码'
    const setVisible = (visible) => {
      input.type = visible ? 'text' : 'password'
      const label = `${visible ? '隐藏' : '显示'}${subject}`
      button.setAttribute('aria-label', label)
      button.title = label
      /*! Lucide Eye and EyeOff, Copyright (c) 2026 Lucide Icons and Contributors.
       * Permission to use, copy, modify, and/or distribute this software for any
       * purpose with or without fee is hereby granted, provided that the above
       * copyright notice and this permission notice appear in all copies.
       * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
       * WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
       * MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
       * ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
       * WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
       * ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
       * OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE. */
      button.replaceChildren(svg('0 0 24 24', visible ? [
        { d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0' },
        { tag: 'circle', cx: 12, cy: 12, r: 3 },
      ] : [
        { d: 'M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49' },
        { d: 'M14.084 14.158a3 3 0 0 1-4.242-4.242' },
        { d: 'M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143' },
        { d: 'm2 2 20 20' },
      ]))
    }
    setVisible(false)
    addListener(button, 'click', () => setVisible(input.type === 'password'))
    row.append(input, button)
    field.append(row)
    return { button, setVisible }
  })
  const passwordResetSubmit = el('button', {
    type: 'submit', className: 'y-button y-button--accent y-button--wide', 'data-testid': 'reset-password',
  }, '重置密码')
  const passwordResetBack = el('button', {
    type: 'button', className: 'y-button y-button--quiet y-button--wide', 'data-testid': 'password-reset-back',
  }, '返回登录')
  passwordResetForm.append(el('h2', {}, '找回密码'), passwordResetEmail.field, passwordResetCode.field,
    passwordResetPassword.field, passwordResetConfirm.field, passwordResetSubmit, passwordResetBack)
  loggedOut.append(authIntro, authTabs, oauthButtons, oauthPending, authForm, twoFactorForm, passwordResetForm)
  const mainView = el('section', { className: 'y-view', 'data-testid': 'main-view' })
  mainView.append(balance, fields, notice, confirmation, loggedOut, actions)
  const walletView = el('section', { className: 'y-view y-wallet', hidden: '', 'data-testid': 'wallet-page' })
  const walletHead = el('div', { className: 'y-wallet__head' })
  const walletBackButton = el('button', {
    type: 'button', className: 'y-icon y-wallet__back', title: '返回助手', 'aria-label': '返回助手', 'data-testid': 'wallet-back',
  })
  walletBackButton.append(svg('0 0 24 24', [{ d: 'M19 12H5M11 6l-6 6 6 6' }]))
  const walletTitle = el('div', { className: 'y-wallet__title' })
  walletTitle.append(el('h2', {}, '钱包'), el('p', {}, '输入充值额度并完成支付'))
  walletHead.append(walletBackButton, walletTitle)
  const walletBalance = el('div', { className: 'y-wallet__balance' })
  const walletBalanceDetails = el('div')
  const walletBalanceLabel = el('div', { className: 'y-wallet__balance-label' }, '余额')
  walletBalanceDetails.append(walletBalanceLabel)
  const walletBalanceValue = el('strong', { 'data-testid': 'wallet-balance' }, '—')
  walletBalanceDetails.append(walletBalanceValue)
  const walletAccount = el('span', { className: 'y-wallet__account', 'data-testid': 'wallet-account' })
  walletBalance.append(walletBalanceDetails, walletAccount)
  const walletNotice = el('div', { className: 'y-notice y-notice--wallet', role: 'status', hidden: '', 'data-testid': 'wallet-message' })
  walletView.append(walletHead, walletBalance, walletTabs, rechargePanel, redeemPane, walletNotice)
  const qqView = el('section', { className: 'y-view y-wallet', hidden: '', 'data-testid': 'qq-page' })
  const qqHead = el('div', { className: 'y-wallet__head' })
  const qqBackButton = el('button', {
    type: 'button', className: 'y-icon y-wallet__back', title: '返回', 'aria-label': '返回', 'data-testid': 'qq-back',
  })
  qqBackButton.append(svg('0 0 24 24', [{ d: 'M19 12H5M11 6l-6 6 6 6' }]))
  const qqTitle = el('div', { className: 'y-wallet__title' })
  qqTitle.append(el('h2', {}, '交流群'))
  qqHead.append(qqBackButton, qqTitle)
  const qqCard = el('div', { className: 'y-qq' })
  const qqImage = el('img', { src: QQ_GROUP.qr, alt: `${QQ_GROUP.name} 二维码`, 'data-testid': 'qq-image' })
  const qqCopy = el('button', { type: 'button', 'data-testid': 'qq-copy' }, '复制')
  const qqNumber = el('span', { className: 'y-qq__number', 'data-testid': 'qq-number' })
  qqNumber.append(el('span', {}, QQ_GROUP.number), qqCopy)
  qqCard.append(el('strong', {}, QQ_GROUP.name), qqImage, qqNumber, el('p', {}, '用手机 QQ 扫码，或搜索群号加入。使用中遇到问题，欢迎进群交流。'))
  qqView.append(qqHead, qqCard)
  content.append(mainView, walletView, qqView)
  content.prepend(updateConfirmation)
  panel.append(header, content)
  const gate = el('div', { className: 'yisama-gate', hidden: '', 'data-testid': 'login-gate' })
  const gateTip = el('div', { className: 'yisama-gate__tip' })
  const gateText = el('p', {})
  gateText.append('页面上 OpenAI 的 ', el('s', {}, 'Sign in'), ' 在国内无法使用。请在右侧登录或注册，登录后即可使用。')
  const gateOk = el('button', { type: 'button', className: 'yisama-gate__ok', 'data-testid': 'login-gate-dismiss' }, '知道了，不再提示')
  gateTip.append(el('span', { className: 'yisama-gate__step' }, '首次使用'), el('strong', {}, '用 YisamaAPI 账号登录'), gateText, gateOk)
  gate.append(gateTip)
  const updateNotice = el('section', {
    className: 'y-update-notice', role: 'status', hidden: '', 'data-testid': 'update-notice',
    'aria-label': '无限助手有新版本',
  })
  const updateNoticeText = el('p')
  const updateLater = el('button', {
    type: 'button', className: 'y-button y-button--quiet', 'data-testid': 'update-later',
  }, '稍后')
  const updateView = el('button', {
    type: 'button', className: 'y-button y-button--accent', 'data-testid': 'update-view',
  }, '查看更新')
  const updateNoticeActions = el('footer')
  updateNoticeActions.append(updateLater, updateView)
  updateNotice.append(el('strong', {}, '无限助手有新版本'), updateNoticeText, updateNoticeActions)
  root.append(gate, badge, panel, updateNotice)
  document.documentElement.appendChild(root)

  const publicState = (data) => ({
    loggedIn: data?.loggedIn === true,
    configured: data?.configured === true,
    username: cleanText(data?.username, 120),
    quota: cleanText(data?.quota, 80),
    balanceMode: data?.balanceMode === 'settled' ? 'settled' : 'available',
    pendingSettlement: data?.balanceMode === 'settled' && data?.pendingSettlement === true,
    group: cleanText(data?.group, 200),
    groupLabel: cleanText(data?.groupLabel, 200),
    groups: selectValues(data?.groups, (group) => {
      const value = cleanText(group?.value, 200)
      const label = cleanText(group?.label, 200)
      const ratio = typeof group?.ratio === 'number' && Number.isFinite(group.ratio) ? String(group.ratio) : cleanText(group?.ratio, 16)
      return value && label ? { value, label, ratio } : null
    }),
    model: cleanText(data?.model, 200),
    models: selectValues(data?.models, (model) => cleanText(model, 200)),
    message: cleanText(data?.message),
    restartRequired: data?.restartRequired === true,
    setupPending: data?.setupPending === true,
  })
  const nativeCheckMessages = {
    ready: '自检通过。',
    repairable: '未完成修复，请更新无限助手后重试。',
    repairing: '正在修复…',
    unsupported: '当前版本不兼容，请更新无限助手。',
    configuration: '请先登录并应用模型。',
    'account-change': '登录已变化，请重启 Codex 后重试。',
    unavailable: '暂时无法自检，请稍后重试。',
    connection: '无法连接 Codex，请稍后重试。',
    'not-offered': '当前线路未提供 Fast 或 Ultra。',
    blocked: '请先保存草稿并等待任务结束，再重新自检。',
    error: '修复未完成，请重新自检。',
    'ai-error': '自检未完成，请检查模型和网络。',
    'quota-low': '额度不足，未完成自检。',
  }
  const normalizeNativeCheck = (data) => ({
    status: Object.hasOwn(nativeCheckMessages, data?.status) ? data.status : 'unavailable',
    canRepair: data?.status === 'repairable' && data.canRepair === true,
    summary: cleanText(data?.summary, 400),
    fast: data?.fast === true,
    ultra: data?.ultra === true,
    updates: ['launch-disabled', 'activation-unverified'].includes(data?.updates) ? data.updates : 'unknown',
  })
  const finishNativeRepair = (status) => {
    if (!state.nativeRepairAt) return
    state.nativeRepairAt = 0
    state.nativeCheck = { ...state.nativeCheck, status, canRepair: false, summary: '' }
    safe(() => window.sessionStorage.removeItem(nativeCheckKey))
  }
  const quotaLabel = () => state.quota || '—'
  // One place per kind of information: the status line carries the steady state,
  // the notice carries errors and fresh messages, and is hidden when it would repeat the status line.
  const statusText = () => {
    if (state.restarting) return '正在重启 Codex'
    if (state.nativeSync === 'pending' || state.nativeSync === 'syncing') return '正在同步 Codex 模型'
    if (state.nativeSync === 'account-change') return '登录已更新，需重启 Codex 生效'
    if (state.nativeSync === 'error') return '配置已保存，Codex 模型尚未同步。'
    if (state.nativeSync === 'unsupported') return 'Fast / Ultra 适配异常，可进行 Codex 自检'
    if (state.nativeSync === 'reload-required') return '原生模型控件待加载'
    if (state.nativeSync === 'reload-blocked') return '还有草稿或运行中的任务，尚未刷新'
    if (state.setupPending || hasActivePending('login')) return '登录成功，正在准备配置'
    if (state.pendingGroup) return '正在切换模型'
    if (state.staleQuota) return '余额暂未刷新'
    if (state.loggedIn && state.pendingSettlement) return '结算中'
    if (state.loggedIn && state.configured) return '已准备就绪'
    if (state.loggedIn) return '账户已登录，尚未准备配置'
    return '未登录'
  }
  const statusKind = () => {
    if (state.restarting) return 'busy'
    if (state.staleQuota || ['error', 'account-change', 'unsupported', 'reload-required', 'reload-blocked'].includes(state.nativeSync)) return 'warning'
    if (state.setupPending || state.pendingGroup || ['pending', 'syncing'].includes(state.nativeSync)) return 'busy'
    return state.loggedIn && state.configured ? 'normal' : 'off'
  }
  const statusPillText = { normal: 'LIVE', busy: 'SYNC', warning: 'WAIT', off: 'IDLE' }
  const noticeText = () => {
    if (state.error) return state.error
    if (state.nativeSync === 'unsupported') return '请点击下方“Codex 自检”检查 Fast / Ultra。其他助手功能仍可使用。'
    if (state.nativeSync === 'account-change') {
      if (restartConfirmation.dataset.open === 'true') return ''
      return '确认后将自动关闭并重新打开 Codex，应用当前登录和模型配置。请先保存草稿并等待任务完成。'
    }
    if (['reload-required', 'reload-blocked'].includes(state.nativeSync)) {
      return '加载 Ultra、Fast 控件需要刷新 Codex 页面。请先保存草稿并等待任务完成。'
    }
    // Steady-state phrases belong to the status line only; a pending switch makes older messages stale.
    if (!state.message || state.pendingGroup) return ''
    const plain = (text) => text.replace(/[。.]$/, '')
    return ['已准备就绪', '账户已登录', plain(statusText())].includes(plain(state.message)) ? '' : state.message
  }
  const hasActivePending = (action) => [...pending.values()].some((entry) => entry.action === action && !entry.timedOut)
  const hasForegroundPending = () => [...pending.values()].some((entry) => entry.action !== 'status' && !entry.timedOut)
  const reducedMotion = () => safe(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches, false)
  const EASE = 'cubic-bezier(.16,1,.3,1)'
  let shownQuota = null
  const setBalance = (text) => {
    if (text === shownQuota) return
    const animate = shownQuota !== null && shownQuota !== '—' && !panel.hidden && !reducedMotion()
    shownQuota = text
    balanceValue.title = `${text}。${quotaExplanation()}`
    balanceValue.dataset.long = String(text.length > 11)
    balanceValue.textContent = text
    // Animate the whole number: per-character layers would escape the gradient text clip.
    if (animate) balanceValue.animate?.([
      { transform: 'translateY(30%)', opacity: 0, filter: 'blur(5px)', backgroundPosition: '100% 0' },
      { transform: 'none', opacity: 1, filter: 'blur(0)', backgroundPosition: '0 0', offset: .55 },
      { backgroundPosition: '-100% 0' },
    ], { duration: 900, easing: EASE })
  }
  let groupKey = ''
  let shownGroup = ''
  let cometY = null
  const groupOptions = () => [...groupTrack.querySelectorAll('.y-group')]
  const SEARCH_AFTER = 7
  const updateEdges = () => {
    const scrollable = groupSelect.scrollHeight > groupSelect.clientHeight + 1
    const atTop = groupSelect.scrollTop <= 1
    const atBottom = groupSelect.scrollTop + groupSelect.clientHeight >= groupSelect.scrollHeight - 1
    groupSelect.dataset.edge = !scrollable ? '' : atTop ? 'top' : atBottom ? 'bottom' : 'middle'
  }
  const applyGroupFilter = () => {
    const query = groupSearch.hidden ? '' : groupSearchInput.value.trim().toLowerCase()
    let visible = 0
    for (const option of groupOptions()) {
      const match = !query || option.title.toLowerCase().includes(query) || option.dataset.value.toLowerCase().includes(query)
      option.hidden = !match
      if (match) visible += 1
    }
    groupEmpty.hidden = visible > 0
    groupRail.hidden = visible < 2
  }
  const ratioText = (ratio) => {
    if (!ratio) return ''
    if (Number(ratio) === 0) return '免费'
    return /^[\d.]+$/.test(ratio) ? `×${ratio}` : ratio
  }
  // A light travels along the route rail from the current stop to the chosen one.
  const moveComet = (target, instant) => {
    groupComet.hidden = false
    const to = `translateY(${target}px)`
    if (instant || cometY === null || reducedMotion()) {
      groupComet.style.transform = to
      cometY = target
      return
    }
    const from = cometY
    if (Math.abs(target - from) < 1) return
    cometY = target
    groupComet.style.transform = to
    const distance = Math.abs(target - from)
    const duration = Math.min(720, 360 + distance * 2)
    groupComet.animate?.([
      { transform: `translateY(${from}px) scale(1)` },
      { transform: `translateY(${(from + target) / 2}px) scale(.8,1.5)`, offset: .5 },
      { transform: `${to} scale(1)` },
    ], { duration, easing: EASE })
    groupTrail.style.top = `${Math.min(from, target)}px`
    groupTrail.style.height = `${distance}px`
    groupTrail.style.transformOrigin = target > from ? 'top' : 'bottom'
    groupTrail.animate?.([
      { opacity: 0, transform: 'scaleY(0)' },
      { opacity: 1, transform: 'scaleY(1)', offset: .55 },
      { opacity: 0, transform: 'scaleY(1)' },
    ], { duration: duration + 260, easing: EASE })
  }
  const renderGroups = (selected, locked) => {
    const key = JSON.stringify(state.groups)
    if (key !== groupKey) {
      groupKey = key
      groupTrack.replaceChildren(groupRail, groupTrail, groupComet)
      for (const group of state.groups) {
        const option = el('button', {
          type: 'button', role: 'radio', className: 'y-group', 'data-value': group.value, title: group.label,
        })
        const ratio = el('span', { className: 'y-group__ratio' }, ratioText(group.ratio))
        ratio.dataset.cheap = String(group.ratio !== '' && Number(group.ratio) < 1)
        option.append(
          el('span', { className: 'y-group__node', 'aria-hidden': 'true' }),
          el('span', { className: 'y-group__name' }, group.label),
          ratio,
          el('span', { className: 'y-group__tag' }),
        )
        groupTrack.appendChild(option)
      }
      cometY = null
    }
    const searchable = state.groups.length > SEARCH_AFTER
    if (groupSearch.hidden === searchable) {
      groupSearch.hidden = !searchable
      if (!searchable) groupSearchInput.value = ''
    }
    groupCount.textContent = searchable ? `共 ${state.groups.length} 条 · 点选即切换` : '点选即切换'
    applyGroupFilter()
    groupSelect.dataset.value = selected || ''
    groupSelect.setAttribute('aria-disabled', String(locked))
    let active = null
    const options = groupOptions()
    for (const option of options) {
      const value = option.dataset.value
      const checked = value === selected
      const syncing = ['pending', 'syncing'].includes(state.nativeSync)
      const stateName = value === state.pendingGroup || (syncing && value === state.group) ? 'pending'
        : value === state.group && state.configured && !['error', 'account-change'].includes(state.nativeSync) ? 'current' : ''
      option.setAttribute('aria-checked', String(checked))
      option.tabIndex = checked || (!selected && option === options[0]) ? 0 : -1
      option.disabled = locked
      option.dataset.state = stateName
      option.lastChild.textContent = stateName === 'pending' ? '切换中' : stateName === 'current' ? '使用中' : ''
      if (checked) active = option
    }
    groupComet.dataset.pending = String(Boolean(state.pendingGroup))
    if (!active || active.hidden || panel.hidden) {
      groupComet.hidden = true
      cometY = null
      if (panel.hidden) { shownGroup = ''; groupSearchInput.value = '' }
      updateEdges()
      return
    }
    if (!shownGroup) groupSelect.scrollTop = Math.max(0, active.offsetTop + active.offsetHeight / 2 - groupSelect.clientHeight / 2)
    moveComet(active.offsetTop + active.offsetHeight / 2 - 6, !shownGroup || cometY === null)
    updateEdges()
    if (shownGroup && shownGroup !== selected && !state.pendingGroup) {
      groupComet.dataset.landed = 'true'
      window.setTimeout(() => { delete groupComet.dataset.landed }, 750)
    }
    if (!state.pendingGroup) shownGroup = selected
  }
  const flagFailedGroup = (value) => {
    const option = groupOptions().find((node) => node.dataset.value === value)
    if (!option) return
    option.dataset.failed = 'true'
    window.setTimeout(() => { delete option.dataset.failed }, 500)
  }
  const rechargeValue = () => {
    const value = Number(state.rechargeAmount)
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  }
  const rechargeMethod = () => state.rechargePaymentMethod || state.rechargeInfo?.paymentMethods?.[0]?.type || ''
  const renderRecharge = (locked) => {
    const info = state.rechargeInfo
    rechargePanel.hidden = state.view !== 'wallet' || state.walletTab !== 'pay'
    if (!info) {
      rechargeMethodSelect.replaceChildren()
      rechargeEstimateValue.textContent = '—'
      rechargeSubmit.disabled = true
      rechargePayment.hidden = true
      return
    }
    const methodOptions = Array.isArray(info.paymentMethods) ? info.paymentMethods : []
    const selectedMethod = rechargeMethod()
    rechargeMethodSelect.replaceChildren(...methodOptions.map((method) =>
      el('option', { value: method.type, text: method.name })))
    rechargeMethodSelect.value = selectedMethod
    rechargeAmountInput.value = state.rechargeAmount
    rechargeAmountInput.disabled = locked
    rechargeMethodSelect.disabled = locked || !methodOptions.length
    const amount = rechargeValue()
    const minTopup = Number(methodOptions.find((method) => method.type === selectedMethod)?.minTopup ||
      info.minTopup || 0)
    rechargeEstimateLabel.textContent = minTopup && amount < minTopup ? `最低 ${minTopup}` : '预计支付'
    rechargeEstimateValue.textContent = state.rechargePaymentAmount || '—'
    // Pricing alone must not lock the button: the click that blurred the amount field is still on its way.
    rechargeSubmit.disabled = (locked && !hasActivePending('rechargeAmount')) || !amount || !selectedMethod || Boolean(minTopup && amount < minTopup) ||
      hasActivePending('rechargeInfo') || hasActivePending('rechargePay') || payAfterAmount
    rechargeSubmit.textContent = hasActivePending('rechargePay') || payAfterAmount ? '正在创建…' : '创建订单'
    const payment = state.rechargePayment
    rechargePayment.hidden = !payment?.paymentUrl
    rechargePaymentText.textContent = payment?.paymentUrl
      ? `订单已创建：${payment.amount}。请在 10 分钟内完成支付，超时请重新创建订单。` : ''
    rechargePaymentButton.disabled = locked
  }
  const margin = 8
  const placePanel = () => {
    if (panel.hidden) return
    const gap = 12
    const anchor = badge.getBoundingClientRect()
    const width = panel.offsetWidth
    const above = anchor.top + anchor.height / 2 > window.innerHeight / 2
    const room = above ? anchor.top - gap - margin : window.innerHeight - anchor.bottom - gap - margin
    const preferredHeight = 340
    panel.style.maxHeight = `${Math.round(Math.max(Math.min(preferredHeight, window.innerHeight - margin * 2), Math.min(room, window.innerHeight - margin * 2)))}px`
    const height = panel.offsetHeight
    const left = clamp(anchor.right - width, margin, Math.max(margin, window.innerWidth - width - margin))
    const top = clamp(above ? anchor.top - gap - height : anchor.bottom + gap, margin,
      Math.max(margin, window.innerHeight - height - margin))
    panel.style.left = `${Math.round(left)}px`
    panel.style.top = `${Math.round(top)}px`
    panel.style.transformOrigin = `${Math.round(clamp(anchor.left + anchor.width / 2 - left, 0, width))}px ${above ? '100%' : '0'}`
    placeGate(left, top, width)
  }
  const placeGate = (left, top, width) => {
    if (gate.hidden) return
    gate.style.setProperty('--gx', `${Math.round(left + width / 2)}px`)
    gate.style.setProperty('--gy', `${Math.round(top + 120)}px`)
    const tipWidth = gateTip.offsetWidth
    const beside = left - tipWidth - 18 >= margin
    gateTip.dataset.side = beside ? 'beside' : 'below'
    gateTip.style.left = `${Math.round(beside ? left - tipWidth - 18 : clamp(left, margin, window.innerWidth - tipWidth - margin))}px`
    gateTip.style.top = `${Math.round(beside ? Math.max(margin, top + 36) : margin)}px`
  }
  const render = () => {
    const quota = quotaLabel()
    const oauthWaiting = Boolean(state.oauthLoginId) || hasActivePending('oauthStart')
    const busy = hasForegroundPending() || oauthWaiting || state.restarting || Boolean(state.nativeRepairAt)
    updateButton.disabled = busy || state.setupPending
    updateConfirmation.hidden = !state.updateOpen
    updateHeading.textContent = hasActivePending('checkUpdate') ? '正在检查更新'
      : hasActivePending('installUpdate') ? '正在下载并校验' : state.restarting ? '正在重启 Codex'
        : state.update?.available ? `发现新版本 ${state.update.latestVersion}` : '软件更新'
    updateDescription.textContent = hasActivePending('checkUpdate') ? '正在获取版本信息…'
      : hasActivePending('installUpdate') ? '下载完成并校验通过后，将自动关闭、更新并重新打开 Codex。'
        : state.restarting ? '更新包已校验，正在关闭、更新并重新打开 Codex。'
          : state.error || (state.update?.available
            ? `当前版本 ${state.update.currentVersion} → ${state.update.latestVersion}\n${(state.update.size / 1048576).toFixed(1)} MB\n${state.update.notes}\n\n更新需要重启 Codex。请先保存草稿并等待所有任务结束，确认后自动安装并重新打开。`
            : state.update ? `当前版本 ${state.update.currentVersion}，已是最新版本。` : '')
    confirmUpdate.hidden = !state.update?.available || state.restarting
    updateConsent.label.hidden = !state.update?.available || state.restarting
    for (const consent of [updateConsent, takeoverConsent, restoreConsent]) consent.input.disabled = busy
    confirmUpdate.disabled = busy
    updateView.disabled = busy || state.setupPending
    if (state.restarting) updateNotice.hidden = true
    cancelUpdate.disabled = hasActivePending('installUpdate') || state.restarting
    cancelUpdate.textContent = state.update?.available ? '取消' : '关闭'
    const walletOpen = state.view === 'wallet'
    const qqOpen = state.view === 'qq'
    const badgeLabel = state.loggedIn ? quota : '登录'
    badgeText.textContent = badgeLabel
    const quotaName = state.balanceMode === 'settled' ? '已结算余额' : '可用余额'
    balanceLabel.textContent = `Balance · ${quotaName}`
    walletBalanceLabel.textContent = quotaName
    quotaNote.textContent = state.balanceMode === 'settled'
      ? state.pendingSettlement ? '结算中' : '已结算'
      : '含请求预扣，结算后多退少补'
    quotaNote.title = quotaExplanation()
    walletBalanceValue.title = quotaExplanation()
    balanceValue.title = `${quota}。${quotaExplanation()}`
    badge.title = state.loggedIn ? `${quotaName} ${quota}。${quotaExplanation()}` : '登录 yisama 无限助手'
    badgeText.title = badge.title
    badgeStale.hidden = !(state.staleQuota && Boolean(state.quota))
    badge.dataset.stale = String(state.staleQuota && Boolean(state.quota))
    badge.dataset.busy = String(busy || state.setupPending || ['pending', 'syncing'].includes(state.nativeSync))
    badge.setAttribute('aria-label', state.staleQuota && state.quota
      ? `${quotaName} ${badgeLabel}，余额可能已过期。打开 yisama 无限助手`
      : `${state.loggedIn ? `${quotaName} ` : ''}${badgeLabel}。打开 yisama 无限助手`)
    badge.setAttribute('aria-expanded', String(state.open))
    // Cover the page only once the assistant is known to be signed out, and only while its panel is open.
    gate.hidden = gateDismissed || !(state.open && state.statusKnown && !state.loggedIn)
    const opening = state.open && panel.hidden
    panel.hidden = !state.open
    panel.dataset.view = state.view
    if (state.view === 'main') panel.style.height = ''
    header.dataset.busy = String(busy || hasActivePending('status'))
    if (opening) shownQuota = null
    setBalance(quota)
    balance.hidden = !state.loggedIn
    walletBalanceValue.textContent = quota
    walletAccount.textContent = state.username || '—'
    balanceStale.hidden = !(state.staleQuota && Boolean(state.quota))
    const kind = statusKind()
    statusText_.textContent = statusText()
    statusPill.textContent = statusPillText[kind]
    statusLine.dataset.kind = kind
    const message = noticeText()
    // Logged out, the notice sits right above the submit button, where the user is looking.
    const [noticeParent, noticeBefore] = state.loggedIn ? [mainView, confirmation]
      : oauthWaiting ? [oauthPending, oauthCancelButton]
      : state.authMode === 'reset' ? [passwordResetForm, passwordResetSubmit]
        : state.loginId ? [twoFactorForm, twoFactorButton] : [authForm, loginButton]
    if (notice.nextSibling !== noticeBefore) noticeParent.insertBefore(notice, noticeBefore)
    notice.textContent = message
    notice.hidden = !message
    notice.dataset.error = String(Boolean(state.error))
    const walletMessage = state.error || state.message
    walletNotice.textContent = walletMessage
    walletNotice.hidden = !walletMessage || state.view === 'main'
    walletNotice.dataset.error = String(Boolean(state.error))
    fields.hidden = !state.loggedIn
    actions.hidden = !state.loggedIn && !state.configured
    rechargeButton.hidden = !state.loggedIn
    const nativeCheckNeeded = state.configured && ['error', 'unsupported'].includes(state.nativeSync)
    if (!nativeCheckNeeded && !nativeRepairConfirmation.hidden) {
      state.nativeCheckOpen = false
      nativeRepairConfirmation.hidden = true
    }
    nativeCheckButton.hidden = !nativeCheckNeeded
    nativeCheckButton.disabled = busy || Boolean(state.nativeRepairAt)
    nativeCheckButton.textContent = hasActivePending('codexCheck') || hasActivePending('codexRepair')
      || state.nativeRepairAt ? '正在自检…' : 'Codex 自检'
    nativeCheckPanel.hidden = !state.nativeCheckOpen || !state.configured
    const diagnosing = hasActivePending('codexCheck') || hasActivePending('codexRepair')
    nativeCheckResult.hidden = !nativeRepairConfirmation.hidden
    nativeCheckActions.hidden = !nativeRepairConfirmation.hidden
    nativeCheckResult.textContent = diagnosing ? '正在自检…'
      : nativeCheckMessages[state.nativeCheck?.status] || ''
    nativeCheckClose.disabled = Boolean(state.nativeRepairAt)
    nativeRepairConfirm.disabled = busy || Boolean(state.nativeRepairAt)
    nativeRepairCancel.disabled = busy || Boolean(state.nativeRepairAt)
    helpButton.hidden = !state.loggedIn
    loggedOut.hidden = state.loggedIn
    mainView.hidden = walletOpen || qqOpen
    qqView.hidden = !qqOpen
    walletView.hidden = !walletOpen || !state.loggedIn
    confirmation.hidden = confirmation.dataset.open !== 'true' || (!state.loggedIn && !state.configured)
    restoreButton.hidden = !confirmation.hidden
    restoreButton.disabled = busy
    confirmRestore.disabled = busy
    cancelRestore.disabled = busy
    rechargePanel.hidden = !walletOpen || !state.loggedIn || state.walletTab !== 'pay'
    redeemPane.hidden = !walletOpen || !state.loggedIn || state.walletTab !== 'redeem'
    walletTabs.dataset.tab = state.walletTab
    payTab.setAttribute('aria-selected', String(state.walletTab === 'pay'))
    redeemTab.setAttribute('aria-selected', String(state.walletTab === 'redeem'))
    redeemInput.disabled = hasActivePending('redeem')
    redeemInput.value !== state.redeemCode && (redeemInput.value = state.redeemCode)
    redeemSubmit.disabled = !state.redeemCode.trim() || hasForegroundPending()
    redeemSubmit.textContent = hasActivePending('redeem') ? '正在兑换…' : '兑换'
    helpButton.disabled = false
    if (state.loggedIn) {
      const selectedGroup = state.pendingGroup || state.group
      groupLabel.hidden = !state.groups.length
      groupSelect.hidden = !state.groups.length
      renderGroups(selectedGroup, busy || !state.groups.length)
      const accountMismatch = state.nativeSync === 'account-change' && state.configured
      applyButton.hidden = state.configured
      restartConfirmation.hidden = !accountMismatch || restartConfirmation.dataset.open !== 'true' || state.restarting
      takeoverButton.hidden = !accountMismatch || !restartConfirmation.hidden || state.restarting
      confirmRestart.disabled = busy
      cancelRestart.disabled = busy
      nativeReloadButton.hidden = !state.configured || !['reload-required', 'reload-blocked'].includes(state.nativeSync)
      nativeReloadButton.disabled = busy || state.setupPending || Boolean(state.pendingGroup)
      applyButton.textContent = state.groups.length ? '使用此模型' : '重试准备'
      applyButton.disabled = busy || Boolean(state.pendingGroup) || (state.groups.length > 0 && !selectedGroup)
      takeoverButton.disabled = busy || Boolean(state.pendingGroup) || hasActivePending('reconfigure')
      account.textContent = state.username || '—'
      rechargeButton.disabled = busy && !hasActivePending('rechargeInfo')
      renderRecharge(busy)
    }
    refreshButton.disabled = hasActivePending('status') || state.restarting
    const registering = state.authMode === 'register'
    const registeringBySms = registering && state.smsRegistrationEnabled
    const resetting = state.authMode === 'reset'
    const secondStep = Boolean(state.loginId)
    authIntro.hidden = secondStep || resetting
    authTabs.hidden = secondStep || resetting || !(state.registrationEnabled || state.smsRegistrationEnabled)
    authTabs.dataset.mode = registering ? 'register' : 'login'
    authForm.hidden = secondStep || resetting
    twoFactorForm.hidden = !secondStep
    passwordResetForm.hidden = !resetting
    passwordResetEmail.caption.textContent = state.smsPasswordResetEnabled ? '注册手机号' : '注册邮箱'
    passwordResetEmail.input.type = state.smsPasswordResetEnabled ? 'tel' : 'email'
    passwordResetEmail.input.autocomplete = state.smsPasswordResetEnabled ? 'tel-national' : 'email'
    passwordResetEmail.input.maxLength = state.smsPasswordResetEnabled ? 11 : 254
    passwordResetEmail.input.pattern = state.smsPasswordResetEnabled ? '1[3-9][0-9]{9}' : '.*'
    resetPhonePrefix.hidden = !state.smsPasswordResetEnabled
    passwordResetCode.caption.textContent = state.smsPasswordResetEnabled ? '6 位短信验证码' : '邮箱验证码'
    oauthButtons.hidden = secondStep || resetting || !(state.googleLoginEnabled || state.githubLoginEnabled)
    googleLoginButton.hidden = !state.googleLoginEnabled
    githubLoginButton.hidden = !state.githubLoginEnabled
    googleLoginButton.disabled = busy || !state.authReady
    githubLoginButton.disabled = busy || !state.authReady
    oauthPending.hidden = !oauthWaiting
    oauthPendingText.textContent = `${state.oauthProvider === 'google' ? 'Google' : 'GitHub'} 登录中…`
    oauthCancelButton.disabled = !state.oauthLoginId || hasForegroundPending()
    loginTab.setAttribute('aria-selected', String(!registering))
    registerTab.setAttribute('aria-selected', String(registering))
    loginTab.disabled = busy
    registerTab.disabled = busy || !(state.registrationEnabled || state.smsRegistrationEnabled)
    usernameField.caption.textContent = registering ? (registeringBySms ? '中国大陆手机号（+86）' : '用户名')
      : state.phoneLoginEnabled ? '手机号、用户名或邮箱' : '用户名或邮箱'
    usernameField.input.maxLength = registeringBySms ? 11 : registering ? 20 : 200
    usernameField.input.inputMode = registeringBySms ? 'numeric' : ''
    passwordField.input.maxLength = registering ? 20 : 1024
    passwordField.input.minLength = registering ? 8 : 1
    passwordField.input.autocomplete = registering ? 'new-password' : 'current-password'
    forgotPasswordButton.hidden = registering
    forgotPasswordButton.disabled = busy
    confirmField.field.hidden = !registering
    confirmField.input.required = registering
    const verifyEmail = registering && state.emailVerificationEnabled
    emailField.field.hidden = !verifyEmail
    emailField.input.required = verifyEmail
    verificationField.field.hidden = !verifyEmail && !registeringBySms
    verificationField.caption.textContent = registeringBySms ? '短信验证码' : '邮箱验证码'
    verificationField.input.required = verifyEmail || registeringBySms
    smsAgreementLabel.hidden = !registeringBySms
    smsAgreement.disabled = busy
    for (const field of [usernameField, passwordField, confirmField, emailField, verificationField, twoFactorField]) {
      field.input.disabled = busy
    }
    const canRegister = state.registrationEnabled || (registeringBySms && state.smsSent && smsAgreement.checked)
    loginButton.disabled = busy || !state.authReady || !(registering ? canRegister : state.passwordLoginEnabled)
    loginButton.textContent = hasActivePending('login') ? '正在登录…' : (hasActivePending('register') || hasActivePending('registerPhone')) ? '正在注册…' : registering ? '注册' : '登录'
    twoFactorButton.disabled = busy
    twoFactorButton.textContent = hasActivePending('login') ? '正在验证…' : '验证并登录'
    backToLogin.disabled = busy
    const retryAfter = Math.max(0, Math.ceil((state.verificationRetryAt - Date.now()) / 1000))
    sendVerificationButton.disabled = busy || retryAfter > 0 || (registeringBySms &&
      (!/^1[3-9]\d{9}$/.test(usernameField.input.value) || !smsAgreement.checked))
    sendVerificationButton.textContent = (hasActivePending('sendVerification') || hasActivePending('sendRegistrationSms')) ? '正在发送…' : retryAfter ? `${retryAfter}s 后重发` : '发送验证码'
    for (const field of [passwordResetEmail, passwordResetCode, passwordResetPassword, passwordResetConfirm]) {
      field.input.disabled = busy
    }
    for (const { button } of resetPasswordToggles) button.disabled = busy
    const resetRetryAfter = Math.max(0, Math.ceil((state.passwordResetRetryAt - Date.now()) / 1000))
    sendPasswordResetButton.disabled = busy || resetRetryAfter > 0
    sendPasswordResetButton.textContent = hasActivePending('sendPasswordResetVerification')
      ? '正在发送…' : resetRetryAfter ? `${resetRetryAfter}s 后重发` : '发送验证码'
    passwordResetSubmit.disabled = busy
    passwordResetSubmit.textContent = hasActivePending('resetPassword') ? '正在重置…' : '重置密码'
    passwordResetBack.disabled = busy
    placeBadge()
    if (opening && !reducedMotion()) {
      panel.animate?.([
        { opacity: 0, transform: 'translateY(10px) scale(.92)', filter: 'blur(6px)' },
        { opacity: 1, transform: 'none', filter: 'none' },
      ], { duration: 420, easing: EASE })
      ;[header, ...content.children].filter((node) => !node.hidden).forEach((node, index) => node.animate?.([
        { opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' },
      ], { duration: 520, delay: 60 + index * 45, easing: EASE, fill: 'backwards' }))
    }
  }
  const applyData = (data, preserveDrafts = false, responseId = 0) => {
    const next = publicState(data)
    if (responseId && responseId < latestBalanceId && next.loggedIn && next.username === state.username) {
      Object.assign(next, { quota: state.quota, balanceMode: state.balanceMode, pendingSettlement: state.pendingSettlement })
    } else if (responseId && next.loggedIn) latestBalanceId = responseId
    const drafts = { pendingGroup: preserveDrafts ? state.pendingGroup : '' }
    Object.assign(state, next, drafts, { staleQuota: false, error: '' })
    if (!state.loggedIn) {
      confirmation.dataset.open = 'false'
      state.view = 'main'
      if (!state.configured) {
        state.nativeSync = ''
        nativeReloadRequested = false
        finishNativeRepair('configuration')
        state.nativeCheckOpen = false
        state.nativeCheck = null
        nativeRepairConfirmation.hidden = true
      }
    }
    if (state.loggedIn) {
      clearAuthSecrets()
      state.loginId = ''
    }
  }
  const clearAuthSecrets = () => {
    passwordField.input.value = ''
    confirmField.input.value = ''
    verificationField.input.value = ''
    twoFactorField.input.value = ''
    passwordResetCode.input.value = ''
    passwordResetPassword.input.value = ''
    passwordResetConfirm.input.value = ''
    for (const { setVisible } of resetPasswordToggles) setVisible(false)
  }
  const clearOAuth = () => {
    window.clearTimeout(oauthPollTimer)
    oauthPollTimer = null
    state.oauthLoginId = ''
    state.oauthProvider = ''
  }
  const scheduleOAuthPoll = () => {
    window.clearTimeout(oauthPollTimer)
    if (!state.oauthLoginId || disposed) return
    oauthPollTimer = window.setTimeout(() => {
      if (hasForegroundPending()) scheduleOAuthPoll()
      else request('oauthStatus', { loginId: state.oauthLoginId })
    }, options.oauthPollMs ?? 1000)
  }
  const failure = (entry, code) => {
    if (entry.action === 'codexCheck' || entry.action === 'codexRepair') {
      const status = code === 'CODEX_REPAIR_BLOCKED' ? 'blocked'
        : code === 'CODEX_DIAGNOSTIC_CONFIGURATION' ? 'configuration'
          : code === 'CODEX_DIAGNOSTIC_BALANCE' ? 'quota-low' : 'ai-error'
      finishNativeRepair(status)
      state.nativeCheck = { ...state.nativeCheck, status, canRepair: false, summary: '' }
    } else if (entry.action === 'status') {
      state.staleQuota = Boolean(state.quota)
      state.error = '无法刷新账户状态'
      if (!state.loggedIn && !state.authReady) request('authOptions')
    } else if (entry.setup) {
      state.setupPending = false
      state.error = '账户已登录，准备配置未完成，请重试准备。'
    } else if (entry.action === 'login') {
      state.error = code !== 'AUTH_REJECTED' ? '登录未完成，请检查账号、密码或二次验证码。'
        : entry.twoFactor ? '二次验证码错误，请重新输入。' : '账号或密码错误，或账号已被停用。'
    } else if (entry.action === 'register') {
      state.error = '注册未完成，请检查账号、密码和邮箱验证码。'
    } else if (['sendRegistrationSms', 'registerPhone'].includes(entry.action)) {
      if (code === 'AUTH_SMS_UNAVAILABLE') {
        state.smsRegistrationEnabled = false
        state.authMode = 'login'
        state.smsSent = false
        smsAgreement.checked = false
        clearAuthSecrets()
        state.error = '站点暂不支持在面板内注册。'
      } else if (code === 'AUTH_SMS_EXPIRED') {
        state.smsSent = false
        state.error = '请重新发送短信验证码。'
      } else {
        state.error = entry.action === 'registerPhone' ? '注册未完成，请检查短信验证码和密码。' : '短信发送失败，请稍后再试。'
      }
    } else if (entry.action === 'authOptions') {
      state.error = '无法连接助手登录服务，请稍后刷新。'
    } else if (['oauthStart', 'oauthStatus', 'oauthCancel'].includes(entry.action)) {
      clearOAuth()
      state.error = '快捷登录未完成，请重新尝试。'
    } else if (entry.action === 'sendVerification') {
      state.error = '验证码发送失败，请检查邮箱或稍后重试。'
    } else if (entry.action === 'sendPasswordResetVerification') {
      state.error = '验证码发送失败，请检查邮箱或稍后重试。'
    } else if (entry.action === 'resetPassword') {
      state.error = '密码重置失败，请检查验证码和新密码后重试。'
    } else if (entry.action === 'select') {
      flagFailedGroup(state.pendingGroup)
      state.pendingGroup = ''
      state.error = code === 'GROUP_NO_TEXT_MODEL'
        ? '该模型分类暂无可用的对话模型，原设置未改动。'
        : '切换未完成，原设置未改动，请重试。'
    } else if (['checkUpdate', 'installUpdate'].includes(entry.action)) {
      const updateErrors = {
        UPDATE_BLOCKED: '请先保存草稿并等待所有 Codex 任务结束，再确认更新；尚未安装或重启。',
        UPDATE_CHECK_FAILED: '暂时无法确认 Codex 是否空闲，未安装或重启，请稍后重试。',
        UPDATE_CHANGED: '更新版本已变化，请点击更新图标重新检查。',
        UPDATE_INVALID: '更新信息或安装包校验失败，当前版本未改动。',
        UPDATE_CONNECTION: '无法连接更新服务或下载中断，当前版本未改动，请稍后重试。',
        UPDATE_UNAVAILABLE: '更新服务暂不可用，当前版本未改动。',
      }
      state.error = updateErrors[code] || '更新未完成，当前版本未改动，请稍后重试。'
    } else if (entry.action === 'reconfigure') {
      state.error = code === 'RESTART_BLOCKED'
        ? '请先保存草稿并等待运行中的任务完成，再确认重启；未重启或改动配置。'
        : code === 'RESTART_CHECK_FAILED'
          ? '暂时无法确认 Codex 是否空闲，未重启或改动配置，请稍后重试。'
          : '重启准备未完成，请稍后重试。'
    } else if (entry.action === 'restore') {
      state.error = code === 'RESTORE_BLOCKED'
        ? '请先保存草稿并等待运行中的任务完成，再确认退出；未改动账号和配置。'
        : code === 'RESTORE_CHECK_FAILED'
          ? '暂时无法确认 Codex 是否空闲，未退出登录或改动配置，请稍后重试。'
          : '退出和恢复未完成，请稍后重试；请勿删除原配置备份。'
    } else if (entry.action === 'rechargeInfo') {
      state.error = '暂时无法读取充值方式，请稍后重试。'
    } else if (entry.action === 'rechargeAmount') {
      state.rechargePaymentAmount = ''
      state.error = '暂时无法计算支付金额，请检查充值金额。'
    } else if (entry.action === 'rechargePay') {
      state.error = '订单创建失败，请检查金额和支付方式后重试。'
    } else if (entry.action === 'redeem') {
      state.error = '兑换失败，请检查兑换码是否正确、是否已被使用。'
    } else {
      state.error = '操作未完成，请稍后重试。'
    }
    const authErrors = {
      AUTH_RATE_LIMIT: '操作过于频繁，请稍后再试。',
      AUTH_UNAVAILABLE: '账号服务暂时不可用，请稍后重试。',
      AUTH_CONNECTION: '暂时无法连接账号服务，请检查网络后重试。',
      AUTH_SESSION_LIMIT: '登录设备过多，请先退出其他设备。',
      AUTH_EXPIRED: '二次验证已过期，请重新输入账号和密码。',
      AUTH_OAUTH_UNAVAILABLE: '站点暂未开放此快捷登录方式。',
      AUTH_OAUTH_CANCELLED: '快捷登录已取消。',
      AUTH_OAUTH_TIMEOUT: '快捷登录等待已超时，请重新尝试。',
      AUTH_OAUTH_EXPIRED: '快捷登录已结束，请重新尝试。',
      AUTH_OAUTH_REJECTED: '快捷登录未完成，请确认该账号已在站点绑定或允许注册。',
      AUTH_BROWSER_UNAVAILABLE: '无法打开登录窗口，请先安装 Edge 或 Chrome 浏览器。',
    }
    if (['login', 'register', 'authOptions', 'oauthStart', 'oauthStatus', 'oauthCancel', 'sendVerification',
      'sendPasswordResetVerification', 'resetPassword'].includes(entry.action) && authErrors[code]) {
      state.error = authErrors[code]
      if (code === 'AUTH_EXPIRED') state.loginId = ''
    }
    if (['login', 'register', 'resetPassword'].includes(entry.action)) clearAuthSecrets()
  }
  const settleTimeout = (id) => {
    const entry = pending.get(id)
    if (!entry || disposed) return
    if (entry.action !== 'status') {
      entry.timedOut = true
      if (entry.setup) {
        state.setupPending = false
        state.error = '账户已登录，准备配置等待较久，仍可能完成。'
      } else state.error = '操作仍在等待完成。'
      render()
      return
    }
    pending.delete(id)
    if (entry.id !== latestStatusId || hasForegroundPending() || entry.foregroundVersion !== foregroundVersion) return
    failure(entry)
    render()
  }
  const request = (action, details = {}) => {
    if (disposed || state.restarting || (action === 'status' ? hasActivePending('status')
      : hasForegroundPending() || Boolean(state.nativeRepairAt))) return null
    if (state.oauthLoginId && !['status', 'oauthStatus', 'oauthCancel'].includes(action)) return null
    const id = ++sequence
    if (action !== 'status') foregroundVersion += 1
    const command = { id, action }
    if (action === 'codexRepair' && details.confirmed === true) command.confirmed = true
    if (details.allowInterrupt === true && ['restore', 'reconfigure', 'installUpdate'].includes(action)) command.allowInterrupt = true
    if (action === 'installUpdate' && typeof details.updateId === 'string') command.updateId = details.updateId
    if (typeof details.group === 'string' && details.group) command.group = details.group
    const authFields = action === 'login' ? ['username', 'password', 'loginId', 'twoFactorCode']
      : action === 'oauthStart' ? ['provider']
        : ['oauthStatus', 'oauthCancel'].includes(action) ? ['loginId']
      : action === 'register' ? ['username', 'password', 'email', 'verificationCode']
        : action === 'resetPassword' ? ['email', 'verificationCode', 'password']
          : ['sendVerification', 'sendPasswordResetVerification'].includes(action) ? ['email']
          : action === 'redeem' ? ['redeemCode']
            : ['rechargeAmount', 'rechargePay'].includes(action) ? ['paymentMethod'] : []
    const fields = action === 'sendRegistrationSms' ? ['phone']
      : action === 'registerPhone' ? ['phone', 'password', 'verificationCode']
        : ['sendPasswordResetVerification', 'resetPassword'].includes(action) ? [...authFields, 'phone'] : authFields
    for (const name of fields) {
      if (typeof details[name] === 'string' && details[name]) command[name] = details[name]
    }
    if (['rechargeAmount', 'rechargePay'].includes(action)) {
      const amount = Number(details.amount)
      if (Number.isFinite(amount) && amount > 0) command.amount = Math.floor(amount)
    }
    if (action === 'select' && command.group) {
      state.pendingGroup = command.group
    }
    state.error = ''
    const entry = {
      id,
      action,
      setup: action === 'login' && !command.username && !command.password && !command.loginId,
      twoFactor: action === 'login' && Boolean(command.loginId),
      foregroundVersion,
      timer: window.setTimeout(() => settleTimeout(id), timeoutFor(action)),
      timedOut: false,
    }
    pending.set(id, entry)
    if (action === 'status') latestStatusId = id
    render()
    try {
      const result = window.yisamaAssistantCommand?.(JSON.stringify(command))
      result?.catch?.(() => {
        const active = pending.get(id)
        if (!active) return
        pending.delete(id)
        window.clearTimeout(active.timer)
        failure(active)
        if (active.action !== 'status') foregroundVersion += 1
        render()
      })
      if (typeof window.yisamaAssistantCommand !== 'function') throw new Error('bridge unavailable')
    } catch {
      const active = pending.get(id)
      if (active) {
        pending.delete(id)
        window.clearTimeout(active.timer)
        failure(active)
        if (active.action !== 'status') foregroundVersion += 1
        render()
      }
    }
    return id
  }
  const refreshBalance = () => {
    if (disposed || document.hidden || !state.loggedIn || state.restarting || balanceRequest ||
      hasForegroundPending() || hasActivePending('status')) return
    const id = ++sequence
    const entry = { id, foregroundVersion, timer: null }
    const finish = (data) => {
      if (balanceRequest !== entry) return
      window.clearTimeout(entry.timer)
      balanceRequest = null
      if (disposed || !state.loggedIn || state.restarting || entry.foregroundVersion !== foregroundVersion ||
        id < latestBalanceId) return
      if (data && typeof data.quota === 'string') {
        const next = publicState(data)
        Object.assign(state, { quota: next.quota, balanceMode: next.balanceMode,
          pendingSettlement: next.pendingSettlement, staleQuota: false })
        latestBalanceId = id
      } else state.staleQuota = Boolean(state.quota)
      const delay = state.pendingSettlement ? options.settlementPollMs ?? 3000 : options.balancePollMs ?? 15000
      nextBalanceAt = Date.now() + delay
      render()
    }
    entry.finish = finish
    entry.timer = window.setTimeout(() => finish(null), 30000)
    balanceRequest = entry
    try {
      const result = window.yisamaAssistantCommand?.(JSON.stringify({ id, action: 'balance' }))
      if (typeof window.yisamaAssistantCommand !== 'function') finish(null)
      result?.catch?.(() => finish(null))
    } catch {
      finish(null)
    }
  }
  const normalizeUpdate = (data) => ({
    available: data.available === true && /^[a-f0-9]{64}$/.test(data.updateId),
    updateId: cleanText(data.updateId, 64),
    currentVersion: cleanText(data.currentVersion, 40),
    latestVersion: cleanText(data.latestVersion, 40),
    notes: cleanText(data.notes, 4000),
    size: Number(data.size) || 0,
  })
  const checkDailyUpdate = () => {
    if (disposed || document.hidden || state.restarting || dailyUpdateAttempted ||
      typeof window.yisamaAssistantCommand !== 'function') return
    dailyUpdateAttempted = true
    const now = new Date()
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    const key = 'yisama-infinite-assistant-update-check-day-v1'
    if (safe(() => window.localStorage.getItem(key)) === day) return
    // Claim before dispatch so reinjection and other windows do not repeat today's check.
    safe(() => window.localStorage.setItem(key, day))
    const entry = { id: ++sequence, timer: null }
    entry.finish = (data) => {
      if (dailyUpdateRequest !== entry) return
      window.clearTimeout(entry.timer)
      dailyUpdateRequest = null
      if (disposed || state.restarting || !data || typeof data !== 'object') return
      const update = normalizeUpdate(data)
      if (!update.available || state.updateOpen) return
      dailyUpdate = update
      updateNoticeText.textContent = `版本 ${update.latestVersion} 已发布。`
      updateNotice.hidden = false
    }
    dailyUpdateRequest = entry
    entry.timer = window.setTimeout(() => entry.finish(null), 30000)
    try {
      window.yisamaAssistantCommand(JSON.stringify({ id: entry.id, action: 'checkUpdate' }))
        ?.catch?.(() => entry.finish(null))
    } catch { entry.finish(null) }
  }
  // Wallet and group pages take over the main view in place: same size, content slides sideways.
  const showView = (view) => {
    if (state.view === view) return
    if (view === 'main') panel.style.height = ''
    else if (state.view === 'main') panel.style.height = `${panel.offsetHeight}px`
    state.view = view
    state.rechargePayment = null
    state.error = ''
    render()
    if (!reducedMotion()) content.animate?.([
      { opacity: 0, transform: `translateX(${view === 'main' ? -28 : 28}px)` },
      { opacity: 1, transform: 'none' },
    ], { duration: 380, easing: EASE })
  }
  const setOpen = (open) => {
    const opening = open && !state.open
    state.open = open
    if (!open) {
      clearAuthSecrets()
      state.smsSent = false
      smsAgreement.checked = false
      state.view = 'main'
      state.redeemCode = ''
    }
    render()
    if (opening) request('status')
    if (open) window.setTimeout(() => closeButton.focus(), 0)
  }
  const positionMargin = 8
  const storedPosition = safe(() => JSON.parse(window.localStorage.getItem(storageKey) || 'null'), null)
  const viewportSize = () => ({
    width: Math.max(1, Number(window.innerWidth) || 1),
    height: Math.max(1, Number(window.innerHeight) || 1),
  })
  const badgeSize = () => ({
    width: badge.offsetWidth || 120,
    height: badge.offsetHeight || 32,
  })
  const positionRange = (viewport, size) => Math.max(0, viewport - size - positionMargin * 2)
  const positionRatio = (value, viewport, size) => {
    const range = positionRange(viewport, size)
    return range ? clamp((value - positionMargin) / range, 0, 1) : 1
  }
  const positionFromRatio = (ratio, viewport, size) =>
    positionMargin + clamp(ratio, 0, 1) * positionRange(viewport, size)
  const defaultPosition = () => {
    const viewport = viewportSize()
    const size = badgeSize()
    return {
      left: Math.max(positionMargin, viewport.width - size.width - positionMargin),
      top: Math.max(positionMargin, viewport.height - size.height - positionMargin),
    }
  }
  const badgePosition = {
    left: Number.isFinite(storedPosition?.left) ? storedPosition.left : defaultPosition().left,
    top: Number.isFinite(storedPosition?.top) ? storedPosition.top : defaultPosition().top,
  }
  const hasStoredViewport = Number.isFinite(storedPosition?.left) &&
    Number.isFinite(storedPosition?.top) &&
    Number.isFinite(storedPosition?.viewportWidth) &&
    Number.isFinite(storedPosition?.viewportHeight)
  let placementReady = false
  let lastPlacement = null
  let placementFrame = 0
  const saveBadgePosition = () => safe(() => {
    const viewport = viewportSize()
    const size = badgeSize()
    window.localStorage.setItem(storageKey, JSON.stringify({
      left: Math.round(badgePosition.left),
      top: Math.round(badgePosition.top),
      viewportWidth: Math.round(viewport.width),
      viewportHeight: Math.round(viewport.height),
      badgeWidth: Math.round(size.width),
      badgeHeight: Math.round(size.height),
    }))
  })
  const placeBadge = ({ persist = true } = {}) => {
    const viewport = viewportSize()
    const size = badgeSize()
    const previousPlacement = lastPlacement
    if (!placementReady) {
      if (hasStoredViewport) {
        const storedWidth = Number.isFinite(storedPosition.badgeWidth) ? storedPosition.badgeWidth : size.width
        const storedHeight = Number.isFinite(storedPosition.badgeHeight) ? storedPosition.badgeHeight : size.height
        badgePosition.left = positionFromRatio(
          positionRatio(storedPosition.left, storedPosition.viewportWidth, storedWidth),
          viewport.width, size.width,
        )
        badgePosition.top = positionFromRatio(
          positionRatio(storedPosition.top, storedPosition.viewportHeight, storedHeight),
          viewport.height, size.height,
        )
      }
      placementReady = true
    } else if (previousPlacement && (
      previousPlacement.viewport.width !== viewport.width ||
      previousPlacement.viewport.height !== viewport.height ||
      previousPlacement.size.width !== size.width ||
      previousPlacement.size.height !== size.height
    )) {
      badgePosition.left = positionFromRatio(
        positionRatio(badgePosition.left, previousPlacement.viewport.width, previousPlacement.size.width),
        viewport.width, size.width,
      )
      badgePosition.top = positionFromRatio(
        positionRatio(badgePosition.top, previousPlacement.viewport.height, previousPlacement.size.height),
        viewport.height, size.height,
      )
    }
    badgePosition.left = clamp(badgePosition.left, positionMargin,
      Math.max(positionMargin, viewport.width - size.width - positionMargin))
    badgePosition.top = clamp(badgePosition.top, positionMargin,
      Math.max(positionMargin, viewport.height - size.height - positionMargin))
    badge.style.left = `${Math.round(badgePosition.left)}px`
    badge.style.top = `${Math.round(badgePosition.top)}px`
    lastPlacement = { viewport, size }
    const placementChanged = !previousPlacement ||
      previousPlacement.viewport.width !== viewport.width ||
      previousPlacement.viewport.height !== viewport.height ||
      previousPlacement.size.width !== size.width ||
      previousPlacement.size.height !== size.height
    if (persist && placementChanged) saveBadgePosition()
    placePanel()
  }
  const scheduleBadgePlacement = () => {
    if (placementFrame) return
    if (typeof window.requestAnimationFrame !== 'function') {
      placeBadge()
      return
    }
    placementFrame = window.requestAnimationFrame(() => {
      placementFrame = 0
      placeBadge()
    })
  }
  cleanups.push(() => {
    if (placementFrame) window.cancelAnimationFrame?.(placementFrame)
    placementFrame = 0
  })

  addListener(badge, 'pointerdown', (event) => {
    if (event.button !== 0) return
    dragging = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: badgePosition.left, top: badgePosition.top, moved: false }
    badge.setPointerCapture?.(event.pointerId)
  })
  addListener(badge, 'pointermove', (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return
    const dx = event.clientX - dragging.startX
    const dy = event.clientY - dragging.startY
    if (Math.abs(dx) + Math.abs(dy) > 5) dragging.moved = true
    if (!dragging.moved) return
    badgePosition.left = dragging.left + dx
    badgePosition.top = dragging.top + dy
    placeBadge({ persist: false })
  })
  const finishDrag = (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return
    if (dragging.moved) {
      suppressClick = true
      saveBadgePosition()
      window.setTimeout(() => { suppressClick = false }, 0)
    }
    dragging = null
  }
  addListener(badge, 'pointerup', finishDrag)
  addListener(badge, 'pointercancel', finishDrag)
  addListener(badge, 'click', () => {
    if (suppressClick) return
    setOpen(!state.open)
  })
  addListener(closeButton, 'click', () => setOpen(false))
  addListener(gateOk, 'click', () => {
    gateDismissed = true
    safe(() => window.localStorage.setItem(gateKey, '1'))
    render()
  })
  addListener(walletBackButton, 'click', () => showView('main'))
  addListener(qqBackButton, 'click', () => showView('main'))
  addListener(helpButton, 'click', () => showView('qq'))
  addListener(qqCopy, 'click', async () => {
    let copied = false
    try {
      await window.navigator.clipboard.writeText(QQ_GROUP.number)
      copied = true
    } catch {}
    qqCopy.textContent = copied ? '已复制' : '请手动复制'
    window.setTimeout(() => { qqCopy.textContent = '复制' }, 1600)
  })
  addListener(payTab, 'click', () => { state.walletTab = 'pay'; render() })
  addListener(redeemTab, 'click', () => { state.walletTab = 'redeem'; state.error = ''; render() })
  addListener(redeemInput, 'input', () => { state.redeemCode = redeemInput.value; render() })
  addListener(redeemInput, 'keydown', (event) => {
    if (event.key === 'Enter' && !redeemSubmit.disabled) redeemSubmit.click()
  })
  addListener(redeemSubmit, 'click', () => {
    const code = state.redeemCode.trim()
    if (code && !hasForegroundPending()) request('redeem', { redeemCode: code })
  })
  addListener(refreshButton, 'click', () => {
    if (state.nativeSync === 'error') delete window.__yisamaNativeModelSync
    request('status')
  })
  addListener(nativeReloadButton, 'click', () => {
    if (nativeReloadButton.hidden || nativeReloadButton.disabled) return
    nativeReloadRequested = true
    state.nativeSync = 'pending'
    render()
  })
  addListener(nativeCheckButton, 'click', () => {
    if (nativeCheckButton.disabled || nativeCheckButton.hidden) return
    state.nativeCheckOpen = true
    nativeRepairConfirmation.hidden = false
    render()
  })
  addListener(nativeCheckClose, 'click', () => {
    state.nativeCheckOpen = false
    nativeRepairConfirmation.hidden = true
    render()
  })
  addListener(nativeRepairCancel, 'click', () => {
    nativeRepairConfirmation.hidden = true
    state.nativeCheckOpen = false
    render()
  })
  addListener(nativeRepairConfirm, 'click', () => {
    if (nativeRepairConfirm.disabled || nativeRepairConfirmation.hidden) return
    nativeRepairConfirmation.hidden = true
    request('codexRepair', { confirmed: true })
  })
  const setAuthMode = (mode) => {
    if (hasForegroundPending() || state.oauthLoginId) return
    state.authMode = mode
    state.loginId = ''
    state.error = ''
    state.message = ''
    clearAuthSecrets()
    state.smsSent = false
    smsAgreement.checked = false
    render()
    const focusField = mode === 'reset' ? passwordResetEmail : usernameField
    focusField.input.focus()
  }
  addListener(loginTab, 'click', () => setAuthMode('login'))
  for (const [button, provider] of [[googleLoginButton, 'google'], [githubLoginButton, 'github']]) {
    addListener(button, 'click', () => {
      if (button.disabled || hasForegroundPending() || state.oauthLoginId) return
      clearAuthSecrets()
      state.oauthProvider = provider
      state.message = ''
      request('oauthStart', { provider })
    })
  }
  addListener(oauthCancelButton, 'click', () => {
    if (oauthCancelButton.disabled || !state.oauthLoginId) return
    window.clearTimeout(oauthPollTimer)
    request('oauthCancel', { loginId: state.oauthLoginId })
  })
  addListener(registerTab, 'click', () => {
    if (state.registrationEnabled || state.smsRegistrationEnabled) setAuthMode('register')
  })
  addListener(usernameField.input, 'input', () => {
    if (state.authMode !== 'register' || !state.smsRegistrationEnabled) return
    state.smsSent = false
    verificationField.input.value = ''
    render()
  })
  addListener(smsAgreement, 'change', render)
  addListener(backToLogin, 'click', () => setAuthMode('login'))
  addListener(passwordResetBack, 'click', () => setAuthMode('login'))
  addListener(forgotPasswordButton, 'click', () => {
    if (hasForegroundPending()) return
    const identifier = usernameField.input.value.trim()
    passwordResetEmail.input.value = state.smsPasswordResetEnabled
      ? (/^(?:\+86)?1[3-9]\d{9}$/.test(identifier) ? identifier.replace(/^\+86/, '') : '')
      : (identifier.includes('@') ? identifier : '')
    setAuthMode('reset')
  })
  addListener(authForm, 'submit', (event) => {
    event.preventDefault()
    if (hasForegroundPending() || !state.authReady || !authForm.reportValidity()) return
    const registering = state.authMode === 'register'
    const registeringBySms = registering && state.smsRegistrationEnabled
    if (!(registering ? (state.registrationEnabled || registeringBySms) : state.passwordLoginEnabled)) return
    if (registering && passwordField.input.value !== confirmField.input.value) {
      state.error = '两次输入的密码不一致。'
      render()
      confirmField.input.focus()
      return
    }
    const details = { username: usernameField.input.value.trim(), password: passwordField.input.value }
    if (registeringBySms) {
      const verificationCode = verificationField.input.value.trim()
      if (!state.smsSent || !smsAgreement.checked || !/^1[3-9]\d{9}$/.test(details.username) ||
        !/^\d{6}$/.test(verificationCode)) {
        state.error = '请检查手机号和六位短信验证码。'
        render()
        return
      }
      clearAuthSecrets()
      request('registerPhone', { phone: details.username, password: details.password, verificationCode })
      return
    }
    if (registering && state.emailVerificationEnabled) {
      details.email = emailField.input.value.trim()
      details.verificationCode = verificationField.input.value.trim()
    }
    clearAuthSecrets()
    request(registering ? 'register' : 'login', details)
  })
  addListener(twoFactorForm, 'submit', (event) => {
    event.preventDefault()
    if (hasForegroundPending() || !state.loginId || !twoFactorForm.reportValidity()) return
    const details = { loginId: state.loginId, twoFactorCode: twoFactorField.input.value.trim() }
    clearAuthSecrets()
    request('login', details)
  })
  addListener(sendVerificationButton, 'click', () => {
    if (hasForegroundPending() || Date.now() < state.verificationRetryAt) return
    if (state.authMode === 'register' && state.smsRegistrationEnabled) {
      const phone = usernameField.input.value
      if (!smsAgreement.checked || !/^1[3-9]\d{9}$/.test(phone)) return
      request('sendRegistrationSms', { phone })
      return
    }
    if (!emailField.input.reportValidity()) return
    request('sendVerification', { email: emailField.input.value.trim() })
  })
  addListener(sendPasswordResetButton, 'click', () => {
    if (hasForegroundPending() || Date.now() < state.passwordResetRetryAt ||
      !passwordResetEmail.input.reportValidity()) return
    const field = state.smsPasswordResetEnabled ? 'phone' : 'email'
    request('sendPasswordResetVerification', { [field]: passwordResetEmail.input.value.trim() })
  })
  addListener(passwordResetForm, 'submit', (event) => {
    event.preventDefault()
    if (hasForegroundPending() || !passwordResetForm.reportValidity()) return
    if (passwordResetPassword.input.value !== passwordResetConfirm.input.value) {
      state.error = '两次输入的密码不一致。'
      render()
      passwordResetConfirm.input.focus()
      return
    }
    const details = {
      [state.smsPasswordResetEnabled ? 'phone' : 'email']: passwordResetEmail.input.value.trim(),
      verificationCode: passwordResetCode.input.value.trim(),
      password: passwordResetPassword.input.value,
    }
    clearAuthSecrets()
    request('resetPassword', details)
  })
  addListener(loggedOut, 'keydown', (event) => {
    if (event.key !== 'Escape') event.stopPropagation()
  })
  const chooseGroup = (value) => {
    if (!value || hasForegroundPending()) return
    if (value !== state.group) request('select', { group: value })
    else if (!state.configured) render()
  }
  addListener(groupSelect, 'click', (event) => {
    const option = event.target.closest?.('.y-group')
    if (option && !option.disabled) chooseGroup(option.dataset.value)
  })
  addListener(groupSelect, 'scroll', updateEdges, { passive: true })
  addListener(groupSearchInput, 'input', () => render())
  addListener(groupSearchInput, 'keydown', (event) => {
    if (event.key === 'Escape' && groupSearchInput.value) {
      event.stopPropagation()
      groupSearchInput.value = ''
      render()
    } else if (event.key === 'ArrowDown' || event.key === 'Enter') {
      event.preventDefault()
      const first = groupOptions().find((option) => !option.hidden)
      if (event.key === 'Enter' && first && groupOptions().filter((option) => !option.hidden).length === 1) first.click()
      else first?.focus()
    }
  })
  addListener(groupSelect, 'keydown', (event) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key]
    if (!step) return
    event.preventDefault()
    const options = groupOptions().filter((option) => !option.hidden)
    const index = options.indexOf(document.activeElement)
    options[(index + step + options.length) % options.length]?.focus()
  })
  addListener(applyButton, 'click', () => {
    if (state.configured || state.pendingGroup) return
    if (!state.groups.length) request('login')
    else if (groupSelect.dataset.value) request('select', { group: groupSelect.dataset.value })
  })
  addListener(takeoverButton, 'click', () => {
    if (state.nativeSync !== 'account-change' || !state.configured || hasForegroundPending()) return
    restartConfirmation.dataset.open = 'true'
    takeoverConsent.input.checked = false
    render()
    cancelRestart.focus()
  })
  addListener(cancelRestart, 'click', () => {
    restartConfirmation.dataset.open = 'false'
    render()
  })
  addListener(confirmRestart, 'click', () => {
    if (state.nativeSync === 'account-change' && state.configured) {
      request('reconfigure', { allowInterrupt: takeoverConsent.input.checked })
    }
  })
  addListener(updateButton, 'click', () => {
    if (hasForegroundPending() || state.restarting || state.setupPending) return
    state.updateOpen = true
    updateNotice.hidden = true
    state.update = null
    updateConsent.input.checked = false
    request('checkUpdate')
  })
  addListener(updateLater, 'click', () => { updateNotice.hidden = true })
  addListener(updateView, 'click', () => {
    if (hasForegroundPending() || state.restarting || state.setupPending) return
    state.update = dailyUpdate
    state.updateOpen = true
    updateConsent.input.checked = false
    updateNotice.hidden = true
    setOpen(true)
  })
  addListener(cancelUpdate, 'click', () => {
    state.updateOpen = false
    render()
    updateButton.focus()
  })
  addListener(confirmUpdate, 'click', () => {
    if (state.update?.available) request('installUpdate', {
      updateId: state.update.updateId, allowInterrupt: updateConsent.input.checked,
    })
  })
  addListener(rechargeButton, 'click', () => {
    if (hasForegroundPending() && !hasActivePending('rechargeInfo')) return
    showView('wallet')
    if (!state.rechargeInfo) request('rechargeInfo')
    else if (rechargeValue() && rechargeMethod()) {
      request('rechargeAmount', { amount: rechargeValue(), paymentMethod: rechargeMethod() })
    }
  })
  addListener(rechargeAmountInput, 'input', () => {
    state.rechargeAmount = rechargeAmountInput.value
    payAfterAmount = false
    state.rechargePayment = null
    state.rechargePaymentAmount = ''
    render()
  })
  addListener(rechargeAmountInput, 'change', () => {
    if (hasForegroundPending() || !rechargeValue() || !rechargeMethod()) return
    request('rechargeAmount', { amount: rechargeValue(), paymentMethod: rechargeMethod() })
  })
  addListener(rechargeMethodSelect, 'change', () => {
    if (hasForegroundPending()) return
    state.rechargePaymentMethod = rechargeMethodSelect.value
    state.rechargePayment = null
    state.rechargePaymentAmount = ''
    render()
    if (rechargeValue() && rechargeMethod()) {
      request('rechargeAmount', { amount: rechargeValue(), paymentMethod: rechargeMethod() })
    }
  })
  addListener(rechargeSubmit, 'click', () => {
    const amount = rechargeValue()
    const paymentMethod = rechargeMethod()
    if (!amount || !paymentMethod) return
    // Leaving the amount field to click here starts pricing first; the click must not be lost.
    if (hasActivePending('rechargeAmount')) {
      payAfterAmount = true
      render()
      return
    }
    if (!hasForegroundPending()) request('rechargePay', { amount, paymentMethod })
  })
  addListener(rechargePaymentButton, 'click', () => {
    const payment = state.rechargePayment
    if (!payment?.paymentUrl) return
    const fields = payment.fields && typeof payment.fields === 'object' ? payment.fields : {}
    if (Object.keys(fields).length) {
      const form = document.createElement('form')
      form.action = payment.paymentUrl
      form.method = 'POST'
      form.target = '_blank'
      for (const [name, value] of Object.entries(fields)) {
        if (!/^[\w.-]{1,100}$/.test(name) || value === null || value === undefined) continue
        const input = document.createElement('input')
        input.type = 'hidden'
        input.name = name
        input.value = String(value)
        form.appendChild(input)
      }
      document.body.appendChild(form)
      form.submit()
      form.remove()
    } else {
      window.open(payment.paymentUrl, '_blank', 'noopener,noreferrer')
    }
  })
  addListener(restoreButton, 'click', () => {
    confirmation.dataset.open = 'true'
    restoreConsent.input.checked = false
    render()
    cancelRestore.focus()
  })
  addListener(cancelRestore, 'click', () => {
    confirmation.dataset.open = 'false'
    render()
  })
  addListener(confirmRestore, 'click', () => request('restore', { allowInterrupt: restoreConsent.input.checked }))
  addListener(document, 'pointerdown', (event) => {
    // A popover dismisses on outside clicks, except while a login draft would be lost.
    if (!state.open || !state.loggedIn || panel.contains(event.target) || badge.contains(event.target)) return
    setOpen(false)
  }, true)
  addListener(document, 'keydown', (event) => {
    if (event.key === 'Escape' && state.open) {
      event.preventDefault()
      setOpen(false)
      badge.focus()
    }
  })
  addListener(document, 'visibilitychange', () => {
    if (!document.hidden) {
      request('status')
      checkDailyUpdate()
    }
  })
  addListener(window, 'resize', scheduleBadgePlacement)
  if (window.visualViewport) addListener(window.visualViewport, 'resize', scheduleBadgePlacement)
  const pollTimer = window.setInterval(() => {
    if (!document.hidden) request('status')
  }, 60 * 1000)
  cleanups.push(() => window.clearInterval(pollTimer))
  const balanceTimer = window.setInterval(() => {
    if (Date.now() >= nextBalanceAt) refreshBalance()
  }, 1000)
  cleanups.push(() => window.clearInterval(balanceTimer))
  const authTimer = window.setInterval(() => {
    if (state.nativeRepairAt && Date.now() - state.nativeRepairAt > 90000) {
      finishNativeRepair('unavailable')
      render()
    }
    if (state.open && !state.loggedIn && (state.verificationRetryAt || state.passwordResetRetryAt)) render()
  }, 1000)
  cleanups.push(() => window.clearInterval(authTimer))

  const runtime = {
    startNativeRepair() {
      if (disposed) return
      state.nativeRepairAt = Date.now()
      state.nativeCheckOpen = true
      state.nativeCheck = { ...state.nativeCheck, status: 'repairing', canRepair: false }
      state.nativeSync = 'pending'
      nativeReloadRequested = true
      safe(() => window.sessionStorage.setItem(nativeCheckKey, JSON.stringify({
        startedAt: state.nativeRepairAt, updates: state.nativeCheck.updates,
        fast: state.nativeCheck.fast, ultra: state.nativeCheck.ultra,
      })))
      render()
    },
    restartFailed() {
      if (disposed) return
      state.restarting = false
      state.message = ''
      state.error = 'Codex 重启未完成。请稍后重试，或关闭 Codex 后通过桌面“Codex - yisama”重新打开。'
      render()
    },
    consumeNativeReloadRequest() {
      const requested = nativeReloadRequested
      nativeReloadRequested = false
      return requested
    },
    nativeStatus(status) {
      if (disposed || !['pending', 'syncing', 'synced', 'error', 'account-change', 'unsupported',
        'reload-required', 'reload-blocked'].includes(status)) return
      if (state.nativeSync === status) return
      state.nativeSync = status
      if (['synced', 'unsupported', 'error', 'account-change', 'reload-blocked'].includes(status)) {
        finishNativeRepair(status === 'synced' ? 'ready' : status === 'reload-blocked' ? 'blocked' : status)
      }
      if (status === 'synced') state.restartRequired = false
      render()
    },
    receive(response) {
      if (disposed || !response || !Number.isFinite(response.id)) return false
      if (dailyUpdateRequest?.id === response.id) {
        dailyUpdateRequest.finish(response.ok === true ? response.data : null)
        return true
      }
      if (balanceRequest?.id === response.id) {
        balanceRequest.finish(response.ok === true ? response.data : null)
        return true
      }
      const entry = pending.get(response.id)
      if (!entry) return false
      pending.delete(response.id)
      window.clearTimeout(entry.timer)
      const queuedPay = entry.action === 'rechargeAmount' && payAfterAmount
      if (queuedPay) payAfterAmount = false
      if (entry.action === 'status' && (entry.id !== latestStatusId || hasForegroundPending() ||
        state.oauthLoginId || entry.foregroundVersion !== foregroundVersion)) return true
      if (entry.action !== 'status' && entry.foregroundVersion !== foregroundVersion) return true
      let startSetup = false
      if (response.ok === true && response.data && typeof response.data === 'object') {
        const data = response.data
        state.error = ''
        if (entry.action === 'codexCheck' || entry.action === 'codexRepair') {
          state.nativeCheck = normalizeNativeCheck(data)
          if (data.status !== 'repairing') finishNativeRepair(state.nativeCheck.status)
        } else if (entry.action === 'checkUpdate') {
          state.update = normalizeUpdate(data)
        } else if (entry.action === 'installUpdate') {
          state.restarting = data.restartRequired === true
          state.message = '更新包已校验，正在重启 Codex。'
        } else if (entry.action === 'authOptions') {
          state.authReady = true
          state.passwordLoginEnabled = data.auth?.passwordLoginEnabled === true
          state.registrationEnabled = data.auth?.registrationEnabled === true
          state.phoneLoginEnabled = data.auth?.phoneLoginEnabled === true
          state.smsPasswordResetEnabled = data.auth?.smsPasswordResetEnabled === true
          state.smsRegistrationEnabled = data.auth?.smsRegistrationEnabled === true
          if (!(state.registrationEnabled || state.smsRegistrationEnabled) && state.authMode === 'register') setAuthMode('login')
          state.emailVerificationEnabled = data.auth?.emailVerificationEnabled === true
          state.googleLoginEnabled = data.auth?.googleLoginEnabled === true
          state.githubLoginEnabled = data.auth?.githubLoginEnabled === true
          state.message = !state.passwordLoginEnabled ? '站点暂未开放密码登录。' : ''
        } else if (['oauthStart', 'oauthStatus'].includes(entry.action) && data.auth?.step === 'oauth') {
          state.oauthLoginId = cleanText(data.auth.loginId, 100)
          if (!state.oauthLoginId) failure(entry, 'AUTH_OAUTH_REJECTED')
          else {
            state.message = ''
            scheduleOAuthPoll()
          }
        } else if (entry.action === 'oauthCancel' && data.cancelled === true) {
          clearOAuth()
          state.message = '快捷登录已取消。'
        } else if (entry.action === 'login' && data.auth?.step === 'twoFactor') {
          state.loginId = cleanText(data.auth.loginId, 100)
          state.message = '请完成账号的二次验证。'
          clearAuthSecrets()
          window.setTimeout(() => twoFactorField.input.focus(), 0)
        } else if (['register', 'registerPhone'].includes(entry.action) && data.registered === true) {
          state.authMode = 'login'
          state.smsSent = false
          smsAgreement.checked = false
          clearAuthSecrets()
          state.message = '注册成功，请使用新账号登录。'
        } else if (entry.action === 'sendRegistrationSms' && data.smsSent === true) {
          state.smsSent = true
          state.verificationRetryAt = Date.now() + 60 * 1000
          state.message = '验证码已发送，请查看短信。'
        } else if (entry.action === 'sendVerification' && data.verificationSent === true) {
          state.verificationRetryAt = Date.now() + 60 * 1000
          state.message = '验证码已发送，请查看邮箱。'
        } else if (entry.action === 'sendPasswordResetVerification' && data.passwordResetVerificationSent === true) {
          state.passwordResetRetryAt = Date.now() + 60 * 1000
          state.message = state.smsPasswordResetEnabled ? '验证码已发送，请查看短信。' : '如果邮箱已注册，验证码将发送到邮箱。'
        } else if (entry.action === 'resetPassword' && data.passwordReset === true) {
          state.authMode = 'login'
          usernameField.input.value = passwordResetEmail.input.value.trim()
          clearAuthSecrets()
          state.message = '密码已重置，请使用新密码登录。'
          window.setTimeout(() => passwordField.input.focus(), 0)
        } else if (entry.action === 'rechargeInfo') {
          state.rechargeInfo = data
          state.view = 'wallet'
          state.rechargeAmount = ''
          state.rechargePaymentMethod = data.paymentMethods?.[0]?.type || ''
          state.rechargePaymentAmount = ''
          state.rechargePayment = null
        } else if (entry.action === 'redeem') {
          state.redeemCode = ''
          applyData(data, false, entry.id)
          state.message = '兑换成功，余额已更新。'
        } else if (entry.action === 'rechargeAmount') {
          state.rechargePaymentAmount = cleanText(String(data.paymentAmount ?? ''), 40)
        } else if (entry.action === 'rechargePay') {
          state.rechargePayment = {
            paymentUrl: cleanText(data.paymentUrl, 2000),
            fields: data.fields && typeof data.fields === 'object' ? data.fields : {},
            amount: Number(data.amount) || rechargeValue(),
          }
          state.message = '订单已创建。请在 10 分钟内完成支付，超时请重新创建订单。'
        } else {
          if (entry.action === 'oauthStatus') clearOAuth()
          applyData(data, entry.action === 'status', entry.id)
          if (['restore', 'reconfigure'].includes(entry.action) && data.restartRequired) {
            state.restarting = true
            state.nativeSync = ''
            nativeReloadRequested = false
            restartConfirmation.dataset.open = 'false'
          }
          if (data.configured && ['select', 'login'].includes(entry.action)) state.nativeSync = 'pending'
          startSetup = (entry.action === 'oauthStatus' || (entry.action === 'login' && !entry.setup)) &&
            state.loggedIn && state.setupPending
          if (startSetup) state.message = '登录成功，正在准备配置。'
        }
      } else failure(entry, response.code)
      if (entry.action !== 'status') foregroundVersion += 1
      if (entry.action === 'status' && response.ok === true) {
        state.statusKnown = true
        if (!state.loggedIn && !autoOpened) { autoOpened = true; state.open = true }
      }
      render()
      if (response.ok === true && state.loggedIn) {
        nextBalanceAt = Math.min(nextBalanceAt, Date.now() +
          (state.pendingSettlement ? options.settlementPollMs ?? 3000 : options.balancePollMs ?? 15000))
      }
      if (startSetup) request('login')
      if (entry.action === 'status' && response.ok === true && !state.loggedIn && !state.authReady) request('authOptions')
      if (queuedPay && response.ok === true && rechargeValue() && rechargeMethod()) {
        request('rechargePay', { amount: rechargeValue(), paymentMethod: rechargeMethod() })
      }
      if (entry.action === 'rechargeInfo' && response.ok === true && rechargeValue() && rechargeMethod()) {
        request('rechargeAmount', { amount: rechargeValue(), paymentMethod: rechargeMethod() })
      }
      return true
    },
    dispose() {
      if (disposed) return
      window.__yisamaThreadScrollFix?.dispose?.()
      if (state.oauthLoginId) {
        safe(() => window.yisamaAssistantCommand?.(JSON.stringify({
          id: ++sequence, action: 'oauthCancel', loginId: state.oauthLoginId,
        }))?.catch?.(() => {}))
      }
      clearOAuth()
      disposed = true
      for (const entry of pending.values()) window.clearTimeout(entry.timer)
      if (balanceRequest) window.clearTimeout(balanceRequest.timer)
      if (dailyUpdateRequest) window.clearTimeout(dailyUpdateRequest.timer)
      dailyUpdateRequest = null
      balanceRequest = null
      pending.clear()
      clearAuthSecrets()
      state.loginId = ''
      cleanups.splice(0).reverse().forEach((cleanup) => safe(cleanup))
      root.remove()
      if (window.__yisamaInfiniteAssistant === runtime) delete window.__yisamaInfiniteAssistant
    },
    snapshot() {
      return {
        loggedIn: state.loggedIn, configured: state.configured, username: state.username, quota: state.quota,
        group: state.group, groupLabel: state.groupLabel, groups: state.groups.map((group) => ({ ...group })),
        model: state.model, models: [...state.models], message: state.message, restartRequired: state.restartRequired,
        open: state.open, staleQuota: state.staleQuota, setupPending: state.setupPending, nativeSync: state.nativeSync,
        restarting: state.restarting,
        oauthPending: Boolean(state.oauthLoginId) || hasActivePending('oauthStart'),
        balanceMode: state.balanceMode, pendingSettlement: state.pendingSettlement,
      }
    },
  }
  window.__yisamaInfiniteAssistant = runtime
  render()
  scheduleBadgePlacement()
  request('status')
  checkDailyUpdate()
  return runtime
}

export function makeAssistantScript() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return `(() => {
    const installThreadScrollFix = ${installThreadScrollFix.toString()};
    const install = ${installAssistantUI.toString()};
    const options = ${JSON.stringify({ version })};
    let topFrame = false;
    try { topFrame = window.top === window; } catch {}
    if (!topFrame || window.location.href !== 'app://-/index.html') return null;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => install(options, installThreadScrollFix), { once: true });
      return null;
    }
    return install(options, installThreadScrollFix);
  })()`
}

export const REMOVE_ASSISTANT_SCRIPT = `(() => {
  let topFrame = false;
  try { topFrame = window.top === window; } catch {}
  if (!topFrame || window.location.href !== 'app://-/index.html') return;
  window.__yisamaThreadScrollFix?.dispose?.();
  window.__yisamaInfiniteAssistant?.dispose?.();
})()`
