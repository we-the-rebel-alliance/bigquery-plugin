// A real plugin setup over a synthetic host context: a token-mode account, a fake Google fetch, an in-memory
// credential store and a configurable permission assert. RPC calls go through the contract's registered handlers, so
// the access matrix, the read-class ask, plan storage and action-grant verification are the real ones.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../../src/index.js";
import { type FakeGoogle, type FakeGoogleOptions, fakeGoogle } from "./google.js";

export const TOKEN_ENV = ["BQ", "TOKEN"].join("_");
export const TEST_TOKEN = ["test", "token"].join("-");

export interface RpcHandler {
  (raw: unknown, call: unknown): Promise<unknown>;
}

export interface AssertRecord {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface PluginHostOptions {
  readonly fake?: FakeGoogleOptions;
  readonly options?: Record<string, unknown>;
  /** Called for each permission assert; resolves for an answered ask and throws for a declined one. */
  readonly assert?: (input: AssertRecord) => Promise<void> | void;
  readonly store?: Map<string, unknown>;
  readonly prepare?: (stateDir: string) => void;
  readonly connection?: {
    readonly active: (integrationID: string) => Promise<unknown>;
    readonly resolve: (connection: unknown) => Promise<unknown>;
  };
  readonly wrapFetch?: (inner: typeof globalThis.fetch) => typeof globalThis.fetch;
}

export interface PluginHost {
  readonly handlers: Record<string, RpcHandler>;
  readonly google: FakeGoogle;
  readonly asserts: AssertRecord[];
  readonly store: Map<string, unknown>;
  readonly options: Record<string, unknown>;
  call(method: string, input: Record<string, unknown>, extra?: { readonly sessionID?: string; readonly grant?: string; readonly consumer?: string }): Promise<unknown>;
  close(): Promise<void>;
}

export const DEFAULT_OPTIONS: Record<string, unknown> = {
  access: "all",
  accounts: { work: { mode: "token", tokenEnv: TOKEN_ENV, billingProject: "alpha-analytics" } },
};

export async function pluginHost(input: PluginHostOptions = {}): Promise<PluginHost> {
  const google = fakeGoogle(input.fake);
  const store = input.store ?? new Map<string, unknown>();
  const handlers: Record<string, RpcHandler> = {};
  const asserts: AssertRecord[] = [];
  const options = input.options ?? DEFAULT_OPTIONS;
  const agents = [{ id: "build", permissions: [{ action: "*", resource: "*", effect: "allow" }] }];
  const scratch = mkdtempSync(join(tmpdir(), "bigquery-host-"));
  const originalFetch = globalThis.fetch;
  const originalToken = process.env[TOKEN_ENV];
  const originalState = process.env.XDG_STATE_HOME;
  const originalData = process.env.XDG_DATA_HOME;
  globalThis.fetch = input.wrapFetch ? input.wrapFetch(google.fetch) : google.fetch;
  process.env[TOKEN_ENV] = TEST_TOKEN;
  process.env.XDG_STATE_HOME = join(scratch, "state");
  process.env.XDG_DATA_HOME = join(scratch, "data");
  input.prepare?.(join(scratch, "state", "bigquery-plugin"));
  const context = {
    app: { name: "opencode", version: "2.6.7" },
    location: { directory: scratch },
    options,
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
      async list() {
        return { data: [] };
      },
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
      async assert(assertInput: AssertRecord) {
        asserts.push(assertInput);
        if (input.assert !== undefined) await input.assert(assertInput);
      },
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
      connection: input.connection ?? {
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
      async get(key: string) {
        return store.get(key);
      },
      async set(key: string, value: unknown) {
        store.set(key, value);
      },
      async remove(key: string) {
        store.delete(key);
      },
      async scan() {
        return { entries: [] };
      },
    },
  };
  let dispose: (() => Promise<void>) | undefined;
  try {
    dispose = (await plugin.setup(context as never)) as () => Promise<void>;
  } catch (error) {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env[TOKEN_ENV];
    else process.env[TOKEN_ENV] = originalToken;
    if (originalState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = originalState;
    if (originalData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalData;
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  const rpcCall = {
    signal: new AbortController().signal,
    error(_type: "failed", message: string, data: { readonly code: string; readonly next: string }) {
      throw Object.assign(new Error(message), { code: data.code, next: data.next });
    },
  };
  return {
    handlers,
    google,
    asserts,
    store,
    options,
    async call(method, callInput, extra = {}) {
      const handler = handlers[method];
      if (handler === undefined) throw new Error(`no RPC handler for ${method}`);
      return await handler(
        { sessionID: extra.sessionID ?? "s1", input: callInput, ...(extra.grant === undefined ? {} : { grant: extra.grant }), ...(extra.consumer === undefined ? {} : { consumer: extra.consumer }) },
        rpcCall,
      );
    },
    async close() {
      if (dispose !== undefined) await dispose();
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env[TOKEN_ENV];
      else process.env[TOKEN_ENV] = originalToken;
      if (originalState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = originalState;
      if (originalData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = originalData;
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
