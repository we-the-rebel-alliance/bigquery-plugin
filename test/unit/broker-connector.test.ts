import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { type AccountsContext, createPluginAccounts } from "../../src/accounts.js";
import {
  BROKER_NOT_CONFIGURED_MESSAGE,
  BROKER_RATE_LIMITED_NEXT,
  BROKER_REFRESH_MARGIN_MS,
  hasHostBroker,
  isBrokerNotConfigured,
  isBrokerRateLimited,
} from "../../src/auth/broker.js";
import { signInForm } from "../../src/auth/form.js";
import { createAuthPort, integrationMethod } from "../../src/auth/index.js";
import { createHandlers } from "../../src/handlers/index.js";
import { revokeHandler } from "../../src/handlers/revoke.js";
import { createStatus } from "../../src/handlers/status.js";
import { manifest, version } from "../../src/manifest.js";
import { accountsOf, effectiveAccountMode, loadOptions } from "../../src/options.js";
import { createHttp, withRequestSession } from "../../src/provider/http.js";
import { createProvider } from "../../src/provider/index.js";
import { resolveOwner } from "../../src/sources/owner.js";
import { testCall } from "../support/harness.js";
import { testClock } from "../support/time.js";

const tok = (label: string) => `synthetic-${label}`;

const READ_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/bigquery",
];
const WRITE_SCOPES = [...READ_SCOPES, "https://www.googleapis.com/auth/bigquery.insertdata"];

interface RecordedBrokerCall {
  readonly kind?: string;
  readonly scope?: string;
  readonly scopes?: readonly string[];
  readonly sessionID?: string;
  readonly forceRefresh?: boolean;
}

type BrokerScenario =
  | { readonly state: "unconfigured" }
  | { readonly state: "ready"; readonly email?: string; readonly token: string; readonly expiresAt: number; readonly grantedScopes?: readonly string[] }
  | { readonly state: "disconnected" }
  | { readonly state: "rate_limited"; readonly message?: string };

async function readJsonBody(request: IncomingMessage): Promise<RecordedBrokerCall> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedBrokerCall;
}

