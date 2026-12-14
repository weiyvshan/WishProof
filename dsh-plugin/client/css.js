// 查看器的样式表在打包时变成对 addCss 的调用。模块求值只把文本存起来，
// 真正挂到页面上由 apply 里的 effect 做，插件卸载时一起摘掉。

// 主题和语言跟宿主走，查看器工具栏里自己的这两个按钮不显示
const sheets = ['.ev-shell [data-act="lang"],.ev-shell [data-act="theme"]{display:none}']

export function addCss(text) {
  sheets.push(text)
}

/** 把样式挂到 <head>，返回摘除函数。 */
export function mountCss() {
  const style = document.createElement('style')
  style.dataset.wishproofEdaViewer = ''
  style.textContent = sheets.join('\n')
  document.head.append(style)
  return () => style.remove()
}
