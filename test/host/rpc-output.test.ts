// The RPC output proof on OpenCode 2.4.1: `events_list` answers a populated page through the host's RPC door. Its
// page schema carries `pattern` keywords, and v0.4.1 is the contract release that attaches the Standard Schema validator
// to output schemas, so this call succeeds instead of answering `rpc.invalid_output`.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { fakeGoogle } from "../support/google.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = join(REPO, "dist", "index.js");
const TOKEN_ENV = ["BQ", "TOKEN"].join("_");
const TEST_TOKEN = ["test", "token"].join("-");
const originalFetch = globalThis.fetch;
const originalToken = process.env[TOKEN_ENV];

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalToken === undefined) delete process.env[TOKEN_ENV];
  else process.env[TOKEN_ENV] = originalToken;
});

/** The built plugin on the real 2.4.1 host, with a token account and the fake Google hosts behind its provider. */
async function createHost() {
  if (!existsSync(ENTRY)) throw new Error("dist/index.js is missing: run `npm run bundle` before the host test");
  const { default: plugin } = (await import(pathToFileURL(ENTRY).href)) as { default: { id: string; setup: (context: unknown) => unknown } };
  const wrapper = {
    id: plugin.id,
    setup: async (context: unknown) => {
      const real = context as Record<string, unknown>;
      const google = fakeGoogle();
      const before = globalThis.fetch;
      globalThis.fetch = google.fetch;
      try {
        const proxy = new Proxy(real, {
          get(target, property) {
            if (property === "options") {
              return {
                access: "all",
                accounts: { work: { mode: "token", tokenEnv: TOKEN_ENV, billingProject: "alpha-analytics" } },
              };
            }
            return Reflect.get(target, property);
          },
        });
        return await plugin.setup(proxy);
      } finally {
        globalThis.fetch = before;
      }
    },
  };
  const sdk = (await import(pathToFileURL(join(REPO, "node_modules", "@opencode", "sdk", "dist", "index.js")).href)) as typeof import("@opencode/sdk");
  const work = mkdtempSync(join(tmpdir(), "bigquery-rpc-"));
  const host = await sdk.OpenCode.create({
    plugins: [wrapper as never],
    config: { directory: work },
    app: { name: "opencode", version: "2.4.1" },
    log: { level: "error", emit: () => undefined },
  });
  const session = await host.sessions.create({ location: { directory: work }, agent: "build", permissions: [] });
  await host.sessions.prompt({ sessionID: session.id, text: "activate the RPC output test", delivery: "queue" }).catch(() => undefined);
  return { host, session, work };
}

describe("the built plugin's RPC output on the real 2.4.1 host", () => {
  test("events_list answers a populated page without rpc.invalid_output", async () => {
    process.env[TOKEN_ENV] = TEST_TOKEN;
    const { host, session, work } = await createHost();
    try {
      const answer = (await host.rpc
        .call({
          rpcID: "bigquery",
          method: "events_list",
          input: { sessionID: session.id, input: { source: "jobs", since: "2026-11-01T00:00:00Z" } },
          location: { directory: work },
        })
        .catch((error: unknown) => ({ output: undefined, error }))) as {
        output?: { source?: string; events?: unknown[] };
        error?: unknown;
      };
      expect(answer.error, String(answer.error)).toBeUndefined();
      expect(answer.output?.source).toBe("jobs");
      expect(answer.output?.events?.length).toBeGreaterThan(0);
    } finally {
      await host.close();
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);
});
