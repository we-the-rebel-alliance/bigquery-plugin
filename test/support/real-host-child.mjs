// One fresh process for the real embedded host. The parent owns the synthetic provider state and credentials; this
// child only runs the pinned SDK host, asks the parent for every provider request and credential, and answers the
// host's own permission questions. It never uses a real network and keeps its SDK paths inside the test workspace.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [entryPath, sdkPath] = process.argv.slice(2);
if (typeof entryPath !== "string" || typeof sdkPath !== "string") {
  process.stderr.write("real-host-child needs the plugin entry and the SDK entry paths\n");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offlineRequests = [];
const offlineFetch = async (input) => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
  offlineRequests.push(target);
  throw new Error(`the offline real-host SDK refused network access to ${target}`);
};

function describeError(error) {
  if (typeof error !== "object" || error === null) return { message: String(error) };
  const record = error;
  return {
    name: typeof record.name === "string" ? record.name : undefined,
    message: typeof record.message === "string" ? record.message : String(error),
    code: typeof record.code === "string" ? record.code : typeof record.data === "object" && record.data !== null && typeof record.data.code === "string" ? record.data.code : undefined,
    stack: typeof record.stack === "string" ? record.stack.slice(0, 2000) : undefined,
  };
}

let nextRequest = 0;
const waiting = new Map();
function requestParent(kind, payload) {
  const id = ++nextRequest;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    process.send({ type: "request", id, kind, payload });
  });
}

async function serializeFetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = {};
  if (input instanceof Request) input.headers.forEach((value, key) => (headers[key] = value));
  if (init?.headers !== undefined) new Headers(init.headers).forEach((value, key) => (headers[key] = value));
  let body;
  if (typeof init?.body === "string") body = init.body;
  else if (init?.body !== undefined && init.body !== null) body = await new Response(init.body).text();
  else if (input instanceof Request && method !== "GET" && method !== "HEAD") body = await input.clone().text();
  return { url, method, headers, ...(body === undefined ? {} : { body }) };
}

let host;
let sessionID;
let pluginId;
let directory;
let closing;
let capturedStorage;

