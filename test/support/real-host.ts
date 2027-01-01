// Runs the committed bundle in a fresh child process on the pinned embedded SDK host, with a clean environment,
// scoped SDK directories under the test workspace, no network fetch and the host's own permission questions answered
// through permission.list/reply. The parent owns the synthetic BigQuery backend and credentials, so job state is
// independently readable and each "restart" really starts a new process with fresh module state.
import { type ChildProcess, fork } from "node:child_process";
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
const CHILD = fileURLToPath(new URL("./real-host-child.mjs", import.meta.url));

export interface CredentialSpec {
  readonly alias: string;
  email: string;
  readonly level: "read" | "write";
}

export interface HostWorkspace {
  readonly root: string;
  readonly home: string;
  readonly tmp: string;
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
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const stateHome = join(root, "state");
  const dataHome = join(root, "data");
  const configHome = join(root, "config");
  const cacheHome = join(root, "cache");
  for (const dir of [root, home, tmp, stateHome, dataHome, configHome, cacheHome]) mkdirSync(dir, { recursive: true });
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
    home,
    tmp,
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
  readonly entry?: string | undefined;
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

export interface CallOptions {
  /** Drop the RPC reply after the host has accepted and completed the call. */
  readonly loseReply?: boolean;
  /** When set, the child verifies the exact ask before replying and parent dispatch waits for that reply. */
  readonly expectedAsk?: {
    readonly action: string;
    readonly resources: readonly string[];
    readonly decision?: "approve" | "deny";
  };
}

export interface RealHostInspection {
  readonly offlineRequests: readonly string[];
  readonly integrations: unknown;
  readonly dynamicAccounts: unknown;
}

export interface RealHost {
  readonly pid: number;
  readonly sessionID: string;
  readonly asked: AskedPermission[];
  call(method: string, input: Record<string, unknown>, decision?: "approve" | "deny", options?: CallOptions): Promise<HostAnswer>;
  inspect(): Promise<RealHostInspection>;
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

function cleanEnvironment(workspace: HostWorkspace): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: workspace.home,
    TMPDIR: workspace.tmp,
    TMP: workspace.tmp,
    TEMP: workspace.tmp,
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    XDG_STATE_HOME: workspace.stateHome,
    XDG_DATA_HOME: workspace.dataHome,
    XDG_CONFIG_HOME: workspace.configHome,
    XDG_CACHE_HOME: workspace.cacheHome,
    OPENCODE_TEST_HOME: workspace.home,
    OPENCODE_DISABLE_FREE_MODELS: "true",
  };
}

interface ErrorDetail {
  readonly message?: string;
  readonly code?: string;
  readonly stack?: string;
}

