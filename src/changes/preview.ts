/**
 * Structured parts of a change preview: the export URI a statement names and the roles and members a GRANT or REVOKE
 * statement names. They are read from the lexer's tokens, never from a match on the raw SQL, so a string or comment
 * cannot spoof an option. The exact SQL is always shown beside these values; a part that cannot be read safely is left
 * absent rather than guessed.
 */
import type { Token } from "../domain/lexer-api.js"
import { createLexer, significantTokens } from "../guards/lexer.js"

/** A grant or revoke in a statement: its action, the roles it changes and the members who receive or lose them. */
export interface PreviewGrant {
  readonly action: "GRANT" | "REVOKE"
  readonly roles: readonly string[]
  readonly members: readonly string[]
}

const word = (token: Token | undefined): string | undefined =>
  token !== undefined && (token.kind === "keyword" || token.kind === "identifier") ? token.value.toUpperCase() : undefined

const isPunct = (token: Token | undefined, text: string): boolean =>
  token !== undefined && (token.kind === "punctuation" || token.kind === "operator") && token.text === text

/** A string literal's value, for the simple GoogleSQL escapes used in options and grant members. */
export function decodeStringLiteral(raw: string): string {
  let quoteAt = 0
  while (quoteAt < raw.length && raw[quoteAt] !== "'" && raw[quoteAt] !== '"') quoteAt += 1
  const prefix = raw.slice(0, quoteAt).toLowerCase()
  const quote = raw[quoteAt] ?? "'"
  const triple = raw.slice(quoteAt, quoteAt + 3) === quote.repeat(3)
  const start = quoteAt + (triple ? 3 : 1)
  const end = raw.length - (triple ? 3 : 1)
  const body = raw.slice(start, Math.max(start, end))
  if (prefix.includes("r")) return body
  let value = ""
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!
    if (char !== "\\" || index + 1 >= body.length) {
      value += char
      continue
    }
    const next = body[++index]!
    if (next === "n") value += "\n"
    else if (next === "r") value += "\r"
    else if (next === "t") value += "\t"
    else if (next === "a") value += "\u0007"
    else if (next === "b") value += "\b"
    else if (next === "f") value += "\f"
    else if (next === "v") value += "\v"
    else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(body.slice(index + 1, index + 3))) {
      value += String.fromCharCode(Number.parseInt(body.slice(index + 1, index + 3), 16))
      index += 2
    } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(body.slice(index + 1, index + 5))) {
      value += String.fromCharCode(Number.parseInt(body.slice(index + 1, index + 5), 16))
      index += 4
    } else if (next === "U" && /^[0-9a-fA-F]{8}$/.test(body.slice(index + 1, index + 9))) {
      value += String.fromCodePoint(Number.parseInt(body.slice(index + 1, index + 9), 16))
      index += 8
    } else if (/[0-7]/.test(next)) {
      let digits = next
      for (let extra = 0; extra < 2 && /[0-7]/.test(body[index + 1] ?? ""); extra += 1) digits += body[++index]!
      value += String.fromCharCode(Number.parseInt(digits, 8))
    } else value += next
  }
  return value
}

function statements(tokens: readonly Token[]): Token[][] {
  const out: Token[][] = []
  let current: Token[] = []
  let depth = 0
  for (const token of tokens) {
    if (isPunct(token, "(")) depth += 1
    else if (isPunct(token, ")")) depth = Math.max(0, depth - 1)
    else if (isPunct(token, ";") && depth === 0) {
      if (current.length > 0) out.push(current)
      current = []
      continue
    }
    current.push(token)
  }
  if (current.length > 0) out.push(current)
  return out
}

function insideParentheses(tokens: readonly Token[], start: number): { readonly values: Token[]; readonly next: number } | undefined {
  let index = start
  while (index < tokens.length && !isPunct(tokens[index], "(")) index += 1
  if (index >= tokens.length) return undefined
  const values: Token[] = []
  let depth = 0
  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (isPunct(token, "(")) {
      depth += 1
      if (depth === 1) continue
    } else if (isPunct(token, ")")) {
      depth -= 1
      if (depth === 0) return { values, next: index + 1 }
    }
    if (depth >= 1) values.push(token)
  }
  return undefined
}

/** Every `uri` option string an EXPORT DATA statement names, decoded in order. */
export function exportUris(sql: string): string[] {
  const lexed = createLexer().lex(sql)
  if (!lexed.ok) return []
  const tokens = significantTokens(lexed.tokens)
  const out: string[] = []
  for (const statement of statements(tokens)) {
    for (let index = 0; index < statement.length; index += 1) {
      if (word(statement[index]) !== "EXPORT" || word(statement[index + 1]) !== "DATA") continue
      let at = index + 2
      while (at < statement.length && word(statement[at]) !== "OPTIONS") at += 1
      if (at >= statement.length) continue
      const group = insideParentheses(statement, at + 1)
      if (group === undefined) continue
      const values = group.values
      for (let option = 0; option < values.length; option += 1) {
        if (word(values[option]) !== "URI" || !isPunct(values[option + 1], "=")) continue
        let valueAt = option + 2
        if (isPunct(values[valueAt], "[")) valueAt += 1
        while (valueAt < values.length) {
          const token = values[valueAt]!
          if (token.kind === "string") out.push(decodeStringLiteral(token.text))
          else break
          valueAt += 1
          if (isPunct(values[valueAt], ",")) valueAt += 1
          else break
        }
      }
      index = group.next
    }
  }
  return [...new Set(out)]
}

function valueOf(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.kind === "quoted") return (token.parts ?? [token.value]).join(".")
      if (token.kind === "string") return decodeStringLiteral(token.text)
      return token.text
    })
    .join("")
    .trim()
}

function listOf(tokens: readonly Token[]): string[] {
  const items: string[] = []
  let current: Token[] = []
  let depth = 0
  const finish = () => {
    const value = valueOf(current)
    if (value.length > 0) items.push(value)
    current = []
  }
  for (const token of tokens) {
    if (isPunct(token, "(") || isPunct(token, "[")) depth += 1
    else if (isPunct(token, ")") || isPunct(token, "]")) depth = Math.max(0, depth - 1)
    if (depth === 0 && isPunct(token, ",")) {
      finish()
      continue
    }
    current.push(token)
  }
  finish()
  return items
}

/** The roles and members named by each GRANT or REVOKE statement in the SQL. */
export function previewGrants(sql: string): PreviewGrant[] {
  const lexed = createLexer().lex(sql)
  if (!lexed.ok) return []
  const out: PreviewGrant[] = []
  for (const statement of statements(significantTokens(lexed.tokens))) {
    const action = word(statement[0])
    if (action !== "GRANT" && action !== "REVOKE") continue
    let on = 1
    while (on < statement.length && word(statement[on]) !== "ON") on += 1
    if (on >= statement.length) continue
    const roles = listOf(statement.slice(1, on))
    let at = on + 1
    let depth = 0
    while (at < statement.length) {
      const token = statement[at]!
      if (isPunct(token, "(")) depth += 1
      else if (isPunct(token, ")")) depth = Math.max(0, depth - 1)
      if (depth === 0 && (action === "GRANT" ? word(token) === "TO" : word(token) === "FROM")) break
      at += 1
    }
    if (at >= statement.length) continue
    const members = listOf(statement.slice(at + 1))
    out.push({ action, roles, members })
  }
  return out
}
