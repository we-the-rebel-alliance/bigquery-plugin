import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createAuthPort } from "../../src/auth/index.js";
import { createHandlers } from "../../src/handlers/index.js";
import { manifest, version } from "../../src/manifest.js";
import { loadOptions } from "../../src/options.js";
import { createProvider } from "../../src/provider/index.js";
import { harness, testCall } from "../support/harness.js";
import { testClock } from "../support/time.js";

interface AccountEvent {
  readonly type: string;
  readonly source: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** The account events status wrote to the plugin's data directory, in order. */
function accountEvents(): AccountEvent[] {
  const path = join(process.env.XDG_DATA_HOME!, "opencode", "plugin-data", "bigquery", "events.jsonl");
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AccountEvent);
}

describe("status", () => {
  test("writes one account event per state change, with the package version", async () => {
    const h = harness();
    await h.handlers.status!.run({}, testCall("default"));
    h.auth.signedIn.delete("work");
    await h.handlers.status!.run({}, testCall("default"));
    await h.handlers.status!.run({}, testCall("default"));

    const written = accountEvents();
    expect(written.map((event) => [event.type, event.data["account"]])).toEqual([
      ["account.signed_in@1", "work"],
      ["account.signed_in@1", "personal"],
      ["account.signed_out@1", "work"],
    ]);
    expect(written.every((event) => event.source === `plugin://bigquery/${version}`)).toBe(true);
  });

  test("accounts_list, explicit accounts mode on execution methods, and per-alias revoke stay isolated", async () => {
    const h = harness();
    h.auth.signedIn.delete("personal");
    const listed = await h.handlers.accounts_list!.run({}, testCall("work"));
    expect(listed).toEqual({
      accounts: [{ account: "work", mode: "interactive", level: "write", active: true }],
      trust: "untrusted",
    });

    for (const method of ["run_query", "write", "export", "share", "delete", "admin", "cancel", "save"] as const) {
      expect(h.manifest.methods[method]?.accounts).toBe("optional");
    }

    const revoked: string[] = [];
    const handlers = createHandlers({
      manifest: h.manifest,
      ports: h.ports,
      options: h.options,
      version,
      hostVersion: "2.6.7",
      accountProblems: [],
      revokeAccount: async (alias) => {
        revoked.push(alias);
        h.auth.signedIn.delete(alias);
      },
    });
    h.auth.signedIn.add("personal");
    const preview = await handlers.plan_revoke!.run({}, testCall("work"));
    const committed = await handlers.revoke!.run({ planId: "plan_revoke_1" }, testCall("work", { plan: preview }));
    expect(committed).toEqual({ output: { account: "work", revoked: true }, trust: "untrusted" });
    expect(revoked).toEqual(["work"]);
    expect(h.auth.signedIn.has("work")).toBe(false);
    expect(h.auth.signedIn.has("personal")).toBe(true);
  });

  test("token mode status resolves mailto owner, caches per token hash, invalidates on change, and handles missing/unverified/transient failures", async () => {
    const tokenEnv = "BQ_STATUS_TEST_TOKEN";
    const previous = process.env[tokenEnv];
    let now = Date.parse("2026-12-28T12:00:00.000Z");
    let tokenInfoCalls = 0;
    let respond = (): Response => new Response(JSON.stringify({ email: "ana@example.test", email_verified: "true" }), { status: 200, headers: { "content-type": "application/json" } });
    const fakeFetch: typeof globalThis.fetch = async (url) => {
      if (String(url).includes("/tokeninfo")) {
        tokenInfoCalls += 1;
        return respond();
      }
      throw new Error(`unexpected fetch: ${String(url)}`);
    };
    const makeStatus = () => {
      const options = loadOptions({ accounts: { ci: { mode: "token", tokenEnv, billingProject: "alpha-analytics" } } });
      const auth = createAuthPort({ options, fetch: fakeFetch, now: () => now });
      const ports = createProvider({ options, auth, fetch: fakeFetch, clock: testClock(now) });
      return createHandlers({ manifest, ports, options, version, hostVersion: "2.6.7", accountProblems: [] }).status!;
    };
    const accountOf = (answer: unknown) => ((answer as { accounts: Array<{ alias: string; state: string; owner?: { id: string; label: string } }> }).accounts[0]!);

    try {
      // Unset / empty token returns needs_sign_in without calling tokeninfo.
      delete process.env[tokenEnv];
      const status = makeStatus();
      expect(accountOf(await status.run({}, testCall("default")))).toMatchObject({ alias: "ci", state: "needs_sign_in" });
      expect(tokenInfoCalls).toBe(0);

      process.env[tokenEnv] = "   ";
      expect(accountOf(await status.run({}, testCall("default")))).toMatchObject({ alias: "ci", state: "needs_sign_in" });
      expect(tokenInfoCalls).toBe(0);

      // First call with token set resolves verified mailto owner before any read.
      process.env[tokenEnv] = "token-one";
      const first = accountOf(await status.run({}, testCall("default")));
      expect(first).toMatchObject({ alias: "ci", state: "ready", owner: { id: "mailto:ana@example.test", label: "ana@example.test" } });
      expect(tokenInfoCalls).toBe(1);

      // Repeated poll within TTL hits cache without calling tokeninfo again.
      now += 60_000;
      const second = accountOf(await status.run({}, testCall("default")));
      expect(second).toMatchObject({ alias: "ci", state: "ready", owner: { id: "mailto:ana@example.test", label: "ana@example.test" } });
      expect(tokenInfoCalls).toBe(1);

      // Rotating the token invalidates cache and queries tokeninfo again.
      process.env[tokenEnv] = "token-two";
      respond = () => new Response(JSON.stringify({ email: "bob@example.test", email_verified: true }), { status: 200, headers: { "content-type": "application/json" } });
      const rotated = accountOf(await status.run({}, testCall("default")));
      expect(rotated).toMatchObject({ alias: "ci", state: "ready", owner: { id: "mailto:bob@example.test", label: "bob@example.test" } });
      expect(tokenInfoCalls).toBe(2);

      // A fresh instance (restart) resolves owner immediately without relying on prior state.
      const restarted = makeStatus();
      const afterRestart = accountOf(await restarted.run({}, testCall("default")));
      expect(afterRestart).toMatchObject({ alias: "ci", state: "ready", owner: { id: "mailto:bob@example.test", label: "bob@example.test" } });
      expect(tokenInfoCalls).toBe(3);

      // Unverified response keeps state ready without owner and clears prior owner on new token.
      process.env[tokenEnv] = "token-unverified";
      respond = () => new Response(JSON.stringify({ email: "eve@example.test", email_verified: false }), { status: 200, headers: { "content-type": "application/json" } });
      const unverified = accountOf(await status.run({}, testCall("default")));
      expect(unverified.state).toBe("ready");
      expect(unverified.owner).toBeUndefined();
      expect(tokenInfoCalls).toBe(4);

      // Transient tokeninfo failure keeps state ready without crashing status or caching the failure.
      process.env[tokenEnv] = "token-flaky";
      respond = () => new Response("upstream error", { status: 503 });
      const flaky = accountOf(await status.run({}, testCall("default")));
      expect(flaky.state).toBe("ready");
      expect(flaky.owner).toBeUndefined();
      expect(tokenInfoCalls).toBe(5);

      respond = () => new Response(JSON.stringify({ email: "recovered@example.test", email_verified: true }), { status: 200, headers: { "content-type": "application/json" } });
      const recovered = accountOf(await status.run({}, testCall("default")));
      expect(recovered).toMatchObject({ alias: "ci", state: "ready", owner: { id: "mailto:recovered@example.test", label: "recovered@example.test" } });
      expect(tokenInfoCalls).toBe(6);
    } finally {
      if (previous === undefined) delete process.env[tokenEnv];
      else process.env[tokenEnv] = previous;
    }
  });
});
