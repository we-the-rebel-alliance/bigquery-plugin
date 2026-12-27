import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor";
import { describe, expect, test } from "vitest";
import { createHandlers } from "../../src/handlers/index.js";
import { version } from "../../src/manifest.js";
import { bindingOf, decodeState } from "../../src/sources/cursor.js";
import { mailtoOwner, ownerHash } from "../../src/sources/owner.js";
import { harness, testCall } from "../support/harness.js";

function withOwners(emails: Record<string, string>) {
  const h = harness();
  const map = new Map(Object.entries(emails));
  const orig = h.auth.identity.bind(h.auth);
  h.auth.identity = async (alias: string) => {
    const email = map.get(alias);
    if (email !== undefined) return { email, verified: true } as never;
    return orig(alias);
  };
  return { h, map };
}

describe("owner identity, cursor binding and plan/commit swap refusal", () => {
  test("validates and normalises mailto owner emails strictly", () => {
    expect(mailtoOwner("  Alice@Example.TEST ")).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" });
    expect(mailtoOwner(undefined)).toBeUndefined();
    expect(mailtoOwner("")).toBeUndefined();
    expect(mailtoOwner("@")).toBeUndefined();
    expect(mailtoOwner("foo@")).toBeUndefined();
    expect(mailtoOwner("@bar")).toBeUndefined();
    expect(mailtoOwner("a@b@c.test")).toBeUndefined();
    expect(mailtoOwner("alice bob@example.test")).toBeUndefined();
    expect(mailtoOwner("alice\u0000@example.test")).toBeUndefined();
    expect(mailtoOwner("alice\u0085@example.test")).toBeUndefined();
    expect(mailtoOwner("alice@.example.test")).toBeUndefined();
    expect(mailtoOwner("alice@example.test.")).toBeUndefined();
    expect(mailtoOwner("alice@example..test")).toBeUndefined();
    expect(mailtoOwner(`${"a".repeat(195)}@example.test`)).toBeUndefined();
  });

  test("binds bigquery.jobs cursor with owner hash o and refuses owner swaps and legacy unbound cursors", async () => {
    const { h, map } = withOwners({ work: "Alice@Example.Test", personal: "Bob@Example.Test" });
    const first = (await h.handlers.events_list!.run({ source: "jobs" }, testCall("work"))) as {
      owner: { id: string; label: string };
      cursor: string;
    };
    expect(first.owner).toEqual({ id: "mailto:alice@example.test", label: "alice@example.test" });
    const decoded = decodeState(bindingOf("work", undefined), first.cursor);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.state.o).toBe(ownerHash("mailto:alice@example.test"));
    }

    // Owner swap on the same alias is refused before any listing read.
    map.set("work", "carol@example.test");
    await expect(h.handlers.events_list!.run({ source: "jobs", cursor: first.cursor }, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "CURSOR_INVALID" },
    });

    // Legacy cursor without o is also refused when current owner is mailto:.
    const legacy = encodeBoundCursor(bindingOf("work", undefined), { e: 1_795_165_080_000, f: 1_795_165_080_000 });
    await expect(h.handlers.events_list!.run({ source: "jobs", cursor: legacy }, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "CURSOR_INVALID" },
    });
  });

  test("records ownerId on write, cancel, save and revoke plans and refuses owner swaps with ACCOUNT_MISMATCH", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bigquery-owner-plans-"));
    try {
      const h = harness({ resultsDir: tempDir, allowedRoots: [tempDir] });
      const owners = new Map<string, string>([["work", "alice@example.test"]]);
      h.auth.identity = async () => ({ email: owners.get("work"), verified: true }) as never;
      const handlers = createHandlers({
        manifest: h.manifest,
        ports: h.ports,
        options: h.options,
        version,
        hostVersion: "2.6.7",
        accountProblems: [],
        revokeAccount: async () => undefined,
      });

      const writePlan = (await handlers.plan_write!.run(
        { sql: "CREATE TABLE `alpha-analytics.sales.orders_copy` (order_id INT64)" },
        testCall("work"),
      )) as { change: { ownerId?: string } };
      expect(writePlan.change.ownerId).toBe("mailto:alice@example.test");

      const queryPlan = (await handlers.plan_query!.run(
        { sql: "SELECT order_id FROM `alpha-analytics.sales.restricted_orders`" },
        testCall("work"),
      )) as { query: { ownerId?: string } };
      expect(queryPlan.query.ownerId).toBe("mailto:alice@example.test");

      const cancelPlan = (await handlers.plan_cancel!.run(
        { jobId: "oc_00000000-0000-4000-8000-000000000001" },
        testCall("work"),
      )) as { cancel: { ownerId?: string } };
      expect(cancelPlan.cancel.ownerId).toBe("mailto:alice@example.test");

      const savePlan = (await handlers.plan_save!.run(
        { jobId: "oc_00000000-0000-4000-8000-000000000001", path: join(tempDir, "out.jsonl"), format: "jsonl" },
        testCall("work"),
      )) as { save: { ownerId?: string } };
      expect(savePlan.save.ownerId).toBe("mailto:alice@example.test");

      const revokePlan = (await handlers.plan_revoke!.run({}, testCall("work"))) as { ownerId?: string };
      expect(revokePlan.ownerId).toBe("mailto:alice@example.test");

      // Swap owner: every commit refuses with ACCOUNT_MISMATCH before any auth.level() or Google HTTP call.
      owners.set("work", "carol@example.test");
      let levelCalls = 0;
      const origLevel = h.auth.level.bind(h.auth);
      h.auth.level = async (alias: string) => {
        levelCalls += 1;
        return origLevel(alias);
      };
      const beforeSwapRequests = h.google.requests.length;
      await expect(handlers.write!.run({ planId: "p1" }, testCall("work", { plan: writePlan }))).rejects.toMatchObject({
        refusal: { code: "ACCOUNT_MISMATCH" },
      });
      expect(levelCalls).toBe(0);
      await expect(handlers.run_query!.run({ planId: "pq1" }, testCall("work", { plan: queryPlan }))).rejects.toMatchObject({
        refusal: { code: "ACCOUNT_MISMATCH" },
      });
      await expect(handlers.cancel!.run({ planId: "p2" }, testCall("work", { plan: cancelPlan }))).rejects.toMatchObject({
        refusal: { code: "ACCOUNT_MISMATCH" },
      });
      await expect(handlers.save!.run({ planId: "p3" }, testCall("work", { plan: savePlan }))).rejects.toMatchObject({
        refusal: { code: "ACCOUNT_MISMATCH" },
      });
      await expect(handlers.revoke!.run({ planId: "p4" }, testCall("work", { plan: revokePlan }))).rejects.toMatchObject({
        refusal: { code: "ACCOUNT_MISMATCH" },
      });
      expect(h.google.requests).toHaveLength(beforeSwapRequests);

      // Invalid stored ownerId on revoke is rejected with PLAN_INVALID.
      for (const badOwnerId of ["not-a-mailto", "mailto:", "mailto:not-an-email", "mailto:Alice@Example.test"]) {
        await expect(
          handlers.revoke!.run({ planId: "p5" }, testCall("work", { plan: { ...revokePlan, ownerId: badOwnerId } })),
        ).rejects.toMatchObject({
          refusal: { code: "PLAN_INVALID" },
        });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
