// Checks `fixtures/conformance.json` against what two synthetic accounts answer through the plugin's own handlers, over
// the fake Google hosts (test/support/google.ts). A normal test run reads the committed fixture and never writes it. Set
// `RECORD_CONFORMANCE=1` to rewrite it, then run `npx plugin-kit record` to redact it. Every value is invented, and the
// fixed clock (test/support/time.ts) makes a second recording byte-identical.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountsOf, resolveAccount } from "@we-the-rebel-alliance/plugin-contract/accounts";
import { describe, expect, test } from "vitest";
import { harness, testBus, testCall } from "../support/harness.js";

const FIXTURE = new URL("../../fixtures/conformance.json", import.meta.url);

/** The refusal a handler throws, as the fixture records it: the code and the whole message. */
async function refusalOf(run: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await run;
  } catch (error) {
    const refusal = (error as { refusal?: { code: string; message: string } }).refusal;
    if (refusal !== undefined) return { code: refusal.code, message: refusal.message };
    throw error;
  }
  throw new Error("the call answered where the fixture expected a refusal");
}

describe("conformance fixture", () => {
  test("matches what two synthetic accounts answer", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bigquery-conformance-"));
    const h = harness({ resultsDir: tempDir, allowedRoots: [tempDir] });
    const plan = accountsOf(h.manifest, h.options as unknown as Record<string, unknown>);
    expect(plan.ok).toBe(true);
    const profiles = plan.ok ? plan.value.accounts : [];

    // The register's two account refusals, from the contract's own module.
    const required = resolveAccount(profiles, {});
    const unknown = resolveAccount(profiles, { account: "nobodyhere" });
    expect(required.ok).toBe(false);
    expect(unknown.ok).toBe(false);

    const eventsList = h.handlers.events_list!;
    const work = (await eventsList.run({ source: "jobs" }, testCall("work"))) as Record<string, unknown>;
    const personal = (await eventsList.run({ source: "jobs" }, testCall("personal"))) as Record<string, unknown>;
    const next = (await eventsList.run({ source: "jobs", cursor: work.cursor }, testCall("work"))) as Record<string, unknown>;
    const crossed = await refusalOf(eventsList.run({ source: "jobs", cursor: work.cursor }, testCall("personal")));
    expect(crossed.code).toBe("CURSOR_INVALID");

    // Every declared action previews through its planner, commits through its own method, and nudges the bus, so
    // `changed` is a recorded emission.
    const bus = testBus(h.emissions);
    const savePath = join(tempDir, "results.jsonl");
    const actionCases = [
      { id: "bigquery.write", preview: "plan_write", commit: "write", input: { sql: "CREATE TABLE `alpha-analytics.sales.orders_copy` (order_id INT64, total NUMERIC)" } },
      { id: "bigquery.export", preview: "plan_export", commit: "export", input: { sql: "EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM `alpha-analytics.sales.orders`" } },
      { id: "bigquery.share", preview: "plan_share", commit: "share", input: { sql: "GRANT `roles/bigquery.dataViewer` ON TABLE `alpha-analytics.sales.orders` TO \"domain:example.test\"" } },
      { id: "bigquery.delete", preview: "plan_delete", commit: "delete", input: { sql: "DELETE FROM `alpha-analytics.sales.orders` WHERE order_id = 1" } },
      { id: "bigquery.admin", preview: "plan_admin", commit: "admin", input: { sql: "CREATE RESERVATION `alpha-analytics.us.daily`", reason: "the conformance recording" } },
      { id: "bigquery.cancel", preview: "plan_cancel", commit: "cancel", input: { jobId: "oc_00000000-0000-4000-8000-000000000001" } },
      { id: "bigquery.save", preview: "plan_save", commit: "save", input: { jobId: "oc_00000000-0000-4000-8000-000000000001", path: savePath, format: "jsonl", overwrite: true } },
      { id: "bigquery.revoke", preview: "plan_revoke", commit: "revoke", input: {} },
    ] as const;
    const actions: Array<Record<string, unknown>> = [];
    const runs = () => h.google.requests.filter((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true);
    for (const entry of actionCases) {
      const before = runs().length;
      const plan = (await h.handlers[entry.preview]!.run(entry.input, testCall("work"))) as Record<string, unknown>;
      // A preview changes nothing: no non-dry-run job and no local file.
      expect(runs(), `${entry.id} preview ran a job`).toHaveLength(before);
      if (entry.id === "bigquery.save") expect(await import("node:fs").then((fs) => fs.existsSync(savePath))).toBe(false);
      const commit = (await h.handlers[entry.commit]!.run({ planId: "recorded" }, testCall("work", { plan, bus }))) as Record<string, unknown>;
      if (!["bigquery.cancel", "bigquery.save", "bigquery.revoke"].includes(entry.id)) expect(runs(), `${entry.id} commit ran no job`).toHaveLength(before + 1);
      if (entry.id === "bigquery.save") expect(readFileSync(savePath, "utf8").trim().split("\n")).toHaveLength(2);
      actions.push({
        id: entry.id,
        preview: {
          answer: {
            output: plan.output,
            ...(plan.changes === undefined ? {} : { changes: plan.changes }),
            ...(plan.cost === undefined ? {} : { cost: plan.cost }),
            trust: plan.trust,
          },
        },
        commit: { answer: commit },
      });
    }
    expect(new Set(h.emissions.map((emission) => emission.event))).toEqual(new Set(["changed"]));
    // The save plan names the temporary folder it wrote in. Record it in the kit's redacted form, so the fixture is
    // byte-identical in every checkout instead of carrying this machine's home path.
    const scrub = (value: unknown): unknown => JSON.parse(JSON.stringify(value).split(tempDir).join("<redacted:home>")) as unknown;
    const recordedActions = actions.map((entry) => (entry["id"] === "bigquery.save" ? (scrub(entry) as Record<string, unknown>) : entry));

    const status = (await h.handlers.status!.run({}, testCall("default"))) as Record<string, unknown>;
    const probeJobs = (await h.handlers.probe!.run({ source: "jobs" }, testCall("work"))) as Record<string, unknown>;
    const probeSaved = (await h.handlers.probe!.run({ source: "saved" }, testCall("personal"))) as Record<string, unknown>;
    const datasetsSnapshot = (await h.handlers.datasets_read!.run({ source: "datasets", scope: { projects: ["alpha-analytics"] } }, testCall("work"))) as Record<string, unknown>;
    const tablesSnapshot = (await h.handlers.tables_read!.run({ source: "tables", scope: { datasets: ["alpha-analytics.sales"] } }, testCall("work"))) as Record<string, unknown>;
    const routinesSnapshot = (await h.handlers.routines_read!.run({ source: "routines", scope: { datasets: ["alpha-analytics.sales"] } }, testCall("work"))) as Record<string, unknown>;
    const probeDatasets = (await h.handlers.probe!.run({ source: "datasets" }, testCall("work"))) as Record<string, unknown>;
    const probeTables = (await h.handlers.probe!.run({ source: "tables" }, testCall("work"))) as Record<string, unknown>;
    const probeRoutines = (await h.handlers.probe!.run({ source: "routines" }, testCall("personal"))) as Record<string, unknown>;
    const snapshot = (await h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["revenue"] } }, testCall("work"))) as Record<string, unknown>;
    const suggest = (await h.handlers.saved_list!.run({}, testCall("work"))) as Record<string, unknown>;
    const appQuerySql = "SELECT order_id, order_date, total FROM `alpha-analytics.sales.orders`";
    const appQuery = (await h.handlers.query_read!.run(
      { source: "query", sql: appQuerySql, project: "alpha-analytics", location: "US", scope: { sql: appQuerySql, project: "alpha-analytics", location: "US" } },
      testCall("personal"),
    )) as Record<string, unknown>;
    const probeQuery = (await h.handlers.probe!.run({ source: "query" }, testCall("personal"))) as Record<string, unknown>;

    const previous = JSON.parse(readFileSync(FIXTURE, "utf8")) as { grants?: unknown };
    const fixture = {
      $comment: "Recorded from two synthetic accounts through the plugin's own handlers, over the fake Google hosts in test/support/google.ts. Every identifier is invented.",
      plugin: "@we-the-rebel-alliance/bigquery-plugin",
      namespace: h.manifest.plugin.summary,
      accounts: {
        real: false,
        aliases: ["work", "personal"],
        required: { method: "list", code: "ACCOUNT_REQUIRED" },
        unknown: { method: "list", account: "nobodyhere", code: "ACCOUNT_UNKNOWN" },
        cursors: [{ method: "events_list", account: "work", other: "personal", code: "CURSOR_INVALID" }],
        isolation: { method: "events_list", first: "work", second: "personal", isolated: true },
        ownerSwap: {
          method: "events_list",
          account: "work",
          previousOwner: "mailto:prev@example.test",
          nextOwner: "mailto:next@example.test",
          code: "CURSOR_INVALID",
        },
      },
      sources: {
        "bigquery.jobs": {
          cases: [
            { input: { source: "jobs", account: "work" }, expect: "page", answer: work },
            { input: { source: "jobs", account: "personal" }, expect: "page", answer: personal },
            { input: { source: "jobs", account: "work", cursor: work.cursor }, expect: "page", answer: next },
            {
              input: { source: "jobs", account: "personal", cursor: work.cursor },
              expect: crossed.code,
              refuses: crossed.message,
            },
          ],
          probe: { answer: probeJobs },
        },
        "bigquery.datasets": {
          snapshot: { answer: datasetsSnapshot },
          probe: { answer: probeDatasets },
        },
        "bigquery.tables": {
          snapshot: { answer: tablesSnapshot },
          probe: { answer: probeTables },
        },
        "bigquery.routines": {
          snapshot: { answer: routinesSnapshot },
          probe: { answer: probeRoutines },
        },
        "bigquery.saved": {
          snapshot: { answer: snapshot },
          probe: { answer: probeSaved },
          suggest: { answer: suggest },
        },
        "bigquery.query": {
          snapshot: { answer: appQuery },
          probe: { answer: probeQuery },
        },
      },
      events: { emitted: [...new Set(h.emissions.map((emission) => emission.event))], status },
      actions: recordedActions,
      ...(previous.grants === undefined ? {} : { grants: previous.grants }),
      rpc: {
        inputs: {
          plan_write: { sql: "CREATE TABLE `alpha-analytics.sales.orders_copy` (order_id INT64)" },
          plan_export: { sql: "EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM `alpha-analytics.sales.orders`" },
          plan_share: { sql: "GRANT `roles/bigquery.dataViewer` ON TABLE `alpha-analytics.sales.orders` TO \"domain:example.test\"" },
          plan_delete: { sql: "DELETE FROM `alpha-analytics.sales.orders` WHERE order_id = 1" },
          plan_admin: { sql: "CREATE RESERVATION `alpha-analytics.us.daily`", reason: "the conformance recording" },
          plan_cancel: { jobId: "oc_00000000-0000-4000-8000-000000000001" },
          plan_save: { jobId: "oc_00000000-0000-4000-8000-000000000001", path: ".bigquery/results/results.jsonl", format: "jsonl", overwrite: true },
          plan_revoke: {},
          plan_query: { sql: "SELECT order_id FROM `alpha-analytics.sales.restricted_orders`" },
        },
        calls: [
          { method: "write", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "export", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "share", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "delete", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "admin", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "cancel", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "save", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
          { method: "revoke", ask: "denied", expect: { code: "PERMISSION_DENIED" } },
        ],
      },
    };

    rmSync(tempDir, { recursive: true, force: true });
    if (process.env.RECORD_CONFORMANCE === "1") {
      writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
    } else {
      const committed = JSON.parse(readFileSync(FIXTURE, "utf8")) as unknown;
      expect(committed, "fixtures/conformance.json differs; run RECORD_CONFORMANCE=1 with the conformance test, then plugin-kit record").toEqual(fixture);
    }
    expect((work.events as unknown[]).length).toBeGreaterThan(0);
  });
});
