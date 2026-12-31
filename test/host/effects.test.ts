// Real-host evidence for confirmation, replay and cursor behaviour. Every question is answered through the embedded
// OpenCode 2.6.7 host, and every provider call goes to the deterministic synthetic BigQuery backend whose state a test
// reads directly. No test calls a real provider or changes a real resource.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { PROJECT } from "../support/google.js";
import { createRealHost, type HostWorkspace, hostWorkspace, type PermissionRule, type RealHost } from "../support/real-host.js";
import { type SyntheticBigQuery, syntheticBigQuery } from "../support/synthetic-bigquery.js";
import { NOW } from "../support/time.js";

const JOB = "oc_00000000-0000-4000-8000-000000000001";
const CANCEL_JOB = "oc_00000000-0000-4000-8000-000000000101";
const ORDERS = `SELECT order_id, order_date, total FROM \`${PROJECT}.sales.orders\``;
const RESTRICTED = `SELECT order_id FROM \`${PROJECT}.sales.restricted_orders\``;
const EXPORT_SQL = `EXPORT DATA OPTIONS(uri='gs://alpha-analytics-exports/orders-*.csv', format='CSV') AS SELECT order_id FROM \`${PROJECT}.sales.orders\``;
const SHARE_SQL = `GRANT \`roles/bigquery.dataViewer\` ON TABLE \`${PROJECT}.sales.orders\` TO "domain:example.test"`;
const DELETE_SQL = `DELETE FROM \`${PROJECT}.sales.orders\` WHERE order_id = 1`;
const ADMIN_SQL = `CREATE RESERVATION \`${PROJECT}.us.daily\``;
const WRITE_SQL = `CREATE TABLE \`${PROJECT}.sales.orders_copy\` (order_id INT64, total NUMERIC)`;

const hosts: RealHost[] = [];
const workspaces: HostWorkspace[] = [];

afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()!.close();
  while (workspaces.length > 0) workspaces.pop()!.close();
});

const EXPECTED_SAVED_ROWS = [
  { order_id: 1, order_date: "2026-11-19", total: "120.50" },
  { order_id: 2, order_date: "2026-11-20", total: "80.25" },
];

function savedRows(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}

function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function baseOptions(workspace: HostWorkspace, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access: "all",
    accounts: {
      work: {
        mode: "interactive",
        level: "write",
        billingProject: PROJECT,
        datasets: { allow: [`${PROJECT}.sales`] },
      },
    },
    savedQueries: { revenue: { sql: ORDERS } },
    resultsDir: join(workspace.root, "results"),
    allowedRoots: [workspace.root],
    ...extra,
  };
}

async function realHost(workspace: HostWorkspace, backend: SyntheticBigQuery, options: Record<string, unknown>, sessionRules: readonly PermissionRule[] = []): Promise<RealHost> {
  const host = await createRealHost({ workspace, backend, options, sessionRules });
  hosts.push(host);
  return host;
}

function seedReadableJob(backend: SyntheticBigQuery): void {
  backend.seedJob({
    jobId: JOB,
    sql: ORDERS,
    statementType: "SELECT",
    state: "DONE",
    creationTime: NOW - 600_000,
    endTime: NOW - 540_000,
    labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" },
  });
}

function resourceState(backend: SyntheticBigQuery): string {
  const { tables, grants, exports, reservations, deletes } = backend.state;
  return JSON.stringify({ tables, grants, exports, reservations, deletes });
}

function effectCount(backend: SyntheticBigQuery): number {
  return backend.effects.length;
}

function jobIds(backend: SyntheticBigQuery): string[] {
  return Object.keys(backend.state.jobs).sort();
}

function providerRequests(backend: SyntheticBigQuery): number {
  return backend.requests.length;
}

interface CommitCase {
  readonly name: string;
  readonly plan: string;
  readonly commit: string;
  input(workspace: HostWorkspace): Record<string, unknown>;
  readonly operation?: string;
  readonly target?: string;
}

const COMMIT_CASES: readonly CommitCase[] = [
  { name: "admin", plan: "plan_admin", commit: "admin", input: () => ({ sql: ADMIN_SQL, reason: "synthetic maintenance" }), operation: "jobs.insert/CREATE_RESERVATION", target: `${PROJECT}.us.daily` },
  { name: "delete", plan: "plan_delete", commit: "delete", input: () => ({ sql: DELETE_SQL }), operation: "jobs.insert/DELETE", target: `${PROJECT}.sales.orders` },
  { name: "export", plan: "plan_export", commit: "export", input: () => ({ sql: EXPORT_SQL }), operation: "jobs.insert/EXPORT_DATA", target: `${PROJECT}.sales.orders` },
  {
    name: "save",
    plan: "plan_save",
    commit: "save",
    input: (workspace) => ({ jobId: JOB, path: join(workspace.root, "saved.jsonl"), format: "jsonl", overwrite: true }),
  },
  { name: "share", plan: "plan_share", commit: "share", input: () => ({ sql: SHARE_SQL }), operation: "jobs.insert/GRANT_ON_TABLE", target: `${PROJECT}.sales.orders` },
  { name: "write", plan: "plan_write", commit: "write", input: () => ({ sql: WRITE_SQL }), operation: "jobs.insert/CREATE_TABLE", target: `${PROJECT}.sales.orders_copy` },
];

