// A deterministic, stateful BigQuery REST v2 backend for the real-host suites. It answers the plugin's fetch calls
// from an explicit JSON state object, so tests can read jobs, tables, grants, exports and reservations independently
// of the plugin's answer or execution journal. Nothing here touches a real host or provider.
import { FIELDS, PROJECT, ROWS } from "./google.js";
import { NOW } from "./time.js";

const DATASET = "sales";
const LOCATION = "US";
const HOST = "https://bigquery.googleapis.com/bigquery/v2";
const WRITE_SCOPE = "https://www.googleapis.com/auth/bigquery.insertdata";

const SEARCH_FIELDS = [
  { name: "table_catalog", type: "STRING", mode: "NULLABLE" },
  { name: "table_schema", type: "STRING", mode: "NULLABLE" },
  { name: "table_name", type: "STRING", mode: "NULLABLE" },
  { name: "column_name", type: "STRING", mode: "NULLABLE" },
  { name: "field_path", type: "STRING", mode: "NULLABLE" },
  { name: "description", type: "STRING", mode: "NULLABLE" },
];
const PARTITION_FIELDS = [
  { name: "table_name", type: "STRING", mode: "NULLABLE" },
  { name: "partition_id", type: "STRING", mode: "NULLABLE" },
  { name: "total_rows", type: "INT64", mode: "NULLABLE" },
  { name: "total_billable_bytes", type: "INT64", mode: "NULLABLE" },
  { name: "last_modified_time", type: "TIMESTAMP", mode: "NULLABLE" },
];

type Json = Record<string, unknown>;

export interface SyntheticJob {
  readonly jobId: string;
  readonly projectId: string;
  readonly location: string;
  readonly sql: string;
  readonly statementType: string;
  readonly state: "PENDING" | "RUNNING" | "DONE";
  readonly creationTime: number;
  endTime?: number;
  readonly labels: Record<string, string>;
  readonly bytesProcessed: number;
  readonly bytesBilled: number;
  readonly cacheHit: boolean;
  readonly ddlOperationPerformed?: string;
  readonly numDmlAffectedRows?: number;
  readonly referencedTables?: readonly { readonly projectId: string; readonly datasetId: string; readonly tableId: string }[];
  cancelled?: boolean;
}

export interface SyntheticTable {
  readonly projectId: string;
  readonly datasetId: string;
  readonly tableId: string;
  readonly type: string;
  readonly location: string;
  readonly etag: string;
  readonly numBytes: string;
  readonly numRows: string;
  readonly lastModifiedTime: string;
  readonly schema: { readonly fields: readonly Json[] };
  readonly rows: readonly Json[];
  readonly rowAccessPolicy?: boolean;
  readonly description?: string;
}

export interface SyntheticState {
  readonly projects: { readonly projectId: string; readonly friendlyName: string }[];
  readonly datasets: Record<string, { readonly projectId: string; readonly datasetId: string; readonly location: string }>;
  readonly tables: Record<string, SyntheticTable>;
  readonly routines: Json[];
  readonly grants: { readonly jobId: string; readonly table: string; readonly sql: string }[];
  readonly exports: { readonly jobId: string; readonly uri: string; readonly source: string }[];
  readonly reservations: { readonly jobId: string; readonly name: string }[];
  readonly deletes: { readonly jobId: string; readonly target: string; readonly affectedRows: number; readonly remainingRows: number }[];
  readonly jobs: Record<string, SyntheticJob>;
  readonly cancels: { readonly jobId: string; readonly at: number }[];
}

export interface SyntheticEffect {
  readonly operation: string;
  readonly target: string;
  readonly jobId?: string;
  readonly detail?: Json;
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
  readonly dryRun?: boolean;
}

export interface SyntheticBigQuery {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: readonly RecordedRequest[];
  readonly effects: readonly SyntheticEffect[];
  readonly state: SyntheticState;
  now(): number;
  advance(ms: number): void;
  setNow(ms: number): void;
  seedJob(job: Partial<SyntheticJob> & { readonly jobId: string; readonly sql?: string; readonly statementType?: string }): SyntheticJob;
  job(jobId: string): SyntheticJob | undefined;
  table(name: string): SyntheticTable | undefined;
  snapshot(): string;
}

const tableRef = (tableId: string, projectId = PROJECT, datasetId = DATASET) => ({ projectId, datasetId, tableId });

