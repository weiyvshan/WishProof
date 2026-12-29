// 板子画完以后补拍的演示素材：3D 转一圈、同一角度的空板和装好器件的板、每层铜一张。
// 这些随时能重拍，又要几分钟，所以不在画板时自动做，由 `wishproof film` 单独跑，存进 wish/film/r<版本>/studio/。
//
// 实测于 V4.1.140（可见窗口）：
// - 3D 预览的 setCamera 一设就到位，紧接着截图就是新角度，每张约 2.5 秒；背景是纯黑。
// - 图层显示管不到 3D 预览里的器件。把器件的“3D Model”属性清空，再打开预览，看到的就是空板。
// - 画面里板子多大由相机的 scale 定（成正比），离多远只影响透视强弱。scale 在打开预览时按场景自动算，空板和装好的板
//   差 0.2%，所以每次都要写明。
// - 2D 画布的截图跟窗口一样大，窗口小就糊；所以先收起面板，单层图另外照导出的 Gerber 画成矢量的。
// - 编辑器会自己保存（拍了三分钟那次，清空过的属性已经存进工程），所以不能指望“不保存就丢掉”，要实实在在还原：
//   清空放在命令组里，拍完整组回滚。动手之前把原值存在 wish/film/models-backup.json，和版本无关；还原好、存了盘、
//   又读一遍核对过，才删它。中途断掉的，下次运行先照它还原，run 也会提醒。
// - 途中出任何错，先关掉程序的窗口再还原：卡住的调用过一阵会自己接着跑，不关窗口，还原好了又会被它清空。
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { copperView } from './board-view.js'
import { EdaError } from './eda.js'
import { CONTEXT, SIDES_CODE, editorPcb } from './eda-pcb.js'
import { editManifest, openFolder } from './film.js'
import { modelsBackup } from './film-backup.js'
import { replaceFile, retryBusy } from './file-lock.js'
import { checkedGerber } from './export.js'
import { layerCount } from './gates/pcb.js'
import { readJson } from './json-file.js'
import { LedgerError, readContract } from './ledger.js'
import { readGerberPackage, unzip } from './manufacture.js'
import { countColors, extent, pngSize } from './png-crop.js'
import { userSchematic } from './user-schematic.js'

const LAYERS = [
  { id: 1, key: 'top', name: '顶层', gerber: 'GTL' },
  { id: 15, key: 'inner1', name: '内层 1', gerber: 'G1' },
  { id: 16, key: 'inner2', name: '内层 2', gerber: 'G2' },
  { id: 2, key: 'bottom', name: '底层', gerber: 'GBL' },
]
const ELEVATION = 45
// 空板和装好的板各拍这几个角度。deg 是绕板子转的角度，0 是站在板子下边往上看；el 是俯视的角度，90 是正上方。
const VIEWS = [{ key: 'front', deg: 0, el: ELEVATION }, { key: 'corner', deg: 35, el: ELEVATION }, { key: 'above', deg: 0, el: 90 }]

/** 相机摆在板子中心周围的球面上，始终看着中心。单位 mil，z 朝上。 */
export function cameraAt({ deg, el }, { center, distance, scale }) {
  const [a, e] = [deg * Math.PI / 180, el * Math.PI / 180]
  const [sinA, cosA, sinE, cosE] = [Math.sin(a), Math.cos(a), Math.sin(e), Math.cos(e)]
  return {
    position: { x: center.x + distance * cosE * sinA, y: center.y - distance * cosE * cosA, z: center.z + distance * sinE },
    target: center,
    up: { x: -sinE * sinA, y: sinE * cosA, z: cosE },
    scale,
  }
}

export const LAYERS_CODE = `${CONTEXT}
${SIDES_CODE}
await settle();
await widenCanvas();
await eda.pcb_Document.zoomToBoardOutline();
await sleep(1500);
return await captureEach(await captureImage(), ARGS.layers.map(l => [l.key, l.id, [l.id, 11, 12]]));`

