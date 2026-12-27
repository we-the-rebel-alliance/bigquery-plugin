/**
 * The objects a planned statement reads and the metadata versions of its views, materialized views and routines. Both
 * are recorded in the plan and compared again after the commit's fresh dry run, so a changed reference or a defined
 * object redefined after the preview is `PLAN_CHANGED` before dispatch.
 */
import type { ReferenceVersion } from "../domain/plans.js"
import type { PreparedRead } from "../guards/read.js"
import type { ScriptStatementInput } from "./scripts.js"
import { referencesOf, type Target, unionTargets } from "./statistics.js"

const SAFE = /^[A-Za-z0-9_.:-]{1,1024}$/
const label = (parts: readonly string[]) => parts.map((part) => (SAFE.test(part) ? part : "object")).join(".")

/** Every table, view, routine and property graph the statement reads, from the dry run and expansion. */
export function referenceTargets(prepared: PreparedRead, script?: readonly ScriptStatementInput[]): Target[] {
  const out: Target[] = [...referencesOf(prepared.statistics)]
  for (const facts of prepared.tables) {
    out.push({
      kind: facts.kind === "view" ? "view" : "table",
      project: facts.project,
      dataset: facts.dataset,
      name: facts.table,
      label: facts.name,
      source: "referenced",
    })
  }
  for (const facts of prepared.views) {
    out.push({ kind: "view", project: facts.project, dataset: facts.dataset, name: facts.table, label: facts.name, source: "referenced" })
  }
  for (const routine of prepared.routines) {
    const ref = routine.routineReference
    out.push({
      kind: "routine",
      project: ref.projectId,
      dataset: ref.datasetId,
      name: ref.routineId,
      label: label([ref.projectId, ref.datasetId, ref.routineId]),
      source: "referenced",
    })
  }
  for (const graph of prepared.statistics.referencedPropertyGraphs ?? []) {
    out.push({
      kind: "property graph",
      project: graph.projectId,
      dataset: graph.datasetId,
      name: graph.propertyGraphId,
      label: label([graph.projectId, graph.datasetId, graph.propertyGraphId]),
      source: "referenced",
    })
  }
  for (const statement of script ?? []) out.push(...statement.references)
  return unionTargets(out)
}

/** A stable fingerprint of one view's, materialized view's or routine's metadata and definition at plan time. */
export function referenceVersions(prepared: PreparedRead): ReferenceVersion[] {
  const out: ReferenceVersion[] = []
  for (const facts of [...prepared.tables, ...prepared.views]) {
    if (facts.kind !== "view" && !facts.materialized) continue
    const info = facts.info
    const version = JSON.stringify({
      etag: info.etag ?? null,
      lastModifiedTime: info.lastModifiedTime ?? null,
      type: info.type ?? null,
      query: info.view?.query ?? info.materializedView?.query ?? null,
      useLegacySql: info.view?.useLegacySql === true,
      schema: info.schema?.fields ?? null,
    })
    out.push({ kind: facts.materialized ? "materialized view" : "view", project: facts.project, dataset: facts.dataset, name: facts.table, version })
  }
  for (const routine of prepared.routines) {
    const ref = routine.routineReference
    const version = JSON.stringify({
      etag: routine.etag ?? null,
      lastModifiedTime: routine.lastModifiedTime ?? null,
      routineType: routine.routineType ?? null,
      language: routine.language ?? null,
      definitionBody: routine.definitionBody ?? null,
      remoteFunctionOptions: routine.remoteFunctionOptions ?? null,
      arguments: routine.arguments ?? null,
    })
    out.push({ kind: "routine", project: ref.projectId, dataset: ref.datasetId, name: ref.routineId, version })
  }
  return out.sort((left, right) => key(left).localeCompare(key(right)))
}

const key = (item: ReferenceVersion) => `${item.kind}|${item.project}|${item.dataset}|${item.name}`

/** Whether two sets of referenced views, materialized views and routines have the same objects and versions. */
export function sameReferenceVersions(left: readonly ReferenceVersion[], right: readonly ReferenceVersion[]): boolean {
  if (left.length !== right.length) return false
  const byKey = new Map(left.map((item) => [key(item), item.version]))
  return right.every((item) => byKey.get(key(item)) === item.version)
}
