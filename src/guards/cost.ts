/**
 * The cost guards (design §6.2): the cap every job carries, the budget from what Google actually billed, and the
 * list-price estimate in dollars. The cap is `min(maxBytes ?? maxBytesBilled, maxBytesCeiling, what the budget leaves)`;
 * the ceiling is the person's option and never a tool input, so a call cannot raise it.
 *
 * Before dispatch a job atomically reserves its byte cap in the ledger under the budget limits, so concurrent calls
 * cannot both spend the same remaining budget. The budget is counted from measured `totalBytesBilled` plus unresolved
 * reservations. `refuse` answers `BUDGET_REACHED` before anything runs; `warn` runs with a warning when the budget is
 * spent. An estimate over the cap answers `COST_CAP` before anything runs. The ledger is fail-closed: a budget or
 * reservation it cannot read or write refuses the paid call before the provider runs.
 */

import type { WarningCode } from "../domain/errors.js"
import { BigQueryError } from "../domain/errors.js"
import { DEFAULT_SOURCE_DAILY_BYTES, type Options } from "../options.js"
import type { Ports, ReservationOutcome } from "../ports.js"
import { ledgerReason } from "./ledger.js"

export interface Warning {
  readonly code: WarningCode
  readonly message: string
}

/** Every reported USD figure is a list-price estimate, never Google's invoice. */
export const COST_BASIS = "list-price-estimate" as const

/** The start of the local day `now` falls in: budgets reset at local midnight, as the ledger records local days. */
export function localDayStart(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** The start of the UTC day `now` falls in: per-source daily limits reset at UTC midnight. */
export function utcDayStart(now: number): number {
  const date = new Date(now)
  date.setUTCHours(0, 0, 0, 0)
  return date.getTime()
}

/** The per-account, per-UTC-day limit for a declared snapshot source, or undefined for other methods. */
export function sourceDailyLimitFor(
  options: Options,
  via: string | undefined,
): { readonly via: string; readonly sourceId: "bigquery.saved" | "bigquery.query"; readonly dailyBytes: number } | undefined {
  if (via === "saved_read") {
    return { via, sourceId: "bigquery.saved", dailyBytes: options.savedSource?.dailyBytes ?? DEFAULT_SOURCE_DAILY_BYTES }
  }
  if (via === "query_read") {
    return { via, sourceId: "bigquery.query", dailyBytes: options.querySource?.dailyBytes ?? DEFAULT_SOURCE_DAILY_BYTES }
  }
  return undefined
}

/** On-demand dollars for a number of bytes, at the account's configured list price per TiB. */
export function usdFor(bytes: number, options: Options): number {
  return (bytes / 2 ** 40) * options.onDemandUsdPerTiB
}

/**
 * The same list-price estimate in whole USD microdollars, rounded up so it cannot understate the estimate. Sources report
 * this only as an estimate; the measured quantity is bytes billed.
 */
export function usdMicrosForEstimate(bytes: number, options: Options): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("the byte count is not a non-negative safe integer")
  if (bytes === 0) return 0
  const micros = Math.ceil(usdFor(bytes, options) * 1_000_000)
  if (!Number.isSafeInteger(micros)) throw new Error("the list-price estimate does not fit safe USD microdollars")
  return micros
}

const UNITS: readonly [number, string][] = [
  [2 ** 40, "TiB"],
  [2 ** 30, "GiB"],
  [2 ** 20, "MiB"],
  [2 ** 10, "KiB"],
]

/** `10 GiB`, `512 MiB`: a number and a unit, never a locale-formatted amount. */
export function formatBytes(bytes: number): string {
  for (const [size, unit] of UNITS) {
    if (Math.abs(bytes) < size) continue
    const value = bytes / size
    return `${Number.isInteger(value) ? value : Number(value.toFixed(2))} ${unit}`
  }
  return `${bytes} B`
}

