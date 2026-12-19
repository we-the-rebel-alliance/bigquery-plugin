import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { JOBS, PROJECT, TIE_END } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";

const packageVersion = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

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
    const snapshot = (await h.handlers.saved_read!.run({ source: "saved", name: "revenue" }, testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const data = snapshot.data as { columns: { key: string; label: string }[]; rows: Record<string, unknown>[] };
    expect(data.columns.map((column) => column.key)).toEqual(["c1", "c2", "c3"]);
    expect(data.columns[1]?.label).toBe("order_date");
    expect(data.rows[0]).toEqual({ c1: 1, c2: "2026-11-19", c3: "120.50" });
    expect(typeof snapshot.asOf).toBe("string");
    expect((snapshot.cost as { units: unknown[] }).units.length).toBe(1);
  });

  test("saved_read refuses a name outside the confirmed scope", async () => {
    const h = harness();
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: ["other"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
  });

  test("saved_list offers each saved query with its SQL", async () => {
    const h = harness();
    const answer = (await h.handlers.saved_list!.run({}, testCall("work"))) as { options: { id: string; label: string }[] };
    expect(answer.options).toHaveLength(1);
    expect(answer.options[0]?.id).toBe("revenue");
    expect(answer.options[0]?.label).toContain("SELECT order_date");
  });

  test("query_read answers the table shape from the app's own SQL", async () => {
    const h = harness();
    const snapshot = (await h.handlers.query_read!.run({ source: "query", sql: `SELECT order_id, order_date, total FROM \`${PROJECT}.sales.orders\`` }, testCall("work"))) as Record<string, unknown>;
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
    await h.handlers.query_read!.run({ source: "query", sql: `SELECT order_id FROM \`${PROJECT}.sales.orders\``, project: PROJECT, location: "EU" }, testCall("work"));
    const dry = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun === true);
    expect((dry?.body as { jobReference: { projectId: string; location: string } }).jobReference).toMatchObject({ projectId: PROJECT, location: "EU" });
  });

  test("query_read refuses a statement that does not read", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run({ source: "query", sql: `DELETE FROM \`${PROJECT}.sales.orders\` WHERE order_id = 1` }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
  });

  test("query_read refuses SQL without a statement", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run({ source: "query", sql: "   " }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
  });

  test("query_read refuses a query the cache cannot serve unless the host allows it", async () => {
    const h = harness();
    await expect(h.handlers.query_read!.run({ source: "query", sql: "SELECT CURRENT_DATE()" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    const allowed = harness({ querySource: { allowUncached: true } });
    const snapshot = (await allowed.handlers.query_read!.run({ source: "query", sql: "SELECT CURRENT_DATE()" }, testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
  });

  test("query_read honours querySource.maxBytes as the job's cap", async () => {
    const h = harness({ querySource: { maxBytes: "2MiB" } });
    await h.handlers.query_read!.run({ source: "query", sql: `SELECT order_id FROM \`${PROJECT}.sales.orders\`` }, testCall("work"));
    const run = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun !== true);
    expect((run?.body as { configuration: { query: { maximumBytesBilled: string } } }).configuration.query.maximumBytesBilled).toBe(String(2 * 2 ** 20));
  });

  test("query_read is refused by the account's dataset fence", async () => {
    const h = harness({ accounts: { work: { billingProject: PROJECT, datasets: { deny: [`${PROJECT}.sales`] } } } });
    await expect(h.handlers.query_read!.run({ source: "query", sql: `SELECT order_id FROM \`${PROJECT}.sales.orders\`` }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "PERMISSION_DENIED" } });
  });

  test("query_read answers UNAVAILABLE rather than waiting past its budget", async () => {
    const h = harness({}, { running: true });
    await expect(h.handlers.query_read!.run({ source: "query", sql: `SELECT order_id FROM \`${PROJECT}.sales.orders\`` }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "UNAVAILABLE" } });
  });

  test("probe names the account for each of the three sources", async () => {
    const h = harness();
    for (const source of ["jobs", "saved", "query"]) {
      const answer = (await h.handlers.probe!.run({ source }, testCall("work"))) as Record<string, unknown>;
      expect(answer).toMatchObject({ source, account: "work", trust: "untrusted", owner: { id: "bigquery:account:work" } });
    }
  });

  test("the manifest declares bigquery.query as a public snapshot whose SQL comes from the read", () => {
    const source = harness().manifest.sources.find((entry) => entry.id === "bigquery.query");
    expect(source).toMatchObject({ kind: "snapshot", output: "table", method: "query_read", private: false });
    expect(source?.kind === "snapshot" ? source.params : undefined).toMatchObject({
      sql: { type: "string", required: true },
      project: { type: "string" },
      location: { type: "string" },
    });
    expect(source?.scope).toBeUndefined();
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
    expect(answer.host).toEqual({ version: "2.6.4", range: ">=2.5.1 <2.7.0", tested: ["2.6.4", "2.5.1"] });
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
