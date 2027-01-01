/**
 * Independent, immutable reference data for the BigQuery programmatic synthetic fixture.
 *
 * Nothing here calls the fixture, the plugin or a provider. The factory under test receives its own clones of these
 * payloads, and the tests compare the factory's result, the transport responses, the applied effects and the completed
 * provider state against these independently authored values. All identifiers and credentials are invented.
 */
import type { SyntheticExpectedEffect } from "@we-the-rebel-alliance/plugin-contract/conformance";

export const BIGQUERY_FIXTURE_NOW = Date.parse("2026-11-20T09:00:00.000Z");
export const PROJECT = "alpha-analytics";
export const DATASET = "sales";
export const LOCATION = "US";
export const READ_JOB = "oc_00000000-0000-4000-8000-000000000001";
export const CANCEL_JOB = "oc_00000000-0000-4000-8000-000000000101";
export const WORK_EVENT_1 = "oc_work_event_0001";
export const WORK_EVENT_2 = "oc_work_event_0002";
export const PERSONAL_EVENT_1 = "oc_personal_event_0001";

export const ORDERS_SQL = `SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\``;
export const RESTRICTED_SQL = `SELECT order_id FROM \`${PROJECT}.${DATASET}.restricted_orders\``;
export const SEARCH_SQL = `SELECT table_catalog, table_schema, table_name, column_name, field_path, description FROM \`${PROJECT}.${DATASET}.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS\``;
export const WRITE_SQL = `CREATE TABLE \`${PROJECT}.${DATASET}.orders_copy\` (order_id INT64, total NUMERIC)`;
export const EXPORT_SQL = `EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM \`${PROJECT}.${DATASET}.orders\``;
export const SHARE_SQL = `GRANT \`roles/bigquery.dataViewer\` ON TABLE \`${PROJECT}.${DATASET}.orders\` TO "domain:example.test"`;
export const DELETE_SQL = `DELETE FROM \`${PROJECT}.${DATASET}.orders\` WHERE order_id = 1`;
export const ADMIN_SQL = `CREATE RESERVATION \`${PROJECT}.us.daily\``;
export const SINCE = "2026-11-19T00:00:00.000Z";
export const SAVE_PATH = "results.jsonl";

export const FIELDS = [
  { name: "order_id", type: "INT64", mode: "NULLABLE" },
  { name: "order_date", type: "DATE", mode: "NULLABLE" },
  { name: "total", type: "NUMERIC", mode: "NULLABLE" },
] as const;
export const PROFILE_FIELDS = [
  { name: "column_name", type: "STRING", mode: "NULLABLE" },
  { name: "nulls", type: "INT64", mode: "NULLABLE" },
  { name: "distinct_approx", type: "INT64", mode: "NULLABLE" },
  { name: "min_value", type: "STRING", mode: "NULLABLE" },
  { name: "max_value", type: "STRING", mode: "NULLABLE" },
  { name: "quantiles", type: "STRING", mode: "NULLABLE" },
  { name: "top_values", type: "STRING", mode: "NULLABLE" },
] as const;
export const SEARCH_FIELDS = [
  { name: "table_catalog", type: "STRING", mode: "NULLABLE" },
  { name: "table_schema", type: "STRING", mode: "NULLABLE" },
  { name: "table_name", type: "STRING", mode: "NULLABLE" },
  { name: "column_name", type: "STRING", mode: "NULLABLE" },
  { name: "field_path", type: "STRING", mode: "NULLABLE" },
  { name: "description", type: "STRING", mode: "NULLABLE" },
] as const;

export const ORDER_ROWS = [
  { f: [{ v: "1" }, { v: "2026-11-19" }, { v: "120.50" }] },
  { f: [{ v: "2" }, { v: "2026-11-20" }, { v: "80.25" }] },
] as const;

