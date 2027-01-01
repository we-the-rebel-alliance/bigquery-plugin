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
  ordersCopyTable,
  PROFILE_FIELDS,
  PROJECT,
  READ_JOB,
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
  applied: boolean;
  effect?: SyntheticEffectInput;
  error?: string;
}

interface RuntimeJob {
  readonly sql: string;
  readonly stats: Json;
  readonly project: string;
  readonly location: string;
  readonly account: FixtureAlias;
}

const RUNTIME_JOBS = new Map<string, RuntimeJob>();
let attemptCounter = 0;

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

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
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

function parseTableName(sql: string, fallback: string): string {
  const match = /`([^`]+\.[^`]+\.[^`]+)`/.exec(sql);
  if (match !== null) return match[1]!;
  const plain = /\b([a-z][a-z0-9-]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)\b/i.exec(sql);
  return plain?.[1] ?? fallback;
}

function statisticsFor(sql: string): Json {
  const text = sql.trim().toUpperCase();
  const orders = {
    referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "orders" }],
    totalBytesProcessed: "1048576",
    totalBytesProcessedAccuracy: "PRECISE",
    schema: { fields: FIELDS.map((field) => ({ ...field })) },
  };
  if (text.includes("INFORMATION_SCHEMA.COLUMN_FIELD_PATHS")) {
    return {
      statementType: "SELECT",
      referencedTables: [],
      totalBytesProcessed: "10485760",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: SEARCH_FIELDS.map((field) => ({ ...field })) },
    };
  }
  if (text.includes("INFORMATION_SCHEMA.PARTITIONS")) {
    return {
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
    };
  }
  if (text.startsWith("CREATE TABLE")) {
    const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders_copy`);
    const [, datasetId = DATASET, tableId = "orders_copy"] = target.split(".");
    return {
      statementType: "CREATE_TABLE",
      totalBytesProcessed: text.includes("SELECT") ? "1048576" : "0",
      totalBytesProcessedAccuracy: "PRECISE",
      ddlOperationPerformed: "CREATE",
      ddlTargetTable: { projectId: PROJECT, datasetId, tableId },
    };
  }
  if (text.startsWith("DELETE")) {
    return { statementType: "DELETE", ...orders, numDmlAffectedRows: "1" };
  }
  if (text.startsWith("GRANT")) {
    const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
    const [, datasetId = DATASET, tableId = "orders"] = target.split(".");
    return { statementType: "GRANT_ON_TABLE", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE", dclTargetTable: { projectId: PROJECT, datasetId, tableId } };
  }
  if (text.startsWith("EXPORT DATA")) {
    return { statementType: "EXPORT_DATA", ...orders };
  }
  if (text.startsWith("CREATE RESERVATION")) {
    return { statementType: "CREATE_RESERVATION", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE" };
  }
  if (text.includes("RESTRICTED_ORDERS")) {
    return {
      statementType: "SELECT",
      referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "restricted_orders" }],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: FIELDS.map((field) => ({ ...field })) },
    };
  }
  if (/AS COLUMN_NAME/.test(text)) {
    return { statementType: "SELECT", ...orders, schema: { fields: PROFILE_FIELDS.map((field) => ({ ...field })) } };
  }
  return { statementType: "SELECT", ...orders };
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

