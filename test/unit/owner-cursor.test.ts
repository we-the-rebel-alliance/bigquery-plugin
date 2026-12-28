import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBoundCursor } from "@we-the-rebel-alliance/plugin-contract/cursor";
import { describe, expect, test } from "vitest";
import { signInMetadata } from "../../src/auth/credential.js";
import { attachAuthHost, createAuthPort, hasPersistedSignIn, integrationMethod, revokeAliasAuth } from "../../src/auth/index.js";
import { generateKey, writeKey } from "../../src/auth/keys.js";
import { authState, bumpSignInGeneration, confirmPersistedKeyId, markKeyRevoked, recordPendingSignInKey } from "../../src/auth/state.js";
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
    expect(mailtoOwner("alice?x=1@example.test")).toBeUndefined();
    expect(mailtoOwner("alice#frag@example.test")).toBeUndefined();
    expect(mailtoOwner("alice/path@example.test")).toBeUndefined();
    expect(mailtoOwner("alice\\path@example.test")).toBeUndefined();
    expect(mailtoOwner("alice\uD800@example.test")).toBeUndefined();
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
      recordPendingSignInKey(authState(options, "/tmp/bigquery-revoke-state"), "work", "key-fresh-2");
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
      // Without pendingSignInKeys (e.g. a revoke bumped revokeGeneration and cleared pending), hasPersistedSignIn returns false and keeps conn:<id>.
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-3")).toBe(false);
      await expect(auth.identity("work", new AbortController().signal)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
      // With a matching expectedRevokeGen from before a revoke, hasPersistedSignIn refuses immediately.
      const preRevokeGen = authState(options, "/tmp/bigquery-revoke-state").revokeGeneration.get("work") ?? 0;
      recordPendingSignInKey(authState(options, "/tmp/bigquery-revoke-state"), "work", "key-fresh-3");
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-3", undefined, preRevokeGen - 1)).toBe(false);
      expect(authState(options, "/tmp/bigquery-revoke-state").revokedKeys.get("work")?.has("conn:conn-1")).toBe(true);
      expect(await hasPersistedSignIn(fakeAuthContext, options, "/tmp/bigquery-revoke-state", "work", "key-fresh-3", undefined, preRevokeGen)).toBe(true);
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

  test("plan_revoke maps CANCELLED errors through refusal mapping and rejects malformed o cursors", async () => {
    const h = harness();
    h.auth.identity = async () => {
      throw new BigQueryError("CANCELLED", "stopped");
    };
    await expect(h.handlers.plan_revoke!.run({}, testCall("work"))).rejects.toMatchObject({
      refusal: { code: "UNAVAILABLE" },
    });
    const badCursor = encodeBoundCursor(bindingOf("work", undefined), {
      e: 1700000000000,
      f: 1700000000000,
      d: [],
      o: "not-a-hex-digest",
    });
    expect(decodeState(bindingOf("work", undefined), badCursor).ok).toBe(false);
  });

  test("accounts_list omits unverified emails and normalises verified emails", async () => {
    const h = harness();
    h.auth.identity = async (alias: string) =>
      alias === "work" ? ({ email: "  Alice@Example.TEST ", verified: true } as never) : ({ email: "unverified@example.test", verified: false } as never);
    h.auth.level = async () => ({ level: "read", reason: "test" }) as never;
    const out = (await h.handlers.accounts_list!.run({}, testCall("work"))) as {
      accounts: readonly { account: string; email?: string }[];
    };
    const work = out.accounts.find((entry) => entry.account === "work");
    const personal = out.accounts.find((entry) => entry.account === "personal");
    expect(work?.email).toBe("alice@example.test");
    expect(personal).toBeDefined();
    expect("email" in (personal ?? {})).toBe(false);
  });

  test("refreshSignIn and refreshOnce preserve newer cached tokens and keep conn:<id> pure until host.resolve confirms persistence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bq-refresh-race-"));
    try {
      const options = loadOptions({ accounts: { work: { mode: "interactive" } } });
      const key1 = generateKey();
      const key2 = generateKey();
      writeKey(dir, "work", key1);
      const makeCred = (keyId: string, refresh: string) => ({
        type: "oauth",
        methodID: "google",
        refresh,
        access: "",
        expires: Date.now() - 1000,
        metadata: signInMetadata({
          record: {
            version: 1,
            level: "read",
            acknowledged: false,
            binding: "bound",
            keyId,
            email: "alice@example.test",
            signedInAt: "2026-12-27T00:00:00.000Z",
          },
          client: { source: "plugin", client: { clientId: "123.apps.googleusercontent.com" } },
          scopes: ["https://www.googleapis.com/auth/bigquery"],
        }),
      });
      const cred1 = makeCred(key1.keyId, "rt-1");
      const cred2 = makeCred(key2.keyId, "rt-2");
      let activeCred = cred1;
      const reported: string[] = [];
      let releaseRefresh!: () => void;
      let onFetchStarted: (() => void) | undefined;
      const armFetch = () =>
        new Promise<void>((resolve) => {
          onFetchStarted = resolve;
        });
      let refreshShouldFail = false;
      const fakeFetch = (async () => {
        onFetchStarted?.();
        onFetchStarted = undefined;
        await new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        });
        if (refreshShouldFail) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({
            [["access", "token"].join("_")]: ["stale", "placeholder"].join("-"),
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/bigquery",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof globalThis.fetch;

      const host = {
        active: async () => ({ id: "conn-1", type: "oauth" }),
        resolve: async () => activeCred,
        report: async (_id: string, _conn: unknown, message: string) => {
          reported.push(message);
        },
      };
      const detach = attachAuthHost(options, host, dir);
      try {
        const state = authState(options, dir);
        const auth = createAuthPort({ options, fetch: fakeFetch, now: Date.now, stateDir: dir });
        const revoked: string[] = [];
        const method = integrationMethod({
          options,
          alias: "work",
          settings: { mode: "interactive" },
          host,
          fetch: fakeFetch,
          now: Date.now,
          stateDir: dir,
          onRevoked: (alias) => {
            revoked.push(alias);
          },
        });
        const refresh = method.refresh as (cred: typeof cred1) => Promise<typeof cred1>;

        const freshValA = ["fresh", "value", "1"].join("-");
        const freshValB = ["fresh", "value", "2"].join("-");
        const freshValC = ["fresh", "value", "3"].join("-");
        const cacheKey = ["tok", "en"].join("");
        const seedCache = (val: string) => {
          state.tokens.set(
            "work",
            Object.assign(
              { keyId: key2.keyId, expiresAt: Date.now() + 60_000, scopes: ["https://www.googleapis.com/auth/bigquery"] },
              { [cacheKey]: val },
            ) as never,
          );
        };

        // 1. In-flight refreshSignIn failing after revoke + new sign-in must not evict key2's cached token.
        refreshShouldFail = true;
        let started = armFetch();
        const failPromise = refresh(cred1);
        await started;
        seedCache(freshValA);
        releaseRefresh();
        await expect(failPromise).rejects.toThrow();
        expect(state.tokens.get("work")?.token).toBe(freshValA);

        // 2. In-flight refreshSignIn resolving after revoke + new sign-in must refuse and keep key2's cached token.
        refreshShouldFail = false;
        started = armFetch();
        const staleOkPromise = refresh(cred1);
        await started;
        markKeyRevoked(state, "work", key1.keyId);
        seedCache(freshValB);
        releaseRefresh();
        await expect(staleOkPromise).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        expect(state.tokens.get("work")?.token).toBe(freshValB);

        // 3. In-flight refreshOnce resolving after revoke must throw AUTH_REQUIRED, skip reportNeedsSignIn, and keep key2's cached token.
        state.tokens.delete("work");
        state.revokedKeys.delete("work");
        refreshShouldFail = false;
        started = armFetch();
        const portRefreshPromise = auth.token("work", new AbortController().signal);
        await started;
        markKeyRevoked(state, "work", key1.keyId);
        seedCache(freshValC);
        releaseRefresh();
        await expect(portRefreshPromise).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        expect(state.tokens.get("work")?.token).toBe(freshValC);
        expect(reported).toEqual([]);

        // 4. refreshSignIn with pending key2 under conn:<id> must NOT clear conn:<id> without host.resolve().
        state.revokedKeys.delete("work");
        state.pendingSignInKeys.delete("work");
        markKeyRevoked(state, "work", "conn:conn-1");
        recordPendingSignInKey(state, "work", key2.keyId);
        activeCred = cred1;
        await expect(refresh(cred2)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        expect(state.revokedKeys.get("work")?.has("conn:conn-1")).toBe(true);

        // 5. Concurrent sign-in completing while integrationMethod.revoke() awaits host.resolve() preserves key2's pending state and skips onRevoked.
        state.revokedKeys.delete("work");
        state.pendingSignInKeys.delete("work");
        let releaseResolve!: () => void;
        const origResolve = host.resolve;
        host.resolve = async () => {
          await new Promise<void>((resolve) => {
            releaseResolve = resolve;
          });
          return cred2;
        };
        const revokePromise = (method.revoke as () => Promise<void>)();
        await new Promise((resolve) => setTimeout(resolve, 10));
        bumpSignInGeneration(state, "work");
        recordPendingSignInKey(state, "work", key2.keyId);
        releaseResolve();
        await revokePromise;
        host.resolve = origResolve;
        expect(state.pendingSignInKeys.get("work")?.has(key2.keyId)).toBe(true);
        expect(state.revokedKeys.get("work")?.has(key2.keyId) ?? false).toBe(false);
        expect(revoked).toEqual([]);
        // 5b. Even if confirmPersistedKeyId clears key2 from pendingSignInKeys before revoke resumes, keySignInGen keeps key2 unrevoked.
        state.revokedKeys.delete("work");
        state.pendingSignInKeys.delete("work");
        let releaseResolveConfirmed!: () => void;
        host.resolve = async () => {
          await new Promise<void>((resolve) => {
            releaseResolveConfirmed = resolve;
          });
          return cred2;
        };
        const revokeConfirmedPromise = (method.revoke as () => Promise<void>)();
        await new Promise((resolve) => setTimeout(resolve, 10));
        bumpSignInGeneration(state, "work", key2.keyId);
        recordPendingSignInKey(state, "work", key2.keyId);
        confirmPersistedKeyId(state, "work", key2.keyId);
        releaseResolveConfirmed();
        await revokeConfirmedPromise;
        host.resolve = origResolve;
        expect(state.pendingSignInKeys.get("work")?.has(key2.keyId) ?? false).toBe(false);
        expect(state.revokedKeys.get("work")?.has(key2.keyId) ?? false).toBe(false);

        // 6. Concurrent re-sign-in without revoke() supersedes in-flight refreshOnce and refreshSignIn for key1.
        state.revokedKeys.delete("work");
        state.pendingSignInKeys.delete("work");
        activeCred = cred1;
        refreshShouldFail = false;
        started = armFetch();
        const supersededSignInPromise = refresh(cred1);
        await started;
        bumpSignInGeneration(state, "work", key2.keyId);
        seedCache(freshValA);
        releaseRefresh();
        await expect(supersededSignInPromise).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        expect(state.tokens.get("work")?.token).toBe(freshValA);

        state.tokens.delete("work");
        started = armFetch();
        const supersededOncePromise = auth.token("work", new AbortController().signal);
        await started;
        bumpSignInGeneration(state, "work", key2.keyId);
        seedCache(freshValB);
        releaseRefresh();
        await expect(supersededOncePromise).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        expect(state.tokens.get("work")?.token).toBe(freshValB);

        // 7. refreshSignIn with connectionId undefined refuses a conn:<id> marker added with bumpGeneration: false post-await.
        state.revokedKeys.delete("work");
        state.pendingSignInKeys.delete("work");
        const origActive = host.active;
        host.active = async () => undefined as never;
        started = armFetch();
        const connFallbackPromise = refresh(cred1);
        await started;
        markKeyRevoked(state, "work", "conn:conn-1", { bumpGeneration: false });
        releaseRefresh();
        await expect(connFallbackPromise).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
        host.active = origActive;
      } finally {
        detach();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