/** Refuse a requested cap above the account's ceiling, before any provider call. */
export function validateCap(options: Options, requested?: number): void {
  if (requested !== undefined && requested > options.maxBytesCeiling) {
    throw new BigQueryError(
      "INPUT_INVALID",
      `maxBytes is ${requested} bytes, above the account's maxBytesCeiling of ${options.maxBytesCeiling} bytes`,
      "Pass maxBytes at or below the ceiling, or ask the user to raise maxBytesCeiling.",
    )
  }
}

export interface CapAndBudget {
  readonly capBytes: number
  /** `BUDGET_WARN` when the budget is nearly spent or `warn` lets a spent one through. */
  readonly warnings: readonly Warning[]
  /** What the budget leaves, when one is set; the caller's `COST_CAP` message says so. */
  readonly remainingBytes?: number
}

export interface CapAndBudgetInput {
  readonly options: Options
  readonly ports: Ports
  readonly account: string
  /** The session hash the ledger records. */
  readonly session: string
  readonly now: number
  readonly requested?: number
  /** The method or source calling (`saved_read`, `query_read`, etc.); source reads enforce their own UTC-day limit. */
  readonly via?: string
}

function ledgerFailure(detail: string): BigQueryError {
  return new BigQueryError(
    "LEDGER_UNAVAILABLE",
    detail,
    "Fix the spend ledger folder permissions or disk space, check jobs and the ledger, then try again.",
  )
}

function sourceBudgetError(account: string, sourceId: string, spentBytes: number, limitBytes: number): BigQueryError {
  return new BigQueryError(
    "BUDGET_REACHED",
    `The account ${account} has spent ${formatBytes(spentBytes)} today (UTC) on ${sourceId}, and its daily limit of ${formatBytes(limitBytes)} is reached`,
    "Wait for UTC midnight for the daily limit to reset, narrow the query, or ask the user to raise the source dailyBytes option.",
  )
}

function budgetWarnings(
  options: Options,
  account: string,
  outcome: {
    readonly today: number
    readonly session: number
    readonly remainingBytes?: number
    readonly sourceToday?: number
    readonly sourceRemainingBytes?: number
  },
  sourceLimit?: { readonly sourceId: string; readonly dailyBytes: number },
): Warning[] {
  const warnings: Warning[] = []
  if (options.budget !== undefined && outcome.remainingBytes !== undefined) {
    const spent = `spent ${formatBytes(outcome.today)} today and ${formatBytes(outcome.session)} this session`
    if (outcome.remainingBytes <= 0) {
      warnings.push({
        code: "BUDGET_WARN",
        message: `The account ${account} has ${spent}, and the budget is spent; the call runs because the budget's action is warn.`,
      })
      return warnings
    }
    const configured = Math.min(...[options.budget.daily ?? Infinity, options.budget.session ?? Infinity])
    if (Number.isFinite(configured) && outcome.remainingBytes <= configured * 0.1) {
      warnings.push({
        code: "BUDGET_WARN",
        message: `The account ${account} has ${spent}: only ${formatBytes(outcome.remainingBytes)} of the budget is left.`,
      })
    }
  }
  if (
    sourceLimit !== undefined &&
    outcome.sourceToday !== undefined &&
    outcome.sourceRemainingBytes !== undefined &&
    outcome.sourceRemainingBytes > 0 &&
    outcome.sourceRemainingBytes <= sourceLimit.dailyBytes * 0.1
  ) {
    warnings.push({
      code: "BUDGET_WARN",
      message: `The account ${account} has spent ${formatBytes(outcome.sourceToday)} today (UTC) on ${sourceLimit.sourceId}: only ${formatBytes(outcome.sourceRemainingBytes)} of the daily limit is left.`,
    })
  }
  return warnings
}

