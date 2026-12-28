/**
 * `bigquery.saved`, the snapshot source (design §10), and the bind-time `saved_list` its `scope.suggest` names.
 *
 * - a read runs the full read path (`prepareRead` + `runRead`) over the query text the person confirmed in the plugin's
 *   `savedQueries` option: dry run, statement type, expansion, fence, policy tags, cap and cost, run, results; it shares
 *   `src/sources/table.ts` with `bigquery.query`, so nothing about either source read is weaker than a query an agent
 *   asks for;
 * - a query whose cost the cap cannot bound, or that has external effects, is refused (`INPUT_INVALID`): sources never
 *   plan and never ask a person mid-read;
 * - a query the cache cannot serve (a non-deterministic function: `CURRENT_*`, `RAND`, `GENERATE_UUID`, `SESSION_USER`)
 *   is refused unless `allowUncached: true`, because every uncached read bills;
 * - the answer is the registry's `table`, and a query that returns more than it can carry is `TOO_LARGE`, never
 *   silently cut;
 * - `saved_list` dry-runs each query with `jobs.query` (`dryRun: true`, free, the bind-time estimate) so the person sees
 *   the SQL and its estimate, not just its name.
 * - the scope's `queries` is an exact non-empty array of configured saved query names; `params.name` names one of
 *   them and is bound in the manifest to the host-verified `bigquery.saved.name` capability. The host checks that
 *   exact name, account, confirmed scope and destination; this module still enforces that the name is in the
 *   confirmed scope and runs that configured saved query's exact SQL.
 */
import { BigQueryError } from "../domain/errors.js"
import { usdFor } from "../guards/cost.js"
import { settingsOf } from "../guards/settings.js"
import { ownValue } from "../own.js"
import { sourceError } from "./errors.js"
import type { SourceDeps } from "./events.js"
import { parseScope } from "./scope.js"
import { cut, DEFAULT_MAX_BYTES, nameOf, readTable, type SnapshotAnswer, SOURCE_SECONDS } from "./table.js"

/**
 * The functions whose value changes per call: a query with one cannot be served from BigQuery's cache.
 */
const NON_CACHEABLE = /\bCURRENT_(?:DATE|DATETIME|TIME|TIMESTAMP)\b|\bRAND\s*\(|\bGENERATE_UUID\s*\(|\bSESSION_USER\b/i

/** The selected saved-query names from a validated scope; every one must exist in the plugin's savedQueries option. */
function selectedQueries(deps: SourceDeps, scope: unknown, allowAbsent: boolean): readonly string[] | undefined {
  const parsed = parseScope(scope, { source: "bigquery.saved", keys: [{ key: "queries", kind: "set" }], allowAbsent })
  if (parsed === undefined) return undefined
  const names = parsed["queries"] as readonly string[]
  for (const name of names) {
    if (ownValue(deps.options.savedQueries, name) === undefined) {
      throw sourceError(
        "INPUT_INVALID",
        `The saved query scope names ${nameOf(name)}, which is not a configured saved query.`,
        "Choose only names saved_list offers, or add the query to the plugin's savedQueries option.",
      )
    }
  }
  return names
}

/**
 * `saved_read`: one saved query, through the read path, as the registry's table. A consumer sends the confirmed scope
 * with the read (contract L2: `{ source, account, scope, params }`); the scope is required, its exact `queries` array
 * must name only configured saved queries, and it must include the requested name before anything runs. The selected
 * saved query's configured SQL is the statement that runs, so the confirmed name keeps the underlying query identity.
 */
export async function savedRead(deps: SourceDeps, name: string, scope?: unknown): Promise<SnapshotAnswer> {
  if (typeof name !== "string" || name.length === 0 || name.length > 64) {
    throw sourceError("INPUT_INVALID", "The saved query name is outside the source's length limit.", "Pass a saved query name of 1 to 64 characters.")
  }
  const selected = selectedQueries(deps, scope, false)!
  if (!selected.includes(name)) {
    throw sourceError("INPUT_INVALID", `The saved query ${nameOf(name)} is outside the queries this read was confirmed for.`, "Read one of the queries the source's scope names, or confirm the source again with this one.")
  }
  const saved = ownValue(deps.options.savedQueries, name)
  if (saved === undefined) {
    throw sourceError(
      "INPUT_INVALID",
      `The plugin's savedQueries option has no query named ${nameOf(name)}.`,
      "Choose one of the names saved_list offers, or add it to the plugin's savedQueries option.",
    )
  }
  if (saved.allowUncached !== true && NON_CACHEABLE.test(saved.sql)) {
    throw sourceError(
      "INPUT_INVALID",
      `The saved query ${nameOf(name)} calls a function BigQuery cannot cache, such as CURRENT_TIMESTAMP, so every read bills.`,
      "Set allowUncached: true on the saved query if that is intended, or remove the function.",
    )
  }
  return readTable(deps, {
    sql: saved.sql,
    ...(saved.project !== undefined ? { project: saved.project } : {}),
    ...(saved.location !== undefined ? { location: saved.location } : {}),
    maxBytes: saved.maxBytes ?? DEFAULT_MAX_BYTES,
    useCache: true,
    label: `The saved query ${nameOf(name)}`,
    waitSeconds: SOURCE_SECONDS,
    via: "saved_read",
  })
}

/** A price estimate as a person reads it; never rounds a tiny positive estimate to a zero placeholder. */
const formatUsd = (value: number) => {
  if (value === 0) return "$0";
  if (value < 0.0001) return `$${Number(value.toPrecision(2))}`;
  return `$${value.toFixed(value < 0.01 ? 4 : 2)}`;
};

/** One option `saved_list` offers: the name, and the query it runs. */
export interface SavedOption {
  readonly id: string
  readonly label: string
}

/** What `saved_list` answers: the contract's `options`, each with its SQL and free estimate in the label. */
export interface SavedListAnswer {
  readonly options: readonly SavedOption[];
}

/** The bind-time suggestion: each saved query with its SQL and a free `jobs.query` dry run's estimate. */
export async function savedList(deps: SourceDeps, scope?: unknown): Promise<SavedListAnswer> {
  const settings = settingsOf(deps.options, deps.account);
  const selected = selectedQueries(deps, scope, true);
  const entries = Object.entries(deps.options.savedQueries).filter(([name]) => selected === undefined || selected.includes(name));
  const options: SavedOption[] = [];
  for (const [name, saved] of entries.slice(0, 64)) {
    const project = saved.project ?? settings.billingProject;
    let estimate: { readonly statementType?: string; readonly totalBytesProcessed?: number } | undefined;
    if (project !== undefined) {
      try {
        estimate = await deps.ports.bigquery.estimate(
          {
            account: deps.account,
            project,
            sql: saved.sql,
            ...(saved.location !== undefined ? { location: saved.location } : settings.location !== undefined ? { location: settings.location } : {}),
          },
          deps.signal,
        );
      } catch (error) {
        // A query with a syntax error is still listed, so the person can see and fix it: the estimate is omitted.
        if (!(error instanceof BigQueryError)) throw error;
      }
    }
    const bytes = estimate?.totalBytesProcessed;
    const cost = bytes !== undefined ? ` - estimate ${formatUsd(usdFor(bytes, deps.options))} (list price)` : "";
    options.push({ id: name, label: cut(`${name}: ${saved.sql.replace(/\s+/g, " ") || "(no SQL)"}${cost}`, 190) });
  }
  return { options };
}
