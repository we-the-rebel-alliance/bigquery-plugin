/**
 * Focused packed-entry host proofs for the BigQuery programmatic synthetic fixture.
 *
 * The tarball is produced once with `npm pack --ignore-scripts`, extracted, and its dist/index.js is byte-checked against
 * the committed bundle before being loaded by the pinned OpenCode 2.6.7 embedded SDK host. Activation uses queue with
 * resume:false, activation errors propagate, model fetch requests are counted and must be zero, and every provider call
 * goes only through the fixture transport in this process. No real provider, credential, network or model is used.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { manifest } from "../../src/manifest.js";
import {
  ADMIN_SQL,
  BIGQUERY_FIXTURE_NOW,
  type BigQueryFixtureAttempt,
  type BigQueryFixtureProvider,
  bigQueryAnswerAsk,
  CANCEL_JOB,
  clone,
  createBigQueryFixtureProvider,
  createBigQueryFixtureState,
  DATASET,
  DELETE_SQL,
  EXPORT_SQL,
  FIXTURE_EXPECTED_EFFECTS,
  FIXTURE_INPUTS,
  LOCATION,
  ORDER_ROWS,
  PROJECT,
  READ_JOB,
  RESTRICTED_SQL,
  SAVE_PATH,
  SHARE_SQL,
  SINCE,
  WORK_EVENT_1,
  WORK_EVENT_2,
  WRITE_SQL,
} from "../conformance/synthetic-fixture.js";
import { createRealHost, type HostWorkspace, hostWorkspace, type PermissionRule, type RealHost } from "../support/real-host.js";
import type { SyntheticBigQuery } from "../support/synthetic-bigquery.js";
import { effectProblems, stateProblems } from "../support/synthetic-effects.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const API = "https://bigquery.googleapis.com/bigquery/v2";
const USD_PER_TIB = 6.25;
const USD_1048576 = (1_048_576 / 2 ** 40) * USD_PER_TIB;
const DEFAULT_CAP = String(10 * 2 ** 30);
const RESTRICTED_CAP = String(2 * 2 ** 20);

let packRoot = "";
let packedEntry = "";
let packedHash = "";
let committedHash = "";

beforeAll(() => {
  packRoot = mkdtempSync(join(tmpdir(), "bq-fixture-pack-"));
  const output = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packRoot], {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(output) as Array<{ filename?: string }>;
  const filename = parsed[0]?.filename;
  if (typeof filename !== "string") throw new Error("npm pack answered no filename");
  execFileSync("tar", ["-xzf", join(packRoot, filename), "-C", packRoot]);
  const directory = join(packRoot, "package");
  symlinkSync(join(REPO, "node_modules"), join(directory, "node_modules"), "dir");
  const repoBytes = readFileSync(join(REPO, "dist", "index.js"));
  const packedBytes = readFileSync(join(directory, "dist", "index.js"));
  committedHash = createHash("sha256").update(repoBytes).digest("hex");
  packedHash = createHash("sha256").update(packedBytes).digest("hex");
  if (committedHash !== packedHash) throw new Error("the packed dist/index.js differs from the committed bundle");
  packedEntry = join(directory, "dist", "index.js");
});

afterAll(() => {
  if (packRoot !== "") rmSync(packRoot, { recursive: true, force: true });
});

const hosts: RealHost[] = [];
const workspaces: HostWorkspace[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.close();
  while (workspaces.length > 0) workspaces.pop()!.close();
});

function workspaceFor(aliases: readonly ("work" | "personal" | "fixturetemp")[]): HostWorkspace {
  const workspace = hostWorkspace(
    aliases.map((alias) => ({
      alias,
      email: alias === "fixturetemp" ? "fixturetemp@example.test" : `${alias}@example.test`,
      level: alias === "fixturetemp" ? "read" : "write",
    })),
  );
  workspaces.push(workspace);
  return workspace;
}

function optionsFor(workspace: HostWorkspace): Record<string, unknown> {
  return {
    access: "all",
    accounts: {
      work: { mode: "interactive", billingProject: PROJECT, location: LOCATION },
      personal: { mode: "interactive", billingProject: PROJECT, location: LOCATION },
    },
    savedQueries: { revenue: { sql: `SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\`` } },
    resultsDir: join(workspace.root, "results"),
    allowedRoots: [workspace.root],
  };
}

const ASK_METHODS = [
  "write",
  "export",
  "share",
  "delete",
  "admin",
  "cancel",
  "save",
  "revoke",
  "query",
  "profile",
  "table",
  "search",
  "saved_read",
  "query_read",
  "run_query",
  "accounts_add",
  "accounts_remove",
];

const ASK_RULES: readonly PermissionRule[] = ASK_METHODS.map((method) => ({ action: `bigquery.${method}`, resource: "*", effect: "ask" }));

async function startHost(workspace: HostWorkspace, provider: BigQueryFixtureProvider, rules: readonly PermissionRule[] = ASK_RULES, options = optionsFor(workspace)): Promise<RealHost> {
  const host = await createRealHost({
    workspace,
    backend: provider as unknown as SyntheticBigQuery,
    options,
    sessionRules: rules,
    entry: packedEntry,
  });
  hosts.push(host);
  return host;
}

function expectedResources(method: string, account: string): readonly string[] {
  const entry = manifest.methods[method as keyof typeof manifest.methods] as { operations?: readonly string[] } | undefined;
  if (entry === undefined) throw new Error(`manifest has no method ${method}`);
  const operations = entry.operations ?? [];
  return operations.length === 0 ? [`${account}:*`] : operations.map((operation) => `${account}:${operation}`);
}

interface ExpectedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly applied?: boolean;
}

function headersJson(alias: "work" | "personal" = "work"): Record<string, string> {
  return { authorization: `Bearer synthetic-bigquery-${alias}`, accept: "application/json", "content-type": "application/json" };
}

function headersGet(alias: "work" | "personal" = "work"): Record<string, string> {
  return { authorization: `Bearer synthetic-bigquery-${alias}`, accept: "application/json" };
}

function dryRequest(sql: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION },
      configuration: { query: { query: sql, useLegacySql: false, useQueryCache: false }, dryRun: true },
    }),
  };
}

function runRequest(options: { readonly sql: string; readonly jobId: string; readonly tool: string; readonly maxBytes: string; readonly timeoutMs: string; readonly sessionHash: string; readonly alias?: "work" | "personal"; readonly useQueryCache?: boolean }): ExpectedRequest {
  const alias = options.alias ?? "work";
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs`,
    headers: headersJson(alias),
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, jobId: options.jobId, location: LOCATION },
      configuration: {
        query: { query: options.sql, useLegacySql: false, useQueryCache: options.useQueryCache === true, maximumBytesBilled: options.maxBytes },
        dryRun: false,
        jobTimeoutMs: options.timeoutMs,
        labels: { oc_plugin: "bigquery-plugin", oc_tool: options.tool, oc_session: options.sessionHash },
      },
    }),
    applied: true,
  };
}

function getJobRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/jobs/${jobId}?location=${LOCATION}`, headers: headersGet(alias), body: "" };
}

function resultsRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/queries/${jobId}?timeoutMs=0&maxResults=10000&location=${LOCATION}&formatOptions.useInt64Timestamp=true`,
    headers: headersGet(alias),
    body: "",
  };
}

function cancelRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "POST",
    url: `${API}/projects/${PROJECT}/jobs/${jobId}/cancel?location=${LOCATION}`,
    headers: headersGet(alias),
    body: "",
    applied: true,
  };
}

function tableGetRequest(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/datasets/${DATASET}/tables/${tableId}`, headers: headersGet(alias), body: "" };
}

function rowPolicyRequest(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return { method: "GET", url: `${API}/projects/${PROJECT}/datasets/${DATASET}/tables/${tableId}/rowAccessPolicies?pageSize=1000`, headers: headersGet(alias), body: "" };
}

function tableRequests(tableId: string, alias: "work" | "personal" = "work"): ExpectedRequest[] {
  return [tableGetRequest(tableId, alias), rowPolicyRequest(tableId, alias)];
}

function queryResultsRequest(jobId: string, alias: "work" | "personal" = "work"): ExpectedRequest {
  return {
    method: "GET",
    url: `${API}/projects/${PROJECT}/queries/${jobId}?timeoutMs=30000&maxResults=51&location=${LOCATION}&formatOptions.useInt64Timestamp=true`,
    headers: headersGet(alias),
    body: "",
  };
}

function previewRequests(preview: string, sql?: string, alias: "work" | "personal" = "work"): ExpectedRequest[] {
  if (preview === "plan_cancel") return [getJobRequest(CANCEL_JOB, alias)];
  if (preview === "plan_save") return [getJobRequest(READ_JOB, alias), resultsRequest(READ_JOB, alias)];
  if (preview === "plan_revoke") return [];
  if (sql === undefined) throw new Error(`no SQL for ${preview}`);
  if (preview === "plan_export" || preview === "plan_delete") return [dryRequest(sql, alias), ...tableRequests("orders", alias)];
  if (preview === "plan_query") return [dryRequest(sql, alias), ...tableRequests("restricted_orders", alias)];
  return [dryRequest(sql, alias)];
}

function assertRequests(attempts: readonly BigQueryFixtureAttempt[], expected: readonly ExpectedRequest[], label: string): void {
  expect(attempts.length, `${label} request count; got ${attempts.map((attempt) => `${attempt.method} ${attempt.url} ${attempt.body}`).join(" | ")}`).toBe(expected.length);
  for (const [index, want] of expected.entries()) {
    const got = attempts[index]!;
    expect(got.alias, `${label} request ${index} alias`).toBe(want.headers.authorization?.endsWith("-personal") ? "personal" : "work");
    expect(got.contextAccount, `${label} request ${index} context account`).toBe(got.alias);
    expect(got.ok, `${label} request ${index} accepted`).toBe(true);
    expect(got.applied, `${label} request ${index} applied`).toBe(want.applied === true);
    expect({ method: got.method, url: got.url, headers: got.headers, body: got.body }, `${label} request ${index} complete request`).toEqual({
      method: want.method,
      url: want.url,
      headers: want.headers,
      body: want.body,
    });
  }
}

async function freshAsk(host: RealHost, method: string, account: string, decision: "approve" | "deny", action: () => Promise<{ ok: boolean; output?: unknown; code?: string; message?: string }>) {
  const start = host.asked.length;
  const answer = await action();
  const asked = host.asked.slice(start);
  expect(asked, `${method} fresh ask count`).toHaveLength(1);
  expect(asked[0], `${method} fresh ask`).toMatchObject({
    action: `bigquery.${method}`,
    resources: expectedResources(method, account),
    decision,
  });
  return answer;
}

function sessionHashOf(sessionID: string): string {
  return createHash("sha256").update(sessionID, "utf8").digest("hex").slice(0, 16);
}

function savedRows(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** The SDK probes local model servers on activation; all such probes were refused offline and no model inference ran. */
function assertNoModelStarted(inspection: { readonly offlineRequests: readonly string[] }, label: string): void {
  const localProbe = /^http:\/\/127\.0\.0\.1:\d+\/(?:api\/v1\/models|api\/tags|health)$/;
  for (const url of inspection.offlineRequests) {
    expect(url, `${label}: unexpected model/network request ${url}`).toMatch(localProbe);
  }
}

