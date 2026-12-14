// 打包时替换查看器的 src/ui/dnd.ts。
// 原实现在 window 上拦截 dragover 和 drop 并阻止默认行为，嵌进宿主后会抢走
// 宿主自己的文件拖放（往输入框拖图片、拖文件）。预览只显示宿主交来的文件，不需要拖放和选文件。

export function setupDnd() {
  return { destroy() {} }
}

export function desktopBridge() {
  return null
}

export function pickFiles() {
  return Promise.resolve([])
}

export function pickFolder() {
  return Promise.resolve([])
}