/** The preview/plan cap and budget without reserving anything: a preview cannot spend. */
export async function capAndBudget(input: CapAndBudgetInput): Promise<CapAndBudget> {
  validateCap(input.options, input.requested)
  const base = Math.min(input.requested ?? input.options.maxBytesBilled, input.options.maxBytesCeiling)
  const budget = input.options.budget
  const sourceLimit = sourceDailyLimitFor(input.options, input.via)
  if (!budget && !sourceLimit) return { capBytes: base, warnings: [] }

  let today: number
  let session: number
  let sourceToday: number | undefined
  try {
    ;[today, session, sourceToday] = await Promise.all([
      budget?.daily !== undefined ? input.ports.ledger.spent({ account: input.account, since: localDayStart(input.now) }) : Promise.resolve(0),
      budget?.session !== undefined ? input.ports.ledger.spent({ account: input.account, since: 0, session: input.session }) : Promise.resolve(0),
      sourceLimit !== undefined
        ? input.ports.ledger.spent({ account: input.account, since: utcDayStart(input.now), via: sourceLimit.via })
        : Promise.resolve(undefined),
    ])
  } catch (error) {
    throw ledgerFailure(`The spend ledger could not be read, so the budget cannot be checked: ${ledgerReason(error)}`)
  }
  const sourceRemaining = sourceLimit !== undefined && sourceToday !== undefined ? sourceLimit.dailyBytes - sourceToday : undefined
  if (sourceLimit !== undefined && sourceToday !== undefined && sourceRemaining !== undefined && sourceRemaining <= 0) {
    throw sourceBudgetError(input.account, sourceLimit.sourceId, sourceToday, sourceLimit.dailyBytes)
  }

  const left: number[] = []
  if (budget?.daily !== undefined) left.push(budget.daily - today)
  if (budget?.session !== undefined) left.push(budget.session - session)
  const budgetRemaining = left.length > 0 ? Math.min(...left) : undefined
  const spent = `spent ${formatBytes(today)} today and ${formatBytes(session)} this session`

  if (budget !== undefined && budgetRemaining !== undefined && budgetRemaining <= 0) {
    if (budget.action === "refuse") {
      throw new BigQueryError(
        "BUDGET_REACHED",
        `The account ${input.account} has ${spent}, and the budget is spent`,
        "Wait for the budget to reset, narrow the query, or ask the user to raise the budget option.",
      )
    }
    return {
      capBytes: sourceRemaining !== undefined && sourceRemaining > 0 ? Math.min(base, sourceRemaining) : base,
      warnings: budgetWarnings(
        input.options,
        input.account,
        {
          today,
          session,
          remainingBytes: budgetRemaining,
          ...(sourceToday !== undefined ? { sourceToday } : {}),
          ...(sourceRemaining !== undefined ? { sourceRemainingBytes: sourceRemaining } : {}),
        },
        sourceLimit,
      ),
      remainingBytes: sourceRemaining !== undefined ? Math.min(budgetRemaining, sourceRemaining) : budgetRemaining,
    }
  }

  const remaining =
    budgetRemaining !== undefined && sourceRemaining !== undefined
      ? Math.min(budgetRemaining, sourceRemaining)
      : (budgetRemaining ?? sourceRemaining)
  if (remaining === undefined) return { capBytes: base, warnings: [] }

  return {
    capBytes: Math.min(base, remaining),
    warnings: budgetWarnings(
      input.options,
      input.account,
      {
        today,
        session,
        ...(budgetRemaining !== undefined ? { remainingBytes: budgetRemaining } : {}),
        ...(sourceToday !== undefined ? { sourceToday } : {}),
        ...(sourceRemaining !== undefined ? { sourceRemainingBytes: sourceRemaining } : {}),
      },
      sourceLimit,
    ),
    remainingBytes: remaining,
  }
}

/** Refuse an already-spent budget or unreadable ledger before any provider call; the atomic reserve rechecks later. */
export async function preflightBudget(input: CapAndBudgetInput): Promise<void> {
  validateCap(input.options, input.requested)
  if (!input.options.budget && sourceDailyLimitFor(input.options, input.via) === undefined) return
  await capAndBudget(input)
}

export interface ReserveAndCapInput {
  readonly options: Options
  readonly ports: Ports
  readonly account: string
  readonly project: string
  readonly location: string
  readonly jobId: string
  readonly via: string
  readonly session: string
  readonly now: number
  readonly estimateBytes: number
  readonly requested?: number
  /** True when the job must carry exactly the requested cap, as a committed plan does. */
  readonly exactCap?: boolean
}

export interface ReservedCap {
  readonly capBytes: number
  readonly warnings: readonly Warning[]
  readonly remainingBytes?: number
}

