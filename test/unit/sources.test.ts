import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { JOBS, PROJECT, TIE_END } from "../support/google.js";
import { harness, testBus, testCall } from "../support/harness.js";

const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** A valid bigquery.query read and its exact SQL, project and location scope. */
function queryInput(sql: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const project = typeof extra["project"] === "string" ? extra["project"] : PROJECT;
  const location = typeof extra["location"] === "string" ? extra["location"] : "US";
  return { source: "query", sql, project, location, scope: { sql, project, location }, ...extra };
}

/** A valid bigquery.saved read with its confirmed queries scope. */
const savedInput = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ source: "saved", name, scope: { queries: [name] }, ...extra });

describe("sources", () => {
  test("events_list answers a page of finished jobs, oldest first", async () => {
    const h = harness();
    const page = (await h.handlers.events_list!.run({ source: "jobs", account: "work" }, testCall("work"))) as Record<string, unknown>;
    expect(page.source).toBe("jobs");
    expect(page.account).toBe("work");
    expect(page.trust).toBe("untrusted");
    expect((page.owner as { id: string }).id).toBe("bigquery:account:work");
    const events = page.events as { external_id: string; kind: string; title: string; hash: string; occurred_at: string }[];
    expect(events.map((event) => event.external_id)).toEqual(["alpha-analytics:US:oc_00000000-0000-4000-8000-000000000001", "alpha-analytics:US:oc_00000000-0000-4000-8000-000000000002"]);
    expect(events[0]?.occurred_at < events[1]!.occurred_at).toBe(true);
    expect(events.every((event) => event.kind === "x-bigquery/job")).toBe(true);
    expect(events[0]?.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(typeof page.cursor).toBe("string");
    expect(page.more).toBe(false);
  });

  test("events_list emits x-bigquery/job events with job, project, location and table ids, and actions map them", async () => {
    const h = harness();
    const page = (await h.handlers.events_list!.run({ source: "jobs", account: "work" }, testCall("work"))) as {
      events: { kind: string; ids?: Record<string, unknown> }[];
    };
    expect(page.events.length).toBeGreaterThan(0);
    for (const event of page.events) {
      expect(event.kind).toBe("x-bigquery/job");
      expect(event.ids).toMatchObject({ jobId: expect.any(String), projectId: PROJECT, location: "US" });
    }
    expect(page.events[0]?.ids).toMatchObject({ jobId: JOBS[0]!.jobId, projectId: PROJECT, location: "US" });
    const mapped = new Set(
      h.manifest.actions.flatMap((action) =>
        (action.appliesTo?.events ?? []).flatMap((binding) => (typeof binding.kind === "string" ? [binding.kind] : (binding.kind ?? []))),
      ),
    );
    expect([...mapped]).toEqual(["x-bigquery/job"]);
    for (const id of ["bigquery.cancel", "bigquery.save"]) {
      const action = h.manifest.actions.find((entry) => entry.id === id);
      expect(action?.appliesTo?.sources).toEqual(["bigquery.jobs"]);
      expect(action?.appliesTo?.events).toEqual([
        { kind: "x-bigquery/job", input: { project: "ids.projectId", jobId: "ids.jobId", location: "ids.location" } },
      ]);
      const properties = (action?.input["properties"] ?? {}) as Record<string, unknown>;
      for (const field of Object.keys(action?.appliesTo?.events?.[0]?.input ?? {})) expect(properties).toHaveProperty(field);
    }
  });

  test("the next page from a cursor lists nothing new", async () => {
    const h = harness();
    const first = (await h.handlers.events_list!.run({ source: "jobs" }, testCall("work"))) as Record<string, unknown>;
    const next = (await h.handlers.events_list!.run({ source: "jobs", cursor: first.cursor }, testCall("work"))) as Record<string, unknown>;
    expect(next.events).toEqual([]);
    expect(next.account).toBe("work");
  });

  /**
   * Every page of one `since` read, with `limit: 1`, until `more: false`. Every page carries the same `since` and then
   * its cursor, so a cursor that lost the window and re-applied `since` would repeat an event.
   */
  async function pageSinceUntilDone(h: ReturnType<typeof harness>, since: string): Promise<{ pages: Record<string, unknown>[]; events: { external_id: string; occurred_at: string }[] }> {
    const pages: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let read = 0; read < 10; read += 1) {
      const page = (await h.handlers.events_list!.run({ source: "jobs", since, limit: 1, ...(cursor === undefined ? {} : { cursor }) }, testCall("work"))) as Record<string, unknown>;
      pages.push(page);
      expect(page.gap).toBeUndefined();
      cursor = page.cursor as string;
      if (page.more === false) return { pages, events: pages.flatMap((entry) => entry.events as { external_id: string; occurred_at: string }[]) };
    }
    throw new Error("the read did not reach more: false within 10 pages");
  }

  test("since plus a page limit: every matching event once, and one timestamp across pages", async () => {
    const h = harness({}, { tie: true });
    const { pages, events } = await pageSinceUntilDone(h, "2026-11-20T08:00:00Z");
    // Both pages carry the same occurred_at: the tie a timestamp-only cursor would lose.
    expect(new Set(events.map((event) => event.occurred_at))).toEqual(new Set([new Date(TIE_END).toISOString()]));
    expect(events.map((event) => event.external_id).sort()).toEqual(JOBS.map((job) => `alpha-analytics:US:${job.jobId}`).sort());
    expect(new Set(events.map((event) => event.external_id)).size).toBe(JOBS.length);
    expect(pages).toHaveLength(JOBS.length);
    expect(pages.at(-1)?.more).toBe(false);
  });

  test("since plus limit 1 pages to the end with every matching event exactly once", async () => {
    const h = harness();
    const { events } = await pageSinceUntilDone(h, "2026-11-20T08:00:00Z");
    expect(events.map((event) => event.external_id).sort()).toEqual(JOBS.map((job) => `alpha-analytics:US:${job.jobId}`).sort());
    expect(new Set(events.map((event) => event.external_id)).size).toBe(events.length);
  });

  test("another account's cursor is refused, never restarted", async () => {
    const h = harness();
    const first = (await h.handlers.events_list!.run({ source: "jobs" }, testCall("work"))) as Record<string, unknown>;
    await expect(h.handlers.events_list!.run({ source: "jobs", cursor: first.cursor }, testCall("personal"))).rejects.toMatchObject({ refusal: { code: "CURSOR_INVALID" } });
  });

  test("a source the plugin does not have is refused", async () => {
    const h = harness();
    await expect(h.handlers.events_list!.run({ source: "orders" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "SOURCE_UNKNOWN" } });
  });

  test("saved_read answers the table shape from one saved query", async () => {
    const h = harness();
    const snapshot = (await h.handlers.saved_read!.run(savedInput("revenue"), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const data = snapshot.data as { columns: { key: string; label: string }[]; rows: Record<string, unknown>[] };
    expect(data.columns.map((column) => column.key)).toEqual(["c1", "c2", "c3"]);
    expect(data.columns[1]?.label).toBe("order_date");
    expect(data.rows[0]).toEqual({ c1: 1, c2: "2026-11-19", c3: "120.50" });
    expect(typeof snapshot.asOf).toBe("string");
    expect((snapshot.cost as { units: unknown[] }).units.length).toBe(1);
  });

  test("saved_read refuses a name outside the confirmed scope and enforces membership locally", async () => {
    const h = harness({
      savedQueries: {
        revenue: { sql: "SELECT order_date, total FROM `alpha-analytics.sales.orders` ORDER BY order_date" },
        refunds: { sql: "SELECT order_id FROM `alpha-analytics.sales.orders`" },
      },
    });
    const before = h.google.requests.length;
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["other"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "refunds", scope: { queries: ["revenue"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: "revenue" } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["revenue", "revenue"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    expect(h.google.requests).toHaveLength(before);
    const allowed = (await h.handlers.saved_read!.run({ name: "refunds", scope: { queries: ["revenue", "refunds"] } }, testCall("work"))) as Record<string, unknown>;
    expect(allowed.trust).toBe("untrusted");
    const run = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun !== true);
    expect((run?.body as { configuration: { query: { query: string } } }).configuration.query.query).toBe("SELECT order_id FROM `alpha-analytics.sales.orders`");
  });

  test("saved_list offers each saved query with its SQL and narrows to a confirmed scope", async () => {
    const h = harness();
    const answer = (await h.handlers.saved_list!.run({}, testCall("work"))) as { options: { id: string; label: string }[] };
    expect(answer.options).toHaveLength(1);
    expect(answer.options[0]?.id).toBe("revenue");
    expect(answer.options[0]?.label).toContain("SELECT order_date");
    const scoped = (await h.handlers.saved_list!.run({ scope: { queries: ["revenue"] } }, testCall("work"))) as { options: { id: string }[] };
    expect(scoped.options.map((option) => option.id)).toEqual(["revenue"]);
    const before = h.google.requests.length;
    for (const scope of [{}, { queries: [] }, { queries: "revenue" }, { queries: ["other"] }, { other: ["revenue"] }]) {
      await expect(h.handlers.saved_list!.run({ scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("saved_read and saved_list treat inherited Object names as absent and refuse before any provider call", async () => {
    const h = harness();
    const before = h.google.requests.length;
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      await expect(h.handlers.saved_read!.run({ name, scope: { queries: [name] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
      await expect(h.handlers.saved_list!.run({ scope: { queries: [name] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("saved_list and saved_read preserve exact own configured names such as constructor and __proto__", async () => {
    const savedQueries = JSON.parse('{"constructor":{"sql":"SELECT 1"},"__proto__":{"sql":"SELECT 2"}}') as Record<string, { sql: string }>;
    const h = harness({ savedQueries });
    const answer = (await h.handlers.saved_list!.run({}, testCall("work"))) as { options: { id: string; label: string }[] };
    expect(answer.options.map((option) => option.id).sort()).toEqual(["__proto__", "constructor"]);
    expect(answer.options.find((option) => option.id === "constructor")?.label).toContain("constructor: SELECT 1");
    expect(answer.options.find((option) => option.id === "__proto__")?.label).toContain("__proto__: SELECT 2");
    for (const name of ["constructor", "__proto__"]) {
      const scoped = (await h.handlers.saved_list!.run({ scope: { queries: [name] } }, testCall("work"))) as { options: { id: string }[] };
      expect(scoped.options.map((option) => option.id)).toEqual([name]);
      const before = h.google.requests.length;
      const snapshot = (await h.handlers.saved_read!.run({ name, scope: { queries: [name] } }, testCall("work"))) as Record<string, unknown>;
      expect(snapshot.trust).toBe("untrusted");
      const run = h.google.requests.slice(before).find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun !== true);
      expect((run?.body as { configuration: { query: { query: string } } }).configuration.query.query).toBe(savedQueries[name]!.sql);
      const other = name === "constructor" ? "__proto__" : "constructor";
      const after = h.google.requests.length;
      await expect(h.handlers.saved_read!.run({ name, scope: { queries: [other] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
      expect(h.google.requests).toHaveLength(after);
    }
  });

  test("inherited Object names are not configured account aliases", async () => {
    const h = harness();
    const before = h.google.requests.length;
    for (const alias of ["constructor", "__proto__", "toString"]) {
      await expect(h.handlers.saved_list!.run({}, testCall(alias))).rejects.toMatchObject({ refusal: { code: "ACCOUNT_UNKNOWN" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("query_read answers the table shape from the app's own SQL", async () => {
    const h = harness();
    const snapshot = (await h.handlers.query_read!.run(queryInput(`SELECT order_id, order_date, total FROM \`${PROJECT}.sales.orders\``), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const data = snapshot.data as { columns: { key: string; label: string }[]; rows: Record<string, unknown>[] };
    expect(data.columns.map((column) => column.key)).toEqual(["c1", "c2", "c3"]);
    expect(data.columns.map((column) => column.label)).toEqual(["order_id", "order_date", "total"]);
    expect(data.rows[0]).toEqual({ c1: 1, c2: "2026-11-19", c3: "120.50" });
    const dry = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun === true);
    expect((dry?.body as { configuration: { query: { query: string } } }).configuration.query.query).toContain("SELECT order_id");
    expect(typeof snapshot.asOf).toBe("string");
    expect((snapshot.cost as { units: unknown[] }).units.length).toBe(1);
  });

  test("query_read passes the app's project and location to the job", async () => {
    const h = harness();
    await h.handlers.query_read!.run(queryInput(`SELECT order_id FROM \`${PROJECT}.sales.orders\``, { project: PROJECT, location: "EU" }), testCall("work"));
    const dry = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun === true);
    expect((dry?.body as { jobReference: { projectId: string; location: string } }).jobReference).toMatchObject({ projectId: PROJECT, location: "EU" });
  });

  test("query_read requires exact project and location params and never substitutes account billing defaults", async () => {
    const h = harness({ accounts: { work: { billingProject: PROJECT, location: "EU" } } });
    const sql = `SELECT order_id FROM \`${PROJECT}.sales.orders\``;
    const before = h.google.requests.length;
    for (const missing of [
      { source: "query", sql, scope: { sql, project: PROJECT, location: "EU" } },
      { source: "query", sql, project: PROJECT, scope: { sql, project: PROJECT, location: "EU" } },
      { source: "query", sql, location: "EU", scope: { sql, project: PROJECT, location: "EU" } },
    ]) {
      await expect(h.handlers.query_read!.run(missing, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);

    const snapshot = (await h.handlers.query_read!.run({ source: "query", sql, project: PROJECT, location: "EU", scope: { sql, project: PROJECT, location: "EU" } }, testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const dry = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun === true);
    expect((dry?.body as { jobReference: { location?: string } }).jobReference.location).toBe("EU");
  });

  test("query_read preserves multiline and long SQL exactly and refuses any changed text or array coercion", async () => {
    const h = harness();
    const sql = `SELECT\n  order_id,\n  total -- ${"long comment ".repeat(20)}\nFROM \`${PROJECT}.sales.orders\`\nORDER BY order_id`;
    expect(sql.length).toBeGreaterThan(200);
    const snapshot = (await h.handlers.query_read!.run(queryInput(sql), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const dry = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun === true);
    expect((dry?.body as { configuration: { query: { query: string } } }).configuration.query.query).toBe(sql);
    const before = h.google.requests.length;
    for (const scope of [
      { sql: `${sql} `, project: PROJECT, location: "US" },
      { sql: sql.replace("\n", " "), project: PROJECT, location: "US" },
      { sql: [sql], project: PROJECT, location: "US" },
      { sql, project: [PROJECT], location: "US" },
      { sql, project: PROJECT, location: ["US"] },
    ]) {
      await expect(h.handlers.query_read!.run({ source: "query", sql, project: PROJECT, location: "US", scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("query_read refuses a statement that does not read", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run(queryInput(`DELETE FROM \`${PROJECT}.sales.orders\` WHERE order_id = 1`), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
  });

  test("query_read refuses SQL without a statement", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run(queryInput("   "), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
  });

  test("query_read refuses a query the cache cannot serve unless the host allows it", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run(queryInput("SELECT CURRENT_DATE()"), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    const allowed = harness({ querySource: { allowUncached: true } });
    const snapshot = (await allowed.handlers.query_read!.run(queryInput("SELECT CURRENT_DATE()"), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
  });

  test("query_read honours querySource.maxBytes as the job's cap", async () => {
    const h = harness({ querySource: { maxBytes: "2MiB" } });
    await h.handlers.query_read!.run(queryInput(`SELECT order_id FROM \`${PROJECT}.sales.orders\``), testCall("work"));
    const run = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun !== true);
    expect((run?.body as { configuration: { query: { maximumBytesBilled: string } } }).configuration.query.maximumBytesBilled).toBe(String(2 * 2 ** 20));
  });

  test("query_read is refused by the account's dataset fence", async () => {
    const h = harness({ accounts: { work: { billingProject: PROJECT, datasets: { deny: [`${PROJECT}.sales`] } } } });
    await expect(h.handlers.query_read!.run(queryInput(`SELECT order_id FROM \`${PROJECT}.sales.orders\``), testCall("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } });
  });

  test("query_read answers UNAVAILABLE rather than waiting past its budget", async () => {
    const h = harness({}, { running: true });
    await expect(h.handlers.query_read!.run(queryInput(`SELECT order_id FROM \`${PROJECT}.sales.orders\``), testCall("work"))).rejects.toMatchObject({ refusal: { code: "UNAVAILABLE" } });
  });

  test("probe names the account for each declared source", async () => {
    const h = harness();
    for (const source of ["jobs", "saved", "query", "datasets", "tables", "routines"]) {
      const answer = (await h.handlers.probe!.run({ source }, testCall("work"))) as Record<string, unknown>;
      expect(answer).toMatchObject({ source, account: "work", trust: "untrusted", owner: { id: "bigquery:account:work" } });
    }
  });

  test("datasets_read lists the datasets of confirmed projects as a free list snapshot", async () => {
    const h = harness();
    const answer = (await h.handlers.datasets_read!.run({ source: "datasets", scope: { projects: [PROJECT] } }, testCall("work"))) as Record<string, unknown>;
    expect(answer).toMatchObject({
      data: { items: [{ id: `${PROJECT}.sales`, text: `${PROJECT}.sales`, note: "location US" }], editable: false },
      asOf: "2026-11-20T09:00:00.000Z",
      trust: "untrusted",
    });
    expect(answer.cost).toBeUndefined();
    expect(h.google.requests).toHaveLength(1);
    expect(h.google.requests[0]?.url).toContain(`/projects/${PROJECT}/datasets`);
  });

  test("tables_read and routines_read list each confirmed dataset as free list snapshots", async () => {
    const h = harness();
    const tables = (await h.handlers.tables_read!.run({ source: "tables", scope: { datasets: [`${PROJECT}.sales`] } }, testCall("work"))) as {
      data: { items: { id: string; text: string; note?: string }[]; editable: boolean };
    };
    expect(tables).toMatchObject({ data: { editable: false }, trust: "untrusted" });
    expect(tables.data.items.map((item) => item.id)).toEqual([`${PROJECT}.sales.orders`, `${PROJECT}.sales.restricted_orders`]);
    expect(tables.data.items[0]?.note).toBe("TABLE");

    const routines = (await h.handlers.routines_read!.run({ source: "routines", scope: { datasets: [`${PROJECT}.sales`] } }, testCall("work"))) as {
      data: { items: { id: string; text: string; note?: string }[]; editable: boolean };
    };
    expect(routines.data.items).toEqual([{ id: `${PROJECT}.sales.routine_fn`, text: `${PROJECT}.sales.routine_fn`, note: "SCALAR_FUNCTION, SQL" }]);
  });

  test("catalog scopes refuse missing, malformed and oversized selections before any provider call", async () => {
    const h = harness();
    const before = h.google.requests.length;
    for (const scope of [undefined, {}, { projects: [] }, { projects: PROJECT }, { projects: ["bad"] }, { projects: [""] }, { other: [PROJECT] }, { projects: Array.from({ length: 21 }, (_, index) => `project-${index}-1234`) }]) {
      await expect(h.handlers.datasets_read!.run({ source: "datasets", scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    for (const scope of [undefined, {}, { datasets: [] }, { datasets: `${PROJECT}.sales` }, { datasets: ["alpha-analytics"] }, { datasets: ["bad..path"] }, { datasets: ["alpha-analytics.sales", "alpha-analytics.sales"] }, { datasets: Array.from({ length: 21 }, (_, index) => `${PROJECT}.dataset_${index}`) }]) {
      await expect(h.handlers.tables_read!.run({ source: "tables", scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
      await expect(h.handlers.routines_read!.run({ source: "routines", scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("catalog sources omit datasets outside the account's dataset fence", async () => {
    const denied = harness({ accounts: { work: { billingProject: PROJECT, datasets: { deny: [`${PROJECT}.sales`] } } } });
    const datasets = (await denied.handlers.datasets_read!.run({ source: "datasets", scope: { projects: [PROJECT] } }, testCall("work"))) as { data: { items: unknown[] } };
    expect(datasets.data.items).toEqual([]);
    const before = denied.google.requests.length;
    const tables = (await denied.handlers.tables_read!.run({ source: "tables", scope: { datasets: [`${PROJECT}.sales`] } }, testCall("work"))) as { data: { items: unknown[] } };
    expect(tables.data.items).toEqual([]);
    expect(denied.google.requests).toHaveLength(before);
  });

  test("the manifest declares bigquery.query as a personal snapshot whose SQL comes from the read", () => {
    const source = harness().manifest.sources.find((entry) => entry.id === "bigquery.query");
    expect(source).toMatchObject({ kind: "snapshot", output: "table", method: "query_read", private: true, category: "work" });
    expect(source?.kind === "snapshot" ? source.params : undefined).toMatchObject({
      sql: { type: "string", required: true, binding: { kind: "scope", key: "sql" } },
      project: { type: "string", required: true, binding: { kind: "scope", key: "project" } },
      location: { type: "string", required: true, binding: { kind: "scope", key: "location" } },
    });
    expect(source?.scope).toMatchObject({
      keys: [
        { key: "sql", kind: "opaque" },
        { key: "project", kind: "scalar" },
        { key: "location", kind: "scalar" },
      ],
    });
    const saved = harness().manifest.sources.find((entry) => entry.id === "bigquery.saved");
    expect(saved?.kind === "snapshot" ? saved.params : undefined).toMatchObject({
      name: { type: "string", minLength: 1, maxLength: 64, required: true, binding: { kind: "authority", capability: "bigquery.saved.name" } },
    });
    expect(saved?.scope?.keys).toMatchObject([{ key: "queries", kind: "set" }]);
  });

  test("every source declares a category, stays personal and advertises only the bus signal it emits", async () => {
    const h = harness();
    for (const source of h.manifest.sources) {
      expect(source.category, source.id).toBe("work");
      expect(source.private, source.id).toBe(true);
      expect(source.signals, source.id).toEqual(source.id === "bigquery.jobs" ? ["bus"] : undefined);
    }
    expect(h.manifest.events).toEqual({ changed: {} });
    const bus = testBus(h.emissions);
    await h.handlers.query!.run({ sql: `SELECT order_id FROM \`${PROJECT}.sales.orders\`` }, testCall("work", { bus }));
    await h.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: await h.handlers.plan_query!.run({ sql: `SELECT order_id FROM \`${PROJECT}.sales.restricted_orders\`` }, testCall("work")), bus }));
    expect(h.emissions.map((emission) => emission.event)).toEqual(["changed", "changed"]);
    expect(h.emissions.every((emission) => JSON.stringify(emission.data).includes("bigquery.jobs"))).toBe(true);
  });

  test("explicit empty, unknown or empty-list source scopes are refused before any provider call", async () => {
    const h = harness();
    const before = h.google.requests.length;
    for (const scope of [{}, { projects: [] }, { projects: PROJECT }, { projects: [""] }, { other: ["alpha-analytics"] }]) {
      await expect(h.handlers.events_list!.run({ source: "jobs", scope }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: {} }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: [] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: [] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    const sql = `SELECT order_id FROM \`${PROJECT}.sales.orders\``;
    for (const input of [
      { source: "query", sql },
      { ...queryInput(sql), scope: {} },
      { ...queryInput(sql), scope: { sql } },
      { ...queryInput(sql), scope: { ...((queryInput(sql).scope as object)), location: "" } },
      { ...queryInput(sql), scope: { ...((queryInput(sql).scope as object)), location: ["US"] } },
      { ...queryInput(sql), scope: { ...((queryInput(sql).scope as object)), sql: [sql] } },
      { ...queryInput(sql), scope: { ...((queryInput(sql).scope as object)), extra: ["x"] } },
    ]) {
      await expect(h.handlers.query_read!.run(input, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("source scopes restrict events projects, saved queries and the exact query SQL, project and location", async () => {
    const h = harness();
    const allowed = await h.handlers.events_list!.run({ source: "jobs", scope: { projects: [PROJECT] } }, testCall("work"));
    const crossScope = await h.handlers.events_list!.run({ source: "jobs", scope: { projects: ["other-project-1234"] }, cursor: (allowed as { cursor: string }).cursor }, testCall("work")).catch((error: unknown) => error);
    expect(crossScope).toMatchObject({ refusal: { code: "CURSOR_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["other"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["revenue", "other"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    const sql = `SELECT order_id FROM \`${PROJECT}.sales.orders\``;
    const matched = (await h.handlers.query_read!.run(queryInput(sql), testCall("work"))) as Record<string, unknown>;
    expect(matched.trust).toBe("untrusted");
    const before = h.google.requests.length;
    for (const wrong of [
      { ...queryInput(sql), scope: { sql, project: PROJECT, location: "EU" } },
      { ...queryInput(sql), scope: { sql, project: "other-project-1234", location: "US" } },
      { ...queryInput(sql), scope: { sql: "SELECT 1", project: PROJECT, location: "US" } },
      { ...queryInput(sql), scope: { sql: `${sql} `, project: PROJECT, location: "US" } },
      { ...queryInput(sql), scope: { sql, project: PROJECT, location: "US", extra: "x" } },
    ]) {
      await expect(h.handlers.query_read!.run(wrong, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });

  test("a revoked alias is refused before any source provider call", async () => {
    const h = harness();
    const revoked: string[] = [];
    const handlers = (await import("../../src/handlers/index.js")).createHandlers({
      manifest: h.manifest,
      ports: h.ports,
      options: h.options,
      version: "0.0.10",
      hostVersion: "2.6.7",
      accountProblems: [],
      revokeAccount: async (alias) => {
        revoked.push(alias);
        h.auth.signedIn.delete(alias);
      },
    });
    const plan = await handlers.plan_revoke!.run({}, testCall("work"));
    await handlers.revoke!.run({ planId: "plan_x" }, testCall("work", { plan }));
    expect(revoked).toEqual(["work"]);
    const before = h.google.requests.length;
    await expect(handlers.events_list!.run({ source: "jobs" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "NEEDS_SIGN_IN" } });
    await expect(handlers.query_read!.run(queryInput(`SELECT order_id FROM \`${PROJECT}.sales.orders\``), testCall("work"))).rejects.toMatchObject({ refusal: { code: "NEEDS_SIGN_IN" } });
    expect(h.google.requests).toHaveLength(before);
  });

  test("snapshot parameter bounds refuse empty and oversized values before any provider call", async () => {
    const h = harness();
    const before = h.google.requests.length;
    await expect(h.handlers.query_read!.run(queryInput(""), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.query_read!.run(queryInput(`SELECT 1`, { project: "p".repeat(129) }), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run(savedInput("n".repeat(65)), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    expect(h.google.requests).toHaveLength(before);
  });

  test("probe names the account and its owner, with no content", async () => {
    const h = harness();
    const answer = (await h.handlers.probe!.run({ source: "jobs" }, testCall("work"))) as Record<string, unknown>;
    expect(answer).toMatchObject({ source: "jobs", account: "work", trust: "untrusted", owner: { id: "bigquery:account:work" } });
    expect(h.google.requests).toHaveLength(0);
  });

  test("status lists both aliases, ready, and the host range", async () => {
    const h = harness();
    const answer = (await h.handlers.status!.run({}, testCall("default"))) as Record<string, unknown>;
    expect(answer.name).toBe("bigquery");
    expect(answer.version).toBe(packageVersion);
    expect(answer.state).toBe("ready");
    expect(answer.host).toEqual({
      version: "2.6.7",
      range: "2.6.7",
      tested: [],
      note: "OpenCode 2.6.7 is the supported target for bigquery, and has not been recorded as tested yet.",
    });
    expect((answer.accounts as { alias: string; state: string }[]).map((account) => [account.alias, account.state])).toEqual([
      ["work", "ready"],
      ["personal", "ready"],
    ]);
    expect(answer.unguardedAgents).toEqual([]);
    expect(answer.nextStep).toBeNull();
  });

  test("status's alias order follows the options", async () => {
    const h = harness({ accounts: { personal: { billingProject: PROJECT }, work: { billingProject: PROJECT } } });
    const answer = (await h.handlers.status!.run({}, testCall("default"))) as { accounts: { alias: string }[] };
    expect(answer.accounts.map((account) => account.alias)).toEqual(["personal", "work"]);
  });
});