export interface FixtureJob {
  readonly jobId: string;
  readonly projectId: string;
  readonly location: string;
  readonly sql: string;
  readonly statementType: string;
  readonly state: "PENDING" | "RUNNING" | "DONE";
  readonly creationTime: number;
  readonly endTime?: number;
  readonly labels: Readonly<Record<string, string>>;
  readonly bytesProcessed: number;
  readonly bytesBilled: number;
  readonly cacheHit: boolean;
  readonly ddlOperationPerformed?: string;
  readonly numDmlAffectedRows?: number;
  readonly referencedTables?: readonly { readonly projectId: string; readonly datasetId: string; readonly tableId: string }[];
  readonly cancelled?: boolean;
}

export interface FixtureTable {
  readonly projectId: string;
  readonly datasetId: string;
  readonly tableId: string;
  readonly type: string;
  readonly location: string;
  readonly etag: string;
  readonly numBytes: string;
  readonly numRows: string;
  readonly lastModifiedTime: string;
  readonly schema: { readonly fields: readonly Record<string, unknown>[] };
  readonly rows: readonly Record<string, unknown>[];
  readonly rowAccessPolicy?: boolean;
}

export interface FixtureAccountState {
  readonly projects: readonly { readonly projectId: string; readonly friendlyName: string }[];
  readonly datasets: Readonly<Record<string, { readonly projectId: string; readonly datasetId: string; readonly location: string }>>;
  readonly tables: Readonly<Record<string, FixtureTable>>;
  readonly routines: readonly Record<string, unknown>[];
  readonly jobs: Readonly<Record<string, FixtureJob>>;
  readonly grants: readonly Record<string, unknown>[];
  readonly exports: readonly Record<string, unknown>[];
  readonly reservations: readonly Record<string, unknown>[];
  readonly deletes: readonly Record<string, unknown>[];
  readonly queries: readonly Record<string, unknown>[];
}

export interface BigQueryFixtureState {
  readonly now: number;
  readonly accounts: Readonly<Record<"work" | "personal", FixtureAccountState>>;
}

export const FIXTURE_ALIASES = ["work", "personal"] as const;
export type FixtureAlias = (typeof FIXTURE_ALIASES)[number];

const tableRef = (tableId: string) => ({ projectId: PROJECT, datasetId: DATASET, tableId });
const tableKey = (tableId: string) => `${PROJECT}.${DATASET}.${tableId}`;

type Row = { readonly f: readonly { readonly v: string }[] };

export function ordersTable(rows: readonly Row[] = ORDER_ROWS, etag = "etag_orders_1"): FixtureTable {
  return {
    projectId: PROJECT,
    datasetId: DATASET,
    tableId: "orders",
    type: "TABLE",
    location: LOCATION,
    etag,
    numBytes: "4096",
    numRows: String(rows.length),
    lastModifiedTime: String(BIGQUERY_FIXTURE_NOW - 90_000),
    schema: { fields: FIELDS.map((field) => ({ ...field })) },
    rows: rows.map((row) => ({ f: row.f.map((cell) => ({ ...cell })) })),
  };
}

export function restrictedOrdersTable(): FixtureTable {
  return {
    ...ordersTable(ORDER_ROWS, "etag_restricted_orders_1"),
    tableId: "restricted_orders",
    rowAccessPolicy: true,
  };
}

export function ordersCopyTable(): FixtureTable {
  return {
    projectId: PROJECT,
    datasetId: DATASET,
    tableId: "orders_copy",
    type: "TABLE",
    location: LOCATION,
    etag: "etag_orders_copy_1",
    numBytes: "0",
    numRows: "0",
    lastModifiedTime: String(BIGQUERY_FIXTURE_NOW),
    schema: {
      fields: [
        { name: "order_id", type: "INT64", mode: "NULLABLE" },
        { name: "total", type: "NUMERIC", mode: "NULLABLE" },
      ],
    },
    rows: [],
  };
}