/** 各器件的 3D 模型：{图元编号: [位号, 模型]}。给了 restore 时先把不一样的写回去，不管有没有写都存一次盘，再读。 */
export const MODELS_CODE = `${CONTEXT}
await settle();
const modelOf = c => (c.getState_OtherProperty() || {})['3D Model'] || '';
if (ARGS.restore) {
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
    const want = ARGS.restore[c.getState_PrimitiveId()];
    if (want && want[1] !== modelOf(c)) await eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), { otherProperty: { '3D Model': want[1] } });
  }
  if (!(await eda.pcb_Document.save())) throw new Error('没有保存成功');
}
const models = {};
for (const c of await eda.pcb_PrimitiveComponent.getAll()) models[c.getState_PrimitiveId()] = [c.getState_Designator() || '', modelOf(c)];
return { models };`

// 一次最多带回 8 MB，所以拍到差不多就先回去，下一次从没拍的接着拍；预览标签页留着，最后一批才关。
export const VIEW_CODE = `${CONTEXT}
${SIDES_CODE}
let tab, group;
// 一超时 guarded 就不再放行任何调用，收尾要绕开它。
const tidy = async () => {
  if (tab) { try { await __eda.dmt_EditorControl.closeDocument(tab); } catch (x) {} tab = undefined; }
  if (group) {
    try { await __eda.dmt_EditorControl.openDocument(boardItem.pcb.uuid); } catch (x) {}
    if (!(await __eda.pcb_Document.rollbackCommandGroup(group))) throw new Error('命令组没有回滚成功');
    group = undefined;
    if (!(await __eda.pcb_Document.save())) throw new Error('没有保存成功');
  }
};
try {
  await settle();
  // 预览只在打开时读板子和模型，已经开着的会接着用旧的：每一轮的头一批先关掉以前留下的，清空以后再开。
  if (ARGS.first) {
    // 3D 的图不管窗口多大都是 2160 像素宽：画布越窄，板子占的像素越多。两侧的面板打开，底部的收起；
    // 已经打开的页不会跟着重排，要关掉重开
    for (const name of ['openLeftPanel', 'openRightPanel', 'closeBottomPanel']) { try { await eda.sys_PanelControl[name](); } catch (e) { if (__aborted) throw e; } }
    await eda.dmt_EditorControl.closeDocument(await eda.dmt_EditorControl.openDocument(boardItem.pcb.uuid));
    await sleep(500);
    await settle();
    const old = await eda.dmt_EditorControl.openPcb3DPreview();
    if (!old || !(await eda.dmt_EditorControl.closeDocument(old))) throw new Error('以前打开的 3D 预览关不掉');
    await settle();
  }
  if (ARGS.bare) group = (await eda.pcb_Document.beginCommandGroup('wishproof 拍空板')).groupId;
  if (ARGS.bare) for (const c of await eda.pcb_PrimitiveComponent.getAll()) await eda.pcb_PrimitiveComponent.modify(c.getState_PrimitiveId(), { otherProperty: { '3D Model': '' } });
  tab = await eda.dmt_EditorControl.openPcb3DPreview();
  if (!tab) throw new Error('3D 预览打不开');
  if (!(await eda.dmt_EditorControl.waitForDocumentReady(tab, 30000))) throw new Error('3D 预览 30 秒内没有就绪');
  // 刚打开时引擎还没起来，读它的信息会报错：等到读得出来为止
  for (let i = 0; ; i++) {
    try { await eda.pcb_3DPreview.getEngineInfo(); break; } catch (e) { if (__aborted || i >= 40) throw e; await sleep(500); }
  }
  await sleep(ARGS.first ? 5000 : 500); // 就绪只说明窗口开了，器件模型还在加载
  const shots = [];
  let size = 0;
  for (const camera of ARGS.cameras) {
    if (shots.length && size + size / shots.length * 1.5 > 7000000) break;
    await eda.pcb_3DPreview.setCamera(camera);
    const png = await captureImage(eda, tab);
    size += png.length;
    shots.push(png);
  }
  if (ARGS.bare || (ARGS.last && shots.length === ARGS.cameras.length)) await tidy();
  return { shots };
} catch (e) {
  await tidy().catch(() => {});
  throw e;
}`

/** 照一串机位拍，自动分批。onShot 收到 (序号, PNG)。 */
async function takeViews(editor, dir, cameras, { bare = false, close = true } = {}, onShot) {
  for (let at = 0; at < cameras.length;) {
    // 空板的每一批都自己清空、回滚，不把改过的板子留到下一批
    const { shots } = await editor.shoot(dir, VIEW_CODE, { cameras: cameras.slice(at), first: at === 0 || bare, last: close, ...(bare ? { bare } : {}) })
    if (!Array.isArray(shots) || shots.length === 0) throw new EdaError('3D 预览没有截到图')
    for (const [index, shot] of shots.entries()) await onShot(at + index, Buffer.from(shot, 'base64'))
    at += shots.length
  }
}

