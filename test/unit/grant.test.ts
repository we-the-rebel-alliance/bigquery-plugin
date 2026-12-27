// The host-signed action grant, end to end: the plugin's own setup wires the verifier from the host's published key
// and durable storage, and `act` previews and commits a cancel plan through the registered RPC. The invalid cases prove
// the verifier refuses rather than falls back to an ask or an allow.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActHost, act } from "@we-the-rebel-alliance/plugin-contract/act";
import { signGrant } from "@we-the-rebel-alliance/plugin-contract/grant";
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest";
import { afterEach, describe, expect, test } from "vitest";
import { grantStore, METAL_ACTION_KEY } from "../../src/action-grant.js";
import plugin from "../../src/index.js";
import { manifest, packageFile } from "../../src/manifest.js";
import { fakeGoogle } from "../support/google.js";

const JOB = "oc_00000000-0000-4000-8000-000000000001";
const CONSUMER = "consumer:test";
const ACCOUNT = "work";
const TOKEN_ENV = ["BQ", "TOKEN"].join("_");
const TEST_TOKEN = ["test", "token"].join("-");
const OPTIONS = { access: "all", accounts: { work: { mode: "token", tokenEnv: TOKEN_ENV, billingProject: "alpha-analytics" } } };
const installed = { package: packageFile.name, version: packageFile.version, directory: process.cwd(), manifest, hash: manifestHash(manifest) };
const originalFetch = globalThis.fetch;
const originalState = process.env.XDG_STATE_HOME;

interface RpcHandler {
  (raw: unknown, call: unknown): Promise<unknown>;
}

/** The smallest host context `setup` needs, with the RPC handlers it registers. */
function makeContext() {
  const agents = [{ id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] }];
  const handlers: Record<string, RpcHandler> = {};
  const context = {
    app: { name: "opencode", version: "2.6.7" },
    location: { directory: process.cwd() },
    options: OPTIONS,
    agent: {
      async list() {
        return { data: agents };
      },
      async get() {
        return { data: { permissions: agents[0]!.permissions } };
      },
      async transform(callback: (editor: unknown) => void) {
        callback({
          list: () => agents,
          update(id: string, update: (agent: { permissions: unknown[] }) => void) {
            const agent = agents.find((entry) => entry.id === id);
            if (agent !== undefined) update(agent as { permissions: unknown[] });
          },
        });
        return { dispose: async () => undefined };
      },
    },
    tool: {
      async transform(callback: (editor: unknown) => void) {
        callback({ namespace() {}, add() {}, list: () => [], update: () => undefined });
        return { dispose: async () => undefined };
      },
    },
    session: {
      async get() {
        return { agent: "build", permissions: [] };
      },
    },
    permission: {
      async assert() {},
      async hook() {
        return { dispose: async () => undefined };
      },
      async list() {
        return [];
      },
      async reply() {},
    },
    rpc: {
      async register(_definition: unknown, registered: Record<string, RpcHandler>) {
        Object.assign(handlers, registered);
        return { events: { emit: async () => undefined }, dispose: async () => undefined };
      },
    },
    integration: {
      connection: {
        async active() {
          return undefined;
        },
        async resolve() {
          return undefined;
        },
      },
      async transform(callback: (editor: unknown) => void) {
        callback({ update() {}, method: { update() {} } });
        return { dispose: async () => undefined };
      },
    },
    mcp: {
      async transform(callback: (editor: unknown) => void) {
        callback({ set() {} });
        return { dispose: async () => undefined };
      },
    },
    skill: {
      async transform(callback: (editor: unknown) => void) {
        callback({ add() {} });
        return { dispose: async () => undefined };
      },
    },
    storage: {
      async get() {
        return undefined;
      },
      async set() {
        throw new Error("the non-atomic storage must not record a grant receipt");
      },
      async remove() {},
      async scan() {
        return { entries: [] };
      },
    },
  };
  return { context, handlers };
}

const rpcCall = {
  signal: new AbortController().signal,
  error(_type: "failed", message: string, data: { readonly code: string; readonly next: string }) {
    throw Object.assign(new Error(message), { code: data.code, next: data.next });
  },
};

/** A call through the registered RPC handler, as the host makes one. */
async function call(handlers: Record<string, RpcHandler>, method: string, input: Readonly<Record<string, unknown>>, grant?: string, consumer?: string): Promise<unknown> {
  const handler = handlers[method];
  if (handler === undefined) throw new Error(`no RPC method ${method}`);
  return await handler({ sessionID: "s1", input, ...(grant === undefined ? {} : { grant }), ...(consumer === undefined ? {} : { consumer }) }, rpcCall);
}