function job(seed: Partial<FixtureJob> & { readonly jobId: string; readonly sql: string; readonly statementType: string }): FixtureJob {
  return {
    jobId: seed.jobId,
    projectId: PROJECT,
    location: LOCATION,
    sql: seed.sql,
    statementType: seed.statementType,
    state: seed.state ?? "DONE",
    creationTime: seed.creationTime ?? BIGQUERY_FIXTURE_NOW - 3_600_000,
    ...(seed.endTime === undefined ? (seed.state ?? "DONE") === "DONE" ? { endTime: (seed.creationTime ?? BIGQUERY_FIXTURE_NOW - 3_600_000) + 60_000 } : {} : { endTime: seed.endTime }),
    labels: { ...(seed.labels ?? { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" }) },
    bytesProcessed: seed.bytesProcessed ?? 1_048_576,
    bytesBilled: seed.bytesBilled ?? 1_048_576,
    cacheHit: seed.cacheHit ?? false,
    ...(seed.ddlOperationPerformed === undefined ? {} : { ddlOperationPerformed: seed.ddlOperationPerformed }),
    ...(seed.numDmlAffectedRows === undefined ? {} : { numDmlAffectedRows: seed.numDmlAffectedRows }),
    ...(seed.referencedTables === undefined ? {} : { referencedTables: seed.referencedTables }),
    ...(seed.cancelled === undefined ? {} : { cancelled: seed.cancelled }),
  };
}

export function readJob(alias: FixtureAlias): FixtureJob {
  return job({
    jobId: READ_JOB,
    sql: ORDERS_SQL,
    statementType: "SELECT",
    creationTime: BIGQUERY_FIXTURE_NOW - 600_000,
    endTime: BIGQUERY_FIXTURE_NOW - 540_000,
    referencedTables: [tableRef("orders")],
    labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: alias === "work" ? "0000000000000000" : "1111111111111111" },
  });
}

export function cancelJob(alias: FixtureAlias): FixtureJob {
  return job({
    jobId: CANCEL_JOB,
    sql: ORDERS_SQL,
    statementType: "SELECT",
    state: "RUNNING",
    creationTime: BIGQUERY_FIXTURE_NOW - 60_000,
    labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: alias === "work" ? "0000000000000000" : "1111111111111111" },
    referencedTables: [tableRef("orders")],
  });
}

function eventJob(alias: FixtureAlias): readonly FixtureJob[] {
  const work = alias === "work";
  return [
    job({
      jobId: work ? WORK_EVENT_1 : PERSONAL_EVENT_1,
      sql: ORDERS_SQL,
      statementType: "SELECT",
      creationTime: BIGQUERY_FIXTURE_NOW - (work ? 3_600_000 : 2_700_000),
      endTime: BIGQUERY_FIXTURE_NOW - (work ? 3_500_000 : 2_600_000),
      labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: work ? "0000000000000000" : "1111111111111111" },
      referencedTables: [tableRef("orders")],
    }),
    ...(work
      ? [
          job({
            jobId: WORK_EVENT_2,
            sql: WRITE_SQL,
            statementType: "CREATE_TABLE",
            creationTime: BIGQUERY_FIXTURE_NOW - 1_800_000,
            endTime: BIGQUERY_FIXTURE_NOW - 1_700_000,
            labels: { oc_plugin: "bigquery-plugin", oc_tool: "write", oc_session: "0000000000000000" },
          }),
        ]
      : []),
  ];
}

