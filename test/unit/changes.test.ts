import { describe, expect, test } from "vitest";
import { type FakeGoogleOptions, PROJECT } from "../support/google.js";
import { harness, testBus, testCall } from "../support/harness.js";
import { NOW } from "../support/time.js";

const ORDER_COPY = "CREATE TABLE `alpha-analytics.sales.orders_copy` (order_id INT64, total NUMERIC)";
const jobRequests = (h: ReturnType<typeof harness>) =>
  h.google.requests.filter(
    (request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true,
  );

describe("changes", () => {
  test("plan_write previews a change and names its commit", async () => {
    const h = harness();
    const answer = (await h.handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    expect(answer.method).toBe("write");
    expect((answer.output as { category: string }).category).toBe("write");
    expect((answer.output as { targets: string[] }).targets).toContain("alpha-analytics.sales.orders_copy");
    expect(answer.cost).toEqual({ usd_micros: Math.ceil(((10 * 2 ** 30) / 2 ** 40) * 6.25 * 1_000_000), kind: "bound" });
    expect((answer.output as { usd: number }).usd).toBe(0);
    // A plan changes nothing: the dry run is the only BigQuery call.
    expect(h.google.requests).toHaveLength(1);
    expect((h.google.requests[0]?.body as { configuration: { dryRun: boolean } }).configuration.dryRun).toBe(true);
  });

  test("write commits its plan once and nudges the bus", async () => {
    const h = harness();
    const bus = testBus(h.emissions);
    const plan = (await h.handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    const answer = (await h.handlers.write!.run({ planId: "minted-by-the-register" }, testCall("work", { plan, bus }))) as Record<string, unknown>;
    expect(answer.trust).toBe("untrusted");
    const output = answer.output as Record<string, unknown>;
    expect(output.state).toBe("done");
    expect(output.category).toBe("write");
    expect(output.ddlOperation).toBe("CREATE");
    expect(h.emissions).toEqual([{ event: "changed", data: { capability: "bigquery.jobs", account: "work", reason: "write" } }]);
  });

  test("a planner refuses another class and names the right one", async () => {
    const h = harness();
    await expect(h.handlers.plan_delete!.run({ sql: ORDER_COPY }, testCall("work"))).rejects.toThrow(/plan_write/);
  });

  test("plan_delete plans a delete, and delete commits it", async () => {
    const h = harness();
    const plan = (await h.handlers.plan_delete!.run({ sql: "DELETE FROM `alpha-analytics.sales.orders` WHERE order_id = 1" }, testCall("work"))) as Record<string, unknown>;
    expect((plan.output as { category: string }).category).toBe("delete");
    const answer = (await h.handlers.delete!.run({ planId: "x" }, testCall("work", { plan }))) as Record<string, unknown>;
    expect((answer.output as Record<string, unknown>).state).toBe("done");
  });

  test("plan_admin needs a reason", async () => {
    const h = harness();
    await expect(h.handlers.plan_admin!.run({ sql: "CREATE RESERVATION `alpha-analytics.us.res`" }, testCall("work"))).rejects.toThrow(/reason/);
    const plan = (await h.handlers.plan_admin!.run({ sql: "CREATE RESERVATION `alpha-analytics.us.res`", reason: "a load test" }, testCall("work"))) as Record<string, unknown>;
    expect((plan.output as { category: string }).category).toBe("admin");
  });

  test("plan_query plans a read the cap cannot bound, and run_query runs it", async () => {
    const h = harness();
    const answer = (await h.handlers.plan_query!.run({ sql: "SELECT order_id FROM `alpha-analytics.sales.restricted_orders`" }, testCall("work"))) as Record<string, unknown>;
    expect(answer.method).toBe("run_query");
    expect(answer.query).toBeDefined();
    const run = (await h.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: answer }))) as Record<string, unknown>;
    expect(run.state).toBe("done");
  });

  test("query refuses a read the cap cannot bound and names plan_query", async () => {
    const h = harness();
    await expect(h.handlers.query!.run({ sql: "SELECT order_id FROM `alpha-analytics.sales.restricted_orders`" }, testCall("work"))).rejects.toThrow(/plan_query/);
  });

  test("plan_query refuses a boundable SELECT, naming query", async () => {
    const h = harness();
    await expect(h.handlers.plan_query!.run({ sql: "SELECT order_id FROM `alpha-analytics.sales.orders`" }, testCall("work"))).rejects.toThrow(/query/);
  });

  test("a commit refuses a plan of another class", async () => {
    const h = harness();
    const plan = (await h.handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    await expect(h.handlers.delete!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toThrow(/plan/);
  });

  test("plan_cancel previews a job of this plugin, and cancel commits it without calling jobs.cancel when it is DONE", async () => {
    const h = harness();
    const plan = (await h.handlers.plan_cancel!.run({ jobId: "oc_00000000-0000-4000-8000-000000000001" }, testCall("work"))) as Record<string, unknown>;
    expect((plan.output as { jobState: string }).jobState).toBe("DONE");
    const answer = (await h.handlers.cancel!.run({ planId: "x" }, testCall("work", { plan }))) as Record<string, unknown>;
    expect((answer.output as { jobState: string }).jobState).toBe("DONE");
    expect(h.google.requests.some((request) => request.url.endsWith("/cancel"))).toBe(false);
  });

  test("plan_cancel refuses a job this plugin did not start", async () => {
    const h = harness();
    await expect(h.handlers.plan_cancel!.run({ jobId: "job_elsewhere" }, testCall("work"))).rejects.toThrow(/BigQuery|INPUT_INVALID|not/);
  });

  test("previews disclose exact SQL, params, project, location, export URI, grants, referenced targets and budget, admin included", async () => {
    const h = harness({ budget: { daily: "4GiB", session: "2MiB", action: "refuse" } });
    const exportSql = `EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM \`${PROJECT}.sales.orders\` WHERE order_id >= @min`;
    const exported = (await h.handlers.plan_export!.run({ sql: exportSql, params: { min: 7 }, project: PROJECT, location: "US", maxBytes: "1MiB" }, testCall("work"))) as Record<string, unknown>;
    const exportOutput = exported.output as Record<string, unknown>;
    expect(exportOutput).toMatchObject({
      sql: exportSql,
      params: { min: 7 },
      project: PROJECT,
      location: "US",
      exportUri: "gs://alpha-analytics-exports/orders-*.csv",
      capBytes: 2 ** 20,
      budget: { capBytes: 2 ** 20, remainingBytes: 2 * 2 ** 20, daily: 4 * 2 ** 30, session: 2 * 2 ** 20, action: "refuse" },
    });
    expect(exportOutput.referenced).toContain(`${PROJECT}.sales.orders`);
    expect((exported.changes as string[]).join(" ")).toContain("gs://alpha-analytics-exports/orders-*.csv");

    const grantSql = `GRANT \`roles/bigquery.dataViewer\` ON TABLE \`${PROJECT}.sales.orders\` TO "domain:example.test"`;
    const shared = (await h.handlers.plan_share!.run({ sql: grantSql }, testCall("work"))) as Record<string, unknown>;
    expect(shared.output).toMatchObject({
      sql: grantSql,
      project: PROJECT,
      location: "US",
      grants: [{ action: "GRANT", roles: ["roles/bigquery.dataViewer"], members: ["domain:example.test"] }],
    });
    expect((shared.output as { budget: Record<string, unknown> }).budget.capBytes).toBe(2 * 2 ** 20);

    const adminSql = "CREATE RESERVATION `alpha-analytics.us.daily`";
    const admin = (await h.handlers.plan_admin!.run({ sql: adminSql, reason: "load test", project: PROJECT, location: "EU" }, testCall("work"))) as Record<string, unknown>;
    expect(admin.output).toMatchObject({
      sql: adminSql,
      reason: "load test",
      project: PROJECT,
      location: "EU",
      budget: { capBytes: 2 * 2 ** 20, remainingBytes: 2 * 2 ** 20, daily: 4 * 2 ** 30, session: 2 * 2 ** 20, action: "refuse" },
    });
    expect((admin.output as { referenced: string[] }).referenced).toEqual([]);
  });

  test("a commit re-dry-runs and refuses changed references, a changed view or routine version, or a lowered budget", async () => {
    const fake: FakeGoogleOptions = {};
    const references = harness({}, fake);
    const selectCopy = `CREATE TABLE \`${PROJECT}.sales.orders_copy\` AS SELECT order_id FROM \`${PROJECT}.sales.orders\``;
    const referencePlan = (await references.handlers.plan_write!.run({ sql: selectCopy }, testCall("work"))) as Record<string, unknown>;
    fake.referencedTable = "orders_two";
    const beforeReferences = references.google.requests.length;
    await expect(references.handlers.write!.run({ planId: "x" }, testCall("work", { plan: referencePlan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(references).slice(beforeReferences)).toHaveLength(0);

    const viewFake: FakeGoogleOptions = {};
    const view = harness({}, viewFake);
    const viewPlan = (await view.handlers.plan_query!.run({ sql: `SELECT order_id FROM \`${PROJECT}.sales.restricted_view\`` }, testCall("work"))) as Record<string, unknown>;
    viewFake.etag = "etag_2";
    const beforeView = view.google.requests.length;
    await expect(view.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: viewPlan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(view).slice(beforeView)).toHaveLength(0);

    const routineFake: FakeGoogleOptions = { routineBody: "(SELECT order_id FROM restricted_orders LIMIT 1)" };
    const routine = harness({}, routineFake);
    const routinePlan = (await routine.handlers.plan_query!.run({ sql: `SELECT order_id FROM \`${PROJECT}.sales.routine_fn\`` }, testCall("work"))) as Record<string, unknown>;
    routineFake.routineLastModifiedTime = String(NOW + 5_000);
    const beforeRoutine = routine.google.requests.length;
    await expect(routine.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: routinePlan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(routine).slice(beforeRoutine)).toHaveLength(0);

    const budgeted = harness({ budget: { daily: "20GiB", action: "refuse" } });
    const budgetPlan = (await budgeted.handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    await budgeted.ports.ledger.record({
      at: new Date(NOW).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_spent_before_commit",
      bytesBilled: 11 * 2 ** 30,
      via: "query",
      session: "0000000000000000",
    });
    const beforeBudget = jobRequests(budgeted).length;
    await expect(budgeted.handlers.write!.run({ planId: "x" }, testCall("work", { plan: budgetPlan }))).rejects.toMatchObject({ refusal: { code: "BUDGET_EXCEEDED" } });
    expect(jobRequests(budgeted).slice(beforeBudget)).toHaveLength(0);
  });

  test("a commit refuses drift in a referenced materialized view definition", async () => {
    const fake: FakeGoogleOptions = {};
    const h = harness({}, fake);
    const sql = `CREATE TABLE \`${PROJECT}.sales.orders_copy\` AS SELECT order_id FROM \`${PROJECT}.sales.orders_mv\``;
    const plan = (await h.handlers.plan_write!.run({ sql }, testCall("work"))) as Record<string, unknown>;
    expect(plan.method).toBe("write");
    fake.materializedViewQuery = "SELECT order_id, total FROM orders";
    const before = jobRequests(h).length;
    await expect(h.handlers.write!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(h)).toHaveLength(before);
  });

  test("a commit whose start is uncertain says so and never retries itself", async () => {
    const h = harness();
    let dispatched = 0;
    const ports = {
      ...h.ports,
      bigquery: new Proxy(h.ports.bigquery, {
        get(target, property) {
          if (property === "run") {
            return async () => {
              dispatched += 1;
              const { BigQueryError } = await import("../../src/domain/errors.js");
              throw new BigQueryError("UNAVAILABLE", "Google did not answer the request", "Try again later.");
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const { createHandlers } = await import("../../src/handlers/index.js");
    const handlers = createHandlers({ manifest: h.manifest, ports, options: h.options, version: "0.0.0-beta.2", hostVersion: "2.6.7", accountProblems: [] });
    const plan = (await handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    await expect(handlers.write!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE", message: expect.stringContaining("may have started") },
    });
    expect(dispatched).toBe(1);
  });
});
