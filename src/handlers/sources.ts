/**
 * The source methods (design §10): `events_list`, `saved_read`, `saved_list` (the saved source's bind-time suggest read)
 * and `probe`. A source read answers the contract's page or snapshot; a failure is a contract refusal, which `mapped`
 * builds from the plugin's own codes.
 */
import { EVENTS_LIST_INPUT_SCHEMA, LIST_OPTIONS_SCHEMA, PAGE_SCHEMA, PROBE_SCHEMA } from "@we-the-rebel-alliance/plugin-contract/events";
import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register";
import { mapped } from "../refusals.js";
import { datasetsRead, eventsPage, probeSource, queryRead, routinesRead, type SourceDeps, savedList, savedRead, tablesRead } from "../sources/index.js";
import type { HandlerDeps } from "./context.js";
import { DATASETS_READ_INPUT, LIST_SNAPSHOT_OUTPUT, PROBE_INPUT, QUERY_READ_INPUT, ROUTINES_READ_INPUT, SAVED_LIST_INPUT, SAVED_READ_INPUT, SNAPSHOT_OUTPUT, TABLES_READ_INPUT } from "./schemas.js";

const depsOf = (deps: HandlerDeps, call: { account: string; sessionID: string; signal: AbortSignal }): SourceDeps => ({ ports: deps.ports, options: deps.options, account: call.account, sessionID: call.sessionID, signal: call.signal });

export function sourceHandlers(deps: HandlerDeps): Record<"events_list" | "saved_read" | "saved_list" | "query_read" | "datasets_read" | "tables_read" | "routines_read" | "probe", MethodHandler> {
  return {
    events_list: {
      description: "The bigquery.jobs source: the jobs this account finished, oldest first, from a cursor.",
      input: EVENTS_LIST_INPUT_SCHEMA,
      output: PAGE_SCHEMA,
      run: mapped(async (input, call) => eventsPage(depsOf(deps, call), input)),
    },
    saved_read: {
      description: "The bigquery.saved source: one saved query's result, as a table.",
      input: SAVED_READ_INPUT,
      output: SNAPSHOT_OUTPUT,
      run: mapped(async (input, call) => savedRead(depsOf(deps, call), input["name"] as string, input["scope"])),
    },
    saved_list: {
      description: "The saved queries this source may run, each with its SQL and a free estimate, for a person to confirm; a confirmed scope limits the list to its selected queries.",
      input: SAVED_LIST_INPUT,
      output: LIST_OPTIONS_SCHEMA,
      run: mapped(async (input, call) => savedList(depsOf(deps, call), input["scope"])),
    },
    query_read: {
      description: "The bigquery.query source: the app's own SQL, one statement, run through the read path as a table.",
      input: QUERY_READ_INPUT,
      output: SNAPSHOT_OUTPUT,
      run: mapped(async (input, call) => queryRead(depsOf(deps, call), input)),
    },
    datasets_read: {
      description: "The bigquery.datasets source: the datasets of each confirmed project, as a free list snapshot.",
      input: DATASETS_READ_INPUT,
      output: LIST_SNAPSHOT_OUTPUT,
      run: mapped(async (input, call) => datasetsRead(depsOf(deps, call), input as { readonly scope?: unknown })),
    },
    tables_read: {
      description: "The bigquery.tables source: the tables of each confirmed project.dataset, as a free list snapshot.",
      input: TABLES_READ_INPUT,
      output: LIST_SNAPSHOT_OUTPUT,
      run: mapped(async (input, call) => tablesRead(depsOf(deps, call), input as { readonly scope?: unknown })),
    },
    routines_read: {
      description: "The bigquery.routines source: the routines of each confirmed project.dataset, as a free list snapshot.",
      input: ROUTINES_READ_INPUT,
      output: LIST_SNAPSHOT_OUTPUT,
      run: mapped(async (input, call) => routinesRead(depsOf(deps, call), input as { readonly scope?: unknown })),
    },
    probe: {
      description: "The signed-in account behind a source, with no BigQuery content.",
      input: PROBE_INPUT,
      output: PROBE_SCHEMA,
      run: mapped(async (input, call) => probeSource(depsOf(deps, call), input)),
    },
  };
}
