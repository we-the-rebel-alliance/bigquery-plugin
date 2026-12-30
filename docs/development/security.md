# Security

## What leaves the machine

The plugin sends requests to Google only: `bigquery.googleapis.com` for BigQuery's REST API, `oauth2.googleapis.com`
for the token exchange and refresh, and `accounts.google.com` for the sign-in page. No request goes anywhere else, and
nothing is sent to a third party.

A request carries the SQL or the described statement, its parameters, the project and location, the byte cap and the
labels; and the account's bearer token in its `Authorization` header. It never carries another account's token. Google's
answer carries BigQuery data and its error text, both treated as untrusted.

## Scopes

| Level | Scopes |
|---|---|
| Read | `openid`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/bigquery` |
| Read and write | the same, plus `https://www.googleapis.com/auth/bigquery.insertdata` |

`bigquery` is the scope BigQuery needs; `insertdata` grants nothing beyond it but marks a sign-in as Read and write at
Google's own consent screen. Extra scopes named in a profile are added only when the person signs in again. No scope
for Drive, Gmail or Cloud Storage is ever requested.

A profile can name extra `scopes`, such as `drive.readonly` for a Drive external table; they are requested at the next
sign-in; no other request asks for them.

## Redaction

- A status reason is redacted and cut to one line of at most 160 characters.
- A refusal's message and next step are built from the plugin's codes and validated identifiers, never from Google's
  text or from a row; Google's own message is kept on the error for a log and is not carried into a refusal.
- A bus event carries `{ capability, account, reason }` and nothing else; the writer screens it for secrets.
- A credential never reaches a log, a fixture, a doc or status. A fixture that needs a person's address uses
  `example.test`/`example.com`.

## Plan, then commit

A change is a free dry run, a preview and a plan the person confirms:

1. the planner dry-runs the statement, classifies it from BigQuery's own answer, checks the dataset fence, and returns
   the preview (exact SQL, parameters, project, location, targets, referenced objects, export URI or grants, bytes,
   cost, cap and budget, and the reason for an admin plan) and the private statement;
2. `register` mints a 128-bit plan id and keeps each preview and its result in
   `opencode/plugin-data/bigquery/execution.sqlite` inside the user's data folder (`$XDG_DATA_HOME`, otherwise
   `~/.local/share`), readable only by that user's account. It holds the whole preview, with query text and names and
   whatever the question shortens, and no sign-in token or key. A plan can be committed for 15 minutes, including after
   a restart, and the commit follows the access level and the person's OpenCode rules; a preview's content is deleted when its commit ends, or at the next preview
   or start after its 15 minutes if nobody commits it; its ids and times and the answer of a successful commit stay for
   at least seven days, and a commit with an unknown outcome stays on record without the content, so nothing is sent
   twice;
3. the commit takes `{ planId }` alone, runs as the account that planned it, requires the write level, rechecks the
   current ceiling and atomically reserves the plan's cap, and re-checks the statement with a fresh dry run; a change to
   its targets, references, a referenced view, materialized view or routine version, location or estimate since the
   preview is `PLAN_CHANGED`, a spent budget is `BUDGET_EXCEEDED`, and the plan is spent once;
4. permissions are allowed by default under `access: "all"`: every non-denied method runs without a forced prompt,
   while a user OpenCode ask or deny rule, `access: "ask-changes"`, `access: "read-only"`, a manifest `effect: "deny"`,
   operator policies, signed action grants and durable single-use plans remain enforced on every door. The grant
   receipt lives in one file per grant under the plugin's state folder, created with an atomic exclusive create; a
   store that cannot record a receipt refuses with `GRANT_INVALID`.

The commit runs with the plan's byte cap. A value the person did not see in the preview cannot change what the commit
writes.

`plan_query` and `run_query` are the one read-class pair outside the declared actions: `plan_query` dry-runs a
side-effect-free read the byte cap cannot bound, and `run_query` commits it, so `ask-changes` asks before it and a user
ask or deny rule always applies. The billed direct reads `query`, `profile`, `table`, `search`, `saved_read` and
`query_read` declare the confirmation marker `effect: "ask"`; uncharged metadata carries none. `run_query` still
re-checks the fence, references, view, materialized view and routine versions, estimate, the plan's cap and the budget
before the job starts. Every paid job reserves its byte cap atomically in the
spend ledger before dispatch; a ledger that cannot reserve refuses before the provider call, and a failed settlement,
ambiguous dispatch or invalid measured usage stays reserved and is surfaced as uncertain rather than retried.

## Sources and personal data

All six sources are `private: true` and classify as `work`: BigQuery job history, catalogue metadata and the query-result
snapshots can hold personal or mixed data. `bigquery.jobs` is bound by the account and scope's projects.
`bigquery.datasets` lists datasets only for its exact confirmed projects scope, `bigquery.tables` and
`bigquery.routines` list only for their exact confirmed project.dataset paths scope, and all three skip objects outside
the account's dataset fence. `bigquery.saved` requires a
confirmed `queries` scope, an exact non-independent set of configured saved query names, and takes the selected name as
`params.name`. The name cannot be scope-bound to a set without member lookup, so the manifest binds it to the
host-verified `"bigquery.saved.name"` authority for the exact resolved name, selected account, confirmed `queries` scope
and destination; the host must refuse when that proof is unavailable. The plugin locally refuses a name outside the
confirmed scope or the configured `savedQueries`, and runs that saved query's configured SQL. `bigquery.query` binds the
exact opaque SQL statement, the exact scalar project and the exact scalar location in its scope and params; all three
params are required, and a missing key, wrong type, array, string coercion, omitted scope, account billing default or
different value is refused before any provider call. `saved_list` honours the same confirmed queries scope. Explicit
empty, unknown, missing or empty-list scopes are refused before any provider call. Both billed snapshot sources declare
`cost.class: "metered"` with unknown unit price; their answers report exact measured bytes billed in `cost.units` and
the list-price estimate in `cost.usd_micros`, while a missing or contradictory measured byte count is uncertain and
never zero. Revoking an alias clears only that alias's local auth state and marks its OpenCode integration as needing
sign-in; a source read after revocation is refused before any provider call.

The non-local actions are confirmation-sensitive and carry `spend` where the job can bill and `irreversible` for
writes, exports, sharing, deletes, admin and cancellation. Save and revoke are `local`. No action claims reversibility,
because no distinct tested undo action exists.

## Local files

`save` writes only inside the project, the `resultsDir`, or an `allowedRoots` entry, compared as real paths so a link
cannot walk the write outside them. An existing file is not replaced unless `overwrite: true`. The file is written
beside the target and renamed into place, so a failure never leaves a half-written result.

## Credentials on this machine

OpenCode's credential store holds the refresh token; the plugin keeps its device (DPoP) key under
`$XDG_STATE_HOME/bigquery-plugin/keys/`, with owner-only permissions. Access tokens stay in memory. A token account
reads a short-lived token from an environment variable and keeps no refresh token at all. Removing the integration in OpenCode deletes the stored
credential; the device key stays under that folder until it is deleted, and a new sign-in writes a new key.

## Reporting a problem

Do not open a public issue for a security problem. Report it privately through the repository's
[security advisory form](https://github.com/we-the-rebel-alliance/bigquery-plugin/security/advisories/new), with the
version, the smallest reproduction and the impact.
