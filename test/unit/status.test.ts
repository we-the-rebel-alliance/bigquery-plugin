import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createHandlers } from "../../src/handlers/index.js";
import { version } from "../../src/manifest.js";
import { harness, testCall } from "../support/harness.js";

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
      hostVersion: "2.5.1",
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
});