function errorText(detail: ErrorDetail | undefined, stderr: string): string {
  if (detail === undefined) return "the real-host child reported no error detail";
  const where = stderr.trim() === "" ? "" : `\nchild stderr:\n${stderr.trim()}`;
  return `${detail.code !== undefined ? `${detail.code}: ` : ""}${detail.message ?? "unknown error"}${where}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export async function createRealHost(input: HostOptions): Promise<RealHost> {
  const workspace = input.workspace;
  const child: ChildProcess = fork(CHILD, [input.entry ?? ENTRY, SDK], {
    cwd: workspace.root,
    env: cleanEnvironment(workspace),
    execArgv: [],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  if (child.pid === undefined) throw new Error("the real-host child did not start with a pid");
  const pid = child.pid;
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr = `${stderr}${String(chunk)}`.slice(-8000);
  });

  const asked: AskedPermission[] = [];
  let nextCall = 0;
  let nextInspection = 0;
  let activeCall: { readonly id: number; expectedAsk?: CallOptions["expectedAsk"]; completed: boolean } | undefined;
  const pendingCalls = new Map<number, { readonly resolve: (answer: HostAnswer) => void; readonly reject: (error: Error) => void }>();
  const pendingInspections = new Map<number, { readonly resolve: (answer: RealHostInspection) => void; readonly reject: (error: Error) => void }>();

  let readyResolve!: (value: { readonly sessionID: string }) => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<{ readonly sessionID: string }>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let closeResolve!: (value: { readonly ok: boolean; readonly error?: ErrorDetail }) => void;
  const closed = new Promise<{ readonly ok: boolean; readonly error?: ErrorDetail }>((resolve) => {
    closeResolve = resolve;
  });
  let isReady = false;
  let closedSettled = false;
  let closeRequested = false;

  const failPending = (error: Error): void => {
    if (!isReady) readyReject(error);
    for (const pending of pendingCalls.values()) pending.reject(error);
    pendingCalls.clear();
    for (const pending of pendingInspections.values()) pending.reject(error);
    pendingInspections.clear();
    if (!closedSettled) {
      closedSettled = true;
      closeResolve({ ok: false, error: { message: error.message } });
    }
  };

  child.on("error", (error) => {
    failPending(new Error(`the real-host child failed: ${error.message}${stderr.trim() === "" ? "" : `\nchild stderr:\n${stderr.trim()}`}`));
  });
  child.on("exit", (code, signal) => {
    if (closedSettled) return;
    const detail = signal ?? code;
    const error = new Error(
      `the real-host child exited before ${closeRequested ? "closing" : "completing"} (${String(detail)})${stderr.trim() === "" ? "" : `\nchild stderr:\n${stderr.trim()}`}`,
    );
    failPending(error);
  });

  const send = (message: Record<string, unknown>): void => {
    if (child.connected !== true) throw new Error(`the real-host child is not connected${stderr.trim() === "" ? "" : `\nchild stderr:\n${stderr.trim()}`}`);
    child.send(message, (error) => {
      if (error !== null && error !== undefined) failPending(new Error(`sending to the real-host child failed: ${error.message}`));
    });
  };

  const answerParentRequest = async (kind: string, payload: Record<string, unknown>): Promise<unknown> => {
    if (kind === "fetch") {
      if (activeCall?.expectedAsk !== undefined && activeCall.completed !== true) {
        throw new Error(`provider dispatch ${String(payload["method"] ?? "GET")} ${String(payload["url"] ?? "")} happened before the completed permission ask for call ${activeCall.id}`);
      }
      const url = String(payload["url"] ?? "");
      const method = String(payload["method"] ?? "GET");
      const headers = asRecord(payload["headers"]) as Record<string, string>;
      const body = payload["body"];
      const response = await input.backend.fetch(url, {
        method,
        headers,
        ...(typeof body === "string" ? { body } : {}),
      });
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        body: await response.text(),
      };
    }
    if (kind === "active") {
      const alias = aliasOfIntegration(String(payload["integrationID"] ?? ""));
      return workspace.credentials.has(alias) ? { id: `synthetic-conn-${alias}`, type: "credential" } : null;
    }
    if (kind === "resolve") {
      const connection = asRecord(payload["connection"]);
      const id = typeof connection["id"] === "string" ? connection["id"] : "";
      const alias = id.startsWith("synthetic-conn-") ? id.slice("synthetic-conn-".length) : aliasOfIntegration(id);
      return credentialFor(workspace, alias) ?? null;
    }
    throw new Error(`the real-host child asked for an unknown parent request ${JSON.stringify(kind)}`);
  };

  child.on("message", (message: unknown) => {
    const record = asRecord(message);
    const type = record["type"];
    if (type === "request") {
      const id = typeof record["id"] === "number" ? record["id"] : -1;
      const kind = typeof record["kind"] === "string" ? record["kind"] : "";
      const payload = asRecord(record["payload"]);
      void (async () => {
        try {
          const value = await answerParentRequest(kind, payload);
          send({ type: "response", id, ok: true, value });
        } catch (error) {
          const detail = error instanceof Error ? error : new Error(String(error));
          send({ type: "response", id, ok: false, error: detail.message });
        }
      })();
      return;
    }
    if (type === "asked") {
      const entry = asRecord(record["entry"]);
      const row: AskedPermission = {
        id: String(entry["id"] ?? ""),
        action: String(entry["action"] ?? ""),
        resources: Array.isArray(entry["resources"]) ? entry["resources"].filter((item): item is string => typeof item === "string") : [],
        decision: entry["decision"] === "deny" ? "deny" : "approve",
      };
      asked.push(row);
      if (activeCall?.expectedAsk !== undefined) {
        if (row.action !== activeCall.expectedAsk.action || JSON.stringify(row.resources) !== JSON.stringify(activeCall.expectedAsk.resources)) {
          const pending = pendingCalls.get(activeCall.id);
          pending?.reject(new Error(`asked ${row.action} ${JSON.stringify(row.resources)} did not match expected ${activeCall.expectedAsk.action} ${JSON.stringify(activeCall.expectedAsk.resources)}`));
        }
      }
      return;
    }
    if (type === "permission-completed") {
      const id = typeof record["id"] === "number" ? record["id"] : -1;
      if (activeCall?.id === id && activeCall.expectedAsk !== undefined) {
        activeCall.completed = true;
      }
      return;
    }
    if (type === "ready") {
      isReady = true;
      readyResolve({ sessionID: String(record["sessionID"] ?? "") });
      return;
    }
    if (type === "init-error") {
      readyReject(new Error(errorText(asRecord(record["error"]) as ErrorDetail, stderr)));
      return;
    }
    if (type === "call-result") {
      const id = typeof record["id"] === "number" ? record["id"] : -1;
      const pending = pendingCalls.get(id);
      if (pending === undefined) return;
      pendingCalls.delete(id);
      if (activeCall?.id === id) activeCall = undefined;
      if (record["ok"] === true) pending.resolve(asRecord(record["answer"]) as unknown as HostAnswer);
      else pending.reject(new Error(errorText(asRecord(record["error"]) as ErrorDetail, stderr)));
      return;
    }
    if (type === "inspect-result") {
      const id = typeof record["id"] === "number" ? record["id"] : -1;
      const pending = pendingInspections.get(id);
      if (pending === undefined) return;
      pendingInspections.delete(id);
      if (record["ok"] === true) {
        const value = asRecord(record["value"]);
        pending.resolve({
          offlineRequests: Array.isArray(value["offlineRequests"]) ? value["offlineRequests"].filter((item): item is string => typeof item === "string") : [],
          integrations: value["integrations"],
          dynamicAccounts: value["dynamicAccounts"],
        });
      } else {
        pending.reject(new Error(errorText(asRecord(record["error"]) as ErrorDetail, stderr)));
      }
      return;
    }
    if (type === "closed") {
      closedSettled = true;
      closeResolve({
        ok: record["ok"] === true,
        ...(record["error"] === undefined ? {} : { error: asRecord(record["error"]) as ErrorDetail }),
      });
    }
  });

  try {
    send({
      type: "init",
      directory: workspace.root,
      options: input.options,
      sessionRules: [...(input.sessionRules ?? [])],
      ...(input.pluginId === undefined ? {} : { pluginId: input.pluginId }),
    });
    const started = await ready;
    let disposed = false;
    return {
      pid,
      sessionID: started.sessionID,
      asked,
      async call(method, callInput, decision = "approve", options = {}) {
        if (disposed) throw new Error("the real host has been closed");
        const id = ++nextCall;
        activeCall = { id, ...(options.expectedAsk === undefined ? {} : { expectedAsk: options.expectedAsk }), completed: false };
        return await new Promise<HostAnswer>((resolve, reject) => {
          pendingCalls.set(id, { resolve, reject });
          try {
            send({
              type: "call",
              id,
              method,
              input: callInput,
              decision,
              loseReply: options.loseReply === true,
              ...(options.expectedAsk === undefined ? {} : { expectedAsk: options.expectedAsk }),
            });
          } catch (error) {
            pendingCalls.delete(id);
            if (activeCall?.id === id) activeCall = undefined;
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
      async inspect() {
        if (disposed) throw new Error("the real host has been closed");
        const id = ++nextInspection;
        return await new Promise<RealHostInspection>((resolve, reject) => {
          pendingInspections.set(id, { resolve, reject });
          try {
            send({ type: "inspect", id });
          } catch (error) {
            pendingInspections.delete(id);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },
      async close() {
        if (disposed) return;
        disposed = true;
        closeRequested = true;
        try {
          send({ type: "close" });
          const result = await closed;
          if (!result.ok) throw new Error(errorText(result.error, stderr));
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
      },
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    throw error;
  }
}
