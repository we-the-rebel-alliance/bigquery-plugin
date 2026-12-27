// The metered read-class plan_query -> run_query pair, outside the declared actions: byte, budget and target checks,
// SQL placeholders, denied exports, oversized results, and the fresh ask over the real registered RPC.
import { describe, expect, test } from "vitest";
import { signInMetadata } from "../../src/auth/credential.js";
import { generateKey, writeKey } from "../../src/auth/keys.js";
import { SCOPES, scopesFor } from "../../src/domain/levels.js";
import { sessionHash } from "../../src/guards/session.js";
import { PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";
import { pluginHost } from "../support/plugin-host.js";
import { NOW } from "../support/time.js";

const RESTRICTED = `SELECT order_id FROM \`${PROJECT}.sales.restricted_orders\``;
const ORDERS = `SELECT order_id FROM \`${PROJECT}.sales.orders\``;
const JOB = "oc_00000000-0000-4000-8000-000000000001";
const EXPORT = `EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM \`${PROJECT}.sales.orders\``;

const jobRequests = (requests: readonly { method: string; url: string; body?: unknown }[]) =>
  requests.filter((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true);

const queryInput = (sql: string) => ({ source: "query", sql, project: PROJECT, location: "US", scope: { sql, project: PROJECT, location: "US" } });

describe("plan_query and run_query", () => {
  test("are a read-class ask outside actions, with byte, cost and target checks on both sides", async () => {
    const h = harness();
    expect(h.manifest.actions.some((action) => action.preview === "plan_query" || action.commit === "run_query")).toBe(false);
    expect(h.manifest.methods["run_query"]).toMatchObject({ class: "read", effect: "ask", commits: "plan_query" });
    expect(h.manifest.methods["plan_query"]).toMatchObject({ class: "read", plans: true });

    const plan = (await h.handlers.plan_query!.run({ sql: RESTRICTED, maxBytes: "2MiB", project: PROJECT, location: "EU" }, testCall("work"))) as Record<string, unknown>;
    expect(plan.method).toBe("run_query");
    expect((plan.output as { category: string; capBytes: number }).category).toBe("uncapped-read");
    expect((plan.output as { capBytes: number }).capBytes).toBe(2 * 2 ** 20);
    expect(plan.cost).toMatchObject({
      kind: "unknown",
      unit: "bytes",
      limit: 2 * 2 ** 20,
      estimate: 1048576,
      note: expect.stringContaining("row access policy"),
    });
    const dry = h.google.requests[0];
    expect((dry?.body as { jobReference: { projectId: string; location: string } }).jobReference).toMatchObject({ projectId: PROJECT, location: "EU" });
    expect(jobRequests(h.google.requests)).toHaveLength(0);

    const run = (await h.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan }))) as Record<string, unknown>;
    expect(run.state).toBe("done");
    const runRequest = jobRequests(h.google.requests)[0];
    const runBody = runRequest?.body as { jobReference: { projectId: string; location: string }; configuration: { query: { query: string; maximumBytesBilled: string } } };
    expect(runBody.jobReference).toMatchObject({ projectId: PROJECT, location: "EU" });
    expect(runBody.configuration.query.maximumBytesBilled).toBe(String(2 * 2 ** 20));
  });

  test("refuse a maxBytes above the ceiling before any provider call, and an estimate above the cap before any run", async () => {
    const h = harness();
    await expect(h.handlers.plan_query!.run({ sql: RESTRICTED, maxBytes: "101GiB" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    expect(h.google.requests).toHaveLength(0);

    const capped = harness();
    await expect(capped.handlers.plan_query!.run({ sql: RESTRICTED, maxBytes: "512KiB" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "BUDGET_EXCEEDED" } });
    expect(jobRequests(capped.google.requests)).toHaveLength(0);
  });

  test("refuse an exhausted budget and a ceiling dropped after the plan without running a job", async () => {
    const h = harness({ budget: { session: "512KiB", action: "refuse" } });
    await expect(h.handlers.plan_query!.run({ sql: RESTRICTED }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "BUDGET_EXCEEDED" } });
    expect(jobRequests(h.google.requests)).toHaveLength(0);

    const planned = harness({ budget: { session: "2MiB", action: "refuse" } });
    const plan = await planned.handlers.plan_query!.run({ sql: RESTRICTED }, testCall("work"));
    await planned.ports.ledger.record({
      at: new Date(NOW).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_spent",
      bytesBilled: 2 * 2 ** 20,
      via: "query",
      session: sessionHash("ses_test"),
    });
    const before = planned.google.requests.length;
    await expect(planned.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toMatchObject({ refusal: { code: "BUDGET_EXCEEDED" } });
    expect(jobRequests(planned.google.requests.slice(before))).toHaveLength(0);
  });

  test("select targets through the dataset fence and refuse an out-of-fence read before a job", async () => {
    const denied = harness({ accounts: { work: { billingProject: PROJECT, datasets: { deny: [`${PROJECT}.sales`] } } } });
    await expect(denied.handlers.plan_query!.run({ sql: RESTRICTED }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } });
    expect(jobRequests(denied.google.requests)).toHaveLength(0);

    const allowed = harness({ accounts: { work: { billingProject: PROJECT, datasets: { allow: [`${PROJECT}.sales`] } } } });
    const plan = await allowed.handlers.plan_query!.run({ sql: RESTRICTED }, testCall("work"));
    expect((plan as { method: string }).method).toBe("run_query");
  });

  test("refuses a run when the fresh estimate grew beyond ten percent or the statement became another class", async () => {
    const h = harness({}, { dryRunBytes: [1048576, 2097152] });
    const plan = await h.handlers.plan_query!.run({ sql: RESTRICTED }, testCall("work"));
    const before = h.google.requests.length;
    await expect(h.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(h.google.requests.slice(before))).toHaveLength(0);

    const other = harness();
    const writePlan = await other.handlers.plan_write!.run({ sql: `CREATE TABLE \`${PROJECT}.sales.copy\` (id INT64)` }, testCall("work"));
    await expect(other.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: writePlan }))).rejects.toMatchObject({ refusal: { code: "PLAN_INVALID" } });
    expect(jobRequests(other.google.requests)).toHaveLength(0);
  });

  test("keeps named and positional SQL placeholders intact from plan to run", async () => {
    const named = harness();
    const namedPlan = await named.handlers.plan_query!.run(
      { sql: RESTRICTED.replace("SELECT order_id", "SELECT @min AS n, order_id").replace("restricted_orders`", "restricted_orders` WHERE order_id >= @min"), params: { min: 10 } },
      testCall("work"),
    );
    await named.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: namedPlan }));
    for (const request of named.google.requests.filter((item) => item.method === "POST" && item.url.endsWith("/jobs"))) {
      const query = (request.body as { configuration: { query: { parameterMode?: string; queryParameters?: { name?: string; parameterValue?: { value?: string } }[] } } }).configuration.query;
      expect(query.parameterMode).toBe("NAMED");
      expect(query.queryParameters).toEqual([{ name: "min", parameterType: { type: "INT64" }, parameterValue: { value: "10" } }]);
    }

    const positional = harness();
    const positionalPlan = await positional.handlers.plan_query!.run({ sql: RESTRICTED.replace("SELECT order_id", "SELECT ? AS n, order_id"), params: [10] }, testCall("work"));
    await positional.handlers.run_query!.run({ planId: "x" }, testCall("work", { plan: positionalPlan }));
    for (const request of positional.google.requests.filter((item) => item.method === "POST" && item.url.endsWith("/jobs"))) {
      const query = (request.body as { configuration: { query: { parameterMode?: string; queryParameters?: unknown[] } } }).configuration.query;
      expect(query.parameterMode).toBe("POSITIONAL");
      expect(query.queryParameters).toEqual([{ parameterType: { type: "INT64" }, parameterValue: { value: "10" } }]);
    }
  });

  test("denies export statements on read paths and names the export planner", async () => {
    const h = harness();
    await expect(h.handlers.query!.run({ sql: EXPORT }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.query_read!.run(queryInput(EXPORT), testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    const before = h.google.requests.length;
    await expect(h.handlers.plan_query!.run({ sql: EXPORT }, testCall("work"))).rejects.toThrow(/plan_export/);
    expect(jobRequests(h.google.requests.slice(before))).toHaveLength(0);

    const fenced = harness({ accounts: { work: { billingProject: PROJECT, datasets: { deny: [`${PROJECT}.sales`] } } } });
    await expect(fenced.handlers.plan_export!.run({ sql: EXPORT }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } });
    expect(jobRequests(fenced.google.requests)).toHaveLength(0);
  });

  test("cuts an oversized inline result to save-only, and refuses an oversized snapshot result as TOO_LARGE", async () => {
    const long = harness({ maxRows: 2, maxInlineBytes: 300 }, { resultRows: 5, longCell: 500 });
    const answer = (await long.handlers.query!.run({ sql: ORDERS }, testCall("work"))) as Record<string, unknown>;
    expect(answer.truncated).toMatchObject({ rows: true, bytes: true });
    expect(String(answer.next)).toContain("plan_save");

    const wide = harness({}, { resultRows: 5, resultColumns: 9 });
    await expect(wide.handlers.query_read!.run(queryInput(ORDERS), testCall("work"))).rejects.toMatchObject({ refusal: { code: "TOO_LARGE" } });
    const tall = harness({}, { resultRows: 101 });
    await expect(tall.handlers.query_read!.run(queryInput(ORDERS), testCall("work"))).rejects.toMatchObject({ refusal: { code: "TOO_LARGE" } });
  });

  test("cell-only truncation names plan_save so everything cut has a next step", async () => {
    const h = harness({}, { resultRows: 2, longCell: 500 });
    const answer = (await h.handlers.query!.run({ sql: ORDERS }, testCall("work"))) as Record<string, unknown>;
    expect(answer.truncated).toMatchObject({ rows: false, cells: true, bytes: false });
    expect(String(answer.next)).toContain("plan_save");
  });

  test("over the real RPC, run_query refuses a declined ask with no job and runs after an approved ask", async () => {
    const declined = await pluginHost({
      assert(input) {
        if (input.action === "bigquery.run_query") throw new Error("declined by the person");
      },
    });
    try {
      const planned = (await declined.call("plan_query", { sql: RESTRICTED })) as { planId: string };
      expect(planned.planId).toMatch(/^[A-Za-z0-9_-]{20,}$/);
      expect(declined.asserts.some((entry) => entry.action === "bigquery.plan_query")).toBe(true);
      const before = declined.google.requests.length;
      await expect(declined.call("run_query", { planId: planned.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(declined.asserts.some((entry) => entry.action === "bigquery.run_query" && entry.resources.includes("work:bigquery.jobs.insert"))).toBe(true);
      expect(jobRequests(declined.google.requests.slice(before))).toHaveLength(0);
    } finally {
      await declined.close();
    }

    const approved = await pluginHost();
    try {
      const planned = (await approved.call("plan_query", { sql: RESTRICTED, maxBytes: "2MiB" })) as { planId: string };
      const run = (await approved.call("run_query", { planId: planned.planId })) as Record<string, unknown>;
      expect(run.state).toBe("done");
      expect(approved.asserts.some((entry) => entry.action === "bigquery.run_query")).toBe(true);
      const body = jobRequests(approved.google.requests)[0]?.body as { configuration: { query: { maximumBytesBilled: string } } };
      expect(body.configuration.query.maximumBytesBilled).toBe(String(2 * 2 ** 20));
      // A repeated commit of the completed plan returns the stored answer and does not dispatch another job.
      const jobs = jobRequests(approved.google.requests).length;
      const replay = (await approved.call("run_query", { planId: planned.planId })) as Record<string, unknown>;
      expect(replay).toEqual(run);
      expect(jobRequests(approved.google.requests)).toHaveLength(jobs);
    } finally {
      await approved.close();
    }
  });

  test("every commit asks on every route, a declined ask refuses, and save, cancel and revoke still obey an ask", async () => {
    const cases = [
      { preview: "plan_write", commit: "write", input: { sql: `CREATE TABLE \`${PROJECT}.sales.copy\` (id INT64)` } },
      { preview: "plan_export", commit: "export", input: { sql: EXPORT } },
      { preview: "plan_share", commit: "share", input: { sql: `GRANT \`roles/bigquery.dataViewer\` ON TABLE \`${PROJECT}.sales.orders\` TO "domain:example.test"` } },
      { preview: "plan_delete", commit: "delete", input: { sql: `DELETE FROM \`${PROJECT}.sales.orders\` WHERE order_id = 1` } },
      { preview: "plan_admin", commit: "admin", input: { sql: `CREATE RESERVATION \`${PROJECT}.us.daily\``, reason: "test" } },
      { preview: "plan_cancel", commit: "cancel", input: { jobId: JOB } },
      { preview: "plan_save", commit: "save", input: { jobId: JOB, path: ".bigquery/results/results.jsonl", format: "jsonl", overwrite: true } },
    ] as const;
    const commits = new Set(cases.map((entry) => `bigquery.${entry.commit}`));
    const host = await pluginHost({
      assert(input) {
        if (commits.has(input.action)) throw new Error("declined by the person");
      },
    });
    try {
      for (const entry of cases) {
        const planned = (await host.call(entry.preview, entry.input)) as { planId?: string };
        expect(typeof planned.planId, entry.preview).toBe("string");
        const before = host.google.requests.length;
        await expect(host.call(entry.commit, { planId: planned.planId }), entry.commit).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
        expect(host.google.requests, entry.commit).toHaveLength(before);
        expect(host.asserts.some((asserted) => asserted.action === `bigquery.${entry.commit}`), entry.commit).toBe(true);
      }
    } finally {
      await host.close();
    }

    // Under ask-changes an answered ask runs the local-effect or read-cancel action without an action grant.
    const asked = await pluginHost({
      options: {
        access: "ask-changes",
        accounts: { work: { mode: "token", tokenEnv: ["BQ", "TOKEN"].join("_"), billingProject: PROJECT } },
      },
    });
    try {
      const cancel = (await asked.call("plan_cancel", { jobId: JOB })) as { planId: string };
      const cancelled = (await asked.call("cancel", { planId: cancel.planId })) as Record<string, unknown>;
      expect(cancelled).toMatchObject({ output: { jobState: "DONE" } });
      const cancelRequests = asked.google.requests.length;
      await expect(asked.call("cancel", { planId: cancel.planId })).resolves.toEqual(cancelled);
      expect(asked.google.requests).toHaveLength(cancelRequests);
      const revoke = (await asked.call("plan_revoke", {})) as { planId: string };
      const revoked = (await asked.call("revoke", { planId: revoke.planId })) as Record<string, unknown>;
      expect(revoked).toMatchObject({ output: { account: "work", revoked: true } });
      const revokeRequests = asked.google.requests.length;
      await expect(asked.call("revoke", { planId: revoke.planId })).resolves.toEqual(revoked);
      expect(asked.google.requests).toHaveLength(revokeRequests);
      // A Read-level token account cannot commit an export change even after its ask is answered.
      const exported = (await asked.call("plan_export", { sql: EXPORT })) as { planId: string };
      const beforeExport = asked.google.requests.length;
      await expect(asked.call("export", { planId: exported.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(asked.google.requests).toHaveLength(beforeExport);
      expect(jobRequests(asked.google.requests)).toHaveLength(0);
      expect(new Set(asked.asserts.map((entry) => entry.action))).toEqual(new Set(["bigquery.plan_cancel", "bigquery.cancel", "bigquery.plan_revoke", "bigquery.revoke", "bigquery.plan_export", "bigquery.export"]));
    } finally {
      await asked.close();
    }
  });

  test("admin, delete, export, save, share and write run once when approved through the host question and replay without running again", async () => {
    const cases = [
      { preview: "plan_admin", commit: "admin", input: { sql: `CREATE RESERVATION \`${PROJECT}.us.daily\``, reason: "example-reason" } },
      { preview: "plan_delete", commit: "delete", input: { sql: `DELETE FROM \`${PROJECT}.sales.orders\` WHERE order_id = 1` } },
      { preview: "plan_export", commit: "export", input: { sql: EXPORT } },
      { preview: "plan_save", commit: "save", input: { jobId: JOB, path: ".bigquery/results/results.jsonl", format: "jsonl", overwrite: true } },
      { preview: "plan_share", commit: "share", input: { sql: `GRANT \`roles/bigquery.dataViewer\` ON TABLE \`${PROJECT}.sales.orders\` TO "domain:example.test"` } },
      { preview: "plan_write", commit: "write", input: { sql: `CREATE TABLE \`${PROJECT}.sales.copy\` (id INT64)` } },
    ] as const;
    const key = generateKey();
    const scopes = scopesFor("write");
    const metadata = signInMetadata({
      record: {
        version: 1,
        level: "write",
        acknowledged: true,
        binding: "bound",
        keyId: key.keyId,
        email: "example-user@example.test",
        signedInAt: new Date(NOW).toISOString(),
      },
      client: { client: { clientId: "example-client.apps.googleusercontent.com" }, source: "account" },
      scopes,
    });
    const host = await pluginHost({
      options: {
        access: "ask-changes",
        accounts: { work: { mode: "interactive", billingProject: PROJECT } },
      },
      prepare(stateDir) {
        writeKey(stateDir, "work", key);
      },
      connection: {
        async active(integrationID) {
          return integrationID === "bigquery-work" ? { type: "credential", id: "example-conn" } : undefined;
        },
        async resolve() {
          return {
            type: "oauth",
            refresh: "example-refresh-token",
            metadata,
          };
        },
      },
      wrapFetch(inner) {
        return async (url, init) => {
          if (String(url) === "https://oauth2.googleapis.com/token") {
            return Response.json({
              access_token: "example-access-token",
              expires_in: 3600,
              scope: [SCOPES.openid, SCOPES.email, SCOPES.bigquery, SCOPES.writeMarker].join(" "),
            });
          }
          return inner(url, init);
        };
      },
    });
    try {
      for (const entry of cases) {
        const planned = (await host.call(entry.preview, entry.input)) as { planId: string };
        const requestsBefore = host.google.requests.length;
        const jobsBefore = jobRequests(host.google.requests).length;
        const first = (await host.call(entry.commit, { planId: planned.planId })) as Record<string, unknown>;
        expect(host.asserts.some((asserted) => asserted.action === `bigquery.${entry.commit}`), entry.commit).toBe(true);
        const requestsAfterFirst = host.google.requests.length;
        const jobsAfterFirst = jobRequests(host.google.requests).length;
        if (entry.commit === "save") {
          expect(requestsAfterFirst, entry.commit).toBeGreaterThan(requestsBefore);
          expect(jobsAfterFirst, entry.commit).toBe(jobsBefore);
        } else {
          expect(jobsAfterFirst, entry.commit).toBe(jobsBefore + 1);
        }
        const repeated = (await host.call(entry.commit, { planId: planned.planId })) as Record<string, unknown>;
        expect(repeated, entry.commit).toEqual(first);
        expect(host.google.requests.length, entry.commit).toBe(requestsAfterFirst);
        expect(jobRequests(host.google.requests).length, entry.commit).toBe(jobsAfterFirst);
      }
    } finally {
      await host.close();
    }
  });
});
