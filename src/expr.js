// 算式求值：只认数字、变量、+ - * / ^、括号和几个数学函数，用来重算 Agent 交回的外围计算。
// 不用 eval：交回的算式是数据，不能当代码跑。

const FUNCTIONS = {
  ln: [1, Math.log],
  log10: [1, Math.log10],
  exp: [1, Math.exp],
  sqrt: [1, Math.sqrt],
  abs: [1, Math.abs],
  min: [2, Math.min],
  max: [2, Math.max],
}
const CONSTANTS = { pi: Math.PI }

export class ExprError extends Error {}

function tokenize(text) {
  const tokens = []
  const pattern = /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/^(),]))/uy
  let at = 0
  while (at < text.length) {
    pattern.lastIndex = at
    const match = pattern.exec(text)
    if (match === null) {
      if (text.slice(at).trim() === '') break
      throw new ExprError(`第 ${at + 1} 个字符“${text[at]}”看不懂：只能用数字、变量名、+ - * / ^ 和括号`)
    }
    if (match[1] !== undefined) tokens.push({ type: 'number', value: Number(match[1]) })
    else if (match[2] !== undefined) tokens.push({ type: 'name', value: match[2] })
    else tokens.push({ type: match[3] })
    at = pattern.lastIndex
  }
  return tokens
}

/**
 * 求一个算式的值。values 是变量的取值；算式里出现的变量都要在里面。
 * @returns {{value: number, used: Set<string>}}
 */
export function evaluate(text, values = {}) {
  if (typeof text !== 'string' || text.trim() === '') throw new ExprError('算式是空的')
  const tokens = tokenize(text)
  const used = new Set()
  let at = 0
  const peek = () => tokens[at]?.type
  const take = (type) => {
    if (peek() !== type) throw new ExprError(`算式在第 ${at + 1} 个符号处不完整，这里要 ${type}`)
    return tokens[at++]
  }

  // 优先级从低到高：加减 → 乘除 → 负号 → 乘方（右结合）→ 数、变量、函数、括号。
  const sum = () => {
    let value = product()
    while (peek() === '+' || peek() === '-') value = tokens[at++].type === '+' ? value + product() : value - product()
    return value
  }
  const product = () => {
    let value = unary()
    while (peek() === '*' || peek() === '/') value = tokens[at++].type === '*' ? value * unary() : value / unary()
    return value
  }
  const unary = () => {
    if (peek() === '-') { at += 1; return -unary() }
    if (peek() === '+') { at += 1; return unary() }
    return power()
  }
  const power = () => {
    const base = atom()
    if (peek() !== '^') return base
    at += 1
    return base ** unary()
  }
  const atom = () => {
    const token = tokens[at]
    if (token === undefined) throw new ExprError('算式没写完')
    if (token.type === 'number') { at += 1; return token.value }
    if (token.type === '(') {
      at += 1
      const value = sum()
      take(')')
      return value
    }
    if (token.type === 'name') {
      at += 1
      if (peek() === '(') {
        const fn = FUNCTIONS[token.value]
        if (fn === undefined) throw new ExprError(`不认识的函数 ${token.value}，能用的有 ${Object.keys(FUNCTIONS).join('、')}`)
        at += 1
        const args = [sum()]
        while (peek() === ',') { at += 1; args.push(sum()) }
        take(')')
        if (args.length !== fn[0]) throw new ExprError(`${token.value} 要 ${fn[0]} 个参数`)
        return fn[1](...args)
      }
      if (Object.hasOwn(values, token.value)) {
        const value = values[token.value]
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new ExprError(`变量 ${token.value} 的取值要是数`)
        used.add(token.value)
        return value
      }
      if (Object.hasOwn(CONSTANTS, token.value)) return CONSTANTS[token.value]
      throw new ExprError(`变量 ${token.value} 没有在 values 里给取值`)
    }
    throw new ExprError(`算式在第 ${at + 1} 个符号“${token.type}”处看不懂`)
  }

  const value = sum()
  if (at < tokens.length) throw new ExprError(`算式在第 ${at + 1} 个符号处多出了东西`)
  if (!Number.isFinite(value)) throw new ExprError('算出来不是一个有限的数（除以零，或对负数取对数、开方）')
  return { value, used }
}
