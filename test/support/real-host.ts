// Loads the committed bundle into the real embedded host (the pinned SDK release) with an isolated XDG workspace and
// a synthetic provider fetch. Permission asks are answered through the host's own permission list and reply APIs, so
// every test takes the same question a person does.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { signInMetadata } from "../../src/auth/credential.js";
import { type DpopKey, generateKey, writeKey } from "../../src/auth/keys.js";
import { scopesFor } from "../../src/domain/levels.js";
import type { SyntheticBigQuery } from "./synthetic-bigquery.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = join(REPO, "dist", "index.js");
const SDK = join(REPO, "node_modules", "@opencode", "sdk", "dist", "index.js");

export interface CredentialSpec {
  readonly alias: string;
  email: string;
  readonly level: "read" | "write";
}

export interface HostWorkspace {
  readonly root: string;
  readonly stateHome: string;
  readonly dataHome: string;
  readonly configHome: string;
  readonly cacheHome: string;
  readonly keys: Map<string, DpopKey>;
  readonly credentials: Map<string, CredentialSpec>;
  close(): void;
}

export function hostWorkspace(credentials: readonly CredentialSpec[]): HostWorkspace {
  const root = mkdtempSync(join(tmpdir(), "bigquery-real-host-"));
  const stateHome = join(root, "state");
  const dataHome = join(root, "data");
  const configHome = join(root, "config");
  const cacheHome = join(root, "cache");
  for (const dir of [root, stateHome, dataHome, configHome, cacheHome]) mkdirSync(dir, { recursive: true });
  const keys = new Map<string, DpopKey>();
  const map = new Map<string, CredentialSpec>();
  for (const spec of credentials) {
    map.set(spec.alias, { ...spec });
    const key = generateKey();
    keys.set(spec.alias, key);
    writeKey(join(stateHome, "bigquery-plugin"), spec.alias, key);
  }
  return {
    root,
    stateHome,
    dataHome,
    configHome,
    cacheHome,
    keys,
    credentials: map,
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "allow-once" | "allow-always" | "ask" | "deny";
}

export interface HostOptions {
  readonly workspace: HostWorkspace;
  readonly backend: SyntheticBigQuery;
  readonly options: Record<string, unknown>;
  readonly sessionRules?: readonly PermissionRule[];
  readonly pluginId?: string;
}

export interface HostAnswer {
  readonly ok: boolean;
  readonly output?: unknown;
  readonly code?: string;
  readonly message?: string;
}

export interface AskedPermission {
  readonly id: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly decision: "approve" | "deny";
}

export interface RealHost {
  readonly host: any;
  readonly sessionID: string;
  readonly asked: AskedPermission[];
  call(method: string, input: Record<string, unknown>, decision?: "approve" | "deny"): Promise<HostAnswer>;
  close(): Promise<void>;
}

function aliasOfIntegration(integrationID: string): string {
  return integrationID === "bigquery" ? "default" : integrationID.startsWith("bigquery-") ? integrationID.slice("bigquery-".length) : integrationID;
}

function credentialFor(workspace: HostWorkspace, alias: string) {
  const spec = workspace.credentials.get(alias);
  const key = workspace.keys.get(alias);
  if (spec === undefined || key === undefined) return undefined;
  const level = spec.level;
  const metadata = signInMetadata({
    record: {
      version: 1,
      level,
      acknowledged: level === "write",
      binding: "bound",
      keyId: key.keyId,
      email: spec.email,
      signedInAt: "2026-11-20T08:00:00.000Z",
    },
    client: { client: { clientId: "synthetic-client.apps.googleusercontent.com" }, source: "account" },
    scopes: scopesFor(level),
  });
  return {
    type: "oauth",
    methodID: "google",
    refresh: `synthetic-refresh-${alias}`,
    access: "",
    expires: 0,
    metadata,
  };
}

const STDIO_ENV = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"] as const;

function setHostEnv(stateHome: string, dataHome: string, configHome: string, cacheHome: string): void {
  process.env.XDG_STATE_HOME = stateHome;
  process.env.XDG_DATA_HOME = dataHome;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.XDG_CACHE_HOME = cacheHome;
}

function restoreHostEnv(previous: Record<(typeof STDIO_ENV)[number], string | undefined>): void {
  for (const key of STDIO_ENV) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
}

let runtimePromise: Promise<{ readonly plugin: { id: string; setup: (context: unknown) => Promise<unknown> | unknown }; readonly sdk: any }> | undefined;
const runtimeRoot = mkdtempSync(join(tmpdir(), "bigquery-host-runtime-"));

async function runtimeModules() {
  if (runtimePromise === undefined) {
    runtimePromise = (async () => {
      const previous = Object.fromEntries(STDIO_ENV.map((key) => [key, process.env[key]])) as Record<(typeof STDIO_ENV)[number], string | undefined>;
      const root = runtimeRoot;
      for (const dir of ["state", "data", "config", "cache"]) mkdirSync(join(root, dir), { recursive: true });
      setHostEnv(join(root, "state"), join(root, "data"), join(root, "config"), join(root, "cache"));
      try {
        const [{ default: plugin }, sdk] = await Promise.all([
          import(pathToFileURL(ENTRY).href) as Promise<{ default: { id: string; setup: (context: unknown) => Promise<unknown> | unknown } }>,
          import(pathToFileURL(SDK).href) as Promise<any>,
        ]);
        return { plugin, sdk };
      } finally {
        restoreHostEnv(previous);
      }
    })();
  }
  return await runtimePromise;
}

export function cleanupHostRuntime(): void {
  rmSync(runtimeRoot, { recursive: true, force: true });
}

async function untilActive(host: any, directory: string, pluginId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const listed = await host.plugin.list({ location: { directory } }).catch(() => ({ data: [] }));
    if (Array.isArray(listed?.data) && listed.data.some((entry: { id?: string }) => entry.id === pluginId)) return;
    if (Date.now() > deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function createRealHost(input: HostOptions): Promise<RealHost> {
  const { plugin, sdk } = await runtimeModules();
  const previousEnv = Object.fromEntries(STDIO_ENV.map((key) => [key, process.env[key]])) as Record<(typeof STDIO_ENV)[number], string | undefined>;
  setHostEnv(input.workspace.stateHome, input.workspace.dataHome, input.workspace.configHome, input.workspace.cacheHome);
  const previousFetch = globalThis.fetch;
  const pluginId = input.pluginId ?? plugin.id;
  const wrapper = {
    id: plugin.id,
    setup: async (context: unknown) => {
      const real = context as Record<string, unknown>;
      const integration = real["integration"] as Record<string, unknown> | undefined;
      const connection = {
        async active(integrationID: string) {
          const alias = aliasOfIntegration(integrationID);
          return input.workspace.credentials.has(alias) ? { id: `synthetic-conn-${alias}`, type: "credential" } : undefined;
        },
        async resolve(connectionValue: unknown) {
          const id = (connectionValue as { id?: string } | undefined)?.id ?? "";
          const alias = id.startsWith("synthetic-conn-") ? id.slice("synthetic-conn-".length) : aliasOfIntegration(id);
          return credentialFor(input.workspace, alias);
        },
        async status() {
          return undefined;
        },
      };
      const integrationProxy =
        integration === undefined
          ? undefined
          : new Proxy(integration, {
              get(target, field) {
                if (field === "connection") return connection;
                const value = Reflect.get(target, field);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
      const proxy = new Proxy(real, {
        get(target, property) {
          if (property === "options") return input.options;
          if (property === "integration" && integrationProxy !== undefined) return integrationProxy;
          return Reflect.get(target, property);
        },
      });
      globalThis.fetch = input.backend.fetch;
      try {
        return await plugin.setup(proxy);
      } finally {
        globalThis.fetch = previousFetch;
      }
    },
  };
  const directory = input.workspace.root;
  const host = await sdk.OpenCode.create({
    plugins: [wrapper],
    config: { directory },
    app: { name: "opencode", version: "2.6.7" },
    log: { level: "error", emit: () => undefined },
  });
  const session = await host.sessions.create({
    location: { directory },
    agent: "build",
    permissions: [...(input.sessionRules ?? [])],
  });
  await host.sessions.prompt({ sessionID: session.id, text: "activate the real host suite", delivery: "queue" }).catch(() => undefined);
  await untilActive(host, directory, pluginId);
  const asked: AskedPermission[] = [];
  let disposed = false;

  return {
    host,
    sessionID: session.id,
    asked,
    async call(method, callInput, decision = "approve") {
      let active = true;
      const seen = new Set<string>();
      const loop = (async () => {
        while (active) {
          const listed = await host.permission.list({ sessionID: session.id }).catch(() => []);
          const rows: any[] = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : [];
          for (const row of rows) {
            if (typeof row?.id !== "string" || seen.has(row.id)) continue;
            seen.add(row.id);
            asked.push({
              id: row.id,
              action: typeof row.action === "string" ? row.action : "",
              resources: Array.isArray(row.resources) ? row.resources.filter((item: unknown): item is string => typeof item === "string") : [],
              decision,
            });
            await host.permission
              .reply({
                sessionID: session.id,
                requestID: row.id,
                decision: decision === "approve" ? "once" : "reject",
                ...(decision === "deny" ? { message: "The person declined this call." } : {}),
              })
              .catch(() => undefined);
          }
          if (active) await new Promise((resolve) => setTimeout(resolve, 2));
        }
      })();
      try {
        const answer = await host.rpc.call({
          rpcID: pluginId,
          method,
          input: { sessionID: session.id, input: callInput },
          location: { directory },
        });
        const output = answer !== null && typeof answer === "object" && "output" in answer ? (answer as { output: unknown }).output : answer;
        return { ok: true, output };
      } catch (error) {
        const record = error as { data?: { code?: string; message?: string }; code?: string; message?: string; type?: string };
        return {
          ok: false,
          code: record?.data?.code ?? record?.code ?? (typeof record?.type === "string" ? record.type : "UNAVAILABLE"),
          message: record?.message ?? String(error),
        };
      } finally {
        active = false;
        await loop.catch(() => undefined);
      }
    },
    async close() {
      if (disposed) return;
      disposed = true;
      await host.close();
      restoreHostEnv(previousEnv);
      globalThis.fetch = previousFetch;
    },
  };
}
