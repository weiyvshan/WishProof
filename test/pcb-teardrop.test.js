import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DRAW_CODE, TEARDROP_CODE } from '../src/eda-pcb.js'

const AsyncFunction = (async () => {}).constructor
const clear = new AsyncFunction('eda', 'sleep', 'settle', `${TEARDROP_CODE}\nreturn clearTeardrops();`)
const row = (type, id, body = {}) => `${JSON.stringify({ type, ticket: 1, id })}||${JSON.stringify(body)}`
const UNNAMED = row('RULE_SELECTOR', JSON.stringify(['RULE_SELECTOR', ['NET', '']]), { ruleKeyValue: { NET_LENGTH_TOLERANCE: ['default', null] } })
const BOARD = [
  row('DOCHEAD', undefined, { docType: 'PCB' }),
  row('PRIMITIVE', JSON.stringify(['PRIMITIVE', 'TEARDROP']), { display: true }),
  UNNAMED,
  row('RULE_SELECTOR', JSON.stringify(['RULE_SELECTOR', ['NET', 'GND']])),
  row('VIA', 'v1'), row('LINE', 'l1'), row('LINE', 'l2'), row('POLY', 'p1'),
  row('TEARDROP', 't1', { refs: ['l1', 'v1'] }), row('TEARDROP', 't2', { refs: ['gone', 'v1'] }),
  row('POUR', 'q1'), row('COMPONENT', 'c1'), row('PAD_NET', 'n1'), row('POURED', 'f1'),
]

/** 假的编辑器，写回源码时的脾气照 V4.1.140 实测：不收空网络名的选择器和末行的竖线；还有走线就重新生成泪滴。 */
function editor(rows, { accept = true, stubborn = false } = {}) {
  const state = { rows, writes: [] }
  const eda = { sys_FileManager: {
    async getDocumentSource() { return state.rows === undefined ? undefined : state.rows.join('|\n') },
    async setDocumentSource(source) {
      state.writes.push(source)
      if (!accept || source.endsWith('|') || source.includes(UNNAMED)) return false
      const next = source.split('|\n')
      const lines = next.filter(line => line.startsWith('{"type":"LINE"'))
      state.rows = [...next, UNNAMED, ...lines.map((_, i) => row('TEARDROP', `new${i}`)), ...(stubborn ? [row('TEARDROP', 'old')] : [])]
      return true
    },
  } }
  let settled = 0
  return { state, run: () => clear(eda, async () => {}, async () => { settled++ }), settled: () => settled }
}

test('旧泪滴：连同走线、过孔、覆铜一起从源码里去掉，编辑器肯收；器件、网络和规则都留着', async () => {
  const fake = editor(BOARD)
  assert.equal(await fake.run(), 2)
  assert.equal(fake.settled(), 1, '写回之后等 PCB 重新就绪')
  const types = fake.state.rows.map(line => JSON.parse(line.split('||')[0]).type)
  assert.deepEqual(types, ['DOCHEAD', 'PRIMITIVE', 'RULE_SELECTOR', 'COMPONENT', 'PAD_NET', 'RULE_SELECTOR'])
  assert.ok(fake.state.rows.includes(UNNAMED), '空网络名的选择器由编辑器自己补回来')
})

test('旧泪滴：板上没有时不改源码', async () => {
  const fake = editor(BOARD.filter(line => !line.startsWith('{"type":"TEARDROP"')))
  assert.equal(await fake.run(), 0)
  assert.deepEqual(fake.state.writes, [])
})

test('旧泪滴：源码读不到、编辑器不收、写回后还有剩的，都报错，不悄悄往下画', async () => {
  await assert.rejects(editor(undefined).run(), /读不到 PCB 的源码/)
  await assert.rejects(editor(BOARD, { accept: false }).run(), /旧泪滴清不掉/)
  await assert.rejects(editor(BOARD, { stubborn: true }).run(), /没清干净，还剩 1 个/)
})

test('旧泪滴：画板脚本在按 ID 删走线之前清', () => {
  const cleared = DRAW_CODE.indexOf('out.clearedTeardrops = await clearTeardrops()')
  assert.ok(cleared > 0)
  assert.ok(cleared < DRAW_CODE.indexOf('await api.delete(ids)'))
})
