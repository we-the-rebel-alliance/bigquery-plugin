/**
 * Focused packed-entry host proofs for the BigQuery programmatic synthetic fixture.
 *
 * The tarball is produced once with `npm pack --ignore-scripts`, extracted, and its dist/index.js is byte-checked against
 * the committed bundle before being loaded by the pinned OpenCode 2.6.7 embedded SDK host. Activation uses queue with
 * resume:false, activation errors propagate, model fetch requests are counted and must be zero, and every provider call
 * goes only through the fixture transport in this process. No real provider, credential, network or model is used.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { manifest } from "../../src/manifest.js";
import {
  ADMIN_SQL,
  BIGQUERY_FIXTURE_NOW,
  type BigQueryFixtureAttempt,
  type BigQueryFixtureProvider,
  bigQueryAnswerAsk,
  CANCEL_JOB,
  clone,
  createBigQueryFixtureProvider,
  createBigQueryFixtureState,
  DATASET,
  DELETE_SQL,
  EXPORT_SQL,
  FIXTURE_EXPECTED_EFFECTS,
  FIXTURE_INPUTS,
  LOCATION,
  ORDER_ROWS,
  PROJECT,
  READ_JOB,
  RESTRICTED_SQL,
  SAVE_PATH,
  SHARE_SQL,
  SINCE,
  WORK_EVENT_1,
  WORK_EVENT_2,
  WRITE_SQL,
} from "../conformance/synthetic-fixture.js";
import { createRealHost, type HostWorkspace, hostWorkspace, type PermissionRule, type RealHost } from "../support/real-host.js";
import type { SyntheticBigQuery } from "../support/synthetic-bigquery.js";
import { effectProblems, stateProblems } from "../support/synthetic-effects.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const API = "https://bigquery.googleapis.com/bigquery/v2";
const USD_PER_TIB = 6.25;
const USD_1048576 = (1_048_576 / 2 ** 40) * USD_PER_TIB;
const DEFAULT_CAP = String(10 * 2 ** 30);
const RESTRICTED_CAP = String(2 * 2 ** 20);
const SEARCH_SQL = `SELECT table_catalog, table_schema, table_name, column_name, field_path, description FROM \`region-us\`.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS WHERE LOWER(table_name) LIKE @q OR LOWER(column_name) LIKE @q OR LOWER(IFNULL(description, '')) LIKE @q LIMIT 50`;
const PROFILE_SQL = [
  "SELECT 'order_id' AS column_name, COUNTIF(`order_id` IS NULL) AS nulls, APPROX_COUNT_DISTINCT(CAST(`order_id` AS STRING)) AS distinct_approx, CAST(MIN(`order_id`) AS STRING) AS min_value, CAST(MAX(`order_id`) AS STRING) AS max_value, TO_JSON(APPROX_QUANTILES(`order_id`, 4)) AS quantiles, TO_JSON(APPROX_TOP_COUNT(`order_id`, 5)) AS top_values FROM `alpha-analytics`.`sales`.`orders`",
  "UNION ALL",
  "SELECT 'order_date' AS column_name, COUNTIF(`order_date` IS NULL) AS nulls, APPROX_COUNT_DISTINCT(CAST(`order_date` AS STRING)) AS distinct_approx, CAST(MIN(`order_date`) AS STRING) AS min_value, CAST(MAX(`order_date`) AS STRING) AS max_value, CAST(NULL AS STRING) AS quantiles, TO_JSON(APPROX_TOP_COUNT(`order_date`, 5)) AS top_values FROM `alpha-analytics`.`sales`.`orders`",
  "UNION ALL",
  "SELECT 'total' AS column_name, COUNTIF(`total` IS NULL) AS nulls, APPROX_COUNT_DISTINCT(CAST(`total` AS STRING)) AS distinct_approx, CAST(MIN(`total`) AS STRING) AS min_value, CAST(MAX(`total`) AS STRING) AS max_value, TO_JSON(APPROX_QUANTILES(`total`, 4)) AS quantiles, TO_JSON(APPROX_TOP_COUNT(`total`, 5)) AS top_values FROM `alpha-analytics`.`sales`.`orders`",
].join("\n");

let packRoot = "";
let packedEntry = "";
let packedHash = "";
let committedHash = "";

beforeAll(() => {
  packRoot = mkdtempSync(join(tmpdir(), "bq-fixture-pack-"));
  const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packRoot], {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(output) as Array<{ filename?: string }>;
  const filename = parsed[0]?.filename;
  if (typeof filename !== "string") throw new Error("npm pack answered no filename");
  execFileSync("tar", ["-xzf", join(packRoot, filename), "-C", packRoot]);
  const directory = join(packRoot, "package");
  symlinkSync(join(REPO, "node_modules"), join(directory, "node_modules"), "dir");
  const repoBytes = readFileSync(join(REPO, "dist", "index.js"));
  const packedBytes = readFileSync(join(directory, "dist", "index.js"));
  committedHash = createHash("sha256").update(repoBytes).digest("hex");
  packedHash = createHash("sha256").update(packedBytes).digest("hex");
  if (committedHash !== packedHash) throw new Error("the packed dist/index.js differs from the committed bundle");
  packedEntry = join(directory, "dist", "index.js");
});

afterAll(() => {
  if (packRoot !== "") rmSync(packRoot, { recursive: true, force: true });
});

const hosts: RealHost[] = [];
const workspaces: HostWorkspace[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.close();
  while (workspaces.length > 0) workspaces.pop()!.close();
});

function workspaceFor(aliases: readonly ("work" | "personal" | "fixturetemp")[]): HostWorkspace {
  const workspace = hostWorkspace(
    aliases.map((alias) => ({
      alias,
      email: alias === "fixturetemp" ? "fixturetemp@example.test" : `${alias}@example.test`,
      level: alias === "fixturetemp" ? "read" : "write",
    })),
  );
  workspaces.push(workspace);
  return workspace;
}

function optionsFor(workspace: HostWorkspace): Record<string, unknown> {
  return {
    access: "all",
    accounts: {
      work: { mode: "interactive", billingProject: PROJECT, location: LOCATION },
      personal: { mode: "interactive", billingProject: PROJECT, location: LOCATION },
    },
    savedQueries: { revenue: { sql: `SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\`` } },
    resultsDir: join(workspace.root, "results"),
    allowedRoots: [workspace.root],
  };
}

const ASK_METHODS = [
  "write",
  "export",
  "share",
  "delete",
  "admin",
  "cancel",
  "save",
  "revoke",
  "query",
  "profile",
  "table",
  "search",
  "saved_read",
  "query_read",
  "run_query",
  "accounts_add",
  "accounts_remove",
];

const ASK_RULES: readonly PermissionRule[] = ASK_METHODS.map((method) => ({ action: `bigquery.${method}`, resource: "*", effect: "ask" }));

async function startHost(workspace: HostWorkspace, provider: BigQueryFixtureProvider, rules: readonly PermissionRule[] = ASK_RULES, options = optionsFor(workspace)): Promise<RealHost> {
  const host = await createRealHost({
    workspace,
    backend: provider as unknown as SyntheticBigQuery,
    options,
    sessionRules: rules,
    entry: packedEntry,
  });
  hosts.push(host);
  return host;
}

function expectedResources(method: string, account: string): readonly string[] {
  const entry = manifest.methods[method as keyof typeof manifest.methods] as { operations?: readonly string[] } | undefined;
  if (entry === undefined) throw new Error(`manifest has no method ${method}`);
  const operations = entry.operations ?? [];
  return operations.length === 0 ? [`${account}:*`] : operations.map((operation) => `${account}:${operation}`);
}

interface ExpectedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly applied?: boolean;
}

function headersJson(alias: "work" | "personal" = "work"): Record<string, string> {
  return { authorization: `Bearer synthetic-bigquery-${alias}`, accept: "application/json", "content-type": "application/json" };
}

function headersGet(alias: "work" | "personal" = "work"): Record<string, string> {
  return { authorization: `Bearer synthetic-bigquery-${alias}`, accept: "application/json" };
}

function dryRequest(sql: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION },
      configuration: { query: { query: sql, useLegacySql: false, useQueryCache: false }, dryRun: true },
    }),
  };
}

function runRequest(options: { readonly sql: string; readonly jobId: string; readonly tool: string; readonly maxBytes: string; readonly timeoutMs: string; readonly sessionHash: string; readonly alias?: "work" | "personal"; readonly useQueryCache?: boolean }): ExpectedRequest {
  const alias = options.alias ?? "work";
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, jobId: options.jobId, location: LOCATION },
      configuration: {
        query: { query: options.sql, useLegacySql: false, useQueryCache: options.useQueryCache === true, maximumBytesBilled: options.maxBytes },
        dryRun: false,
        jobTimeoutMs: options.timeoutMs,
        labels: { oc_plugin: "bigquery-plugin", oc_tool: options.tool, oc_session: options.sessionHash },
      },
    }),
    applied: true,
  };
}

function getJobRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/jobs/${jobId}?location=${LOCATION}`, headers: headersGet(alias), body: "" };
}

function resultsRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/queries/${jobId}?timeoutMs=0&maxResults=10000&location=${LOCATION}&formatOptions.useInt64Timestamp=true`,
    headers: headersGet(alias),
    body: "",
  };
}

function cancelRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs/${jobId}/cancel?location=${LOCATION}`,
    headers: headersGet(alias),
    body: "",
    applied: true,
  };
}

function tableGetRequest(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/datasets/${DATASET}/tables/${tableId}`, headers: headersGet(alias), body: "" };
}

function rowPolicyRequest(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/datasets/${DATASET}/tables/${tableId}/rowAccessPolicies?pageSize=1000`, headers: headersGet(alias), body: "" };
}

function tableRequests(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest[] {
  return [tableGetRequest(tableId, alias), rowPolicyRequest(tableId, alias)];
}

function queryResultsRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return readResultsRequest(jobId, 30000, 51, alias);
}

function readResultsRequest(jobId: string, timeoutMs: number, maxResults: number, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/queries/${jobId}?timeoutMs=${timeoutMs}&maxResults=${maxResults}&location=${LOCATION}&formatOptions.useInt64Timestamp=true`,
    headers: headersGet(alias),
    body: "",
  };
}

function searchDryRequest(alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION },
      configuration: {
        query: {
          query: SEARCH_SQL,
          useLegacySql: false,
          queryParameters: [{ name: "q", parameterType: { type: "STRING" }, parameterValue: { value: "%orders%" } }],
          parameterMode: "NAMED",
          useQueryCache: false,
        },
        dryRun: true,
      },
    }),
  };
}

function searchRunRequest(jobId: string, sessionHash: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, jobId, location: LOCATION },
      configuration: {
        query: {
          query: SEARCH_SQL,
          useLegacySql: false,
          queryParameters: [{ name: "q", parameterType: { type: "STRING" }, parameterValue: { value: "%orders%" } }],
          parameterMode: "NAMED",
          useQueryCache: true,
          maximumBytesBilled: DEFAULT_CAP,
        },
        dryRun: false,
        jobTimeoutMs: "600000",
        labels: { oc_plugin: "bigquery-plugin", oc_tool: "search", oc_session: sessionHash },
      },
    }),
  };
}

function listDatasetsRequest(project: string, maxResults: number, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${project}/datasets?maxResults=${maxResults}`, headers: headersGet(alias), body: "" };
}

function listTablesRequest(maxResults: number, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/datasets/${DATASET}/tables?maxResults=${maxResults}`, headers: headersGet(alias), body: "" };
}

function listRoutinesRequest(maxResults: number, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/datasets/${DATASET}/routines?maxResults=${maxResults}&readMask=routineType%2Clanguage%2CremoteFunctionOptions%2CdefinitionBody%2Carguments`,
    headers: headersGet(alias),
    body: "",
  };
}

function listJobsRequest(maxResults: number, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/jobs?allUsers=false&projection=FULL&maxResults=${maxResults}`, headers: headersGet(alias), body: "" };
}

function jobListRequest(stateFilter: string, minCreationTime: number, alias: "work" | "personal" = "work", maxCreationTime?: number): ExpectedRequest {
  const max = maxCreationTime === undefined ? "" : `&maxCreationTime=${maxCreationTime}`;
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/jobs?allUsers=false&projection=FULL&maxResults=100&stateFilter=${stateFilter}&minCreationTime=${minCreationTime}${max}`,
    headers: headersGet(alias),
    body: "",
  };
}

function jobIdOf(attempts: readonly BigQueryFixtureAttempt[], label: string): string {
  const run = attempts.find((attempt) => {
    const body = attempt.json as { configuration?: { dryRun?: boolean; query?: { maximumBytesBilled?: string } } } | undefined;
    return attempt.method === "POST" && attempt.url === `${API}/projects/${PROJECT}/jobs` && body?.configuration?.dryRun === false;
  });
  if (run === undefined) throw new Error(`${label}: no run attempt`);
  const body = run.json as { jobReference?: { jobId?: unknown } };
  const jobId = body.jobReference?.jobId;
  if (typeof jobId !== "string" || !/^oc_[0-9a-f-]{36}$/.test(jobId)) throw new Error(`${label}: run attempt has no job id`);
  return jobId;
}

function readRunRequest(options: { readonly sql: string; readonly jobId: string; readonly tool: string; readonly maxBytes: string; readonly timeoutMs: string; readonly sessionHash: string; readonly alias?: "work" | "personal" }): ExpectedRequest {
  return { ...runRequest({ ...options, useQueryCache: true }), applied: false };
}

function previewRequests(preview: string, sql?: string, alias: "work" | "personal" = "work"): ExpectedRequest[] {
  if (preview === "plan_cancel") return [getJobRequest(CANCEL_JOB, alias)];
  if (preview === "plan_save") return [getJobRequest(READ_JOB, alias), resultsRequest(READ_JOB, alias)];
  if (preview === "plan_revoke") return [];
  if (sql === undefined) throw new Error(`no SQL for ${preview}`);
  if (preview === "plan_export" || preview === "plan_delete") return [dryRequest(sql, alias), ...tableRequests("orders", alias)];
  if (preview === "plan_query") return [dryRequest(sql, alias), ...tableRequests("restricted_orders", alias)];
  return [dryRequest(sql, alias)];
}

function assertRequests(attempts: readonly BigQueryFixtureAttempt[], expected: readonly ExpectedRequest[], label: string): void {
  expect(attempts.length, `${label} request count; got ${attempts.map((attempt) => `${attempt.method} ${attempt.url} ${attempt.body}`).join(" | ")}`).toBe(expected.length);
  for (const [index, want] of expected.entries()) {
    const got = attempts[index]!;
    expect(got.alias, `${label} request ${index} alias`).toBe(want.headers.authorization?.endsWith("-personal") ? "personal" : "work");
    expect(got.contextAccount, `${label} request ${index} context account`).toBe(got.alias);
    expect(got.ok, `${label} request ${index} accepted`).toBe(true);
    expect(got.applied, `${label} request ${index} applied`).toBe(want.applied === true);
    expect({ method: got.method, url: got.url, headers: got.headers, body: got.body }, `${label} request ${index} complete request`).toEqual({
      method: want.method,
      url: want.url,
      headers: want.headers,
      body: want.body,
    });
  }
}

async function freshAsk(
  host: RealHost,
  method: string,
  account: string,
  decision: "approve" | "deny",
  action: (options: NonNullable<Parameters<RealHost["call"]>[3]>) => Promise<{ ok: boolean; output?: unknown; code?: string; message?: string }>,
) {
  const expectedAsk = { action: `bigquery.${method}`, resources: expectedResources(method, account), decision };
  const start = host.asked.length;
  const answer = await action({ expectedAsk });
  const asked = host.asked.slice(start);
  expect(asked, `${method} fresh ask count`).toHaveLength(1);
  expect(asked[0], `${method} fresh ask`).toMatchObject(expectedAsk);
  return answer;
}

function sessionHashOf(sessionID: string): string {
  return createHash("sha256").update(sessionID, "utf8").digest("hex").slice(0, 16);
}

interface JobListFilter {
  readonly stateFilter: string | null;
  readonly minCreationTime: string | null;
  readonly maxCreationTime: string | null;
  readonly allUsers: string | null;
  readonly projection: string | null;
  readonly maxResults: string | null;
}

function jobListFilters(attempts: readonly BigQueryFixtureAttempt[], label: string): JobListFilter[] {
  return attempts.map((attempt, index) => {
    const url = new URL(attempt.url);
    expect(attempt.method, `${label} attempt ${index} method`).toBe("GET");
    expect(url.pathname, `${label} attempt ${index} path`).toBe(`/bigquery/v2/projects/${PROJECT}/jobs`);
    expect(attempt.ok, `${label} attempt ${index} accepted`).toBe(true);
    expect(attempt.applied, `${label} attempt ${index} applied`).toBe(false);
    return {
      stateFilter: url.searchParams.get("stateFilter"),
      minCreationTime: url.searchParams.get("minCreationTime"),
      maxCreationTime: url.searchParams.get("maxCreationTime"),
      allUsers: url.searchParams.get("allUsers"),
      projection: url.searchParams.get("projection"),
      maxResults: url.searchParams.get("maxResults"),
    };
  });
}

function expectedJobList(stateFilter: string, minCreationTime: number, maxCreationTime?: number): JobListFilter {
  return {
    stateFilter,
    minCreationTime: String(minCreationTime),
    maxCreationTime: maxCreationTime === undefined ? null : String(maxCreationTime),
    allUsers: "false",
    projection: "FULL",
    maxResults: "100",
  };
}

function savedRows(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The SDK probes local model servers on activation; all such probes were refused offline and no model inference ran. */
function assertNoModelStarted(inspection: { readonly offlineRequests: readonly string[] }, label: string): void {
  const localProbe = /^http:\/\/127\.0\.0\.1:\d+\/(?:api\/v1\/models|api\/tags|health)$/;
  for (const url of inspection.offlineRequests) {
    expect(url, `${label}: unexpected model/network request ${url}`).toMatch(localProbe);
  }
}

