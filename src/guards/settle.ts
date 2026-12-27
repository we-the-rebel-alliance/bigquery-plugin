/**
 * Post-dispatch settlement: a charged job settles only from independently reported, internally consistent measured
 * usage (`totalBytesBilled`). Missing, negative, fractional, over-cap or cache-hit-contradictory usage is uncertain: the
 * ledger keeps the byte reservation and the answer tells the person to check the job and reconcile, never to retry
 * automatically. A ledger write that fails after dispatch is surfaced as a warning, and the reservation stays held.
 */
import { BigQueryError } from "../domain/errors.js"
import type { Options } from "../options.js"
import type { JobStatus, Ports } from "../ports.js"
import { usdFor, type Warning } from "./cost.js"
import { ledgerReason } from "./ledger.js"

export interface MeasuredBilling {
  readonly bytesBilled: number
  readonly bytesProcessed?: number
  readonly cacheHit: boolean
}

export type BillingMeasurement =
  | { readonly ok: true; readonly value: MeasuredBilling }
  | { readonly ok: false; readonly reason: string }

/** Validate the usage a finished job reports against its own cap; anything less is uncertain, never zero. */
export function measureBilling(status: JobStatus, capBytes?: number): BillingMeasurement {
  if (status.totalBytesBilled === undefined) return { ok: false, reason: "totalBytesBilled is missing" }
  const billed = status.totalBytesBilled
  if (!Number.isSafeInteger(billed) || billed < 0) return { ok: false, reason: `totalBytesBilled ${String(billed)} is not a non-negative safe integer` }
  if (capBytes !== undefined && billed > capBytes) return { ok: false, reason: `totalBytesBilled ${billed} exceeds the job's cap of ${capBytes} bytes` }
  if (status.cacheHit === true && billed !== 0) return { ok: false, reason: `cacheHit is true but totalBytesBilled is ${billed}` }
  if (status.totalBytesProcessed !== undefined && (!Number.isSafeInteger(status.totalBytesProcessed) || status.totalBytesProcessed < 0)) {
    return { ok: false, reason: `totalBytesProcessed ${String(status.totalBytesProcessed)} is not a non-negative safe integer` }
  }
  return {
    ok: true,
    value: {
      bytesBilled: billed,
      ...(status.totalBytesProcessed !== undefined ? { bytesProcessed: status.totalBytesProcessed } : {}),
      cacheHit: status.cacheHit === true,
    },
  }
}

export interface SettleBase {
  readonly ports: Ports
  readonly options: Options
  readonly account: string
  readonly session: string
  readonly jobId: string
  readonly project: string
  readonly location: string
  readonly via: string
  readonly capBytes?: number
}

export type SettleOutcome =
  | { readonly kind: "not-done" }
  | { readonly kind: "settled"; readonly measurement: MeasuredBilling; readonly usd: number; readonly ledgerFailure?: string }
  | { readonly kind: "uncertain"; readonly reason: string; readonly ledgerFailure?: string }

/** Settle a finished job from measured usage, or keep its reservation and report the reason it is uncertain. */
export async function settleFinishedJob(input: SettleBase & { readonly status: JobStatus }): Promise<SettleOutcome> {
  if (input.status.state !== "DONE") return { kind: "not-done" }
  const at = new Date(input.status.endTime ?? input.ports.clock.now()).toISOString()
  const measured = measureBilling(input.status, input.capBytes)
  if (!measured.ok) {
    let ledgerFailure: string | undefined
    try {
      await input.ports.ledger.record({
        at,
        account: input.account,
        project: input.project,
        location: input.location,
        jobId: input.jobId,
        bytesBilled: 0,
        via: input.via,
        session: input.session,
        state: "uncertain",
        ...(input.capBytes !== undefined ? { reservedBytes: input.capBytes } : {}),
        reason: measured.reason,
      })
    } catch (error) {
      ledgerFailure = `${ledgerReason(error)}; the uncertain outcome was not recorded and its reservation stays held`
    }
    return { kind: "uncertain", reason: measured.reason, ...(ledgerFailure !== undefined ? { ledgerFailure } : {}) }
  }
  const usd = usdFor(measured.value.bytesBilled, input.options)
  try {
    await input.ports.ledger.record({
      at,
      account: input.account,
      project: input.project,
      location: input.location,
      jobId: input.jobId,
      bytesBilled: measured.value.bytesBilled,
      via: input.via,
      session: input.session,
      state: "settled",
    })
    return { kind: "settled", measurement: measured.value, usd }
  } catch (error) {
    return {
      kind: "settled",
      measurement: measured.value,
      usd,
      ledgerFailure: `${ledgerReason(error)}; the settled bytes were not recorded and its reservation stays held`,
    }
  }
}

/** Keep the reservation on an ambiguous dispatch or a ledger failure; returns a ledger failure line when that also fails. */
export async function markUncertain(
  input: SettleBase & { readonly reason: string; readonly at?: string },
): Promise<string | undefined> {
  try {
    await input.ports.ledger.record({
      at: new Date(input.at ?? input.ports.clock.now()).toISOString(),
      account: input.account,
      project: input.project,
      location: input.location,
      jobId: input.jobId,
      bytesBilled: 0,
      via: input.via,
      session: input.session,
      state: "uncertain",
      ...(input.capBytes !== undefined ? { reservedBytes: input.capBytes } : {}),
      reason: input.reason,
    })
    return undefined
  } catch (error) {
    return `${ledgerReason(error)}; the uncertain outcome was not recorded and its reservation stays held`
  }
}

/** Clear a reservation only when dispatch is proven not to have happened. */
export async function releaseReservation(input: SettleBase & { readonly reason: string }): Promise<string | undefined> {
  try {
    await input.ports.ledger.record({
      at: new Date(input.ports.clock.now()).toISOString(),
      account: input.account,
      project: input.project,
      location: input.location,
      jobId: input.jobId,
      bytesBilled: 0,
      via: input.via,
      session: input.session,
      state: "failed",
      reason: input.reason,
    })
    return undefined
  } catch (error) {
    return `${ledgerReason(error)}; the spend reservation could not be cleared and its bytes stay held`
  }
}

export function unsettledWarning(detail?: string): Warning {
  return {
    code: "LEDGER_UNSETTLED",
    message: detail ?? "The spend ledger could not record the job's settled bytes; its byte reservation stays held. Reconcile the ledger before another paid call.",
  }
}

export function pendingWarning(): Warning {
  return {
    code: "SPEND_PENDING",
    message: "The job is still running; its byte reservation stays held in the spend ledger until its finished usage is measured.",
  }
}

/** Append a settlement ledger warning to a failure's own words, so a failed job's ledger loss is never hidden. */
export function withLedgerWarning(error: BigQueryError, warnings: readonly Warning[]): BigQueryError {
  const warning = warnings.find((entry) => entry.code === "LEDGER_UNSETTLED")
  if (warning === undefined) return error
  return new BigQueryError(
    error.code,
    `${error.detail}; ${warning.message}`,
    "Check jobs and reconcile the spend ledger before another paid call; do not retry automatically.",
    error.extras,
  )
}

/** Codes that prove the provider refused the request before accepting a job; every other failure is ambiguous. */
export function provenNotDispatched(code: string): boolean {
  return ["AUTH_REQUIRED", "AUTH_SCOPE_MISSING", "AUTH_CLIENT_REQUIRED", "API_DISABLED", "PERMISSION_DENIED", "QUOTA_EXCEEDED", "BILLING_PROJECT_REQUIRED", "INPUT_INVALID"].includes(code)
}
