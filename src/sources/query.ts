/**
 * `bigquery.query` (design §10), the snapshot source whose SQL comes from the app rather than from the plugin's options.
 *
 * A saved query's SQL is set once per environment, so every new dashboard would be an infrastructure change. This source
 * takes the statement from the read itself (the contract's snapshot `params`), through the same read path as a saved
 * query and as the `query` method: the dry run decides the statement's type, the expansion, the fence, the policy-tag
 * rule and the cap, and nothing reaches `jobs.insert` until that has answered. A statement that is not a read, a query
 * the cap cannot bound, a statement with external effects, and an object outside the account's fence are all refused
 * with the reason the guard gives.
 *
 * The source is **`private: false`**: a warehouse query reads a dataset its author chose, not the viewer's own data, so
 * a host may offer it through the owner's own access, after its own warning. The plugin still runs every read as the
 * account the host resolved.
 *
 * The answer is the registry's `table`, so a query that returns more than the shape carries is `TOO_LARGE`, never
 * silently cut. The two host-set limits are `querySource.maxBytes` (the cap, 1 GiB by default, never above the
 * account's `maxBytesCeiling`) and `querySource.allowUncached` (whether a query BigQuery cannot serve from its cache,
 * such as one using `CURRENT_DATE`, may run at all: every such read bills).
 */
import { settingsOf } from "../guards/settings.js"
import { sourceError } from "./errors.js"
import type { SourceDeps } from "./events.js"
import { DEFAULT_MAX_BYTES, readTable, type SnapshotAnswer, SOURCE_SECONDS } from "./table.js"

/** The functions whose value changes per call: a query with one cannot be served from BigQuery's cache. */
const NON_CACHEABLE = /\bCURRENT_(?:DATE|DATETIME|TIME|TIMESTAMP)\b|\bRAND\s*\(|\bGENERATE_UUID\s*\(|\bSESSION_USER\b/i

/** The two limits a host sets for this source, from the plugin's `querySource` option. */
interface QuerySourceLimits {
  readonly maxBytes: number
  readonly allowUncached: boolean
}

/** The limits from the plugin's options, with their defaults; `src/options.ts` has already bounded `maxBytes`. */
function querySourceLimits(deps: SourceDeps): QuerySourceLimits {
  const option = deps.options.querySource
  return {
    maxBytes: option?.maxBytes ?? DEFAULT_MAX_BYTES,
    allowUncached: option?.allowUncached === true,
  }
}

/**
 * `query_read`: the app's own SQL, one statement, as the registry's table. `sql` is required and `project` and
 * `location` fall back to the account's settings; the cap and the uncached rule come from the plugin's options.
 */
export async function queryRead(
  deps: SourceDeps,
  input: { readonly sql?: unknown; readonly project?: unknown; readonly location?: unknown },
): Promise<SnapshotAnswer> {
  const sql = input.sql
  if (typeof sql !== "string" || sql.trim() === "") {
    throw sourceError("INPUT_INVALID", "The bigquery.query source read passed no SQL.", 'Pass params: { "sql": "SELECT …" } with a GoogleSQL statement that reads.')
  }
  const project = optionalText(input.project, "project")
  const location = optionalText(input.location, "location")
  const limits = querySourceLimits(deps)
  const settings = settingsOf(deps.options, deps.account)
  if ((project ?? settings.billingProject) === undefined) {
    throw sourceError(
      "INPUT_INVALID",
      `The account ${deps.account} has no billing project, and the read named none.`,
      "Pass params.project, or set billingProject on the account, so the query job has a project to run in.",
    )
  }
  if (!limits.allowUncached && NON_CACHEABLE.test(sql)) {
    throw sourceError(
      "INPUT_INVALID",
      "The query calls a function BigQuery cannot cache, such as CURRENT_DATE, so every read of it bills.",
      "Set querySource.allowUncached: true in the plugin's options if every read billing is intended, or compute the date in the SQL from a cached value.",
    )
  }
  return readTable(deps, {
    sql,
    ...(project !== undefined ? { project } : {}),
    ...(location !== undefined ? { location } : {}),
    maxBytes: limits.maxBytes,
    useCache: true,
    label: "This read's query",
    waitSeconds: SOURCE_SECONDS,
    via: "query_read",
  })
}

/** A text param, or `undefined` when it is absent; anything else is refused before a job is built. */
function optionalText(value: unknown, name: "project" | "location"): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw sourceError("INPUT_INVALID", `The bigquery.query source read's ${name} is not a name.`, `Pass params.${name} as text, or leave it out.`)
  }
  return value
}