/**
 * 找一个合适的 scale：转到哪个角度板子都不出画，又尽量大。先拿两个角度调到差不多，再把可能最占地方的角度都拍一遍确认：
 * 竖的窗口卡宽度，长方形板最宽的是对角线横过来的时候；横的窗口卡高度，最高的是对角线竖过来的时候。
 */
async function findScale(editor, dir, stage) {
  const wide = Math.round(Math.atan2(stage.height, stage.width) * 180 / Math.PI)
  const tall = 90 - wide
  const at = degrees => degrees.map(deg => ({ deg: (deg + 360) % 360, el: ELEVATION }))
  const quick = at([wide, tall])
  const full = [...at([wide, -wide, 180 + wide, 180 - wide, tall, -tall, 180 + tall, 180 - tall]), { deg: 0, el: 90 }]
  let scale = 360 / stage.diagonal
  let views = quick
  for (let round = 0; round < 12; round++) {
    let most = 0
    await takeViews(editor, dir, views.map(view => cameraAt(view, { ...stage, scale })), { close: false }, (_, png) => { most = Math.max(most, spread(png)) })
    if (most === 0) throw new EdaError('3D 预览里没有看到板子')
    if (most >= 0.86 && most < 0.97) {
      if (views === full) return scale
      views = full
      continue
    }
    // 碰到画面边缘的看不出超了多少，先缩一半；全部角度都拍的那轮只会差一点
    scale *= most >= 0.97 ? (views === full ? 0.9 : 0.5) : 0.92 / most
  }
  throw new EdaError('3D 预览里调不出合适的大小：板子不是出画就是太小')
}

function spread(png) {
  const taken = extent(png)
  if (taken === undefined) throw new EdaError('3D 预览的截图看不出板子：背景不是纯黑，或者板子没有画出来')
  return taken
}

/** 照备份还原器件的 3D 模型：写回、存盘、再读一遍核对，都对了才删备份。 */
async function restoreModels(editor, dir) {
  const path = modelsBackup(dir)
  const how = '重跑一次 wishproof film 会再还原。只影响 3D 显示，电路、走线和制造文件不受影响'
  let backup
  try {
    backup = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new EdaError(`${path} 读不出来（${error.message}）：里面是上次拍空板前记下的器件 3D 模型。请用户在编辑器的 3D 预览里看器件还在不在，都在就删掉这个文件再拍`)
  }
  // 工程换过了（比如删掉重建），这份备份说的不是现在这块板
  if (backup.project !== undefined && backup.project !== (await readJson(dir, 'wish/eda.json'))?.projectUuid) return rm(path, { force: true })
  let models
  try {
    models = (await editor.shoot(dir, MODELS_CODE, { restore: backup.models })).models
  } catch (error) {
    throw new EdaError(`拍空板时临时清空的器件 3D 模型还没有还原（${error.message}）：${how}`)
  }
  if (Object.keys(models).length === 0 && Object.keys(backup.models).length > 0) throw new EdaError(`板上一个器件也没读到，3D 模型还没有还原：${how}`)
  // 重画时换掉的器件编号会变，新放上去的自带模型，不用管
  const wrong = Object.entries(backup.models).filter(([id, [, model]]) => models[id] !== undefined && models[id][1] !== model).map(([, [ref]]) => ref)
  if (wrong.length > 0) throw new EdaError(`${wrong.slice(0, 8).join('、')}${wrong.length > 8 ? ` 等 ${wrong.length} 个器件` : ''}的 3D 模型没有还原：${how}`)
  await rm(path, { force: true })
}

