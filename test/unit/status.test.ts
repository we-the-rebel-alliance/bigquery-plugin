import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { version } from "../../src/manifest.js";
import { harness, testCall } from "../support/harness.js";

interface AccountEvent {
  readonly type: string;
  readonly source: string;
  readonly data: Readonly<Record<string, { readonly value: unknown }>>;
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
    expect(written.map((event) => [event.type, event.data["account"]?.value])).toEqual([
      ["account.signed_in.v1", "work"],
      ["account.signed_in.v1", "personal"],
      ["account.signed_out.v1", "work"],
    ]);
    expect(written.every((event) => event.source === `plugin://bigquery/${version}/local`)).toBe(true);
  });
});
