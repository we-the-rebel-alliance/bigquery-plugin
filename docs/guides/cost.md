# Keeping the bill small

Every query bills the person's Google Cloud project. The plugin's guards bound what a single call may cost, apply the
access level and the person's ask or deny rules, reserve a budget atomically, and record what Google measured.

## The cap on a job

Each job carries `maximumBytesBilled`:

| Option | Default | What it does |
|---|---|---|
| `maxBytesBilled` | 10 GiB | the cap on a query unless the call passes `maxBytes` |
| `maxBytesCeiling` | 100 GiB | the most a call may raise the cap to |

The cap is the smaller of `maxBytes` (or `maxBytesBilled`) and `maxBytesCeiling`. `maxBytesCeiling` is an option only,
so a tool call cannot raise it. A query whose estimate is over the cap is refused with `BUDGET_EXCEEDED` before a job
runs. The commit of a plan also rechecks the plan's cap against the current ceiling and refuses if the ceiling fell.

A side-effect-free read the cap cannot bound, such as one over a row-secured table or an external table, is refused
with a next step: `plan_query({ sql })` shows the person the exact SQL, parameters, project, location, references, bytes,
cap and budget, and `run_query({ planId })` runs it with the plan's cap and a short time limit. A remote function, an
external effect (`ML.*`, `AI.*`, `EXTERNAL_QUERY`, `OBJ.GET_ACCESS_URL`), a temporary function or an unresolved
reference is not a `plan_query` read: `query` refuses it and names `plan_write`, which needs a Read and write account.
`run_query` is a read-class commit: it commits the `plan_query` plan, so `ask-changes` asks before it, and a user ask
or deny rule always applies. A plan whose references, view, materialized view or routine version, estimate, budget or cap
changed is refused before a job runs.

Permissions are allowed by default under `access: "all"`; set `access: "ask-changes"` to ask before each mutating
method, add an OpenCode ask or deny rule for a billed read, or set `access: "read-only"` to refuse mutating methods. The
billed reads `query`, `profile`, `table` (its paid `partitions` option), `search`, `saved_read` and `query_read` declare
the confirmation marker `effect: "ask"`, and the uncharged metadata methods (`list`, `jobs`, `job`, `estimate`,
`saved_list`, `status` and the free planners) do not. The marker does not itself prompt under `all`: a prompt comes from
`ask-changes` for mutating methods or from the person's own ask or deny rule. Use the free previews before a paid read:
`estimate` for SQL, `saved_list` for saved queries, and a planner for any change. A preview never spends.

## Estimate first

`estimate({ sql })` is a free dry run. It answers the bytes the statement would scan, the list-price estimate at
`onDemandUsdPerTiB` (6.25 by default), and whether the cap bounds it. Nothing runs and nothing bills. Answers carry
`costBasis: "list-price-estimate"` beside `costUsd` so a reader does not mistake the estimate for Google's invoice.

## The budget

`budget` is opt-in, in bytes billed plus pending reservations, over a local day and this session:

```json
{ "budget": { "daily": "200GiB", "session": "50GiB", "action": "refuse" } }
```

- `daily` counts what Google billed today, from local midnight, plus unresolved reservations from today.
- `session` counts what Google billed in this OpenCode session, plus unresolved reservations from it.
- `action` is `refuse` (the default, `BUDGET_EXCEEDED` before a job runs) or `warn` (the call runs and the answer
  says how much of the budget is left).

Before a paid job is dispatched, the plugin checks the budget and appends a reservation for the job's whole byte cap
under the ledger's cross-process lock. Concurrent calls therefore see each other's pending caps and cannot both spend
the same remaining budget. The budget lowers the cap to what it leaves, and it warns when less than a tenth is left.

## What Google billed

Every finished read says what Google measured: `bytesBilled`, `bytesProcessed`, `cacheHit`, and the list-price
estimate `costUsd` with `costBasis: "list-price-estimate"`. A cached query bills nothing. A finished job settles only
from a complete, non-negative, whole-byte `totalBytesBilled` within its cap; missing, negative, fractional, over-cap
or cache-hit-contradictory usage is uncertain, never zero.

The plugin writes JSON lines to `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`: the time, the account, the project, the
location, the job id, the measured bytes billed or held reservation, the method, the session hash and a state:
`reserved`, `settled`, `uncertain` or `failed`. It holds no row, no token and no session id.

A ledger that cannot be read or reserved refuses a paid call before a job runs. Corrupt or malformed complete ledger
lines fail closed with an explicit corruption error rather than being skipped or read as zero; a settled measurement is
never overwritten by a later uncertain record. If a ledger write fails after a job has billed, the answer carries a
`LEDGER_UNSETTLED` warning and the reservation stays held; a source read refuses with `UNAVAILABLE` instead of
delivering an unsettled result. An ambiguous dispatch, a failed final status read, a still-running job, missing or
contradictory usage and a failed settlement keep their reservation and name the job id. Do not retry automatically:
check `jobs` for that job id and reconcile `spend.jsonl` before starting another paid call. A later settled record for
the same job id replaces its reservation; an operator who has confirmed the job's outcome from Google may reconcile a
stuck line by appending a `settled` record for the same account and job id with its measured `bytesBilled`.

A `costUsd` on an answer is an on-demand list-price estimate at `onDemandUsdPerTiB`. Google's BigQuery pricing page
(https://cloud.google.com/bigquery/pricing, checked 23 December 2026) lists the on-demand price as 6.25 USD per TiB;
the first TiB each month is free, reservations and flat-rate plans price differently, and Google's invoice is
authoritative. A source read reports its metered usage as exact `units` counted in bytes billed and `usd_micros` as the
same list-price estimate rounded up to whole microdollars; the sources declare `cost.class: "metered"` with no unit
price because Google's effective charge depends on those pricing terms.