const tableKey = (projectId: string, datasetId: string, tableId: string) => `${projectId}.${datasetId}.${tableId}`;

function rowsCopy(): Json[] {
  return JSON.parse(JSON.stringify(ROWS)) as Json[];
}

function baseTable(tableId: string, rowAccessPolicy = false, rows: readonly Json[] = rowsCopy()): SyntheticTable {
  return {
    projectId: PROJECT,
    datasetId: DATASET,
    tableId,
    type: "TABLE",
    location: LOCATION,
    etag: "etag_1",
    numBytes: "4096",
    numRows: String(rows.length),
    lastModifiedTime: String(NOW - 90_000),
    schema: { fields: [...FIELDS] },
    rows: [...rows],
    ...(rowAccessPolicy ? { rowAccessPolicy: true } : {}),
  };
}

function initialState(now: number): SyntheticState {
  const orders = baseTable("orders");
  const restricted = baseTable("restricted_orders", true);
  return {
    projects: [{ projectId: PROJECT, friendlyName: "Alpha Analytics" }],
    datasets: { [`${PROJECT}.${DATASET}`]: { projectId: PROJECT, datasetId: DATASET, location: LOCATION } },
    tables: {
      [`${PROJECT}.${DATASET}.orders`]: orders,
      [`${PROJECT}.${DATASET}.restricted_orders`]: restricted,
      [`${PROJECT}.${DATASET}.orders_mv`]: { ...baseTable("orders_mv", false, []), type: "MATERIALIZED_VIEW", numBytes: "0" },
      [`${PROJECT}.${DATASET}.orders_view`]: { ...baseTable("orders_view", false, []), type: "VIEW", numBytes: "0" },
      [`${PROJECT}.${DATASET}.restricted_view`]: { ...baseTable("restricted_view", true, []), type: "VIEW", numBytes: "0" },
    },
    routines: [
      {
        routineReference: { projectId: PROJECT, datasetId: DATASET, routineId: "routine_fn" },
        routineType: "SCALAR_FUNCTION",
        language: "SQL",
        arguments: [{ name: "x", dataType: { typeKind: "INT64" } }],
      },
    ],
    grants: [],
    exports: [],
    reservations: [],
    deletes: [],
    jobs: {},
    cancels: [],
  };
}

function json(body: unknown, status: number, now: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", date: new Date(now).toUTCString() } });
}

function failure(status: number, reason: string, message: string, now: number): Response {
  return json({ error: { code: status, message, errors: [{ reason, message }] } }, status, now);
}

function bodyOf(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== "string" || init.body === "") return undefined;
  try {
    return JSON.parse(init.body) as unknown;
  } catch {
    return undefined;
  }
}

function sqlOf(body: unknown): string {
  const value = (body as { configuration?: { query?: { query?: unknown } } } | undefined)?.configuration?.query?.query;
  return typeof value === "string" ? value : "";
}

