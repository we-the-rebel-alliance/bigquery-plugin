import { describe, expect, test } from "vitest";
import { createSkillsSync } from "../../src/skills-sync.js";

describe("createSkillsSync", () => {
  test("ignores stale out-of-order status responses and stops after dispose", async () => {
    const applied: boolean[] = [];
    const resolvers: Array<(value: readonly { state: "ready" | "needs_sign_in" | "error" }[]) => void> = [];
    const sync = createSkillsSync({
      fetchStatuses: () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
      setConnected: (connected) => {
        applied.push(connected);
      },
    });

    sync.sync();
    sync.sync();
    expect(resolvers).toHaveLength(2);

    // Newer response arrives first.
    resolvers[1]!([{ state: "ready" }]);
    await Promise.resolve();
    await Promise.resolve();
    // Stale earlier response arrives second and must be ignored.
    resolvers[0]!([{ state: "needs_sign_in" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual([true]);

    // In-flight refresh resolving after dispose must be ignored.
    sync.sync();
    sync.dispose();
    resolvers[2]!([{ state: "needs_sign_in" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual([true]);
  });
});