export function accountState(alias: FixtureAlias): FixtureAccountState {
  const jobs: Record<string, FixtureJob> = {};
  for (const seeded of [readJob(alias), cancelJob(alias), ...eventJob(alias)]) jobs[seeded.jobId] = seeded;
  return {
    projects: [{ projectId: PROJECT, friendlyName: "Alpha Analytics" }],
    datasets: { [`${PROJECT}.${DATASET}`]: { projectId: PROJECT, datasetId: DATASET, location: LOCATION } },
    tables: {
      [tableKey("orders")]: ordersTable(),
      [tableKey("restricted_orders")]: restrictedOrdersTable(),
    },
    routines: [
      {
        routineReference: { projectId: PROJECT, datasetId: DATASET, routineId: "routine_fn" },
        routineType: "SCALAR_FUNCTION",
        language: "SQL",
        arguments: [{ name: "x", dataType: { typeKind: "INT64" } }],
      },
    ],
    jobs,
    grants: [],
    exports: [],
    reservations: [],
    deletes: [],
    queries: [],
  };
}

export function createBigQueryFixtureState(): BigQueryFixtureState {
  return { now: BIGQUERY_FIXTURE_NOW, accounts: { work: accountState("work"), personal: accountState("personal") } };
}

export const FIXTURE_ACCOUNTS = [
  { alias: "work", profile: { mode: "interactive", billingProject: PROJECT, location: LOCATION }, credential: "synthetic-bigquery-work" },
  { alias: "personal", profile: { mode: "interactive", billingProject: PROJECT, location: LOCATION }, credential: "synthetic-bigquery-personal" },
] as const;

