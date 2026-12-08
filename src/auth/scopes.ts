/**
 * The read path's local scope check (design §3, §14.1 "scope checks"). Both levels request `bigquery`; a token that
 * carries `cloud-platform` can use BigQuery too, which is what a gcloud user credential gets by default, so a headless
 * account is accepted with either. Nothing is sent to Google before the check: a grant missing both is
 * `AUTH_SCOPE_MISSING`.
 */
import { SCOPES } from "../domain/levels.js"

/** The scopes BigQuery accepts for `jobs.insert`: `bigquery`, or `cloud-platform` (Google's jobs.insert page, §17 [4a]). */
const BIGQUERY_SCOPES: readonly string[] = [SCOPES.bigquery, "https://www.googleapis.com/auth/cloud-platform"]

/** True when one of the granted scopes lets BigQuery run a job. */
export function canUseBigQuery(granted: readonly string[]): boolean {
  return BIGQUERY_SCOPES.some((scope) => granted.includes(scope))
}
