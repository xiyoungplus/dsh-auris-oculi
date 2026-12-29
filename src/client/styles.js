// 主题颜色变量（C）与页面内联样式表（S）。
module.exports = function createStyles() {
  const C = {
    bg: 'var(--dsw-alias-bg-base, #101014)',
    card: 'var(--dsw-alias-card-fill, rgba(255,255,255,0.045))',
    border: 'var(--dsw-alias-border-l2, rgba(255,255,255,0.12))',
    layer1: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.035))',
    layer2: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.065))',
    text: 'var(--dsw-alias-label-primary, #ececf1)',
    muted: 'var(--dsw-alias-label-secondary, #a0a0aa)',
    faint: 'var(--dsw-alias-label-tertiary, #6f6f7a)',
    accent: 'var(--dsw-alias-brand-primary, #4f7cff)',
    onAccent: 'var(--dsw-alias-label-on-color, #ffffff)',
    error: 'var(--dsw-alias-label-error, #ff6b6b)',
    warn: 'var(--dsw-alias-label-warning, #e0a33e)',
    success: 'var(--dsw-alias-label-success, #3ecf8e)',
    mono: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace)'
  }

  const S = {
    // 2026-12-09：页面从「整页独立面板」改成「设置页里的一节」。
    // 原来那套 height:100% + 48px 顶部避让是给 main 槽用的（要躲开窗口标题栏），
    // 嵌进设置页会把内容顶下去一大截、还多出一块自己的背景色。
    // 现在只留正常的块级留白——设置页自己负责滚动和外边距。
    page: {
      color: C.text,
      boxSizing: 'border-box',
      padding: '2px 0 16px'
    },
    inner: { maxWidth: 980, margin: '0 auto' },
    header: { display: 'flex', alignItems: 'center', gap: 14 },
    brand: {
      width: 44,
      height: 44,
      borderRadius: 13,
      background: 'rgba(79,124,255,0.14)',
      color: C.accent,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: '0 0 auto'
    },
    title: { margin: 0, fontSize: 24, lineHeight: 1.2, fontWeight: 650, letterSpacing: '-0.02em' },
    subtitle: { margin: '4px 0 0', fontSize: 13, color: C.muted },
    back: {
      marginLeft: 'auto',
      height: 34,
      padding: '0 12px',
      borderRadius: 9,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.muted,
      fontSize: 12.5,
      cursor: 'pointer'
    },
      cardTitle: {
        fontSize: 14,
        fontWeight: 600,
        color: C.text,
        display: 'flex',
        alignItems: 'baseline',
        gap: 6,
        marginBottom: 2
      },
    card: {
      background: C.card,
      border: '1px solid ' + C.border,
      borderRadius: 16,
      padding: 20,
      marginTop: 18
    },
    h2: { margin: 0, fontSize: 16, fontWeight: 620 },
    cardDesc: { margin: '5px 0 0', fontSize: 12.5, lineHeight: 1.6, color: C.muted, wordBreak: 'break-word' },
    tag: {
      flex: '0 0 auto',
      fontSize: 11,
      color: C.accent,
      background: 'rgba(79,124,255,0.12)',
      border: '1px solid rgba(79,124,255,0.28)',
      padding: '3px 9px',
      borderRadius: 999
    },
    row: { display: 'flex', gap: 10, marginTop: 14 },
    input: {
      flex: 1,
      minWidth: 0,
      height: 40,
      borderRadius: 10,
      border: '1px solid ' + C.border,
      background: C.layer1,
      color: C.text,
      padding: '0 12px',
      fontSize: 13.5,
      outline: 'none'
    },
    button: {
      height: 40,
      padding: '0 18px',
      borderRadius: 10,
      border: 'none',
      background: C.accent,
      color: C.onAccent,
      fontSize: 13.5,
      fontWeight: 600,
      cursor: 'pointer',
      whiteSpace: 'nowrap'
    },
    buttonDisabled: { opacity: 0.55, cursor: 'default' },
    options: {
      display: 'flex',
      gap: 18,
      alignItems: 'center',
      marginTop: 12,
      fontSize: 12.5,
      color: C.muted,
      flexWrap: 'wrap'
    },
    select: {
      height: 32,
      borderRadius: 8,
      border: '1px solid ' + C.border,
      background: C.layer1,
      color: C.text,
      padding: '0 8px',
      fontSize: 12.5
    },
    error: {
      marginTop: 12,
      padding: '9px 12px',
      borderRadius: 9,
      border: '1px solid rgba(255,107,107,0.35)',
      background: 'rgba(255,107,107,0.08)',
      color: C.error,
      fontSize: 12.5,
      lineHeight: 1.5,
      wordBreak: 'break-word'
    },
    status: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 16, fontSize: 12.5, color: C.muted },
    dot: { width: 8, height: 8, borderRadius: 999, flex: '0 0 auto' },
    bar: { height: 6, borderRadius: 999, background: C.layer2, overflow: 'hidden', marginTop: 10 },
    barFill: { height: '100%', borderRadius: 999, background: C.accent, transition: 'width .3s ease' },
    log: {
      marginTop: 12,
      background: C.layer1,
      border: '1px solid ' + C.border,
      borderRadius: 10,
      padding: '10px 12px',
      maxHeight: 200,
      overflow: 'auto',
      fontFamily: C.mono,
      fontSize: 11.5,
      lineHeight: 1.65,
      color: C.muted,
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word'
    },
    actions: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
    secondary: {
      height: 32,
      padding: '0 12px',
      borderRadius: 8,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.text,
      fontSize: 12.5,
      cursor: 'pointer'
    },
    secondarySmall: {
      height: 26,
      padding: '0 9px',
      borderRadius: 7,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.muted,
      fontSize: 11.5,
      cursor: 'pointer'
    },
    secondaryLink: {
      height: 32,
      padding: '0 12px',
      borderRadius: 8,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.text,
      fontSize: 12.5,
      textDecoration: 'none',
      display: 'inline-flex',
      alignItems: 'center'
    },
    thumbs: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8, marginTop: 14 },
    thumb: { width: '100%', borderRadius: 8, border: '1px solid ' + C.border, display: 'block' },
    report: {
      marginTop: 14,
      background: C.layer1,
      border: '1px solid ' + C.border,
      borderRadius: 12,
      padding: 16,
      maxHeight: 440,
      overflow: 'auto',
      fontSize: 12.5,
      lineHeight: 1.7,
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      color: C.text,
      fontFamily: 'var(--dsh-font-family-text, inherit)'
    },
    historyRow: {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      width: '100%',
      background: C.layer1,
      border: '1px solid ' + C.border,
      borderRadius: 8,
      padding: '7px 10px',
      color: C.text,
      cursor: 'pointer',
      textAlign: 'left',
      fontFamily: 'inherit'
    },
    more: {
      border: '1px dashed ' + C.border,
      borderRadius: 14,
      padding: '18px 20px',
      marginTop: 16,
      color: C.faint,
      fontSize: 12.5,
      lineHeight: 1.6
    },
    footer: { marginTop: 18, fontSize: 11.5, lineHeight: 1.7, color: C.faint, wordBreak: 'break-word' },
    tabs: {
      display: 'flex',
      gap: 4,
      marginTop: 20,
      padding: 4,
      background: C.layer1,
      border: '1px solid ' + C.border,
      borderRadius: 12,
      overflowX: 'auto'
    },
    tab: {
      flex: '0 0 auto',
      height: 34,
      padding: '0 14px',
      borderRadius: 9,
      border: 'none',
      background: 'transparent',
      color: C.muted,
      fontSize: 12.5,
      fontWeight: 550,
      cursor: 'pointer',
      whiteSpace: 'nowrap'
    },
    tabActive: {
      background: C.accent,
      color: C.onAccent,
      fontWeight: 620
    }
  }

  return { C, S }
}
