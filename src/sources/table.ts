/**
 * The one table answer both snapshot sources give (`bigquery.saved` and `bigquery.query`), and the read path they share
 * (design §10). A source read is never weaker than a query an agent asks for: `prepareRead` + `runRead` dry-run the
 * statement, check its type, expand its references, apply the fence and the policy-tag rule, and run it under the byte
 * cap.
 *
 * The answer is the registry's `table` shape: at most 8 columns keyed `c1`…`c8` with the query's names as labels, at most
 * 100 rows, each cell a string, number, boolean or null. The registry's shape is the limit; a query that returns more is
 * `TOO_LARGE`, never silently cut. The shaping budget is the source's own `maxBytes`, less the envelope's room, so a
 * table that fits the declared answer size is never cut for want of inline bytes.
 */
import { BigQueryError } from "../domain/errors.js"
import { usdMicrosForEstimate } from "../guards/cost.js"
import { type PreparedRead, prepareRead, type ReadRun, readContext, runRead } from "../guards/read.js"
import { sourceError } from "./errors.js"
import type { SourceDeps } from "./events.js"

/** The registry's `table` shape: at most this many columns and rows (plugin-contract's output.table). */
export const MAX_COLUMNS = 8
export const MAX_ROWS = 100
/** At most this many bytes billed by one read unless the host lowers it: the design's 1 GiB default (design §10, M9). */
export const DEFAULT_MAX_BYTES = 2 ** 30
/** The room the answer's envelope, `asOf` and `cost` need beside the rows; 8 KiB is far more than they take. */
const ENVELOPE_BYTES = 8 * 1024
/** What a source declares as `maxBytes`: a table of 8×100 cells of 200 characters fits, and the contract checks the rest. */
export const SOURCE_MAX_BYTES = 256 * 1024
/**
 * The seconds one source read waits for its job before answering `UNAVAILABLE`. A host that calls a source allows about
 * 30 seconds, and the read has already spent some of it on the dry run and the expansion, so 23 leaves room to answer.
 * The job keeps its own account-level time limit; this is the caller's wait, not the job's.
 */
export const SOURCE_SECONDS = 23

const LABEL = 40
const CELL = 200

/** The registry's `table` output: keys `c1`…, labels the query's names, typed cells. */
export interface TableData {
  readonly columns: readonly { readonly key: string; readonly label: string }[]
  readonly rows: readonly Record<string, string | number | boolean | null>[]
}

/**
 * A snapshot, as the contract's `read` receives it. The declared source cost is metered with an unknown unit price:
 * `cost.units` reports the measured bytes billed exactly and `cost.usd_micros` is the configured on-demand list-price
 * estimate rounded up to whole USD microdollars, never an invoice.
 */
export interface SnapshotAnswer {
  readonly data: TableData
  readonly asOf: string
  readonly cost: { readonly units: readonly { readonly per: string; readonly count: number }[]; readonly usd_micros: number }
  readonly trust: "untrusted"
}

/** A name a message may carry: a validated identifier, otherwise a generic word. */
export const nameOf = (name: string) => (/^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : "that name")

/** At most `max` characters, ending in `…` when cut (the labels a person confirms are short). */
export const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** One cell as the registry's table takes it; strings and nested values are cut at 200 characters. */
export function cell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null
  if (typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value)
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null")
  return text.length > CELL ? `${text.slice(0, CELL - 1)}…` : text
}

/** What a source read says it was, in its refusals: a saved query's name, or the app's own SQL. */
export type SourceLabel = string

/**
 * One statement through the read path, as the registry's table. `label` names the read in a refusal: a saved query's
 * name, or `the query` for SQL that came from the app. `waitSeconds` leaves the caller's budget for its own overhead.
 */
