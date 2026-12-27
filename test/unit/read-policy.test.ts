// The installed v2 manifest and read-policy interfaces for the two snapshot sources: exact SQL, project and location
// scope descriptors, saved-query set selection and name authority, positive reads, refusals and local handler enforcement.
import { checkManifest } from "@we-the-rebel-alliance/plugin-contract/manifest";
import { compileReadPolicySource, resolveReadPolicyParams, resolveSelection, sourcePolicyProblems } from "@we-the-rebel-alliance/plugin-contract/read-policy";
import { describe, expect, test } from "vitest";
import { manifest } from "../../src/manifest.js";
import { PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";

const SOURCES = manifest.sources;
const SAVED = SOURCES.find((source) => source.id === "bigquery.saved")!;
const QUERY = SOURCES.find((source) => source.id === "bigquery.query")!;
const SQL = `SELECT\n  order_id,\n  total -- ${"long comment ".repeat(20)}\nFROM \`${PROJECT}.sales.orders\`\nORDER BY order_id`;
const CONTEXT = { now: new Date("2026-12-23T10:00:00.000Z"), timeZone: "UTC", me: "mailto:ana@example.invalid" };

const compiled = (source: typeof SAVED) => {
  const result = compileReadPolicySource(source);
  if (!result.ok) throw new Error(result.failure.message);
  return result.value;
};

describe("installed read-policy declarations", () => {
  test("the manifest validates and both snapshot sources compile with exact scope keys and bindings", () => {
    const checked = checkManifest(manifest);
    expect(checked.ok).toBe(true);

    const savedSource = compiled(SAVED);
    expect(sourcePolicyProblems(savedSource)).toEqual([]);
    expect(savedSource.scope).toEqual({
      describe: SAVED.scope!.describe,
      keys: [{ key: "queries", kind: "set", describe: (SAVED.scope!.keys[0] as { describe: string }).describe }],
      ...(SAVED.scope!.suggest === undefined ? {} : { suggest: SAVED.scope!.suggest }),
    });
    expect(savedSource.params?.name).toMatchObject({
      binding: { kind: "authority", capability: "bigquery.saved.name" },
      required: true,
      schema: { type: "string", minLength: 1, maxLength: 64 },
    });
    expect(savedSource.params?.name?.default).toBeUndefined();

    const querySource = compiled(QUERY);
    expect(sourcePolicyProblems(querySource)).toEqual([]);
    expect(querySource.scope?.keys).toEqual([
      { key: "sql", kind: "opaque", describe: (QUERY.scope!.keys[0] as { describe: string }).describe },
      { key: "project", kind: "scalar", describe: (QUERY.scope!.keys[1] as { describe: string }).describe },
      { key: "location", kind: "scalar", describe: (QUERY.scope!.keys[2] as { describe: string }).describe },
    ]);
    expect(querySource.params).toMatchObject({
      sql: { binding: { kind: "scope", key: "sql" }, required: true, schema: { type: "string", minLength: 1, maxLength: 1_048_576 } },
      project: { binding: { kind: "scope", key: "project" }, required: true, schema: { type: "string", minLength: 1, maxLength: 128 } },
      location: { binding: { kind: "scope", key: "location" }, required: true, schema: { type: "string", minLength: 1, maxLength: 64 } },
    });
    for (const param of Object.values(querySource.params ?? {})) expect(param.default).toBeUndefined();
  });

  test("saved selection is an exact non-independent set and refuses narrowed, broader or string selection", () => {
    const source = compiled(SAVED);
    const grant = { kind: "restricted", values: { queries: ["revenue", "refunds"] } };
    const inherited = resolveSelection(source.scope, grant, undefined);
    expect(inherited.ok && inherited.value).toEqual({ kind: "restricted", values: { queries: ["refunds", "revenue"] } });
    expect(resolveSelection(source.scope, grant, { kind: "restricted", values: { queries: ["revenue", "refunds"] } }).ok).toBe(true);

    for (const [requested, code] of [
      [{ kind: "restricted", values: { queries: ["revenue"] } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { queries: ["revenue", "refunds", "other"] } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: {} }, "SCHEMA_VIOLATION"],
      [{ kind: "restricted", values: { queries: "revenue" } }, "SCHEMA_VIOLATION"],
      [{ kind: "restricted", values: { queries: [] } }, "SCHEMA_VIOLATION"],
      [{ kind: "whole" }, "PERMISSION_DENIED"],
    ] as const) {
      const result = resolveSelection(source.scope, grant, requested);
      expect(result.ok, JSON.stringify(requested)).toBe(false);
      if (!result.ok) expect(result.failure.code).toBe(code);
    }
    const whole = resolveSelection(source.scope, { kind: "whole" }, undefined);
    expect(whole.ok && whole.value).toEqual({ kind: "whole" });
  });

  test("query selection preserves exact opaque SQL and scalar project and location, refusing every change or type coercion", () => {
    const source = compiled(QUERY);
    const values = { sql: SQL, project: PROJECT, location: "US" };
    const grant = { kind: "restricted", values };
    const inherited = resolveSelection(source.scope, grant, undefined);
    expect(inherited.ok && inherited.value).toEqual({ kind: "restricted", values });
    expect(resolveSelection(source.scope, grant, { kind: "restricted", values }).ok).toBe(true);

    for (const [requested, code] of [
      [{ kind: "restricted", values: { ...values, sql: `${SQL} ` } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { ...values, sql: SQL.replace("\n", " ") } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { ...values, sql: "SELECT 1" } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { ...values, project: "other-project-1234" } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { ...values, location: "EU" } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { sql: SQL, project: PROJECT } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { sql: SQL, project: [PROJECT], location: "US" } }, "SCHEMA_VIOLATION"],
      [{ kind: "restricted", values: { sql: [SQL], project: PROJECT, location: "US" } }, "PERMISSION_DENIED"],
      [{ kind: "restricted", values: { ...values, location: ["US"] } }, "SCHEMA_VIOLATION"],
      [{ kind: "whole" }, "PERMISSION_DENIED"],
    ] as const) {
      const result = resolveSelection(source.scope, grant, requested);
      expect(result.ok, JSON.stringify(requested)).toBe(false);
      if (!result.ok) expect(result.failure.code).toBe(code);
    }
  });

  test("query params are supplied scope-bound values, never omitted optional values or account defaults", () => {
    const source = compiled(QUERY);
    const selection = { kind: "restricted", values: { sql: SQL, project: PROJECT, location: "US" } } as const;
    const resolved = resolveReadPolicyParams(source, selection, { sql: SQL, project: PROJECT, location: "US" }, CONTEXT);
    expect(resolved.ok && resolved.value).toEqual({ sql: SQL, project: PROJECT, location: "US" });

    for (const params of [
      {},
      { sql: SQL, project: PROJECT },
      { sql: SQL, location: "US" },
      { sql: SQL, project: PROJECT, location: "US", extra: "x" },
      { sql: SQL, project: [PROJECT], location: "US" },
    ]) {
      const result = resolveReadPolicyParams(source, selection, params, CONTEXT);
      expect(result.ok, JSON.stringify(params)).toBe(false);
      if (!result.ok) expect(result.failure.code).toBe("SCHEMA_VIOLATION");
    }
    for (const params of [
      { sql: `${SQL} `, project: PROJECT, location: "US" },
      { sql: SQL, project: "other-project-1234", location: "US" },
      { sql: SQL, project: PROJECT, location: "EU" },
    ]) {
      const result = resolveReadPolicyParams(source, selection, params, CONTEXT);
      expect(result.ok, JSON.stringify(params)).toBe(false);
      if (!result.ok) expect(result.failure.code).toBe("PERMISSION_DENIED");
    }
    const whole = resolveReadPolicyParams(source, { kind: "whole" }, { sql: SQL, project: PROJECT, location: "US" }, CONTEXT);
    expect(whole.ok).toBe(false);
    if (!whole.ok) expect(whole.failure.code).toBe("PERMISSION_DENIED");
  });

  test("saved name needs the host-verified authority while the handler still enforces scope membership locally", async () => {
    const source = compiled(SAVED);
    const selection = { kind: "restricted", values: { queries: ["refunds", "revenue"] } } as const;
    const without = resolveReadPolicyParams(source, selection, { name: "revenue" }, CONTEXT);
    expect(without.ok).toBe(false);
    if (!without.ok) expect(without.failure.code).toBe("PERMISSION_DENIED");
    const wrong = resolveReadPolicyParams(source, selection, { name: "revenue" }, CONTEXT, ["bigquery.saved.other"]);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.failure.code).toBe("PERMISSION_DENIED");
    const missingExact = resolveReadPolicyParams(source, selection, { name: "revenue" }, CONTEXT, ["bigquery.saved.name"]);
    expect(missingExact.ok).toBe(false);
    if (!missingExact.ok) expect(missingExact.failure.code).toBe("PERMISSION_DENIED");
    const wrongExact = resolveReadPolicyParams(source, selection, { name: "revenue" }, CONTEXT, ["bigquery.saved.name"], { name: "refunds" });
    expect(wrongExact.ok).toBe(false);
    if (!wrongExact.ok) expect(wrongExact.failure.code).toBe("PERMISSION_DENIED");
    const withAuthority = resolveReadPolicyParams(source, selection, { name: "revenue" }, CONTEXT, ["bigquery.saved.name"], { name: "revenue" });
    expect(withAuthority.ok && withAuthority.value).toEqual({ name: "revenue" });
    expect(resolveReadPolicyParams(source, selection, {}, CONTEXT, ["bigquery.saved.name"]).ok).toBe(false);

    const h = harness({
      savedQueries: {
        revenue: { sql: "SELECT order_date, total FROM `alpha-analytics.sales.orders` ORDER BY order_date" },
        refunds: { sql: "SELECT order_id FROM `alpha-analytics.sales.orders`" },
      },
    });
    const before = h.google.requests.length;
    await expect(h.handlers.saved_read!.run({ name: "refunds", scope: { queries: ["revenue"] } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue", scope: { queries: "revenue" } }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    await expect(h.handlers.saved_read!.run({ name: "revenue" }, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    expect(h.google.requests).toHaveLength(before);
    const snapshot = (await h.handlers.saved_read!.run({ name: "refunds", scope: { queries: ["refunds", "revenue"] } }, testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const run = h.google.requests.find((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } }).configuration?.dryRun !== true);
    expect((run?.body as { configuration: { query: { query: string } } }).configuration.query.query).toBe("SELECT order_id FROM `alpha-analytics.sales.orders`");
  });

  test("real handler input matches the policy: long multiline SQL and required project and location succeed once, then refusals do not call the provider", async () => {
    const h = harness();
    const scope = { sql: SQL, project: PROJECT, location: "US" };
    const snapshot = (await h.handlers.query_read!.run({ source: "query", sql: SQL, project: PROJECT, location: "US", scope }, testCall("work"))) as Record<string, unknown>;
    expect(snapshot.trust).toBe("untrusted");
    const before = h.google.requests.length;
    for (const input of [
      { source: "query", sql: SQL, project: PROJECT, location: "US", scope: { ...scope, sql: `${SQL} ` } },
      { source: "query", sql: SQL, project: PROJECT, location: "US", scope: { ...scope, project: "other-project-1234" } },
      { source: "query", sql: SQL, project: PROJECT, location: "US", scope: { ...scope, location: "EU" } },
      { source: "query", sql: SQL, project: PROJECT, location: "US", scope: { sql: [SQL], project: PROJECT, location: "US" } },
      { source: "query", sql: SQL, project: PROJECT, location: "US", scope: { sql: SQL, project: [PROJECT], location: "US" } },
      { source: "query", sql: SQL, scope },
      { source: "query", sql: SQL, project: PROJECT, scope },
    ]) {
      await expect(h.handlers.query_read!.run(input, testCall("work"))).rejects.toMatchObject({ refusal: { code: "INPUT_INVALID" } });
    }
    expect(h.google.requests).toHaveLength(before);
  });
});