/** 拍空板：先存原值，再拍，再还原。出错时先关掉程序的窗口，让卡住的调用停下来，再还原。 */
async function takeBare(editor, dir, cameras, onShot) {
  const { models } = await editor.shoot(dir, MODELS_CODE, {})
  await mkdir(join(dir, 'wish', 'film'), { recursive: true })
  await replaceFile(modelsBackup(dir), JSON.stringify({ project: (await readJson(dir, 'wish/eda.json'))?.projectUuid, models }))
  try {
    await takeViews(editor, dir, cameras, { bare: true }, onShot)
  } catch (error) {
    if (!(await editor.close())) throw new EdaError(`${error.message}；程序窗口关不掉，拍空板时临时清空的器件 3D 模型还没有还原：请手动关掉那个嘉立创EDA窗口，再跑一次 wishproof film`)
    await restoreModels(editor, dir).catch((more) => { throw new EdaError(`${error.message}；${more.message}`) })
    throw error
  }
  await restoreModels(editor, dir)
  return Object.keys(models).length
}

/**
 * 命令 `wishproof film`：给画好的板子补拍素材。step 是转圈时每隔几度一张；scale 是相机的放大倍数，不写就自己找，
 * 要和以前拍的一样大时，照清单里 studio.camera.scale 写。
 * 每次拍进一个新文件夹，拍全了清单才指过去，再清掉旧的：中途失败时上一次的还在。
 */