async function activate(message) {
  directory = message.directory;
  mkdirSync(join(directory, "pty"), { recursive: true });
  const [{ default: plugin }, sdk] = await Promise.all([import(pathToFileURL(entryPath).href), import(pathToFileURL(sdkPath).href)]);
  pluginId = message.pluginId ?? plugin.id;
  const proxyFetch = async (input, init) => {
    if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const request = await serializeFetch(input, init);
    const response = await requestParent("fetch", request);
    return new Response(response.body, { status: response.status, headers: response.headers });
  };
  const wrapper = {
    id: plugin.id,
    setup: async (context) => {
      const real = context;
      if (real.storage !== undefined) capturedStorage = real.storage;
      const integration = real.integration;
      const connection = {
        async active(integrationID) {
          const value = await requestParent("active", { integrationID });
          return value ?? undefined;
        },
        async resolve(connectionValue) {
          const value = await requestParent("resolve", { connection: connectionValue });
          return value ?? undefined;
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
          if (property === "options") return message.options;
          if (property === "integration" && integrationProxy !== undefined) return integrationProxy;
          return Reflect.get(target, property);
        },
      });
      globalThis.fetch = proxyFetch;
      try {
        return await plugin.setup(proxy);
      } finally {
        globalThis.fetch = offlineFetch;
      }
    },
  };
  host = await sdk.OpenCode.create({
    plugins: [wrapper],
    config: { directory, project: false, claude: false },
    app: { name: "opencode", version: "2.6.7" },
    database: { path: join(directory, "opencode.db") },
    pty: { root: join(directory, "pty") },
    events: { persist: false },
    models: { fetch: false, snapshot: false },
    instructions: { claude: false },
    fs: { filewatcher: false, fff: false },
    fetch: offlineFetch,
    log: { level: "error", emit: (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`) },
  });
  const session = await host.sessions.create({
    location: { directory },
    agent: "build",
    permissions: [...(message.sessionRules ?? [])],
  });
  sessionID = session.id;
  await host.sessions.prompt({ sessionID, text: "activate the real host suite", delivery: "queue", resume: false });
  const deadline = Date.now() + 20_000;
  for (;;) {
    const listed = await host.plugin.list({ location: { directory } });
    const rows = Array.isArray(listed?.data) ? listed.data : [];
    if (rows.some((entry) => entry?.id === pluginId)) break;
    if (Date.now() > deadline) throw new Error(`plugin ${pluginId} did not activate within 20 seconds`);
    await sleep(25);
  }
  process.send({ type: "ready", sessionID, pluginId });
}

function rpcAnswer(error) {
  const code =
    error?.data?.code ?? error?.code ?? (typeof error?.type === "string" ? error.type : "UNAVAILABLE");
  return { ok: false, code, message: typeof error?.message === "string" ? error.message : String(error) };
}

async function invoke(method, input, decision, loseReply, callId, expectedAsk) {
  if (host === undefined || sessionID === undefined) throw new Error("the host is not active");
  let active = true;
  let loopError;
  let failLoop;
  const failure = new Promise((_, reject) => {
    failLoop = reject;
  });
  const seen = new Set();
  const loop = (async () => {
    try {
      while (active) {
        const listed = await host.permission.list({ sessionID });
        const rows = Array.isArray(listed) ? listed : Array.isArray(listed?.data) ? listed.data : [];
        for (const row of rows) {
          if (typeof row?.id !== "string" || seen.has(row.id)) continue;
          seen.add(row.id);
          const entry = {
            id: row.id,
            action: typeof row.action === "string" ? row.action : "",
            resources: Array.isArray(row.resources) ? row.resources.filter((item) => typeof item === "string") : [],
            decision,
          };
          if (expectedAsk !== null && expectedAsk !== undefined) {
            const action = String(expectedAsk.action ?? "");
            const resources = Array.isArray(expectedAsk.resources) ? expectedAsk.resources.map((item) => String(item)) : [];
            if (entry.action !== action || JSON.stringify(entry.resources) !== JSON.stringify(resources)) {
              throw new Error(
                `the permission ask ${entry.action} ${JSON.stringify(entry.resources)} does not match the completed call expectation ${action} ${JSON.stringify(resources)}`,
              );
            }
            if (expectedAsk.decision !== undefined && expectedAsk.decision !== decision) {
              throw new Error(`the permission decision ${decision} does not match the expected decision ${String(expectedAsk.decision)}`);
            }
          }
          process.send({ type: "asked", entry });
          await host.permission.reply({
            sessionID,
            requestID: row.id,
            decision: decision === "approve" ? "once" : "reject",
            ...(decision === "deny" ? { message: "The person declined this call." } : {}),
          });
          if (expectedAsk !== null && expectedAsk !== undefined) {
            process.send({ type: "permission-completed", id: callId, requestID: row.id, action: entry.action, resources: entry.resources, decision });
          }
        }
        if (active) await sleep(2);
      }
    } catch (error) {
      loopError = error;
      failLoop(error);
    }
  })();

  let answer;
  let rpcFailure;
  try {
    const pending = host.rpc.call({
      rpcID: pluginId,
      method,
      input: { sessionID, input },
      location: { directory },
    });
    const result = await Promise.race([pending, failure]);
    if (loseReply === true) {
      answer = { ok: false, code: "REPLY_LOST", message: "the reply was dropped after the host accepted the call" };
    } else {
      const output = result !== null && typeof result === "object" && "output" in result ? result.output : result;
      answer = { ok: true, output };
    }
  } catch (error) {
    if (loopError !== undefined && error === loopError) rpcFailure = error;
    else answer = rpcAnswer(error);
  } finally {
    active = false;
    await loop;
  }
  if (loopError !== undefined) throw loopError;
  if (rpcFailure !== undefined) throw rpcFailure;
  return answer;
}

async function closeHost() {
  if (closing !== undefined) return closing;
  closing = (async () => {
    if (host !== undefined) await host.close();
    process.send({ type: "closed", ok: true }, () => process.exit(0));
  })();
  try {
    await closing;
  } catch (error) {
    process.send({ type: "closed", ok: false, error: describeError(error) }, () => process.exit(1));
  }
}

process.on("message", (message) => {
  if (typeof message !== "object" || message === null) return;
  if (message.type === "response") {
    const pending = waiting.get(message.id);
    if (pending === undefined) return;
    waiting.delete(message.id);
    if (message.ok === true) pending.resolve(message.value);
    else pending.reject(new Error(typeof message.error === "string" ? message.error : "the host parent request failed"));
    return;
  }
  if (message.type === "init") {
    activate(message).catch((error) => {
      process.send({ type: "init-error", error: describeError(error) });
    });
    return;
  }
  if (message.type === "call") {
    invoke(message.method, message.input, message.decision, message.loseReply, message.id, message.expectedAsk)
      .then((answer) => process.send({ type: "call-result", id: message.id, ok: true, answer }))
      .catch((error) => process.send({ type: "call-result", id: message.id, ok: false, error: describeError(error) }));
    return;
  }
  if (message.type === "inspect") {
    const id = message.id;
    void (async () => {
      let integrations;
      let dynamicAccounts;
      try {
        integrations = host?.integration?.list === undefined ? null : await host.integration.list({ location: { directory } });
      } catch (error) {
        integrations = { error: describeError(error) };
      }
      try {
        dynamicAccounts = capturedStorage === undefined ? null : await capturedStorage.get("accounts.dynamic.v1");
      } catch (error) {
        dynamicAccounts = { error: describeError(error) };
      }
      process.send({ type: "inspect-result", id, ok: true, value: { offlineRequests: [...offlineRequests], integrations, dynamicAccounts } });
    })();
    return;
  }
  if (message.type === "close") {
    void closeHost();
  }
});

process.on("disconnect", () => {
  process.exit(1);
});