export const FIXTURE_INPUTS = {
  status: {},
  accounts_list: {},
  accounts_add: { alias: "fixturetemp", profile: { mode: "interactive", access: "read" }, label: "Fixture Temporary" },
  accounts_remove: { alias: "fixturetemp" },
  probe: { source: "jobs" },
  list: { project: PROJECT },
  table: { project: PROJECT, dataset: DATASET, table: "orders" },
  search: { project: PROJECT, location: LOCATION, query: "orders" },
  estimate: { sql: ORDERS_SQL, project: PROJECT, location: LOCATION },
  query: { sql: ORDERS_SQL, project: PROJECT, location: LOCATION },
  job: { project: PROJECT, jobId: READ_JOB, location: LOCATION },
  jobs: { project: PROJECT, limit: 10 },
  profile: { project: PROJECT, table: `${PROJECT}.${DATASET}.orders`, location: LOCATION },
  events_list: { source: "jobs", since: SINCE, limit: 1 },
  saved_read: { source: "saved", name: "revenue", scope: { queries: ["revenue"] } },
  saved_list: { scope: { queries: ["revenue"] } },
  query_read: { source: "query", sql: ORDERS_SQL, project: PROJECT, location: LOCATION, scope: { sql: ORDERS_SQL, project: PROJECT, location: LOCATION } },
  datasets_read: { source: "datasets", scope: { projects: [PROJECT] } },
  tables_read: { source: "tables", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
  routines_read: { source: "routines", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
  plan_write: { sql: WRITE_SQL },
  plan_export: { sql: EXPORT_SQL },
  plan_share: { sql: SHARE_SQL },
  plan_delete: { sql: DELETE_SQL },
  plan_admin: { sql: ADMIN_SQL, reason: "the synthetic conformance fixture" },
  plan_query: { sql: RESTRICTED_SQL, maxBytes: "2MiB" },
  plan_cancel: { jobId: CANCEL_JOB },
  plan_revoke: {},
  plan_save: { jobId: READ_JOB, path: SAVE_PATH, format: "jsonl", overwrite: true },
} as const;

export const FIXTURE_DEFAULT_OPTIONS = {
  access: "all",
  savedQueries: { revenue: { sql: ORDERS_SQL } },
} as const;

/** Complete before/after transitions for the provider-backed mutations; local file/auth writes are checked on the host. */
export function createExpectedEffects(): Record<string, SyntheticExpectedEffect> {
  const deletedTable = {
    ...ordersTable(ORDER_ROWS.slice(1), "etag_delete_1"),
    numRows: "1",
    lastModifiedTime: String(BIGQUERY_FIXTURE_NOW),
  };
  const cancelled = {
    ...cancelJob("work"),
    state: "DONE" as const,
    endTime: BIGQUERY_FIXTURE_NOW,
    cancelled: true,
  };
  return {
    write: {
      operation: "bigquery.jobs.insert.CREATE_TABLE",
      account: "work",
      target: `${PROJECT}.${DATASET}.orders_copy`,
      state: { path: ["accounts", "work", "tables", `${PROJECT}.${DATASET}.orders_copy`], after: ordersCopyTable() },
    },
    export: {
      operation: "bigquery.jobs.insert.EXPORT_DATA",
      account: "work",
      target: `${PROJECT}.${DATASET}.orders`,
      state: {
        path: ["accounts", "work", "exports"],
        before: [],
        after: [{ uri: "gs://alpha-analytics-exports/orders-*.csv", format: "CSV", source: `${PROJECT}.${DATASET}.orders`, sql: EXPORT_SQL }],
      },
    },
    share: {
      operation: "bigquery.jobs.insert.GRANT_ON_TABLE",
      account: "work",
      target: `${PROJECT}.${DATASET}.orders`,
      state: {
        path: ["accounts", "work", "grants"],
        before: [],
        after: [{ table: `${PROJECT}.${DATASET}.orders`, role: "roles/bigquery.dataViewer", member: "domain:example.test", sql: SHARE_SQL }],
      },
    },
    delete: {
      operation: "bigquery.jobs.insert.DELETE",
      account: "work",
      target: `${PROJECT}.${DATASET}.orders`,
      state: {
        path: ["accounts", "work", "tables", `${PROJECT}.${DATASET}.orders`],
        before: ordersTable(),
        after: deletedTable,
      },
    },
    admin: {
      operation: "bigquery.jobs.insert.CREATE_RESERVATION",
      account: "work",
      target: `${PROJECT}.us.daily`,
      state: { path: ["accounts", "work", "reservations"], before: [], after: [{ name: `${PROJECT}.us.daily` }] },
    },
    cancel: {
      operation: "bigquery.jobs.cancel",
      account: "work",
      target: CANCEL_JOB,
      state: {
        path: ["accounts", "work", "jobs", CANCEL_JOB],
        before: cancelJob("work"),
        after: cancelled,
      },
    },
    run_query: {
      operation: "bigquery.jobs.insert.SELECT",
      account: "work",
      target: `${PROJECT}.${DATASET}.restricted_orders`,
      state: {
        path: ["accounts", "work", "queries"],
        before: [],
        after: [
          {
            sql: RESTRICTED_SQL,
            project: PROJECT,
            location: LOCATION,
            statementType: "SELECT",
            referencedTable: `${PROJECT}.${DATASET}.restricted_orders`,
            maximumBytesBilled: 2 * 2 ** 20,
          },
        ],
      },
    },
  };
}

export const FIXTURE_EXPECTED_EFFECTS = createExpectedEffects();

/** Local writes that are deliberately not provider effects. */
export const LOCAL_ACCOUNT_CHANGES = {
  add: { alias: "fixturetemp", profile: { mode: "interactive", access: "read" }, label: "Fixture Temporary" },
  remove: { alias: "fixturetemp" },
} as const;

export const LOCAL_FILE_CHANGE = {
  method: "save",
  account: "work",
  operation: "local.file.write",
  target: SAVE_PATH,
  before: { present: false },
  after: { present: true, format: "jsonl", rows: ORDER_ROWS.map((row) => ({ order_id: Number(row.f[0]!.v), order_date: row.f[1]!.v, total: row.f[2]!.v })) },
} as const;

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

export const BIGQUERY_FIXTURE_REFERENCE = deepFreeze({
  plugin: "bigquery",
  accounts: clone(FIXTURE_ACCOUNTS),
  state: createBigQueryFixtureState(),
  inputs: clone(FIXTURE_INPUTS),
  expectedEffects: clone(FIXTURE_EXPECTED_EFFECTS),
});