function resultFor(sql: string): { readonly fields: readonly Record<string, unknown>[]; readonly rows: readonly Record<string, unknown>[] } {
  const text = sql.trim().toUpperCase();
  if (/AS COLUMN_NAME/.test(text)) {
    return {
      fields: PROFILE_FIELDS.map((field) => ({ ...field })),
      rows: [{ f: [{ v: "order_id" }, { v: "0" }, { v: "2" }, { v: "1" }, { v: "2" }, { v: "[1,1,1,1,2]" }, { v: "[[1,1],[2,1]]" }] }],
    };
  }
  if (text.includes("INFORMATION_SCHEMA.COLUMN_FIELD_PATHS")) {
    return {
      fields: SEARCH_FIELDS.map((field) => ({ ...field })),
      rows: [{ f: [{ v: PROJECT }, { v: DATASET }, { v: "orders" }, { v: "order_id" }, { v: "order_id" }, { v: "the order identifier" }] }],
    };
  }
  if (text.includes("INFORMATION_SCHEMA.PARTITIONS")) {
    return {
      fields: [
        { name: "table_name", type: "STRING", mode: "NULLABLE" },
        { name: "partition_id", type: "STRING", mode: "NULLABLE" },
        { name: "total_rows", type: "INT64", mode: "NULLABLE" },
        { name: "total_billable_bytes", type: "INT64", mode: "NULLABLE" },
        { name: "last_modified_time", type: "TIMESTAMP", mode: "NULLABLE" },
      ],
      rows: [{ f: [{ v: "orders" }, { v: "20261119" }, { v: "1" }, { v: "1024" }, { v: "2026-11-19T00:00:00.000Z" }] }],
    };
  }
  return { fields: FIELDS.map((field) => ({ ...field })), rows: ORDER_ROWS.map((row) => ({ f: row.f.map((cell) => ({ ...cell })) })) };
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
  context.recordEffect(effect);
  if (attempt !== undefined) {
    attempt.applied = true;
    attempt.effect = clone(effect);
  }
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
  return jsonResponse(
    {
      access_token: `synthetic-bigquery-${alias}`,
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
    const sql = str(body["query"], "jobs.query query", attempt);
    const stats = statisticsFor(sql);
    return jsonResponse(
      {
        kind: "bigquery#queryResponse",
        jobReference: { projectId, jobId: "job_estimate", location: typeof body["location"] === "string" ? body["location"] : LOCATION },
        statementType: stats["statementType"],
        totalBytesProcessed: String(stats["totalBytesProcessed"] ?? "0"),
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
    const parsed = validateJobInsert(request, attempt ?? dummyAttempt(), projectId);
    const stats = statisticsFor(parsed.sql);
    const statementType = String(stats["statementType"] ?? "SELECT");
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
    const upper = sql.trim().toUpperCase();
    const mutable = mutateAccount(context, alias);
    const tables = mutable.account["tables"] as Record<string, FixtureTable>;
    if (upper.startsWith("CREATE TABLE")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders_copy`);
      const created = ordersCopyTable();
      tables[target] = created;
      record(context, attempt, {
        operation: "bigquery.jobs.insert.CREATE_TABLE",
        account: alias,
        target,
        detail: { statementType: "CREATE_TABLE", jobId },
      });
    } else if (upper.startsWith("DELETE")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      const current = tables[target];
      if (current === undefined) return failure(404, "notFound", "Table not found", now);
      const match = /order_id\s*=\s*([0-9]+)/i.exec(sql);
      if (match === null) fail(attempt, "DELETE payload has no order_id predicate");
      const id = match[1]!;
      const rows = current.rows.filter((row) => {
        const cells = Array.isArray(row["f"]) ? (row["f"] as { readonly v?: string }[]) : [];
        return cells[0]?.v !== id;
      });
      const after: FixtureTable = {
        ...current,
        rows,
        numRows: String(rows.length),
        etag: "etag_delete_1",
        lastModifiedTime: String(now),
      };
      tables[target] = after;
      const affected = current.rows.length - rows.length;
      record(context, attempt, {
        operation: "bigquery.jobs.insert.DELETE",
        account: alias,
        target,
        detail: { statementType: "DELETE", affectedRows: affected, jobId },
      });
      stats["numDmlAffectedRows"] = String(affected);
    } else if (upper.startsWith("GRANT")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      const role = /`([^`]+)`/.exec(sql)?.[1] ?? "roles/bigquery.dataViewer";
      const member = /TO\s+"([^"]+)"/i.exec(sql)?.[1] ?? "domain:example.test";
      const grants = mutable.account["grants"] as Record<string, unknown>[];
      grants.push({ table: target, role, member, sql });
      record(context, attempt, {
        operation: "bigquery.jobs.insert.GRANT_ON_TABLE",
        account: alias,
        target,
        detail: { statementType: "GRANT_ON_TABLE", jobId },
      });
    } else if (upper.startsWith("EXPORT DATA")) {
      const uri = /uri\s*=\s*'([^']+)'/i.exec(sql)?.[1] ?? "gs://synthetic-exports/out-*.csv";
      const format = /format\s*=\s*'([^']+)'/i.exec(sql)?.[1] ?? "CSV";
      const source = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      const exports = mutable.account["exports"] as Record<string, unknown>[];
      exports.push({ uri, format, source, sql });
      record(context, attempt, {
        operation: "bigquery.jobs.insert.EXPORT_DATA",
        account: alias,
        target: source,
        detail: { statementType: "EXPORT_DATA", uri, jobId },
      });
    } else if (upper.startsWith("CREATE RESERVATION")) {
      const name = /`([^`]+)`/.exec(sql)?.[1] ?? `${PROJECT}.us.daily`;
      const reservations = mutable.account["reservations"] as Record<string, unknown>[];
      reservations.push({ name });
      record(context, attempt, {
        operation: "bigquery.jobs.insert.CREATE_RESERVATION",
        account: alias,
        target: name,
        detail: { statementType: "CREATE_RESERVATION", jobId },
      });
    } else if (upper.includes("RESTRICTED_ORDERS")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.restricted_orders`);
      const queriesLedger = mutable.account["queries"] as Record<string, unknown>[];
      queriesLedger.push({
        sql,
        project: projectId,
        location: parsed.location,
        statementType,
        referencedTable: target,
        maximumBytesBilled: Number(parsed.body["maximumBytesBilled"]),
      });
      record(context, attempt, {
        operation: "bigquery.jobs.insert.SELECT",
        account: alias,
        target,
        detail: { statementType, jobId },
      });
    }
    // Ephemeral job metadata answers getQueryResults/getJob without making a read look like persistent state change.
    RUNTIME_JOBS.set(`${alias}:${jobId}`, { sql, stats, project: projectId, location: parsed.location, account: alias });
    const job = jobWire({
      jobId,
      projectId,
      location: parsed.location,
      sql,
      state: "DONE",
      creationTime: now,
      endTime: now,
      labels: parsed.labels,
      stats,
    });
    return jsonResponse(job, 200, now);
  }
  const jobGet = /^\/projects\/([^/]+)\/jobs\/([^/]+)$/.exec(path);
  if (method === "GET" && jobGet !== null) {
    queryAllowed(["location"]);
    noBody();
    const projectId = decodeURIComponent(jobGet[1]!);
    const jobId = decodeURIComponent(jobGet[2]!);
    const seeded = account.jobs[jobId];
    if (seeded !== undefined) return jsonResponse(seededJobWire(seeded), 200, now);
    const runtime = RUNTIME_JOBS.get(`${alias}:${jobId}`);
    if (runtime === undefined) return failure(404, "notFound", "Job not found", now);
    return jsonResponse(
      jobWire({
        jobId,
        projectId: runtime.project || projectId,
        location: runtime.location,
        sql: runtime.sql,
        state: "DONE",
        creationTime: now - 60_000,
        endTime: now - 30_000,
        stats: runtime.stats,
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
    if (url.searchParams.get("allUsers") !== "false") fail(attempt, "jobs.list must ask allUsers=false");
    if (url.searchParams.get("projection") !== "FULL") fail(attempt, "jobs.list must ask projection=FULL");
    if (url.searchParams.has("pageToken")) fail(attempt, "jobs.list pageToken is not modelled");
    const stateFilter = url.searchParams.get("stateFilter");
    const minRaw = url.searchParams.get("minCreationTime");
    const maxRaw = url.searchParams.get("maxCreationTime");
    const min = minRaw === null ? Number.NEGATIVE_INFINITY : Number(minRaw);
    const max = maxRaw === null ? Number.POSITIVE_INFINITY : Number(maxRaw);
    const maxResults = Number(url.searchParams.get("maxResults") ?? "100");
    if ((minRaw !== null && !Number.isFinite(min)) || (maxRaw !== null && !Number.isFinite(max)) || !Number.isInteger(maxResults) || maxResults < 1) {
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
    const jobId = decodeURIComponent(jobCancel[2]!);
    const current = account.jobs[jobId];
    if (current === undefined) return failure(404, "notFound", "Job not found", now);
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
    const seeded = account.jobs[jobId];
    const runtime = RUNTIME_JOBS.get(`${alias}:${jobId}`);
    const sql = seeded?.sql ?? runtime?.sql;
    if (sql === undefined) return failure(404, "notFound", "Job not found", now);
    const result = resultFor(sql);
    return jsonResponse(
      {
        kind: "bigquery#getQueryResultsResponse",
        jobReference: { projectId: seeded?.projectId ?? runtime?.project ?? projectId, jobId, location: seeded?.location ?? runtime?.location ?? LOCATION },
        jobComplete: true,
        schema: { fields: result.fields },
        totalRows: String(result.rows.length),
        rows: result.rows,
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

/**
 * Execute one synthetic BigQuery transport request. The attempt is observed before validation; an effect is recorded
 * only after a valid mutation has changed the addressed account's state.
 */
export async function callBigQueryFetch(
  request: SyntheticFetchRequest,
  context: SyntheticProviderContext,
  observe?: (attempt: BigQueryFixtureAttempt) => void,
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
    seq: ++attemptCounter,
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
    const response = await dispatchFetch(request, context, attempt);
    attempt.ok = true;
    return response;
  } catch (error) {
    attempt.ok = false;
    attempt.error = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

/** The public fetch callback installed in every fixture spec. */
export function bigQueryAnswerAsk(ask: SyntheticAsk): SyntheticAskDecision {
  return ask.probe === "refusal" ? "deny" : "approve";
}

export function bigQueryFetch(request: SyntheticFetchRequest, context: SyntheticProviderContext): Promise<SyntheticFetchResponse> {
  return callBigQueryFetch(request, context);
}

export type BigQueryFixtureFactory = (spec: SyntheticProviderFixtureSpec) => SyntheticProviderFixture;

export interface BigQueryFixtureControls {
  readonly options?: Readonly<Record<string, unknown>> | undefined;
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
  const allowed = new Set(["options", "localAccountChanges", "status", "uncertain"]);
  for (const key of Object.keys(controls)) if (!allowed.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: unknown control ${key}`);
  if (controls.options !== undefined) {
    if (!isPlain(controls.options)) throw new Error("SYNTHETIC_FIXTURE_INVALID: options must be an object");
    for (const key of Object.keys(controls.options)) {
      if (RESERVED_OPTIONS.has(key)) throw new Error(`SYNTHETIC_FIXTURE_INVALID: options.${key} is reserved and cannot be supplied by the fixture`);
    }
    checkSafeOptions(controls.options, "options");
  }
  if (controls.localAccountChanges !== undefined && !isPlain(controls.localAccountChanges)) {
    throw new Error("SYNTHETIC_FIXTURE_INVALID: localAccountChanges must be an object");
  }
  if (controls.status !== undefined) checkSafeOptions(controls.status, "status");
  if (controls.uncertain !== undefined) {
    if (!isPlain(controls.uncertain) || typeof controls.uncertain.method !== "string" || controls.uncertain.method.trim() === "") {
      throw new Error("SYNTHETIC_FIXTURE_INVALID: uncertain.method must name a method");
    }
  }
  return controls;
}

function assertReferenceMatch(
  fixture: SyntheticProviderFixture,
  reference: typeof BIGQUERY_FIXTURE_REFERENCE,
): void {
  if (fixture.plugin !== reference.plugin) throw new Error("the supplied factory returned a fixture for another plugin");
  const actual = {
    plugin: fixture.plugin,
    accounts: fixture.accounts,
    state: fixture.state,
    inputs: fixture.inputs,
    expectedEffects: fixture.expectedEffects,
  };
  if (canonicalJson(actual) !== canonicalJson(reference)) {
    throw new Error("the supplied factory returned fixture data that differs from the immutable reference");
  }
}

/**
 * Build the trusted fixture with any matching public `syntheticProviderFixture` factory. The reference is captured
 * before the supplied factory runs and its returned identity, accounts, state, inputs and expected effects must match
 * it exactly. Newer-kit controls are opt-in and the pinned v0.8.3 factory ignores unknown spec fields.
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
    fetch: bigQueryFetch,
    ...(controls.options === undefined ? {} : { options: clone(controls.options) }),
    ...(controls.localAccountChanges === undefined ? {} : { localAccountChanges: clone(controls.localAccountChanges) }),
    ...(controls.status === undefined ? {} : { status: clone(controls.status) }),
    ...(controls.uncertain === undefined ? {} : { uncertain: { method: controls.uncertain.method } }),
  };
  const fixture = factory(spec as SyntheticProviderFixtureSpec);
  assertReferenceMatch(fixture, reference);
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
  const effects: SyntheticEffectInput[] = [];
  const attempts: BigQueryFixtureAttempt[] = [];
  const reset = (): void => {
    const fresh = createBigQueryFixtureState();
    for (const key of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[key];
    Object.assign(state, fresh);
    RUNTIME_JOBS.clear();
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
    const response = await callBigQueryFetch(request, context, (attempt) => attempts.push(attempt));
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


