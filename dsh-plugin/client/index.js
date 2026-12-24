// DSH 客户端半边：在右侧边栏的文档预览里显示嘉立创EDA专业版工程文件。
// 走宿主的文档预览扩展点：元数据登记到 ctx.documentPreviews，正文登记到
// keyed 插槽 sidebar.right.tab.document。文件字节由宿主读好交进来，这里不读文件。
// 源码经 scripts/build-client.mjs 打成 dsh-plugin/client.js，查看器来自 easyeda/easyeda-viewer。
import { createElement as h, useEffect, useRef, useState } from 'react'
import { createViewer } from 'easyeda-viewer'
import { BINARY_EXTENSIONS, EXTENSIONS, VIEWER_ID, bytesOf, fileNameOf } from './address.js'
import { mountCss } from './css.js'
import { PROJECTS_ID, PROJECTS_KIND } from './projects.js'
import { createProjectsBody } from './projects-page.js'

const LOCALE = 'wishproofEdaViewer'
const SLOT = 'sidebar.right.tab.document'
const PAGE_SLOT = 'sidebar.right.pane.tab'

const zh = {
  title: '嘉立创EDA 查看器', failed: '这个文件显示不出来：{reason}', incomplete: '需要完整的文件内容才能显示',
  projectsTitle: 'WishProof 工程', projectsDescription: '查看各工程导出的原理图和 PCB', refresh: '刷新',
  searching: '正在找工作区里的工程…', searchFailed: '没能列出工程：{reason}',
  noProjects: '这个工作区里还没有 WishProof 工程', noFiles: '还没有导出工程文件，过了 erc 或 drc 闸门才有',
  partial: '工作区文件太多，宿主的搜索没有找完，可能有工程没列出来',
  workspaceRoot: '工作区根目录', thisSession: '本会话', justNow: '刚刚',
  progressNone: '还没过闸门', progressPassed: '已过 {gate}', progressDone: '闸门全部通过', progressDoneProvided: '已走完，其中 {count} 项没有检查（原理图由用户提供）',
  revision: '第 {revision} 版', stageSchematic: '原理图', stagePcb: '原理图和 PCB',
}
const en = {
  title: 'EasyEDA Viewer', failed: 'This file could not be displayed: {reason}', incomplete: 'The complete file is needed to display it',
  projectsTitle: 'WishProof projects', projectsDescription: 'View the schematics and PCBs each project exported', refresh: 'Refresh',
  searching: 'Looking for projects in the workspace…', searchFailed: 'Could not list projects: {reason}',
  noProjects: 'This workspace has no WishProof project yet', noFiles: 'No project file exported yet. One is saved when the erc or drc gate passes',
  partial: 'The workspace has too many files for the host search to finish, so some projects may be missing',
  workspaceRoot: 'Workspace root', thisSession: 'This session', justNow: 'just now',
  progressNone: 'No gate passed yet', progressPassed: 'Passed {gate}', progressDone: 'All gates passed', progressDoneProvided: 'Finished; {count} gates not checked (schematic supplied by the user)',
  revision: 'Rev {revision}', stageSchematic: 'Schematic', stagePcb: 'Schematic and PCB',
}

// 默认只留画布和左上角的图页切换，工具栏可以用画布右上角的按钮展开。
// 工具栏里查看器自己的主题、语言按钮在样式里隐藏了（见 css.js），这两样跟宿主走。
const CHROME = { toolbar: false, left: true, right: false, status: false, logo: false, open: false, annotations: false }
// 侧边栏窄的时候文档树会盖住大半张图，先收起，用户可以用画布左上角的按钮展开。
const WIDE_ENOUGH_FOR_TREE = 640

const rootStyle = { position: 'absolute', inset: 0, overflow: 'hidden', whiteSpace: 'normal' }
const noteStyle = { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, textAlign: 'center', opacity: 0.7 }

