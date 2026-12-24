import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardView } from '../src/board-view.js'
import { parseDrill, parseGerber } from '../src/manufacture.js'

const HEAD = '%FSLAX45Y45*%\n%MOMM*%\n'
const at = value => Math.round(value * 1e5)
const flash = (code, x, y) => `D${code}*\nX${at(x)}Y${at(y)}D03*\n`
const ring = points => `D10*\n${[...points, points[0]].map(([x, y], i) => `X${at(x)}Y${at(y)}D0${i === 0 ? 2 : 1}*`).join('\n')}\n`
const outline = (...loops) => parseGerber(`${HEAD}%ADD10C,0.1*%\n${loops.map(ring).join('')}M02*`)
const BOX = [[0, 0], [20, 0], [20, 10], [0, 10]]
const copper = `${HEAD}%AMPolygonMacro1*4,1,4,1,0,0,1,-1,0,0,-1,1,0,0*%\n%ADD11R,2X1*%\n%ADD12PolygonMacro1*%\nG75*\n${flash(11, 5, 5)}${flash(12, 15, 5)}G36*\nX${at(8)}Y${at(2)}D02*\nX${at(9)}Y${at(2)}D01*\nX${at(9)}Y${at(3)}D01*\nX${at(8)}Y${at(2)}D01*\nG37*\nM02*`
const mask = `${HEAD}%AMRoundRect*1,1,$1,$2,$3*%\n%ADD10RoundRect,0.1X-1X0.5X1X0.5*%\n${flash(10, 5, 5)}M02*`
const pack = (more = {}) => ({ layers: { GKO: outline(BOX, [[17, 2], [18, 2], [18, 4], [17, 4]]), GTL: parseGerber(copper), GTS: parseGerber(mask), GBL: parseGerber(copper), GBS: parseGerber(mask), ...more }, drills: [parseDrill(';TYPE=PLATED\nMETRIC\nT01C0.3\n%\nT01\nX10.0Y5.0\nX12.0Y5.0G85X13.0Y5.0\n')], problems: [] })

test('Gerber：光圈名字读到逗号为止，多边形光圈和填充区域的轮廓都读出来', () => {
  const layer = parseGerber(copper)
  assert.deepEqual(layer.apertures[12].polygon, [[1, 0], [0, 1], [-1, 0], [0, -1]])
  assert.deepEqual([layer.contours.length, layer.contours[0][0], layer.odd], [1, [8, 2], []])
  assert.deepEqual(parseGerber(mask).apertures[10].size, [2.2, 1.2])
})

test('效果图：两面都画，底面镜像；板内的开槽和孔都挖掉', () => {
  const [top, bottom] = ['T', 'B'].map(side => boardView(pack(), side))
  assert.match(top, /viewBox="0 0 22 12"/u)
  assert.match(top, /matrix\(1 0 0 -1 1 11\)/u)
  assert.match(bottom, /matrix\(-1 0 0 -1 21 11\)/u)
  // 板框和开槽在同一条路径里，按奇偶填充，槽是空的。
  assert.equal(/fill-rule="evenodd"/u.test(top) && (/<path d="([^"]+)" fill="#fff" fill-rule/u.exec(top)[1].match(/M/gu).length === 2), true)
  assert.match(top, /M12 5L13 5" stroke="#000" stroke-width="0.3"/u)
  assert.match(top, /<path d="M16 5L15 6L14 5L15 4Z"\/>/u)
  // 两块方向相反、叠在一起的填充各画各的，不会抵消成洞。
  const twice = copper.replace('G37*\nM02*', `G37*\nG36*\nX${at(8)}Y${at(2)}D02*\nX${at(9)}Y${at(3)}D01*\nX${at(9)}Y${at(2)}D01*\nX${at(8)}Y${at(2)}D01*\nG37*\nM02*`)
  const drawn = boardView(pack({ GTL: parseGerber(twice) }), 'T')
  assert.match(drawn, /<path d="M8 2L9 2L9 3L8 2Z"\/><path d="M8 2L9 3L9 2L8 2Z"\/>/u)
})

test('效果图：画不准的写法、缺层、没闭合的板框都不画，说明原因', () => {
  assert.throws(() => boardView(pack({ GTL: parseGerber(copper.replace('G75*', '%LPC*%\nG75*')) }), 'T'), /画不准的写法：反色图形/u)
  assert.throws(() => boardView(pack({ GTS: parseGerber(mask.replaceAll('RoundRect', 'Thermal')) }), 'T'), /光圈 Thermal/u)
  assert.throws(() => boardView(pack({ GTS: undefined }), 'T'), /缺板框、铜层或阻焊层/u)
  const open = parseGerber(`${HEAD}%ADD10C,0.1*%\nD10*\nX0Y0D02*\nX${at(20)}Y0D01*\nX${at(20)}Y${at(10)}D01*\nM02*`)
  assert.throws(() => boardView(pack({ GKO: open }), 'T'), /板框没有闭合/u)
})
