/**
 * The source scope checks shared by `bigquery.saved` and `bigquery.query`. A selection is explicit, typed and exact:
 * `set` keys are non-empty arrays of non-empty strings, `scalar` keys are one exact JSON scalar, and `opaque` keys are
 * one exact non-empty JSON value whose ordering, length and line breaks are preserved. Missing keys, unknown keys,
 * wrong types, strings where a set is required, arrays where a scalar is required, empty values and duplicates are
 * refused before any provider call, and no omission or string coercion widens a source.
 */
import { sourceError } from "./errors.js"

export type ScopeKeyKind = "set" | "scalar" | "opaque"

export interface ScopeKeyRule {
  readonly key: string
  readonly kind: ScopeKeyKind
}

export interface ScopeRules {
  /** The human source name in the refusal. */
  readonly source: string
  /** Every key a valid selection must contain, with its exact value type. */
  readonly keys: readonly ScopeKeyRule[]
  /** When true an absent scope is whole-source (used only by a bind-time suggest read). */
  readonly allowAbsent?: boolean
}

export type ParsedScope = Readonly<Record<string, unknown>>

const bad = (detail: string, next: string) => sourceError("INPUT_INVALID", detail, next)
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

function textProblem(value: string): string | undefined {
  if (value.length === 0) return "is empty"
  if (value.length > 200) return "is over 200 characters"
  if (CONTROL.test(value)) return "holds a control character"
  return undefined
}

function isScalar(value: unknown): boolean {
  if (value === null) return true
  if (typeof value === "string") return textProblem(value) === undefined
  if (typeof value === "boolean") return true
  return typeof value === "number" && Number.isFinite(value)
}

/** A JSON value that is not empty at any level; strings may be longer than 200 characters and hold line breaks. */
function isNonEmptyJson(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (value === null) return true
  if (typeof value === "string") return value.length > 0
  if (typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) {
    if (value.length === 0) return false
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index) || !isNonEmptyJson(value[index], depth + 1)) return false
    }
    return true
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    const keys = Object.keys(value as object)
    if (keys.length === 0) return false
    return keys.every((key) => key !== "__proto__" && isNonEmptyJson((value as Record<string, unknown>)[key], depth + 1))
  }
  return false
}

function setValue(value: unknown, key: string): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const values: string[] = []
  for (const item of value) {
    if (typeof item !== "string") return undefined
    const problem = textProblem(item)
    if (problem !== undefined) return undefined
    values.push(item)
  }
  if (new Set(values).size !== values.length) {
    throw bad(`The source scope key ${key} repeats a value.`, `Pass each confirmed ${key} value once.`)
  }
  return values
}

/** A validated scope with each key's exact value, or undefined for an allowed absent scope. */
export function parseScope(scope: unknown, rules: ScopeRules): ParsedScope | undefined {
  const names = rules.keys.map((rule) => rule.key)
  if (scope === undefined) {
    if (rules.allowAbsent === true) return undefined
    throw bad(`The ${rules.source} source read needs an explicit confirmed scope with ${names.join(", ")}.`, `Pass scope with ${names.join(", ")} exactly as the person confirmed them.`)
  }
  if (typeof scope !== "object" || scope === null || Array.isArray(scope)) {
    throw bad(`The ${rules.source} source scope is not a selection object.`, `Pass scope with the confirmed ${names.join(", ")}.`)
  }
  const raw = scope as Record<string, unknown>
  const supplied = Object.keys(raw)
  if (supplied.length === 0) throw bad(`The ${rules.source} source scope is empty.`, `Pass scope with the confirmed ${names.join(", ")}.`)
  for (const name of supplied) {
    if (!names.includes(name)) {
      throw bad(`The ${rules.source} source scope names an unknown key.`, `Pass only the confirmed scope keys: ${names.join(", ")}.`)
    }
  }
  const out: Record<string, unknown> = {}
  for (const rule of rules.keys) {
    if (!Object.hasOwn(raw, rule.key)) {
      throw bad(`The ${rules.source} source scope is missing ${rule.key}.`, `Pass scope with ${names.join(", ")} exactly as the person confirmed them.`)
    }
    const value = raw[rule.key]
    if (rule.kind === "set") {
      const values = setValue(value, rule.key)
      if (values === undefined) {
        throw bad(`The ${rules.source} source scope key ${rule.key} is not an exact non-empty list of text.`, `Pass ${rule.key} as an array of the confirmed values, never as one string.`)
      }
      out[rule.key] = values
    } else if (rule.kind === "scalar") {
      if (!isScalar(value)) {
        throw bad(`The ${rules.source} source scope key ${rule.key} is not one exact scalar value.`, `Pass ${rule.key} as one non-empty scalar value, never a list.`)
      }
      out[rule.key] = value
    } else {
      if (!isNonEmptyJson(value)) {
        throw bad(`The ${rules.source} source scope key ${rule.key} is empty or not an exact JSON value.`, `Pass ${rule.key} as one non-empty value.`)
      }
      out[rule.key] = value
    }
  }
  return out
}
