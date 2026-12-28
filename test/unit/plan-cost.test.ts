import { parseUnknownUnitCost } from "@we-the-rebel-alliance/plugin-contract/execution";
import { describe, expect, test } from "vitest";
import type { DryRunStatistics } from "../../src/domain/google.js";
import { usdMicrosForEstimate } from "../../src/guards/cost.js";
import { createHandlers } from "../../src/handlers/index.js";
import { PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";
import { pluginHost } from "../support/plugin-host.js";

const ORDER_COPY = `CREATE TABLE \`${PROJECT}.sales.orders_copy\` (order_id INT64, total NUMERIC)`;
const RESTRICTED = `SELECT order_id FROM \`${PROJECT}.sales.restricted_orders\``;
const AI_SELECT = `SELECT AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``;
const SCRIPT_SQL = [
  `SELECT 1 FROM \`${PROJECT}.sales.orders\`;`,
  `SELECT 2 FROM \`${PROJECT}.sales.orders\`;`,
  `SELECT 3 FROM \`${PROJECT}.sales.orders\`;`,
  `SELECT 4 FROM \`${PROJECT}.sales.orders\`;`,
  `SELECT 5 FROM \`${PROJECT}.sales.orders\`;`,
].join("\n");
const CREATE_MODEL_SQL = `CREATE MODEL \`${PROJECT}.sales.m\` OPTIONS(model_type='linear_reg') AS SELECT order_id, total FROM \`${PROJECT}.sales.orders\``;

