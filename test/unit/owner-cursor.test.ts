import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor";
import { describe, expect, test } from "vitest";
import { signInMetadata } from "../../src/auth/credential.js";
import { attachAuthHost, createAuthPort, hasPersistedSignIn, integrationMethod, revokeAliasAuth } from "../../src/auth/index.js";
import { authState, recordPendingSignInKey } from "../../src/auth/state.js";
import { BigQueryError } from "../../src/domain/errors.js";
import { createHandlers } from "../../src/handlers/index.js";
import { version } from "../../src/manifest.js";
import { loadOptions } from "../../src/options.js";
import { bindingOf, decodeState } from "../../src/sources/cursor.js";
import { assertPlanOwner, currentMailtoOwnerId, mailtoOwner, ownerHash } from "../../src/sources/owner.js";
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
      expect(levelCalls).toBe(0);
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

  test("currentMailtoOwnerId ignores unverified identity and rethrows CANCELLED", async () => {
    const h = harness();
    h.auth.identity = async () => ({ email: "alice@example.test", verified: false }) as never;
    expect(await currentMailtoOwnerId(h.ports.auth, "work", new AbortController().signal)).toBeUndefined();

    h.auth.identity = async () => {
      throw new BigQueryError("CANCELLED", "cancelled", "Retry.");
    };
    await expect(currentMailtoOwnerId(h.ports.auth, "work", new AbortController().signal)).rejects.toMatchObject({ code: "CANCELLED" });
  });

  test("revokeAliasAuth marks the revoked credential keyId so identity and status agree even if host retains it", async () => {
    const options = loadOptions({ accounts: { work: { mode: "interactive" } } });
    const credential = {
      type: "oauth",
      metadata: signInMetadata({
        record: {
          version: 1,
          level: "read",
          acknowledged: false,
          binding: "bound",
          keyId: "key-revoked-1",
          email: "alice@example.test",
          signedInAt: "2026-12-27T00:00:00.000Z",
        },
        client: { source: "plugin", client: { clientId: "123.apps.googleusercontent.com" } },
        scopes: ["https://www.googleapis.com/auth/bigquery"],
      }),
    };
    const fakeAuthContext = {
      integration: {
        connection: {
          active: async () => ({ id: "conn-1", type: "credential" }),
          resolve: async () => credential,
          status: async () => undefined,
        },
      },
    };
    const detach = attachAuthHost(
      options,
      {
        active: () => fakeAuthContext.integration.connection.active(),
        resolve: () => fakeAuthContext.integration.connection.resolve(),
      },
      "/tmp/bigquery-revoke-state",
    );
    try {
      const auth = createAuthPort({ options, fetch: globalThis.fetch, stateDir: "/tmp/bigquery-revoke-state" });
      expect(await auth.identity("work", new AbortController().signal)).toEqual({ email: "alice@example.test", verified: true });

      await revokeAliasAuth(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work");
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      await expect(auth.token("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      await expect(auth.level("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      expect(await auth.binding?.("work", new AbortController().signal)).toBeUndefined();

      // A new sign-in with a fresh keyId is immediately accepted once persisted.
      const freshCredential = {
        ...credential,
        metadata: signInMetadata({
          record: {
            version: 1,
            level: "read",
            acknowledged: false,
            binding: "bound",
            keyId: "key-fresh-2",
            email: "alice@example.test",
            signedInAt: "2026-12-27T01:00:00.000Z",
          },
          client: { source: "plugin", client: { clientId: "123.apps.googleusercontent.com" } },
          scopes: ["https://www.googleapis.com/auth/bigquery"],
        }),
      };
      fakeAuthContext.integration.connection.resolve = async () => freshCredential;
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-2")).toBe(true);
      expect(await auth.identity("work", new AbortController().signal)).toEqual({ email: "alice@example.test", verified: true });

      // If resolve() fails transiently during revoke, conn:<id> blocks the credential even after resolve() recovers,
      // until a fresh keyId is confirmed persisted.
      fakeAuthContext.integration.connection.resolve = async () => {
        throw new Error("transient");
      };
      await revokeAliasAuth(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work");
      fakeAuthContext.integration.connection.resolve = async () => freshCredential;
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

      const newerCredential = {
        ...credential,
        metadata: signInMetadata({
          record: {
            version: 1,
            level: "read",
            acknowledged: false,
            binding: "bound",
            keyId: "key-fresh-3",
            email: "alice@example.test",
            signedInAt: "2026-12-27T02:00:00.000Z",
          },
          client: { source: "plugin", client: { clientId: "123.apps.googleusercontent.com" } },
          scopes: ["https://www.googleapis.com/auth/bigquery"],
        }),
      };
      fakeAuthContext.integration.connection.resolve = async () => newerCredential;
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-3")).toBe(true);
      expect(await auth.identity("work", new AbortController().signal)).toEqual({ email: "alice@example.test", verified: true });

      // Direct integrationMethod.revoke() also marks the active keyId revoked and notifies onRevoked.
      const revokedEvents: string[] = [];
      const method = integrationMethod({
        options,
        alias: "work",
        settings: { mode: "interactive" },
        host: {
          active: () => fakeAuthContext.integration.connection.active(),
          resolve: () => fakeAuthContext.integration.connection.resolve(),
        },
        fetch: globalThis.fetch,
        now: Date.now,
        stateDir: "/tmp/bigquery-revoke-state",
        onRevoked: (revokedAlias) => {
          revokedEvents.push(revokedAlias);
        },
      });
      await (method.revoke as () => Promise<void>)();
      expect(revokedEvents).toEqual(["work"]);
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

      // Direct integrationMethod.revoke() keeps the conn:<id> fallback when host.resolve() fails transiently.
      const fourthCredential = {
        ...credential,
        metadata: signInMetadata({
          record: {
            version: 1,
            level: "read",
            acknowledged: false,
            binding: "bound",
            keyId: "key-fresh-4",
            email: "alice@example.test",
            signedInAt: "2026-12-27T03:00:00.000Z",
          },
          client: { source: "plugin", client: { clientId: "123.apps.googleusercontent.com" } },
          scopes: ["https://www.googleapis.com/auth/bigquery"],
        }),
      };
      fakeAuthContext.integration.connection.resolve = async () => {
        throw new Error("transient resolve failure");
      };
      await (method.revoke as () => Promise<void>)();
      fakeAuthContext.integration.connection.resolve = async () => fourthCredential;
      // Stale persistence poll (isCurrent returning false) must not clear the fresh conn:<id> marker.
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-4", () => false)).toBe(false);
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

      // An in-flight hasPersistedSignIn poll must refuse to confirm when revoke() starts while active() is suspended,
      // even if isCurrent() still returns true because onRevoked has not run yet.
      let releasePollActive!: () => void;
      const origPollActive = fakeAuthContext.integration.connection.active;
      let firstPoll = true;
      fakeAuthContext.integration.connection.active = async () => {
        if (firstPoll) {
          firstPoll = false;
          await new Promise<void>((resolve) => {
            releasePollActive = resolve;
          });
        }
        return { id: "conn-1", type: "oauth" };
      };
      const pollPromise = hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-4", () => true);
      const origResolve = fakeAuthContext.integration.connection.resolve;
      fakeAuthContext.integration.connection.resolve = async () => {
        throw new Error("transient resolve failure");
      };
      const revokePromise = (method.revoke as () => Promise<void>)();
      releasePollActive();
      expect(await pollPromise).toBe(false);
      await revokePromise;
      fakeAuthContext.integration.connection.active = origPollActive;
      fakeAuthContext.integration.connection.resolve = origResolve;
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

      // Direct host refresh() must also refuse under conn:<id>, both when host.active() matches and when it returns undefined.
      const refresh = method.refresh as (cred: typeof fourthCredential) => Promise<typeof fourthCredential>;
      await expect(refresh(fourthCredential)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      const origActive = fakeAuthContext.integration.connection.active;
      fakeAuthContext.integration.connection.active = async () => undefined as never;
      await expect(refresh(fourthCredential)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      fakeAuthContext.integration.connection.active = origActive;

      // A freshly completed sign-in keyId recorded as pending clears conn:<id> even after the polling window.
      recordPendingSignInKey(authState(options, "/tmp/bigquery-revoke-state"), "work", "key-fresh-4");
      expect(await auth.identity("work", new AbortController().signal)).toEqual({ email: "alice@example.test", verified: true });
    } finally {
      detach();
    }
  });

  test("assertPlanOwner propagates AUTH_REQUIRED instead of masking it as ACCOUNT_MISMATCH", async () => {
    const h = harness();
    h.auth.identity = async () => {
      throw new BigQueryError("AUTH_REQUIRED", "not signed in", "Sign in.");
    };
    await expect(assertPlanOwner(h.ports.auth, "work", "mailto:alice@example.test", new AbortController().signal)).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });
});
