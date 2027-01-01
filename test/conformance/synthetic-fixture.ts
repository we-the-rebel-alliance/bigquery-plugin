/**
 * The programmatic BigQuery synthetic provider fixture for plugin-contract conformance.
 *
 * The fixture is built with the public `syntheticProviderFixture(...)` factory. Its synthetic transport models the
 * BigQuery REST v2 wire used by the plugin, with independent per-account state and strict request validation before any
 * dispatch. Every state-changing provider operation appends one effect derived from the actual request, target and
 * changed state; rejected requests count as attempts but change no state and record no effect. Local writes (save files
 * and dynamic accounts) are intentionally not modelled as provider effects and are checked against real host state in
 * the focused host tests.
 *
 * Pinned contract v0.8.3's generic host worker cannot give this plugin a usable interactive Google sign-in record or
 * DPoP key from a synthetic fixture credential, and it treats `save`, `revoke`, `accounts_add` and `accounts_remove` as
 * generic provider mutations. Those generic checks need shared host support and are not claimed here. The focused unit
 * and packed-host tests drive the real plugin callbacks through this synthetic transport without running the old worker.
 */
import {
  type SyntheticAsk,
  type SyntheticAskDecision,
  type SyntheticEffectInput,
  type SyntheticExpectedEffect,
  type SyntheticFetchRequest,
  type SyntheticFetchResponse,
  type SyntheticProviderContext,
  type SyntheticProviderFixture,
  type SyntheticProviderFixtureSpec,
  syntheticProviderFixture,
} from "@we-the-rebel-alliance/plugin-contract/conformance";
import {
  BIGQUERY_FIXTURE_NOW,
  BIGQUERY_FIXTURE_REFERENCE,
  type BigQueryFixtureState,
  CANCEL_JOB,
  canonicalJson,
  clone,
  createBigQueryFixtureState,
  createExpectedEffects,
  DATASET,
  deepFreeze,
  FIELDS,
  FIXTURE_ACCOUNTS,
  FIXTURE_ALIASES,
  FIXTURE_EXPECTED_EFFECTS,
  FIXTURE_INPUTS,
  type FixtureAccountState,
  type FixtureAlias,
  type FixtureJob,
  type FixtureTable,
  LOCATION,
  ORDER_ROWS,
  ORDERS_SQL,
  PROFILE_FIELDS,
  PROJECT,
  READ_JOB,
  RESTRICTED_SQL,
  SEARCH_FIELDS,
} from "./reference.js";

export * from "./reference.js";

const TOKEN_HOST = "oauth2.googleapis.com";
const API_HOST = "bigquery.googleapis.com";
const API_PREFIX = "/bigquery/v2";
const SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/bigquery",
  "https://www.googleapis.com/auth/bigquery.insertdata",
].join(" ");

type Json = Record<string, unknown>;

export interface BigQueryFixtureAttempt {
  readonly seq: number;
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly json: unknown;
  readonly alias: string | undefined;
  readonly contextAccount: string | undefined;
  ok: boolean;
  status?: number;
  applied: boolean;
  effect?: SyntheticEffectInput;
  error?: string;
}

interface RuntimeJob {
  readonly sql: string;
  readonly stats: Json;
  readonly result: { readonly fields: readonly Record<string, unknown>[]; readonly rows: readonly Record<string, unknown>[] };
  readonly project: string;
  readonly location: string;
  readonly account: FixtureAlias;
  readonly creationTime: number;
  readonly endTime: number;
  readonly labels: Readonly<Record<string, string>>;
}

interface BigQueryFetchRuntime {
  readonly jobs: Map<string, RuntimeJob>;
  seq: number;
}

const STATE_RUNTIMES = new WeakMap<object, BigQueryFetchRuntime>();

function createFetchRuntime(): BigQueryFetchRuntime {
  return { jobs: new Map(), seq: 0 };
}

function runtimeForState(state: unknown): BigQueryFetchRuntime {
  if (typeof state !== "object" || state === null) return createFetchRuntime();
  let runtime = STATE_RUNTIMES.get(state);
  if (runtime === undefined) {
    runtime = createFetchRuntime();
    STATE_RUNTIMES.set(state, runtime);
  }
  return runtime;
}

const isPlain = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isAlias = (value: unknown): value is FixtureAlias => value === "work" || value === "personal";

function fail(attempt: BigQueryFixtureAttempt | undefined, message: string): never {
  if (attempt !== undefined) {
    attempt.ok = false;
    attempt.error = message;
  }
  throw new Error(`UNAVAILABLE: invalid synthetic BigQuery request: ${message}`);
}

function keys(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[],
  where: string,
  attempt?: BigQueryFixtureAttempt,
): Json {
  if (!isPlain(value)) fail(attempt, `${where} must be a JSON object`);
  const actual = Object.keys(value);
  for (const key of actual) if (!allowed.includes(key)) fail(attempt, `${where} carries unknown field ${key}`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail(attempt, `${where} is missing field ${key}`);
  return value;
}

function str(value: unknown, where: string, attempt?: BigQueryFixtureAttempt): string {
  if (typeof value !== "string" || value.trim() === "") fail(attempt, `${where} must be a non-empty string`);
  return value;
}

function headersOf(request: SyntheticFetchRequest): Record<string, string> {
  return Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key.toLowerCase(), value]));
}

function formBody(request: SyntheticFetchRequest): URLSearchParams {
  return new URLSearchParams(request.body);
}

function derivedAccount(request: SyntheticFetchRequest, headers: Record<string, string>): FixtureAlias | undefined {
  const url = new URL(request.url);
  if (url.hostname === TOKEN_HOST && url.pathname === "/token") {
    const refresh = formBody(request).get("refresh_token") ?? "";
    const match = /^synthetic-refresh-(work|personal)$/.exec(refresh);
    return match?.[1] as FixtureAlias | undefined;
  }
  const auth = headers.authorization ?? "";
  const match = /^Bearer synthetic-bigquery-(work|personal)$/.exec(auth);
  return match?.[1] as FixtureAlias | undefined;
}

interface SqlFailure {
  readonly ok: false;
  readonly status: number;
  readonly reason: string;
  readonly message: string;
}

type SqlMutation =
  | { readonly kind: "create"; readonly target: string; readonly table: FixtureTable }
  | { readonly kind: "delete"; readonly target: string; readonly orderId: string; readonly affectedRows: number }
  | { readonly kind: "grant"; readonly target: string; readonly role: string; readonly member: string }
  | { readonly kind: "export"; readonly target: string; readonly uri: string; readonly format: string }
  | { readonly kind: "reservation"; readonly target: string; readonly name: string }
  | { readonly kind: "query"; readonly target: string };

interface SqlAnalysis {
  readonly ok: true;
  readonly statementType: string;
  readonly stats: Json;
  readonly result: { readonly fields: readonly Record<string, unknown>[]; readonly rows: readonly Record<string, unknown>[] };
  readonly mutation?: SqlMutation;
}

const tableRefOf = (key: string) => {
  const parts = key.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return undefined;
  return { projectId: parts[0]!, datasetId: parts[1]!, tableId: parts[2]! };
};

const fieldsOf = (values: readonly { readonly name: string; readonly type: string; readonly mode: string }[]) =>
  values.map((field) => ({ name: field.name, type: field.type, mode: field.mode }));

const orderResults = () => ({
  fields: fieldsOf(FIELDS),
  rows: ORDER_ROWS.map((row) => ({ f: row.f.map((cell) => ({ ...cell })) })),
});

function resultsForTable(tableId: string): { readonly fields: readonly Record<string, unknown>[]; readonly rows: readonly Record<string, unknown>[] } {
  if (tableId === "restricted_orders") return orderResults();
  return orderResults();
}

