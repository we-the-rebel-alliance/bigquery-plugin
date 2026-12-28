import { describe, expect, test } from "vitest";
import { type AccountsContext, createPluginAccounts } from "../../src/accounts.js";
import { createHandlers } from "../../src/handlers/index.js";
import { manifest, version } from "../../src/manifest.js";
import { loadOptions } from "../../src/options.js";
import { harness, testCall } from "../support/harness.js";

function memoryStorage() {
  const map = new Map<string, unknown>();
  return {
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

function fakeContext(storage?: ReturnType<typeof memoryStorage>) {
  const integrations = new Map<string, unknown>();
  let reloads = 0;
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
            },
          },
          remove(id: string) {
            integrations.delete(id);
          },
        };
        callback(editor);
        return { async dispose() {} };
      },
      async reload() {
        reloads += 1;
      },
    },
    mcp: {
      async transform(callback) {
        callback({ add() {}, set() {}, remove() {} });
        return { async dispose() {} };
      },
      async reload() {
        reloads += 1;
      },
    },
    ...(storage === undefined ? {} : { storage }),
  };
  return { context, integrations, reloads: () => reloads };
}

describe("dynamic accounts", () => {
  test("adds, lists, isolates and removes dynamic aliases live with strict outputs", async () => {
    const storage = memoryStorage();
    const fake = fakeContext(storage);
    const options = loadOptions({ accounts: { work: { billingProject: "alpha-analytics" } } });
    const removed: string[] = [];
    const seenModesDuringRemove: (string | undefined)[] = [];
    const capturedSnapshots: string[] = [];
    const problems: string[] = [];
    const controller = createPluginAccounts({
      context: fake.context,
      options,
      fetch: globalThis.fetch,
      stateDir: "/tmp/bigquery-dynamic-test",
      onProblemsChanged: (next) => problems.splice(0, problems.length, ...next),
      beforeAccountRemoved: async (alias) => {
        capturedSnapshots.push(alias);
        return { integrationID: `bigquery-${alias}`, connection: { id: `conn-${alias}`, type: "credential" }, marker: `key-${alias}` };
      },
      onAccountRemoved: async (alias, snapshot) => {
        removed.push(alias);
        seenModesDuringRemove.push(options.accounts?.[alias]?.mode);
        if (options.accounts?.[alias]?.mode === "interactive") {
          expect(snapshot?.marker).toBe(`key-${alias}`);
        }
      },
    });
    await controller.sync();

    // Reserved "default" alias is refused.
    await expect(controller.add({ alias: "default" })).rejects.toMatchObject({ code: "INPUT_INVALID" });
    // Invalid profiles (including disallowed fields and token mode) are refused before persisting.
    await expect(controller.add({ profile: { mode: "token" } })).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await expect(controller.add({ profile: { mode: "token", tokenEnv: "BQ_DYNAMIC_TOKEN" } })).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await expect(controller.add({ profile: { billingProject: "beta-analytics" } })).rejects.toMatchObject({ code: "INPUT_INVALID" });

    // Opaque alias generation + strict output (no undefined optional fields).
    const first = await controller.add({});
    expect(first.alias).toMatch(/^a[0-9a-f]{12}$/);
    expect("label" in first).toBe(false);
    expect("ownerId" in first).toBe(false);
    expect(first.problems).toEqual([]);

    const second = await controller.add({
      alias: "a111111111111",
      profile: { mode: "interactive" },
      label: "Beta",
      ownerId: "mailto:beta@example.test",
    });
    expect(second.alias).toBe("a111111111111");
    expect(second.label).toBe("Beta");
    expect(second.ownerId).toBe("mailto:beta@example.test");
    expect(second.problems).toEqual([]);
    expect(options.accounts?.[first.alias]).toEqual({ mode: "interactive", level: "read" });
    expect(options.accounts?.["a111111111111"]).toEqual({ mode: "interactive", level: "read" });

    // Handlers read live profiles immediately without restarting.
    const h = harness();
    h.auth.signedIn.add(first.alias);
    h.auth.signedIn.add("a111111111111");
    const handlers = createHandlers({
      manifest,
      ports: h.ports,
      options,
      version,
      hostVersion: "2.6.7",
      accountProblems: problems,
      getProfiles: () => controller.profiles(),
      addAccount: (input) => controller.add(input),
      removeAccount: (input) => controller.remove(input),
    });
    const listed = (await handlers.accounts_list!.run({}, testCall("work"))) as { accounts: Array<{ account: string }> };
    expect(listed.accounts.map((entry) => entry.account).sort()).toEqual([first.alias, "a111111111111", "work"].sort());

    // Removing one alias leaves sibling and static accounts live.
    const drop = await controller.remove({ alias: first.alias });
    expect(drop.removed).toBe(true);
    expect(drop.alias).toBe(first.alias);
    expect(capturedSnapshots).toEqual([first.alias]);
    expect(removed).toEqual([first.alias]);
    expect(seenModesDuringRemove).toEqual(["interactive"]);
    expect(options.accounts?.[first.alias]).toBeUndefined();
    expect(options.accounts?.["a111111111111"]).toBeDefined();
    expect(options.accounts?.["work"]).toBeDefined();

    // Re-adding the removed alias with an allowed interactive profile succeeds cleanly.
    const readded = await controller.add({ alias: first.alias, profile: { mode: "interactive" } });
    expect(readded.alias).toBe(first.alias);
    expect(options.accounts?.[first.alias]).toEqual({ mode: "interactive", level: "read" });
    await controller.remove({ alias: first.alias });
    expect(options.accounts?.[first.alias]).toBeUndefined();

    // Removing an unknown alias propagates ACCOUNT_UNKNOWN; removing a static alias fails.
    await expect(controller.remove({ alias: "nosuchalias" })).rejects.toMatchObject({ code: "ACCOUNT_UNKNOWN" });
    await expect(controller.remove({ alias: "work" })).rejects.toMatchObject({ code: "INPUT_INVALID" });

    // Accounts add/remove RPC handlers return strict shapes without undefined fields.
    const rpcAdded = (await handlers.accounts_add!.run({ profile: {} }, testCall("work"))) as Record<string, unknown>;
    expect(String(rpcAdded["alias"])).toMatch(/^a[0-9a-f]{12}$/);
    expect("label" in rpcAdded).toBe(false);
    expect("ownerId" in rpcAdded).toBe(false);
    const rpcRemoved = (await handlers.accounts_remove!.run({ alias: String(rpcAdded["alias"]) }, testCall("work"))) as Record<string, unknown>;
    expect(rpcRemoved["removed"]).toBe(true);

    await controller.dispose();
    await expect(controller.add({})).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  test("syncs live options.accounts even if onAccountRemoved throws", async () => {
    const storage = memoryStorage();
    const fake = fakeContext(storage);
    const options = loadOptions({ accounts: { work: { billingProject: "alpha-analytics" } } });
    const controller = createPluginAccounts({
      context: fake.context,
      options,
      fetch: globalThis.fetch,
      stateDir: "/tmp/bigquery-dynamic-throw",
      onAccountRemoved: async () => {
        throw new Error("boom");
      },
    });
    await controller.sync();
    const added = await controller.add({});
    expect(options.accounts?.[added.alias]).toBeDefined();
    await expect(controller.remove({ alias: added.alias })).rejects.toThrow("boom");
    expect(options.accounts?.[added.alias]).toBeUndefined();
    expect(controller.profiles().some((profile) => profile.alias === added.alias)).toBe(false);
    await controller.dispose();
  });

  test("falls back cleanly when host provides no storage", async () => {
    const fake = fakeContext(undefined);
    const options = loadOptions({ accounts: { work: { billingProject: "alpha-analytics" } } });
    const controller = createPluginAccounts({
      context: fake.context,
      options,
      fetch: globalThis.fetch,
      stateDir: "/tmp/bigquery-dynamic-nostorage",
    });
    await controller.sync();
    expect(controller.profiles()).toEqual([{ alias: "work", profile: { mode: "interactive", billingProject: "alpha-analytics" } }]);
    await expect(controller.add({})).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await expect(controller.remove({ alias: "work" })).rejects.toMatchObject({ code: "INPUT_INVALID" });
    await controller.dispose();
  });
});