/**
 * Check the ceiling and budget, then atomically reserve the job's cap in the ledger before dispatch. Throws
 * `INPUT_INVALID`, `BUDGET_REACHED`, `COST_CAP` or `LEDGER_UNAVAILABLE`; nothing is dispatched on any refusal.
 */
export async function reserveAndCap(input: ReserveAndCapInput): Promise<ReservedCap> {
  validateCap(input.options, input.requested)
  const base = Math.min(input.requested ?? input.options.maxBytesBilled, input.options.maxBytesCeiling)
  const budget = input.options.budget
  const sourceLimit = sourceDailyLimitFor(input.options, input.via)
  let outcome: ReservationOutcome
  try {
    outcome = await input.ports.ledger.reserve({
      at: new Date(input.now).toISOString(),
      account: input.account,
      project: input.project,
      location: input.location,
      jobId: input.jobId,
      via: input.via,
      session: input.session,
      capBytes: base,
      estimateBytes: input.estimateBytes,
      ...(input.exactCap === true ? { exactCap: true } : {}),
      ...(budget === undefined
        ? {}
        : {
            budget: {
              todayStart: localDayStart(input.now),
              ...(budget.daily !== undefined ? { dailyBytes: budget.daily } : {}),
              ...(budget.session !== undefined ? { sessionBytes: budget.session } : {}),
              action: budget.action,
            },
          }),
      ...(sourceLimit === undefined
        ? {}
        : {
            sourceLimit: {
              via: sourceLimit.via,
              utcDayStart: utcDayStart(input.now),
              dailyBytes: sourceLimit.dailyBytes,
            },
          }),
    })
  } catch (error) {
    throw ledgerFailure(`The spend ledger could not reserve the job's byte cap, so nothing was sent to Google: ${ledgerReason(error)}`)
  }
  if (!outcome.ok) {
    if (outcome.reason === "source_budget" && sourceLimit !== undefined) {
      if (input.exactCap === true && outcome.sourceRemainingBytes !== undefined && outcome.sourceRemainingBytes > 0) {
        throw new BigQueryError(
          "BUDGET_REACHED",
          `The daily limit on ${sourceLimit.sourceId} no longer leaves the plan's cap of ${base} bytes; it leaves ${outcome.sourceRemainingBytes}`,
          "Wait for UTC midnight for the daily limit to reset, or ask the user to raise the source dailyBytes option.",
        )
      }
      throw sourceBudgetError(input.account, sourceLimit.sourceId, outcome.sourceToday ?? 0, sourceLimit.dailyBytes)
    }
    if (outcome.reason === "budget") {
      const spent = `spent ${formatBytes(outcome.today)} today and ${formatBytes(outcome.session)} this session`
      if (input.exactCap === true && outcome.remainingBytes !== undefined && outcome.remainingBytes > 0) {
        throw new BigQueryError(
          "BUDGET_REACHED",
          `The budget no longer leaves the plan's cap of ${base} bytes; it leaves ${outcome.remainingBytes}`,
          "Wait for the budget to reset, or ask the person to raise the budget option.",
        )
      }
      throw new BigQueryError(
        "BUDGET_REACHED",
        `The account ${input.account} has ${spent}, and the budget is spent`,
        "Wait for the budget to reset, narrow the query, or ask the user to raise the budget option.",
      )
    }
    const cap = outcome.capBytes ?? base
    throw new BigQueryError(
      "COST_CAP",
      `The estimate is ${input.estimateBytes} bytes and the cap is ${cap} bytes${outcome.remainingBytes !== undefined ? ` (the budget leaves ${outcome.remainingBytes})` : ""}`,
      `Narrow the query, or pass maxBytes up to the account's maxBytesCeiling of ${input.options.maxBytesCeiling} bytes.`,
    )
  }
  return {
    capBytes: outcome.capBytes,
    warnings: budgetWarnings(input.options, input.account, outcome, sourceLimit),
    ...(outcome.remainingBytes !== undefined ? { remainingBytes: outcome.remainingBytes } : {}),
  }
}
