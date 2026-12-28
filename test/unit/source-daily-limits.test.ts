// Per-account, per-UTC-day byte limits for bigquery.saved and bigquery.query: default 16 GiB separate limits,
// persistence across restarts, UTC-midnight reset, cap clamping, overrides, option validation, account isolation,
// interaction with options.budget, fail-closed ledger handling, and free bigquery.jobs / saved_list.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { utcDayStart } from "../../src/guards/cost.js";
import { createHandlers } from "../../src/handlers/index.js";
import { manifest, version } from "../../src/manifest.js";
import { DEFAULT_SOURCE_DAILY_BYTES, loadOptions } from "../../src/options.js";
import { createProvider } from "../../src/provider/index.js";
import { fakeGoogle, PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";
import { NOW, testClock } from "../support/time.js";

const GIB = 2 ** 30;
const SIXTEEN_GIB = 16 * GIB;
const ORDERS = `SELECT order_id, order_date, total FROM \`${PROJECT}.sales.orders\``;
const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bigquery-source-limits-"));
  tempDirs.push(dir);
  return dir;
}

function instance(input: { stateDir: string; now: number; options?: Record<string, unknown>; billedBytes?: number }) {
  const base: Record<string, unknown> = {
    accounts: { work: { billingProject: PROJECT }, personal: { billingProject: PROJECT } },
    savedQueries: { revenue: { sql: ORDERS } },
    ...input.options,
  };
  const options = loadOptions(base);
  const h = harness(base);
  const google = fakeGoogle();
  const clock = testClock(input.now);
  const ports = createProvider({ options, auth: h.auth, fetch: google.fetch, clock, stateDir: input.stateDir });
  const handlers = createHandlers({ manifest, ports, options, version, hostVersion: "2.6.7", accountProblems: [] });
  return { options, ports, handlers, google, clock };
}

