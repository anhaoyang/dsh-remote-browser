// Client half of the remote-browser bundle — RIGHT session-sidebar edition.
//
// Registers a tab type in the right session sidebar (the same seat the built-in
// 终端 / 浏览器 tabs use): a guide entry on the "+" page opens a panel tab that
// embeds the existing /remote-chrome-extension pairing page in an iframe.
// Same-origin, so no CORS and the iframe inherits the session.
window.__ModuleLoader__.load({
  id: 'dsh-remote-browser',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const LABEL = '远程浏览器';
    const PANEL_URL = '/remote-chrome-extension';
    const KEY = 'dsh-remote-browser';
    const KIND = 'remoteBrowser';

    const iconSvg = (size) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
      strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false',
    },
      h('rect', { x: 3, y: 4, width: 18, height: 14, rx: 2 }),
      h('path', { d: 'M3 8.5h18' }),
      h('circle', { cx: 6, cy: 6.2, r: 0.4, fill: 'currentColor' }),
      h('circle', { cx: 8.2, cy: 6.2, r: 0.4, fill: 'currentColor' }),
      h('path', { d: 'M12 18.5v2M8.5 20.5h7' }),
    );

    // Panel body: the iframe with a slim toolbar (refresh + last-reload time).
    function App() {
      const [nonce, setNonce] = React.useState(0);
      const [reloadAt, setReloadAt] = React.useState('');
      const reload = () => {
        setNonce((n) => n + 1);
        setReloadAt(new Date().toLocaleTimeString('zh-CN'));
      };
      return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
            borderBottom: '1px solid var(--dsw-alias-border-secondary, transparent)',
          },
        },
          h('span', { style: { fontSize: 12, opacity: 0.7 } },
            reloadAt ? `已刷新 ${reloadAt}` : '配对与状态面板'),
          h('span', { style: { flex: 1 } }),
          h('button', {
            onClick: reload,
            style: {
              fontSize: 12, padding: '2px 10px', cursor: 'pointer', borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-secondary, transparent)',
              background: 'transparent', color: 'inherit',
            },
          }, '刷新'),
        ),
        h('iframe', {
          key: nonce,
          src: PANEL_URL,
          title: LABEL,
          style: { flex: 1, width: '100%', border: 'none', minHeight: 0 },
        }),
      );
    }

    function Title() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        iconSvg(14), LABEL);
    }

    function GuideIcon() {
      return iconSvg(20);
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        // Stage one: declare the tab type (this is what puts us on the guide page).
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: KEY,
          kind: KIND,
          multiple: false,       // one panel per session is enough
          keepMounted: true,     // keep the iframe alive across docking/session switches
          title: () => LABEL,
          guide: [{
            id: 'new',
            order: 60,
            title: () => LABEL,
            description: () => '配对远程 Chrome 并查看连接状态',
            icon: GuideIcon,
          }],
        }));

        // Stage two: the body and title seats, keyed by the type id.
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: KEY,
          inject: () => ({}),
        }, App)));

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: KEY,
          inject: () => ({}),
        }, Title)));
      },
    };
  },
});
