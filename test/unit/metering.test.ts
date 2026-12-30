// Metering regressions: billed read effects, metered source declarations and usage, atomic budget reservations,
// ledger failures, ambiguous dispatch and uncertain measured usage, always with synthetic local providers.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileReadPolicySource, sourcePolicyProblems, verifyReadUsage } from "@we-the-rebel-alliance/plugin-contract/read-policy";
import { describe, expect, test } from "vitest";
import { BigQueryError } from "../../src/domain/errors.js";
import { createLedger } from "../../src/guards/ledger.js";
import { createHandlers } from "../../src/handlers/index.js";
import type { JobStatus, Ports } from "../../src/ports.js";
import { PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";
import { DEFAULT_OPTIONS, pluginHost, TOKEN_ENV } from "../support/plugin-host.js";

const ORDERS = `SELECT order_id, order_date, total FROM \`${PROJECT}.sales.orders\``;
const ORDER_COPY = `CREATE TABLE \`${PROJECT}.sales.orders_copy\` (order_id INT64, total NUMERIC)`;
const jobRequests = (requests: readonly { method: string; url: string; body?: unknown }[]) =>
  requests.filter(
    (request) =>
      request.method === "POST" &&
      request.url.endsWith("/jobs") &&
      (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true,
  );

const handlersWith = (h: ReturnType<typeof harness>, ports: Ports) =>
  createHandlers({ manifest: h.manifest, ports, options: h.options, version: "0.0.10", hostVersion: "2.6.7", accountProblems: [] });

describe("metering", () => {
  test("billed reads carry the confirmation marker, uncharged metadata does not, and sources declare metered unknown prices", () => {
    const h = harness();
    for (const name of ["query", "profile", "table", "search", "saved_read", "query_read", "run_query"]) {
      expect(h.manifest.methods[name]?.effect, name).toBe("ask");
    }
    for (const name of ["list", "job", "jobs", "estimate", "saved_list", "plan_write", "plan_query"]) {
      expect(h.manifest.methods[name]?.effect, name).toBeUndefined();
    }
    const source = (id: string) => h.manifest.sources.find((entry) => entry.id === id)!;
    expect(source("bigquery.jobs").cost).toEqual({ class: "free" });
    for (const id of ["bigquery.saved", "bigquery.query"]) {
      expect(source(id).cost, id).toEqual({ class: "metered" });
      expect("units" in source(id).cost, id).toBe(false);
    }
    for (const id of ["bigquery.write", "bigquery.export", "bigquery.delete", "bigquery.admin"]) {
      expect(h.manifest.actions.find((action) => action.id === id)?.effects, id).toContain("spend");
    }
    expect(h.manifest.actions.find((action) => action.id === "bigquery.save")?.effects).toEqual(["local"]);
  });

  test("a declined permission prompt makes zero provider calls for every billed direct read", async () => {
    const options = { ...DEFAULT_OPTIONS, savedQueries: { revenue: { sql: ORDERS } } };
    const host = await pluginHost({
      options,
      assert(input) {
        if (/(?:query|profile|table|search|saved_read|query_read)$/.test(input.action)) throw new Error("declined by the person");
      },
    });
    try {
      const sql = ORDERS;
      const calls: readonly [string, Record<string, unknown>][] = [
        ["query", { sql }],
        ["profile", { project: PROJECT, table: `${PROJECT}.sales.orders` }],
        ["table", { project: PROJECT, dataset: "sales", table: "orders", partitions: true }],
        ["search", { project: PROJECT, query: "orders" }],
        ["saved_read", { source: "saved", name: "revenue", scope: { queries: ["revenue"] } }],
        ["query_read", { source: "query", sql, project: PROJECT, location: "US", scope: { sql, project: PROJECT, location: "US" } }],
      ];
      for (const [method, input] of calls) {
        const before = host.google.requests.length;
        await expect(host.call(method, input), method).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
        expect(host.google.requests, method).toHaveLength(before);
        expect(host.asserts.some((entry) => entry.action === `bigquery.${method}`), method).toBe(true);
      }
    } finally {
      await host.close();
    }
  });

  test("the direct query and metered source still run and pass the real RPC permission gate", async () => {
    const options = { ...DEFAULT_OPTIONS, savedQueries: { revenue: { sql: ORDERS } } };
    const host = await pluginHost({ options });
    try {
      const answer = (await host.call("query", { sql: ORDERS })) as Record<string, unknown>;
      expect(answer).toMatchObject({ state: "done", bytesBilled: 1048576, costBasis: "list-price-estimate" });
      expect(host.asserts.some((entry) => entry.action === "bigquery.query")).toBe(true);
      const snapshot = (await host.call("saved_read", { source: "saved", name: "revenue", scope: { queries: ["revenue"] } })) as Record<string, unknown>;
      expect(snapshot.cost).toEqual({ units: [{ per: "byte", count: 1048576 }], usd_micros: 6 });
      expect(host.asserts.some((entry) => entry.action === "bigquery.saved_read")).toBe(true);
    } finally {
      await host.close();
    }
  });

  test("metered source answers carry exact measured bytes and convertible usage within a host cost authority", async () => {
    const h = harness();
    const savedSource = h.manifest.sources.find((entry) => entry.id === "bigquery.saved")!;
    const compiled = compileReadPolicySource(savedSource);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(sourcePolicyProblems(compiled.value)).toEqual([]);
    expect(compiled.value.cost).toEqual({ class: "metered" });

    const snapshot = (await h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["revenue"] } }, testCall("work"))) as { cost: unknown };
    expect(snapshot.cost).toEqual({ units: [{ per: "byte", count: 1048576 }], usd_micros: 6 });
    const usage = { invocationId: "inv_1", usd_micros: 6 };
    const plan = { source: compiled.value, cost: { bound: { usd_micros: 6 }, ceiling: { usd_micros: 10 } }, invocationId: "inv_1" };
    expect(verifyReadUsage(plan, usage)).toMatchObject({ ok: true, value: { usd_micros: 6 } });
    expect(verifyReadUsage({ source: compiled.value, cost: { bound: { usd_micros: 5 }, ceiling: { usd_micros: 10 } }, invocationId: "inv_1" }, usage)).toMatchObject({
      ok: false,
      failure: { code: "BUDGET_EXCEEDED" },
    });
    expect(verifyReadUsage({ source: compiled.value }, usage)).toMatchObject({ ok: false, failure: { code: "BUDGET_EXCEEDED" } });
    expect(verifyReadUsage(plan, snapshot.cost)).toMatchObject({ ok: false, failure: { code: "SCHEMA_VIOLATION" } });
  });

  test("concurrent calls reserve the budget atomically and cannot both spend the same bytes", async () => {
    const h = harness({ budget: { session: "2MiB", action: "refuse" } });
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    let dispatched = 0;
    const bigquery = new Proxy(h.ports.bigquery, {
      get(target, property) {
        if (property === "run") {
          return async (request: Parameters<Ports["bigquery"]["run"]>[0], signal: AbortSignal) => {
            dispatched += 1;
            started();
            await deferred;
            return target.run(request, signal);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const handlers = handlersWith(h, { ...h.ports, bigquery });
    const first = handlers.query!.run({ sql: ORDERS, maxBytes: "2MiB" }, testCall("work"));
    await startedPromise;
    const before = jobRequests(h.google.requests).length;
    await expect(handlers.query!.run({ sql: ORDERS, maxBytes: "2MiB" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "BUDGET_EXCEEDED" } });
    expect(dispatched).toBe(1);
    expect(jobRequests(h.google.requests)).toHaveLength(before);
    release();
    const answer = (await first) as Record<string, unknown>;
    expect(answer.state).toBe("done");
    expect(answer.bytesBilled).toBe(1048576);
    const spent = await h.ports.ledger.spent({ account: "work", since: 0 });
    expect(spent).toBe(1048576);
  });

  test("a ledger reservation failure refuses before a billed job, and a post-dispatch ledger failure is surfaced", async () => {
    const reserveFails = harness();
    const failingReserve: Ports = {
      ...reserveFails.ports,
      ledger: {
        ...reserveFails.ports.ledger,
        reserve: async () => {
          throw new Error("disk full");
        },
      },
    };
    const refusing = handlersWith(reserveFails, failingReserve);
    await expect(refusing.query!.run({ sql: ORDERS }, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE", message: expect.stringMatching(/ledger/i) },
    });
    expect(jobRequests(reserveFails.google.requests)).toHaveLength(0);

    const postDispatch = harness();
    const ledger = postDispatch.ports.ledger;
    const failingRecord: Ports = {
      ...postDispatch.ports,
      ledger: {
        ...ledger,
        record: async () => {
          throw new Error("disk full");
        },
      },
    };
    const handlers = handlersWith(postDispatch, failingRecord);
    const answer = (await handlers.query!.run({ sql: ORDERS }, testCall("work"))) as Record<string, unknown>;
    expect(answer.state).toBe("done");
    expect(answer.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "LEDGER_UNSETTLED" })]));
    expect(await ledger.spent({ account: "work", since: 0 })).toBeGreaterThan(0);

    const action = harness();
    const actionLedger = action.ports.ledger;
    const actionHandlers = handlersWith(action, {
      ...action.ports,
      ledger: {
        ...actionLedger,
        record: async () => {
          throw new Error("disk full");
        },
      },
    });
    const plan = (await actionHandlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    const committed = (await actionHandlers.write!.run({ planId: "x" }, testCall("work", { plan }))) as Record<string, unknown>;
    const output = committed.output as Record<string, unknown>;
    expect(output.state).toBe("done");
    expect(output.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "LEDGER_UNSETTLED" })]));
    expect(await actionLedger.spent({ account: "work", since: 0 })).toBeGreaterThan(0);
  });

  test("ambiguous dispatch keeps its reservation and names the job id without retrying", async () => {
    const h = harness();
    let dispatched = 0;
    const bigquery = new Proxy(h.ports.bigquery, {
      get(target, property) {
        if (property === "run") {
          return async () => {
            dispatched += 1;
            throw new BigQueryError("UNAVAILABLE", "Google did not answer the request", "Try again later.");
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const handlers = handlersWith(h, { ...h.ports, bigquery });
    await expect(handlers.query!.run({ sql: ORDERS }, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE", message: expect.stringMatching(/may have started.*uncertain|uncertain.*may have started/i) },
    });
    expect(dispatched).toBe(1);
    const spent = await h.ports.ledger.spent({ account: "work", since: 0 });
    expect(spent).toBe(10 * 2 ** 30);
  });

  test("missing, contradictory or over-cap measured usage is uncertain and keeps the reservation", async () => {
    const variants: readonly [string, (status: JobStatus) => JobStatus][] = [
      ["missing", (status) => {
        const { totalBytesBilled: _drop, ...rest } = status;
        return rest as JobStatus;
      }],
      ["contradictory", (status) => ({ ...status, cacheHit: true })],
      ["over-cap", (status) => ({ ...status, totalBytesBilled: 11 * 2 ** 30 })],
      ["negative", (status) => ({ ...status, totalBytesBilled: -1 })],
    ];
    for (const [name, mutate] of variants) {
      const h = harness();
      const bigquery = new Proxy(h.ports.bigquery, {
        get(target, property) {
          if (property === "run") {
            return async (request: Parameters<Ports["bigquery"]["run"]>[0], signal: AbortSignal) => mutate(await target.run(request, signal));
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const handlers = handlersWith(h, { ...h.ports, bigquery });
      await expect(handlers.query!.run({ sql: ORDERS }, testCall("work")), name).rejects.toMatchObject({
        refusal: { code: "UNAVAILABLE", message: expect.stringMatching(/uncertain/i) },
      });
      expect(await h.ports.ledger.spent({ account: "work", since: 0 }), name).toBe(10 * 2 ** 30);
    }
  });

  test("the job method settles a pending reservation and marks missing usage uncertain without losing the hold", async () => {
    const h = harness();
    const jobId = "oc_00000000-0000-4000-8000-000000000001";
    const reserved = await h.ports.ledger.reserve({
      at: new Date().toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId,
      via: "query",
      session: "0000000000000000",
      capBytes: 2 * 2 ** 20,
      estimateBytes: 1048576,
    });
    expect(reserved.ok).toBe(true);
    const settled = (await h.handlers.job!.run({ project: PROJECT, jobId }, testCall("work"))) as Record<string, unknown>;
    expect(settled.bytesBilled).toBe(1048576);
    expect(await h.ports.ledger.spent({ account: "work", since: 0 })).toBe(1048576);

    const uncertainHarness = harness();
    const uncertainReserve = await uncertainHarness.ports.ledger.reserve({
      at: new Date().toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId,
      via: "query",
      session: "0000000000000000",
      capBytes: 2 * 2 ** 20,
      estimateBytes: 1048576,
    });
    expect(uncertainReserve.ok).toBe(true);
    const bigquery = new Proxy(uncertainHarness.ports.bigquery, {
      get(target, property) {
        if (property === "getJob") {
          return async (account: string, ref: Parameters<Ports["bigquery"]["getJob"]>[1], signal: AbortSignal) => {
            const status = await target.getJob(account, ref, signal);
            const { totalBytesBilled: _drop, ...rest } = status;
            return rest as JobStatus;
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const jobHandlers = handlersWith(uncertainHarness, { ...uncertainHarness.ports, bigquery });
    const reported = (await jobHandlers.job!.run({ project: PROJECT, jobId }, testCall("work"))) as Record<string, unknown>;
    expect(reported.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "USAGE_UNCERTAIN" })]));
    expect(await uncertainHarness.ports.ledger.spent({ account: "work", since: 0 })).toBe(2 * 2 ** 20);
  });

  test("a source read with a failed settlement refuses to deliver and keeps its reservation", async () => {
    const h = harness();
    const ledger = h.ports.ledger;
    const handlers = handlersWith(h, {
      ...h.ports,
      ledger: {
        ...ledger,
        record: async () => {
          throw new Error("disk full");
        },
      },
    });
    await expect(handlers.saved_read!.run({ name: "revenue", scope: { queries: ["revenue"] } }, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE", message: expect.stringMatching(/ledger|unsettled/i) },
    });
    expect(await ledger.spent({ account: "work", since: 0 })).toBe(2 ** 30);
  });

  test("a later uncertain record never erases settled measured bytes from budget exposure", async () => {
    const h = harness();
    const jobId = "oc_00000000-0000-4000-8000-000000000099";
    await h.ports.ledger.reserve({
      at: new Date().toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId,
      via: "query",
      session: "0000000000000000",
      capBytes: 2 * 2 ** 20,
      estimateBytes: 1048576,
    });
    await h.ports.ledger.record({
      at: new Date().toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId,
      bytesBilled: 1048576,
      via: "query",
      session: "0000000000000000",
      state: "settled",
    });
    expect(await h.ports.ledger.spent({ account: "work", since: 0 })).toBe(1048576);
    await h.ports.ledger.record({
      at: new Date().toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId,
      bytesBilled: 0,
      via: "query",
      session: "0000000000000000",
      state: "uncertain",
      reservedBytes: 0,
    });
    expect(await h.ports.ledger.spent({ account: "work", since: 0 })).toBe(1048576);
  });

  test("a corrupt complete ledger line fails closed and is surfaced before a billed job", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bigquery-corrupt-"));
    try {
      const ledger = createLedger({ stateDir: directory });
      const file = join(directory, "spend.jsonl");
      const valid = JSON.stringify({
        at: new Date().toISOString(),
        account: "work",
        project: PROJECT,
        location: "US",
        jobId: "oc_good",
        bytesBilled: 1048576,
        via: "query",
        session: "0000000000000000",
        state: "settled",
      });
      for (const bad of [
        "not json",
        JSON.stringify({ at: new Date().toISOString(), account: "work", jobId: "oc_bad", session: "s", bytesBilled: "oops" }),
        JSON.stringify({ at: new Date().toISOString(), account: "work", jobId: "oc_bad", session: "s", bytesBilled: 1, state: "odd" }),
        JSON.stringify({ at: new Date().toISOString(), account: "work", jobId: "oc_bad", session: "s", bytesBilled: 1, state: "uncertain", reservedBytes: -1 }),
      ]) {
        writeFileSync(file, `${valid}\n${bad}\n`, "utf8");
        await expect(ledger.spent({ account: "work", since: 0 })).rejects.toThrow(/corrupt/i);
        await expect(
          ledger.reserve({
            at: new Date().toISOString(),
            account: "work",
            project: PROJECT,
            location: "US",
            jobId: "oc_next",
            via: "query",
            session: "0000000000000000",
            capBytes: 1048576,
            estimateBytes: 1048576,
          }),
        ).rejects.toThrow(/corrupt/i);
      }
      writeFileSync(file, "not json\n", "utf8");
      const h = harness();
      const handlers = handlersWith(h, { ...h.ports, ledger: createLedger({ stateDir: directory }) });
      await expect(handlers.query!.run({ sql: ORDERS }, testCall("work"))).rejects.toMatchObject({
        refusal: { code: "UNAVAILABLE", message: expect.stringMatching(/corrupt/i) },
      });
      expect(jobRequests(h.google.requests)).toHaveLength(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a commit whose post-dispatch getJob fails keeps its reservation and gives non-retry guidance", async () => {
    const h = harness();
    let dispatched = 0;
    const bigquery = new Proxy(h.ports.bigquery, {
      get(target, property) {
        if (property === "run") {
          return async (request: Parameters<Ports["bigquery"]["run"]>[0], signal: AbortSignal) => {
            dispatched += 1;
            const status = await target.run(request, signal);
            return { ...status, state: "RUNNING" as const, totalBytesBilled: undefined };
          };
        }
        if (property === "getJob") {
          return async () => {
            throw new BigQueryError("UNAVAILABLE", "Google did not answer the request", "Try again later.");
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const handlers = handlersWith(h, { ...h.ports, bigquery });
    const plan = (await handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    await expect(handlers.write!.run({ planId: "x" }, testCall("work", { plan }))).rejects.toMatchObject({
      refusal: {
        code: "UNAVAILABLE",
        message: expect.stringMatching(/outcome is uncertain[\s\S]*oc_[\s\S]*do not retry automatically/i),
      },
    });
    expect(dispatched).toBe(1);
    expect(await h.ports.ledger.spent({ account: "work", since: 0 })).toBe(10 * 2 ** 30);
  });

  test("running table partitions and profile paths name the job, held reservation and non-retry guidance", async () => {
    const runningJob = (jobId: string, project: string, location = "US"): JobStatus => ({
      ref: { projectId: project, jobId, location },
      state: "RUNNING",
      statementType: "SELECT",
    });
    const tableHarness = harness();
    const tableBigquery = new Proxy(tableHarness.ports.bigquery, {
      get(target, property) {
        if (property === "dryRun") {
          return async () => ({
            location: "US",
            statistics: { statementType: "SELECT", totalBytesProcessed: "1048576", totalBytesProcessedAccuracy: "PRECISE", referencedTables: [] },
          });
        }
        if (property === "run") {
          return async (request: Parameters<Ports["bigquery"]["run"]>[0]) => runningJob(request.jobId, request.project, request.location);
        }
        if (property === "results") {
          return async () => ({ complete: false, rows: [] });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const tableHandlers = handlersWith(tableHarness, { ...tableHarness.ports, bigquery: tableBigquery });
    await expect(tableHandlers.table!.run({ project: PROJECT, dataset: "sales", table: "orders", partitions: true }, testCall("work"))).rejects.toMatchObject({
      refusal: {
        code: "UNAVAILABLE",
        message: expect.stringMatching(/still running[\s\S]*reservation stays held[\s\S]*oc_[\s\S]*do not retry automatically/i),
      },
    });

    const profileHarness = harness();
    const profileBigquery = new Proxy(profileHarness.ports.bigquery, {
      get(target, property) {
        if (property === "run") {
          return async (request: Parameters<Ports["bigquery"]["run"]>[0]) => runningJob(request.jobId, request.project, request.location);
        }
        if (property === "results") {
          return async () => ({ complete: false, rows: [] });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const profileHandlers = handlersWith(profileHarness, { ...profileHarness.ports, bigquery: profileBigquery });
    await expect(profileHandlers.profile!.run({ project: PROJECT, table: `${PROJECT}.sales.orders` }, testCall("work"))).rejects.toMatchObject({
      refusal: {
        code: "UNAVAILABLE",
        message: expect.stringMatching(/still running[\s\S]*reservation stays held[\s\S]*oc_[\s\S]*do not retry automatically/i),
      },
    });
  });

  test("table metadata stays free through the permission-gated method without dispatching a billed job", async () => {
    const options = { ...DEFAULT_OPTIONS, accounts: { work: { mode: "token", tokenEnv: TOKEN_ENV, billingProject: PROJECT } } };
    const host = await pluginHost({ options });
    try {
      const before = host.google.requests.length;
      const metadata = (await host.call("table", { project: PROJECT, dataset: "sales", table: "orders" })) as Record<string, unknown>;
      expect(metadata.type).toBe("TABLE");
      expect(host.asserts.some((entry) => entry.action === "bigquery.table" && entry.resources.includes("work:bigquery.jobs.query"))).toBe(true);
      expect(jobRequests(host.google.requests.slice(before))).toHaveLength(0);
    } finally {
      await host.close();
    }
  });
});
