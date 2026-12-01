// GHSA-ghv9-86vm-4v8m: a cross-spawn before 7.1.2 lets a batch file on Windows inject a command. Every @opencode 2.4.1
// package pins cross-spawn 7.0.6 exactly, so no dependency bump reaches it and package.json's `overrides` entry is what
// moves every copy. This reads the lockfile npm installs from, so a lock that slips back below 7.1.2 fails here.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const LOCK = new URL("../../package-lock.json", import.meta.url);
/** The fixed release the organisation asks for: cross-spawn 7.1.2, the newest 7.x. */
const FLOOR: readonly [number, number, number] = [7, 1, 2];

interface LockPackage {
  readonly version?: string;
}
interface Lockfile {
  readonly packages?: Readonly<Record<string, LockPackage>>;
}

/** A version's major, minor and patch, so that 7.10.0 sorts above 7.9.0. */
function numbered(version: string): [number, number, number] {
  const [major, minor, patch] = version.split("-")[0]?.split(".").map(Number) ?? [];
  return [major ?? 0, minor ?? 0, patch ?? 0];
}

/** Whether `version` sorts below `floor`. */
function below(version: string, floor: readonly [number, number, number]): boolean {
  const found = numbered(version);
  for (let at = 0; at < floor.length; at += 1) {
    if (found[at] !== floor[at]) return (found[at] ?? 0) < (floor[at] ?? 0);
  }
  return false;
}

describe("supply chain", () => {
  test("every cross-spawn in the lockfile is 7.1.2 or later, past GHSA-ghv9-86vm-4v8m", () => {
    const lock = JSON.parse(readFileSync(LOCK, "utf8")) as Lockfile;
    const found = Object.entries(lock.packages ?? {})
      .filter(([path]) => /(^|\/)node_modules\/cross-spawn$/.test(path))
      .map(([path, entry]) => ({ path, version: entry.version ?? "" }));
    expect(
      found.length,
      "the lockfile resolves no cross-spawn; delete this test and package.json's overrides entry with it",
    ).toBeGreaterThan(0);
    for (const { path, version } of found) {
      expect(below(version, FLOOR), `${path} resolves cross-spawn ${version}`).toBe(false);
    }
  });
});
