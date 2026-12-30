/**
 * The free metadata snapshot sources: `bigquery.datasets`, `bigquery.tables` and `bigquery.routines` (design §10).
 *
 * Each is a `list` snapshot over a fixed, confirmed scope: projects for datasets, and project.dataset paths for tables
 * and routines. Every scope is an exact non-empty array of validated names, confirmed by the person before the read.
 * A project or dataset outside the account's dataset fence is skipped, so a fenced dataset is never named. The read is
 * free: no job is created and no byte cap or ledger reservation applies. The answer is the registry's `list` shape,
 * at most 50 items, each an id, text and short note; the ids are bounded to the schema's 128 characters, with a stable
 * hash when a full path is longer.
 */
import { createHash } from "node:crypto";
import { DATASET_ID, PROJECT_ID } from "../domain/reference.js";
import { isFenced } from "../guards/fence.js";
import { settingsOf } from "../guards/settings.js";
import { sourceError } from "./errors.js";
import type { SourceDeps } from "./events.js";
import { parseScope } from "./scope.js";
import { cut } from "./table.js";

/** The registry's `list` shape: at most 50 items, each with an id and text. */
export interface ListData {
  readonly items: readonly { readonly id: string; readonly text: string; readonly note?: string }[];
  readonly editable: false;
}

/** A free metadata snapshot answer: the registry's `list` shape, its asOf time and the trust mark. */
export interface ListAnswer {
  readonly data: ListData;
  readonly asOf: string;
  readonly trust: "untrusted";
}

const MAX_ITEMS = 50;
const MAX_SCOPE_ITEMS = 20;
const MAX_PAGES = 20;

