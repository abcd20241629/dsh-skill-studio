// DSH client entry: registers the "skill 创造台" sidebar item and main panel.
// The panel content is a same-origin page served by lib/ui.js, embedded in an
// iframe so the whole UI lives in web/ as plain HTML/CSS/JS.
window.__ModuleLoader__.load({
  id: 'dsh-skill-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'skill-studio'
    const SRC = '/skill-studio'

    function PanelRoot() {
      return h('div', {
        style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: '#F4F0EA' },
      }, h('iframe', {
        src: SRC,
        title: 'skill 创造台',
        style: { flex: '1 1 auto', width: '100%', minHeight: 0, border: '0', display: 'block' },
      }))
    }

    function PanelIcon({ size }) {
      const s = size || 16
      return h('svg', {
        width: s,
        height: s,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 4 }),
        h('path', { d: 'M12 4v16' }),
        h('circle', { cx: 7.6, cy: 9, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      )
    }

    function apply(ctx) {
      const slots = ctx.get ? ctx.get('slots') : ctx.slots
      if (!slots) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, PanelRoot))
      slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 65,
        label: () => 'skill 创造台',
      }, PanelIcon))
    }

    return { inject: ['slots'], apply }
  },
})
