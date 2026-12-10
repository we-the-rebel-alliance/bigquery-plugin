/**
 * The sources' reads (design §10): the `bigquery.jobs` events source, the `bigquery.saved` and `bigquery.query` snapshots
 * with `saved_list` as the saved source's bind-time read, and the plugin's one `probe`. `src/handlers/sources.ts` turns
 * them into the handler table's methods; this module holds the reads themselves, so tests and the conformance fixture
 * call them the same way.
 */

export { eventsPage, type SourceDeps } from "./events.js";
export { probeSource } from "./probe.js";
export { queryRead } from "./query.js";
export { savedList, savedRead } from "./saved.js";
