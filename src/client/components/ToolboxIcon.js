// 设置页「感知工具箱」用的工具箱图标（内联 SVG）。
module.exports = function createToolboxIcon({ h }) {
  function ToolboxIcon(props) {
    const size = props && props.size ? props.size : 18
    const active = !!(props && props.active)
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      style: { opacity: active ? 1 : 0.82 },
      'aria-hidden': true
    },
      h('rect', { x: 3, y: 7, width: 18, height: 13, rx: 2.5 }),
      h('path', { d: 'M8 7V5.5A1.5 1.5 0 0 1 9.5 4h5A1.5 1.5 0 0 1 16 5.5V7' }),
      h('path', { d: 'M3 11h18' }),
      h('path', { d: 'M10 13.5h4' })
    )
  }

  return { ToolboxIcon }
}
