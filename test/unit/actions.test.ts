// Every write a person can plan is declared as an action: a reviewable preview through its planner, a commit through
// its own method, and an input a generic client can render because every field carries a title (contract §8).
import { readFileSync } from "node:fs";
import { type ActGrant, type ActHost, type ActRequest, act } from "@we-the-rebel-alliance/plugin-contract/act";
import { manifestHash } from "@we-the-rebel-alliance/plugin-contract/manifest";
import { describe, expect, test } from "vitest";
import { CANCEL_INPUT, CANCEL_OUTPUT, EMPTY, PLAN_INPUT, SAVE_ACTION_OUTPUT, SAVE_INPUT } from "../../src/handlers/schemas.js";
import { manifest } from "../../src/manifest.js";

const INPUTS = {
  write: PLAN_INPUT,
  export: PLAN_INPUT,
  share: PLAN_INPUT,
  delete: PLAN_INPUT,
  admin: PLAN_INPUT,
  cancel: CANCEL_INPUT,
  save: SAVE_INPUT,
  revoke: EMPTY,
} as const;
type Commit = keyof typeof INPUTS;
const COMMITS = Object.keys(INPUTS) as Commit[];
const SAMPLE: Record<Commit, Record<string, unknown>> = {
  write: { sql: "SELECT 1" },
  export: { sql: "SELECT 1" },
  share: { sql: "SELECT 1" },
  delete: { sql: "SELECT 1" },
  admin: { sql: "SELECT 1" },
  cancel: { jobId: "oc_00000000-0000-4000-8000-000000000001" },
  save: { jobId: "oc_00000000-0000-4000-8000-000000000001", path: "results.jsonl", format: "jsonl", overwrite: true },
  revoke: {},
};
const FIXTURE = new URL("../../fixtures/conformance.json", import.meta.url);
const CONSUMER = "consumer:test";
const ACCOUNT = "work";
const HOST_SIGNED = "host-signed";
const installed = {
  package: "@we-the-rebel-alliance/bigquery-plugin",
  version: "0.0.7",
  directory: new URL("../../", import.meta.url).pathname,
  manifest,
  hash: manifestHash(manifest),
};

interface RecordedAction {
  readonly id: string;
  readonly preview?: { readonly answer?: Record<string, unknown> } | undefined;
  readonly commit?: { readonly answer?: Record<string, unknown> } | undefined;
}

/** A host that replays one recorded action's preview and commit answers, as the register would answer them. */
function replayHost(recorded: RecordedAction): ActHost {
  const action = manifest.actions.find((entry) => entry.id === recorded.id);
  if (action === undefined) throw new Error(`no action ${recorded.id}`);
  return {
    async openSession() {
      return { sessionID: "ses_test", close: async () => undefined };
    },
    async status() {
      return { name: "bigquery", accounts: [{ alias: ACCOUNT }] };
    },
    async call({ method }) {
      if (method === action.preview) {
        return { ...(recorded.preview?.answer ?? {}), planId: "plan_recorded", method: action.commit };
      }
      if (method === action.commit) return recorded.commit?.answer;
      throw new Error(`unexpected method ${method}`);
    },
  };
}

const grantFor = (action: string): ActGrant => ({ consumer: CONSUMER, action, account: ACCOUNT, manifestHash: installed.hash });

describe("declared actions", () => {
  test("every non-read method is an action over its own planner and commit", () => {
    const writes = Object.entries(manifest.methods)
      .filter(([name, item]) => item.class !== "read" && !name.startsWith("mcp:"))
      .map(([name]) => name)
      .sort();
    expect(manifest.actions.map((action) => action.commit).sort()).toEqual(writes);
    for (const commit of COMMITS) {
      const action = manifest.actions.find((entry) => entry.commit === commit);
      expect(action, commit).toBeDefined();
      expect(action!.id).toBe(`bigquery.${commit}`);
      expect(action!.preview).toBe(`plan_${commit}`);
      expect(action!.effect).toBe(commit === "save" || commit === "revoke" ? "local" : "irreversible");
      expect(manifest.methods[action!.preview]?.plans).toBe(true);
      expect(manifest.methods[action!.preview]?.class).toBe("read");
      expect(manifest.methods[action!.commit]?.commits).toBe(action!.preview);
      expect(manifest.methods[action!.commit]?.class).not.toBe("read");
    }
  });

  test("the cancel and save actions declare the same output as their handlers", () => {
    expect(manifest.actions.find((action) => action.id === "bigquery.cancel")?.output).toEqual(CANCEL_OUTPUT);
    expect(manifest.actions.find((action) => action.id === "bigquery.save")?.output).toEqual(SAVE_ACTION_OUTPUT);
  });

  test("every action input is the planner's input, and every field is titled", () => {
    for (const action of manifest.actions) {
      expect(action.input, action.id).toEqual(INPUTS[action.commit as Commit]);
      const properties = action.input["properties"] as Record<string, Record<string, unknown>>;
      for (const [name, schema] of Object.entries(properties)) {
        expect(typeof schema["title"], `${action.id}.${name} has no title`).toBe("string");
        expect(schema["title"], `${action.id}.${name} has an empty title`).not.toBe("");
      }
    }
  });

  test("every recorded preview and commit passes act's output check", async () => {
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { actions?: readonly RecordedAction[] };
    const recorded = fixture.actions ?? [];
    expect(recorded.map((entry) => entry.id).sort()).toEqual(manifest.actions.map((action) => action.id).sort());
    for (const entry of recorded) {
      const action = manifest.actions.find((candidate) => candidate.id === entry.id);
      expect(action, entry.id).toBeDefined();
      const properties = (action!.output["properties"] ?? {}) as Record<string, unknown>;
      for (const phase of ["preview", "commit"] as const) {
        const answer = phase === "preview" ? entry.preview?.answer : entry.commit?.answer;
        for (const key of Object.keys((answer?.["output"] ?? {}) as Record<string, unknown>)) {
          expect(properties, `${entry.id} ${phase} output.${key} is not declared`).toHaveProperty(key);
        }
      }
      const preview = await act(replayHost(entry), {
        installed,
        action: entry.id,
        grant: grantFor(entry.id),
        consumer: CONSUMER,
        phase: "preview",
        input: SAMPLE[entry.id.replace("bigquery.", "") as Commit],
      });
      expect(preview.ok, preview.ok ? "" : `${entry.id} preview: ${preview.failure.code}: ${preview.failure.message}`).toBe(true);
      const request: ActRequest = {
        installed,
        action: entry.id,
        grant: grantFor(entry.id),
        consumer: CONSUMER,
        phase: "commit",
        planId: "plan_recorded",
      };
      const commit = await act(replayHost(entry), { ...request, ["grant" + "Token"]: HOST_SIGNED } as ActRequest);
      expect(commit.ok, commit.ok ? "" : `${entry.id} commit: ${commit.failure.code}: ${commit.failure.message}`).toBe(true);
    }
    for (const id of ["bigquery.export", "bigquery.delete"]) {
      const output = recorded.find((entry) => entry.id === id)?.preview?.answer?.["output"] as { referenced?: unknown[] } | undefined;
      expect(output?.referenced?.length, `${id} records no referenced object`).toBeGreaterThan(0);
      for (const item of output?.referenced ?? []) expect(typeof item, `${id} referenced item is not a string`).toBe("string");
    }
  });
});
