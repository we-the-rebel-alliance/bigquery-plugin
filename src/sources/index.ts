/**
 * The sources' reads (design §10): the `bigquery.jobs` events source, the `bigquery.saved` and `bigquery.query` snapshots
 * with `saved_list` as the saved source's bind-time read, and the plugin's one `probe`. `src/handlers/sources.ts` turns
 * them into the handler table's methods; this module holds the reads themselves, so tests and the conformance fixture
 * call them the same way.
 */

export { datasetsRead, type ListAnswer, type ListData, routinesRead, tablesRead } from "./catalog.js";
export { bindingOf } from "./cursor.js";
export { sourceError } from "./errors.js";
export { eventsPage, LIST_CALLS, LOOKBACK_MS, MAX_DARK, MAX_PAGE_BYTES, RETENTION_MS, SETTLE_MS, type SourceDeps, UNFINISHED_CALLS } from "./events.js";
export { probeSource } from "./probe.js";
export { queryRead } from "./query.js";
export { type SavedListAnswer, savedList, savedRead } from "./saved.js";
export { DEFAULT_MAX_BYTES, type SnapshotAnswer, type TableData } from "./table.js";