async function startStandInBroker(getScenario: () => BrokerScenario) {
  const calls: RecordedBrokerCall[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const body = await readJsonBody(request);
    calls.push(body);
    const scenario = getScenario();
    const reply = (status: number, payload: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };
    if (scenario.state === "unconfigured") {
      reply(404, { error: "no connector configured for bigquery" });
      return;
    }
    if (scenario.state === "disconnected") {
      reply(401, { error: "connector is signed out" });
      return;
    }
    if (scenario.state === "rate_limited") {
      reply(429, { error: scenario.message ?? "hourly host token ceiling reached" });
      return;
    }
    reply(200, {
      accessToken: scenario.token,
      tokenType: "Bearer",
      kind: body.kind ?? "bigquery",
      expiresAt: scenario.expiresAt,
      ...(scenario.email === undefined ? {} : { email: scenario.email }),
      ...(scenario.grantedScopes === undefined ? {} : { grantedScopes: scenario.grantedScopes }),
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP address");
  const url = `http://127.0.0.1:${address.port}/connector-token`;
  return {
    url,
    calls,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function brokerCall(account: string, sessionID: string) {
  return { ...testCall(account), sessionID };
}

function memoryStorage(initial?: Map<string, unknown>) {
  const map = initial ?? new Map<string, unknown>();
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      map.set(key, value);
    },
    async remove(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function fakeAccountsContext(storage: ReturnType<typeof memoryStorage>) {
  const integrations = new Map<string, unknown>();
  const methods = new Map<string, unknown>();
  const context: AccountsContext = {
    integration: {
      connection: {
        active: async () => undefined,
        resolve: async () => undefined,
      },
      async transform(callback) {
        const editor = {
          update(id: string, fn: (item: Record<string, unknown>) => void) {
            const existing = (integrations.get(id) as Record<string, unknown> | undefined) ?? { id };
            fn(existing);
            integrations.set(id, existing);
          },
          method: {
            update(entry: { integrationID?: string; id?: string }) {
              const key = entry.integrationID ?? entry.id ?? "";
              integrations.set(key, entry);
              methods.set(key, entry);
            },
          },
          remove(id: string) {
            integrations.delete(id);
            methods.delete(id);
          },
        };
        callback(editor);
        return { async dispose() {} };
      },
      async reload() {},
    },
    mcp: {
      async transform(callback) {
        callback({ add() {}, set() {}, remove() {} });
        return { async dispose() {} };
      },
      async reload() {},
    },
    storage,
  };
  return { context, integrations, methods };
}

describe("connector-token broker lifecycle and dynamic account policy", () => {
  const cleanupEnv: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (cleanupEnv.length > 0) await cleanupEnv.pop()?.();
  });

  test("covers all 7 stand-in broker lifecycle cases", async () => {
    let nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    let scenario: BrokerScenario = { state: "unconfigured" };
    const broker = await startStandInBroker(() => scenario);
    cleanupEnv.push(() => broker.close());

    const env: NodeJS.ProcessEnv = {
      OPENCODE_CONNECTOR_TOKEN_URL: broker.url,
    };
    expect(hasHostBroker(undefined, env)).toBe(true);

    // Auto-broker mode when account is unconfigured (no explicit mode, no oauthClient, no tokenEnv).
    const prevBrokerUrl = process.env["OPENCODE_CONNECTOR_TOKEN_URL"];
    process.env["OPENCODE_CONNECTOR_TOKEN_URL"] = broker.url;
    cleanupEnv.push(() => {
      if (prevBrokerUrl === undefined) delete process.env["OPENCODE_CONNECTOR_TOKEN_URL"];
      else process.env["OPENCODE_CONNECTOR_TOKEN_URL"] = prevBrokerUrl;
    });
    const options = loadOptions({ accounts: { work: { billingProject: "alpha-analytics" } } });
    expect(effectiveAccountMode(options, "work", options.accounts!["work"]!, env)).toBe("broker");

    const tokenInfoCalls: string[] = [];
    const routedFetch: typeof globalThis.fetch = async (input, init) => {
      const target = String(input);
      if (target.includes("/tokeninfo")) {
        tokenInfoCalls.push(target);
        return new Response("unexpected tokeninfo", { status: 500 });
      }
      return globalThis.fetch(input, init);
    };

    const auth = createAuthPort({ options, fetch: routedFetch, env, now: () => nowMs });
    expect(auth.accounts()).toEqual([{ alias: "work", mode: "broker" }]);
    const ports = createProvider({ options, auth, fetch: routedFetch, clock: testClock(nowMs) });
    const handlers = createHandlers({ manifest, ports, options, version, hostVersion: "2.6.7", accountProblems: [] });
    const status = handlers.status!;
    const accountOf = (answer: unknown) =>
      (answer as { accounts: Array<{ alias: string; state: string; reason?: string; owner?: { id: string; label: string } }> })
        .accounts[0]!;

    // 1. Unconfigured admin connector (HTTP 404 / not configured) -> needs_sign_in with exact message, quiet.
    const unconfiguredFirst = await status.run({}, brokerCall("work", "ses_1"));
    const unconfiguredAccount = accountOf(unconfiguredFirst);
    expect(unconfiguredAccount.state).toBe("needs_sign_in");
    expect(unconfiguredAccount.state).not.toBe("error");
    expect(unconfiguredAccount.reason).toBe(BROKER_NOT_CONFIGURED_MESSAGE);

    // Repeated poll remains quiet needs_sign_in (never error).
    const unconfiguredSecond = accountOf(await status.run({}, brokerCall("work", "ses_1")));
    expect(unconfiguredSecond.state).toBe("needs_sign_in");
    expect(unconfiguredSecond.reason).toBe(BROKER_NOT_CONFIGURED_MESSAGE);
    expect(broker.calls[0]?.kind).toBe("bigquery");
    expect(broker.calls[0]?.kind).not.toBe("gws");

    // 2. Enter client + connect -> status returns ready with mailto: owner.id (no tokeninfo call).
    scenario = {
      state: "ready",
      email: "Analyst@Example.Test",
      token: tok("first"),
      expiresAt: Math.floor((nowMs + 120_000) / 1000),
      grantedScopes: READ_SCOPES,
    };
    const connected = accountOf(await status.run({}, brokerCall("work", "ses_1")));
    expect(connected.state).toBe("ready");
    expect(connected.owner).toEqual({ id: "mailto:analyst@example.test", label: "analyst@example.test" });
    expect(tokenInfoCalls).toEqual([]);

    const listed = (await handlers.accounts_list!.run({}, brokerCall("work", "ses_1"))) as {
      accounts: Array<{ account: string; mode: string; level: string; email?: string; active: boolean }>;
    };
    expect(listed.accounts).toEqual([
      { account: "work", email: "analyst@example.test", mode: "broker", level: "read", active: true },
    ]);

    // 3. One reading call using the broker token (verifies kind === "bigquery", NOT "gws", exact scopes, sessionID preserved).
    const callsBeforeRead = broker.calls.length;
    const readToken = await auth.token("work", new AbortController().signal, { sessionID: "ses_1" });
    expect(readToken.token).toBe(tok("first"));
    expect(broker.calls.length).toBe(callsBeforeRead); // Cached hit within expiry - 30s.

    const readDifferentSession = await auth.token("work", new AbortController().signal, { sessionID: "ses_2" });
    expect(readDifferentSession.token).toBe(tok("first"));
    const lastCall = broker.calls[broker.calls.length - 1]!;
    expect(lastCall.kind).toBe("bigquery");
    expect(lastCall.kind).not.toBe("gws");
    expect(lastCall.scope).toBe(READ_SCOPES.join(" "));
    expect(lastCall.scope).not.toContain("bigquery.readonly");
    expect(lastCall.sessionID).toBe("ses_2");

    // Verify a BigQuery HTTP request carries the broker token and retries once with forceRefresh on HTTP 401.
    const seenHeaders: string[] = [];
    const http = createHttp({
      auth,
      retry: { tries: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: false },
      fetch: async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push(headers["authorization"] ?? "");
        if (seenHeaders.length === 1) {
          return new Response(JSON.stringify({ error: { code: 401, message: "expired" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ projects: [{ id: "alpha-analytics" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    // 4. Renewal via forceRefresh on HTTP 401 retry AND via near-expiry window.
    scenario = {
      state: "ready",
      email: "analyst@example.test",
      token: tok("renewed"),
      expiresAt: Math.floor((nowMs + 120_000) / 1000),
      grantedScopes: READ_SCOPES,
    };
    await http.request({
      account: "work",
      sessionID: "ses_1",
      method: "GET",
      path: "/projects",
      task: "projects",
      signal: new AbortController().signal,
      idempotent: true,
    });
    expect(seenHeaders).toEqual([`Bearer ${tok("first")}`, `Bearer ${tok("renewed")}`]);
    expect(broker.calls[broker.calls.length - 1]?.forceRefresh).toBe(true);

    // Near-expiry renewal (within BROKER_REFRESH_MARGIN_MS = 30_000).
    nowMs += 120_000 - BROKER_REFRESH_MARGIN_MS + 1;
    scenario = {
      state: "ready",
      email: "analyst@example.test",
      token: tok("expiry-renewed"),
      expiresAt: Math.floor((nowMs + 120_000) / 1000),
      grantedScopes: READ_SCOPES,
    };
    const expiryRenewed = await auth.token("work", new AbortController().signal, { sessionID: "ses_1" });
    expect(expiryRenewed.token).toBe(tok("expiry-renewed"));

    // 5. Disconnect (broker returns signed out) -> status returns needs_sign_in, quiet.
    scenario = { state: "disconnected" };
    nowMs += 120_000;
    const disconnected = accountOf(await status.run({}, brokerCall("work", "ses_1")));
    expect(disconnected.state).toBe("needs_sign_in");
    expect(disconnected.reason).not.toBe(BROKER_NOT_CONFIGURED_MESSAGE);

    // 6. HTTP 429 rate limit -> RATE_LIMITED (status never says "could not be reached" or "sign in again").
    scenario = { state: "rate_limited", message: "hourly host token ceiling exceeded" };
    await expect(auth.token("work", new AbortController().signal, { sessionID: "ses_3" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
      next: BROKER_RATE_LIMITED_NEXT,
    });
    const rateLimitedStatus = accountOf(await status.run({}, brokerCall("work", "ses_3")));
    expect(rateLimitedStatus.state).toBe("error");
    expect(rateLimitedStatus.reason).toContain("RATE_LIMITED");
    expect(rateLimitedStatus.reason?.toLowerCase()).toContain("rate-limited");
    expect(rateLimitedStatus.reason?.toLowerCase()).not.toContain("could not be reached");
    expect(rateLimitedStatus.reason?.toLowerCase()).not.toContain("sign in again");

    // Check rate-limit helper covers 429 and hourly ceiling patterns.
    expect(isBrokerRateLimited("UNAVAILABLE", "the host connector token endpoint answered 429")).toBe(true);
    expect(isBrokerRateLimited("UNAVAILABLE", "hourly host token ceiling reached")).toBe(true);
    expect(isBrokerRateLimited("UNAVAILABLE", "hourly host token ceiling exceeded")).toBe(true);
    expect(isBrokerRateLimited("RATE_LIMITED", "slow down")).toBe(true);
    expect(isBrokerRateLimited("UNAVAILABLE", "network timeout")).toBe(false);

    // 7. accounts_add / stored dynamic account closed-allowlist enforcement.
    const storage = memoryStorage();
    const fake = fakeAccountsContext(storage);
    const dynamicOptions = loadOptions({ accounts: { work: { billingProject: "alpha-analytics", level: "read", datasets: { allow: ["alpha.sales"] } } } });
    const problems: string[] = [];
    const controller = createPluginAccounts({
      context: fake.context,
      options: dynamicOptions,
      fetch: routedFetch,
      stateDir: "/tmp/bigquery-broker-policy-test",
      onProblemsChanged: (next) => problems.splice(0, problems.length, ...next),
    });
    await controller.sync();
    // Adding an account with omitted access/scopes must inherit the first account's read-only ceiling and fences.
    const addedMinimal = await controller.add({ alias: "reader2", profile: {} });
    const reader2Settings = dynamicOptions.accounts?.[addedMinimal.alias]!;
    expect(reader2Settings.level).toBe("read");
    expect(reader2Settings.datasets).toEqual({ allow: ["alpha.sales"] });
    expect(reader2Settings.scopes).toBeUndefined();
    const reader2Form = signInForm("reader2", undefined, {}, [], reader2Settings.level);
    const reader2Access = reader2Form.find((field) => field.key === "access");
    expect(reader2Access && "options" in reader2Access ? reader2Access.options?.map((option) => option.value) : []).toEqual(["read"]);
    expect(reader2Form.some((field) => field.key === "confirmWrite")).toBe(false);
    const reader2Method = integrationMethod({
      options: dynamicOptions,
      alias: "reader2",
      settings: reader2Settings,
      host: { get: async () => undefined, set: async () => undefined, active: async () => undefined, resolve: async () => undefined } as never,
      fetch: routedFetch,
      now: () => nowMs,
      stateDir: "/tmp/bigquery-broker-policy-test",
    });
    const authorizeFn = reader2Method.authorize as (answer: Record<string, unknown>) => Promise<unknown>;
    await expect(authorizeFn({ access: "write", confirmWrite: true })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await controller.remove({ alias: "reader2" });

    const forbiddenProfiles: ReadonlyArray<Record<string, unknown>> = [
      { mode: "token" },
      { mode: "token", tokenEnv: "BQ_SECRET" },
      { tokenEnv: "BQ_SECRET" },
      { oauthClient: { clientId: "123.apps.googleusercontent.com" } },
      { broker: { endpoint: "https://example.invalid/broker" } },
      { clientId: "https://example.invalid/client.json" },
      { clientId: "127.0.0.1:8080" },
      { oauth: { clientId: "http://127.0.0.1:8080/client.json" } },
      { oauth: { clientId: "127.0.0.1:8080" } },
      { oauth: { clientId: "[::1]:8080" } },
      { access: "write" },
      { billingProject: "alpha-analytics" },
      { location: "US" },
      { datasets: { allow: ["alpha.sales"] } },
      { inline: { deny: ["alpha.pii"] } },
      { redirectUri: "https://example.invalid/callback" },
      { scopes: ["https://www.googleapis.com/auth/drive"] },
    ];
    for (const profile of forbiddenProfiles) {
      await expect(controller.add({ profile }), JSON.stringify(profile)).rejects.toMatchObject({ code: "INPUT_INVALID" });
    }

    // Seed stored dynamic accounts with forbidden fields; sync must NOT load them, MUST report them, and MUST NOT delete them.
    // First test the combination including fields rejected by plugin-contract v0.8.1's schema.
    const storedInvalidSchema = [
      { alias: "badenv", addedAt: "2026-12-28T00:00:00.000Z", profile: { mode: "token", tokenEnv: "BQ_SECRET" } },
      { alias: "badoauth", addedAt: "2026-12-28T00:00:00.000Z", profile: { oauthClient: { clientId: "123.apps.googleusercontent.com" } } },
      { alias: "badbroker", addedAt: "2026-12-28T00:00:00.000Z", profile: { broker: { endpoint: "https://example.invalid/broker" } } },
      { alias: "badurl", addedAt: "2026-12-28T00:00:00.000Z", profile: { clientId: "https://example.invalid/client.json" } },
      { alias: "badipv6", addedAt: "2026-12-28T00:00:00.000Z", profile: { scopes: ["::1"] } },
      { alias: "badcolon", addedAt: "2026-12-28T00:00:00.000Z", profile: { scopes: ["127.0.0.1:"] } },
    ];
    storage.map.set("accounts.dynamic.v1", storedInvalidSchema);

    const syncedSchema = await controller.sync();
    for (const badAlias of ["badenv", "badoauth", "badbroker", "badurl", "badipv6", "badcolon"]) {
      expect(dynamicOptions.accounts?.[badAlias]).toBeUndefined();
      expect(controller.profiles().some((entry) => entry.alias === badAlias)).toBe(false);
      expect(fake.integrations.has(`bigquery-${badAlias}`)).toBe(false);
    }
    expect(syncedSchema.problems.length).toBeGreaterThanOrEqual(2);
    expect(problems.length).toBeGreaterThanOrEqual(2);
    expect(storage.map.get("accounts.dynamic.v1")).toEqual(storedInvalidSchema);

    // Next test entries permitted by plugin-contract v0.8.1's schema; our closed allow-list must still refuse to load them.
    const storedPolicyBlocked = [
      { alias: "badenv", addedAt: "2026-12-28T00:00:00.000Z", profile: { mode: "token", tokenEnv: "BQ_SECRET" } },
      { alias: "badoauth", addedAt: "2026-12-28T00:00:00.000Z", profile: { oauthClient: { clientId: "123.apps.googleusercontent.com" } } },
    ];
    storage.map.set("accounts.dynamic.v1", storedPolicyBlocked);

    const syncedPolicy = await controller.sync();
    for (const badAlias of ["badenv", "badoauth"]) {
      expect(dynamicOptions.accounts?.[badAlias]).toBeUndefined();
      expect(controller.profiles().some((entry) => entry.alias === badAlias)).toBe(false);
      expect(fake.methods.has(`bigquery-${badAlias}`)).toBe(false);
    }
    expect(syncedPolicy.problems.length).toBe(2);
    expect(problems.length).toBe(2);
    expect(storage.map.get("accounts.dynamic.v1")).toEqual(storedPolicyBlocked);

    await controller.dispose();
  });

  test("write-level broker fails closed to read when grantedScopes is omitted", async () => {
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    const broker = await startStandInBroker(() => ({
      state: "ready",
      token: tok("write-unreported"),
      expiresAt: Math.floor((nowMs + 120_000) / 1000),
    }));
    cleanupEnv.push(() => broker.close());

    const env: NodeJS.ProcessEnv = { OPENCODE_CONNECTOR_TOKEN_URL: broker.url };
    const options = loadOptions({
      accounts: { writer: { mode: "broker", level: "write", billingProject: "alpha-analytics" } },
    });
    const auth = createAuthPort({ options, fetch: globalThis.fetch, env, now: () => nowMs });
    const decision = await auth.level("writer", new AbortController().signal, { sessionID: "ses_unreported" });
    expect(decision.level).toBe("read");
    if (decision.level === "read") expect(decision.refusal).toBe("WRITE_LEVEL_UNVERIFIED");
  });

  test("bridge symbol 404 reports quiet unconfigured BigQuery status", async () => {
    const store = globalThis as unknown as Record<symbol, unknown>;
    const key = Symbol.for("opencode.plugin.connectorToken");
    const previous = store[key];
    store[key] = async () => ({ ok: false, status: 404, message: "no connector configured for bigquery" });
    cleanupEnv.push(() => {
      if (previous === undefined) delete store[key];
      else store[key] = previous;
    });

    const options = loadOptions({
      accounts: { work: { mode: "broker", billingProject: "alpha-analytics" } },
    });
    const auth = createAuthPort({ options, fetch: globalThis.fetch, env: {} });
    const handler = createStatus({
      manifest,
      ports: { auth, bigquery: {} as never, ledger: {} as never } as never,
      options,
      version: "0.0.10",
      hostVersion: "2.6.7",
      accountProblems: [],
    });
    const answer = (await handler.run({}, { account: "work", sessionID: "ses_bridge404", signal: new AbortController().signal, progress: async () => undefined, bus: { emit: async () => ({ ok: true }) }, unguardedAgents: async () => [] } as never)) as { accounts: Array<{ state: string; reason?: string }> };
    expect(answer.accounts[0]?.state).toBe("needs_sign_in");
    expect(answer.accounts[0]?.reason).toBe("Your administrator has not set up BigQuery yet");
  });

  test("write-level broker requests insertdata scope and owner falls back when broker omits email", async () => {
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
    const broker = await startStandInBroker(() => ({
      state: "ready",
      token: tok("write"),
      expiresAt: Math.floor((nowMs + 120_000) / 1000),
      grantedScopes: WRITE_SCOPES,
    }));
    cleanupEnv.push(() => broker.close());

    const env: NodeJS.ProcessEnv = { OPENCODE_CONNECTOR_TOKEN_URL: broker.url };
    const options = loadOptions({
      accounts: { writer: { mode: "broker", level: "write", billingProject: "alpha-analytics" } },
    });
    const auth = createAuthPort({ options, fetch: globalThis.fetch, env, now: () => nowMs });
    const decision = await auth.level("writer", new AbortController().signal, { sessionID: "ses_write" });
    expect(decision).toEqual({ level: "write" });
    expect(broker.calls[0]?.kind).toBe("bigquery");
    expect(broker.calls[0]?.scope).toBe(WRITE_SCOPES.join(" "));
    expect(broker.calls[0]?.sessionID).toBe("ses_write");

    const owner = await resolveOwner(auth, "writer", new AbortController().signal);
    expect(owner).toEqual({ id: "bigquery:account:writer", label: "BigQuery account writer" });
  });

  test("never breaks explicit interactive, custom oauthClient, tokenEnv or stock OpenCode without a host", () => {
    const brokerEnv: NodeJS.ProcessEnv = { OPENCODE_CONNECTOR_TOKEN_URL: "http://127.0.0.1:9999/token" };

    // Explicit interactive stays interactive even when host broker is present.
    const explicitInteractive = loadOptions({ accounts: { work: { mode: "interactive" } } });
    expect(effectiveAccountMode(explicitInteractive, "work", explicitInteractive.accounts!["work"]!, brokerEnv)).toBe("interactive");

    // Account-level oauthClient stays interactive.
    const accountClient = loadOptions({ accounts: { work: { oauthClient: { clientId: "12345.apps.googleusercontent.com" } } } });
    expect(effectiveAccountMode(accountClient, "work", accountClient.accounts!["work"]!, brokerEnv)).toBe("interactive");

    // Plugin-level oauthClient keeps unconfigured accounts interactive.
    const pluginClient = loadOptions({ oauthClient: { clientId: "12345.apps.googleusercontent.com" }, accounts: { work: {} } });
    expect(effectiveAccountMode(pluginClient, "work", pluginClient.accounts!["work"]!, brokerEnv)).toBe("interactive");

    // tokenEnv stays token mode.
    const tokenMode = loadOptions({ accounts: { ci: { mode: "token", tokenEnv: "BQ_CI_TOKEN" } } });
    expect(effectiveAccountMode(tokenMode, "ci", tokenMode.accounts!["ci"]!, brokerEnv)).toBe("token");

    // Without host broker, unconfigured accounts default to interactive.
    const stock = loadOptions({});
    expect(accountsOf(stock, {})["default"]?.mode).toBe("interactive");
  });

  test("preserves zero-config default sign-in options while failing closed for explicit empty accounts map", async () => {
    const fakeZero = fakeAccountsContext(memoryStorage());
    const zeroOptions = loadOptions({});
    const zeroController = createPluginAccounts({ context: fakeZero.context, options: zeroOptions, fetch: globalThis.fetch });
    await zeroController.sync();
    expect(zeroOptions.accounts?.["default"]?.level).toBeUndefined();
    const zeroForm = signInForm("default", undefined, {}, [], zeroOptions.accounts?.["default"]?.level);
    expect(zeroForm.some((field) => field.key === "confirmWrite")).toBe(true);
    await zeroController.dispose();

    const fakeEmpty = fakeAccountsContext(memoryStorage());
    const emptyOptions = loadOptions({ accounts: {} });
    const emptyController = createPluginAccounts({ context: fakeEmpty.context, options: emptyOptions, fetch: globalThis.fetch });
    await emptyController.sync();
    expect(emptyOptions.accounts?.["default"]?.level).toBe("read");
    const emptyForm = signInForm("default", undefined, {}, [], emptyOptions.accounts?.["default"]?.level);
    expect(emptyForm.some((field) => field.key === "confirmWrite")).toBe(false);
    await emptyController.dispose();
  });

  test("distinguishes generic 403 from connector 404, matches colon/equals separators, forwards revoke sessionID, and isolates empty withRequestSession", async () => {
    expect(isBrokerNotConfigured("PERMISSION_DENIED", "access denied by policy")).toBe(false);
    expect(isBrokerNotConfigured("PERMISSION_DENIED", "bridge status: 404")).toBe(true);
    expect(isBrokerRateLimited("UNAVAILABLE", "bridge status=429")).toBe(true);

    const seenSessions: Array<string | undefined> = [];
    const authStub = {
      token: async (_account: string, _signal: AbortSignal, callOptions?: { sessionID?: string }) => {
        seenSessions.push(callOptions?.sessionID);
        return "tok";
      },
      identity: async (_account: string, _signal: AbortSignal, callOptions?: { sessionID?: string }) => {
        seenSessions.push(callOptions?.sessionID);
        return { email: "user@example.test", verified: true };
      },
    };
    const handler = revokeHandler({ ports: { auth: authStub } } as never);
    await handler.run(
      {},
      {
        account: "work",
        sessionID: "ses_revoke_1",
        signal: new AbortController().signal,
        plan: { method: "revoke", ownerId: "mailto:user@example.test", output: { account: "work", revoked: true } },
      } as never,
    );
    expect(seenSessions).toEqual(["ses_revoke_1"]);

    seenSessions.length = 0;
    const http = createHttp({
      auth: authStub as never,
      fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    await withRequestSession("ses_outer", async () => {
      await withRequestSession("", async () => {
        await http.request({ account: "work", method: "GET", task: "list datasets", idempotent: true, path: "/projects/p/datasets", signal: new AbortController().signal });
      });
    });
    expect(seenSessions).toEqual([undefined]);
  });
});