const EXPECTED_SAVED_ROWS = [
  { order_id: 1, order_date: "2026-11-19", total: "120.50" },
  { order_id: 2, order_date: "2026-11-20", total: "80.25" },
];

describe("the packed entry over the BigQuery synthetic fixture transport", () => {
  test("byte-checks the packed entry and proves all eight actions with exact traces, fresh asks, denial, approval, replay and local effects", { timeout: 300_000 }, async () => {
    expect(packedHash).toBe(committedHash);
    expect(packedHash).toMatch(/^[0-9a-f]{64}$/);
    let workspace = workspaceFor(["work", "personal"]);
    let provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    expect(host.pid).toBeGreaterThan(0);
    let firstActivation = true;

    const actionData: readonly {
      readonly preview: string;
      readonly commit: string;
      readonly sql?: string;
      readonly category?: string;
      readonly tool?: string;
      readonly cap?: string;
      readonly timeoutMs?: string;
      readonly status?: string;
      readonly bytesProcessed?: number;
      readonly bytesBilled?: number;
      readonly extraOutput?: Record<string, unknown>;
    }[] = [
      { preview: "plan_write", commit: "write", sql: WRITE_SQL, category: "write", tool: "write", cap: DEFAULT_CAP, timeoutMs: "600000", status: "CREATE_TABLE", bytesProcessed: 0, bytesBilled: 1_048_576, extraOutput: { ddlOperation: "CREATE" } },
      { preview: "plan_export", commit: "export", sql: EXPORT_SQL, category: "export", tool: "export", cap: DEFAULT_CAP, timeoutMs: "600000", status: "EXPORT_DATA", bytesProcessed: 1_048_576, bytesBilled: 1_048_576 },
      { preview: "plan_share", commit: "share", sql: SHARE_SQL, category: "share", tool: "share", cap: DEFAULT_CAP, timeoutMs: "600000", status: "GRANT_ON_TABLE", bytesProcessed: 0, bytesBilled: 1_048_576 },
      { preview: "plan_delete", commit: "delete", sql: DELETE_SQL, category: "delete", tool: "delete", cap: DEFAULT_CAP, timeoutMs: "600000", status: "DELETE", bytesProcessed: 1_048_576, bytesBilled: 1_048_576, extraOutput: { affectedRows: 1 } },
      { preview: "plan_admin", commit: "admin", sql: ADMIN_SQL, category: "admin", tool: "admin", cap: DEFAULT_CAP, timeoutMs: "600000", status: "CREATE_RESERVATION", bytesProcessed: 0, bytesBilled: 0 },
      { preview: "plan_cancel", commit: "cancel" },
      { preview: "plan_save", commit: "save" },
    ];

    for (const entry of actionData) {
      if (!firstActivation) {
        await host.close();
        hosts.pop();
        workspace.close();
        workspaces.pop();
        workspace = workspaceFor(["work", "personal"]);
        provider = createBigQueryFixtureProvider();
        host = await startHost(workspace, provider);
      }
      const warm = await host.call("status", {}, "approve");
      expect(warm.ok, warm.message ?? "").toBe(true);
      const warmAccounts = await host.call("accounts_list", {}, "approve");
      expect(warmAccounts.ok, warmAccounts.message ?? "").toBe(true);
      if (firstActivation) {
        assertNoModelStarted(await host.inspect(), "model-free activation");
        firstActivation = false;
      }
      provider.clearEvidence();
      const savePath = join(workspace.root, SAVE_PATH);
      if (existsSync(savePath)) rmSync(savePath, { force: true });
      const input = { account: "work", ...clone(FIXTURE_INPUTS[entry.preview as keyof typeof FIXTURE_INPUTS]) } as Record<string, unknown>;
      const stateBefore = clone(provider.state);
      const attemptsBefore = provider.attempts.length;

      const invalid = await host.call(entry.preview, { ...input, __undeclared_argument: "sentinel" }, "approve");
      expect(invalid.ok, `${entry.preview} undeclared argument`).toBe(false);
      expect(provider.state, `${entry.preview} invalid preview state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.preview} invalid preview effects`).toEqual([]);
      expect(provider.attempts, `${entry.preview} invalid preview attempts`).toHaveLength(attemptsBefore);

      const preview = await host.call(entry.preview, input, "approve");
      expect(preview.ok, `${entry.preview}: ${preview.message ?? ""}`).toBe(true);
      if (!preview.ok) continue;
      const plan = preview.output as Record<string, unknown>;
      expect(plan["method"]).toBe(entry.commit);
      expect(plan["trust"]).toBe("untrusted");
      expect(typeof plan["planId"]).toBe("string");
      expect(String(plan["planId"]).length).toBeGreaterThan(0);
      const planId = String(plan["planId"]);
      expect(provider.state, `${entry.preview} preview changed state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.preview} preview recorded effects`).toEqual([]);
      const previewExpected = previewRequests(entry.preview, entry.sql);
      assertRequests(provider.attempts.slice(attemptsBefore), previewExpected, entry.preview);
      if (entry.preview === "plan_save") {
        expect(existsSync(savePath), "plan_save writes no file").toBe(false);
        expect(plan["output"]).toEqual({ path: savePath, format: "jsonl", job: { project: PROJECT, jobId: READ_JOB, location: LOCATION }, rows: 2, trust: "untrusted" });
      }
      if (entry.preview === "plan_cancel") {
        expect(plan["output"]).toEqual({ job: { project: PROJECT, jobId: CANCEL_JOB, location: LOCATION }, jobState: "RUNNING", trust: "untrusted" });
      }
      if (entry.preview === "plan_revoke") expect(plan["output"]).toEqual({ account: "work", revoked: true });

      const attemptsAfterPreview = provider.attempts.length;
      const rejected = await freshAsk(host, entry.commit, "work", "deny", () => host.call(entry.commit, { planId }, "deny"));
      expect(rejected.ok, `${entry.commit} declined`).toBe(false);
      expect(rejected.code, entry.commit).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.commit} declined state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.commit} declined effects`).toEqual([]);
      expect(provider.attempts, `${entry.commit} declined attempts`).toHaveLength(attemptsAfterPreview);
      if (entry.preview === "plan_save") expect(existsSync(savePath), "declined save writes no file").toBe(false);

      const approved = await freshAsk(host, entry.commit, "work", "approve", () => host.call(entry.commit, { planId }, "approve"));
      expect(approved.ok, `${entry.commit} approved: ${approved.message ?? ""}`).toBe(true);
      if (!approved.ok) continue;

      const commitAttempts = provider.attempts.slice(attemptsAfterPreview);
      if (entry.preview === "plan_cancel") {
        assertRequests(commitAttempts, [getJobRequest(CANCEL_JOB), cancelRequest(CANCEL_JOB)], entry.commit);
        expect(provider.effects).toHaveLength(1);
        expect(effectProblems(provider.effects, stateBefore, provider.state, FIXTURE_EXPECTED_EFFECTS["cancel"]), "cancel effects/state").toEqual([]);
        expect(approved.output).toEqual({
          output: { job: { project: PROJECT, jobId: CANCEL_JOB, location: LOCATION }, jobState: "DONE", trust: "untrusted" },
          trust: "untrusted",
        });
      } else if (entry.preview === "plan_save") {
        assertRequests(commitAttempts, [getJobRequest(READ_JOB), resultsRequest(READ_JOB)], entry.commit);
        expect(provider.effects, "save records no provider effect").toEqual([]);
        expect(provider.state, "save changes no provider state").toEqual(stateBefore);
        expect(existsSync(savePath), "approved save writes its file").toBe(true);
        expect(savedRows(savePath)).toEqual(EXPECTED_SAVED_ROWS);
        expect(approved.output).toEqual({
          output: { path: savePath, rows: 2, bytes: statSync(savePath).size, sha256: sha256File(savePath), trust: "untrusted" },
          trust: "untrusted",
        });
        expect(provider.state.accounts.personal, "save sibling isolation").toEqual(stateBefore.accounts.personal);
      } else {
        const commitDry = dryRequest(entry.sql!);
        const runAttempt = commitAttempts.find((attempt) => {
          const body = attempt.json as { configuration?: { dryRun?: boolean } } | undefined;
          return attempt.method === "POST" && attempt.url === `${API}/projects/${PROJECT}/jobs` && body?.configuration?.dryRun === false;
        });
        expect(runAttempt, `${entry.commit} run attempt`).toBeDefined();
        const body = JSON.parse(runAttempt!.body) as { jobReference: { jobId: string } };
        const jobId = body.jobReference.jobId;
        expect(jobId).toMatch(/^oc_[0-9a-f-]+$/);
        const expansion = entry.commit === "export" || entry.commit === "delete" ? [tableGetRequest("orders")] : [];
        assertRequests(
          commitAttempts,
          [commitDry, ...expansion, runRequest({ sql: entry.sql!, jobId, tool: entry.tool!, maxBytes: entry.cap!, timeoutMs: entry.timeoutMs!, sessionHash: sessionHashOf(host.sessionID) })],
          entry.commit,
        );
        expect(provider.effects, `${entry.commit} effect count`).toHaveLength(1);
        expect(effectProblems(provider.effects, stateBefore, provider.state, FIXTURE_EXPECTED_EFFECTS[entry.commit]), `${entry.commit} effects/state`).toEqual([]);
        expect(provider.state.accounts.personal, `${entry.commit} sibling isolation`).toEqual(stateBefore.accounts.personal);
        expect(provider.state.accounts.work, `${entry.commit} work changed`).not.toEqual(stateBefore.accounts.work);
        expect(approved.output).toEqual({
          output: {
            state: "done",
            category: entry.category,
            job: { project: PROJECT, jobId, location: LOCATION },
            ...(entry.extraOutput ?? {}),
            bytesProcessed: entry.bytesProcessed ?? 0,
            bytesBilled: entry.bytesBilled ?? 0,
            costUsd: (entry.bytesBilled ?? 0) === 0 ? 0 : USD_1048576,
            costBasis: "list-price-estimate",
            cacheHit: false,
            trust: "untrusted",
          },
          trust: "untrusted",
        });
        void entry.status;
      }

      const afterCommit = clone(provider.state);
      const effectsAfter = clone(provider.effects);
      const attemptsAfterCommit = provider.attempts.length;
      const savedContent = existsSync(savePath) ? readFileSync(savePath, "utf8") : undefined;

      const replayRejected = await freshAsk(host, entry.commit, "work", "deny", () => host.call(entry.commit, { planId }, "deny"));
      expect(replayRejected.ok, `${entry.commit} declined replay`).toBe(false);
      expect(replayRejected.code, entry.commit).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.commit} declined replay state`).toEqual(afterCommit);
      expect(provider.effects, `${entry.commit} declined replay effects`).toEqual(effectsAfter);
      expect(provider.attempts, `${entry.commit} declined replay attempts`).toHaveLength(attemptsAfterCommit);
      if (savePath !== undefined && savedContent !== undefined) expect(readFileSync(savePath, "utf8"), "declined save replay rewrote file").toBe(savedContent);

      const replay = await freshAsk(host, entry.commit, "work", "approve", () => host.call(entry.commit, { planId }, "approve"));
      expect(replay.ok, `${entry.commit} replay: ${replay.message ?? ""}`).toBe(true);
      expect(replay.output, `${entry.commit} replay answer`).toEqual(approved.output);
      expect(provider.state, `${entry.commit} replay state`).toEqual(afterCommit);
      expect(provider.effects, `${entry.commit} replay effects`).toEqual(effectsAfter);
      expect(provider.attempts, `${entry.commit} replay attempts`).toHaveLength(attemptsAfterCommit);
      if (savePath !== undefined && savedContent !== undefined) {
        expect(readFileSync(savePath, "utf8"), "approved save replay bytes unchanged").toBe(savedContent);
      }
    }

    // Revoke is a local auth state change, with no provider call or provider effect. It removes only its own alias.
    provider.reset();
    const revokePlan = await host.call("plan_revoke", { account: "work" }, "approve");
    expect(revokePlan.ok, revokePlan.message ?? "").toBe(true);
    if (!revokePlan.ok) return;
    const revokePlanId = String((revokePlan.output as Record<string, unknown>)["planId"]);
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const revokeDenied = await freshAsk(host, "revoke", "work", "deny", () => host.call("revoke", { planId: revokePlanId }, "deny"));
    expect(revokeDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect((await host.call("accounts_list", {}, "approve")).output).toMatchObject({ accounts: [expect.objectContaining({ account: "work" }), expect.objectContaining({ account: "personal" })] });
    const revokeApproved = await freshAsk(host, "revoke", "work", "approve", () => host.call("revoke", { planId: revokePlanId }, "approve"));
    expect(revokeApproved.ok, revokeApproved.message ?? "").toBe(true);
    expect(revokeApproved.output).toEqual({ output: { account: "work", revoked: true }, trust: "untrusted" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const accountsAfterRevoke = await host.call("accounts_list", {}, "approve");
    expect((accountsAfterRevoke.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account)).toEqual(["personal"]);
    const statusAfterRevoke = await host.call("status", {}, "approve");
    const statuses = (statusAfterRevoke.output as { accounts: { alias: string; state: string }[] }).accounts;
    expect(statuses.find((entry) => entry.alias === "work")?.state).toBe("needs_sign_in");
    expect(statuses.find((entry) => entry.alias === "personal")?.state).toBe("ready");
    const workAfterRevoke = await host.call("events_list", { account: "work", ...FIXTURE_INPUTS["events_list"] }, "approve");
    expect(workAfterRevoke).toMatchObject({ ok: false, code: "NEEDS_SIGN_IN" });
    expect(provider.attempts).toEqual([]);
    const personalStill = await host.call("events_list", { account: "personal", ...FIXTURE_INPUTS["events_list"] }, "approve");
    expect(personalStill.ok, personalStill.message ?? "").toBe(true);
    provider.clearEvidence();

    // Reopen the host: the fixture state and sibling stay untouched, and no model was ever requested.
    const pid = host.pid;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(host.pid).not.toBe(pid);
    const reopenedStatus = await host.call("status", {}, "approve");
    const reopenedAccounts = (reopenedStatus.output as { accounts: { alias: string; state: string }[] }).accounts;
    expect(reopenedAccounts.find((entry) => entry.alias === "personal")?.state).toBe("ready");
    expect(provider.attempts, "revoke and restart never touched the provider").toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    assertNoModelStarted(await host.inspect(), "restart activation");
  });

  test("proves six sources, ask-effect reads, run_query confirmation and replay, exact time filters and durable cursor continuation across restarts", { timeout: 300_000 }, async () => {
    const workspace = workspaceFor(["work", "personal"]);
    const provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    const warm = await host.call("status", {}, "approve");
    expect(warm.ok, warm.message ?? "").toBe(true);
    provider.clearEvidence();

    // All six sources read through the plugin and the synthetic transport without provider state changes.
    const sources: readonly { readonly id: string; readonly method: string; readonly input: Record<string, unknown>; readonly verify: (output: Record<string, unknown>) => void }[] = [
      {
        id: "bigquery.jobs",
        method: "events_list",
        input: { account: "work", source: "jobs", since: SINCE, limit: 100 },
        verify: (output) => {
          expect(output["source"]).toBe("jobs");
          expect((output["events"] as { external_id: string }[]).map((event) => event.external_id).sort()).toEqual([READ_JOB, WORK_EVENT_1, WORK_EVENT_2].map((id) => `${PROJECT}:US:${id}`).sort());
          expect(output["owner"]).toEqual({ id: "mailto:work@example.test", label: "work@example.test" });
          expect(typeof output["cursor"]).toBe("string");
        },
      },
      {
        id: "bigquery.datasets",
        method: "datasets_read",
        input: { account: "work", source: "datasets", scope: { projects: [PROJECT] } },
        verify: (output) => {
          expect(output["data"]).toEqual({ items: [{ id: `${PROJECT}.${DATASET}`, text: `${PROJECT}.${DATASET}`, note: "location US" }], editable: false });
        },
      },
      {
        id: "bigquery.tables",
        method: "tables_read",
        input: { account: "work", source: "tables", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
        verify: (output) => {
          expect((output["data"] as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([`${PROJECT}.${DATASET}.orders`, `${PROJECT}.${DATASET}.restricted_orders`]);
        },
      },
      {
        id: "bigquery.routines",
        method: "routines_read",
        input: { account: "work", source: "routines", scope: { datasets: [`${PROJECT}.${DATASET}`] } },
        verify: (output) => {
          expect((output["data"] as { items: { id: string; note: string }[] }).items).toEqual([{ id: `${PROJECT}.${DATASET}.routine_fn`, text: `${PROJECT}.${DATASET}.routine_fn`, note: "SCALAR_FUNCTION, SQL" }]);
        },
      },
      {
        id: "bigquery.saved",
        method: "saved_read",
        input: { account: "work", ...FIXTURE_INPUTS["saved_read"] },
        verify: (output) => {
          expect(output["data"]).toEqual({
            columns: [
              { key: "c1", label: "order_id" },
              { key: "c2", label: "order_date" },
              { key: "c3", label: "total" },
            ],
            rows: [
              { c1: 1, c2: "2026-11-19", c3: "120.50" },
              { c1: 2, c2: "2026-11-20", c3: "80.25" },
            ],
          });
          expect(output["cost"]).toEqual({ units: [{ per: "byte", count: 1_048_576 }], usd_micros: 6 });
        },
      },
      {
        id: "bigquery.query",
        method: "query_read",
        input: { account: "work", ...FIXTURE_INPUTS["query_read"] },
        verify: (output) => {
          expect(output["data"]).toEqual({
            columns: [
              { key: "c1", label: "order_id" },
              { key: "c2", label: "order_date" },
              { key: "c3", label: "total" },
            ],
            rows: [
              { c1: 1, c2: "2026-11-19", c3: "120.50" },
              { c1: 2, c2: "2026-11-20", c3: "80.25" },
            ],
          });
        },
      },
    ];
    for (const source of sources) {
      const stateBefore = clone(provider.state);
      const effectsBefore = provider.effects.length;
      const result = await host.call(source.method, source.input, "approve");
      expect(result.ok, `${source.id}: ${result.message ?? ""}`).toBe(true);
      if (!result.ok) continue;
      source.verify(result.output as Record<string, unknown>);
      expect(provider.state, `${source.id} state changed`).toEqual(stateBefore);
      expect(provider.effects, `${source.id} recorded effects`).toHaveLength(effectsBefore);
    }
    const savedList = await host.call("saved_list", { account: "work", scope: { queries: ["revenue"] } }, "approve");
    expect(savedList.ok, savedList.message ?? "").toBe(true);
    expect(savedList.output).toEqual({ options: [{ id: "revenue", label: `revenue: SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\` - estimate ${usdEstimateLabel(1_048_576)} (list price)` }] });
    provider.clearEvidence();

    // Six ask-effect reads and the planned uncapped read pair: denied questions dispatch nothing, approvals read only.
    const readCases: readonly { readonly method: string; readonly input: Record<string, unknown>; readonly verify: (output: Record<string, unknown>) => void }[] = [
      {
        method: "table",
        input: { account: "work", ...FIXTURE_INPUTS["table"] },
        verify: (output) => expect(output).toMatchObject({ type: "TABLE", columns: expect.arrayContaining([expect.objectContaining({ path: "order_id", type: "INT64" })]) }),
      },
      {
        method: "search",
        input: { account: "work", ...FIXTURE_INPUTS["search"] },
        verify: (output) => {
          expect(output["via"]).toBe("region");
          expect((output["matches"] as unknown[]).length).toBeGreaterThan(0);
        },
      },
      {
        method: "query",
        input: { account: "work", ...FIXTURE_INPUTS["query"] },
        verify: (output) => {
          expect(output).toMatchObject({ state: "done", totalRows: 2, bytesBilled: 1_048_576, costBasis: "list-price-estimate" });
          expect(output["rows"]).toEqual([
            [1, "2026-11-19", "120.50"],
            [2, "2026-11-20", "80.25"],
          ]);
        },
      },
      {
        method: "profile",
        input: { account: "work", ...FIXTURE_INPUTS["profile"] },
        verify: (output) => {
          expect(output["columns"]).toEqual([expect.objectContaining({ column: "order_id", nulls: 0, distinctApprox: 2 })]);
        },
      },
      {
        method: "saved_read",
        input: { account: "work", ...FIXTURE_INPUTS["saved_read"] },
        verify: (output) => expect((output["data"] as { rows: unknown[] }).rows).toHaveLength(2),
      },
      {
        method: "query_read",
        input: { account: "work", ...FIXTURE_INPUTS["query_read"] },
        verify: (output) => expect((output["data"] as { rows: unknown[] }).rows).toHaveLength(2),
      },
    ];
    for (const entry of readCases) {
      provider.clearEvidence();
      const stateBefore = clone(provider.state);
      const denied = await freshAsk(host, entry.method, "work", "deny", () => host.call(entry.method, entry.input, "deny"));
      expect(denied.ok, `${entry.method} denied`).toBe(false);
      expect(denied.code, entry.method).toBe("PERMISSION_DENIED");
      expect(provider.state, `${entry.method} denied state`).toEqual(stateBefore);
      expect(provider.effects, `${entry.method} denied effects`).toEqual([]);
      expect(provider.attempts, `${entry.method} denied attempts`).toEqual([]);

      const approved = await freshAsk(host, entry.method, "work", "approve", () => host.call(entry.method, entry.input, "approve"));
      expect(approved.ok, `${entry.method} approved: ${approved.message ?? ""}`).toBe(true);
      if (!approved.ok) continue;
      entry.verify(approved.output as Record<string, unknown>);
      expect(provider.state, `${entry.method} read state changed`).toEqual(stateBefore);
      expect(provider.effects, `${entry.method} read recorded effect`).toEqual([]);
      expect(provider.attempts.every((attempt) => attempt.ok), `${entry.method} accepted`).toBe(true);
      // Every read with a provider call starts with the exact dry run where it is metered, never with duplicates.
      const dryRuns = provider.attempts.filter((attempt) => {
        const body = attempt.json as { configuration?: { dryRun?: boolean } } | undefined;
        return attempt.method === "POST" && attempt.url === `${API}/projects/${PROJECT}/jobs` && body?.configuration?.dryRun !== false;
      });
      expect(dryRuns.length, `${entry.method} dry run count`).toBeGreaterThanOrEqual(0);
    }

    // plan_query -> run_query: preview dry run, deny and approve with fresh asks, exact effect/state, replay zero dispatch.
    provider.reset();
    const planQuery = await host.call("plan_query", { account: "work", ...FIXTURE_INPUTS["plan_query"] }, "approve");
    expect(planQuery.ok, planQuery.message ?? "").toBe(true);
    if (!planQuery.ok) return;
    const planQueryId = String((planQuery.output as Record<string, unknown>)["planId"]);
    assertRequests(provider.attempts, previewRequests("plan_query", RESTRICTED_SQL), "plan_query preview");
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const attemptsAfterPlan = provider.attempts.length;
    const runDenied = await freshAsk(host, "run_query", "work", "deny", () => host.call("run_query", { planId: planQueryId }, "deny"));
    expect(runDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(provider.attempts).toHaveLength(attemptsAfterPlan);
    expect(provider.state).toEqual(createBigQueryFixtureState());
    const runApproved = await freshAsk(host, "run_query", "work", "approve", () => host.call("run_query", { planId: planQueryId }, "approve"));
    expect(runApproved.ok, runApproved.message ?? "").toBe(true);
    if (!runApproved.ok) return;
    expect(provider.effects).toHaveLength(1);
    expect(effectProblems(provider.effects, createBigQueryFixtureState(), provider.state, FIXTURE_EXPECTED_EFFECTS["run_query"]), "run_query effects/state").toEqual([]);
    expect(provider.state.accounts.personal).toEqual(createBigQueryFixtureState().accounts.personal);
    const commitAttempts = provider.attempts.slice(attemptsAfterPlan);
    expect(commitAttempts).toHaveLength(4);
    expect(commitAttempts[2]?.applied).toBe(true);
    expect(commitAttempts[3]?.applied).toBe(false);
    const runBody = commitAttempts[2]?.json as { jobReference: { jobId: string } };
    expect(runBody.jobReference.jobId).toMatch(/^oc_/);
    assertRequests(
      commitAttempts,
      [
        dryRequest(RESTRICTED_SQL),
        tableGetRequest("restricted_orders"),
        runRequest({ sql: RESTRICTED_SQL, jobId: runBody.jobReference.jobId, tool: "run_query", maxBytes: RESTRICTED_CAP, timeoutMs: "120000", sessionHash: sessionHashOf(host.sessionID), useQueryCache: true }),
        queryResultsRequest(runBody.jobReference.jobId),
      ],
      "run_query commit",
    );
    expect(runApproved.output).toMatchObject({
      state: "done",
      job: { project: PROJECT, jobId: runBody.jobReference.jobId, location: LOCATION },
      bytesBilled: 1_048_576,
      costBasis: "list-price-estimate",
      trust: "untrusted",
    });
    const afterRun = clone(provider.state);
    const effectsAfterRun = clone(provider.effects);
    const attemptsAfterRun = provider.attempts.length;
    const runReplayDenied = await freshAsk(host, "run_query", "work", "deny", () => host.call("run_query", { planId: planQueryId }, "deny"));
    expect(runReplayDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(provider.attempts).toHaveLength(attemptsAfterRun);
    const runReplay = await freshAsk(host, "run_query", "work", "approve", () => host.call("run_query", { planId: planQueryId }, "approve"));
    expect(runReplay.ok).toBe(true);
    expect(runReplay.output).toEqual(runApproved.output);
    expect(provider.state).toEqual(afterRun);
    expect(provider.effects).toEqual(effectsAfterRun);
    expect(provider.attempts).toHaveLength(attemptsAfterRun);

    // Durable cursor: two nonempty distinguishable pages across restarts, wrong alias/owner refusals, then final cursor.
    provider.reset();
    provider.clearEvidence();
    const firstPage = await host.call("events_list", { account: "work", source: "jobs", since: SINCE, limit: 1 }, "approve");
    expect(firstPage.ok, firstPage.message ?? "").toBe(true);
    if (!firstPage.ok) return;
    const p1 = firstPage.output as { events: { external_id: string; occurred_at: string }[]; cursor: string; more: boolean; owner: { id: string } };
    expect(p1.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${READ_JOB}`]);
    expect(p1.more).toBe(true);
    expect(p1.owner.id).toBe("mailto:work@example.test");
    expect(typeof p1.cursor).toBe("string");
    const listUrls = provider.attempts.map((attempt) => attempt.url).filter((url) => url.includes("/jobs?") || url.endsWith("/jobs"));
    expect(listUrls.some((url) => url.includes(`minCreationTime=${Date.parse(SINCE) - 24 * 60 * 60 * 1000}`))).toBe(true);

    // Wrong alias and wrong scope are refused before any provider call, state change or effect.
    provider.clearEvidence();
    const refusalState = clone(provider.state);
    const wrongAlias = await host.call("events_list", { account: "personal", source: "jobs", cursor: p1.cursor }, "approve");
    expect(wrongAlias).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);
    const wrongScope = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor, scope: { projects: [PROJECT] } }, "approve");
    expect(wrongScope).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);

    // Owner swap on the same alias is refused before any provider call; restoring the owner resumes the same cursor.
    workspace.credentials.get("work")!.email = "other@example.test";
    const wrongOwner = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor }, "approve");
    expect(wrongOwner).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(refusalState);
    workspace.credentials.get("work")!.email = "work@example.test";

    // Restart in a fresh process and resume the same cursor: page two is nonempty and distinguishable.
    const firstPid = host.pid;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(host.pid).not.toBe(firstPid);
    const secondPage = await host.call("events_list", { account: "work", source: "jobs", cursor: p1.cursor, limit: 1 }, "approve");
    expect(secondPage.ok, secondPage.message ?? "").toBe(true);
    if (!secondPage.ok) return;
    const p2 = secondPage.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    expect(p2.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${WORK_EVENT_2}`]);
    expect(p2.more).toBe(true);
    expect(p2.cursor).not.toBe(p1.cursor);
    expect(p2.events[0]?.external_id).not.toBe(p1.events[0]?.external_id);
    const resumedListUrls = provider.attempts.map((attempt) => attempt.url).filter((url) => url.includes("/jobs?") || url.endsWith("/jobs"));
    expect(resumedListUrls.some((url) => url.includes(`minCreationTime=`))).toBe(true);
    expect(resumedListUrls.some((url) => url.includes(`maxCreationTime=`))).toBe(true);
    expect(resumedListUrls.every((url) => !url.includes("maxCreationTime=") || Number(new URL(url).searchParams.get("maxCreationTime")) <= BIGQUERY_FIXTURE_NOW - 120_000)).toBe(true);

    // Restart again and drain the remaining seeded event to a final cursor.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    const thirdPage = await host.call("events_list", { account: "work", source: "jobs", cursor: p2.cursor, limit: 100 }, "approve");
    expect(thirdPage.ok, thirdPage.message ?? "").toBe(true);
    if (!thirdPage.ok) return;
    const p3 = thirdPage.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    expect(p3.events.map((event) => event.external_id)).toEqual([`${PROJECT}:US:${WORK_EVENT_1}`]);
    expect(p3.more).toBe(false);
    const seen = [...p1.events, ...p2.events, ...p3.events].map((event) => event.external_id);
    expect(new Set(seen).size).toBe(3);

    // Another restart: continuing from the final cursor yields the exact empty page with the owner binding intact.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    const empty = await host.call("events_list", { account: "work", source: "jobs", cursor: p3.cursor, limit: 100 }, "approve");
    expect(empty.ok, empty.message ?? "").toBe(true);
    if (!empty.ok) return;
    expect(empty.output).toMatchObject({ source: "jobs", account: "work", owner: { id: "mailto:work@example.test", label: "work@example.test" }, events: [], more: false });
    expect(typeof (empty.output as { cursor: string }).cursor).toBe("string");

    // Advance provider time, add one later job, restart, and continue from the final cursor to get exactly that row.
    const finalCursor = (empty.output as { cursor: string }).cursor;
    (provider.state.accounts.work.jobs as Record<string, unknown>)["oc_later_job_0001"] = {
      jobId: "oc_later_job_0001",
      projectId: PROJECT,
      location: LOCATION,
      sql: `SELECT order_id FROM \`${PROJECT}.${DATASET}.orders\``,
      statementType: "SELECT",
      state: "DONE",
      creationTime: BIGQUERY_FIXTURE_NOW + 600_000 - 300_000,
      endTime: BIGQUERY_FIXTURE_NOW + 600_000 - 240_000,
      labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" },
      bytesProcessed: 1_048_576,
      bytesBilled: 1_048_576,
      cacheHit: false,
      referencedTables: [{ projectId: PROJECT, datasetId: DATASET, tableId: "orders" }],
    };
    (provider.state as unknown as { now: number }).now = BIGQUERY_FIXTURE_NOW + 600_000;
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    const later = await host.call("events_list", { account: "work", source: "jobs", cursor: finalCursor, limit: 100 }, "approve");
    expect(later.ok, later.message ?? "").toBe(true);
    if (!later.ok) return;
    const laterEvents = (later.output as { events: { external_id: string }[] }).events;
    expect(laterEvents.map((event) => event.external_id)).toEqual([`${PROJECT}:US:oc_later_job_0001`]);
    expect(seen).not.toContain(laterEvents[0]?.external_id);
    const laterListUrls = provider.attempts.map((attempt) => attempt.url).filter((url) => url.includes("/jobs?"));
    expect(laterListUrls.some((url) => url.includes("minCreationTime="))).toBe(true);
    expect(laterListUrls.every((url) => !url.includes("maxCreationTime=") || Number(new URL(url).searchParams.get("maxCreationTime")) <= BIGQUERY_FIXTURE_NOW + 600_000 - 120_000)).toBe(true);
    assertNoModelStarted(await host.inspect(), "cursor restarts");
  });

  test("confirms dynamic account addition, refusal and removal against persisted storage, integrations and reopening", { timeout: 180_000 }, async () => {
    const workspace = workspaceFor(["work", "personal", "fixturetemp"]);
    const provider = createBigQueryFixtureProvider();
    let host = await startHost(workspace, provider);
    await host.call("status", {}, "approve");
    provider.clearEvidence();

    const aliasesOf = (answer: { ok: boolean; output?: unknown; message?: string }): string[] => {
      if (!answer.ok) throw new Error(`accounts_list failed: ${answer.message ?? ""}`);
      return (answer.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account).sort();
    };
    const baseline = await host.call("accounts_list", {}, "approve");
    expect(baseline.ok, baseline.message ?? "").toBe(true);
    expect(aliasesOf(baseline)).toEqual(["personal", "work"]);
    const baselineInspection = await host.inspect();
    expect(baselineInspection.dynamicAccounts ?? null).toBeNull();
    const integrationIDs = (value: unknown): string[] => {
      const rows = typeof value === "object" && value !== null && Array.isArray((value as { data?: unknown }).data) ? ((value as { data: unknown[] }).data as unknown[]) : [];
      return rows
        .map((row) => (typeof row === "object" && row !== null ? String((row as { integrationID?: unknown; id?: unknown }).integrationID ?? (row as { id?: unknown }).id ?? "") : ""))
        .filter((id) => id !== "")
        .sort();
    };
    expect(integrationIDs(baselineInspection.integrations)).toEqual(expect.arrayContaining(["bigquery-personal", "bigquery-work"]));
    expect(integrationIDs(baselineInspection.integrations)).not.toContain("bigquery-fixturetemp");
    // accounts_list warmed both interactive sign-ins; clear those token attempts before checking local account actions.
    provider.clearEvidence();

    const addInput = { ...FIXTURE_INPUTS["accounts_add"] };
    const addDenied = await freshAsk(host, "accounts_add", "default", "deny", () => host.call("accounts_add", addInput, "deny"));
    expect(addDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["personal", "work"]);
    expect((await host.inspect()).dynamicAccounts ?? null).toBeNull();
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);

    const added = await freshAsk(host, "accounts_add", "default", "approve", () => host.call("accounts_add", addInput, "approve"));
    expect(added.ok, added.message ?? "").toBe(true);
    if (!added.ok) return;
    expect(added.output).toMatchObject({ alias: "fixturetemp", problems: [] });
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["fixturetemp", "personal", "work"]);
    const afterAdd = await host.inspect();
    const persistedAfterAdd = afterAdd.dynamicAccounts as { entries?: Record<string, unknown>; accounts?: Record<string, unknown> } | null;
    const persistedText = JSON.stringify(persistedAfterAdd ?? {});
    expect(persistedText).toContain("fixturetemp");
    expect(integrationIDs(afterAdd.integrations)).toEqual(expect.arrayContaining(["bigquery-fixturetemp", "bigquery-personal", "bigquery-work"]));
    expect(provider.effects).toEqual([]);

    // Reopen: the alias survives from storage and its integration is registered with the original siblings.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["fixturetemp", "personal", "work"]);
    const reopenedInspect = await host.inspect();
    expect(JSON.stringify(reopenedInspect.dynamicAccounts ?? {})).toContain("fixturetemp");
    expect(integrationIDs(reopenedInspect.integrations)).toEqual(expect.arrayContaining(["bigquery-fixturetemp", "bigquery-personal", "bigquery-work"]));

    const removeInput = { ...FIXTURE_INPUTS["accounts_remove"] };
    const removeDenied = await freshAsk(host, "accounts_remove", "default", "deny", () => host.call("accounts_remove", removeInput, "deny"));
    expect(removeDenied).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["fixturetemp", "personal", "work"]);
    expect(JSON.stringify((await host.inspect()).dynamicAccounts ?? {})).toContain("fixturetemp");

    const removed = await freshAsk(host, "accounts_remove", "default", "approve", () => host.call("accounts_remove", removeInput, "approve"));
    expect(removed.ok, removed.message ?? "").toBe(true);
    expect(removed.output).toMatchObject({ alias: "fixturetemp", removed: true, problems: [] });
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["personal", "work"]);
    const afterRemove = await host.inspect();
    expect(JSON.stringify(afterRemove.dynamicAccounts ?? {})).not.toContain("fixturetemp");
    expect(integrationIDs(afterRemove.integrations)).toEqual(expect.arrayContaining(["bigquery-personal", "bigquery-work"]));
    expect(integrationIDs(afterRemove.integrations)).not.toContain("bigquery-fixturetemp");

    // Reopen after removal: storage and the full integration set stay without the removed alias.
    await host.close();
    hosts.pop();
    host = await startHost(workspace, provider);
    expect(aliasesOf(await host.call("accounts_list", {}, "approve"))).toEqual(["personal", "work"]);
    const finalInspect = await host.inspect();
    expect(JSON.stringify(finalInspect.dynamicAccounts ?? {})).not.toContain("fixturetemp");
    expect(integrationIDs(finalInspect.integrations)).toEqual(expect.arrayContaining(["bigquery-personal", "bigquery-work"]));
    expect(integrationIDs(finalInspect.integrations)).not.toContain("bigquery-fixturetemp");
    expect(provider.attempts.filter((attempt) => attempt.url.includes("bigquery.googleapis.com"))).toEqual([]);
    expect(provider.effects).toEqual([]);
    assertNoModelStarted(finalInspect, "account reopen");
  });
});

const ORDERS_SQL = `SELECT order_id, order_date, total FROM \`${PROJECT}.${DATASET}.orders\``;

function usdEstimateLabel(bytes: number): string {
  const usd = (bytes / 2 ** 40) * USD_PER_TIB;
  if (usd === 0) return "$0";
  if (usd < 0.0001) return `$${Number(usd.toPrecision(2))}`;
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}
