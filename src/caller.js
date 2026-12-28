// 这次调用是谁发起的：宿主会话由宿主告诉，宿主和模型的名字由启动它的一方用环境变量告诉。
import { AsyncLocalStorage } from 'node:async_hooks'

const caller = new AsyncLocalStorage()

/**
 * 记下这次调用是哪个宿主会话发起的：work 里写的每条运行日志都带上 who
 * （如 { session, parent_session }），宿主的工程页据此认出本会话在做的工程。
 * 命令行调用不经过这里，日志里没有这一项。
 */
export function asCaller(who, work) {
  return who === undefined ? work() : caller.run(who, work)
}

// 是哪个宿主、哪个模型在跑，程序自己看不出来：由启动它的一方用环境变量告诉它，记进每条日志，
// 比较不同宿主和模型时按它分。没设就不记。
export function callerInfo() {
  const host = process.env.WISHPROOF_HOST?.trim()
  const model = process.env.WISHPROOF_MODEL?.trim()
  return { ...(host ? { host } : {}), ...(model ? { model } : {}), ...caller.getStore() }
}
