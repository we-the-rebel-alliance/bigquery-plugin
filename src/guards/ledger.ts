/**
 * The spend ledger (design §6.2 item 4): one JSON line per reserved, settled or uncertain job, in
 * `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`. Every mutation takes a cross-process lock and writes one newline-terminated
 * record with one `append`, so two processes never interleave a line. A reservation and its budget check happen under the
 * same lock, so concurrent calls cannot both spend the same remaining budget. A reader that meets a torn last line (a
 * process killed mid-write) ignores only that line.
 *
 * The ledger never holds a row, a token or the session id: the session is a hash (`sessionHash`). A finished job's
 * `bytesBilled` is what Google measured; `reservedBytes` is the provider-enforced cap held while the outcome is pending
 * or uncertain. An unsettled reservation stays counted against the budget until a later settled record for the same job
 * id replaces it or an operator reconciles it. Writes and reads fail loudly: never treat an unreadable ledger as zero
 * spend or an unwritten reservation as safe.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { LedgerPort, ReservationInput, ReservationOutcome, SpendEntry } from "../ports.js"

/** A lock older than this was left by a dead process, and is broken. */
const STALE_MS = 10_000
/** How long to wait for the lock before refusing: an unrecorded spend must never slip through. */
const WAIT_MS = 2_000

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export interface LedgerDeps {
  readonly stateDir: string
  /** Injected by a test that must not wait; the plugin never passes it. */
  readonly sleep?: (ms: number) => void
}

const FILE = "spend.jsonl"

type State = NonNullable<SpendEntry["state"]>

interface ParsedEntry {
  readonly at: string
  readonly account: string
  readonly jobId: string
  readonly via: string
  readonly session: string
  readonly bytesBilled: number
  readonly reservedBytes: number
  readonly state: State
}

function nonNegativeInteger(value: unknown, what: string, where?: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`the spend ledger is corrupt${where === undefined ? "" : ` at ${where}`}: ${what} is not a non-negative safe integer`)
  }
  return value
}

/** A safe, stable reason for a ledger failure; corruption is surfaced explicitly, never hidden as zero spend. */
export function ledgerReason(error: unknown): string {
  const message = error instanceof Error ? error.message : ""
  return message.startsWith("the spend ledger") ? message.slice(0, 200) : "the spend ledger could not be read or written"
}