let cleanup: (() => Promise<void>) | undefined;
let scratch: string | undefined;
afterEach(async () => {
  if (cleanup !== undefined) await cleanup();
  cleanup = undefined;
  globalThis.fetch = originalFetch;
  delete process.env[TOKEN_ENV];
  if (originalState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalState;
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
  delete (globalThis as Record<PropertyKey, unknown>)[METAL_ACTION_KEY];
});

/** One setup, with the host's key published, a private state folder and the fake Google hosts answering. */
async function host(stateHome?: string) {
  const google = fakeGoogle();
  globalThis.fetch = google.fetch;
  process.env[TOKEN_ENV] = TEST_TOKEN;
  scratch = stateHome ?? mkdtempSync(join(tmpdir(), "bigquery-grant-"));
  process.env.XDG_STATE_HOME = scratch;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  (globalThis as Record<PropertyKey, unknown>)[METAL_ACTION_KEY] = {
    kid: "host_test",
    publicKey: publicKey.export({ type: "spki", format: "pem" }),
  };
  const made = makeContext();
  const dispose = (await plugin.setup(made.context as never)) as () => Promise<void>;
  cleanup = dispose;
  const sign = (planId: string, overrides: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return signGrant({
      key: privateKey,
      kid: "host_test",
      audience: installed.package,
      consumer: CONSUMER,
      capability: "bigquery.cancel",
      account: ACCOUNT,
      scope: {},
      act: "bigquery.cancel",
      input: { planId },
      manifest: installed.hash,
      iat: now - 1,
      exp: now + 30,
      jti: randomUUID(),
      cfm: true,
      ...overrides,
    } as never);
  };
  return { handlers: made.handlers, sign, stateDir: join(scratch, "bigquery-plugin") };
}

describe("host-signed action grants", () => {
  test("setup wires the verifier, and act previews and commits a cancel plan", async () => {
    const made = await host();
    const actHost: ActHost = {
      async openSession() {
        return { sessionID: "s1", close: async () => undefined };
      },
      async status() {
        return await call(made.handlers, "status", {});
      },
      async call({ method, input, grant, consumer }) {
        return await call(made.handlers, method, input, grant, consumer);
      },
    };
    const grant = { consumer: CONSUMER, action: "bigquery.cancel", account: ACCOUNT, manifestHash: installed.hash };
    const preview = await act(actHost, { installed, action: "bigquery.cancel", grant, consumer: CONSUMER, phase: "preview", input: { jobId: JOB } });
    expect(preview.ok, preview.ok ? "" : preview.failure.message).toBe(true);
    if (!preview.ok || preview.phase !== "preview") return;
    const commit = await act(actHost, {
      installed,
      action: "bigquery.cancel",
      grant,
      consumer: CONSUMER,
      phase: "commit",
      planId: preview.preview.planId,
      grantToken: made.sign(preview.preview.planId),
    });
    expect(commit.ok, commit.ok ? "" : commit.failure.message).toBe(true);
  });

  test("a replayed grant is refused", async () => {
    const made = await host();
    const first = (await call(made.handlers, "plan_cancel", { jobId: JOB }, undefined, CONSUMER)) as { planId: string };
    const token = made.sign(first.planId);
    await expect(call(made.handlers, "cancel", { planId: first.planId }, token, CONSUMER)).resolves.toBeDefined();
    const second = (await call(made.handlers, "plan_cancel", { jobId: JOB }, undefined, CONSUMER)) as { planId: string };
    // Reuse the first token's jti on the second plan, which is what a replay looks like.
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { jti: string };
    const reused = made.sign(second.planId, { jti: claims.jti });
    await expect(call(made.handlers, "cancel", { planId: second.planId }, reused, CONSUMER)).rejects.toMatchObject({ code: "GRANT_INVALID" });
  });

  test("an expired grant is refused", async () => {
    const made = await host();
    const plan = (await call(made.handlers, "plan_cancel", { jobId: JOB }, undefined, CONSUMER)) as { planId: string };
    const now = Math.floor(Date.now() / 1000);
    const token = made.sign(plan.planId, { iat: now - 100, exp: now - 40 });
    await expect(call(made.handlers, "cancel", { planId: plan.planId }, token, CONSUMER)).rejects.toMatchObject({ code: "GRANT_INVALID" });
  });

  test("a grant for another audience, manifest or account is refused", async () => {
    const made = await host();
    for (const overrides of [
      { audience: "@we-the-rebel-alliance/another-plugin" },
      { manifest: `sha256:${"a".repeat(64)}` },
      { account: "personal" },
    ]) {
      const plan = (await call(made.handlers, "plan_cancel", { jobId: JOB }, undefined, CONSUMER)) as { planId: string };
      const token = made.sign(plan.planId, overrides);
      await expect(call(made.handlers, "cancel", { planId: plan.planId }, token, CONSUMER)).rejects.toMatchObject({ code: expect.stringMatching(/^GRANT_INVALID$|^ACCOUNT_MISMATCH$/) });
    }
  });

  test("the durable receipt store is atomic across concurrent calls and restarts", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bigquery-grant-store-"));
    try {
      const claims = {
        aud: installed.package,
        consumer: CONSUMER,
        capability: "bigquery.cancel",
        account: ACCOUNT,
        scope: {},
        act: "bigquery.cancel",
        digest: `sha256:${"b".repeat(64)}`,
        manifest: installed.hash,
        iat: 1,
        exp: 2_000_000_000,
        jti: "grant_single_use",
      };
      const store = grantStore(stateDir);
      const results = await Promise.all([store.consume(claims as never), store.consume(claims as never)]);
      expect(results.sort()).toEqual([false, true]);
      await expect(grantStore(stateDir).consume(claims as never)).resolves.toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("the journal records grant single use instead of the legacy receipt store", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "bigquery-grant-fail-"));
    try {
      const made = await host(stateDir);
      const plan = (await call(made.handlers, "plan_cancel", { jobId: JOB }, undefined, CONSUMER)) as { planId: string };
      const token = made.sign(plan.planId);
      await expect(call(made.handlers, "cancel", { planId: plan.planId }, token, CONSUMER)).resolves.toBeDefined();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
