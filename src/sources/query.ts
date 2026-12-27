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
 * The source is **`private: true`**: an app-supplied query can return personal or mixed warehouse data, so a host must
 * treat every answer as personal and obtain the confirmed SQL scope before reading. The plugin still runs every read
 * as the account the host resolved.
 *
 * The answer is the registry's `table`, so a query that returns more than the shape carries is `TOO_LARGE`, never
 * silently cut. The two host-set limits are `querySource.maxBytes` (the cap, 1 GiB by default, never above the
 * account's `maxBytesCeiling`) and `querySource.allowUncached` (whether a query BigQuery cannot serve from its cache,
 * such as one using `CURRENT_DATE`, may run at all: every such read bills).
 */
import { sourceError } from "./errors.js"
import type { SourceDeps } from "./events.js"
import { parseScope } from "./scope.js"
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
 * `query_read`: the app's own SQL, one statement, as the registry's table. `sql`, `project` and `location` are all
 * required and must equal the confirmed scope exactly; the cap and the uncached rule come from the plugin's options.
 */
export async function queryRead(
  deps: SourceDeps,
  input: { readonly sql?: unknown; readonly project?: unknown; readonly location?: unknown; readonly scope?: unknown },
): Promise<SnapshotAnswer> {
  const sql = input.sql
  if (typeof sql !== "string" || sql.trim() === "") {
    throw sourceError("INPUT_INVALID", "The bigquery.query source read passed no SQL.", 'Pass params: { "sql": "SELECT …" } with a GoogleSQL statement that reads.')
  }
  if (sql.length > 1_048_576) {
    throw sourceError("INPUT_INVALID", "The bigquery.query source read's SQL is longer than 1 MiB.", "Send a smaller GoogleSQL statement.")
  }
  const project = requiredText(input.project, "project")
  const location = requiredText(input.location, "location")
  const scope = parseScope(input.scope, {
    source: "bigquery.query",
    keys: [
      { key: "sql", kind: "opaque" },
      { key: "project", kind: "scalar" },
      { key: "location", kind: "scalar" },
    ],
  })
  const outsideScope = () =>
    sourceError(
      "INPUT_INVALID",
      "The bigquery.query read is outside the exact SQL, project and location scope this read was confirmed for.",
      "Read the exact confirmed SQL in its confirmed project and location, or ask the person to confirm the source again with this selection.",
    )
  if (scope === undefined || scope["sql"] !== sql || scope["project"] !== project || scope["location"] !== location) throw outsideScope()
  const limits = querySourceLimits(deps)
  if (!limits.allowUncached && NON_CACHEABLE.test(sql)) {
    throw sourceError(
      "INPUT_INVALID",
      "The query calls a function BigQuery cannot cache, such as CURRENT_DATE, so every read of it bills.",
      "Set querySource.allowUncached: true in the plugin's options if every read billing is intended, or compute the date in the SQL from a cached value.",
    )
  }
  return readTable(deps, {
    sql,
    project,
    location,
    maxBytes: limits.maxBytes,
    useCache: true,
    label: "This read's query",
    waitSeconds: SOURCE_SECONDS,
    via: "query_read",
    verifyLocation: (resolved) => {
      if (resolved !== location) throw outsideScope()
    },
  })
}

/** A required text param; anything missing or unshaped is refused before a job is built. */
function requiredText(value: unknown, name: "project" | "location"): string {
  const limit = name === "project" ? 128 : 64
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw sourceError(
      "INPUT_INVALID",
      `The bigquery.query source read's ${name} is missing or not a name.`,
      `Pass params.${name} as non-empty text of at most ${limit} characters, and confirm the same ${name} in scope.`,
    )
  }
  return value
}