export async function filmBoard({ dir, step = 5, scale }, { editor = editorPcb() } = {}) {
  if (!Number.isInteger(step) || step < 1 || step > 90 || 360 % step !== 0) throw new LedgerError('BAD_ARGS', '--step 要写能整除 360 的整数度数，1 到 90，如 5、10、15')
  if (scale !== undefined && !(scale > 0)) throw new LedgerError('BAD_ARGS', '--scale 要写大于 0 的数，照以前清单里 studio.camera.scale 写')
  if (!isAbsolute(dir)) throw new LedgerError('BAD_ARGS', '工程目录要写绝对路径')
  const contract = await readContract(dir)
  // 上一次拍空板没还原好的先还原，不管现在能不能拍
  if (existsSync(modelsBackup(dir))) await restoreModels(editor, dir)
  // 原理图由用户提供的工程，换副本换到一半、还没读好时，编辑器里的不是画好的那块板
  const user = await userSchematic(dir)
  if (user?.ready === false) throw new LedgerError('NOT_READY', user.reason)
  const { revision, gates } = contract
  // 改版后沿用上一版的，文件还是上一版的名字
  const drawnAt = gate => (gates[gate]?.status === 'pass' && gates[gate].revision === revision ? gates[gate].carriedFrom ?? revision : undefined)
  const record = await readJson(dir, 'wish/pcb.json')
  if (drawnAt('drc') === undefined || record?.plan === undefined || record.revision !== drawnAt('drc')) throw new LedgerError('NOT_READY', `第 ${revision} 版的 PCB 还没有画好（drc 没有通过）：先用 run 画完再拍`)
  const own = (await readJson(dir, 'wish/eda.json'))?.projectUuid
  if (record.project?.uuid !== undefined && own !== undefined && record.project.uuid !== own) throw new LedgerError('NOT_READY', '编辑器里换过工程，现在的这份还没有画过 PCB：先用 run 画完再拍')
  const { width, height } = record.plan.board
  const diagonal = Math.hypot(width, height)
  const stage = { center: { x: width / 2, y: height / 2, z: 30 }, width, height, diagonal, distance: diagonal * 1.8 }
  const layers = LAYERS.filter(({ id }) => layerCount(contract) === 4 || id === 1 || id === 2)
  const started = Date.now()

  const root = await openFolder(dir, revision)
  const taken = (await readdir(root)).map(name => Number(/^studio-(\d+)$/u.exec(name)?.[1] ?? 0))
  const folder = `studio-${Math.max(0, ...taken) + 1}`
  const work = join(root, folder)
  for (const name of ['layers', 'spin', 'pair']) await mkdir(join(work, name), { recursive: true })
  const save = async (file, png) => {
    await writeFile(join(work, file), png)
    const { width: w, height: h } = pngSize(png) ?? {}
    return { file: `${folder}/${file}`, width: w, height: h }
  }

  let studio
  try {
    const missed = []
    const sheets = await editor.shoot(dir, LAYERS_CODE, { layers })
    const gerber = await checkedGerber(dir, revision) ?? await checkedGerber(dir, drawnAt('drc'))
    const pack = gerber && readGerberPackage(unzip(gerber))
    const flat = []
    for (const [index, layer] of layers.entries()) {
      const png = typeof sheets[layer.key] === 'string' ? Buffer.from(sheets[layer.key], 'base64') : undefined
      // 截到的要确实是这一层：这层的颜色比别的铜层都多
      const counts = png && countColors(png, layers.map(({ id }) => sheets.palette[id]))
      const right = counts !== undefined && !counts.some((count, other) => other !== index && count >= counts[index])
      if (!right) missed.push(`${layer.name}的截图`)
      const vector = `layers/${index + 1}-${layer.key}.svg`
      let drawn = false
      try {
        if (pack === undefined) throw new Error('还没有用 wishproof export 导出过这块板，没有核对过的 Gerber')
        await writeFile(join(work, vector), copperView(pack, layer.gerber, sheets.palette[layer.id], layer.name))
        drawn = true
      } catch (error) { missed.push(`${layer.name}的矢量图（${error.message}）`) }
      const nets = [...new Set(record.plan.pours.filter(pour => pour.layer === layer.id).map(pour => pour.net))]
      if (right || drawn) flat.push({ layer: layer.name, ...(drawn ? { vector: `${folder}/${vector}` } : {}), ...(right ? await save(`layers/${index + 1}-${layer.key}.png`, png) : {}), ...(nets.length > 0 ? { pours: nets } : {}) })
    }

    stage.scale = scale ?? await findScale(editor, dir, stage)
    const angles = Array.from({ length: 360 / step }, (_, index) => index * step)
    const spin = []
    const pair = VIEWS.map(view => ({ view: view.key, deg: view.deg, elevation: view.el }))
    const assembled = []
    let cut = 0
    await takeViews(editor, dir, [...angles.map(deg => ({ deg, el: ELEVATION })), ...VIEWS].map(view => cameraAt(view, stage)), {}, async (index, png) => {
      if (spread(png) >= 0.995) cut += 1
      if (index < angles.length) { spin.push({ deg: angles[index], ...await save(`spin/${String(angles[index]).padStart(3, '0')}.png`, png) }); return }
      const at = index - angles.length
      assembled[at] = png
      pair[at].assembled = (await save(`pair/${VIEWS[at].key}-assembled.png`, png)).file
    })
    if (cut > 0) missed.push(`${cut} 张 3D 图里板子碰到了画面边缘`)
    const count = await takeBare(editor, dir, VIEWS.map(view => cameraAt(view, stage)), async (index, png) => {
      if (png.equals(assembled[index])) throw new EdaError('空板和装好的板拍出来一模一样：3D 预览没有重新读板子')
      pair[index].bare = (await save(`pair/${VIEWS[index].key}-bare.png`, png)).file
    })

    studio = {
      at: new Date().toISOString(),
      folder,
      board: { width, height, unit: 'mil' },
      background: '#000000',
      camera: { center: stage.center, distance: stage.distance, scale: stage.scale },
      spin: { step, elevation: ELEVATION, note: '相机绕着板子转，deg 每大一档，相机往板子右边转一档；首尾相接，可以循环播放', shots: spin },
      pair: { note: '同一个机位，bare 是空板，assembled 是装好器件的板；空板上的焊盘和丝印都在', shots: pair },
      layers: { note: '都从顶面往下看，没有镜像，位置和缩放一样。vector 是照核对过的 Gerber 画的矢量图，透明背景，放多大都清楚，叠起来就对齐；file 是编辑器截图，清晰度跟窗口大小走', shots: flat },
      ...(missed.length > 0 ? { missed } : {}),
    }
    await editManifest(dir, revision, (manifest) => { manifest.studio = studio })
    // 旧的清不掉（正被别的程序开着）就留着，下次再清
    for (const name of await readdir(root)) if (/^studio-\d+$/u.test(name) && name !== folder) await retryBusy(() => rm(join(root, name), { recursive: true, force: true })).catch(() => {})
    return { state: missed.length > 0 ? 'partial' : 'filmed', revision, folder: `wish/film/r${revision}/${folder}`, spin: spin.length, pair: pair.length, layers: flat.length, ...(missed.length > 0 ? { missed } : {}), seconds: Math.round((Date.now() - started) / 1000), note: `空板是临时藏掉器件模型拍的，拍完已还原、存盘，核对过 ${count} 个器件都和原来一样` }
  } finally {
    if (studio === undefined) await rm(work, { recursive: true, force: true }).catch(() => {})
  }
}
