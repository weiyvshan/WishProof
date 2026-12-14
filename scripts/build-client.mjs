#!/usr/bin/env node
// 把 dsh-plugin/client/ 和 easyeda-viewer 的源码打成宿主要的客户端模块 dsh-plugin/client.js。
//
// 本仓库运行时没有依赖，构建产物直接提交；只有升级查看器或改了 dsh-plugin/client/ 才需要重打：
//   git clone --depth 1 --branch v0.7.17 https://github.com/easyeda/easyeda-viewer.git <目录>
//   cd <目录> && npm ci --ignore-scripts
//   node scripts/build-client.mjs <目录>
// esbuild 用查看器那边装好的（vite 带来的），这里不另装。
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CLIENT = join(ROOT, 'dsh-plugin', 'client')
const VIEWER_VERSION = '0.7.17' // 换版本要重新核对下面几处对查看器源码的改写

const viewerDir = resolve(process.argv[2] ?? '')
if (process.argv[2] === undefined) {
  console.error('用法：node scripts/build-client.mjs <easyeda-viewer 检出目录>')
  process.exit(2)
}
const viewerPkg = JSON.parse(await readFile(join(viewerDir, 'package.json'), 'utf8'))
if (viewerPkg.name !== 'easyeda-viewer' || viewerPkg.version !== VIEWER_VERSION) {
  console.error(`需要 easyeda-viewer ${VIEWER_VERSION}，${viewerDir} 里是 ${viewerPkg.name} ${viewerPkg.version}`)
  process.exit(2)
}
const rootPkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const esbuild = createRequire(pathToFileURL(join(viewerDir, 'package.json')))('esbuild')

/** 必须恰好命中一处的替换：查看器改了这段样式就让构建失败，而不是悄悄漏掉。 */
function replaceOnce(text, pattern, replacement, what) {
  const hits = text.match(new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`))
  if (hits === null || hits.length !== 1) throw new Error(`styles.css 里的“${what}”应出现 1 次，实际 ${hits?.length ?? 0} 次`)
  return text.replace(pattern, replacement)
}

/**
 * 查看器的样式表是按独占整个页面写的，嵌进宿主前把作用在页面上的规则收到 .ev-shell 里：
 * 全局 box-sizing、html/body 的边距背景字体、#app 的高度都会改到宿主自己的界面。
 */
function scopeViewerCss(css) {
  let out = css
  out = replaceOnce(out, /^:root \{/mu, '.ev-shell {', ':root 变量')
  out = replaceOnce(out, /^\.ev-shell,\r?\nhtml\[data-theme="light"\] \{/mu, '.ev-shell {', '浅色主题选择器')
  out = replaceOnce(out, /^\.ev-shell\[data-theme="dark"\],\r?\nhtml\[data-theme="dark"\] \{/mu, '.ev-shell[data-theme="dark"] {', '深色主题选择器')
  out = replaceOnce(out, /^\* \{ box-sizing: border-box; \}/mu, '.ev-shell, .ev-shell *, .ev-shell *::before, .ev-shell *::after { box-sizing: border-box; }', '全局 box-sizing')
  out = replaceOnce(out, /^html, body \{[^}]*\}/mu, '.ev-shell { font-family: var(--ev-font); font-size: 13px; line-height: normal; }', 'html/body 规则')
  out = replaceOnce(out, /^#app \{ height: 100%; \}\r?\n/mu, '', '#app 规则')
  // 剩下的顶层选择器都应带查看器自己的前缀
  const stray = [...out.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/(?:^|\})\s*([^{}@]+)\{/gu)]
    .flatMap(match => match[1].split(','))
    .map(selector => selector.trim())
    .filter(selector => selector !== '' && !/^(?:[a-z]+)?\.(?:ev|ann)-|^(?:from|to|\d+%)$/u.test(selector))
  if (stray.length > 0) throw new Error(`styles.css 里有不带 .ev-/.ann- 前缀的选择器：${[...new Set(stray)].slice(0, 5).join(' | ')}`)
  return out
}

const viewerSources = {
  name: 'viewer-sources',
  setup(build) {
    build.onResolve({ filter: /^easyeda-viewer$/ }, () => ({ path: join(viewerDir, 'src', 'embed.ts') }))
    // 拖放模块会在 window 上拦截文件拖放，换成空实现，见 dnd-stub.js
    build.onResolve({ filter: /^\.\/dnd$/ }, args => args.importer.startsWith(join(viewerDir, 'src'))
      ? { path: join(CLIENT, 'dnd-stub.js') }
      : undefined)
    build.onLoad({ filter: /\.css$/ }, async args => {
      const raw = await readFile(args.path, 'utf8')
      const css = args.path === join(viewerDir, 'src', 'styles.css') ? scopeViewerCss(raw) : raw
      const { code } = await esbuild.transform(css, { loader: 'css', minify: true })
      return {
        contents: `import { addCss } from ${JSON.stringify(join(CLIENT, 'css.js'))}\naddCss(${JSON.stringify(code.trim())})\n`,
        loader: 'js',
      }
    })
  },
}

const result = await esbuild.build({
  entryPoints: [join(CLIENT, 'index.js')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2021',
  minify: true,
  legalComments: 'none',
  external: ['react'],
  define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(VIEWER_VERSION), 'import.meta.env': '{}' },
  plugins: [viewerSources],
  logLevel: 'warning',
})

const body = result.outputFiles[0].text
const banner = [
  `/*! ${rootPkg.name} 的客户端模块，由 scripts/build-client.mjs 生成，不要手改。`,
  ` *  内含 easyeda-viewer ${VIEWER_VERSION}（Apache-2.0，https://github.com/easyeda/easyeda-viewer），`,
  ' *  打包时改了两处：样式规则收进 .ev-shell，拖放模块换成空实现。',
  ' *  另含 leafer-ui（MIT）和 fflate（MIT）。许可证全文见同目录 client.LICENSES.txt。 */',
].join('\n')
const wrapped = `${banner}\nwindow.__ModuleLoader__.load({id:${JSON.stringify(rootPkg.name)},factory:require=>{var module={exports:{}};var exports=module.exports;${body}\nreturn module.exports}});\n`
await writeFile(join(ROOT, 'dsh-plugin', 'client.js'), wrapped)

// 随产物带上被打进去的第三方代码的许可证
const notices = [`easyeda-viewer ${VIEWER_VERSION}\nhttps://github.com/easyeda/easyeda-viewer\n\n${await readFile(join(viewerDir, 'LICENSE'), 'utf8')}`]
for (const dep of ['leafer-ui', 'fflate']) {
  const dir = join(viewerDir, 'node_modules', dep) // leafer-ui 的 @leafer/*、@leafer-ui/* 子包同作者同许可证
  const { version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  notices.push(`${dep} ${version}\n\n${await readFile(join(dir, 'LICENSE'), 'utf8')}`)
}
await writeFile(join(ROOT, 'dsh-plugin', 'client.LICENSES.txt'), notices.join(`\n\n${'-'.repeat(72)}\n\n`))

console.log(`dsh-plugin/client.js ${(wrapped.length / 1024).toFixed(0)} KB`)
