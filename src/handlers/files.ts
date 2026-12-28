/**
 * `plan_save` and `save` (design §7): preview writing a **finished** query job's result table into a local CSV, JSONL
 * or Parquet file, then write it. Its class is export: under `ask-changes` the whole save asks before it runs, and the
 * access level is final.
 *
 * The fence is checked over the objects `jobs.get` names, exactly as `job` does before it shows a row: a job over a
 * fenced dataset is not saved to a file, and a cache hit that names nothing cannot be checked, so it is refused under a
 * fence. Google's free calls only: `jobs.get` and `getQueryResults` paging. A result table expires 24 hours after the
 * original run, and a missing one is `RESULTS_EXPIRED`.
 */

import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register";
import { BigQueryError } from "../domain/errors.js";
import type { JobReference } from "../domain/google.js";
import type { PlannedSave } from "../domain/plans.js";
import { convertRows, FileWriter, resolveTarget, SAVE_PAGE_ROWS, type SaveFormat, type SaveTarget } from "../files/index.js";
import { assertFenced, type FenceObject } from "../guards/fence.js";
import { failureFor } from "../guards/jobfail.js";
import { locationOf, projectOf, settingsOf } from "../guards/settings.js";
import type { JobStatus, ResultPage } from "../ports.js";
import { mapped } from "../refusals.js";
import { assertPlanOwner, currentMailtoOwnerId } from "../sources/owner.js";
import { type HandlerContext, type HandlerDeps, withCall } from "./context.js";
import { commitOutput, SAVE_ACTION_OUTPUT, SAVE_INPUT, SAVE_OUTPUT } from "./schemas.js";

const expired = () => new BigQueryError("RESULTS_EXPIRED", "The job's result table is gone", "Run the query again; a result table expires 24 hours after the original run.");

/** What plan_save takes and what the commit re-checks. */
interface SaveInput {
  readonly project?: string;
  readonly jobId: string;
  readonly location?: string;
  readonly path: string;
  readonly format: SaveFormat;
  readonly overwrite?: boolean;
}

/** The objects a job names, as the fence sees them. */
function jobObjects(status: JobStatus): FenceObject[] {
  const out: FenceObject[] = [];
  for (const ref of status.referencedTables ?? []) out.push({ project: ref.projectId, dataset: ref.datasetId, name: ref.tableId, kind: "table" });
  for (const ref of status.referencedLogicalViews ?? []) out.push({ project: ref.projectId, dataset: ref.datasetId, name: ref.tableId, kind: "view" });
  for (const ref of status.referencedRoutines ?? []) out.push({ project: ref.projectId, dataset: ref.datasetId, name: ref.routineId, kind: "routine" });
  return out;
}

/** The path and the job, checked without writing: the commit runs the same checks again. */
async function inspect(input: SaveInput, context: HandlerContext): Promise<{ target: SaveTarget; status: JobStatus; page: ResultPage; job: { project: string; jobId: string; location: string } }> {
  const account = context.account;
  const settings = settingsOf(context.options, account);
  const project = projectOf(settings, input.project);
  const location = locationOf(settings, input.location);

  // The path comes before any Google call: a refused path costs nothing.
  const target = resolveTarget({ path: input.path, ...(input.overwrite === true ? { overwrite: true } : {}) }, context.options);

  const ref = { projectId: project, jobId: input.jobId, ...(location !== undefined ? { location } : {}) };
  let status: JobStatus;
  try {
    status = await context.ports.bigquery.getJob(account, ref, context.signal);
  } catch (error) {
    if (error instanceof BigQueryError && error.code === "NOT_FOUND") throw expired();
    throw error;
  }
  if (status.state !== "DONE") {
    throw new BigQueryError("INPUT_INVALID", "The job is still running, so its result table is not final", "Wait for it with job({ wait: 30 }), then save it.");
  }
  const failure = failureFor(status);
  if (failure) throw failure;

  const objects = jobObjects(status);
  const blind = status.cacheHit === true && objects.length === 0;
  if (blind && (settings.fence?.allow !== undefined || settings.fence?.deny !== undefined)) {
    throw new BigQueryError(
      "DATASET_FENCED",
      "The job's result came from the query cache, so BigQuery names none of the objects it read and the account's dataset fence cannot be checked",
      "Run the query with query, which checks it before it runs.",
    );
  }
  assertFenced(settings.fence, objects);

  let page: ResultPage;
  try {
    page = await context.ports.bigquery.results(account, status.ref, { timeoutMs: 0, maxResults: SAVE_PAGE_ROWS }, context.signal);
  } catch (error) {
    if (error instanceof BigQueryError && error.code === "NOT_FOUND") throw expired();
    throw error;
  }
  const job = { project: status.ref.projectId, jobId: status.ref.jobId, location: status.ref.location ?? location ?? "" };
  return { target, status, page, job };
}