const EXPECTED_SAVED_ROWS = [
  { order_id: 1, order_date: "2026-11-19", total: "120.50" },
  { order_id: 2, order_date: "2026-11-20", total: "80.25" },
];
const EXPECTED_SAVED_TEXT = `${EXPECTED_SAVED_ROWS.map((row) => JSON.stringify(row)).join("\n")}\n`;
const PLAN_COST_BOUND = { usd_micros: 61036, kind: "bound" };

function expectedPlanAnswer(entry: { readonly preview: string; readonly commit: string; readonly sql?: string }, savePath: string, planId: string): Record<string, unknown> {
  const usd = USD_1048576;
  const plan = entry.preview;
  if (plan === "plan_cancel") {
    return {
      planId,
      method: "cancel",
      output: { job: { project: PROJECT, jobId: CANCEL_JOB, location: LOCATION }, jobState: "RUNNING", trust: "untrusted" },
      changes: [`Cancel the job ${CANCEL_JOB} in ${PROJECT}.`],
      trust: "untrusted",
    };
  }
  if (plan === "plan_save") {
    return {
      planId,
      method: "save",
      output: { path: savePath, format: "jsonl", job: { project: PROJECT, jobId: READ_JOB, location: LOCATION }, rows: 2, trust: "untrusted" },
      changes: [`Write the result of job ${READ_JOB} to ${savePath} as jsonl.`],
      trust: "untrusted",
    };
  }
  if (plan === "plan_revoke") {
    return {
      planId,
      method: "revoke",
      output: { account: "work", revoked: true },
      changes: ['Revoke the local BigQuery sign-in state for account "work" only.'],
      cost: "Revoking local sign-in state is free.",
      trust: "untrusted",
    };
  }
  const base = {
    kind: "plan",
    category: entry.commit,
    statementType: "",
    sql: entry.sql,
    project: PROJECT,
    location: LOCATION,
    targets: [] as string[],
    referenced: [] as string[],
    bytes: 0,
    accuracy: "PRECISE",
    usd: 0,
    costBasis: "list-price-estimate",
    capBytes: 10 * 2 ** 30,
    budget: { capBytes: 10 * 2 ** 30 },
    bound: "The cap bounds this statement.",
  };
  if (plan === "plan_write") {
    return {
      planId,
      method: "write",
      output: { ...base, statementType: "CREATE_TABLE", targets: [`${PROJECT}.${DATASET}.orders_copy`] },
      changes: [`${PROJECT}.${DATASET}.orders_copy`],
      cost: PLAN_COST_BOUND,
      trust: "untrusted",
    };
  }
  if (plan === "plan_export") {
    return {
      planId,
      method: "export",
      output: {
        ...base,
        statementType: "EXPORT_DATA",
        referenced: [`${PROJECT}.${DATASET}.orders`],
        exportUri: "gs://alpha-analytics-exports/orders-*.csv",
        exportUris: ["gs://alpha-analytics-exports/orders-*.csv"],
        bytes: 1_048_576,
        usd,
      },
      changes: ["Export to gs://alpha-analytics-exports/orders-*.csv."],
      cost: PLAN_COST_BOUND,
      trust: "untrusted",
    };
  }
  if (plan === "plan_share") {
    return {
      planId,
      method: "share",
      output: {
        ...base,
        statementType: "GRANT_ON_TABLE",
        targets: [`${PROJECT}.${DATASET}.orders`],
        grants: [{ action: "GRANT", roles: ["roles/bigquery.dataViewer"], members: ["domain:example.test"] }],
      },
      changes: [`${PROJECT}.${DATASET}.orders`, "Grant roles/bigquery.dataViewer to domain:example.test."],
      cost: PLAN_COST_BOUND,
      trust: "untrusted",
    };
  }
  if (plan === "plan_delete") {
    return {
      planId,
      method: "delete",
      output: { ...base, statementType: "DELETE", targets: [`${PROJECT}.${DATASET}.orders`], referenced: [`${PROJECT}.${DATASET}.orders`], bytes: 1_048_576, usd },
      changes: [`${PROJECT}.${DATASET}.orders`],
      cost: PLAN_COST_BOUND,
      trust: "untrusted",
    };
  }
  if (plan === "plan_admin") {
    return {
      planId,
      method: "admin",
      output: {
        ...base,
        statementType: "CREATE_RESERVATION",
        bound: "The reason you gave: the synthetic conformance fixture",
        reason: "the synthetic conformance fixture",
      },
      changes: [],
      cost: PLAN_COST_BOUND,
      trust: "untrusted",
    };
  }
  throw new Error(`no expected preview for ${plan}`);
}