function jobDispatchRequests(requests: readonly { method: string; url: string; body?: unknown }[]) {
  return requests.filter(
    (request) =>
      request.method === "POST" &&
      request.url.endsWith("/jobs") &&
      (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true,
  );
}

function dryRunRequests(requests: readonly { method: string; url: string; body?: unknown }[]) {
  return requests.filter(
    (request) =>
      request.method === "POST" &&
      request.url.endsWith("/jobs") &&
      (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun === true,
  );
}

function savedInput(name = "revenue") {
  return { source: "saved", name, scope: { queries: [name] } };
}

function queryInput(sql = ORDERS) {
  return { source: "query", sql, project: PROJECT, location: "US", scope: { sql, project: PROJECT, location: "US" } };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("source UTC-day daily limits", () => {
  test("default 16 GiB applies separately to bigquery.saved and bigquery.query and survives restart", async () => {
    expect(DEFAULT_SOURCE_DAILY_BYTES).toBe(17_179_869_184);
    const stateDir = makeStateDir();
    const now = Date.parse("2026-12-28T12:00:00.000Z");
    const first = instance({ stateDir, now });

    await first.ports.ledger.record({
      at: new Date(now - 60_000).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_saved_full",
      bytesBilled: SIXTEEN_GIB,
      via: "saved_read",
      session: "ses_hash_1",
      state: "settled",
    });

    // Simulate restart with a brand new provider, ledger, and handler instance pointing at the same stateDir.
    const restarted = instance({ stateDir, now });

    // saved_read is exhausted and refuses BEFORE calling Google (no dryRun, no job dispatch).
    await expect(restarted.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });
    expect(dryRunRequests(restarted.google.requests)).toHaveLength(0);
    expect(jobDispatchRequests(restarted.google.requests)).toHaveLength(0);

    // query_read has its own independent 16 GiB limit and still succeeds.
    const snapshot = (await restarted.handlers.query_read!.run(queryInput(), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    expect(jobDispatchRequests(restarted.google.requests)).toHaveLength(1);

    // Exhaust query_read on a separate account/state to verify the reverse direction too.
    const stateDir2 = makeStateDir();
    const second = instance({ stateDir: stateDir2, now });
    await second.ports.ledger.record({
      at: new Date(now - 60_000).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_query_full",
      bytesBilled: SIXTEEN_GIB,
      via: "query_read",
      session: "ses_hash_2",
      state: "settled",
    });

    const restarted2 = instance({ stateDir: stateDir2, now });
    await expect(restarted2.handlers.query_read!.run(queryInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });
    expect(restarted2.google.requests).toHaveLength(0);

    const savedSnapshot = (await restarted2.handlers.saved_read!.run(savedInput(), testCall("work"))) as Record<string, unknown>;
    expect(savedSnapshot.trust).toBe("untrusted");
    expect(jobDispatchRequests(restarted2.google.requests)).toHaveLength(1);
  });

  test("resets at UTC midnight (23:59:59Z -> 00:00:00Z), never local midnight", async () => {
    const beforeMidnight = Date.parse("2026-12-28T23:59:59.000Z");
    const atMidnight = Date.parse("2026-12-29T00:00:00.000Z");
    expect(utcDayStart(beforeMidnight)).toBe(Date.parse("2026-12-28T00:00:00.000Z"));
    expect(utcDayStart(atMidnight)).toBe(Date.parse("2026-12-29T00:00:00.000Z"));

    const stateDir = makeStateDir();
    const day1 = instance({ stateDir, now: beforeMidnight });
    await day1.ports.ledger.record({
      at: "2026-12-28T23:59:59.000Z",
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_utc_boundary",
      bytesBilled: SIXTEEN_GIB,
      via: "saved_read",
      session: "ses_hash_utc",
      state: "settled",
    });

    // Still 2026-12-28T23:59:59Z: exhausted.
    await expect(day1.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });
    expect(day1.google.requests).toHaveLength(0);

    // At 2026-12-29T00:00:00Z: reset and allowed.
    const day2 = instance({ stateDir, now: atMidnight });
    const snapshot = (await day2.handlers.saved_read!.run(savedInput(), testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    expect(jobDispatchRequests(day2.google.requests)).toHaveLength(1);
  });

  test("clamps the job byte cap to remaining UTC-day source limit and fails closed on corrupt ledger", async () => {
    const stateDir = makeStateDir();
    const now = Date.parse("2026-12-28T10:00:00.000Z");
    const app = instance({ stateDir, now, options: { querySource: { dailyBytes: "1GiB", maxBytes: "1GiB" } } });

    await app.ports.ledger.record({
      at: "2026-12-28T01:00:00.000Z",
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_almost_full",
      bytesBilled: GIB - 2 * 2 ** 20,
      via: "query_read",
      session: "ses_hash_clamp",
      state: "settled",
    });

    await app.handlers.query_read!.run(queryInput(), testCall("work"));
    const dispatched = jobDispatchRequests(app.google.requests);
    expect(dispatched).toHaveLength(1);
    const body = dispatched[0]!.body as { configuration: { query: { maximumBytesBilled: string } } };
    expect(body.configuration.query.maximumBytesBilled).toBe(String(2 * 2 ** 20));

    const corruptDir = makeStateDir();
    writeFileSync(join(corruptDir, "spend.jsonl"), "{not valid json\n", "utf8");
    const corrupt = instance({ stateDir: corruptDir, now });
    await expect(corrupt.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE" },
    });
    expect(corrupt.google.requests).toHaveLength(0);
  });

  test("supports configurable dailyBytes overrides and rejects invalid values with OPTIONS_INVALID", async () => {
    const stateDir = makeStateDir();
    const now = Date.parse("2026-12-28T12:00:00.000Z");
    const app = instance({ stateDir, now, options: { savedSource: { dailyBytes: "1GiB" } } });

    await app.ports.ledger.record({
      at: "2026-12-28T02:00:00.000Z",
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_one_gib",
      bytesBilled: GIB,
      via: "saved_read",
      session: "ses_hash_override",
      state: "settled",
    });

    await expect(app.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });
    expect(app.google.requests).toHaveLength(0);

    for (const invalid of [0, -1, "0GiB", "-1GiB", "bogus"]) {
      expect(() => loadOptions({ savedSource: { dailyBytes: invalid } })).toThrow(/OPTIONS_INVALID/);
      expect(() => loadOptions({ querySource: { dailyBytes: invalid } })).toThrow(/OPTIONS_INVALID/);
    }
    expect(() => loadOptions({ savedSource: { dailyBytes: 0 } })).toThrow(/OPTIONS_INVALID/);
    expect(() => loadOptions({ querySource: { dailyBytes: -1024 } })).toThrow(/OPTIONS_INVALID/);
  });

  test("isolates accounts, applies alongside options.budget (strictest wins), and keeps bigquery.jobs and saved_list free", async () => {
    const stateDir = makeStateDir();
    const now = NOW;
    const app = instance({ stateDir, now, options: { budget: { daily: "100GiB", action: "warn" } } });

    await app.ports.ledger.record({
      at: new Date(now - 60_000).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_work_saved_full",
      bytesBilled: SIXTEEN_GIB,
      via: "saved_read",
      session: "ses_hash_iso",
      state: "settled",
    });

    // Even when options.budget.action is "warn", the source UTC-day limit refuses work.
    await expect(app.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });

    // personal is isolated and succeeds.
    const personalSaved = (await app.handlers.saved_read!.run(savedInput(), testCall("personal"))) as Record<string, unknown>;
    expect(personalSaved.trust).toBe("untrusted");

    // bigquery.jobs (events_list) and saved_list stay free and unaffected for work.
    const jobsPage = (await app.handlers.events_list!.run({ source: "jobs" }, testCall("work"))) as { events: unknown[] };
    expect(jobsPage.events.length).toBeGreaterThan(0);
    const listed = (await app.handlers.saved_list!.run({}, testCall("work"))) as { options: unknown[] };
    expect(listed.options.length).toBeGreaterThan(0);

    // When options.budget is stricter than the source daily limit, options.budget wins and refuses.
    const tightDir = makeStateDir();
    const tight = instance({ stateDir: tightDir, now, options: { budget: { daily: "1MiB", action: "refuse" } } });
    await tight.ports.ledger.record({
      at: new Date(now - 60_000).toISOString(),
      account: "work",
      project: PROJECT,
      location: "US",
      jobId: "oc_tight_budget",
      bytesBilled: 2 ** 20,
      via: "query",
      session: "ses_hash_tight",
      state: "settled",
    });
    await expect(tight.handlers.saved_read!.run(savedInput(), testCall("work"))).rejects.toMatchObject({
      refusal: { code: "BUDGET_EXCEEDED" },
    });
    expect(tight.google.requests).toHaveLength(0);
  });
});
