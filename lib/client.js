/**
 * WorkBuddy 每日签到 — browser half.
 *
 * 在左侧栏底部加一个「每日签到」入口，点开后在右侧栏 Browser 标签里打开插件
 * 自带的面板（host half 在 127.0.0.1:7865 上提供）。面板里能看到今日签到状态、
 * 连签天数、积分和最近记录，也可以手动补签。
 *
 * 与内置插件相同的 lazy-CJS 客户端 bundle 契约：脚本执行时只注册 factory，
 * 真正的模块代码在 Loader 物化插件时才运行。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workbuddy-checkin',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const { jsx, jsxs } = require('react/jsx-runtime')

    /** 固定回环地址，host half 的面板服务器就在这里。 */
    const PANEL_URL = 'http://127.0.0.1:7865/'

    const CSS = `
      .dsh-wbck-entry {
        display: flex;
        align-items: center;
        gap: 8px;
        width: calc(100% + 4px);
        height: 36px;
        margin: 2px -2px;
        padding: 0 8px;
        border-radius: var(--dsw-radius-md, 8px);
        color: var(--dsw-alias-label-primary, inherit);
        font: inherit;
        font-size: 14px;
        text-decoration: none;
        white-space: nowrap;
        overflow: hidden;
        cursor: pointer;
      }
      .dsh-wbck-entry:hover {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
        text-decoration: none;
      }
      .dsh-wbck-entry:focus-visible {
        outline: var(--dsw-focus-ring-width, 2px) solid
          var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #2563eb));
        outline-offset: -2px;
      }
      .dsh-wbck-entry.dsh-wbck-rail {
        width: 36px;
        height: 36px;
        margin: 0;
        padding: 0;
        justify-content: center;
      }
      .dsh-wbck-entry.dsh-wbck-rail .dsh-wbck-label { display: none; }
      .dsh-wbck-label { overflow: hidden; text-overflow: ellipsis; }
      .dsh-wbck-mark {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 22px;
        height: 16px;
        padding: 0 4px;
        border-radius: 4px;
        background: linear-gradient(135deg, #0ea5e9, #0b8f6b);
        color: #fff;
        font-family: var(--ds-font-family-code, ui-monospace, monospace);
        font-size: 10px;
        font-weight: 700;
        line-height: 1;
        flex: none;
      }
      @media (max-width: 760px) {
        .dsh-wbck-entry .dsh-wbck-label { display: none; }
      }
    `

    function createOpenAction(ctx) {
      return function openPanel(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()

        const sidebarRight = ctx.get('sidebarRight')
        if (sidebarRight && typeof sidebarRight.openTab === 'function') {
          try {
            sidebarRight.openTab('browser', { params: { url: PANEL_URL }, revealIfOpened: true })
            return
          } catch (error) {
            console.warn('workbuddy-checkin: sidebar browser unavailable, opening externally', error)
          }
        }

        window.open(PANEL_URL, '_blank', 'noopener,noreferrer')
      }
    }

    function SidebarCheckinEntry({ wide, openPanel }) {
      const rail = wide === false
      return jsxs('a', {
        className: 'dsh-wbck-entry' + (rail ? ' dsh-wbck-rail' : ''),
        href: PANEL_URL,
        title: 'WorkBuddy 每日签到',
        'aria-label': 'WorkBuddy 每日签到',
        onClick: openPanel,
        children: [
          jsx('span', { className: 'dsh-wbck-mark', 'aria-hidden': 'true', children: '签' }),
          jsx('span', { className: 'dsh-wbck-label', children: '每日签到' }),
        ],
      })
    }

    function installStyle(ctx) {
      const existing = document.querySelector('style[data-dsh-workbuddy-checkin="true"]')
      if (existing) existing.remove()
      const style = document.createElement('style')
      style.dataset.dshWorkbuddyCheckin = 'true'
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => style.remove(), 'dsh-workbuddy-checkin: styles')
    }

    function apply(ctx) {
      installStyle(ctx)
      const openPanel = createOpenAction(ctx)
      const inject = () => ({ openPanel })

      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'workbuddy-checkin',
            order: 26,
            inject,
          },
          SidebarCheckinEntry,
        ),
      )
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