describe("the packed entry over the BigQuery synthetic fixture transport", () => {
  test("byte-checks the packed entry and proves all eight actions with exact traces, fresh asks, denial, approval, replay and local effects", { timeout: 300_000 }, async () => {
    expect(packedHash).toBe(committedHash);
    expect(packedHash).toMatch(/^[0-9a-f]{64}$/);
    let workspace = workspaceFor(["work", "personal"]);
    let provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    expect(host.pid).toBeGreaterThan(0);
    let firstActivation = true;

    const actionData: readonly {
      readonly preview: string;
      readonly commit: string;
      readonly sql?: string;
      readonly category?: string;
      readonly tool?: string;
      readonly cap?: string;
      readonly timeoutMs?: string;
      readonly status?: string;
      readonly bytesProcessed?: number;
      readonly bytesBilled?: number;
      readonly extraOutput?: Record<string, unknown>;
    }[] = [
      { preview: "plan_write", commit: "write", sql: WRITE_SQL, category: "write", tool: "write", cap: DEFAULT_CAP, timeoutMs: "600000", status: "CREATE_TABLE", bytesProcessed: 0, bytesBilled: 1_048_576, extraOutput: { ddlOperation: "CREATE" } },
      { preview: "plan_export", commit: "export", sql: EXPORT_SQL, category: "export", tool: "export", cap: DEFAULT_CAP, timeoutMs: "600000", status: "EXPORT_DATA", bytesProcessed: 1_048_576, bytesBilled: 1_048_576 },
      { preview: "plan_share", commit: "share", sql: SHARE_SQL, category: "share", tool: "share", cap: DEFAULT_CAP, timeoutMs: "600000", status: "GRANT_ON_TABLE", bytesProcessed: 0, bytesBilled: 1_048_576 },
      { preview: "plan_delete", commit: "delete", sql: DELETE_SQL, category: "delete", tool: "delete", cap: DEFAULT_CAP, timeoutMs: "600000", status: "DELETE", bytesProcessed: 1_048_576, bytesBilled: 1_048_576, extraOutput: { affectedRows: 1 } },
      { preview: "plan_admin", commit: "admin", sql: ADMIN_SQL, category: "admin", tool: "admin", cap: DEFAULT_CAP, timeoutMs: "600000", status: "CREATE_RESERVATION", bytesProcessed: 0, bytesBilled: 0 },
      { preview: "plan_cancel", commit: "cancel" },
      { preview: "plan_save", commit: "save" },
    ];

    for (const entry of actionData) {
      if (!firstActivation) {
        await host.close();
        hosts.pop();
        workspace.close();
        workspaces.pop();
        workspace = workspaceFor(["work", "personal"]);
        provider = createBigQueryFixtureProvider();
        host = await startHost(workspace, provider);
      }
      const warm = await host.call("status", {}, "approve");
      expect(warm.ok, warm.message ?? "").toBe(true);
      const warmAccounts = await host.call("accounts_list", {}, "approve");
      expect(warmAccounts.ok, warmAccounts.message ?? "").toBe(true);
      if (firstActivation) {
        assertNoModelStarted(await host.inspect(), "model-free activation");
        firstActivation = false;
      }
      provider.clearEvidence();
      const savePath = join(workspace.root, SAVE_PATH);
      if (existsSync(savePath)) rmSync(savePath, { force: true });
      const input = { account: "work", ...clone(FIXTURE_INPUTS[entry.preview as keyof typeof FIXTURE_INPUTS]) } as Record<string, unknown>;
      const stateBefore = clone(provider.state);
      const attemptsBefore = provider.attempts.length;

      const invalid = await host.call(entry.preview, { ...input, __undeclared_argument: "sentinel" }, "approve");
      expect(invalid.ok, `${entry.preview} undeclared argument`).toBe(false);
      expect(provider.state, `${entry.preview} invalid preview state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.preview} invalid preview effects`).toEqual([]);
      expect(provider.attempts, `${entry.preview} invalid preview attempts`).toHaveLength(attemptsBefore);

      const preview = await host.call(entry.preview, input, "approve");
      expect(preview.ok, `${entry.preview}: ${preview.message ?? ""}`).toBe(true);
      if (!preview.ok) continue;
      const plan = preview.output as Record<string, unknown>;
      expect(plan["method"]).toBe(entry.commit);
      expect(plan["trust"]).toBe("untrusted");
      expect(typeof plan["planId"]).toBe("string");
      expect(String(plan["planId"]).length).toBeGreaterThan(0);
      const planId = String(plan["planId"]);
      expect(plan, `${entry.preview} complete preview answer`).toEqual(expectedPlanAnswer(entry, savePath, planId));
      expect(provider.state, `${entry.preview} preview changed state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.preview} preview recorded effects`).toEqual([]);
      const previewExpected = previewRequests(entry.preview, entry.sql);
      assertRequests(provider.attempts.slice(attemptsBefore), previewExpected, entry.preview);
      if (entry.preview === "plan_save") expect(existsSync(savePath), "plan_save writes no file").toBe(false);
      if (entry.preview === "plan_revoke") {
        expect(existsSync(savePath), "plan_revoke writes no file").toBe(false);
      }

      const attemptsAfterPreview = provider.attempts.length;
      const rejected = await freshAsk(host, entry.commit, "work", "deny", (options) => host.call(entry.commit, { planId }, "deny", options));
      expect(rejected.ok, `${entry.commit} declined`).toBe(false);
      expect(rejected.code, entry.commit).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.commit} declined state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.commit} declined effects`).toEqual([]);
      expect(provider.attempts, `${entry.commit} declined attempts`).toHaveLength(attemptsAfterPreview);
      if (entry.preview === "plan_save") expect(existsSync(savePath), "declined save writes no file").toBe(false);

      const approved = await freshAsk(host, entry.commit, "work", "approve", (options) => host.call(entry.commit, { planId }, "approve", options));
      expect(approved.ok, `${entry.commit} approved: ${approved.message ?? ""}`).toBe(true);
      if (!approved.ok) continue;

      const commitAttempts = provider.attempts.slice(attemptsAfterPreview);
      if (entry.preview === "plan_cancel") {
        assertRequests(commitAttempts, [getJobRequest(CANCEL_JOB), cancelRequest(CANCEL_JOB)], entry.commit);
        expect(provider.effects).toHaveLength(1);
        expect(effectProblems(provider.effects, stateBefore, provider.state, FIXTURE_EXPECTED_EFFECTS["cancel"]), "cancel effects/state").toEqual([]);
        expect(approved.output).toEqual({
          output: { job: { project: PROJECT, jobId: CANCEL_JOB, location: LOCATION }, jobState: "DONE", trust: "untrusted" },
          trust: "untrusted",
        });
      } else if (entry.preview === "plan_save") {
        assertRequests(commitAttempts, [getJobRequest(READ_JOB), resultsRequest(READ_JOB)], entry.commit);
        expect(provider.effects, "save records no provider effect").toEqual([]);
        expect(provider.state, "save changes no provider state").toEqual(stateBefore);
        expect(existsSync(savePath), "approved save writes its file").toBe(true);
        const expectedHash = createHash("sha256").update(EXPECTED_SAVED_TEXT).digest("hex");
        expect(readFileSync(savePath, "utf8"), "exact saved file tree").toBe(EXPECTED_SAVED_TEXT);
        expect(savedRows(savePath)).toEqual(EXPECTED_SAVED_ROWS);
        expect(sha256File(savePath)).toBe(expectedHash);
        expect(readdirSync(workspace.root).filter((name) => name === SAVE_PATH || name.startsWith(`${SAVE_PATH}.`))).toEqual([SAVE_PATH]);
        expect(readdirSync(workspace.root).filter((name) => name.endsWith(".part"))).toEqual([]);
        expect(approved.output).toEqual({
          output: { path: savePath, rows: 2, bytes: Buffer.byteLength(EXPECTED_SAVED_TEXT), sha256: expectedHash, trust: "untrusted" },
          trust: "untrusted",
        });
        expect(provider.state.accounts.personal, "save sibling isolation").toEqual(stateBefore.accounts.personal);
      } else {
        const commitDry = dryRequest(entry.sql!);
        const runAttempt = commitAttempts.find((attempt) => {
          const body = attempt.json as { configuration?: { dryRun?: boolean } } | undefined;
          return attempt.method === "POST" && attempt.url === `${API}/projects/${PROJECT}/jobs` && body?.configuration?.dryRun === false;
        });
        expect(runAttempt, `${entry.commit} run attempt`).toBeDefined();
        const body = JSON.parse(runAttempt!.body) as { jobReference: { jobId: string } };
        const jobId = body.jobReference.jobId;
        expect(jobId).toMatch(/^oc_[0-9a-f-]+$/);
        const expansion = entry.commit === "export" || entry.commit === "delete" ? [tableGetRequest("orders")] : [];
        assertRequests(
          commitAttempts,
          [commitDry, ...expansion, runRequest({ sql: entry.sql!, jobId, tool: entry.tool!, maxBytes: entry.cap!, timeoutMs: entry.timeoutMs!, sessionHash: sessionHashOf(host.sessionID) })],
          entry.commit,
        );
        expect(provider.effects, `${entry.commit} effect count`).toHaveLength(1);
        expect(effectProblems(provider.effects, stateBefore, provider.state, FIXTURE_EXPECTED_EFFECTS[entry.commit]), `${entry.commit} effects/state`).toEqual([]);
        expect(provider.state.accounts.personal, `${entry.commit} sibling isolation`).toEqual(stateBefore.accounts.personal);
        expect(provider.state.accounts.work, `${entry.commit} work changed`).not.toEqual(stateBefore.accounts.work);
        expect(approved.output).toEqual({
          output: {
            state: "done",
            category: entry.category,
            job: { project: PROJECT, jobId, location: LOCATION },
            ...(entry.extraOutput ?? {}),
            bytesProcessed: entry.bytesProcessed ?? 0,
            bytesBilled: entry.bytesBilled ?? 0,
            costUsd: (entry.bytesBilled ?? 0) === 0 ? 0 : USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            trust: "untrusted",
          },
          trust: "untrusted",
        });
        void entry.status;
      }

      const afterCommit = clone(provider.state);
      const effectsAfter = clone(provider.effects);
      const attemptsAfterCommit = provider.attempts.length;
      const savedContent = existsSync(savePath) ? readFileSync(savePath, "utf8") : undefined;
      const expectedHashForSave = createHash("sha256").update(EXPECTED_SAVED_TEXT).digest("hex");

      const replayRejected = await freshAsk(host, entry.commit, "work", "deny", (options) => host.call(entry.commit, { planId }, "deny", options));
      expect(replayRejected.ok, `${entry.commit} declined replay`).toBe(false);
      expect(replayRejected.code, entry.commit).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.commit} declined replay state`).toEqual(afterCommit);
      expect(provider.effects, `${entry.commit} declined replay effects`).toEqual(effectsAfter);
      expect(provider.attempts, `${entry.commit} declined replay attempts`).toHaveLength(attemptsAfterCommit);
      if (entry.preview === "plan_save") {
        expect(readFileSync(savePath, "utf8"), "declined save replay file tree").toBe(EXPECTED_SAVED_TEXT);
        expect(sha256File(savePath), "declined save replay hash").toBe(expectedHashForSave);
        expect(readdirSync(workspace.root).filter((name) => name === SAVE_PATH || name.startsWith(`${SAVE_PATH}.`))).toEqual([SAVE_PATH]);
      }

      const replay = await freshAsk(host, entry.commit, "work", "approve", (options) => host.call(entry.commit, { planId }, "approve", options));
      expect(replay.ok, `${entry.commit} replay: ${replay.message ?? ""}`).toBe(true);
      expect(replay.output, `${entry.commit} replay answer`).toEqual(approved.output);
      expect(provider.state, `${entry.commit} replay state`).toEqual(afterCommit);
      expect(provider.effects, `${entry.commit} replay effects`).toEqual(effectsAfter);
      expect(provider.attempts, `${entry.commit} replay attempts`).toHaveLength(attemptsAfterCommit);
      if (entry.preview === "plan_save" && savedContent !== undefined) {
        expect(readFileSync(savePath, "utf8"), "approved save replay bytes unchanged").toBe(EXPECTED_SAVED_TEXT);
        expect(readFileSync(savePath, "utf8"), "approved save replay equals before").toBe(savedContent);
        expect(sha256File(savePath), "approved save replay hash").toBe(expectedHashForSave);
        expect(readdirSync(workspace.root).filter((name) => name === SAVE_PATH || name.startsWith(`${SAVE_PATH}.`))).toEqual([SAVE_PATH]);
      }
      if (entry.preview === "plan_revoke" || entry.commit === "revoke") {
        expect(provider.attempts, `${entry.commit} replay attempts`).toHaveLength(attemptsAfterCommit);
      }
    }

    // Revoke is a local auth state change, with no provider call or provider effect. It removes only its own alias.
    provider.reset();
    const revokePlan = await host.call("plan_revoke", { account: "work" }, "approve");
    expect(revokePlan.ok, revokePlan.message ?? "").toBe(true);
    if (!revokePlan.ok) return;
    const revokePlanId = String((revokePlan.output as Record<string, unknown>)["planId"]);
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const revokeDenied = await freshAsk(host, "revoke", "work", "deny", (options) => host.call("revoke", { planId: revokePlanId }, "deny", options));
    expect(revokeDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    const beforeRevokeAccounts = await host.call("accounts_list", {}, "approve");
    expect(beforeRevokeAccounts.output).toEqual({
      accounts: [
        { account: "work", email: "work@example.test", mode: "interactive", level: "write", active: true },
        { account: "personal", email: "personal@example.test", mode: "interactive", level: "write", active: true },
      ],
      trust: "untrusted",
    });
    const revokeApproved = await freshAsk(host, "revoke", "work", "approve", (options) => host.call("revoke", { planId: revokePlanId }, "approve", options));
    expect(revokeApproved.ok, revokeApproved.message ?? "").toBe(true);
    expect(revokeApproved.output).toEqual({ output: { account: "work", revoked: true }, trust: "untrusted" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const accountsAfterRevoke = await host.call("accounts_list", {}, "approve");
    expect((accountsAfterRevoke.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account)).toEqual(["personal"]);
    const statusAfterRevoke = await host.call("status", {}, "approve");
    const statuses = (statusAfterRevoke.output as { accounts: { alias: string; state: string }[] }).accounts;
    expect(statuses.find((entry) => entry.alias === "work")?.state).toBe("needs_sign_in");
    expect(statuses.find((entry) => entry.alias === "personal")?.state).toBe("ready");
    const workAfterRevoke = await host.call("events_list", { account: "work", ...FIXTURE_INPUTS["events_list"] }, "approve");
    expect(workAfterRevoke).toMatchObject({ ok: false, code: "NEEDS_SIGN_IN" });
    expect(provider.attempts).toEqual([]);
    const personalStill = await host.call("events_list", { account: "personal", ...FIXTURE_INPUTS["events_list"] }, "approve");
    expect(personalStill.ok, personalStill.message ?? "").toBe(true);
    // Replaying the revoke plan returns the same answer with no new effects or integration changes.
    const revokeReplay = await freshAsk(host, "revoke", "work", "approve", (options) => host.call("revoke", { planId: revokePlanId }, "approve", options));
    expect(revokeReplay.ok, revokeReplay.message ?? "").toBe(true);
    expect(revokeReplay.output).toEqual(revokeApproved.output);
    expect(provider.effects).toEqual([]);
    expect((await host.call("accounts_list", {}, "approve")).output).toEqual({
      accounts: [{ account: "personal", email: "personal@example.test", mode: "interactive", level: "write", active: true }],
      trust: "untrusted",
    });
    provider.clearEvidence();

    // Reopen the host: the fixture state and sibling stay untouched, and no model was ever requested.
    const pid = host.pid;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(host.pid).not.toBe(pid);
    const reopenedStatus = await host.call("status", {}, "approve");
    const reopenedAccounts = (reopenedStatus.output as { accounts: { alias: string; state: string }[] }).accounts;
    expect(reopenedAccounts.find((entry) => entry.alias === "personal")?.state).toBe("ready");
    expect(provider.attempts, "revoke and restart never touched the provider").toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    assertNoModelStarted(await host.inspect(), "restart activation");
  });

  test("replays the stored result after a lost commit reply with no second provider dispatch or effect", { timeout: 180_000 }, async () => {
    const workspace = workspaceFor(["work", "personal"]);
    const provider = createBigQueryFixtureProvider();
    const host = await startHost(workspace, provider);
    const warm = await host.call("status", {}, "approve");
    expect(warm.ok, warm.message ?? "").toBe(true);
    const warmAccounts = await host.call("accounts_list", {}, "approve");
    expect(warmAccounts.ok, warmAccounts.message ?? "").toBe(true);
    provider.clearEvidence();
    const preview = await host.call("plan_write", { account: "work", ...FIXTURE_INPUTS["plan_write"] }, "approve");
    expect(preview.ok, preview.message ?? "").toBe(true);
    if (!preview.ok) return;
    const planId = String((preview.output as Record<string, unknown>)["planId"]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const attemptsAfterPreview = provider.attempts.length;

    const lost = await freshAsk(host, "write", "work", "approve", (options) =>
      host.call("write", { planId }, "approve", { ...options, loseReply: true }),
    );
    expect(lost).toMatchObject({ ok: false, code: "REPLY_LOST" });
    expect(provider.effects, "the accepted commit applied exactly one effect").toHaveLength(1);
    expect(effectProblems(provider.effects, createBigQueryFixtureState(), provider.state, FIXTURE_EXPECTED_EFFECTS["write"]), "lost reply write effect/state").toEqual([]);
    const commitAttempts = provider.attempts.slice(attemptsAfterPreview);
    const jobId = jobIdOf(commitAttempts, "lost write");
    assertRequests(
      commitAttempts,
      [
        dryRequest(WRITE_SQL),
        runRequest({ sql: WRITE_SQL, jobId, tool: "write", maxBytes: DEFAULT_CAP, timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
      ],
      "lost write commit",
    );
    const afterLostState = clone(provider.state);
    const afterLostEffects = clone(provider.effects);
    const afterLostAttempts = provider.attempts.length;

    // Replaying the stored plan returns the original result without another provider call or effect.
    const replay = await freshAsk(host, "write", "work", "approve", (options) => host.call("write", { planId }, "approve", options));
    expect(replay.ok, replay.message ?? "").toBe(true);
    expect(replay.output).toEqual({
      output: {
        state: "done",
        category: "write",
        job: { project: PROJECT, jobId, location: LOCATION },
        ddlOperation: "CREATE",
        bytesProcessed: 0,
        bytesBilled: 1_048_576,
        costUsd: USD_1048576,
        costBasis: "list-price-estimate",
        cacheHit: false,
        trust: "untrusted",
      },
      trust: "untrusted",
    });
    expect(provider.state, "replay left state unchanged").toEqual(afterLostState);
    expect(provider.effects, "replay applied no second effect").toEqual(afterLostEffects);
    expect(provider.attempts, "replay dispatched no second provider request").toHaveLength(afterLostAttempts);
  });

  test("proves six sources, ask-effect reads, run_query confirmation and replay, exact time filters and durable cursor continuation across restarts", { timeout: 300_000 }, async () => {
    const workspace = workspaceFor(["work", "personal"]);
    const provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    const warm = await host.call("status", {}, "approve");
    expect(warm.ok, warm.message ?? "").toBe(true);
    const warmAccounts = await host.call("accounts_list", {}, "approve");
    expect(warmAccounts.ok, warmAccounts.message ?? "").toBe(true);
    provider.clearEvidence();

    // All six sources read through the plugin and the synthetic transport without provider state changes.
    const isoNow = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const expectedEvents = [
      {
        source: "jobs",
        account: "work",
        external_id: `${PROJECT}:US:${WORK_EVENT_1}`,
        kind: "x-bigquery/job",
        occurred_at: "2026-11-20T08:01:40.000Z",
        thread: null,
        actors: [{ role: "author", id: "mailto:work@example.test" }],
        title: "SELECT: 1 MiB billed",
        text: "",
        url: `https://console.cloud.google.com/bigquery?project=${PROJECT}&j=${WORK_EVENT_1}&page=job_details&location=${LOCATION}`,
        labels: ["SELECT", "DONE", "query"],
        ids: { jobId: WORK_EVENT_1, projectId: PROJECT, location: LOCATION, datasetId: DATASET, tableId: "orders" },
        hash: "sha256:57a70942787624178e03857d56235cd8397d4ff050ffe2be238436fef1635173",
      },
      {
        source: "jobs",
        account: "work",
        external_id: `${PROJECT}:US:${WORK_EVENT_2}`,
        kind: "x-bigquery/job",
        occurred_at: "2026-11-20T08:31:40.000Z",
        thread: null,
        actors: [{ role: "author", id: "mailto:work@example.test" }],
        title: "CREATE_TABLE: 1 MiB billed",
        text: "",
        url: `https://console.cloud.google.com/bigquery?project=${PROJECT}&j=${WORK_EVENT_2}&page=job_details&location=${LOCATION}`,
        labels: ["CREATE_TABLE", "DONE", "write"],
        ids: { jobId: WORK_EVENT_2, projectId: PROJECT, location: LOCATION },
        hash: "sha256:d2124b0f82ec8072165f808ef0371648366560592ee33d141b2ca96ce60528fa",
      },
      {
        source: "jobs",
        account: "work",
        external_id: `${PROJECT}:US:${READ_JOB}`,
        kind: "x-bigquery/job",
        occurred_at: "2026-11-20T08:51:00.000Z",
        thread: null,
        actors: [{ role: "author", id: "mailto:work@example.test" }],
        title: "SELECT: 1 MiB billed",
        text: "",
        url: `https://console.cloud.google.com/bigquery?project=${PROJECT}&j=${READ_JOB}&page=job_details&location=${LOCATION}`,
        labels: ["SELECT", "DONE", "query"],
        ids: { jobId: READ_JOB, projectId: PROJECT, location: LOCATION, datasetId: DATASET, tableId: "orders" },
        hash: "sha256:5fb261d4b45a9bd53b04275c64e961476ee7a7cf7efbccf0e389905cf7459718",
      },
    ];
    const savedData = {
      columns: [
        { key: "c1", label: "order_id" },
        { key: "c2", label: "order_date" },
        { key: "c3", label: "total" },
      ],
      rows: [
        { c1: 1, c2: "2026-11-19", c3: "120.50" },
        { c1: 2, c2: "2026-11-20", c3: "80.25" },
      ],
    };
    const sources: readonly { readonly id: string; readonly method: string; readonly input: Record<string, unknown>; readonly verify: (output: Record<string, unknown>) => void; readonly expected: (attempts: readonly BigQueryFixtureAttempt[]) => ExpectedRequest[] }[] = [
      {
        id: "bigquery.jobs",
        method: "events_list",
        input: { account: "work", source: "jobs", since: SINCE, limit: 100 },
        verify: (output) => {
          expect(output).toEqual({
            source: "jobs",
            account: "work",
            owner: { id: "mailto:work@example.test", label: "work@example.test" },
            events: expectedEvents,
            cursor: expect.any(String),
            more: false,
            trust: "untrusted",
            plugin: "@we-the-rebel-alliance/bigquery-plugin",
            asOf: expect.stringMatching(isoNow),
          });
          expect(typeof output["cursor"]).toBe("string");
        },
        expected: () => {
          const floor = Date.parse(SINCE) - 24 * 60 * 60 * 1000;
          return [jobListRequest("PENDING", floor), jobListRequest("RUNNING", floor), jobListRequest("DONE", floor)];
        },
      },
      {
        id: "bigquery.datasets",
        method: "datasets_read",
        input: { account: "work", source: "datasets", scope: { projects: [PROJECT] } },
        verify: (output) => {
          expect(output).toEqual({
            data: { items: [{ id: `${PROJECT}.${DATASET}`, text: `${PROJECT}.${DATASET}`, note: "location US" }], editable: false },
            asOf: expect.stringMatching(isoNow),
            trust: "untrusted",
          });
        },
        expected: () => [listDatasetsRequest(PROJECT, 50)],
      },
      {
        id: "bigquery.tables",
        method: "tables_read",
        input: { account: "work", source: "tables", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
        verify: (output) => {
          expect(output).toEqual({
            data: {
              items: [
                { id: `${PROJECT}.${DATASET}.orders`, text: `${PROJECT}.${DATASET}.orders`, note: "TABLE" },
                { id: `${PROJECT}.${DATASET}.restricted_orders`, text: `${PROJECT}.${DATASET}.restricted_orders`, note: "TABLE" },
              ],
              editable: false,
            },
            asOf: expect.stringMatching(isoNow),
            trust: "untrusted",
          });
        },
        expected: () => [listTablesRequest(50)],
      },
      {
        id: "bigquery.routines",
        method: "routines_read",
        input: { account: "work", source: "routines", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
        verify: (output) => {
          expect(output).toEqual({
            data: {
              items: [{ id: `${PROJECT}.${DATASET}.routine_fn`, text: `${PROJECT}.${DATASET}.routine_fn`, note: "SCALAR_FUNCTION, SQL" }],
              editable: false,
            },
            asOf: expect.stringMatching(isoNow),
            trust: "untrusted",
          });
        },
        expected: () => [listRoutinesRequest(50)],
      },
      {
        id: "bigquery.saved",
        method: "saved_read",
        input: { account: "work", ...FIXTURE_INPUTS["saved_read"] },
        verify: (output) => {
          expect(output).toEqual({
            data: savedData,
            asOf: expect.stringMatching(isoNow),
            cost: { units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 },
            trust: "untrusted",
          });
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "saved_read");
          return [
            dryRequest(ORDERS_SQL),
            tableGetRequest("orders"),
            rowPolicyRequest("orders"),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "saved_read", maxBytes: "1073741824", timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 23000, 102),
          ];
        },
      },
      {
        id: "bigquery.query",
        method: "query_read",
        input: { account: "work", ...FIXTURE_INPUTS["query_read"] },
        verify: (output) => {
          expect(output).toEqual({
            data: savedData,
            asOf: expect.stringMatching(isoNow),
            cost: { units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 },
            trust: "untrusted",
          });
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "query_read");
          return [
            dryRequest(ORDERS_SQL),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "query_read", maxBytes: "1073741824", timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 23000, 102),
          ];
        },
      },
    ];
    for (const source of sources) {
      provider.clearEvidence();
      const stateBefore = clone(provider.state);
      const effectsBefore = provider.effects.length;
      const result = await host.call(source.method, source.input, "approve");
      expect(result.ok, `${source.id}: ${result.message ?? ""}`).toBe(true);
      if (!result.ok) continue;
      source.verify(result.output as Record<string, unknown>);
      assertRequests(provider.attempts, source.expected(provider.attempts), source.id);
      expect(provider.state, `${source.id} state changed`).toEqual(stateBefore);
      expect(provider.effects, `${source.id} recorded effects`).toHaveLength(effectsBefore);
    }
    provider.clearEvidence();
    const savedListState = clone(provider.state);
    const savedList = await host.call("saved_list", { account: "work", scope: { queries: ["revenue"] } }, "approve");
    expect(savedList.ok, savedList.message ?? "").toBe(true);
    expect(savedList.output).toEqual({ options: [{ id: "revenue", label: `revenue: SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\` - estimate ${usdEstimateLabel(1_048_576)} (list price)` }] });
    assertRequests(
      provider.attempts,
      [
        {
          method: "POST",
          url: `${API}/projects/${PROJECT}/queries`,
          headers: headersJson("work"),
          body: JSON.stringify({ query: ORDERS_SQL, useLegacySql: false, dryRun: true, maxResults: 0, location: LOCATION }),
        },
      ],
      "saved_list",
    );
    expect(provider.state).toEqual(savedListState);
    expect(provider.effects).toEqual([]);
    provider.clearEvidence();

    // Six ask-effect reads and the planned uncapped read pair: denied questions dispatch nothing, approvals read only.
    const expectedTableAnswer = {
      table: { project: PROJECT, dataset: DATASET, table: "orders" },
      type: "TABLE",
      columns: [
        { path: "order_id", type: "INT64", mode: "NULLABLE", policyTag: false },
        { path: "order_date", type: "DATE", mode: "NULLABLE", policyTag: false },
        { path: "total", type: "NUMERIC", mode: "NULLABLE", policyTag: false },
      ],
      rows: 2,
      bytes: 4096,
      modified: "2026-11-20T08:58:30.000Z",
      trust: "untrusted",
    };
    const readCases: readonly {
      readonly method: string;
      readonly input: Record<string, unknown>;
      readonly verify: (output: Record<string, unknown>, attempts: readonly BigQueryFixtureAttempt[]) => void;
      readonly expected: (attempts: readonly BigQueryFixtureAttempt[]) => ExpectedRequest[];
    }[] = [
      {
        method: "table",
        input: { account: "work", ...FIXTURE_INPUTS["table"] },
        verify: (output) => expect(output).toEqual(expectedTableAnswer),
        expected: () => [tableGetRequest("orders")],
      },
      {
        method: "search",
        input: { account: "work", ...FIXTURE_INPUTS["search"] },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "search");
          expect(output).toEqual({
            matches: [{ table: { project: PROJECT, dataset: DATASET, table: "orders" }, column: "order_id", where: "name" }],
            via: "region",
            bytesProcessed: 10_485_760,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            trust: "untrusted",
          });
          expect(jobId).toMatch(/^oc_/);
        },
        expected: (attempts) => [
          searchDryRequest(),
          searchRunRequest(jobIdOf(attempts, "search"), sessionHashOf(host.sessionID)),
          readResultsRequest(jobIdOf(attempts, "search"), 30000, 51),
        ],
      },
      {
        method: "query",
        input: { account: "work", ...FIXTURE_INPUTS["query"] },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "query");
          expect(output).toEqual({
            state: "done",
            columns: [
              { name: "order_id", type: "INT64" },
              { name: "order_date", type: "DATE" },
              { name: "total", type: "NUMERIC" },
            ],
            rows: [
              [1, "2026-11-19", "120.50"],
              [2, "2026-11-20", "80.25"],
            ],
            totalRows: 2,
            returned: 2,
            truncated: { rows: false, cells: false, bytes: false },
            bytesProcessed: 1_048_576,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            job: { project: PROJECT, jobId, location: LOCATION },
            trust: "untrusted",
          });
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "query");
          return [
            dryRequest(ORDERS_SQL),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "query", maxBytes: DEFAULT_CAP, timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 30000, 51),
          ];
        },
      },
      {
        method: "profile",
        input: { account: "work", ...FIXTURE_INPUTS["profile"] },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "profile");
          expect(output).toEqual({
            columns: [{ column: "order_id", nulls: 0, distinctApprox: 2, min: "1", max: "2", quantiles: [1, 1, 1, 1, 2], top: [[1, 1], [2, 1]] }],
            bytesProcessed: 1_048_576,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            job: { project: PROJECT, jobId, location: LOCATION },
            trust: "untrusted",
          });
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "profile");
          return [
            tableGetRequest("orders"),
            dryRequest(PROFILE_SQL),
            readRunRequest({ sql: PROFILE_SQL, jobId, tool: "profile", maxBytes: DEFAULT_CAP, timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 30000, 4),
          ];
        },
      },
      {
        method: "saved_read",
        input: { account: "work", ...FIXTURE_INPUTS["saved_read"] },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "saved_read");
          expect(output).toEqual({
            data: savedData,
            asOf: expect.stringMatching(isoNow),
            cost: { units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 },
            trust: "untrusted",
          });
          expect(jobId).toMatch(/^oc_/);
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "saved_read");
          return [
            dryRequest(ORDERS_SQL),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "saved_read", maxBytes: "1073741824", timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 23000, 102),
          ];
        },
      },
      {
        method: "query_read",
        input: { account: "work", ...FIXTURE_INPUTS["query_read"] },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "query_read");
          expect(output).toEqual({
            data: savedData,
            asOf: expect.stringMatching(isoNow),
            cost: { units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 },
            trust: "untrusted",
          });
          expect(jobId).toMatch(/^oc_/);
        },
        expected: (attempts) => {
          const jobId = jobIdOf(attempts, "query_read");
          return [
            dryRequest(ORDERS_SQL),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "query_read", maxBytes: "1073741824", timeoutMs: "600000", sessionHash: sessionHashOf(host.sessionID) }),
            readResultsRequest(jobId, 23000, 102),
          ];
        },
      },
    ];
    for (const entry of readCases) {
      provider.clearEvidence();
      const stateBefore = clone(provider.state);
      const denied = await freshAsk(host, entry.method, "work", "deny", (options) => host.call(entry.method, entry.input, "deny", options));
      expect(denied.ok, `${entry.method} denied`).toBe(false);
      expect(denied.code, entry.method).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.method} denied state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.method} denied effects`).toEqual([]);
      expect(provider.attempts, `${entry.method} denied attempts`).toEqual([]);

      const approved = await freshAsk(host, entry.method, "work", "approve", (options) => host.call(entry.method, entry.input, "approve", options));
      expect(approved.ok, `${entry.method} approved: ${approved.message ?? ""}`).toBe(true);
      if (!approved.ok) continue;
      entry.verify(approved.output as Record<string, unknown>, provider.attempts);
      assertRequests(provider.attempts, entry.expected(provider.attempts), entry.method);
      expect(provider.state, `${entry.method} read state changed`).toEqual(stateBefore);
      expect(provider.effects, `${entry.method} read recorded effect`).toEqual([]);
    }

    // plan_query -> run_query: preview dry run, deny and approve with fresh asks, exact effect/state, replay zero dispatch.
    provider.reset();
    const planQuery = await host.call("plan_query", { account: "work", ...FIXTURE_INPUTS["plan_query"] }, "approve");
    expect(planQuery.ok, planQuery.message ?? "").toBe(true);
    if (!planQuery.ok) return;
    const planQueryId = String((planQuery.output as Record<string, unknown>)["planId"]);
    assertRequests(provider.attempts, previewRequests("plan_query", RESTRICTED_SQL), "plan_query preview");
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const attemptsAfterPlan = provider.attempts.length;
    const runDenied = await freshAsk(host, "run_query", "work", "deny", (options) => host.call("run_query", { planId: planQueryId }, "deny", options));
    expect(runDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(provider.attempts).toHaveLength(attemptsAfterPlan);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const runApproved = await freshAsk(host, "run_query", "work", "approve", (options) => host.call("run_query", { planId: planQueryId }, "approve", options));
    expect(runApproved.ok, runApproved.message ?? "").toBe(true);
    if (!runApproved.ok) return;
    expect(provider.effects).toHaveLength(1);
    expect(effectProblems(provider.effects, createBigQueryFixtureState(), provider.state, FIXTURE_EXPECTED_EFFECTS["run_query"]), "run_query effects/state").toEqual([]);
    expect(provider.state.accounts.personal).toEqual(createBigQueryFixtureState().accounts.personal);
    const commitAttempts = provider.attempts.slice(attemptsAfterPlan);
    expect(commitAttempts).toHaveLength(4);
    expect(commitAttempts[2]?.applied).toBe(true);
    expect(commitAttempts[3]?.applied).toBe(false);
    const runBody = commitAttempts[2]?.json as { jobReference: { jobId: string } };
    expect(runBody.jobReference.jobId).toMatch(/^oc_/);
    assertRequests(
      commitAttempts,
      [
        dryRequest(RESTRICTED_SQL),
        tableGetRequest("restricted_orders"),
        runRequest({ sql: RESTRICTED_SQL, jobId: runBody.jobReference.jobId, tool: "run_query", maxBytes: RESTRICTED_CAP, timeoutMs: "120000", sessionHash: sessionHashOf(host.sessionID), useQueryCache: true }),
        queryResultsRequest(runBody.jobReference.jobId),
      ],
      "run_query commit",
    );
    expect(runApproved.output).toMatchObject({
      state: "done",
      job: { project: PROJECT, jobId: runBody.jobReference.jobId, location: LOCATION },
      bytesBilled: 1_048_576,
      costBasis: "list-price-estimate",
      trust: "untrusted",
    });
    const afterRun = clone(provider.state);
    const effectsAfterRun = clone(provider.effects);
    const attemptsAfterRun = provider.attempts.length;
    const runReplayDenied = await freshAsk(host, "run_query", "work", "deny", (options) => host.call("run_query", { planId: planQueryId }, "deny", options));
    expect(runReplayDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(provider.attempts).toHaveLength(attemptsAfterRun);
    const runReplay = await freshAsk(host, "run_query", "work", "approve", (options) => host.call("run_query", { planId: planQueryId }, "approve", options));
    expect(runReplay.ok).toBe(true);
    expect(runReplay.output).toEqual(runApproved.output);
    expect(provider.state).toEqual(afterRun);
    expect(provider.effects).toEqual(effectsAfterRun);
    expect(provider.attempts).toHaveLength(attemptsAfterRun);

    // Durable cursor: two nonempty distinguishable pages across restarts, wrong alias/owner refusals, then final cursor.
    provider.reset();
    await host.call("accounts_list", {}, "approve");
    provider.clearEvidence();
    const firstPage = await host.call("events_list", { account: "work", source: "jobs", since: SINCE, limit: 1 }, "approve");
    expect(firstPage.ok, firstPage.message ?? "").toBe(true);
    if (!firstPage.ok) return;
    const p1 = firstPage.output as { events: { external_id: string; occurred_at: string }[]; cursor: string; more: boolean; owner: { id: string } };
    expect(p1.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${READ_JOB}`]);
    expect(p1.more).toBe(true);
    expect(p1.owner.id).toBe("mailto:work@example.test");
    expect(typeof p1.cursor).toBe("string");
    const floor = Date.parse(SINCE) - 24 * 60 * 60 * 1000;
    expect(jobListFilters(provider.attempts, "page1"), "page1 exact ordered filters").toEqual([
      expectedJobList("PENDING", floor),
      expectedJobList("RUNNING", floor),
      expectedJobList("DONE", floor),
    ]);

    // Wrong alias and wrong scope are refused before any provider call, state change or effect.
    provider.clearEvidence();
    const refusalState = clone(provider.state);
    const wrongAlias = await host.call("events_list", { account: "personal", source: "jobs", cursor: p1.cursor }, "approve");
    expect(wrongAlias).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);
    const wrongScope = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor, scope: { projects: [PROJECT] } }, "approve");
    expect(wrongScope).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);

    // Owner swap on the same alias is refused before any provider call; restoring the owner resumes the same cursor.
    workspace.credentials.get("work")!.email = "other@example.test";
    const wrongOwner = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor }, "approve");
    expect(wrongOwner).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);
    workspace.credentials.get("work")!.email = "work@example.test";

    // Restart in a fresh process and resume the same cursor: page two is nonempty and distinguishable.
    const firstPid = host.pid;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(host.pid).not.toBe(firstPid);
    await host.call("accounts_list", {}, "approve");
    provider.clearEvidence();
    const secondPage = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor, limit: 1 }, "approve");
    expect(secondPage.ok, secondPage.message ?? "").toBe(true);
    if (!secondPage.ok) return;
    const p2 = secondPage.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    expect(p2.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${WORK_EVENT_2}`]);
    expect(p2.more).toBe(true);
    expect(p2.cursor).not.toBe(p1.cursor);
    expect(p2.events[0]?.external_id).not.toBe(p1.events[0]?.external_id);
    expect(jobListFilters(provider.attempts, "page2"), "page2 exact resumed filter").toEqual([
      expectedJobList("DONE", floor, BIGQUERY_FIXTURE_NOW - 600_000),
    ]);

    // Restart again and drain the remaining seeded event to a final cursor.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    await host.call("accounts_list", {}, "approve");
    provider.clearEvidence();
    const thirdPage = await host.call("events_list", { account: "work", source: "jobs", cursor: p2.cursor, limit: 100 }, "approve");
    expect(thirdPage.ok, thirdPage.message ?? "").toBe(true);
    if (!thirdPage.ok) return;
    const p3 = thirdPage.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    expect(p3.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${WORK_EVENT_1}`]);
    expect(p3.more).toBe(false);
    expect(jobListFilters(provider.attempts, "page3"), "page3 exact final filter").toEqual([
      expectedJobList("DONE", floor, BIGQUERY_FIXTURE_NOW - 1_800_000),
    ]);
    const seen = [...p1.events, ...p2.events, ...p3.events].map((event) => event.external_id);
    expect(new Set(seen).size).toBe(3);

    // Another restart: continuing from the final cursor yields the exact empty page with the owner binding intact.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    await host.call("accounts_list", {}, "approve");
    provider.clearEvidence();
    const empty = await host.call("events_list", { account: "work", source: "jobs", cursor: p3.cursor, limit: 100 }, "approve");
    expect(empty.ok, empty.message ?? "").toBe(true);
    if (!empty.ok) return;
    expect(empty.output).toMatchObject({ source: "jobs", account: "work", owner: { id: "mailto:work@example.test", label: "work@example.test" }, events: [], more: false });
    expect(typeof (empty.output as { cursor: string }).cursor).toBe("string");
    expect(jobListFilters(provider.attempts, "empty from final cursor"), "empty page exact filters").toEqual([
      expectedJobList("PENDING", BIGQUERY_FIXTURE_NOW - 120_000),
      expectedJobList("RUNNING", BIGQUERY_FIXTURE_NOW - 120_000),
      expectedJobList("DONE", BIGQUERY_FIXTURE_NOW - 120_000),
    ]);

    // Advance provider time, add one later job, restart, and continue from the final cursor to get exactly that row.
    const finalCursor = (empty.output as { cursor: string }).cursor;
    // Owner swap behind the unchanged work alias refuses the terminal cursor before any dispatch.
    provider.clearEvidence();
    const terminalState = clone(provider.state);
    workspace.credentials.get("work")!.email = "other@example.test";
    const terminalWrongOwner = await host.call("events_list", { account: "work", source: "jobs", cursor: finalCursor, limit: 100 }, "approve");
    expect(terminalWrongOwner).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(terminalState);
    workspace.credentials.get("work")!.email = "work@example.test";
    (provider.state.accounts.work.jobs as Record<string, unknown>)["oc_later_job_0001"] = {
      jobId: "oc_later_job_0001",
      projectId: PROJECT,
      location: LOCATION,
      sql: `SELECT order_id FROM \`${PROJECT}.${DATASET}.orders\``,
      statementType: "SELECT",
      state: "DONE",
      creationTime: BIGQUERY_FIXTURE_NOW + 600_000 - 300_000,
      endTime: BIGQUERY_FIXTURE_NOW + 600_000 - 240_000,
      labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" },
      bytesProcessed: 1_048_576,
      bytesBilled: 1_048_576,
      cacheHit: false,
      referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "orders" }],
    };
    (provider.state as unknown as { now: number }).now = BIGQUERY_FIXTURE_NOW + 600_000;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    await host.call("accounts_list", {}, "approve");
    provider.clearEvidence();
    const later = await host.call("events_list", { account: "work", source: "jobs", cursor: finalCursor, limit: 100 }, "approve");
    expect(later.ok, later.message ?? "").toBe(true);
    if (!later.ok) return;
    const laterEvents = (later.output as { events: { external_id: string; occurred_at: string }[] }).events;
    expect(laterEvents.map((event) => event.external_id)).toEqual([`${PROJECT}:US:oc_later_job_0001`]);
    expect(seen).not.toContain(laterEvents[0]?.external_id);
    expect(laterEvents[0]?.occurred_at).toBe(new Date(BIGQUERY_FIXTURE_NOW + 600_000 - 240_000).toISOString());
    expect(jobListFilters(provider.attempts, "later row"), "later row exact filters").toEqual([
      expectedJobList("PENDING", BIGQUERY_FIXTURE_NOW - 120_000),
      expectedJobList("RUNNING", BIGQUERY_FIXTURE_NOW - 120_000),
      expectedJobList("DONE", BIGQUERY_FIXTURE_NOW - 120_000),
    ]);
    // The terminal cursor after delivery still refuses the swapped owner and is accepted again after restoring it.
    const afterLaterCursor = (later.output as { cursor: string }).cursor;
    provider.clearEvidence();
    const laterState = clone(provider.state);
    workspace.credentials.get("work")!.email = "other@example.test";
    const laterWrongOwner = await host.call("events_list", { account: "work", source: "jobs", cursor: afterLaterCursor, limit: 100 }, "approve");
    expect(laterWrongOwner).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(laterState);
    workspace.credentials.get("work")!.email = "work@example.test";
    assertNoModelStarted(await host.inspect(), "cursor restarts");
  });

  test("answers registered free reads with exact complete results and ordered attempts from fresh hosts", { timeout: 300_000 }, async () => {
    const isoNow = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const jobEntry = (jobId: string, jobState: string, statementType: string, created: string, tool: string, sql: string) => ({
      job: { project: PROJECT, jobId, location: LOCATION },
      jobState,
      statementType,
      created,
      bytesBilled: 1_048_576,
      costUsd: USD_1048576,
      costBasis: "list-price-estimate",
      labels: { oc_plugin: "bigquery-plugin", oc_tool: tool, oc_session: "0000000000000000" },
      sql,
    });
    const savedData = {
      columns: [
        { key: "c1", label: "order_id" },
        { key: "c2", label: "order_date" },
        { key: "c3", label: "total" },
      ],
      rows: [
        { c1: 1, c2: "2026-11-19", c3: "120.50" },
        { c1: 2, c2: "2026-11-20", c3: "80.25" },
      ],
    };
    const cases: readonly {
      readonly method: string;
      readonly input: Record<string, unknown>;
      readonly expectedRequests: (attempts: readonly BigQueryFixtureAttempt[], sessionHash: string) => ExpectedRequest[];
      readonly verify: (output: unknown, attempts: readonly BigQueryFixtureAttempt[]) => void;
    }[] = [
      {
        method: "probe",
        input: { account: "work", ...FIXTURE_INPUTS["probe"] },
        expectedRequests: () => [],
        verify: (output) => {
          expect(output).toEqual({
            source: "jobs",
            account: "work",
            owner: { id: "mailto:work@example.test", label: "work@example.test" },
            trust: "untrusted",
          });
        },
      },
      {
        method: "list",
        input: { account: "work", ...FIXTURE_INPUTS["list"] },
        expectedRequests: () => [listDatasetsRequest(PROJECT, 100)],
        verify: (output) => {
          expect(output).toEqual({ items: [{ project: PROJECT, dataset: DATASET, location: LOCATION }], trust: "untrusted" });
        },
      },
      {
        method: "estimate",
        input: { account: "work", ...FIXTURE_INPUTS["estimate"] },
        expectedRequests: () => [dryRequest(ORDERS_SQL), tableGetRequest("orders"), rowPolicyRequest("orders")],
        verify: (output) => {
          expect(output).toEqual({
            statementType: "SELECT",
            category: "read",
            referenced: { tables: [`${PROJECT}.${DATASET}.orders`], views: [], routines: [], propertyGraphs: [] },
            bytes: 1_048_576,
            accuracy: "PRECISE",
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            capEnforceable: true,
            schema: [
              { name: "order_id", type: "INT64" },
              { name: "order_date", type: "DATE" },
              { name: "total", type: "NUMERIC" },
            ],
            hints: [],
            location: LOCATION,
            trust: "untrusted",
          });
        },
      },
      {
        method: "job",
        input: { account: "work", ...FIXTURE_INPUTS["job"] },
        expectedRequests: () => [getJobRequest(READ_JOB), tableGetRequest("orders"), readResultsRequest(READ_JOB, 0, 51)],
        verify: (output) => {
          expect(output).toEqual({
            job: { project: PROJECT, jobId: READ_JOB, location: LOCATION },
            jobState: "DONE",
            statementType: "SELECT",
            slotMs: 1200,
            bytesProcessed: 1_048_576,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            columns: [
              { name: "order_id", type: "INT64" },
              { name: "order_date", type: "DATE" },
              { name: "total", type: "NUMERIC" },
            ],
            rows: [
              [1, "2026-11-19", "120.50"],
              [2, "2026-11-20", "80.25"],
            ],
            returned: 2,
            truncated: { rows: false, cells: false, bytes: false },
            trust: "untrusted",
          });
        },
      },
      {
        method: "jobs",
        input: { account: "work", ...FIXTURE_INPUTS["jobs"] },
        expectedRequests: () => [listJobsRequest(10)],
        verify: (output) => {
          expect(output).toEqual({
            jobs: [
              jobEntry(CANCEL_JOB, "RUNNING", "SELECT", "2026-11-20T08:59:00.000Z", "query", ORDERS_SQL),
              jobEntry(READ_JOB, "DONE", "SELECT", "2026-11-20T08:50:00.000Z", "query", ORDERS_SQL),
              jobEntry(WORK_EVENT_2, "DONE", "CREATE_TABLE", "2026-11-20T08:30:00.000Z", "write", WRITE_SQL),
              jobEntry(WORK_EVENT_1, "DONE", "SELECT", "2026-11-20T08:00:00.000Z", "query", ORDERS_SQL),
            ],
            trust: "untrusted",
          });
        },
      },
      {
        method: "query",
        input: { account: "work", ...FIXTURE_INPUTS["query"] },
        expectedRequests: (attempts, sessionHash) => {
          const jobId = jobIdOf(attempts, "fresh query");
          return [
            dryRequest(ORDERS_SQL),
            tableGetRequest("orders"),
            rowPolicyRequest("orders"),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "query", maxBytes: DEFAULT_CAP, timeoutMs: "600000", sessionHash }),
            readResultsRequest(jobId, 30000, 51),
          ];
        },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "fresh query");
          expect(output).toEqual({
            state: "done",
            columns: [
              { name: "order_id", type: "INT64" },
              { name: "order_date", type: "DATE" },
              { name: "total", type: "NUMERIC" },
            ],
            rows: [
              [1, "2026-11-19", "120.50"],
              [2, "2026-11-20", "80.25"],
            ],
            totalRows: 2,
            returned: 2,
            truncated: { rows: false, cells: false, bytes: false },
            bytesProcessed: 1_048_576,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            job: { project: PROJECT, jobId, location: LOCATION },
            trust: "untrusted",
          });
        },
      },
      {
        method: "profile",
        input: { account: "work", ...FIXTURE_INPUTS["profile"] },
        expectedRequests: (attempts, sessionHash) => {
          const jobId = jobIdOf(attempts, "fresh profile");
          return [
            tableGetRequest("orders"),
            dryRequest(PROFILE_SQL),
            tableGetRequest("orders"),
            rowPolicyRequest("orders"),
            readRunRequest({ sql: PROFILE_SQL, jobId, tool: "profile", maxBytes: DEFAULT_CAP, timeoutMs: "600000", sessionHash }),
            readResultsRequest(jobId, 30000, 4),
          ];
        },
        verify: (output, attempts) => {
          const jobId = jobIdOf(attempts, "fresh profile");
          expect(output).toEqual({
            columns: [{ column: "order_id", nulls: 0, distinctApprox: 2, min: "1", max: "2", quantiles: [1, 1, 1, 1, 2], top: [[1, 1], [2, 1]] }],
            bytesProcessed: 1_048_576,
            bytesBilled: 1_048_576,
            costUsd: USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            job: { project: PROJECT, jobId, location: LOCATION },
            trust: "untrusted",
          });
        },
      },
      {
        method: "query_read",
        input: { account: "work", ...FIXTURE_INPUTS["query_read"] },
        expectedRequests: (attempts, sessionHash) => {
          const jobId = jobIdOf(attempts, "fresh query_read");
          return [
            dryRequest(ORDERS_SQL),
            tableGetRequest("orders"),
            rowPolicyRequest("orders"),
            readRunRequest({ sql: ORDERS_SQL, jobId, tool: "query_read", maxBytes: "1073741824", timeoutMs: "600000", sessionHash }),
            readResultsRequest(jobId, 23000, 102),
          ];
        },
        verify: (output) => {
          expect(output).toEqual({
            data: savedData,
            asOf: expect.stringMatching(isoNow),
            cost: { units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 },
            trust: "untrusted",
          });
        },
      },
    ];
    for (const entry of cases) {
      const workspace = workspaceFor(["work", "personal"]);
      const provider = createBigQueryFixtureProvider();
      const host = await startHost(workspace, provider);
      await host.call("accounts_list", {}, "approve");
      provider.clearEvidence();
      const stateBefore = clone(provider.state);
      const result = await host.call(entry.method, entry.input, "approve");
      expect(result.ok, `${entry.method}: ${result.message ?? ""}`).toBe(true);
      if (!result.ok) continue;
      entry.verify(result.output, provider.attempts);
      assertRequests(provider.attempts, entry.expectedRequests(provider.attempts, sessionHashOf(host.sessionID)), `fresh ${entry.method}`);
      expect(provider.state, `${entry.method} state changed`).toEqual(stateBefore);
      expect(provider.effects).toEqual([]);
      await host.close();
      hosts.pop();
      workspace.close();
      workspaces.pop();
    }
  });

  test("confirms dynamic account addition, refusal and removal against persisted storage, integrations and reopening", { timeout: 180_000 }, async () => {
    const workspace = workspaceFor(["work", "personal", "fixturetemp"]);
    const provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    await host.call("status", {}, "approve");
    provider.clearEvidence();

    const aliasesOf = (answer: { ok: boolean; output?: unknown; message?: string }): string[] => {
      if (!answer.ok) throw new Error(`accounts_list failed: ${answer.message ?? ""}`);
      return (answer.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account).sort();
    };
    const baseline = await host.call("accounts_list", {}, "approve");
    expect(baseline.ok, baseline.message ?? "").toBe(true);
    expect(aliasesOf(baseline)).toEqual(["personal", "work"]);
    const integrationIDs = (value: unknown): string[] => {
      const rows = typeof value === "object" && value !== null && Array.isArray((value as { data?: unknown }).data) ? ((value as { data: unknown[] }).data as unknown[]) : [];
      return rows
        .map((row) => (typeof row === "object" && row !== null ? String((row as { integrationID?: unknown; id?: unknown }).integrationID ?? (row as { id?: unknown }).id ?? "") : ""))
        .filter((id) => id !== "")
        .sort();
    };
    const hostIntegrations = [
      "amazon-bedrock",
      "azure",
      "claude-agent",
      "cloudflare-ai-gateway",
      "cloudflare-workers-ai",
      "databricks",
      "digitalocean",
      "exa",
      "firecrawl",
      "github-copilot",
      "gitlab",
      "google-ai-plan",
      "google-vertex",
      "kong",
      "litellm",
      "neon",
      "openai",
      "opencode",
      "parallel",
      "perplexity",
      "poe",
      "snowflake-cortex",
      "tavily",
      "tinyfish",
      "xai",
    ];
    const expectIntegrationSet = (inspection: { readonly integrations: unknown }, expected: readonly string[], label: string): void => {
      expect(integrationIDs(inspection.integrations), `${label} complete integration set`).toEqual([...hostIntegrations, ...expected].sort());
    };
    const baselineAccounts = [
      { account: "work", email: "work@example.test", mode: "interactive", level: "write", active: true },
      { account: "personal", email: "personal@example.test", mode: "interactive", level: "write", active: true },
    ];
    const dynamicAccount = { account: "fixturetemp", email: "fixturetemp@example.test", mode: "interactive", level: "read", active: true };
    const expectAccountList = async (expected: readonly Record<string, unknown>[], label: string): Promise<void> => {
      const listed = await host.call("accounts_list", {}, "approve");
      expect(listed.ok, `${label}: ${listed.message ?? ""}`).toBe(true);
      expect(listed.output, `${label} exact accounts list`).toEqual({ accounts: expected, trust: "untrusted" });
    };
    await expectAccountList(baselineAccounts, "baseline");
    const baselineInspection = await host.inspect();
    expectIntegrationSet(baselineInspection, ["bigquery-personal", "bigquery-work"], "baseline");
    expect(baselineInspection.dynamicAccounts ?? null).toBeNull();
    // accounts_list warmed both interactive sign-ins; clear those token attempts before checking local account actions.
    provider.clearEvidence();

    const addInput = { ...FIXTURE_INPUTS["accounts_add"] };
    const addDenied = await freshAsk(host, "accounts_add", "default", "deny", (options) => host.call("accounts_add", addInput, "deny", options));
    expect(addDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    await expectAccountList(baselineAccounts, "after declined add");
    const deniedAddInspect = await host.inspect();
    expect(deniedAddInspect.dynamicAccounts ?? null).toBeNull();
    expectIntegrationSet(deniedAddInspect, ["bigquery-personal", "bigquery-work"], "after declined add");
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);

    const added = await freshAsk(host, "accounts_add", "default", "approve", (options) => host.call("accounts_add", addInput, "approve", options));
    expect(added.ok, added.message ?? "").toBe(true);
    if (!added.ok) return;
    expect(added.output).toEqual({
      alias: "fixturetemp",
      name: "bigquery-fixturetemp",
      addedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      label: "Fixture Temporary",
      problems: [],
    });
    const addedAt = (added.output as { addedAt: string }).addedAt;
    expect(Number.isFinite(Date.parse(addedAt))).toBe(true);
    await expectAccountList([...baselineAccounts, dynamicAccount], "after add");
    const afterAdd = await host.inspect();
    expect(afterAdd.dynamicAccounts, "persisted dynamic account record").toEqual([
      {
        alias: "fixturetemp",
        profile: { mode: "interactive", access: "read" },
        label: "Fixture Temporary",
        addedAt,
      },
    ]);
    expectIntegrationSet(afterAdd, ["bigquery-fixturetemp", "bigquery-personal", "bigquery-work"], "after add");
    expect(provider.effects).toEqual([]);

    // Reopen: the alias survives from storage and its integration is registered with the original siblings.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    await expectAccountList([...baselineAccounts, dynamicAccount], "reopened after add");
    const reopenedInspect = await host.inspect();
    expect(reopenedInspect.dynamicAccounts, "reopened persisted record").toEqual(afterAdd.dynamicAccounts);
    expectIntegrationSet(reopenedInspect, ["bigquery-fixturetemp", "bigquery-personal", "bigquery-work"], "reopened after add");

    const removeInput = { ...FIXTURE_INPUTS["accounts_remove"] };
    const removeDenied = await freshAsk(host, "accounts_remove", "default", "deny", (options) => host.call("accounts_remove", removeInput, "deny", options));
    expect(removeDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    await expectAccountList([...baselineAccounts, dynamicAccount], "after declined remove");
    const deniedRemoveInspect = await host.inspect();
    expect(deniedRemoveInspect.dynamicAccounts).toEqual(afterAdd.dynamicAccounts);
    expectIntegrationSet(deniedRemoveInspect, ["bigquery-fixturetemp", "bigquery-personal", "bigquery-work"], "after declined remove");

    const removed = await freshAsk(host, "accounts_remove", "default", "approve", (options) => host.call("accounts_remove", removeInput, "approve", options));
    expect(removed.ok, removed.message ?? "").toBe(true);
    expect(removed.output).toEqual({ alias: "fixturetemp", name: "bigquery-fixturetemp", removed: true, problems: [] });
    await expectAccountList(baselineAccounts, "after remove");
    const afterRemove = await host.inspect();
    expect(afterRemove.dynamicAccounts, "persisted dynamic accounts after removal").toEqual([]);
    expectIntegrationSet(afterRemove, ["bigquery-personal", "bigquery-work"], "after remove");

    // Reopen after removal: storage and the full integration set stay without the removed alias.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    await expectAccountList(baselineAccounts, "reopened after remove");
    const finalInspect = await host.inspect();
    expect(finalInspect.dynamicAccounts, "reopened storage after removal").toEqual([]);
    expectIntegrationSet(finalInspect, ["bigquery-personal", "bigquery-work"], "reopened after remove");
    expect(provider.attempts.filter((attempt) => attempt.url.includes("bigquery.googleapis.com"))).toEqual([]);
    expect(provider.effects).toEqual([]);
    assertNoModelStarted(finalInspect, "account reopen");
  });
});

const ORDERS_SQL = `SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\``;

function usdEstimateLabel(bytes: number): string {
  const usd = (bytes / 2 ** 40) * USD_PER_TIB;
  if (usd === 0) return "$0";
  if (usd < 0.0001) return `$${Number(usd.toPrecision(2))}`;
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}
