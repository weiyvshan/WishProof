// 原理图由用户提供（“只做 Layout”）的工程：认出来，并把没有检查的闸门如实登记。
// 绑定（layout-bind.js）写 wish/eda.json，读原理图（layout-read.js）写 wish/schematic.json；两份对得上才算读好了。
import { createHash } from 'node:crypto'
import { readJson } from './json-file.js'
import { LedgerError, PROVIDED_GATES, itemCurrents, readContract, runLedger } from './ledger.js'

/**
 * 程序自己画原理图的工程返回 undefined。用户提供原理图的返回：
 * - {ready: false, reason}：还没选板子、没读好，或读的是另一个副本；
 * - {ready: true, project, board, circuit, confirmed, accepted?, basis}：basis 是这份连接关系的摘要，换了副本或连接就变。
 */
export async function userSchematic(projectDir) {
  const record = await readJson(projectDir, 'wish/eda.json')
  if (record?.schematic !== 'user') return undefined
  if (await readJson(projectDir, SWAP_JSON) !== undefined) return { ready: false, reason: '同步原理图时换副本换到一半断了：运行 wishproof layout --sync，会接着做完' }
  const saved = await readJson(projectDir, 'wish/schematic.json')
  if (record.board === undefined || saved?.source !== 'user' || saved.pending || saved.project?.uuid !== record.projectUuid || saved.board !== record.board.name) {
    return { ready: false, reason: '用户的原理图还没读好：先运行 wishproof layout，按它的提示做到 ready，再继续' }
  }
  const { project, board, circuit, confirmed = [], accepted } = saved
  const basis = createHash('sha256').update(JSON.stringify([project.uuid, board, circuit])).digest('hex').slice(0, 16)
  return { ready: true, project, board, circuit, confirmed, ...(accepted ? { accepted } : {}), basis }
}

/** 同步时要换上的新副本，换完就删（见 layout-sync.js）。在，就是换到一半。 */
export const SWAP_JSON = 'wish/sync/wish/swap.json'

const escape = text => text.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')

/** 哪些电源网络还没有写着电流的约束。只接了一个引脚的不用走线，不算。items 是约束的数组。 */
export function uncoveredPower(circuit, items = []) {
  const said = items.filter(item => item?.kind === 'electrical' && itemCurrents(item).length > 0).map(item => String(item.text))
  // 名字要整个对上：写了 VCC_IO 的不算写了 VCC。
  const mentions = (text, name) => new RegExp(`(^|[^A-Za-z0-9_+\\\\/.$-])${escape(name)}($|[^A-Za-z0-9_+\\\\/$-])`, 'u').test(text)
  return circuit.nets.filter(net => net.kind === 'power' && net.pins.length > 1 && !said.some(text => mentions(text, net.name))).map(net => net.name)
}

/** 读契约，还没有时返回 undefined。 */
export const contractOf = projectDir => readContract(projectDir).catch((error) => {
  if (error instanceof LedgerError && error.code === 'NO_CONTRACT') return undefined
  throw error
})

/** 原理图要重新读：契约里记一笔，读好之前不算可以交付。还没登记过的不用记。 */
export async function suspendProvided(projectDir) {
  const contract = await contractOf(projectDir)
  if (contract?.provided !== undefined && !contract.provided.pending) await runLedger('suspend', { project_dir: projectDir })
}

/**
 * 把没有检查的闸门登记成“用户提供”。原理图没读好、还没有契约、已经登记过时什么都不做。
 * 重新读过的原理图和上次不一样时，照旧图得出的结论一并作废（见 ledger.js 的 provide）。返回这次有没有登记。
 */
export async function syncProvided(projectDir) {
  const user = await userSchematic(projectDir)
  if (!user?.ready) return false
  const contract = await contractOf(projectDir)
  if (contract === undefined) return false
  const current = contract.provided?.basis === user.basis && !contract.provided.pending && PROVIDED_GATES.every(gate => contract.gates[gate]?.status === 'provided' && contract.gates[gate].revision === contract.revision)
  if (current) return false
  await runLedger('provide', { project_dir: projectDir, basis: user.basis, evidence: 'wish/schematic.json' })
  return true
}