function harnessWithDryRun(dryRun: (sql: string) => DryRunStatistics, extraOptions: Record<string, unknown> = {}) {
  const h = harness(extraOptions);
  const ports = {
    ...h.ports,
    bigquery: new Proxy(h.ports.bigquery, {
      get(target, property) {
        if (property === "dryRun") {
          return async (input: { sql: string }) => ({ location: "US", statistics: dryRun(input.sql) });
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
  const handlers = createHandlers({ manifest: h.manifest, ports, options: h.options, version: "0.0.0-beta.4", hostVersion: "2.6.7", accountProblems: [] });
  return { ...h, handlers };
}

describe("plan cost bounds", () => {
  test("prices capBytes (not the estimate) when the cap holds", async () => {
    const h = harness();
    const cap = 10 * 2 ** 30;
    const expected = usdMicrosForEstimate(cap, h.options);
    const plan = (await h.handlers.plan_write!.run({ sql: ORDER_COPY }, testCall("work"))) as Record<string, unknown>;
    expect(plan.cost).toEqual({ usd_micros: expected, kind: "bound" });
    expect((plan.output as { bytes: number; capBytes: number; usd: number }).bytes).toBe(0);
    expect((plan.output as { capBytes: number }).capBytes).toBe(cap);
    expect((plan.output as { usd: number }).usd).toBe(0);
  });

  test("marks a script as unknown price in bytes with cap limit, estimate and reason", async () => {
    const h = harnessWithDryRun((sql) =>
      sql.includes(";") && sql.trim().split(";").filter((s) => s.trim().length > 0).length > 1
        ? { statementType: "SCRIPT", totalBytesProcessed: "0", totalBytesProcessedAccuracy: "PRECISE" }
        : { statementType: "SELECT", referencedTables: [{ projectId: PROJECT, datasetId: "sales", tableId: "orders" }], totalBytesProcessed: "1024", totalBytesProcessedAccuracy: "PRECISE" },
    );
    const limit = 100 * 2 ** 30;
    const plan = (await h.handlers.plan_delete!.run({ sql: SCRIPT_SQL, maxBytes: "100GiB" }, testCall("work"))) as Record<string, unknown>;
    const parsed = parseUnknownUnitCost(plan.cost);
    expect(parsed.ok).toBe(true);
    expect(plan.cost).toMatchObject({ kind: "unknown", unit: "bytes", limit, estimate: 0 });
    expect((plan.cost as { note: string }).note).toMatch(/script/i);
    expect((plan.changes as string[])[0]).toBe((plan.cost as { note: string }).note);
  });

  test("marks an AI call as unknown price in bytes with cap limit, estimate and reason", async () => {
    const h = harness();
    const limit = 10 * 2 ** 30;
    const plan = (await h.handlers.plan_write!.run({ sql: AI_SELECT }, testCall("work"))) as Record<string, unknown>;
    expect(parseUnknownUnitCost(plan.cost).ok).toBe(true);
    expect(plan.cost).toMatchObject({ kind: "unknown", unit: "bytes", limit, estimate: 1048576 });
    expect((plan.cost as { note: string }).note).toMatch(/outside the byte cap/i);
    expect((plan.changes as string[])[0]).toBe((plan.cost as { note: string }).note);
  });

  test("marks an uncapped read on a row-policy table as unknown price in bytes", async () => {
    const h = harness();
    const limit = 100 * 2 ** 30;
    const plan = (await h.handlers.plan_query!.run({ sql: RESTRICTED, maxBytes: "100GiB" }, testCall("work"))) as Record<string, unknown>;
    expect(parseUnknownUnitCost(plan.cost).ok).toBe(true);
    expect(plan.cost).toMatchObject({ kind: "unknown", unit: "bytes", limit, estimate: 1048576 });
    expect((plan.cost as { note: string }).note).toMatch(/row access policy/i);
    expect((plan.changes as string[])[0]).toBe((plan.cost as { note: string }).note);
  });

  test("marks CREATE MODEL as unknown price in bytes", async () => {
    const h = harnessWithDryRun(() => ({
      statementType: "CREATE_MODEL",
      referencedTables: [{ projectId: PROJECT, datasetId: "sales", tableId: "orders" }],
      totalBytesProcessed: "1048576",
      totalBytesProcessedAccuracy: "PRECISE",
    }));
    const plan = (await h.handlers.plan_write!.run({ sql: CREATE_MODEL_SQL, maxBytes: "2GiB" }, testCall("work"))) as Record<string, unknown>;
    expect(parseUnknownUnitCost(plan.cost).ok).toBe(true);
    expect(plan.cost).toMatchObject({ kind: "unknown", unit: "bytes", limit: 2 * 2 ** 30, estimate: 1048576 });
    expect((plan.cost as { note: string }).note).toMatch(/BigQuery ML rates/i);
  });

  test("clips long unknown-price notes to 160 characters", async () => {
    const longProject = `p_${"a".repeat(55)}`;
    const longDataset = `d_${"b".repeat(55)}`;
    const longTable = `t_${"c".repeat(55)}`;
    const h = harnessWithDryRun(() => ({
      statementType: "SELECT",
      referencedTables: [{ projectId: longProject, datasetId: longDataset, tableId: longTable }],
      totalBytesProcessed: "0",
      totalBytesProcessedAccuracy: "PRECISE",
    }));
    const plan = (await h.handlers.plan_query!.run({ sql: `SELECT order_id FROM \`${longProject}.${longDataset}.${longTable}\`` }, testCall("work"))) as Record<string, unknown>;
    const note = (plan.cost as { note: string }).note;
    expect(note.length).toBeLessThanOrEqual(160);
    expect(note.endsWith("…")).toBe(true);
    expect(parseUnknownUnitCost(plan.cost).ok).toBe(true);
  });

  test("confirmation questions show the cap price when bounded and price unknown with reason otherwise", async () => {
    const inputOf = (entry: unknown) =>
      (entry as { metadata?: { input?: { cost?: string; changes?: string } } } | undefined)?.metadata?.input;
    const host = await pluginHost({
      assert(input) {
        if (input.action === "bigquery.write" || input.action === "bigquery.run_query") throw new Error("declined after inspecting question");
      },
    });
    try {
      const capped = (await host.call("plan_write", { sql: ORDER_COPY, maxBytes: "2GiB" })) as { planId: string };
      await expect(host.call("write", { planId: capped.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      const cappedAssert = host.asserts.find((entry) => entry.action === "bigquery.write");
      const cappedCost = usdMicrosForEstimate(2 * 2 ** 30, harness().options);
      expect(inputOf(cappedAssert)?.cost).toBe(`exact USD ${cappedCost} micros`);

      const ai = (await host.call("plan_write", { sql: AI_SELECT, maxBytes: "1GiB" })) as { planId: string };
      await expect(host.call("write", { planId: ai.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      const aiAssert = [...host.asserts].reverse().find((entry) => entry.action === "bigquery.write");
      const aiInput = inputOf(aiAssert);
      expect(aiInput?.cost).toBe(`price unknown: unit bytes, limit ${2 ** 30}, estimate 1048576`);
      expect(String(aiInput?.changes)).toMatch(/outside the byte cap/i);

      const restricted = (await host.call("plan_query", { sql: RESTRICTED, maxBytes: "100GiB" })) as { planId: string };
      await expect(host.call("run_query", { planId: restricted.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      const restrictedAssert = host.asserts.find((entry) => entry.action === "bigquery.run_query");
      const restrictedInput = inputOf(restrictedAssert);
      expect(restrictedInput?.cost).toBe(`price unknown: unit bytes, limit ${100 * 2 ** 30}, estimate 1048576`);
      expect(String(restrictedInput?.changes)).toMatch(/row access policy/i);
    } finally {
      await host.close();
    }
  });
});