export async function readTable(
  deps: SourceDeps,
  request: {
    readonly sql: string
    readonly project?: string
    readonly location?: string
    readonly maxBytes?: number
    readonly useCache: boolean
    readonly label: SourceLabel
    readonly waitSeconds: number
    /** The `oc_tool` job label: `saved_read`, or `query_read`. */
    readonly via?: string
    /** Called with the location the free dry run resolved, before any metadata is read. */
    readonly verifyLocation?: (location: string) => void
  },
): Promise<SnapshotAnswer> {
  const rc = readContext({ ports: deps.ports, options: deps.options, account: deps.account, sessionID: deps.sessionID, signal: deps.signal, via: request.via ?? "saved_read" })
  const prepared: PreparedRead = await prepareRead(
    rc,
    {
      sql: request.sql,
      ...(request.project !== undefined ? { project: request.project } : {}),
      ...(request.location !== undefined ? { location: request.location } : {}),
      ...(request.maxBytes !== undefined ? { maxBytes: request.maxBytes } : {}),
      useCache: request.useCache,
      ...(request.verifyLocation !== undefined ? { verifyLocation: request.verifyLocation } : {}),
    },
    "read",
  )
  const run: ReadRun = await runRead(rc, prepared, {
    maxRows: MAX_ROWS + 1,
    waitSeconds: request.waitSeconds,
    maxInlineBytes: SOURCE_MAX_BYTES - ENVELOPE_BYTES,
  })
  if (run.state === "running") {
    const jobId = /^[A-Za-z0-9_-]{1,128}$/.test(run.job.jobId) ? run.job.jobId : "unknown"
    throw sourceError(
      "UNAVAILABLE",
      `${request.label} did not finish within ${request.waitSeconds} seconds; its byte reservation stays held (job ${jobId}).`,
      `Check jobs for ${jobId} and reconcile the spend ledger before another paid read; do not retry automatically.`,
    )
  }
  if (run.state === "failed") {
    throw new BigQueryError(run.failure!.code, run.failure!.detail, run.failure!.next)
  }
  const unsettled = run.warnings.find((warning) => warning.code === "LEDGER_UNSETTLED")
  if (unsettled !== undefined) {
    throw sourceError(
      "UNAVAILABLE",
      `${request.label} ran and billed, but its spend could not be recorded in the ledger, so its cost is unsettled: ${unsettled.message}`,
      "Check jobs and reconcile the spend ledger before another paid read; do not retry automatically.",
    )
  }
  if (run.bytesBilled === undefined || !Number.isSafeInteger(run.bytesBilled) || run.bytesBilled < 0) {
    throw sourceError(
      "UNAVAILABLE",
      `${request.label} did not report valid measured bytes billed, so its cost is uncertain.`,
      "Check jobs and reconcile the spend ledger before another paid read; do not retry automatically.",
    )
  }
  if (run.inline === false) {
    throw sourceError(
      "INPUT_INVALID",
      `${request.label} reads a policy-tagged table or a dataset the account keeps out of results, so its rows cannot be read as a source.`,
      "Change the query to read native tables without policy tags, or read it with query and save the result.",
    )
  }
  const columns = run.columns ?? []
  const rows = run.rows ?? []
  const total = run.totalRows ?? rows.length
  if (columns.length > MAX_COLUMNS) {
    throw sourceError("TOO_LARGE", `${request.label} returns ${columns.length} columns, and this source reads at most ${MAX_COLUMNS}.`, `Change the query to return at most ${MAX_COLUMNS} columns.`)
  }
  if (total > MAX_ROWS || rows.length > MAX_ROWS) {
    throw sourceError("TOO_LARGE", `${request.label} returns more than ${MAX_ROWS} rows, and this source reads at most ${MAX_ROWS}.`, `Change the query to return at most ${MAX_ROWS} rows.`)
  }
  if (run.truncated?.bytes === true) {
    // Refused, never silently cut: a snapshot that dropped rows would be a different answer.
    throw sourceError("TOO_LARGE", `${request.label} returns more data than this source's answer may carry.`, `Change the query to return fewer or shorter values, at most ${MAX_COLUMNS} columns and ${MAX_ROWS} rows.`)
  }
  const keys = columns.map((_, index) => `c${index + 1}`)
  const data: TableData = {
    columns: columns.map((column, index) => ({ key: keys[index]!, label: cut(column.name, LABEL) })),
    rows: rows.map((row) => Object.fromEntries(keys.map((key, index) => [key, cell(row[index])]))),
  }
  return {
    data,
    asOf: new Date(deps.ports.clock.now()).toISOString(),
    cost: { units: [{ per: "byte", count: run.bytesBilled }], usd_micros: usdMicrosForEstimate(run.bytesBilled, deps.options) },
    trust: "untrusted",
  }
}
