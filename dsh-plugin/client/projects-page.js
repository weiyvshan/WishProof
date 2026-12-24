// 右侧边栏的“工程”页：按工程分组列出导出的工程文件，点一行交给宿主打开（由查看器显示）。
import { createElement as h, useCallback, useEffect, useState } from 'react'
import { loadProjects, sessionFileAddress } from './projects.js'

// 颜色都从宿主继承：文字用当前色，线和底色用当前色调淡，深浅主题下都能看
const faint = percent => `color-mix(in srgb, currentColor ${percent}%, transparent)`
const styles = {
  root: { position: 'absolute', inset: 0, overflow: 'auto', padding: 16, whiteSpace: 'normal', fontSize: 13, lineHeight: 1.5 },
  bar: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 },
  heading: { flex: 1, fontSize: 14, fontWeight: 600 },
  button: { font: 'inherit', color: 'inherit', background: 'transparent', border: `1px solid ${faint(20)}`, borderRadius: 8, padding: '4px 10px', cursor: 'pointer' },
  note: { opacity: 0.7, padding: '24px 0', textAlign: 'center' },
  project: { border: `1px solid ${faint(14)}`, borderRadius: 12, marginBottom: 10, overflow: 'hidden' },
  summary: { display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%', padding: '10px 12px', font: 'inherit', color: 'inherit', background: 'transparent', border: 0, textAlign: 'left', cursor: 'pointer' },
  twisty: { flex: 'none', width: 12, opacity: 0.6 },
  heading2: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 6 },
  name: { fontWeight: 600, overflowWrap: 'anywhere' },
  hint: { opacity: 0.6, fontSize: 12, overflowWrap: 'anywhere' },
  badge: { fontSize: 11, lineHeight: '16px', padding: '0 6px', borderRadius: 6, border: `1px solid ${faint(30)}` },
  meta: { opacity: 0.6, fontSize: 12 },
  row: { display: 'flex', alignItems: 'center', gap: 10, width: '100%', padding: '7px 12px 7px 32px', font: 'inherit', color: 'inherit', background: 'transparent', border: 0, borderTop: `1px solid ${faint(8)}`, textAlign: 'left', cursor: 'pointer' },
  revision: { flex: 'none', minWidth: 44, fontVariantNumeric: 'tabular-nums' },
  stage: { flex: 1 },
  empty: { opacity: 0.6, padding: '7px 12px 10px 32px', borderTop: `1px solid ${faint(8)}` },
}

const MINUTE = 60_000
const UNITS = [['year', 365 * 24 * 60], ['month', 30 * 24 * 60], ['day', 24 * 60], ['hour', 60], ['minute', 1]]

/** “2 小时前”这类相对时间；不到一分钟的算“刚刚”。 */
function ago(time, lang, t) {
  if (!time) return ''
  const minutes = Math.round((Date.now() - time) / MINUTE)
  if (minutes < 1) return t('justNow')
  const [unit, size] = UNITS.find(([, size]) => minutes >= size)
  return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-Math.floor(minutes / size), unit)
}

export function progressOf(project, t) {
  if (project.complete) return project.provided ? t('progressDoneProvided', { count: project.provided }) : t('progressDone')
  return project.passed === null ? t('progressNone') : t('progressPassed', { gate: project.passed })
}

export function createProjectsBody(t, files, locale) {
  return function ProjectsBody(props) {
    const { sessionId, useTabInfo } = props
    const { tab, panel } = useTabInfo()
    const lang = String(locale?.getLocale?.().active ?? document.documentElement.lang ?? 'en')
    const [state, setState] = useState({ status: 'loading' })
    const [round, setRound] = useState(0)
    // 展开状态：没点过的工程里，只有最近动过的那个展开
    const [toggled, setToggled] = useState({})

    useEffect(() => {
      const abort = new AbortController()
      setState(previous => previous.status === 'ready' ? { ...previous, refreshing: true } : { status: 'loading' })
      loadProjects(files, sessionId, abort.signal).then((result) => {
        if (abort.signal.aborted) return
        setState(result.ok ? { status: 'ready', projects: result.projects, partial: result.partial } : { status: 'failed', reason: result.reason })
      }, (error) => {
        if (!abort.signal.aborted) setState({ status: 'failed', reason: String(error?.message ?? error) })
      })
      return () => abort.abort()
    }, [sessionId, round])

    const open = useCallback((path) => {
      const address = sessionFileAddress(sessionId, path)
      if (panel?.isFloating) tab.actions.openResource(address)
      else tab.actions.openResource(address, { paneId: panel?.id })
    }, [sessionId, tab, panel])

    const bar = h('div', { style: styles.bar },
      h('div', { style: styles.heading }, t('projectsTitle')),
      h('button', { type: 'button', style: styles.button, disabled: state.status === 'loading' || state.refreshing === true, onClick: () => setRound(value => value + 1) }, t('refresh')))

    let content
    if (state.status === 'loading') content = h('div', { style: styles.note, role: 'status' }, t('searching'))
    else if (state.status === 'failed') content = h('div', { style: styles.note, role: 'alert' }, t('searchFailed', { reason: state.reason }))
    else if (state.projects.length === 0) content = h('div', { style: styles.note }, t('noProjects'))
    else {
      const single = state.projects.length === 1
      content = h('div', null,
        state.projects.map((project, index) => {
          const expanded = single || (toggled[project.dir] ?? index === 0)
          return h('section', { key: project.dir, style: styles.project },
            h('button', {
              type: 'button', style: styles.summary, 'aria-expanded': expanded, disabled: single,
              // 悬停看完整路径和许愿原话
              title: [project.dir === '' ? t('workspaceRoot') : project.dir, project.wish].filter(Boolean).join('\n'),
              onClick: () => setToggled(previous => ({ ...previous, [project.dir]: !expanded })),
            },
              single ? null : h('span', { style: styles.twisty, 'aria-hidden': true }, expanded ? '▾' : '▸'),
              h('span', null,
                h('div', { style: styles.heading2 },
                  h('span', { style: styles.name }, project.name || t('workspaceRoot')),
                  project.hint === null ? h('span', { style: styles.hint }, t('workspaceRoot'))
                    : project.hint === '' ? null : h('span', { style: styles.hint }, project.hint),
                  project.mine ? h('span', { style: styles.badge }, t('thisSession')) : null),
                h('div', { style: styles.meta }, [progressOf(project, t), project.revision > 0 ? t('revision', { revision: project.revision }) : '', ago(project.updatedAt, lang, t)].filter(Boolean).join(' · ')))),
            !expanded ? null
              : project.files.length === 0 ? h('div', { style: styles.empty }, t('noFiles'))
                : project.files.map(file => h('button', { key: file.name, type: 'button', style: styles.row, title: file.path, onClick: () => open(file.path) },
                    h('span', { style: styles.revision }, t('revision', { revision: file.revision })),
                    h('span', { style: styles.stage }, t(file.stage === 'pcb' ? 'stagePcb' : 'stageSchematic')))))
        }),
        state.partial ? h('div', { style: styles.note }, t('partial')) : null)
    }
    return h('div', { style: styles.root, 'data-wishproof-projects': '' }, bar, content)
  }
}
