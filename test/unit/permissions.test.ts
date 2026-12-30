// Contract v0.8.3 permissions: access all is allow-by-default, ask-changes forces a fresh ask on mutating methods,
// read-only refuses them before any work, and a user ask or deny rule always applies through the permission gate.
import { describe, expect, test } from "vitest";
import { PROJECT } from "../support/google.js";
import { pluginHost, TOKEN_ENV } from "../support/plugin-host.js";

const options = (access: "all" | "ask-changes" | "read-only") => ({
  access,
  accounts: { work: { mode: "token", tokenEnv: TOKEN_ENV, billingProject: PROJECT } },
});

const jobRequests = (requests: readonly { method: string; url: string; body?: unknown }[]) =>
  requests.filter((request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true);



describe("permissions", () => {
  test("access all allows every method by default while every call still passes the permission gate", async () => {
    const host = await pluginHost({ options: options("all") });
    try {
      const listed = (await host.call("list", { project: PROJECT })) as { items: unknown[] };
      expect(listed.items.length).toBeGreaterThan(0);
      const plan = (await host.call("plan_revoke", {})) as { planId: string };
      const committed = (await host.call("revoke", { planId: plan.planId })) as { output: { revoked: boolean } };
      expect(committed.output.revoked).toBe(true);
      for (const action of ["bigquery.list", "bigquery.plan_revoke", "bigquery.revoke"]) {
        const recorded = host.asserts.find((entry) => entry.action === action);
        expect(recorded, action).toBeDefined();
        expect(recorded?.metadata?.["required"], action).not.toBe(true);
      }
      expect(jobRequests(host.google.requests)).toHaveLength(0);
    } finally {
      await host.close();
    }
  });

  test("ask-changes forces a required ask on mutating methods only", async () => {
    const host = await pluginHost({ options: options("ask-changes") });
    try {
      await host.call("list", { project: PROJECT });
      const plan = (await host.call("plan_revoke", {})) as { planId: string };
      const committed = (await host.call("revoke", { planId: plan.planId })) as { output: { revoked: boolean } };
      expect(committed.output.revoked).toBe(true);
      expect(host.asserts.find((entry) => entry.action === "bigquery.list")?.metadata?.["required"]).not.toBe(true);
      expect(host.asserts.find((entry) => entry.action === "bigquery.plan_revoke")?.metadata?.["required"]).not.toBe(true);
      const revoke = host.asserts.find((entry) => entry.action === "bigquery.revoke");
      expect(revoke?.metadata).toMatchObject({ required: true });
      expect(revoke?.save).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  test("read-only refuses a mutating commit before the provider is called", async () => {
    const host = await pluginHost({ options: options("read-only") });
    try {
      await host.call("list", { project: PROJECT });
      const plan = (await host.call("plan_revoke", {})) as { planId: string };
      const before = host.google.requests.length;
      await expect(host.call("revoke", { planId: plan.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(host.google.requests).toHaveLength(before);
      expect(jobRequests(host.google.requests)).toHaveLength(0);
    } finally {
      await host.close();
    }
  });

  test("a user ask or deny rule always applies, even under access all", async () => {
    const host = await pluginHost({
      options: options("all"),
      assert(input) {
        if (input.action === "bigquery.revoke") throw new Error("denied by the person");
      },
    });
    try {
      const plan = (await host.call("plan_revoke", {})) as { planId: string };
      const before = host.google.requests.length;
      await expect(host.call("revoke", { planId: plan.planId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(host.google.requests).toHaveLength(before);
      expect(host.asserts.some((entry) => entry.action === "bigquery.revoke")).toBe(true);
    } finally {
      await host.close();
    }
  });
});
