// The installed v2 declaration and the host gate: exact host, egress, counts, source privacy and action metadata.
import { assertHost } from "@we-the-rebel-alliance/plugin-contract/register";
import { describe, expect, test } from "vitest";
import { manifest, packageFile } from "../../src/manifest.js";
import { GOOGLE_HOSTS } from "../../src/provider/endpoints.js";
import { harness } from "../support/harness.js";

describe("v2 manifest", () => {
  test("the package is the v2 release with exact host support and Google-only egress", () => {
    expect(packageFile.version).toBe("0.0.10");
    expect(manifest.version).toBe(2);
    expect(manifest.plugin.name).toBe("bigquery");
    expect(manifest.plugin.host).toEqual({ opencode: "2.6.7", tested: [] });
    expect(manifest.egress).toEqual({
      hosts: [...GOOGLE_HOSTS],
      authorization: ["accounts.google.com", "oauth2.googleapis.com"],
    });
    expect(manifest.toolList).toEqual({ stable: true });
    expect(manifest.accounts).toMatchObject({ via: "integration", owner: "mailto" });
  });

  test("the host gate starts and reports untested, refusing only a missing required API", () => {
    const exact = assertHost({ app: { version: "2.6.7" }, options: { allowUntestedHost: false } } as never, manifest);
    expect(exact).toMatchObject({ version: "2.6.7", range: "2.6.7", tested: false });
    expect(exact.note).toContain("has not been recorded as tested yet");
    for (const version of ["2.6.4", "2.5.1", "2.6.6", "2.7.0"]) {
      const status = assertHost({ app: { version }, options: { allowUntestedHost: true } } as never, manifest);
      expect(status.tested, version).toBe(false);
      expect(status.note, version).toContain(`OpenCode ${version} is untested with bigquery`);
      expect(status.note, version).toContain("supported target 2.6.7");
    }
    const partial = { app: { version: "2.6.7" }, tool: { transform() {} } };
    expect(() => assertHost(partial as never, manifest)).toThrow(/UNAVAILABLE: bigquery needs .*ctx\.agent\.list/);
  });

  test("keeps all 38 methods, 6 sources, 8 actions and 2 skills with the reviewed v2 metadata", () => {
    expect(Object.keys(manifest.methods)).toHaveLength(38);
    expect(manifest.methods["accounts_add"]).toMatchObject({ class: "admin", effect: "ask", accounts: "none" });
    expect(manifest.methods["accounts_remove"]).toMatchObject({ class: "admin", effect: "ask", accounts: "none" });
    expect(manifest.sources.map((source) => source.id)).toEqual(["bigquery.jobs", "bigquery.datasets", "bigquery.tables", "bigquery.routines", "bigquery.saved", "bigquery.query"]);
    for (const id of ["bigquery.datasets", "bigquery.tables", "bigquery.routines"]) {
      const source = manifest.sources.find((entry) => entry.id === id);
      expect(source).toMatchObject({ kind: "snapshot", output: "list", private: true, category: "work", cost: { class: "free" } });
      expect(source?.dailyLimit).toBeUndefined();
    }
    expect(manifest.sources.find((source) => source.id === "bigquery.jobs")?.dailyLimit).toBeUndefined();
    expect(manifest.sources.find((source) => source.id === "bigquery.saved")?.dailyLimit).toEqual({ limit: 16, unit: "gib" });
    expect(manifest.sources.find((source) => source.id === "bigquery.query")?.dailyLimit).toEqual({ limit: 16, unit: "gib" });
    expect(manifest.actions.map((action) => action.id)).toEqual([
      "bigquery.write",
      "bigquery.export",
      "bigquery.share",
      "bigquery.delete",
      "bigquery.admin",
      "bigquery.cancel",
      "bigquery.save",
      "bigquery.revoke",
    ]);
    expect(manifest.actions.every((action) => action.title.length > 0 && action.description.length > 0 && action.reversible === false && action.effects.length > 0)).toBe(true);
    expect(manifest.actions.some((action) => action.undo !== undefined)).toBe(false);
    expect(manifest.methods["run_query"]).toMatchObject({ class: "read", effect: "ask", commits: "plan_query" });
    for (const name of ["write", "export", "share", "delete", "admin", "cancel", "run_query"]) {
      expect(manifest.methods[name]?.effect, name).toBe("ask");
    }
    expect(manifest.sources.find((source) => source.id === "bigquery.query")?.scope?.keys).toMatchObject([
      { key: "sql", kind: "opaque" },
      { key: "project", kind: "scalar" },
      { key: "location", kind: "scalar" },
    ]);
    expect(manifest.sources.find((source) => source.id === "bigquery.saved" && source.kind === "snapshot")?.params).toMatchObject({
      name: { type: "string", minLength: 1, maxLength: 64, required: true, binding: { kind: "authority", capability: "bigquery.saved.name" } },
    });
    expect(manifest.actions.some((action) => action.preview === "plan_query" || action.commit === "run_query")).toBe(false);
    expect(manifest.events).toEqual({ changed: {} });
    const properties = (manifest.options as { readonly properties?: Record<string, { readonly default?: unknown; readonly description?: unknown }> }).properties ?? {};
    expect(properties["allowUntestedHost"]?.default).toBe(false);
    expect(String(properties["allowUntestedHost"]?.description)).toMatch(/has no effect/);
  });

  test("every tool description is single-line and bounded, and the namespace summary is within 400 characters", () => {
    const h = harness();
    expect(h.manifest.plugin.summary.length).toBeGreaterThan(0);
    expect(h.manifest.plugin.summary.length).toBeLessThanOrEqual(400);
    expect(h.manifest.plugin.summary).not.toMatch(/[\r\n]/);
    for (const [name, handler] of Object.entries(h.handlers)) {
      expect(handler.description.trim().length, name).toBeGreaterThan(0);
      expect(handler.description.length, name).toBeLessThanOrEqual(300);
      expect(handler.description, name).not.toMatch(/[\r\n]/);
    }
    for (const action of h.manifest.actions) {
      expect(action.description.trim(), action.id).not.toBe("");
      expect(action.description.length, action.id).toBeLessThanOrEqual(300);
      expect(action.description, action.id).not.toMatch(/[\r\n]/);
    }
  });
});