/** 宿主没给 useTheme 时的退路：看 color-scheme，再看系统偏好。 */
function themeOf(element) {
  const scheme = getComputedStyle(element).colorScheme
  if (/\bdark\b/u.test(scheme) && !/\blight\b/u.test(scheme)) return 'dark'
  if (/\blight\b/u.test(scheme) && !/\bdark\b/u.test(scheme)) return 'light'
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 宿主当前的语言。查看器只有中英两种，其他语言用英文。 */
function langOf(locale) {
  const active = locale.getLocale?.().active ?? document.documentElement.lang
  return String(active).toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

function createBody(t, locale) {
  return function EdaViewerBody(props) {
    // 宿主的标准 prop：明暗只看 active.colorScheme
    const hostScheme = props.useTheme?.(snapshot => snapshot.active.colorScheme)
    const [lang, setLang] = useState(() => langOf(locale))
    const hostRef = useRef(null)
    const viewerRef = useRef(null)
    const [failure, setFailure] = useState('')
    const data = bytesOf(props.content)
    const name = fileNameOf(props.resourceAddress)

    useEffect(() => {
      const host = hostRef.current
      const viewer = createViewer(host, {
        theme: hostScheme ?? themeOf(host),
        lang,
        chrome: { ...CHROME, left: host.clientWidth >= WIDE_ENOUGH_FOR_TREE },
        onError: error => setFailure(String(error?.message ?? error)),
      })
      viewerRef.current = viewer
      return () => {
        viewerRef.current = null
        viewer.destroy()
      }
    }, [])

    // 只在宿主的语言、主题真的变了才改查看器：setLang 会重建文档树和元件树，
    // 平白调用会把正在点的那一行换掉，点击就落空了
    useEffect(() => locale.subscribe?.(() => setLang(langOf(locale))), [])
    useEffect(() => { viewerRef.current?.setLang(lang) }, [lang])
    useEffect(() => { if (hostScheme !== undefined) viewerRef.current?.setTheme(hostScheme) }, [hostScheme])

    useEffect(() => {
      if (data === undefined || viewerRef.current === null) return
      setFailure('')
      try {
        viewerRef.current.loadMap(new Map([[name, data]]))
      } catch (error) {
        setFailure(String(error?.message ?? error))
      }
    }, [data, name])

    const note = failure !== '' ? t('failed', { reason: failure }) : data === undefined ? t('incomplete') : ''
    return h('div', { style: rootStyle, 'data-wishproof-eda-viewer': '' },
      h('div', { ref: hostRef, style: { position: 'absolute', inset: 0, visibility: note === '' ? 'visible' : 'hidden' } }),
      note === '' ? null : h('div', { style: noteStyle, role: 'status' }, note))
  }
}

// theme：正文里用宿主的 useTheme 读明暗，要声明才给
export const inject = ['slots', 'locale', 'documentPreviews', 'theme']

export function apply(ctx) {
  const t = ctx.locale.bind(LOCALE)
  ctx.effect(() => ctx.locale.register(LOCALE, { zh, en }), 'wishproof-eda-viewer: dictionaries')
  ctx.effect(() => mountCss(), 'wishproof-eda-viewer: styles')
  ctx.effect(() => ctx.documentPreviews.register({
    id: VIEWER_ID,
    extensions: EXTENSIONS,
    binaryExtensions: BINARY_EXTENSIONS,
    priority: 'extension',
    title: () => t('title'),
    loading: 'bytes-complete',
    wrap: false,
  }), 'wishproof-eda-viewer: metadata')
  ctx.effect(() => ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: VIEWER_ID }, createBody(t, ctx.locale))), 'wishproof-eda-viewer: body')

  // 工程页是附加的：宿主缺页签注册表或工作区文件接口时只是没有这一页，查看器照常
  ctx.inject(['sidebarRightTabs', 'remote', 'remote.workspaceFiles'], (inner) => {
    inner.effect(() => inner.sidebarRightTabs.register({
      id: PROJECTS_ID,
      kind: PROJECTS_KIND,
      priority: 'extension',
      title: () => t('projectsTitle'),
      guide: [{ id: 'projects', order: 60, title: () => t('projectsTitle'), description: () => t('projectsDescription') }],
    }), 'wishproof-projects: tab type')
    inner.effect(() => inner.slots.inject(PAGE_SLOT, () => inner.slots.register({ name: PAGE_SLOT, key: PROJECTS_ID }, createProjectsBody(t, inner.remote.workspaceFiles, ctx.locale))), 'wishproof-projects: body')
  })
}
