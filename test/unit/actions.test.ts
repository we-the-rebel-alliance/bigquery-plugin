// Every write a person can plan is declared as an action: a reviewable preview through its planner, a commit through
// its own method, and an input a generic client can render because every field carries a title (contract §8).
import { describe, expect, test } from "vitest";
import { PLAN_INPUT } from "../../src/handlers/schemas.js";
import { manifest } from "../../src/manifest.js";

const CHANGES = ["write", "export", "share", "delete", "admin"] as const;

describe("declared actions", () => {
  test("every change class is an action over its own planner and commit", () => {
    expect(manifest.actions.map((action) => action.commit).sort()).toEqual([...CHANGES].sort());
    for (const category of CHANGES) {
      const action = manifest.actions.find((entry) => entry.commit === category);
      expect(action, category).toBeDefined();
      expect(action!.id).toBe(`bigquery.${category}`);
      expect(action!.preview).toBe(`plan_${category}`);
      expect(action!.effect).toBe("irreversible");
      expect(manifest.methods[action!.preview]?.plans).toBe(true);
      expect(manifest.methods[action!.preview]?.class).toBe("read");
      expect(manifest.methods[action!.commit]?.commits).toBe(action!.preview);
      expect(manifest.methods[action!.commit]?.class).not.toBe("read");
    }
  });

  test("every action input is the planner's input, and every field is titled", () => {
    for (const action of manifest.actions) {
      expect(action.input, action.id).toEqual(PLAN_INPUT);
      const properties = action.input["properties"] as Record<string, Record<string, unknown>>;
      for (const [name, schema] of Object.entries(properties)) {
        expect(typeof schema["title"], `${action.id}.${name} has no title`).toBe("string");
        expect(schema["title"], `${action.id}.${name} has an empty title`).not.toBe("");
      }
    }
  });

  test("every action's output admits both the preview and the commit answer", () => {
    for (const action of manifest.actions) {
      expect(action.output["type"], action.id).toBe("object");
      expect(action.output["additionalProperties"], action.id).toBe(true);
      const properties = action.output["properties"] as Record<string, unknown>;
      for (const key of ["kind", "category", "targets", "bytes", "bound", "state", "job", "next"]) {
        expect(properties, `${action.id} has no ${key} field`).toHaveProperty(key);
      }
    }
  });
});