function dryRunOf(body: unknown): boolean {
  return (body as { configuration?: { dryRun?: unknown } } | undefined)?.configuration?.dryRun === true;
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
    referencedTables: [tableRef("orders")],
    totalBytesProcessed: "1048576",
    totalBytesProcessedAccuracy: "PRECISE",
    schema: { fields: [...FIELDS] },
  };
  if (text.includes("INFORMATION_SCHEMA.PARTITIONS")) {
    return {
      statementType: "SELECT",
      referencedTables: [],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...PARTITION_FIELDS] },
    };
  }
  if (text.includes("INFORMATION_SCHEMA.COLUMN_FIELD_PATHS")) {
    return {
      statementType: "SELECT",
      referencedTables: [],
      totalBytesProcessed: "10485760",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...SEARCH_FIELDS] },
    };
  }
  if (text.startsWith("CREATE TABLE")) {
    const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders_copy`);
    const [, datasetId = DATASET, tableId = "orders_copy"] = target.split(".");
    const hasSelect = text.includes("SELECT");
    return {
      statementType: "CREATE_TABLE",
      totalBytesProcessed: hasSelect ? "1048576" : "0",
      totalBytesProcessedAccuracy: "PRECISE",
      ddlOperationPerformed: "CREATE",
      ddlTargetTable: tableRef(tableId, PROJECT, datasetId),
      ...(hasSelect ? { referencedTables: [tableRef("orders")] } : {}),
    };
  }
  if (text.startsWith("DELETE")) {
    return { statementType: "DELETE", ...orders };
  }
  if (text.startsWith("GRANT")) {
    const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
    const [, datasetId = DATASET, tableId = "orders"] = target.split(".");
    return { statementType: "GRANT_ON_TABLE", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE", dclTargetTable: tableRef(tableId, PROJECT, datasetId) };
  }
  if (text.startsWith("EXPORT DATA")) {
    return { statementType: "EXPORT_DATA", ...orders };
  }
  if (text.startsWith("CREATE RESERVATION")) {
    return { statementType: "CREATE_RESERVATION", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE" };
  }
  if (text.includes("ORDERS_VIEW")) {
    return {
      statementType: "SELECT",
      referencedLogicalViews: [tableRef("orders_view")],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...FIELDS] },
    };
  }
  if (text.includes("ORDERS_MV")) {
    return {
      statementType: "SELECT",
      referencedTables: [tableRef("orders_mv")],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...FIELDS] },
    };
  }
  if (text.includes("ROUTINE_FN")) {
    return {
      statementType: "SELECT",
      referencedTables: [tableRef("orders")],
      referencedRoutines: [{ projectId: PROJECT, datasetId: DATASET, routineId: "routine_fn" }],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...FIELDS] },
    };
  }
  if (text.includes("RESTRICTED_ORDERS")) {
    return {
      statementType: "SELECT",
      referencedTables: [tableRef("restricted_orders")],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
      schema: { fields: [...FIELDS] },
    };
  }
  const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
  const [projectId = PROJECT, datasetId = DATASET, tableId = "orders"] = target.split(".");
  return { statementType: "SELECT", ...orders, referencedTables: [tableRef(tableId, projectId, datasetId)] };
}

function jobWire(job: SyntheticJob): Json {
  const table = job.referencedTables?.[0];
  const query: Json = {
    statementType: job.statementType,
    totalBytesProcessed: String(job.bytesProcessed),
    totalBytesBilled: String(job.bytesBilled),
    cacheHit: job.cacheHit,
    totalSlotMs: "1200",
    ...(table !== undefined ? { referencedTables: [table] } : {}),
    ...(job.ddlOperationPerformed !== undefined ? { ddlOperationPerformed: job.ddlOperationPerformed } : {}),
    ...(job.numDmlAffectedRows !== undefined ? { numDmlAffectedRows: String(job.numDmlAffectedRows) } : {}),
    ...(job.statementType === "SELECT" ? { schema: { fields: [...FIELDS] } } : {}),
  };
  return {
    kind: "bigquery#job",
    jobReference: { projectId: job.projectId, jobId: job.jobId, location: job.location },
    configuration: { query: { query: job.sql }, labels: job.labels },
    statistics: {
      creationTime: String(job.creationTime),
      startTime: String(job.creationTime),
      ...(job.endTime !== undefined ? { endTime: String(job.endTime) } : {}),
      query,
    },
    status: { state: job.state },
  };
}

export function syntheticBigQuery(start = NOW): SyntheticBigQuery {
  let now = start;
  const state = initialState(now);
  const requests: RecordedRequest[] = [];
  const effects: SyntheticEffect[] = [];

  const recordEffect = (operation: string, target: string, jobId?: string, detail?: Json): void => {
    effects.push({ operation, target, ...(jobId === undefined ? {} : { jobId }), ...(detail === undefined ? {} : { detail }) });
  };

  const jobForRun = (sql: string, body: unknown, jobId: string, projectId: string, location: string): SyntheticJob => {
    const stats = statisticsFor(sql);
    const configuration = (body as { configuration?: { labels?: Record<string, string> } } | undefined)?.configuration;
    const labels = configuration?.labels ?? {};
    const bytesProcessed = Number(stats["totalBytesProcessed"] ?? "0");
    const statementType = String(stats["statementType"] ?? "SELECT");
    const upper = sql.trim().toUpperCase();
    let numDmlAffectedRows = typeof stats["numDmlAffectedRows"] === "string" ? Number(stats["numDmlAffectedRows"]) : undefined;
    let effect: { readonly operation: string; readonly target: string; readonly detail: Json } | undefined;
    if (upper.startsWith("CREATE TABLE")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders_copy`);
      const [projectIdTarget = PROJECT, datasetId = DATASET, tableId = "orders_copy"] = target.split(".");
      const existing = state.tables[tableKey(projectIdTarget, datasetId, tableId)];
      const rows = existing?.rows ?? [];
      state.tables[tableKey(projectIdTarget, datasetId, tableId)] = {
        ...(existing ?? baseTable(tableId, false, rows)),
        projectId: projectIdTarget,
        datasetId,
        tableId,
        rows,
        numRows: String(rows.length),
        lastModifiedTime: String(now),
        etag: `etag_${jobId}`,
      };
      effect = { operation: "jobs.insert/CREATE_TABLE", target, detail: { statementType } };
    } else if (upper.startsWith("DELETE")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      const [projectIdTarget = PROJECT, datasetId = DATASET, tableId = "orders"] = target.split(".");
      const key = tableKey(projectIdTarget, datasetId, tableId);
      const existing = state.tables[key];
      const rows = existing?.rows ?? [];
      const match = /order_id\s*=\s*([0-9]+)/i.exec(sql);
      const kept = match === null ? [] : rows.filter((row) => {
        const cells = Array.isArray(row["f"]) ? (row["f"] as { readonly v?: string }[]) : [];
        return cells[0]?.v !== match[1];
      });
      const affected = rows.length - kept.length;
      numDmlAffectedRows = affected;
      if (existing !== undefined) {
        state.tables[key] = {
          ...existing,
          rows: kept,
          numRows: String(kept.length),
          lastModifiedTime: String(now),
          etag: `etag_${jobId}`,
        };
      }
      state.deletes.push({ jobId, target, affectedRows: affected, remainingRows: kept.length });
      effect = { operation: "jobs.insert/DELETE", target, detail: { statementType, affectedRows: affected } };
    } else if (upper.startsWith("GRANT")) {
      const target = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      state.grants.push({ jobId, table: target, sql });
      effect = { operation: "jobs.insert/GRANT_ON_TABLE", target, detail: { statementType } };
    } else if (upper.startsWith("EXPORT DATA")) {
      const uri = /uri\s*=\s*'([^']+)'/i.exec(sql)?.[1] ?? "gs://synthetic-exports/out-*.csv";
      const source = parseTableName(sql, `${PROJECT}.${DATASET}.orders`);
      state.exports.push({ jobId, uri, source });
      effect = { operation: "jobs.insert/EXPORT_DATA", target: source, detail: { statementType, uri } };
    } else if (upper.startsWith("CREATE RESERVATION")) {
      const name = /`([^`]+)`/.exec(sql)?.[1] ?? `${PROJECT}.us.daily`;
      state.reservations.push({ jobId, name });
      effect = { operation: "jobs.insert/CREATE_RESERVATION", target: name, detail: { statementType } };
    }
    const job: SyntheticJob = {
      jobId,
      projectId,
      location,
      sql,
      statementType,
      state: "DONE",
      creationTime: now,
      endTime: now,
      labels: { ...labels },
      bytesProcessed,
      bytesBilled: statementType === "CREATE_RESERVATION" ? 0 : Math.max(1048576, bytesProcessed),
      cacheHit: false,
      ...(typeof stats["ddlOperationPerformed"] === "string" ? { ddlOperationPerformed: stats["ddlOperationPerformed"] } : {}),
      ...(numDmlAffectedRows === undefined ? {} : { numDmlAffectedRows }),
      ...(Array.isArray(stats["referencedTables"])
        ? { referencedTables: stats["referencedTables"] as { projectId: string; datasetId: string; tableId: string }[] }
        : {}),
    };
    state.jobs[jobId] = job;
    if (effect !== undefined) recordEffect(effect.operation, effect.target, jobId, effect.detail);
    return job;
  };

  const answer = async (request: RecordedRequest): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname.replace("/bigquery/v2", "");
    const method = request.method;
    const body = request.body;

    if (url.hostname === "oauth2.googleapis.com" && path === "/token") {
      const field = ["access", "token"].join("_");
      return json(
        {
          [field]: "synthetic-access-token",
          expires_in: 3600,
          scope: ["openid", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/bigquery", WRITE_SCOPE].join(" "),
        },
        200,
        now,
      );
    }
    if (method === "GET" && path === "/tokeninfo") return json({ email: "ana@example.test", email_verified: "true" }, 200, now);

    if (method === "GET" && path === "/projects") {
      return json({ projects: state.projects.map((project) => ({ projectReference: { projectId: project.projectId }, friendlyName: project.friendlyName })), totalItems: state.projects.length }, 200, now);
    }
    const datasets = /^\/projects\/([^/]+)\/datasets$/.exec(path);
    if (method === "GET" && datasets !== null) {
      const projectId = decodeURIComponent(datasets[1]!);
      const items = Object.values(state.datasets).filter((dataset) => dataset.projectId === projectId);
      return json(
        {
          datasets: items.map((dataset) => ({ datasetReference: { projectId: dataset.projectId, datasetId: dataset.datasetId }, location: dataset.location })),
          totalItems: items.length,
        },
        200,
        now,
      );
    }
    const datasetTables = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables$/.exec(path);
    if (method === "GET" && datasetTables !== null) {
      const projectId = decodeURIComponent(datasetTables[1]!);
      const datasetId = decodeURIComponent(datasetTables[2]!);
      const items = Object.values(state.tables).filter((table) => table.projectId === projectId && table.datasetId === datasetId && table.type === "TABLE");
      return json(
        {
          tables: items.map((table) => ({
            kind: "bigquery#table",
            tableReference: tableRef(table.tableId, table.projectId, table.datasetId),
            type: table.type,
            location: table.location,
            ...(table.description !== undefined ? { description: table.description } : {}),
          })),
          totalItems: items.length,
        },
        200,
        now,
      );
    }
    const tableGet = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)$/.exec(path);
    if (method === "GET" && tableGet !== null) {
      const key = tableKey(decodeURIComponent(tableGet[1]!), decodeURIComponent(tableGet[2]!), decodeURIComponent(tableGet[3]!));
      const table = state.tables[key];
      if (table === undefined) return failure(404, "notFound", "Table not found", now);
      const view = table.type === "VIEW";
      return json(
        {
          kind: "bigquery#table",
          tableReference: tableRef(table.tableId, table.projectId, table.datasetId),
          type: table.type,
          location: table.location,
          etag: table.etag,
          numBytes: table.numBytes,
          numRows: table.numRows,
          lastModifiedTime: table.lastModifiedTime,
          ...(view ? { view: { query: table.tableId === "restricted_view" ? "SELECT order_id FROM restricted_orders" : "SELECT order_id FROM orders", useLegacySql: false } } : {}),
          ...(table.type === "MATERIALIZED_VIEW" ? { materializedView: { query: "SELECT order_id FROM orders" } } : {}),
          schema: table.schema,
          ...(table.description !== undefined ? { description: table.description } : {}),
        },
        200,
        now,
      );
    }
    const tableData = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)\/data$/.exec(path);
    if (method === "GET" && tableData !== null) {
      const table = state.tables[tableKey(decodeURIComponent(tableData[1]!), decodeURIComponent(tableData[2]!), decodeURIComponent(tableData[3]!))];
      if (table === undefined) return failure(404, "notFound", "Table not found", now);
      return json({ totalRows: String(table.rows.length), rows: table.rows }, 200, now);
    }
    const policies = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/tables\/([^/]+)\/rowAccessPolicies$/.exec(path);
    if (method === "GET" && policies !== null) {
      const table = state.tables[tableKey(decodeURIComponent(policies[1]!), decodeURIComponent(policies[2]!), decodeURIComponent(policies[3]!))];
      if (table?.rowAccessPolicy === true) {
        return json(
          {
            rowAccessPolicies: [
              {
                rowAccessPolicyReference: {
                  projectId: table.projectId,
                  datasetId: table.datasetId,
                  tableId: table.tableId,
                  policyId: "policy_1",
                },
              },
            ],
          },
          200,
          now,
        );
      }
      return json({}, 200, now);
    }
    const routines = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/routines$/.exec(path);
    if (method === "GET" && routines !== null) return json({ routines: state.routines, totalItems: state.routines.length }, 200, now);
    const routine = /^\/projects\/([^/]+)\/datasets\/([^/]+)\/routines\/([^/]+)$/.exec(path);
    if (method === "GET" && routine !== null) {
      const found = state.routines[0]!;
      const reference = found["routineReference"] as Record<string, unknown>;
      return json(
        {
          kind: "bigquery#routine",
          routineReference: reference,
          etag: "retag_1",
          lastModifiedTime: String(NOW - 90_000),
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
      const projectId = decodeURIComponent(queries[1]!);
      return json(
        { kind: "bigquery#queryResponse", jobReference: { projectId, jobId: "job_estimate", location: LOCATION }, statementType: "SELECT", totalBytesProcessed: "1048576", jobComplete: true },
        200,
        now,
      );
    }
    const jobsInsert = /^\/projects\/([^/]+)\/jobs$/.exec(path);
    if (method === "POST" && jobsInsert !== null) {
      const projectId = decodeURIComponent(jobsInsert[1]!);
      const sql = sqlOf(body);
      const reference = (body as { jobReference?: { jobId?: string; projectId?: string; location?: string } } | undefined)?.jobReference;
      const location = reference?.location ?? LOCATION;
      const project = reference?.projectId ?? projectId;
      if (dryRunOf(body)) {
        return json(
          {
            kind: "bigquery#job",
            jobReference: { projectId: project, jobId: "job_dry", location },
            statistics: { query: statisticsFor(sql) },
          },
          200,
          now,
        );
      }
      const jobId = reference?.jobId ?? "job_run";
      if (state.jobs[jobId] !== undefined) return failure(409, "duplicate", "Already Exists: Job exists", now);
      const job = jobForRun(sql, body, jobId, project, location);
      return json(jobWire(job), 200, now);
    }
    const jobGet = /^\/projects\/([^/]+)\/jobs\/([^/]+)$/.exec(path);
    if (method === "GET" && jobGet !== null) {
      const job = state.jobs[decodeURIComponent(jobGet[2]!)];
      if (job === undefined) return failure(404, "notFound", "Job not found", now);
      return json(jobWire(job), 200, now);
    }
    const jobList = /^\/projects\/([^/]+)\/jobs$/.exec(path);
    if (method === "GET" && jobList !== null) {
      const projectId = decodeURIComponent(jobList[1]!);
      const stateFilter = url.searchParams.get("stateFilter");
      const min = Number(url.searchParams.get("minCreationTime") ?? Number.NEGATIVE_INFINITY);
      const max = Number(url.searchParams.get("maxCreationTime") ?? Number.POSITIVE_INFINITY);
      const maxResults = Number(url.searchParams.get("maxResults") ?? "100");
      const items = Object.values(state.jobs)
        .filter((job) => job.projectId === projectId)
        .filter((job) => job.creationTime >= min && job.creationTime <= max)
        .filter((job) => stateFilter === null || job.state === stateFilter)
        .sort((left, right) => right.creationTime - left.creationTime || (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0))
        .slice(0, maxResults)
        .map((job) => ({
          ...jobWire(job),
          state: job.state,
        }));
      return json({ kind: "bigquery#jobList", jobs: items, totalItems: items.length }, 200, now);
    }
    const jobCancel = /^\/projects\/([^/]+)\/jobs\/([^/]+)\/cancel$/.exec(path);
    if (method === "POST" && jobCancel !== null) {
      const job = state.jobs[decodeURIComponent(jobCancel[2]!)];
      if (job === undefined) return failure(404, "notFound", "Job not found", now);
      const cancelled: SyntheticJob = { ...job, state: "DONE", endTime: now, cancelled: true };
      state.jobs[job.jobId] = cancelled;
      state.cancels.push({ jobId: job.jobId, at: now });
      recordEffect("jobs.cancel", job.jobId, job.jobId, { projectId: job.projectId });
      return json({ kind: "bigquery#jobCancelResponse", job: jobWire(cancelled) }, 200, now);
    }
    const results = /^\/projects\/([^/]+)\/queries\/([^/]+)$/.exec(path);
    if (method === "GET" && results !== null) {
      const jobId = decodeURIComponent(results[2]!);
      const job = state.jobs[jobId];
      if (job === undefined) {
        return json(
          {
            kind: "bigquery#getQueryResultsResponse",
            jobReference: { projectId: PROJECT, jobId, location: LOCATION },
            jobComplete: true,
            schema: { fields: [...FIELDS] },
            totalRows: String(ROWS.length),
            rows: ROWS,
          },
          200,
          now,
        );
      }
      if (job.state !== "DONE") {
        return json(
          {
            kind: "bigquery#getQueryResultsResponse",
            jobReference: { projectId: job.projectId, jobId: job.jobId, location: job.location },
            jobComplete: false,
          },
          200,
          now,
        );
      }
      const profile = /AS column_name/i.test(job.sql);
      const search = /INFORMATION_SCHEMA\.COLUMN_FIELD_PATHS/i.test(job.sql);
      const partitions = /INFORMATION_SCHEMA\.PARTITIONS/i.test(job.sql);
      const fields = search
        ? [...SEARCH_FIELDS]
        : partitions
          ? [...PARTITION_FIELDS]
          : profile
            ? [
                { name: "column_name", type: "STRING", mode: "NULLABLE" },
                { name: "nulls", type: "INT64", mode: "NULLABLE" },
                { name: "distinct_approx", type: "INT64", mode: "NULLABLE" },
                { name: "min_value", type: "STRING", mode: "NULLABLE" },
                { name: "max_value", type: "STRING", mode: "NULLABLE" },
                { name: "quantiles", type: "STRING", mode: "NULLABLE" },
                { name: "top_values", type: "STRING", mode: "NULLABLE" },
              ]
            : [...FIELDS];
      const rows = search
        ? [{ f: [{ v: PROJECT }, { v: DATASET }, { v: "orders" }, { v: "order_id" }, { v: "order_id" }, { v: "the order identifier" }] }]
        : partitions
          ? [
              { f: [{ v: "orders" }, { v: "20261119" }, { v: "1" }, { v: "1024" }, { v: "2026-11-19T00:00:00.000Z" }] },
              { f: [{ v: "orders" }, { v: "20261120" }, { v: "1" }, { v: "1024" }, { v: "2026-11-20T00:00:00.000Z" }] },
            ]
          : profile
            ? [
                {
                  f: [
                    { v: "order_id" },
                    { v: "0" },
                    { v: "2" },
                    { v: "1" },
                    { v: "2" },
                    { v: "[1,1,1,1,2]" },
                    { v: '[[1,1],[2,1]]' },
                  ],
                },
              ]
            : ROWS;
      return json(
        {
          kind: "bigquery#getQueryResultsResponse",
          jobReference: { projectId: job.projectId, jobId: job.jobId, location: job.location },
          jobComplete: true,
          schema: { fields },
          totalRows: String(rows.length),
          rows,
        },
        200,
        now,
      );
    }
    return failure(404, "notFound", `The synthetic backend has no answer for ${method} ${path}`, now);
  };

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = input instanceof Request && init?.body === undefined ? (method === "GET" || method === "HEAD" ? undefined : await input.clone().text().then((text) => (text === "" ? undefined : JSON.parse(text))).catch(() => undefined)) : bodyOf(init);
    const request: RecordedRequest = { method, url, ...(body === undefined ? {} : { body }), ...(url.includes("/jobs") && body !== undefined ? { dryRun: dryRunOf(body) } : {}) };
    requests.push(request);
    return await answer(request);
  }) as typeof globalThis.fetch;

  const seedJob: SyntheticBigQuery["seedJob"] = (seed) => {
    const sql = seed.sql ?? (seed.statementType === "CREATE_TABLE" ? `CREATE TABLE \`${PROJECT}.${DATASET}.orders_copy\` (order_id INT64)` : `SELECT * FROM \`${PROJECT}.${DATASET}.orders\``);
    const statementType = seed.statementType ?? (sql.trim().toUpperCase().startsWith("CREATE TABLE") ? "CREATE_TABLE" : "SELECT");
    const jobState = seed.state ?? "DONE";
    const job: SyntheticJob = {
      jobId: seed.jobId,
      projectId: seed.projectId ?? PROJECT,
      location: seed.location ?? LOCATION,
      sql,
      statementType,
      state: jobState,
      creationTime: seed.creationTime ?? now - 3_600_000,
      ...(seed.endTime !== undefined ? { endTime: seed.endTime } : jobState === "DONE" ? { endTime: (seed.creationTime ?? now - 3_600_000) + 60_000 } : {}),
      labels: { ...(seed.labels ?? { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" }) },
      bytesProcessed: seed.bytesProcessed ?? 1048576,
      bytesBilled: seed.bytesBilled ?? 1048576,
      cacheHit: seed.cacheHit ?? false,
      ...(seed.ddlOperationPerformed !== undefined ? { ddlOperationPerformed: seed.ddlOperationPerformed } : {}),
      ...(seed.numDmlAffectedRows !== undefined ? { numDmlAffectedRows: seed.numDmlAffectedRows } : {}),
      ...(seed.referencedTables !== undefined ? { referencedTables: seed.referencedTables } : {}),
    };
    state.jobs[job.jobId] = job;
    return job;
  };

  return {
    fetch: fetchImpl,
    requests,
    effects,
    state,
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    setNow: (ms) => {
      now = ms;
    },
    seedJob,
    job: (jobId) => state.jobs[jobId],
    table: (name) => state.tables[name],
    snapshot: () => JSON.stringify({ state, effects }),
  };
}