/** An id inside the `list` schema's 128-character bound: the path itself, or a stable hash of a longer one. */
function itemId(value: string): string {
  if (value.length <= 128) return value;
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 40)}`;
}

/** A project id scope, in sorted unique order, bounded to 20 exact projects. */
function projectsOf(scope: unknown): readonly string[] {
  const parsed = parseScope(scope, { source: "bigquery.datasets", keys: [{ key: "projects", kind: "set" }] });
  const projects = [...new Set((parsed!["projects"] as readonly string[]).slice())].sort();
  if (projects.length > MAX_SCOPE_ITEMS) {
    throw sourceError("INPUT_INVALID", `The bigquery.datasets scope names ${projects.length} projects, and a read lists at most ${MAX_SCOPE_ITEMS}.`, `Pass at most ${MAX_SCOPE_ITEMS} project ids in scope.projects.`);
  }
  for (const project of projects) {
    if (!PROJECT_ID.test(project)) {
      throw sourceError("INPUT_INVALID", "A project in the scope is not a Google Cloud project id.", "Pass project ids such as my-project-1234 in scope.projects.");
    }
  }
  return projects;
}

/** A project.dataset scope, in sorted unique order, bounded to 20 exact datasets. */
function datasetsOf(scope: unknown, source: "bigquery.tables" | "bigquery.routines"): readonly { readonly project: string; readonly dataset: string }[] {
  const parsed = parseScope(scope, { source, keys: [{ key: "datasets", kind: "set" }] });
  const named = [...new Set(parsed!["datasets"] as readonly string[])].sort();
  if (named.length > MAX_SCOPE_ITEMS) {
    throw sourceError("INPUT_INVALID", `The ${source} scope names ${named.length} datasets, and a read lists at most ${MAX_SCOPE_ITEMS}.`, `Pass at most ${MAX_SCOPE_ITEMS} project.dataset paths in scope.datasets.`);
  }
  const out: { project: string; dataset: string }[] = [];
  for (const value of named) {
    const at = value.lastIndexOf(".");
    const project = at > 0 ? value.slice(0, at) : "";
    const dataset = at > 0 ? value.slice(at + 1) : "";
    if (!PROJECT_ID.test(project) || !DATASET_ID.test(dataset)) {
      throw sourceError("INPUT_INVALID", `The scope entry ${cut(value, 64)} is not a project.dataset path.`, "Pass each scope.datasets entry as project.dataset with valid ids.");
    }
    out.push({ project, dataset });
  }
  return out;
}

/** A free list answer, at the fixed clock's time, with the trust mark. */
function listAnswer(deps: SourceDeps, items: readonly { readonly id: string; readonly text: string; readonly note?: string }[]): ListAnswer {
  return {
    data: { items: items.slice(0, MAX_ITEMS), editable: false },
    asOf: new Date(deps.ports.clock.now()).toISOString(),
    trust: "untrusted",
  };
}

/** `datasets_read`: the datasets of each confirmed project, free. */
export async function datasetsRead(deps: SourceDeps, input: { readonly scope?: unknown }): Promise<ListAnswer> {
  const projects = projectsOf(input.scope);
  const fence = settingsOf(deps.options, deps.account).fence;
  const items: { id: string; text: string; note?: string }[] = [];
  let calls = 0;
  for (const project of projects) {
    if (items.length >= MAX_ITEMS || calls >= MAX_PAGES) break;
    let pageToken: string | undefined;
    while (items.length < MAX_ITEMS && calls < MAX_PAGES) {
      const page = await deps.ports.bigquery.listDatasets(
        {
          account: deps.account,
          project,
          maxResults: MAX_ITEMS - items.length,
          ...(pageToken !== undefined ? { pageToken } : {}),
        },
        deps.signal,
      );
      calls += 1;
      for (const entry of page.items) {
        const dataset = entry.ref.datasetId;
        if (isFenced(fence, { project, dataset, name: dataset, kind: "dataset" })) continue;
        const path = `${project}.${dataset}`;
        const note = entry.location !== undefined && entry.location !== "" ? `location ${entry.location}` : undefined;
        items.push({ id: itemId(path), text: cut(path, 200), ...(note !== undefined ? { note: cut(note, 200) } : {}) });
        if (items.length >= MAX_ITEMS) break;
      }
      pageToken = page.nextPageToken;
      if (pageToken === undefined) break;
    }
  }
  return listAnswer(deps, items);
}

/** `tables_read`: the tables of each confirmed dataset, free. */
export async function tablesRead(deps: SourceDeps, input: { readonly scope?: unknown }): Promise<ListAnswer> {
  const datasets = datasetsOf(input.scope, "bigquery.tables");
  const fence = settingsOf(deps.options, deps.account).fence;
  const items: { id: string; text: string; note?: string }[] = [];
  let calls = 0;
  for (const { project, dataset } of datasets) {
    if (items.length >= MAX_ITEMS || calls >= MAX_PAGES) break;
    if (isFenced(fence, { project, dataset, name: dataset, kind: "dataset" })) continue;
    let pageToken: string | undefined;
    while (items.length < MAX_ITEMS && calls < MAX_PAGES) {
      const page = await deps.ports.bigquery.listTables(
        {
          account: deps.account,
          dataset: { projectId: project, datasetId: dataset },
          maxResults: MAX_ITEMS - items.length,
          ...(pageToken !== undefined ? { pageToken } : {}),
        },
        deps.signal,
      );
      calls += 1;
      for (const table of page.items) {
        const ref = table.tableReference;
        if (!ref.projectId || !ref.datasetId || !ref.tableId) continue;
        if (isFenced(fence, { project: ref.projectId, dataset: ref.datasetId, name: ref.tableId, kind: "table" })) continue;
        const path = `${ref.projectId}.${ref.datasetId}.${ref.tableId}`;
        const type = table.type ?? "TABLE";
        const description = table.description !== undefined ? `: ${table.description}` : "";
        items.push({ id: itemId(path), text: cut(path, 200), note: cut(`${type}${description}`, 200) });
        if (items.length >= MAX_ITEMS) break;
      }
      pageToken = page.nextPageToken;
      if (pageToken === undefined) break;
    }
  }
  return listAnswer(deps, items);
}

/** `routines_read`: the routines of each confirmed dataset, free. */
export async function routinesRead(deps: SourceDeps, input: { readonly scope?: unknown }): Promise<ListAnswer> {
  const datasets = datasetsOf(input.scope, "bigquery.routines");
  const fence = settingsOf(deps.options, deps.account).fence;
  const items: { id: string; text: string; note?: string }[] = [];
  let calls = 0;
  for (const { project, dataset } of datasets) {
    if (items.length >= MAX_ITEMS || calls >= MAX_PAGES) break;
    if (isFenced(fence, { project, dataset, name: dataset, kind: "dataset" })) continue;
    let pageToken: string | undefined;
    while (items.length < MAX_ITEMS && calls < MAX_PAGES) {
      const page = await deps.ports.bigquery.listRoutines(
        {
          account: deps.account,
          dataset: { projectId: project, datasetId: dataset },
          maxResults: MAX_ITEMS - items.length,
          ...(pageToken !== undefined ? { pageToken } : {}),
        },
        deps.signal,
      );
      calls += 1;
      for (const routine of page.items) {
        const ref = routine.routineReference;
        if (!ref.projectId || !ref.datasetId || !ref.routineId) continue;
        if (isFenced(fence, { project: ref.projectId, dataset: ref.datasetId, name: ref.routineId, kind: "routine" })) continue;
        const path = `${ref.projectId}.${ref.datasetId}.${ref.routineId}`;
        const details = [routine.routineType ?? "ROUTINE", ...(routine.language !== undefined ? [routine.language] : []), ...(routine.remoteFunctionOptions !== undefined ? ["remote"] : [])];
        items.push({ id: itemId(path), text: cut(path, 200), note: cut(details.join(", "), 200) });
        if (items.length >= MAX_ITEMS) break;
      }
      pageToken = page.nextPageToken;
      if (pageToken === undefined) break;
    }
  }
  return listAnswer(deps, items);
}