export function createLedger(deps: LedgerDeps): LedgerPort {
  const file = join(deps.stateDir, FILE)
  const lock = `${file}.lock`
  const pause = deps.sleep ?? sleep

  const ensureFolder = () => mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 })

  /** The lock file, held for the length of one read/append. Throws rather than writing without it. */
  const acquire = (): void => {
    const deadline = Date.now() + WAIT_MS
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600)
        try {
          writeSync(fd, String(process.pid))
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "EEXIST") throw new Error("the spend ledger lock could not be created")
        try {
          if (Date.now() - statSync(lock).mtimeMs > STALE_MS) unlinkSync(lock)
        } catch {
          // Another process removed it first: try again at once.
        }
        if (Date.now() >= deadline) throw new Error("the spend ledger lock could not be acquired")
        pause(2)
      }
    }
  }

  const release = (): void => {
    try {
      unlinkSync(lock)
    } catch {
      // Already gone: nothing to release.
    }
  }

  const readText = (): string => {
    if (!existsSync(file)) return ""
    try {
      return readFileSync(file, "utf8")
    } catch {
      throw new Error("the spend ledger could not be read")
    }
  }

  /** Complete lines only: a torn final line (no newline) is a write that never finished; a corrupt line fails closed. */
  const parse = (text: string): ParsedEntry[] => {
    const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1)
    const entries: ParsedEntry[] = []
    for (const [index, line] of complete.split("\n").entries()) {
      if (line.trim() === "") continue
      const where = `line ${index + 1}`
      let raw: unknown
      try {
        raw = JSON.parse(line) as unknown
      } catch {
        throw new Error(`the spend ledger is corrupt at ${where}: not JSON`)
      }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new Error(`the spend ledger is corrupt at ${where}: not an object`)
      }
      const entry = raw as Record<string, unknown>
      if (typeof entry["at"] !== "string" || !Number.isFinite(Date.parse(entry["at"]))) {
        throw new Error(`the spend ledger is corrupt at ${where}: invalid at`)
      }
      if (typeof entry["account"] !== "string" || entry["account"] === "") {
        throw new Error(`the spend ledger is corrupt at ${where}: invalid account`)
      }
      if (typeof entry["jobId"] !== "string") {
        throw new Error(`the spend ledger is corrupt at ${where}: invalid jobId`)
      }
      if (typeof entry["session"] !== "string") {
        throw new Error(`the spend ledger is corrupt at ${where}: invalid session`)
      }
      if (entry["via"] !== undefined && typeof entry["via"] !== "string") {
        throw new Error(`the spend ledger is corrupt at ${where}: invalid via`)
      }
      const via = typeof entry["via"] === "string" ? entry["via"] : ""
      const stateRaw = entry["state"]
      let state: State
      if (stateRaw === undefined) state = "settled"
      else if (stateRaw === "reserved" || stateRaw === "uncertain" || stateRaw === "failed" || stateRaw === "settled") state = stateRaw
      else throw new Error(`the spend ledger is corrupt at ${where}: invalid state`)
      const bytesBilled = nonNegativeInteger(entry["bytesBilled"], "bytesBilled", where)
      let reservedBytes = 0
      if (state === "reserved" || state === "uncertain") {
        reservedBytes = nonNegativeInteger(entry["reservedBytes"], "reservedBytes", where)
        if (state === "reserved" && reservedBytes === 0) {
          throw new Error(`the spend ledger is corrupt at ${where}: reservedBytes must be positive`)
        }
      } else if (entry["reservedBytes"] !== undefined) {
        nonNegativeInteger(entry["reservedBytes"], "reservedBytes", where)
      }
      entries.push({
        at: entry["at"],
        account: entry["account"],
        jobId: entry["jobId"],
        via,
        session: entry["session"],
        bytesBilled,
        reservedBytes,
        state,
      })
    }
    return entries
  }

  const latestFor = (entries: readonly ParsedEntry[], account: string, jobId: string): ParsedEntry | undefined => {
    let latest: ParsedEntry | undefined
    for (const entry of entries) {
      if (entry.account === account && entry.jobId === jobId) latest = entry
    }
    return latest
  }

  /**
   * The effective exposure: one line per job, plus legacy lines without a job id. A settled measurement always wins
   * over any later record, and a pending chain never reduces its held cap on a later uncertain line.
   */
  const exposures = (entries: readonly ParsedEntry[]): readonly ParsedEntry[] => {
    const byJob = new Map<string, { latest: ParsedEntry; settled?: ParsedEntry; maxReserved: number }>()
    const loose: ParsedEntry[] = []
    for (const entry of entries) {
      if (entry.jobId === "") {
        loose.push(entry)
        continue
      }
      const key = `${entry.account}\u0000${entry.jobId}`
      const held = byJob.get(key) ?? { latest: entry, maxReserved: 0 }
      held.latest = entry
      if (entry.state === "settled") held.settled = entry
      if (entry.state === "reserved" || entry.state === "uncertain") held.maxReserved = Math.max(held.maxReserved, entry.reservedBytes)
      byJob.set(key, held)
    }
    const effective: ParsedEntry[] = []
    for (const held of byJob.values()) {
      if (held.settled !== undefined) {
        effective.push(held.settled)
        continue
      }
      const latest = held.latest
      effective.push(
        latest.state === "reserved" || latest.state === "uncertain"
          ? { ...latest, reservedBytes: Math.max(latest.reservedBytes, held.maxReserved) }
          : latest,
      )
    }
    return [...effective, ...loose]
  }

  const amountOf = (entry: ParsedEntry): number => {
    if (entry.state === "reserved" || entry.state === "uncertain") return entry.reservedBytes
    if (entry.state === "failed") return 0
    return entry.bytesBilled
  }

  const sum = (
    entries: readonly ParsedEntry[],
    query: { readonly account: string; readonly since: number; readonly session?: string; readonly via?: string },
  ): number => {
    let total = 0
    for (const entry of exposures(entries)) {
      if (entry.account !== query.account) continue
      if (query.session !== undefined && entry.session !== query.session) continue
      if (query.via !== undefined && entry.via !== query.via) continue
      const at = Date.parse(entry.at)
      if (!Number.isFinite(at) || at < query.since) continue
      total += amountOf(entry)
    }
    return total
  }

  const append = (entry: Record<string, unknown>): void => {
    const fd = openSync(file, "a", 0o600)
    try {
      writeSync(fd, `${JSON.stringify(entry)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  return {
    async record(entry: SpendEntry): Promise<void> {
      ensureFolder()
      const state = entry.state ?? "settled"
      acquire()
      try {
        const entries = parse(readText())
        const latest = latestFor(entries, entry.account, entry.jobId)
        // One job one settled line: a job recorded twice is written once by jobId. A later settlement is written over a
        // pending or uncertain reservation so the actual billed bytes replace the held cap.
        if (state === "settled" && latest?.state === "settled") return
        // Never overwrite a settled measurement or reduce its budget exposure with a later uncertain or failed line.
        if (state !== "settled" && latest?.state === "settled") return
        const bytesBilled = nonNegativeInteger(entry.bytesBilled, "bytesBilled")
        let reservedBytes = entry.reservedBytes === undefined ? undefined : nonNegativeInteger(entry.reservedBytes, "reservedBytes")
        if (state === "uncertain") {
          const prior = latest?.state === "reserved" || latest?.state === "uncertain" ? latest.reservedBytes : 0
          reservedBytes = Math.max(reservedBytes ?? 0, prior)
        }
        append({
          at: entry.at,
          account: entry.account,
          project: entry.project,
          location: entry.location,
          jobId: entry.jobId,
          bytesBilled,
          via: entry.via,
          session: entry.session,
          state,
          ...(reservedBytes !== undefined ? { reservedBytes } : {}),
          ...(entry.reason !== undefined ? { reason: entry.reason.slice(0, 200) } : {}),
        })
      } finally {
        release()
      }
    },

    async reserve(input: ReservationInput): Promise<ReservationOutcome> {
      if (!Number.isSafeInteger(input.capBytes) || input.capBytes <= 0) throw new Error("the reservation needs a positive safe byte cap")
      if (!Number.isSafeInteger(input.estimateBytes) || input.estimateBytes < 0) throw new Error("the reservation needs a non-negative safe estimate")
      ensureFolder()
      acquire()
      try {
        const entries = parse(readText())
        if (latestFor(entries, input.account, input.jobId) !== undefined) {
          throw new Error("the spend ledger already records this job id")
        }
        const today = input.budget?.dailyBytes !== undefined ? sum(entries, { account: input.account, since: input.budget.todayStart }) : 0
        const session = input.budget?.sessionBytes !== undefined ? sum(entries, { account: input.account, since: 0, session: input.session }) : 0
        const sourceToday =
          input.sourceLimit !== undefined
            ? sum(entries, { account: input.account, since: input.sourceLimit.utcDayStart, via: input.sourceLimit.via })
            : undefined
        const sourceRemainingBytes =
          input.sourceLimit !== undefined && sourceToday !== undefined ? input.sourceLimit.dailyBytes - sourceToday : undefined
        const left: number[] = []
        if (input.budget?.dailyBytes !== undefined) left.push(input.budget.dailyBytes - today)
        if (input.budget?.sessionBytes !== undefined) left.push(input.budget.sessionBytes - session)
        const budgetRemainingBytes = left.length > 0 ? Math.min(...left) : undefined
        const action = input.budget?.action ?? "refuse"
        if (sourceRemainingBytes !== undefined && sourceRemainingBytes <= 0) {
          return {
            ok: false,
            reason: "source_budget",
            today,
            session,
            sourceToday,
            sourceRemainingBytes,
            ...(budgetRemainingBytes !== undefined ? { remainingBytes: Math.min(budgetRemainingBytes, sourceRemainingBytes) } : { remainingBytes: sourceRemainingBytes }),
          }
        }
        if (budgetRemainingBytes !== undefined && budgetRemainingBytes <= 0 && action === "refuse") {
          return {
            ok: false,
            reason: "budget",
            today,
            session,
            remainingBytes: budgetRemainingBytes,
            ...(sourceToday !== undefined ? { sourceToday } : {}),
            ...(sourceRemainingBytes !== undefined ? { sourceRemainingBytes } : {}),
          }
        }
        let capBytes = input.capBytes
        if (budgetRemainingBytes !== undefined && budgetRemainingBytes > 0) capBytes = Math.min(capBytes, budgetRemainingBytes)
        if (sourceRemainingBytes !== undefined && sourceRemainingBytes > 0) capBytes = Math.min(capBytes, sourceRemainingBytes)
        const remainingBytes =
          budgetRemainingBytes !== undefined && sourceRemainingBytes !== undefined
            ? Math.min(budgetRemainingBytes, sourceRemainingBytes)
            : (budgetRemainingBytes ?? sourceRemainingBytes)
        if (input.exactCap === true && capBytes < input.capBytes && remainingBytes !== undefined && remainingBytes > 0) {
          return {
            ok: false,
            reason: sourceRemainingBytes !== undefined && (budgetRemainingBytes === undefined || sourceRemainingBytes <= budgetRemainingBytes) ? "source_budget" : "budget",
            capBytes,
            today,
            session,
            remainingBytes,
            ...(sourceToday !== undefined ? { sourceToday } : {}),
            ...(sourceRemainingBytes !== undefined ? { sourceRemainingBytes } : {}),
          }
        }
        if (input.estimateBytes > capBytes) {
          return {
            ok: false,
            reason: "estimate",
            capBytes,
            today,
            session,
            ...(remainingBytes !== undefined ? { remainingBytes } : {}),
            ...(sourceToday !== undefined ? { sourceToday } : {}),
            ...(sourceRemainingBytes !== undefined ? { sourceRemainingBytes } : {}),
          }
        }
        append({
          at: input.at,
          account: input.account,
          project: input.project,
          location: input.location,
          jobId: input.jobId,
          bytesBilled: 0,
          via: input.via,
          session: input.session,
          state: "reserved",
          reservedBytes: capBytes,
        })
        return {
          ok: true,
          capBytes,
          today,
          session,
          ...(remainingBytes !== undefined ? { remainingBytes } : {}),
          ...(sourceToday !== undefined ? { sourceToday } : {}),
          ...(sourceRemainingBytes !== undefined ? { sourceRemainingBytes } : {}),
        }
      } finally {
        release()
      }
    },

    async spent(query: { readonly account: string; readonly since: number; readonly session?: string; readonly via?: string }): Promise<number> {
      const entries = parse(readText())
      return sum(entries, query)
    },
  }
}