describe("the built plugin's real-host confirmation and replay evidence", () => {
  test("declined questions leave zero provider effects and approved plans make one effect on the named target", async () => {
    const workspace = hostWorkspace([{ alias: "work", email: "work@example.test", level: "write" }]);
    workspaces.push(workspace);
    const backend = syntheticBigQuery();
    seedReadableJob(backend);
    const rules: PermissionRule[] = COMMIT_CASES.map((entry) => ({ action: `bigquery.${entry.commit}`, resource: "*", effect: "ask" }));
    const host = await realHost(workspace, backend, baseOptions(workspace), rules);

    for (const entry of COMMIT_CASES) {
      const savePath = entry.name === "save" ? join(workspace.root, "saved.jsonl") : undefined;
      if (savePath !== undefined) expect(existsSync(savePath), "the save file starts absent").toBe(false);
      const planned = await host.call(entry.plan, entry.input(workspace), "approve");
      expect(planned.ok, `${entry.plan}: ${planned.message ?? ""}`).toBe(true);
      const planId = (planned.output as { planId?: string }).planId;
      expect(typeof planId, entry.plan).toBe("string");
      if (savePath !== undefined) expect(existsSync(savePath), "planning a save writes no file").toBe(false);

      const requestsBeforeDeny = providerRequests(backend);
      const effectsBeforeDeny = effectCount(backend);
      const jobsBeforeDeny = jobIds(backend);
      const stateBeforeDeny = JSON.stringify(backend.state);
      const askedBeforeDeny = host.asked.length;
      const denied = await host.call(entry.commit, { planId }, "deny");
      expect(denied.ok, entry.name).toBe(false);
      expect(denied.code, entry.name).toBe("PERMISSION_DENIED");
      expect(host.asked.slice(askedBeforeDeny).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "deny"), entry.commit).toBe(true);
      expect(providerRequests(backend), `${entry.name} denied request`).toBe(requestsBeforeDeny);
      expect(effectCount(backend), `${entry.name} denied effect`).toBe(effectsBeforeDeny);
      expect(jobIds(backend), `${entry.name} denied job`).toEqual(jobsBeforeDeny);
      expect(JSON.stringify(backend.state), entry.name).toBe(stateBeforeDeny);
      if (savePath !== undefined) expect(existsSync(savePath), "a declined save writes no file").toBe(false);

      const fresh = await host.call(entry.plan, entry.input(workspace), "approve");
      expect(fresh.ok, `${entry.plan} fresh: ${fresh.message ?? ""}`).toBe(true);
      const freshId = (fresh.output as { planId?: string }).planId;
      expect(freshId, `${entry.plan} fresh id`).not.toBe(planId);

      const effectsBefore = effectCount(backend);
      const jobsBefore = jobIds(backend);
      const requestsBefore = providerRequests(backend);
      const resourceBefore = resourceState(backend);
      const askedBeforeApprove = host.asked.length;
      const approved = await host.call(entry.commit, { planId: freshId }, "approve");
      expect(approved.ok, `${entry.commit} approved: ${approved.message ?? ""}`).toBe(true);
      expect(host.asked.slice(askedBeforeApprove).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "approve"), entry.commit).toBe(true);

      if (entry.name === "save") {
        const path = savePath!;
        expect(existsSync(path), "approved save wrote its file").toBe(true);
        expect(savedRows(path)).toEqual(EXPECTED_SAVED_ROWS);
        expect(effectCount(backend), "save has no provider write effect").toBe(effectsBefore);
        expect(jobIds(backend), "save submits no job").toEqual(jobsBefore);
        expect(resourceState(backend), "save changes no resource").toBe(resourceBefore);
        const output = (approved.output as { output?: { path?: string; rows?: number; bytes?: number; sha256?: string } }).output;
        expect(output).toMatchObject({ path, rows: 2, bytes: statSync(path).size, sha256: sha256Of(path) });
      } else {
        const delta = backend.effects.slice(effectsBefore);
        expect(delta, entry.name).toHaveLength(1);
        expect(delta[0]).toMatchObject({ operation: entry.operation, target: entry.target });
        expect(jobIds(backend), entry.name).toHaveLength(jobsBefore.length + 1);
        const output = (approved.output as { output?: { job?: { project?: string; jobId?: string }; affectedRows?: number } }).output;
        expect(output?.job?.project, entry.name).toBe(PROJECT);
        expect(output?.job?.jobId, entry.name).toBe(delta[0]?.jobId);
        expect(backend.job(output?.job?.jobId ?? ""), entry.name).toBeDefined();
        expect(providerRequests(backend), entry.name).toBeGreaterThan(requestsBefore);
        if (entry.name === "delete") {
          expect(output?.affectedRows, "delete reports its truthful affected row count").toBe(1);
          expect(backend.job(output?.job?.jobId ?? "")?.numDmlAffectedRows).toBe(1);
          expect(backend.table(`${PROJECT}.sales.orders`)?.rows).toHaveLength(1);
          expect(backend.state.deletes.at(-1)).toMatchObject({ jobId: output?.job?.jobId, target: `${PROJECT}.sales.orders`, affectedRows: 1, remainingRows: 1 });
        }
      }
    }
    expect(backend.state.tables[`${PROJECT}.sales.orders_copy`]).toBeDefined();
    expect(backend.state.deletes).toHaveLength(1);
    expect(backend.state.exports).toHaveLength(1);
    expect(backend.state.grants).toHaveLength(1);
    expect(backend.state.reservations).toHaveLength(1);
    const sampled = await host.call("table", { project: PROJECT, dataset: "sales", table: "orders", sample: 2 }, "approve");
    expect(sampled.ok, sampled.message ?? "").toBe(true);
    expect((sampled.output as { sample?: unknown }).sample).toEqual([[2, "2026-11-20", "80.25"]]);
  }, 60_000);

  test("lost replies, same-plan replay and host restart preserve the operation and state while a new plan is distinct", async () => {
    const workspace = hostWorkspace([{ alias: "work", email: "work@example.test", level: "write" }]);
    workspaces.push(workspace);
    const backend = syntheticBigQuery();
    seedReadableJob(backend);
    const rules: PermissionRule[] = COMMIT_CASES.map((entry) => ({ action: `bigquery.${entry.commit}`, resource: "*", effect: "ask" }));
    const options = baseOptions(workspace);
    let host = await realHost(workspace, backend, options, rules);
    const firstHostPid = host.pid;
    const firstOutputs = new Map<string, { output: unknown; jobId?: string; saveContent?: string; saveHash?: string }>();
    const planIds = new Map<string, string>();

    for (const entry of COMMIT_CASES) {
      const planned = await host.call(entry.plan, entry.input(workspace), "approve");
      expect(planned.ok, `${entry.plan}: ${planned.message ?? ""}`).toBe(true);
      const planId = (planned.output as { planId: string }).planId;
      planIds.set(entry.name, planId);

      const savePath = entry.name === "save" ? join(workspace.root, "saved.jsonl") : undefined;
      const effectsBeforeLost = effectCount(backend);
      const jobsBeforeLost = jobIds(backend);
      const requestsBeforeLost = providerRequests(backend);
      const stateBeforeLost = JSON.stringify(backend.state);
      const askedBeforeLost = host.asked.length;
      // The child drops the RPC reply after the host has completed the accepted call.
      const lost = await host.call(entry.commit, { planId }, "approve", { loseReply: true });
      expect(lost).toMatchObject({ ok: false, code: "REPLY_LOST" });
      expect("output" in lost).toBe(false);
      expect(host.asked.slice(askedBeforeLost).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "approve"), entry.commit).toBe(true);

      // Verify the accepted provider operation and final state independently of the dropped reply.
      let independentlyObservedJobId: string | undefined;
      let lostSaveContent: string | undefined;
      let lostSaveHash: string | undefined;
      if (savePath !== undefined) {
        expect(existsSync(savePath), "the accepted save wrote its file despite the lost reply").toBe(true);
        lostSaveContent = readFileSync(savePath, "utf8");
        expect(savedRows(savePath)).toEqual(EXPECTED_SAVED_ROWS);
        lostSaveHash = sha256Of(savePath);
        expect(effectCount(backend), "save has no provider write effect").toBe(effectsBeforeLost);
        expect(jobIds(backend), "save submits no job").toEqual(jobsBeforeLost);
        expect(JSON.stringify(backend.state), "save changes no provider state").toBe(stateBeforeLost);
        expect(providerRequests(backend), "save reads the finished job after acceptance").toBeGreaterThan(requestsBeforeLost);
      } else {
        const delta = backend.effects.slice(effectsBeforeLost);
        expect(delta, entry.name).toHaveLength(1);
        expect(delta[0]).toMatchObject({ operation: entry.operation, target: entry.target });
        independentlyObservedJobId = delta[0]?.jobId;
        expect(independentlyObservedJobId, entry.name).toBeDefined();
        expect(jobIds(backend), entry.name).toHaveLength(jobsBeforeLost.length + 1);
        expect(jobIds(backend), entry.name).toContain(independentlyObservedJobId);
        expect(backend.job(independentlyObservedJobId!)).toMatchObject({ statementType: entry.name === "admin" ? "CREATE_RESERVATION" : entry.name === "delete" ? "DELETE" : entry.name === "export" ? "EXPORT_DATA" : entry.name === "share" ? "GRANT_ON_TABLE" : "CREATE_TABLE", state: "DONE" });
        expect(JSON.stringify(backend.state), entry.name).not.toBe(stateBeforeLost);
        expect(providerRequests(backend), entry.name).toBeGreaterThan(requestsBeforeLost);
      }
      const effectsAfterLost = effectCount(backend);
      const jobsAfterLost = jobIds(backend);
      const requestsAfterLost = providerRequests(backend);
      const stateAfterLost = JSON.stringify(backend.state);

      // A declined permission question still rejects the replay before any provider work.
      const askedBeforeDeny = host.asked.length;
      const rejected = await host.call(entry.commit, { planId }, "deny");
      expect(rejected).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
      expect(host.asked.slice(askedBeforeDeny).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "deny"), entry.commit).toBe(true);
      expect(providerRequests(backend), `${entry.name} rejected replay request`).toBe(requestsAfterLost);
      expect(effectCount(backend), `${entry.name} rejected replay effect`).toBe(effectsAfterLost);
      expect(jobIds(backend), `${entry.name} rejected replay job`).toEqual(jobsAfterLost);
      expect(JSON.stringify(backend.state), `${entry.name} rejected replay state`).toBe(stateAfterLost);
      if (savePath !== undefined) expect(readFileSync(savePath, "utf8"), "a rejected replay does not rewrite the file").toBe(lostSaveContent);

      // An approved replay returns the stored result once, without another provider operation or state change.
      const askedBeforeReplay = host.asked.length;
      const repeated = await host.call(entry.commit, { planId }, "approve");
      expect(repeated.ok, `${entry.commit} replay: ${repeated.message ?? ""}`).toBe(true);
      expect(host.asked.slice(askedBeforeReplay).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "approve"), entry.commit).toBe(true);
      if (savePath !== undefined) {
        expect(readFileSync(savePath, "utf8"), "replay leaves the saved file bytes unchanged").toBe(lostSaveContent);
        expect(sha256Of(savePath)).toBe(lostSaveHash);
        expect((repeated.output as { output?: { path?: string; rows?: number; bytes?: number; sha256?: string } }).output).toMatchObject({
          path: savePath,
          rows: 2,
          bytes: statSync(savePath).size,
          sha256: lostSaveHash,
        });
      } else {
        const output = (repeated.output as { output?: { job?: { project?: string; jobId?: string } } }).output;
        expect(output?.job?.project, entry.name).toBe(PROJECT);
        expect(output?.job?.jobId, entry.name).toBe(independentlyObservedJobId);
        expect(backend.job(output?.job?.jobId ?? ""), entry.name).toBeDefined();
      }
      expect(providerRequests(backend), `${entry.name} replay request`).toBe(requestsAfterLost);
      expect(effectCount(backend), `${entry.name} replay effect`).toBe(effectsAfterLost);
      expect(jobIds(backend), `${entry.name} replay job`).toEqual(jobsAfterLost);
      expect(JSON.stringify(backend.state), `${entry.name} replay state`).toBe(stateAfterLost);
      firstOutputs.set(entry.name, {
        output: repeated.output,
        ...(independentlyObservedJobId === undefined ? {} : { jobId: independentlyObservedJobId }),
        ...(lostSaveContent === undefined ? {} : { saveContent: lostSaveContent, saveHash: lostSaveHash }),
      });
    }

    // Restart the real host in a fresh process on the same workspace and verify the durable journal replays all six.
    await host.close();
    hosts.pop();
    const savedEffects = effectCount(backend);
    const savedJobs = jobIds(backend);
    const savedState = JSON.stringify(backend.state);
    const savedRequests = providerRequests(backend);
    host = await realHost(workspace, backend, options, rules);
    expect(host.pid).not.toBe(firstHostPid);
    for (const entry of COMMIT_CASES) {
      const planId = planIds.get(entry.name)!;
      const before = providerRequests(backend);
      const askedBefore = host.asked.length;
      const replayed = await host.call(entry.commit, { planId }, "approve");
      expect(replayed.ok, `${entry.commit} after restart: ${replayed.message ?? ""}`).toBe(true);
      expect(host.asked.slice(askedBefore).some((ask) => ask.action === `bigquery.${entry.commit}` && ask.decision === "approve"), entry.commit).toBe(true);
      expect(replayed.output, `${entry.name} restart replay`).toEqual(firstOutputs.get(entry.name)?.output);
      expect(providerRequests(backend), `${entry.name} restart replay request`).toBe(before);
      expect(effectCount(backend), `${entry.name} restart replay effect`).toBe(savedEffects);
      expect(jobIds(backend), `${entry.name} restart replay job`).toEqual(savedJobs);
      expect(JSON.stringify(backend.state), `${entry.name} restart replay state`).toBe(savedState);
      expect(savedRequests).toBe(providerRequests(backend));
      if (entry.name === "save") {
        const path = join(workspace.root, "saved.jsonl");
        expect(readFileSync(path, "utf8"), "restarted replay keeps the saved file content").toBe(firstOutputs.get(entry.name)?.saveContent);
        expect(sha256Of(path)).toBe(firstOutputs.get(entry.name)?.saveHash);
        expect(savedRows(path)).toEqual(EXPECTED_SAVED_ROWS);
      } else {
        const output = (replayed.output as { output?: { job?: { jobId?: string } } }).output;
        expect(output?.job?.jobId, entry.name).toBe(firstOutputs.get(entry.name)?.jobId);
      }
    }

    // A deliberate new request gets a fresh plan and a fresh operation id and final state.
    for (const entry of COMMIT_CASES) {
      const beforeEffects = effectCount(backend);
      const beforeJobs = jobIds(backend);
      const beforeState = JSON.stringify(backend.state);
      const newPath = join(workspace.root, "saved-new.jsonl");
      const input = entry.name === "save" ? { jobId: JOB, path: newPath, format: "jsonl", overwrite: true } : entry.input(workspace);
      const planned = await host.call(entry.plan, input, "approve");
      expect(planned.ok, `${entry.plan} new: ${planned.message ?? ""}`).toBe(true);
      const planId = (planned.output as { planId: string }).planId;
      expect(planId).not.toBe(planIds.get(entry.name));
      const committed = await host.call(entry.commit, { planId }, "approve");
      expect(committed.ok, `${entry.commit} new: ${committed.message ?? ""}`).toBe(true);
      if (entry.name === "save") {
        expect(existsSync(newPath)).toBe(true);
        expect(savedRows(newPath)).toEqual(EXPECTED_SAVED_ROWS);
        const output = (committed.output as { output?: { path?: string; sha256?: string } }).output;
        expect(output?.path).toBe(newPath);
        expect(output?.sha256).toBe(sha256Of(newPath));
        expect(effectCount(backend)).toBe(beforeEffects);
        expect(jobIds(backend)).toEqual(beforeJobs);
      } else {
        expect(effectCount(backend), `${entry.name} new effect`).toBe(beforeEffects + 1);
        expect(jobIds(backend), `${entry.name} new job`).toHaveLength(beforeJobs.length + 1);
        const newJobId = (committed.output as { output?: { job?: { jobId?: string } } }).output?.job?.jobId;
        expect(newJobId, entry.name).not.toBe(firstOutputs.get(entry.name)?.jobId);
        expect(JSON.stringify(backend.state), entry.name).not.toBe(beforeState);
      }
    }
  }, 90_000);

  test("six ask-effect reads, run_query and cancel obey real host questions and declined metered reads submit no job", async () => {
    const workspace = hostWorkspace([{ alias: "work", email: "work@example.test", level: "write" }]);
    workspaces.push(workspace);
    const backend = syntheticBigQuery();
    seedReadableJob(backend);
    backend.seedJob({
      jobId: CANCEL_JOB,
      sql: ORDERS,
      statementType: "SELECT",
      state: "RUNNING",
      creationTime: NOW - 60_000,
      labels: { oc_plugin: "bigquery-plugin", oc_tool: "query", oc_session: "0000000000000000" },
    });
    const readRules: PermissionRule[] = [
      "query",
      "profile",
      "table",
      "search",
      "saved_read",
      "query_read",
      "run_query",
      "cancel",
    ].map((method) => ({ action: `bigquery.${method}`, resource: "*", effect: "ask" }));
    const host = await realHost(workspace, backend, baseOptions(workspace), readRules);

    const sql = ORDERS;
    const inputs: readonly {
      readonly label: string;
      readonly method: string;
      readonly input: Record<string, unknown>;
      readonly sendsJob: boolean;
      readonly verify?: (output: unknown) => void;
    }[] = [
      {
        label: "query",
        method: "query",
        input: { sql },
        sendsJob: true,
        verify: (output) => expect(output).toMatchObject({ state: "done", bytesBilled: 1048576 }),
      },
      { label: "profile", method: "profile", input: { project: PROJECT, table: `${PROJECT}.sales.orders` }, sendsJob: true },
      {
        label: "table metadata",
        method: "table",
        input: { project: PROJECT, dataset: "sales", table: "orders" },
        sendsJob: false,
        verify: (output) => {
          expect(output).toMatchObject({ type: "TABLE" });
          expect("partitions" in (output as Record<string, unknown>)).toBe(false);
        },
      },
      {
        label: "table partitions",
        method: "table",
        input: { project: PROJECT, dataset: "sales", table: "orders", partitions: true },
        sendsJob: true,
        verify: (output) => {
          expect(output).toMatchObject({
            partitions: [
              { partition: "20261119", rows: 1, bytes: 1024, modified: "2026-11-19T00:00:00.000Z" },
              { partition: "20261120", rows: 1, bytes: 1024, modified: "2026-11-20T00:00:00.000Z" },
            ],
            bytesBilled: 1048576,
            costBasis: "list-price-estimate",
          });
        },
      },
      {
        label: "search",
        method: "search",
        input: { project: PROJECT, location: "US", query: "orders" },
        sendsJob: true,
        verify: (output) => {
          // The account's dataset allow fence keeps the search on the allowed dataset view rather than the region view.
          expect(output).toMatchObject({ via: "dataset", bytesBilled: 10485760, costBasis: "list-price-estimate" });
          expect((output as { matches?: unknown[] }).matches?.length ?? 0).toBeGreaterThan(0);
        },
      },
      { label: "saved_read", method: "saved_read", input: { source: "saved", name: "revenue", scope: { queries: ["revenue"] } }, sendsJob: true },
      { label: "query_read", method: "query_read", input: { source: "query", sql, project: PROJECT, location: "US", scope: { sql, project: PROJECT, location: "US" } }, sendsJob: true },
    ];

    for (const entry of inputs) {
      const requestsBeforeDeny = providerRequests(backend);
      const jobsBeforeDeny = jobIds(backend);
      const resourcesBeforeDeny = resourceState(backend);
      const askedBeforeDeny = host.asked.length;
      const denied = await host.call(entry.method, entry.input, "deny");
      expect(denied.ok, entry.label).toBe(false);
      expect(denied.code, entry.label).toBe("PERMISSION_DENIED");
      expect(host.asked.slice(askedBeforeDeny).some((ask) => ask.action === `bigquery.${entry.method}` && ask.decision === "deny"), entry.label).toBe(true);
      expect(providerRequests(backend), `${entry.label} denied request`).toBe(requestsBeforeDeny);
      expect(jobIds(backend), `${entry.label} denied job`).toEqual(jobsBeforeDeny);
      expect(resourceState(backend), entry.label).toBe(resourcesBeforeDeny);

      const jobsBefore = jobIds(backend);
      const resourcesBefore = resourceState(backend);
      const effectsBefore = effectCount(backend);
      const askedBeforeApprove = host.asked.length;
      const approved = await host.call(entry.method, entry.input, "approve");
      expect(approved.ok, `${entry.label} approved: ${approved.message ?? ""}`).toBe(true);
      expect(host.asked.slice(askedBeforeApprove).some((ask) => ask.action === `bigquery.${entry.method}` && ask.decision === "approve"), entry.label).toBe(true);
      expect(resourceState(backend), `${entry.label} approved write`).toBe(resourcesBefore);
      expect(effectCount(backend), `${entry.label} approved effect`).toBe(effectsBefore);
      expect(jobIds(backend), `${entry.label} approved job`).toHaveLength(jobsBefore.length + (entry.sendsJob ? 1 : 0));
      entry.verify?.(approved.output);
    }

    const planned = await host.call("plan_query", { sql: RESTRICTED, maxBytes: "2MiB" }, "approve");
    expect(planned.ok, planned.message ?? "").toBe(true);
    const planId = (planned.output as { planId: string }).planId;
    const requestsBeforeRunDeny = providerRequests(backend);
    const jobsBeforeRunDeny = jobIds(backend);
    const resourcesBeforeRunDeny = resourceState(backend);
    const runDenied = await host.call("run_query", { planId }, "deny");
    expect(runDenied.ok).toBe(false);
    expect(runDenied.code).toBe("PERMISSION_DENIED");
    expect(providerRequests(backend)).toBe(requestsBeforeRunDeny);
    expect(jobIds(backend)).toEqual(jobsBeforeRunDeny);
    expect(resourceState(backend)).toBe(resourcesBeforeRunDeny);

    const jobsBeforeRun = jobIds(backend);
    const resourcesBeforeRun = resourceState(backend);
    const runApproved = await host.call("run_query", { planId }, "approve");
    expect(runApproved.ok, runApproved.message ?? "").toBe(true);
    expect(jobIds(backend)).toHaveLength(jobsBeforeRun.length + 1);
    expect(resourceState(backend)).toBe(resourcesBeforeRun);
    const runRequest = backend.requests.filter((item) => item.method === "POST" && item.url.endsWith("/jobs") && item.dryRun !== true).at(-1);
    expect((runRequest?.body as { configuration?: { query?: { maximumBytesBilled?: string } } } | undefined)?.configuration?.query?.maximumBytesBilled).toBe(String(2 * 2 ** 20));
    const jobsAfterRun = jobIds(backend);
    const requestsAfterRun = providerRequests(backend);
    const runReplay = await host.call("run_query", { planId }, "approve");
    expect(runReplay.output).toEqual(runApproved.output);
    expect(jobIds(backend)).toEqual(jobsAfterRun);
    expect(providerRequests(backend)).toBe(requestsAfterRun);

    const cancelPlanned = await host.call("plan_cancel", { jobId: CANCEL_JOB }, "approve");
    expect(cancelPlanned.ok, cancelPlanned.message ?? "").toBe(true);
    expect((cancelPlanned.output as { output?: { jobState?: string } }).output?.jobState).toBe("RUNNING");
    const cancelPlanId = (cancelPlanned.output as { planId: string }).planId;
    const requestsBeforeCancelDeny = providerRequests(backend);
    const cancelsBeforeDeny = backend.state.cancels.length;
    const cancelDenied = await host.call("cancel", { planId: cancelPlanId }, "deny");
    expect(cancelDenied.ok).toBe(false);
    expect(cancelDenied.code).toBe("PERMISSION_DENIED");
    expect(providerRequests(backend)).toBe(requestsBeforeCancelDeny);
    expect(backend.state.cancels).toHaveLength(cancelsBeforeDeny);
    expect(backend.job(CANCEL_JOB)?.state).toBe("RUNNING");

    const cancelApproved = await host.call("cancel", { planId: cancelPlanId }, "approve");
    expect(cancelApproved.ok, cancelApproved.message ?? "").toBe(true);
    expect((cancelApproved.output as { output?: { jobState?: string; job?: { jobId?: string } } }).output).toMatchObject({ jobState: "DONE", job: { jobId: CANCEL_JOB } });
    expect(backend.state.cancels.map((entry) => entry.jobId)).toEqual([CANCEL_JOB]);
    expect(backend.job(CANCEL_JOB)).toMatchObject({ state: "DONE", cancelled: true });
    expect(backend.effects.filter((effect) => effect.operation === "jobs.cancel")).toHaveLength(1);
    const requestsAfterCancel = providerRequests(backend);
    const cancelReplay = await host.call("cancel", { planId: cancelPlanId }, "approve");
    expect(cancelReplay.output).toEqual(cancelApproved.output);
    expect(providerRequests(backend)).toBe(requestsAfterCancel);
    expect(backend.state.cancels).toHaveLength(1);
  }, 90_000);

  test("dynamic account removal updates live accounts, preserves restrictions and keeps cursor bindings separate across restart", async () => {
    const workspace = hostWorkspace([
      { alias: "work", email: "work@example.test", level: "write" },
      { alias: "extra", email: "extra@example.test", level: "read" },
    ]);
    workspaces.push(workspace);
    const backend = syntheticBigQuery();
    backend.seedJob({ jobId: "oc_job_one", sql: ORDERS, statementType: "SELECT", state: "DONE", creationTime: NOW - 3_600_000, endTime: NOW - 3_500_000 });
    backend.seedJob({ jobId: "oc_job_two", sql: ORDERS, statementType: "SELECT", state: "DONE", creationTime: NOW - 1_800_000, endTime: NOW - 1_700_000 });
    const rules: PermissionRule[] = [
      { action: "bigquery.accounts_add", resource: "*", effect: "ask" },
      { action: "bigquery.accounts_remove", resource: "*", effect: "ask" },
    ];
    const options = baseOptions(workspace);
    let host = await realHost(workspace, backend, options, rules);

    const askedBeforeAdd = host.asked.length;
    const added = await host.call(
      "accounts_add",
      { alias: "extra", profile: { access: "read", mode: "interactive" }, label: "Extra" },
      "approve",
    );
    expect(added.ok, added.message ?? "").toBe(true);
    expect((added.output as { alias?: string }).alias).toBe("extra");
    expect(host.asked.slice(askedBeforeAdd).some((ask) => ask.action === "bigquery.accounts_add" && ask.decision === "approve")).toBe(true);

    const listed = await host.call("accounts_list", {}, "approve");
    expect((listed.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account).sort()).toEqual(["extra", "work"]);

    const since = "2026-11-19T00:00:00.000Z";
    const extraInitial = await host.call("events_list", { source: "jobs", account: "extra", scope: { projects: [PROJECT] }, since }, "approve");
    expect(extraInitial.ok, extraInitial.message ?? "").toBe(true);
    expect((extraInitial.output as { owner: { id: string } }).owner.id).toBe("mailto:extra@example.test");
    const extraCursor = (extraInitial.output as { cursor: string }).cursor;

    // Cursors never overlap between accounts or scopes, even when the same jobs are visible.
    const scoped = await host.call("events_list", { source: "jobs", account: "work", scope: { projects: [PROJECT] }, since }, "approve");
    expect(scoped.ok, scoped.message ?? "").toBe(true);
    const scopedCursor = (scoped.output as { cursor: string }).cursor;
    const crossAccount = await host.call("events_list", { source: "jobs", account: "extra", scope: { projects: [PROJECT] }, cursor: scopedCursor }, "approve");
    expect(crossAccount).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    const reverseCross = await host.call("events_list", { source: "jobs", account: "work", scope: { projects: [PROJECT] }, cursor: extraCursor }, "approve");
    expect(reverseCross).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    const wrongScope = await host.call("events_list", { source: "jobs", account: "work", cursor: scopedCursor }, "approve");
    expect(wrongScope).toMatchObject({ ok: false, code: "CURSOR_INVALID" });

    // The dynamic account is read-only and inherits the dataset fence.
    const extraWritePlan = await host.call("plan_export", { sql: EXPORT_SQL, project: PROJECT, location: "US", account: "extra" }, "approve");
    expect(extraWritePlan.ok, extraWritePlan.message ?? "").toBe(true);
    const effectsBefore = effectCount(backend);
    const jobsBeforeReadOnly = jobIds(backend);
    const requestsBeforeReadOnly = providerRequests(backend);
    const exportCommit = await host.call("export", { planId: (extraWritePlan.output as { planId: string }).planId }, "approve");
    expect(exportCommit).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(exportCommit.message).toMatch(/account extra cannot commit changes/i);
    expect(exportCommit.message).toMatch(/signed in with Read/i);
    expect(effectCount(backend)).toBe(effectsBefore);
    expect(jobIds(backend)).toEqual(jobsBeforeReadOnly);
    expect(providerRequests(backend)).toBe(requestsBeforeReadOnly);
    const fencedSql = `SELECT order_id FROM \`${PROJECT}.other.orders\``;
    const effectsBeforeFenced = effectCount(backend);
    const jobsBeforeFenced = jobIds(backend);
    const fenced = await host.call(
      "query_read",
      { source: "query", sql: fencedSql, project: PROJECT, location: "US", scope: { sql: fencedSql, project: PROJECT, location: "US" }, account: "extra" },
      "approve",
    );
    expect(fenced).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(fenced.message).toMatch(/`alpha-analytics`\.`other`\.`orders` is outside the account's dataset fence/i);
    expect(effectCount(backend)).toBe(effectsBeforeFenced);
    expect(jobIds(backend)).toEqual(jobsBeforeFenced);

    // Removing one account leaves its sibling live and refuses the removed account's cursor before any provider call.
    const askedBeforeRemove = host.asked.length;
    const removed = await host.call("accounts_remove", { alias: "extra" }, "approve");
    expect(removed.ok, removed.message ?? "").toBe(true);
    expect(host.asked.slice(askedBeforeRemove).some((ask) => ask.action === "bigquery.accounts_remove" && ask.decision === "approve")).toBe(true);
    const afterRemove = await host.call("accounts_list", {}, "approve");
    expect((afterRemove.output as { accounts: { account: string }[] }).accounts.map((entry) => entry.account)).toEqual(["work"]);
    const requestsBeforeRemovedRead = providerRequests(backend);
    const removedRead = await host.call("events_list", { source: "jobs", account: "extra", scope: { projects: [PROJECT] }, cursor: extraCursor }, "approve");
    expect(removedRead).toMatchObject({ ok: false, code: "ACCOUNT_UNKNOWN" });
    expect(providerRequests(backend)).toBe(requestsBeforeRemovedRead);
    const sibling = await host.call("events_list", { source: "jobs", account: "work", since }, "approve");
    expect(sibling.ok, sibling.message ?? "").toBe(true);
    expect((sibling.output as { events: unknown[] }).events.length).toBeGreaterThan(0);

    // Paging and fresh-process resumption deliver every job once, and a later job arrives alone.
    const page1 = await host.call("events_list", { source: "jobs", account: "work", limit: 1, since }, "approve");
    expect(page1.ok, page1.message ?? "").toBe(true);
    const p1 = page1.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    expect(p1.events).toHaveLength(1);
    expect(p1.more).toBe(true);
    const page2 = await host.call("events_list", { source: "jobs", account: "work", limit: 1, cursor: p1.cursor }, "approve");
    expect(page2.ok, page2.message ?? "").toBe(true);
    const p2 = page2.output as { events: { external_id: string }[]; cursor: string; more: boolean };
    const pageEvents = [...p1.events, ...p2.events].map((event) => event.external_id);
    expect(new Set(pageEvents).size).toBe(2);

    const firstHostPid = host.pid;
    await host.close();
    hosts.pop();
    host = await realHost(workspace, backend, options, rules);
    expect(host.pid).not.toBe(firstHostPid);
    const resumed = await host.call("events_list", { source: "jobs", account: "work", cursor: p2.cursor }, "approve");
    expect(resumed.ok, resumed.message ?? "").toBe(true);
    expect((resumed.output as { events: unknown[] }).events).toEqual([]);
    const resumedCursor = (resumed.output as { cursor: string }).cursor;
    backend.advance(600_000);
    backend.seedJob({ jobId: "oc_job_three", sql: ORDERS, statementType: "SELECT", state: "DONE", creationTime: backend.now() - 300_000, endTime: backend.now() - 240_000 });
    const later = await host.call("events_list", { source: "jobs", account: "work", cursor: resumedCursor }, "approve");
    expect(later.ok, later.message ?? "").toBe(true);
    const laterEvents = (later.output as { events: { external_id: string }[] }).events;
    expect(laterEvents).toHaveLength(1);
    expect(laterEvents[0]?.external_id).toContain("oc_job_three");
    expect(pageEvents).not.toContain(laterEvents[0]?.external_id);

    // Re-adding the alias with another owner does not accept the old cursor.
    workspace.credentials.get("extra")!.email = "other@example.test";
    const readded = await host.call(
      "accounts_add",
      { alias: "extra", profile: { access: "read", mode: "interactive" } },
      "approve",
    );
    expect(readded.ok, readded.message ?? "").toBe(true);
    const oldCursorOnNewOwner = await host.call("events_list", { source: "jobs", account: "extra", scope: { projects: [PROJECT] }, cursor: extraCursor }, "approve");
    expect(oldCursorOnNewOwner).toMatchObject({ ok: false, code: "CURSOR_INVALID" });
    const freshOwner = await host.call("events_list", { source: "jobs", account: "extra", scope: { projects: [PROJECT] }, since }, "approve");
    expect(freshOwner.ok, freshOwner.message ?? "").toBe(true);
    expect((freshOwner.output as { owner: { id: string } }).owner.id).toBe("mailto:other@example.test");
  }, 60_000);
});