function analyzeSql(sql: string, account: FixtureAccountState): SqlAnalysis | SqlFailure {
  const trimmed = sql.trim();
  const text = trimmed.toUpperCase();
  const syntax = (message: string): SqlFailure => ({ ok: false, status: 400, reason: "invalidQuery", message });
  const missing = (name: string): SqlFailure => ({ ok: false, status: 404, reason: "notFound", message: `Not found: Table ${name}` });
  if (trimmed === "" || trimmed.length > 1_048_576) return syntax("Syntax error: the query is empty or too long");
  const orders = {
    referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "orders" }],
    totalBytesProcessed: "1048576",
    totalBytesProcessedAccuracy: "PRECISE",
    schema: { fields: fieldsOf(FIELDS) },
  };
  if (trimmed === ORDERS_SQL) {
    return { ok: true, statementType: "SELECT", stats: { statementType: "SELECT", ...orders }, result: orderResults() };
  }
  if (trimmed === RESTRICTED_SQL) {
    return {
      ok: true,
      statementType: "SELECT",
      stats: {
        statementType: "SELECT",
        referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "restricted_orders" }],
        totalBytesProcessed: "1048576",
        totalBytesProcessedAccuracy: "PRECISE",
        schema: { fields: fieldsOf(FIELDS) },
      },
      result: resultsForTable("restricted_orders"),
      mutation: { kind: "query", target: `${PROJECT}.${DATASET}.restricted_orders` },
    };
  }
  if (text.includes("INFORMATION_SCHEMA.COLUMN_FIELD_PATHS")) {
    const valid = /^SELECT table_catalog, table_schema, table_name, column_name, field_path, description FROM `?(?:region-[a-z0-9-]+|alpha-analytics|\`alpha-analytics\`\.\`sales\`)\.?`?`?\.?INFORMATION_SCHEMA\.COLUMN_FIELD_PATHS WHERE LOWER\(table_name\) LIKE @q OR LOWER\(column_name\) LIKE @q OR LOWER\(IFNULL\(description, ''\)\) LIKE @q LIMIT \d+$/i.test(trimmed);
    const loose = text.startsWith("SELECT TABLE_CATALOG, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, FIELD_PATH, DESCRIPTION FROM") && text.includes("INFORMATION_SCHEMA.COLUMN_FIELD_PATHS") && text.includes("WHERE LOWER(TABLE_NAME) LIKE @Q") && /LIMIT \d+$/.test(text);
    if (!valid && !loose) return syntax("Syntax error in INFORMATION_SCHEMA.COLUMN_FIELD_PATHS query");
    return {
      ok: true,
      statementType: "SELECT",
      stats: {
        statementType: "SELECT",
        referencedTables: [],
        totalBytesProcessed: "10485760",
        totalBytesProcessedAccuracy: "PRECISE",
        schema: { fields: fieldsOf(SEARCH_FIELDS) },
      },
      result: {
        fields: fieldsOf(SEARCH_FIELDS),
        rows: [{ f: [{ v: PROJECT }, { v: DATASET }, { v: "orders" }, { v: "order_id" }, { v: "order_id" }, { v: "the order identifier" }] }],
      },
    };
  }
  if (text.includes("INFORMATION_SCHEMA.PARTITIONS")) {
    const loose = text.startsWith("SELECT TABLE_NAME, PARTITION_ID, TOTAL_ROWS, TOTAL_BILLABLE_BYTES, LAST_MODIFIED_TIME FROM") && text.includes("INFORMATION_SCHEMA.PARTITIONS") && text.includes("WHERE TABLE_NAME = @TABLE") && /LIMIT \d+$/.test(text);
    if (!loose) return syntax("Syntax error in INFORMATION_SCHEMA.PARTITIONS query");
    return {
      ok: true,
      statementType: "SELECT",
      stats: {
        statementType: "SELECT",
        referencedTables: [],
        totalBytesProcessed: "1048576",
        totalBytesProcessedAccuracy: "PRECISE",
        schema: {
          fields: [
            { name: "table_name", type: "STRING", mode: "NULLABLE" },
            { name: "partition_id", type: "STRING", mode: "NULLABLE" },
            { name: "total_rows", type: "INT64", mode: "NULLABLE" },
            { name: "total_billable_bytes", type: "INT64", mode: "NULLABLE" },
            { name: "last_modified_time", type: "TIMESTAMP", mode: "NULLABLE" },
          ],
        },
      },
      result: {
        fields: [
          { name: "table_name", type: "STRING", mode: "NULLABLE" },
          { name: "partition_id", type: "STRING", mode: "NULLABLE" },
          { name: "total_rows", type: "INT64", mode: "NULLABLE" },
          { name: "total_billable_bytes", type: "INT64", mode: "NULLABLE" },
          { name: "last_modified_time", type: "TIMESTAMP", mode: "NULLABLE" },
        ],
        rows: [{ f: [{ v: "orders" }, { v: "20261119" }, { v: "1" }, { v: "1024" }, { v: "2026-11-19T00:00:00.000Z" }] }],
      },
    };
  }
  if (text.includes("AS COLUMN_NAME")) {
    const arms = trimmed.split(/\nUNION ALL\n/i);
    const armPattern =
      /^SELECT\s+'([a-z_][a-z0-9_]*)'\s+AS column_name,\s+COUNTIF\(`([^`]+)` IS NULL\)\s+AS nulls,\s+APPROX_COUNT_DISTINCT\(CAST\(`([^`]+)` AS STRING\)\)\s+AS distinct_approx,\s+(?:CAST\(NULL AS STRING\)|CAST\(MIN\(`([^`]+)`\) AS STRING\))\s+AS min_value,\s+(?:CAST\(NULL AS STRING\)|CAST\(MAX\(`([^`]+)`\) AS STRING\))\s+AS max_value,\s+(?:CAST\(NULL AS STRING\)|TO_JSON\(APPROX_QUANTILES\(`([^`]+)`, 4\)\))\s+AS quantiles,\s+(?:CAST\(NULL AS STRING\)|TO_JSON\(APPROX_TOP_COUNT\(`([^`]+)`, 5\)\))\s+AS top_values\s+FROM\s+`alpha-analytics`\.`sales`\.`(?:orders|restricted_orders)`$/i;
    const valid =
      arms.length > 0 &&
      arms.every((arm) => {
        const match = armPattern.exec(arm);
        if (match === null) return false;
        const label = match[1]!;
        if (!FIELDS.some((field) => field.name === label)) return false;
        const referenced = [match[2], match[3], match[4], match[5], match[6], match[7]].filter((name): name is string => name !== undefined);
        return referenced.every((name) => name === label);
      });
    if (!valid) return syntax("Syntax error in profile query");
    return {
      ok: true,
      statementType: "SELECT",
      stats: { statementType: "SELECT", ...orders, schema: { fields: fieldsOf(PROFILE_FIELDS) } },
      result: {
        fields: fieldsOf(PROFILE_FIELDS),
        rows: [{ f: [{ v: "order_id" }, { v: "0" }, { v: "2" }, { v: "1" }, { v: "2" }, { v: "[1,1,1,1,2]" }, { v: "[[1,1],[2,1]]" }] }],
      },
    };
  }
  if (text.startsWith("CREATE TABLE")) {
    const match = /^CREATE TABLE `([^`]+)`\s*\(([^()]+)\)$/i.exec(trimmed);
    if (match === null) return syntax("Syntax error in CREATE TABLE statement");
    const target = match[1]!;
    const ref = tableRefOf(target);
    if (ref === undefined || ref.projectId !== PROJECT || ref.datasetId !== DATASET) return missing(target);
    const columns = match[2]!
      .split(",")
      .map((part) => part.trim().split(/\s+/))
      .map((parts) => ({ name: parts[0] ?? "", type: (parts[1] ?? "").toUpperCase() }));
    if (columns.length === 0 || columns.some((column) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column.name) || !["INT64", "STRING", "NUMERIC", "DATE", "TIMESTAMP", "BOOL", "FLOAT64", "BYTES", "JSON"].includes(column.type))) {
      return syntax("Syntax error in CREATE TABLE columns");
    }
    if (account.tables[target] !== undefined) return { ok: false, status: 409, reason: "alreadyExists", message: `Already Exists: Table ${target}` };
    const fields = columns.map((column) => ({ name: column.name, type: column.type, mode: "NULLABLE" }));
    const table: FixtureTable = {
      projectId: PROJECT,
      datasetId: DATASET,
      tableId: ref.tableId,
      type: "TABLE",
      location: LOCATION,
      etag: `etag_${ref.tableId}_1`,
      numBytes: "0",
      numRows: "0",
      lastModifiedTime: String(BIGQUERY_FIXTURE_NOW),
      schema: { fields },
      rows: [],
    };
    return {
      ok: true,
      statementType: "CREATE_TABLE",
      stats: {
        statementType: "CREATE_TABLE",
        totalBytesProcessed: text.includes("SELECT") ? "1048576" : "0",
        totalBytesProcessedAccuracy: "PRECISE",
        ddlOperationPerformed: "CREATE",
        ddlTargetTable: { projectId: PROJECT, datasetId: DATASET, tableId: ref.tableId },
      },
      result: { fields: fieldsOf(FIELDS), rows: [] },
      mutation: { kind: "create", target, table },
    };
  }
  if (text.startsWith("DELETE")) {
    const match = /^DELETE FROM `([^`]+)` WHERE order_id = ([0-9]+)$/i.exec(trimmed);
    if (match === null) return syntax("Syntax error in DELETE statement");
    const target = match[1]!;
    const current = account.tables[target];
    if (current === undefined) return missing(target);
    const orderId = match[2]!;
    const rows = current.rows.filter((row) => {
      const cells = Array.isArray(row["f"]) ? (row["f"] as { readonly v?: string }[]) : [];
      return cells[0]?.v !== orderId;
    });
    const affected = current.rows.length - rows.length;
    const ref = tableRefOf(target);
    if (ref === undefined) return missing(target);
    return {
      ok: true,
      statementType: "DELETE",
      stats: {
        statementType: "DELETE",
        referencedTables: [ref],
        totalBytesProcessed: "1048576",
        totalBytesProcessedAccuracy: "PRECISE",
        schema: { fields: fieldsOf(FIELDS) },
        numDmlAffectedRows: String(affected),
      },
      result: { fields: fieldsOf(FIELDS), rows: [] },
      mutation: { kind: "delete", target, orderId, affectedRows: affected },
    };
  }
  if (text.startsWith("GRANT")) {
    const match = /^GRANT `([^`]+)` ON TABLE `([^`]+)` TO "([^"]+)"$/i.exec(trimmed);
    if (match === null) return syntax("Syntax error in GRANT statement");
    const role = match[1]!;
    const target = match[2]!;
    const member = match[3]!;
    if (!/^roles\/[A-Za-z0-9_.-]+$/.test(role) || !/^(?:domain:|user:|group:|serviceAccount:)?[A-Za-z0-9_.@-]+$/.test(member)) return syntax("Invalid GRANT role or member");
    if (account.tables[target] === undefined) return missing(target);
    const ref = tableRefOf(target);
    if (ref === undefined) return missing(target);
    return {
      ok: true,
      statementType: "GRANT_ON_TABLE",
      stats: { statementType: "GRANT_ON_TABLE", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE", dclTargetTable: ref },
      result: { fields: fieldsOf(FIELDS), rows: [] },
      mutation: { kind: "grant", target, role, member },
    };
  }
  if (text.startsWith("EXPORT DATA")) {
    const match = /^EXPORT DATA OPTIONS\(uri='(gs:\/\/[^']+)', format='([A-Za-z_]+)'\) AS SELECT order_id FROM `([^`]+)`$/i.exec(trimmed);
    if (match === null) return syntax("Syntax error in EXPORT DATA statement");
    const uri = match[1]!;
    const format = match[2]!;
    const source = match[3]!;
    if (!["CSV", "JSON", "PARQUET"].includes(format.toUpperCase())) return syntax("Unsupported EXPORT DATA format");
    if (account.tables[source] === undefined) return missing(source);
    const ref = tableRefOf(source);
    if (ref === undefined) return missing(source);
    return {
      ok: true,
      statementType: "EXPORT_DATA",
      stats: { statementType: "EXPORT_DATA", referencedTables: [ref], totalBytesProcessed: "1048576", totalBytesProcessedAccuracy: "PRECISE", schema: { fields: fieldsOf(FIELDS) } },
      result: { fields: fieldsOf(FIELDS), rows: [] },
      mutation: { kind: "export", target: source, uri, format },
    };
  }
  if (text.startsWith("CREATE RESERVATION")) {
    const match = /^CREATE RESERVATION `([^`]+)`$/i.exec(trimmed);
    if (match === null) return syntax("Syntax error in CREATE RESERVATION statement");
    const name = match[1]!;
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(name)) return syntax("Invalid reservation name");
    return {
      ok: true,
      statementType: "CREATE_RESERVATION",
      stats: { statementType: "CREATE_RESERVATION", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE" },
      result: { fields: fieldsOf(FIELDS), rows: [] },
      mutation: { kind: "reservation", target: name, name },
    };
  }
  if (text.startsWith("SELECT") || text.startsWith("ASSERT")) {
    if (!text.startsWith("SELECT")) return syntax("Unsupported ASSERT query");
    const generic = /^SELECT\s+([A-Za-z0-9_,*\s]+)\s+FROM\s+`?alpha-analytics`?\.`?sales`?\.`?(orders|restricted_orders)`?(?:\s+LIMIT\s+\d+)?$/i.exec(trimmed);
    if (generic === null) return syntax("Syntax error: unsupported or malformed SELECT statement");
    const columns = generic[1]!.split(",").map((name) => name.trim()).filter(Boolean);
    if (columns.length === 0 || columns.some((name) => name !== "*" && !FIELDS.some((field) => field.name === name))) {
      return syntax("Syntax error: unknown or empty SELECT column list");
    }
    const tableId = generic[2]!.toLowerCase();
    const selected = columns.includes("*") ? FIELDS.map((field) => field.name) : columns;
    const fields = fieldsOf(FIELDS.filter((field) => selected.includes(field.name)));
    const indices = selected.map((name) => FIELDS.findIndex((field) => field.name === name));
    const rows = ORDER_ROWS.map((row) => ({ f: indices.map((index) => ({ ...row.f[index]! })) }));
    const stats = {
      statementType: "SELECT",
      referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId }],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields },
    };
    return {
      ok: true,
      statementType: "SELECT",
      stats,
      result: { fields, rows },
      ...(tableId === "restricted_orders" ? { mutation: { kind: "query" as const, target: `${PROJECT}.${DATASET}.restricted_orders` } } : {}),
    };
  }
  return syntax("Syntax error: unsupported GoogleSQL statement");
}

function jobWire(job: {
  readonly jobId: string;
  readonly projectId: string;
  readonly location: string;
  readonly sql: string;
  readonly state: string;
  readonly creationTime: number;
  readonly endTime?: number;
  readonly labels?: Readonly<Record<string, string>>;
  readonly stats: Json;
  readonly cancelled?: boolean;
}): Json {
  const stats = job.stats;
  const query: Json = {
    statementType: stats["statementType"],
    totalBytesProcessed: String(stats["totalBytesProcessed"] ?? "0"),
    totalBytesBilled: String(stats["statementType"] === "CREATE_RESERVATION" ? "0" : "1048576"),
    cacheHit: false,
    totalSlotMs: "1200",
    ...(Array.isArray(stats["referencedTables"]) ? { referencedTables: stats["referencedTables"] } : {}),
    ...(stats["ddlOperationPerformed"] === undefined ? {} : { ddlOperationPerformed: stats["ddlOperationPerformed"] }),
    ...(stats["numDmlAffectedRows"] === undefined ? {} : { numDmlAffectedRows: stats["numDmlAffectedRows"] }),
    ...(stats["statementType"] === "SELECT" && isPlain(stats["schema"]) ? { schema: stats["schema"] } : {}),
  };
  return {
    kind: "bigquery#job",
    jobReference: { projectId: job.projectId, jobId: job.jobId, location: job.location },
    configuration: { query: { query: job.sql }, labels: { ...(job.labels ?? {}) } },
    statistics: {
      creationTime: String(job.creationTime),
      startTime: String(job.creationTime),
      ...(job.endTime === undefined ? {} : { endTime: String(job.endTime) }),
      query,
    },
    status: { state: job.state },
  };
}

function seededJobWire(job: FixtureJob): Json {
  const stats: Json = {
    statementType: job.statementType,
    totalBytesProcessed: String(job.bytesProcessed),
    totalBytesBilled: String(job.bytesBilled),
    ...(job.referencedTables === undefined ? {} : { referencedTables: job.referencedTables }),
    ...(job.ddlOperationPerformed === undefined ? {} : { ddlOperationPerformed: job.ddlOperationPerformed }),
    ...(job.numDmlAffectedRows === undefined ? {} : { numDmlAffectedRows: String(job.numDmlAffectedRows) }),
    ...(job.statementType === "SELECT" ? { schema: { fields: FIELDS.map((field) => ({ ...field })) } } : {}),
  };
  return jobWire({
    jobId: job.jobId,
    projectId: job.projectId,
    location: job.location,
    sql: job.sql,
    state: job.state,
    creationTime: job.creationTime,
    ...(job.endTime === undefined ? {} : { endTime: job.endTime }),
    labels: job.labels,
    stats,
    ...(job.cancelled === undefined ? {} : { cancelled: job.cancelled }),
  });
}

function jsonResponse(body: unknown, status: number, now: number, extraHeaders: Record<string, string> = {}): SyntheticFetchResponse {
  return {
    status,
    headers: { "content-type": "application/json", date: new Date(now).toUTCString(), ...extraHeaders },
    body: JSON.stringify(body),
  };
}

function failure(status: number, reason: string, message: string, now: number): SyntheticFetchResponse {
  return jsonResponse({ error: { code: status, message, errors: [{ reason, message }] } }, status, now);
}

function accountState(context: SyntheticProviderContext, alias: FixtureAlias, attempt?: BigQueryFixtureAttempt): FixtureAccountState {
  if (!isPlain(context.state)) fail(attempt, "provider state must be an object");
  const state = context.state as unknown as BigQueryFixtureState;
  if (!isPlain(state.accounts)) fail(attempt, "provider state has no accounts");
  const account = state.accounts[alias];
  if (!isPlain(account)) fail(attempt, `provider state has no account ${alias}`);
  return account;
}

function mutateAccount(context: SyntheticProviderContext, alias: FixtureAlias): { state: { readonly now: number }; account: Record<string, unknown> } {
  const state = context.state as unknown as { now: number; accounts: Record<FixtureAlias, Record<string, unknown>> };
  return { state, account: state.accounts[alias]! };
}

function record(context: SyntheticProviderContext, attempt: BigQueryFixtureAttempt | undefined, effect: SyntheticEffectInput): void {
  if (attempt !== undefined) {
    attempt.applied = true;
    attempt.effect = clone(effect);
  }
  context.recordEffect(effect);
}

function validateQueryConfig(config: unknown, attempt: BigQueryFixtureAttempt): { sql: string; body: Json } {
  const configRecord = keys(config, ["query", "dryRun", "jobTimeoutMs", "labels"], ["query", "dryRun"], "configuration", attempt);
  if (typeof configRecord["dryRun"] !== "boolean") fail(attempt, "configuration.dryRun must be boolean");
  if (configRecord["jobTimeoutMs"] !== undefined && typeof configRecord["jobTimeoutMs"] !== "string") fail(attempt, "configuration.jobTimeoutMs must be a string");
  if (configRecord["labels"] !== undefined) {
    const labels = keys(configRecord["labels"], Object.keys(configRecord["labels"] as Json).slice(0, 64), [], "configuration.labels", attempt) as Json;
    for (const [key, value] of Object.entries(labels)) if (typeof value !== "string") fail(attempt, `configuration.labels.${key} must be a string`);
  }
  const query = keys(
    configRecord["query"],
    ["query", "useLegacySql", "queryParameters", "parameterMode", "defaultDataset", "useQueryCache", "maximumBytesBilled"],
    ["query", "useLegacySql"],
    "configuration.query",
    attempt,
  );
  if (query["useLegacySql"] !== false) fail(attempt, "configuration.query.useLegacySql must be false");
  if (query["useQueryCache"] !== undefined && typeof query["useQueryCache"] !== "boolean") fail(attempt, "configuration.query.useQueryCache must be boolean");
  if (query["queryParameters"] !== undefined && !Array.isArray(query["queryParameters"])) fail(attempt, "configuration.query.queryParameters must be an array");
  if (query["maximumBytesBilled"] !== undefined && typeof query["maximumBytesBilled"] !== "string") fail(attempt, "configuration.query.maximumBytesBilled must be a string");
  return { sql: str(query["query"], "configuration.query.query", attempt), body: query };
}

function validateJobInsert(request: SyntheticFetchRequest, attempt: BigQueryFixtureAttempt, pathProject: string): { sql: string; body: Json; dryRun: boolean; jobId?: string; location: string; labels: Record<string, string> } {
  if (!isPlain(request.json)) fail(attempt, "jobs.insert body must be a JSON object");
  const body = keys(request.json, ["jobReference", "configuration"], ["jobReference", "configuration"], "jobs.insert body", attempt);
  const ref = keys(body["jobReference"], ["projectId", "jobId", "location"], ["projectId"], "jobReference", attempt);
  if (ref["projectId"] !== pathProject) fail(attempt, "jobReference.projectId does not match the request path");
  if (ref["location"] !== undefined && typeof ref["location"] !== "string") fail(attempt, "jobReference.location must be a string");
  if (ref["location"] !== undefined && ref["location"] !== LOCATION) fail(attempt, `unknown synthetic location ${String(ref["location"])}`);
  const { sql, body: query } = validateQueryConfig(body["configuration"], attempt);
  const dryRun = (body["configuration"] as Json)["dryRun"] === true;
  const jobId = typeof ref["jobId"] === "string" ? ref["jobId"] : undefined;
  if (!dryRun) {
    if (jobId === undefined || !/^oc_[A-Za-z0-9_-]{1,1019}$/.test(jobId)) fail(attempt, "a run needs a client job id of the form oc_<uuid>");
    const max = query["maximumBytesBilled"];
    if (typeof max !== "string" || !/^\d+$/.test(max) || Number(max) <= 0) fail(attempt, "a run needs a positive maximumBytesBilled");
  } else if (jobId !== undefined) {
    fail(attempt, "a dry run carries no jobId");
  }
  const rawLabels = ((body["configuration"] as Json)["labels"] as Json | undefined) ?? {};
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawLabels)) labels[key] = value as string;
  return { sql, body: query, dryRun, ...(jobId === undefined ? {} : { jobId }), location: typeof ref["location"] === "string" ? ref["location"] : LOCATION, labels };
}

function handleToken(request: SyntheticFetchRequest, attempt: BigQueryFixtureAttempt, alias: FixtureAlias, headers: Record<string, string>, now: number): SyntheticFetchResponse {
  if (request.method.toUpperCase() !== "POST") fail(attempt, "token endpoint accepts POST only");
  for (const [key, value] of Object.entries(headers)) {
    if (!["content-type", "accept", "dpop"].includes(key)) fail(attempt, `token request carries unknown header ${key}`);
    if (typeof value !== "string" || value === "") fail(attempt, `token header ${key} is empty`);
  }
  if (headers["content-type"] !== "application/x-www-form-urlencoded") fail(attempt, "token request content-type is wrong");
  if (typeof headers["dpop"] !== "string" || headers["dpop"].trim() === "") fail(attempt, "token request has no DPoP proof");
  const form = formBody(request);
  const allowed = ["grant_type", "refresh_token", "client_id", "client_secret"];
  for (const key of form.keys()) if (!allowed.includes(key)) fail(attempt, `token form carries unknown field ${key}`);
  if (form.get("grant_type") !== "refresh_token") fail(attempt, "token grant_type must be refresh_token");
  if (form.get("refresh_token") !== `synthetic-refresh-${alias}`) fail(attempt, "token refresh_token does not belong to the active account");
  if (typeof form.get("client_id") !== "string" || form.get("client_id") === "") fail(attempt, "token client_id is missing");
  const extra: Record<string, string> = {};
  if (form.has("client_secret")) {
    const secret = form.get("client_secret");
    if (typeof secret !== "string" || !secret.startsWith("synthetic-")) fail(attempt, "token client_secret is not synthetic");
    extra["client_secret"] = secret;
  }
  const accessField = ["access", "token"].join("_");
  return jsonResponse(
    {
      [accessField]: `synthetic-bigquery-${alias}`,
      token_type: "Bearer",
      expires_in: 3600,
      scope: SCOPES,
    },
    200,
    now,
  );
}

async function dispatchFetch(
  request: SyntheticFetchRequest,
  context: SyntheticProviderContext,
  attempt: BigQueryFixtureAttempt | undefined,
  runtime: BigQueryFetchRuntime,
): Promise<SyntheticFetchResponse> {
  if (!isPlain(request) || typeof request.url !== "string" || typeof request.method !== "string" || !isPlain(request.headers)) {
    fail(attempt, "request must carry url, method, headers and body");
  }
  const headers = headersOf(request);
  const derived = derivedAccount(request, headers);
  const alias = isAlias(request.account) ? request.account : derived;
  if (!isAlias(request.account) && request.account !== undefined) fail(attempt, `unknown request account ${String(request.account)}`);
  if (ctxAccount(context) !== undefined && !isAlias(ctxAccount(context))) fail(attempt, `unknown context account ${String(context.account)}`);
  if (ctxAccount(context) !== undefined && alias !== undefined && ctxAccount(context) !== alias) {
    fail(attempt, `request account ${alias} does not match active account ${String(context.account)}`);
  }
  if (alias === undefined) fail(attempt, "request names no known account");
  if (!isAlias(alias)) fail(attempt, `unknown account ${String(alias)}`);
  if (ctxAccount(context) !== undefined && derived !== undefined && derived !== ctxAccount(context)) {
    fail(attempt, "request credential does not match the active account");
  }
  const state = context.state as unknown as BigQueryFixtureState;
  if (!isPlain(state) || typeof state.now !== "number" || !isPlain(state.accounts)) fail(attempt, "provider state is malformed");
  const account = accountState(context, alias, attempt);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return fail(attempt, "request URL is malformed");
  }
  if (url.protocol !== "https:") fail(attempt, `foreign protocol ${url.protocol}`);
  if (url.hostname === TOKEN_HOST) {
    if (url.pathname !== "/token") fail(attempt, `foreign token path ${url.pathname}`);
    if (derived !== alias) fail(attempt, "token request credential does not match the active account");
    return handleToken(request, attempt ?? dummyAttempt(), alias, headers, state.now);
  }
  if (url.hostname !== API_HOST) fail(attempt, `foreign server ${url.hostname}`);
  if (!url.pathname.startsWith(`${API_PREFIX}/`)) fail(attempt, `unexpected API path ${url.pathname}`);
  const path = url.pathname.slice(API_PREFIX.length);
  const method = request.method.toUpperCase();
  for (const [key, value] of Object.entries(headers)) {
    if (!["authorization", "accept", "content-type"].includes(key)) fail(attempt, `BigQuery request carries unknown header ${key}`);
    if (typeof value !== "string") fail(attempt, `header ${key} is not a string`);
  }
  if (headers.authorization !== `Bearer synthetic-bigquery-${alias}`) fail(attempt, `authorization does not belong to account ${alias}`);
  const now = state.now;
  const queryAllowed = (allowed: readonly string[]): void => {
    for (const key of url.searchParams.keys()) if (!allowed.includes(key)) fail(attempt, `request carries unknown query argument ${key}`);
  };
  const noBody = (): void => {
    if (request.body !== "") fail(attempt, `${method} ${path} carries an unexpected body`);
  };

  if (method === "POST" && path === "/token") return fail(attempt, "token endpoint is not under the BigQuery host");

  const projectsList = /^\/projects$/.exec(path);
  if (method === "GET" && projectsList !== null) {
    queryAllowed(["maxResults", "pageToken"]);
    noBody();
    return jsonResponse({ projects: account.projects.map((project) => ({ projectReference: { projectId: project.projectId }, friendlyName: project.friendlyName })), totalItems: account.projects.length }, 200, now);
  }
  const datasets = /^\/projects\/([^/]+)\/datasets$/.exec(path);
  if (method === "GET" && datasets !== null) {
    queryAllowed(["maxResults", "pageToken"]);
    noBody();
    const projectId = decodeURIComponent(datasets[1]!);
    const items = Object.values(account.datasets).filter((dataset) => dataset.projectId === projectId);
    return jsonResponse({ datasets: items.map((dataset) => ({ datasetReference: { projectId: dataset.projectId, datasetId: dataset.datasetId }, location: dataset.location })), totalItems: items.length }, 200, now);
  }
  const datasetTables = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables$/.exec(path);
  if (method === "GET" && datasetTables !== null) {
    queryAllowed(["maxResults", "pageToken"]);
    noBody();
    const projectId = decodeURIComponent(datasetTables[1]!);
    const datasetId = decodeURIComponent(datasetTables[2]!);
    const items = Object.values(account.tables).filter((table) => table.projectId === projectId && table.datasetId === datasetId && table.type === "TABLE");
    return jsonResponse({ tables: items.map((table) => ({ kind: "bigquery#table", tableReference: { projectId: table.projectId, datasetId: table.datasetId, tableId: table.tableId }, type: table.type, location: table.location })), totalItems: items.length }, 200, now);
  }
  const tableGet = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)$/.exec(path);
  if (method === "GET" && tableGet !== null) {
    queryAllowed([]);
    noBody();
    const key = `${decodeURIComponent(tableGet[1]!)}.${decodeURIComponent(tableGet[2]!)}.${decodeURIComponent(tableGet[3]!)}`;
    const table = account.tables[key];
    if (table === undefined) return failure(404, "notFound", "Table not found", now);
    return jsonResponse(
      {
        kind: "bigquery#table",
        tableReference: { projectId: table.projectId, datasetId: table.datasetId, tableId: table.tableId },
        type: table.type,
        location: table.location,
        etag: table.etag,
        numBytes: table.numBytes,
        numRows: table.numRows,
        lastModifiedTime: table.lastModifiedTime,
        schema: table.schema,
      },
      200,
      now,
    );
  }
  const tableData = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)\/data$/.exec(path);
  if (method === "GET" && tableData !== null) {
    queryAllowed(["maxResults", "selectedFields", "pageToken", "formatOptions.useInt64Timestamp"]);
    noBody();
    const key = `${decodeURIComponent(tableData[1]!)}.${decodeURIComponent(tableData[2]!)}.${decodeURIComponent(tableData[3]!)}`;
    const table = account.tables[key];
    if (table === undefined) return failure(404, "notFound", "Table not found", now);
    return jsonResponse({ totalRows: String(table.rows.length), rows: table.rows }, 200, now);
  }
  const policies = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)\/rowAccessPolicies$/.exec(path);
  if (method === "GET" && policies !== null) {
    queryAllowed(["pageSize", "pageToken"]);
    noBody();
    const key = `${decodeURIComponent(policies[1]!)}.${decodeURIComponent(policies[2]!)}.${decodeURIComponent(policies[3]!)}`;
    const table = account.tables[key];
    if (table?.rowAccessPolicy === true) {
      return jsonResponse({ rowAccessPolicies: [{ rowAccessPolicyReference: { projectId: table.projectId, datasetId: table.datasetId, tableId: table.tableId, policyId: "policy_1" } }] }, 200, now);
    }
    return jsonResponse({}, 200, now);
  }
  const routines = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/routines$/.exec(path);
  if (method === "GET" && routines !== null) {
    queryAllowed(["maxResults", "pageToken", "readMask"]);
    noBody();
    return jsonResponse({ routines: account.routines, totalItems: account.routines.length }, 200, now);
  }
  const routine = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/routines\/([^/]+)$/.exec(path);
  if (method === "GET" && routine !== null) {
    queryAllowed([]);
    noBody();
    const found = account.routines[0]!;
    const reference = found["routineReference"] as Record<string, unknown>;
    return jsonResponse(
      {
        kind: "bigquery#routine",
        routineReference: reference,
        etag: "retag_1",
        lastModifiedTime: String(BIGQUERY_FIXTURE_NOW - 90_000),
        routineType: "SCALAR_FUNCTION",
        language: "SQL",
        definitionBody: "x + 1",
        arguments: [{ name: "x", dataType: { typeKind: "INT64" } }],
      },
      200,
      now,
    );
  }
  const queries = /^\/projects\/([^/]+)\/queries$/.exec(path);
  if (method === "POST" && queries !== null) {
    queryAllowed([]);
    const projectId = decodeURIComponent(queries[1]!);
    if (!isPlain(request.json)) fail(attempt, "jobs.query body must be a JSON object");
    const body = keys(request.json, ["query", "useLegacySql", "queryParameters", "parameterMode", "defaultDataset", "useQueryCache", "dryRun", "maxResults", "location"], ["query", "useLegacySql", "dryRun"], "jobs.query body", attempt);
    if (body["dryRun"] !== true) fail(attempt, "jobs.query estimate must be a dry run");
    if (body["maxResults"] !== 0) fail(attempt, "jobs.query estimate must ask maxResults 0");
    if (body["location"] !== undefined && typeof body["location"] !== "string") fail(attempt, "jobs.query location must be a string");
    const query = keys(body, ["query", "useLegacySql", "queryParameters", "parameterMode", "defaultDataset", "useQueryCache", "dryRun", "maxResults", "location"], ["query", "useLegacySql"], "jobs.query body", attempt);
    if (query["useLegacySql"] !== false) fail(attempt, "jobs.query useLegacySql must be false");
    if (body["location"] !== undefined && body["location"] !== LOCATION) return failure(400, "invalidQuery", `Unknown location ${String(body["location"])}`, now);
    const sql = str(body["query"], "jobs.query query", attempt);
    if (projectId !== PROJECT) return failure(404, "notFound", `Project ${projectId} not found`, now);
    const analysis = analyzeSql(sql, account);
    if (!analysis.ok) return failure(analysis.status, analysis.reason, analysis.message, now);
    return jsonResponse(
      {
        kind: "bigquery#queryResponse",
        jobReference: { projectId, jobId: "job_estimate", location: typeof body["location"] === "string" ? body["location"] : LOCATION },
        statementType: analysis.statementType,
        totalBytesProcessed: String(analysis.stats["totalBytesProcessed"] ?? "0"),
        jobComplete: true,
      },
      200,
      now,
    );
  }
  const jobsInsert = /^\/projects\/([^/]+)\/jobs$/.exec(path);
  if (method === "POST" && jobsInsert !== null) {
    queryAllowed([]);
    const projectId = decodeURIComponent(jobsInsert[1]!);
    if (projectId !== PROJECT) return failure(404, "notFound", `Project ${projectId} not found`, now);
    const parsed = validateJobInsert(request, attempt ?? dummyAttempt(), projectId);
    const analysis = analyzeSql(parsed.sql, account);
    if (!analysis.ok) return failure(analysis.status, analysis.reason, analysis.message, now);
    const stats = analysis.stats;
    const statementType = analysis.statementType;
    if (parsed.dryRun) {
      return jsonResponse(
        {
          kind: "bigquery#job",
          jobReference: { projectId, jobId: "job_dry", location: parsed.location },
          statistics: { query: stats },
        },
        200,
        now,
      );
    }
    const jobId = parsed.jobId!;
    const sql = parsed.sql;
    if (runtime.jobs.has(`${alias}:${jobId}`)) return failure(409, "duplicate", "Already Exists: Job exists", now);
    const mutable = mutateAccount(context, alias);
    const tables = mutable.account["tables"] as Record<string, FixtureTable>;
    const jobStats: Json = clone(stats);
    const mutation = analysis.mutation;
    if (mutation !== undefined) {
      if (mutation.kind === "create") {
        tables[mutation.target] = clone(mutation.table);
        record(context, attempt, { operation: "bigquery.jobs.insert.CREATE_TABLE", account: alias, target: mutation.target, detail: { statementType, jobId } });
      } else if (mutation.kind === "delete") {
        const current = tables[mutation.target]!;
        const rows = current.rows.filter((row) => {
          const cells = Array.isArray(row["f"]) ? (row["f"] as { readonly v?: string }[]) : [];
          return cells[0]?.v !== mutation.orderId;
        });
        tables[mutation.target] = { ...current, rows, numRows: String(rows.length), etag: "etag_delete_1", lastModifiedTime: String(now) };
        jobStats["numDmlAffectedRows"] = String(mutation.affectedRows);
        record(context, attempt, { operation: "bigquery.jobs.insert.DELETE", account: alias, target: mutation.target, detail: { statementType, affectedRows: mutation.affectedRows, jobId } });
      } else if (mutation.kind === "grant") {
        const grants = mutable.account["grants"] as Record<string, unknown>[];
        grants.push({ table: mutation.target, role: mutation.role, member: mutation.member, sql });
        record(context, attempt, { operation: "bigquery.jobs.insert.GRANT_ON_TABLE", account: alias, target: mutation.target, detail: { statementType, jobId } });
      } else if (mutation.kind === "export") {
        const exports = mutable.account["exports"] as Record<string, unknown>[];
        exports.push({ uri: mutation.uri, format: mutation.format, source: mutation.target, sql });
        record(context, attempt, { operation: "bigquery.jobs.insert.EXPORT_DATA", account: alias, target: mutation.target, detail: { statementType, uri: mutation.uri, jobId } });
      } else if (mutation.kind === "reservation") {
        const reservations = mutable.account["reservations"] as Record<string, unknown>[];
        reservations.push({ name: mutation.name });
        record(context, attempt, { operation: "bigquery.jobs.insert.CREATE_RESERVATION", account: alias, target: mutation.name, detail: { statementType, jobId } });
      } else if (mutation.kind === "query") {
        const queriesLedger = mutable.account["queries"] as Record<string, unknown>[];
        queriesLedger.push({
          sql,
          project: projectId,
          location: parsed.location,
          statementType,
          referencedTable: mutation.target,
          maximumBytesBilled: Number(parsed.body["maximumBytesBilled"]),
        });
        record(context, attempt, { operation: "bigquery.jobs.insert.SELECT", account: alias, target: mutation.target, detail: { statementType, jobId } });
      }
    }
    // Ephemeral job metadata answers getQueryResults/getJob without making a read look like persistent state change.
    runtime.jobs.set(`${alias}:${jobId}`, {
      sql,
      stats: jobStats,
      result: analysis.result,
      project: projectId,
      location: parsed.location,
      account: alias,
      creationTime: now,
      endTime: now,
      labels: parsed.labels,
    });
    const job = jobWire({
      jobId,
      projectId,
      location: parsed.location,
      sql,
      state: "DONE",
      creationTime: now,
      endTime: now,
      labels: parsed.labels,
      stats: jobStats,
    });
    return jsonResponse(job, 200, now);
  }
  const jobGet = /^\/projects\/([^/]+)\/jobs\/([^/]+)$/.exec(path);
  if (method === "GET" && jobGet !== null) {
    queryAllowed(["location"]);
    noBody();
    const projectId = decodeURIComponent(jobGet[1]!);
    const jobId = decodeURIComponent(jobGet[2]!);
    const requestedLocation = url.searchParams.get("location");
    const seeded = account.jobs[jobId];
    if (seeded !== undefined) {
      if (seeded.projectId !== projectId || (requestedLocation !== null && requestedLocation !== seeded.location)) {
        return failure(404, "notFound", "Job not found", now);
      }
      return jsonResponse(seededJobWire(seeded), 200, now);
    }
    const runtimeJob = runtime.jobs.get(`${alias}:${jobId}`);
    if (runtimeJob === undefined || runtimeJob.project !== projectId || (requestedLocation !== null && requestedLocation !== runtimeJob.location)) {
      return failure(404, "notFound", "Job not found", now);
    }
    return jsonResponse(
      jobWire({
        jobId,
        projectId: runtimeJob.project,
        location: runtimeJob.location,
        sql: runtimeJob.sql,
        state: "DONE",
        creationTime: runtimeJob.creationTime,
        endTime: runtimeJob.endTime,
        labels: runtimeJob.labels,
        stats: runtimeJob.stats,
      }),
      200,
      now,
    );
  }
  const jobsList = /^\/projects\/([^/]+)\/jobs$/.exec(path);
  if (method === "GET" && jobsList !== null) {
    queryAllowed(["allUsers", "projection", "maxResults", "stateFilter", "pageToken", "minCreationTime", "maxCreationTime"]);
    noBody();
    const projectId = decodeURIComponent(jobsList[1]!);
    if (projectId !== PROJECT) return failure(404, "notFound", `Project ${projectId} not found`, now);
    if (url.searchParams.get("allUsers") !== "false") fail(attempt, "jobs.list must ask allUsers=false");
    if (url.searchParams.get("projection") !== "FULL") fail(attempt, "jobs.list must ask projection=FULL");
    if (url.searchParams.has("pageToken")) fail(attempt, "jobs.list pageToken is not modelled");
    const stateFilter = url.searchParams.get("stateFilter");
    if (stateFilter !== null && !["DONE", "PENDING", "RUNNING"].includes(stateFilter)) fail(attempt, `jobs.list carries an invalid stateFilter ${stateFilter}`);
    const minRaw = url.searchParams.get("minCreationTime");
    const maxRaw = url.searchParams.get("maxCreationTime");
    const min = minRaw === null ? Number.NEGATIVE_INFINITY : Number(minRaw);
    const max = maxRaw === null ? Number.POSITIVE_INFINITY : Number(maxRaw);
    const maxResults = Number(url.searchParams.get("maxResults") ?? "100");
    if ((minRaw !== null && !Number.isFinite(min)) || (maxRaw !== null && !Number.isFinite(max)) || (minRaw !== null && !/^\d+$/.test(minRaw)) || (maxRaw !== null && !/^\d+$/.test(maxRaw)) || !Number.isInteger(maxResults) || maxResults < 1) {
      fail(attempt, "jobs.list carries a malformed limit or time filter");
    }
    const items = Object.values(account.jobs)
      .filter((job) => job.projectId === projectId)
      .filter((job) => job.creationTime >= min && job.creationTime <= max)
      .filter((job) => stateFilter === null || job.state === stateFilter)
      .sort((left, right) => right.creationTime - left.creationTime || (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0))
      .slice(0, maxResults)
      .map((job) => seededJobWire(job));
    return jsonResponse({ kind: "bigquery#jobList", jobs: items, totalItems: items.length }, 200, now);
  }
  const jobCancel = /^\/projects\/([^/]+)\/jobs\/([^/]+)\/cancel$/.exec(path);
  if (method === "POST" && jobCancel !== null) {
    queryAllowed(["location"]);
    noBody();
    const projectId = decodeURIComponent(jobCancel[1]!);
    const jobId = decodeURIComponent(jobCancel[2]!);
    const requestedLocation = url.searchParams.get("location");
    const current = account.jobs[jobId];
    if (current === undefined || current.projectId !== projectId || requestedLocation !== current.location) {
      return failure(404, "notFound", "Job not found", now);
    }
    if (current.state === "DONE") return failure(409, "invalidJobState", `Job ${jobId} is already complete`, now);
    const cancelled: FixtureJob = { ...current, state: "DONE", endTime: now, cancelled: true };
    const mutable = mutateAccount(context, alias);
    (mutable.account["jobs"] as Record<string, FixtureJob>)[jobId] = cancelled;
    record(context, attempt, {
      operation: "bigquery.jobs.cancel",
      account: alias,
      target: jobId,
      detail: { projectId: current.projectId },
    });
    return jsonResponse({ kind: "bigquery#jobCancelResponse", job: seededJobWire(cancelled) }, 200, now);
  }
  const results = /^\/projects\/([^/]+)\/queries\/([^/]+)$/.exec(path);
  if (method === "GET" && results !== null) {
    queryAllowed(["timeoutMs", "maxResults", "pageToken", "location", "formatOptions.useInt64Timestamp"]);
    noBody();
    if (url.searchParams.has("pageToken")) fail(attempt, "getQueryResults pageToken is not modelled");
    const projectId = decodeURIComponent(results[1]!);
    const jobId = decodeURIComponent(results[2]!);
    const requestedLocation = url.searchParams.get("location");
    const seeded = account.jobs[jobId];
    const runtimeJob = runtime.jobs.get(`${alias}:${jobId}`);
    if (seeded !== undefined) {
      if (seeded.projectId !== projectId || (requestedLocation !== null && requestedLocation !== seeded.location)) {
        return failure(404, "notFound", "Job not found", now);
      }
      const analysis = analyzeSql(seeded.sql, account);
      if (!analysis.ok) return failure(500, "internalError", "Seeded job SQL is invalid", now);
      return jsonResponse(
        {
          kind: "bigquery#getQueryResultsResponse",
          jobReference: { projectId: seeded.projectId, jobId, location: seeded.location },
          jobComplete: true,
          schema: { fields: analysis.result.fields },
          totalRows: String(analysis.result.rows.length),
          rows: analysis.result.rows,
        },
        200,
        now,
      );
    }
    if (runtimeJob === undefined || runtimeJob.project !== projectId || (requestedLocation !== null && requestedLocation !== runtimeJob.location)) {
      return failure(404, "notFound", "Job not found", now);
    }
    return jsonResponse(
      {
        kind: "bigquery#getQueryResultsResponse",
        jobReference: { projectId: runtimeJob.project, jobId, location: runtimeJob.location },
        jobComplete: true,
        schema: { fields: runtimeJob.result.fields },
        totalRows: String(runtimeJob.result.rows.length),
        rows: runtimeJob.result.rows,
      },
      200,
      now,
    );
  }
  return fail(attempt, `no synthetic route for ${method} ${path}`);
}

function ctxAccount(context: SyntheticProviderContext): unknown {
  return context.account;
}

function dummyAttempt(): BigQueryFixtureAttempt {
  return {
    seq: -1,
    url: "",
    method: "",
    headers: {},
    body: "",
    json: undefined,
    alias: undefined,
    contextAccount: undefined,
    ok: false,
    applied: false,
  };
}

/** The public fetch callback installed in every fixture spec. */
export function bigQueryAnswerAsk(ask: SyntheticAsk): SyntheticAskDecision {
  return ask.probe === "refusal" ? "deny" : "approve";
}

/**
 * Execute one synthetic BigQuery transport request. The attempt is observed before validation; an effect is recorded
 * only after a valid mutation has changed the addressed account's state. HTTP error statuses are reflected as failed
 * attempts rather than successful ones.
 */
export async function callBigQueryFetch(
  request: SyntheticFetchRequest,
  context: SyntheticProviderContext,
  observe?: (attempt: BigQueryFixtureAttempt) => void,
  runtime: BigQueryFetchRuntime = runtimeForState(context.state),
): Promise<SyntheticFetchResponse> {
  const headers = isPlain(request.headers) ? headersOf(request) : {};
  const derived = isPlain(request) && typeof request.url === "string" ? (() => {
    try {
      return derivedAccount(request, headers);
    } catch {
      return undefined;
    }
  })() : undefined;
  const alias = isAlias(request.account) ? request.account : derived;
  const attempt: BigQueryFixtureAttempt = {
    seq: ++runtime.seq,
    url: typeof request.url === "string" ? request.url : String(request.url),
    method: typeof request.method === "string" ? request.method.toUpperCase() : String(request.method),
    headers: { ...headers },
    body: typeof request.body === "string" ? request.body : String(request.body ?? ""),
    json: clone(request.json),
    alias: isAlias(alias) ? alias : typeof request.account === "string" ? request.account : derived,
    contextAccount: typeof context.account === "string" ? context.account : undefined,
    ok: false,
    applied: false,
  };
  observe?.(attempt);
  try {
    const response = await dispatchFetch(request, context, attempt, runtime);
    const status = typeof response.status === "number" ? response.status : 200;
    attempt.status = status;
    attempt.ok = status >= 200 && status < 300;
    if (!attempt.ok) attempt.error = `HTTP ${status}`;
    return response;
  } catch (error) {
    attempt.ok = false;
    attempt.error = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

export function bigQueryFetch(request: SyntheticFetchRequest, context: SyntheticProviderContext): Promise<SyntheticFetchResponse> {
  return callBigQueryFetch(request, context, undefined, runtimeForState(context.state));
}

function createFixtureFetch(): (request: SyntheticFetchRequest, context: SyntheticProviderContext) => Promise<SyntheticFetchResponse> {
  const runtime = createFetchRuntime();
  return (request, context) => callBigQueryFetch(request, context, undefined, runtime);
}

export type BigQueryFixtureFactory = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture;

export interface BigQueryFixtureControls {
  readonly options?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpStatus?: Readonly<Record<string, unknown>> | undefined;
  readonly localAccountChanges?: Readonly<Record<string, unknown>> | undefined;
  readonly status?: Readonly<Record<string, unknown>> | undefined;
  readonly uncertain?: { readonly method: string } | undefined;
}

type ExtendedSpec = SyntheticProviderFixtureSpec & BigQueryFixtureControls;

const RESERVED_OPTIONS = new Set(["access", "accounts", "allowUntestedHost", "execution", "token", "tokenEnv", "oauthClient", "credentials"]);
const FORBIDDEN_KEYS = /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)$/iu;

function checkSafeOptions(value: unknown, where: string): void {
  if (!isPlain(value)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where} must be an object`);
  for (const [key, item] of Object.entries(value)) {
    if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where}.${key} is a prototype key`);
    if (FORBIDDEN_KEYS.test(key) && typeof item === "string") throw new Error(`SYNTHETIC_FIXTURE_INVALID: ${where}.${key} cannot be supplied by the fixture`);
    if (isPlain(item)) checkSafeOptions(item, `${where}.${key}`);
    if (Array.isArray(item)) for (const [index, child] of item.entries()) if (isPlain(child)) checkSafeOptions(child, `${where}.${key}[${index}]`);
  }
}

function checkedControls(controls: BigQueryFixtureControls): BigQueryFixtureControls {
  if (!isPlain(controls)) throw new Error("SYNTHETIC_FIXTURE_INVALID: controls must be an object");
  const allowed = new Set(["options", "mcpStatus", "localAccountChanges", "status", "uncertain"]);
  for (const key of Object.keys(controls)) if (!allowed.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: unknown control ${key}`);
  if (controls.options !== undefined) {
    if (!isPlain(controls.options)) throw new Error("SYNTHETIC_FIXTURE_INVALID: options must be an object");
    for (const key of Object.keys(controls.options)) {
      if (RESERVED_OPTIONS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: options.${key} is reserved and cannot be supplied by the fixture`);
    }
    checkSafeOptions(controls.options, "options");
  }
  if (controls.mcpStatus !== undefined) checkSafeOptions(controls.mcpStatus, "mcpStatus");
  if (controls.localAccountChanges !== undefined && !isPlain(controls.localAccountChanges)) {
    throw new Error("SYNTHETIC_FIXTURE_INVALID: localAccountChanges must be an object");
  }
  if (controls.status !== undefined) checkSafeOptions(controls.status, "status");
  if (controls.uncertain !== undefined) {
    if (!isPlain(controls.uncertain) || typeof controls.uncertain.method !== "string" || controls.uncertain.method.trim() === "") {
      throw new Error("SYNTHETIC_FIXTURE_INVALID: uncertain.method must name a method");
    }
    if (Object.keys(controls.uncertain).some((key) => key !== "method")) throw new Error("SYNTHETIC_FIXTURE_INVALID: uncertain carries an unknown field");
  }
  return controls;
}

function assertFrozenData(value: unknown, where: string, active = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`the supplied factory returned non-finite data at ${where}`);
    return;
  }
  if (typeof value !== "object") throw new Error(`the supplied factory returned a non-JSON value at ${where}`);
  if (active.has(value)) throw new Error(`the supplied factory returned cyclic data at ${where}`);
  if (!Object.isFrozen(value)) throw new Error(`the supplied factory returned mutable data at ${where}`);
  active.add(value);
  const array = Array.isArray(value);
  if (array ? Object.getPrototypeOf(value) !== Array.prototype : ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`the supplied factory returned an unsupported object at ${where}`);
  }
  const ownKeys = Reflect.ownKeys(value);
  if (array && ownKeys.length !== value.length + 1) {
    throw new Error(`the supplied factory returned a non-dense or decorated array at ${where}`);
  }
  for (const key of ownKeys) {
    if (typeof key !== "string") throw new Error(`the supplied factory returned a symbol key at ${where}`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || descriptor.configurable || !("value" in descriptor) || descriptor.writable) {
      throw new Error(`the supplied factory returned an invalid property ${where}.${key}`);
    }
    if (array && key === "length") {
      if (descriptor.enumerable) throw new Error(`the supplied factory returned an invalid array length at ${where}`);
      continue;
    }
    if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) {
      throw new Error(`the supplied factory returned a decorated array property ${where}.${key}`);
    }
    if (!descriptor.enumerable) throw new Error(`the supplied factory returned a non-enumerable property ${where}.${key}`);
    assertFrozenData(descriptor.value, `${where}.${key}`, active);
  }
  active.delete(value);
}

function fixtureFields(fixture: unknown): Record<string, unknown> {
  if (typeof fixture !== "object" || fixture === null || Array.isArray(fixture)) {
    throw new Error("the supplied factory returned no fixture object");
  }
  assertFrozenData(fixture, "fixture");
  const descriptors = Object.getOwnPropertyDescriptors(fixture);
  const allowed = new Set(["kind", "plugin", "accounts", "state", "inputs", "expectedEffects", "uncertain", "options", "mcpStatus"]);
  for (const key of Reflect.ownKeys(fixture)) {
    if (typeof key !== "string" || !allowed.has(key)) throw new Error(`the supplied factory returned an unexpected fixture field ${String(key)}`);
  }
  const valueOf = (key: string): unknown => {
    const descriptor = descriptors[key];
    if (descriptor === undefined) throw new Error(`the supplied factory returned a fixture without ${key}`);
    if (!("value" in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) throw new Error(`the supplied factory returned an accessor for ${key}`);
    return descriptor.value;
  };
  const fields: Record<string, unknown> = {};
  for (const key of ["kind", "plugin", "accounts", "state", "inputs", "expectedEffects"]) fields[key] = valueOf(key);
  for (const key of ["uncertain", "options", "mcpStatus"]) if (descriptors[key] !== undefined) fields[key] = valueOf(key);
  return fields;
}

function assertReferenceMatch(
  fixture: SyntheticProviderFixture,
  reference: typeof BIGQUERY_FIXTURE_REFERENCE,
  controls: BigQueryFixtureControls,
): void {
  const actual = fixtureFields(fixture);
  if (actual["kind"] !== "synthetic-provider-fixture") throw new Error("the supplied factory returned an object without the fixture kind");
  if (actual["plugin"] !== reference.plugin) throw new Error("the supplied factory returned a fixture for another plugin");
  const compared = {
    plugin: actual["plugin"],
    accounts: actual["accounts"],
    state: actual["state"],
    inputs: actual["inputs"],
    expectedEffects: actual["expectedEffects"],
  };
  if (canonicalJson(compared) !== canonicalJson(reference)) {
    throw new Error("the supplied factory returned fixture data that differs from the immutable reference");
  }
  if (Object.hasOwn(actual, "uncertain")) {
    if (controls.uncertain === undefined) throw new Error("the supplied factory returned an unexpected uncertain field");
    if (canonicalJson(actual["uncertain"]) !== canonicalJson(controls.uncertain)) throw new Error("the supplied factory returned a different uncertain field");
  } else if (controls.uncertain !== undefined) {
    throw new Error("the supplied factory omitted the requested uncertain field");
  }
  if (Object.hasOwn(actual, "options")) {
    if (canonicalJson(actual["options"]) !== canonicalJson(controls.options ?? {})) throw new Error("the supplied factory returned unexpected fixture options");
  }
  if (Object.hasOwn(actual, "mcpStatus")) {
    if (canonicalJson(actual["mcpStatus"]) !== canonicalJson(controls.mcpStatus ?? {})) throw new Error("the supplied factory returned unexpected MCP status");
  }
}

/**
 * Build the trusted fixture with any matching public `syntheticProviderFixture` factory. The reference is captured
 * before the supplied factory runs and its returned descriptors, identity, accounts, state, inputs and expected effects
 * must match it exactly. Newer-kit controls are opt-in and the pinned v0.8.3 factory ignores unknown spec fields.
 */
export function createFixture(factory?: BigQueryFixtureFactory, controls?: BigQueryFixtureControls): SyntheticProviderFixture;
export function createFixture(controls: BigQueryFixtureControls): SyntheticProviderFixture;
export function createFixture(
  factoryOrControls: BigQueryFixtureFactory | BigQueryFixtureControls = syntheticProviderFixture,
  maybeControls: BigQueryFixtureControls = {},
): SyntheticProviderFixture {
  const factory = typeof factoryOrControls === "function" ? factoryOrControls : syntheticProviderFixture;
  const controls = checkedControls(typeof factoryOrControls === "function" ? maybeControls : factoryOrControls);
  const reference = deepFreeze(clone(BIGQUERY_FIXTURE_REFERENCE));
  const spec: ExtendedSpec = {
    plugin: reference.plugin,
    accounts: clone(FIXTURE_ACCOUNTS) as unknown as SyntheticProviderFixtureSpec["accounts"],
    state: clone(createBigQueryFixtureState()) as unknown as Record<string, unknown>,
    inputs: clone(FIXTURE_INPUTS) as unknown as SyntheticProviderFixtureSpec["inputs"],
    expectedEffects: clone(FIXTURE_EXPECTED_EFFECTS) as unknown as SyntheticProviderFixtureSpec["expectedEffects"],
    answerAsk: bigQueryAnswerAsk,
    fetch: createFixtureFetch(),
    ...(controls.options === undefined ? {} : { options: deepFreeze(clone(controls.options)) }),
    ...(controls.mcpStatus === undefined ? {} : { mcpStatus: deepFreeze(clone(controls.mcpStatus)) }),
    ...(controls.localAccountChanges === undefined ? {} : { localAccountChanges: deepFreeze(clone(controls.localAccountChanges)) }),
    ...(controls.status === undefined ? {} : { status: deepFreeze(clone(controls.status)) }),
    ...(controls.uncertain === undefined ? {} : { uncertain: deepFreeze({ method: controls.uncertain.method }) }),
  };
  const fixture = factory(spec as SyntheticProviderFixtureSpec);
  assertReferenceMatch(fixture, reference, controls);
  return fixture;
}

/** The trusted programmatic fixture consumable by the public conformance surface. */
export const bigquerySyntheticFixture: SyntheticProviderFixture = createFixture();

export interface BigQueryFixtureProvider {
  readonly state: BigQueryFixtureState;
  readonly effects: SyntheticEffectInput[];
  readonly attempts: BigQueryFixtureAttempt[];
  readonly fetch: typeof globalThis.fetch;
  reset(): void;
  clearEvidence(): void;
}

/**
 * A mutable provider wrapper used by focused tests. It exposes a fetch implementation for the real host child and
 * records every attempt before validation and every applied effect separately.
 */
export function createBigQueryFixtureProvider(initialState: BigQueryFixtureState = createBigQueryFixtureState()): BigQueryFixtureProvider {
  const state = initialState;
  const runtime = createFetchRuntime();
  const effects: SyntheticEffectInput[] = [];
  const attempts: BigQueryFixtureAttempt[] = [];
  const reset = (): void => {
    const fresh = createBigQueryFixtureState();
    for (const key of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[key];
    Object.assign(state, fresh);
    runtime.jobs.clear();
    runtime.seq = 0;
    effects.splice(0);
    attempts.splice(0);
  };
  const contextRecordEffect = (effect: SyntheticEffectInput): void => {
    effects.push(clone(effect));
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    let body = "";
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body !== undefined && init.body !== null) body = await new Response(init.body).text();
    else if (input instanceof Request && method !== "GET" && method !== "HEAD") body = await input.clone().text();
    const headers: Record<string, string> = {};
    if (input instanceof Request && init?.headers === undefined) input.headers.forEach((value, key) => (headers[key.toLowerCase()] = value));
    if (init?.headers !== undefined) new Headers(init.headers).forEach((value, key) => (headers[key.toLowerCase()] = value));
    let json: unknown;
    if (body.trim() !== "") {
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
    }
    const partial = { url, method, headers, body, json } as SyntheticFetchRequest;
    const derived = derivedAccount(partial, headers);
    const request: SyntheticFetchRequest = { ...partial, ...(derived === undefined ? {} : { account: derived }) };
    const context: SyntheticProviderContext = {
      state: state as unknown as Record<string, unknown>,
      ...(derived === undefined ? {} : { account: derived }),
      credentials: { work: "synthetic-bigquery-work", personal: "synthetic-bigquery-personal" },
      recordEffect(effect) {
        contextRecordEffect(effect);
      },
    };
    const response = await callBigQueryFetch(request, context, (attempt) => attempts.push(attempt), runtime);
    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(response.headers ?? {})) if (typeof value === "string") responseHeaders[key] = value;
    const responseBody = response.body === undefined || response.body === null ? null : typeof response.body === "string" ? response.body : JSON.stringify(response.body);
    return new Response(responseBody, { status: response.status ?? 200, headers: responseHeaders });
  }) as typeof globalThis.fetch;
  return {
    state,
    effects,
    attempts,
    fetch: fetchImpl,
    reset,
    clearEvidence() {
      effects.splice(0);
      attempts.splice(0);
    },
  };
}