/** Writes the inspected file, paging every remaining row through the caps. */
async function write(target: SaveTarget, ref: JobReference, page: ResultPage, format: SaveFormat, context: HandlerContext): Promise<{ path: string; rows: number; bytes: number; sha256: string }> {
  const schema = page.schema ?? [];
  const writer = new FileWriter(target.path, format, schema, { maxRows: context.options.maxSaveRows, maxBytes: context.options.maxSaveBytes });
  try {
    writer.write(convertRows(schema, page.rows));
    while (page.pageToken !== undefined) {
      page = await context.ports.bigquery.results(context.account, ref, { timeoutMs: 0, maxResults: SAVE_PAGE_ROWS, pageToken: page.pageToken }, context.signal);
      writer.write(convertRows(schema, page.rows));
    }
    const written = writer.finish();
    return { path: target.path, rows: written.rows, bytes: written.bytes, sha256: written.sha256 };
  } catch (error) {
    writer.abort();
    if (error instanceof BigQueryError && error.code === "NOT_FOUND") throw expired();
    throw error;
  }
}

/** A save plan: the preview, the committing method and the file the commit re-checks. */
async function plan(input: SaveInput, context: HandlerContext): Promise<Record<string, unknown>> {
  const { target, page, job } = await inspect(input, context);
  const rows = page.totalRows === undefined ? undefined : Number(page.totalRows);
  const output = {
    path: target.path,
    format: input.format,
    job,
    ...(rows === undefined ? {} : { rows }),
    trust: "untrusted",
  };
  const authCallOptions = context.sessionID !== "" ? { sessionID: context.sessionID } : undefined;
  const ownerId = await currentMailtoOwnerId(context.ports.auth, context.account, context.signal, authCallOptions);
  const save: PlannedSave = {
    account: context.account,
    ...(ownerId === undefined ? {} : { ownerId }),
    project: job.project,
    jobId: job.jobId,
    ...(job.location !== "" ? { location: job.location } : {}),
    path: target.path,
    format: input.format,
    ...(input.overwrite === true ? { overwrite: true } : {}),
  };
  return {
    method: "save",
    output,
    changes: [`Write the result of job ${job.jobId} to ${target.path} as ${input.format}.`],
    trust: "untrusted",
    save,
  };
}

/** A save commit: the plan's file, re-checked and written, with the action's output and trust mark. */
async function saveCommit(plan: PlannedSave, context: HandlerContext): Promise<Record<string, unknown>> {
  const authCallOptions = context.sessionID !== "" ? { sessionID: context.sessionID } : undefined;
  await assertPlanOwner(context.ports.auth, context.account, plan.ownerId, context.signal, authCallOptions);
  const { target, status, page } = await inspect(
    {
      project: plan.project,
      jobId: plan.jobId,
      ...(plan.location !== undefined ? { location: plan.location } : {}),
      path: plan.path,
      format: plan.format,
      ...(plan.overwrite === true ? { overwrite: true } : {}),
    },
    context,
  );
  const written = await write(target, status.ref, page, plan.format, context);
  return { output: { ...written, trust: "untrusted" }, trust: "untrusted" };
}

/** The save a commit carries. */
function savePlanOf(plan: unknown): PlannedSave {
  const held = plan as { save?: PlannedSave } | undefined;
  if (held?.save === undefined) throw new BigQueryError("PLAN_INVALID", "The plan carries no file to save", "Plan it again with plan_save, then commit with the planId it answers.");
  return held.save;
}

export function fileHandlers(deps: HandlerDeps): Record<"plan_save" | "save", MethodHandler> {
  return {
    plan_save: {
      description: "Plan writing a finished query's results to a local CSV, JSONL or Parquet file: the path, the format and the job, with no file written.",
      input: SAVE_INPUT,
      output: SAVE_ACTION_OUTPUT,
      run: mapped(async (input, call) => plan(input as unknown as SaveInput, withCall(deps, call))),
    },
    save: {
      description: "Commit a plan_save by its planId: write the finished query's results to the file the preview showed; never calls BigQuery's billed API.",
      input: { type: "object", properties: {}, additionalProperties: false },
      output: commitOutput(SAVE_OUTPUT),
      run: mapped(async (_input, call) => saveCommit(savePlanOf(call.plan), withCall(deps, call))),
    },
  };
}
