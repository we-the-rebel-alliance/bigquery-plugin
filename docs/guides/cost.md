# Keeping the bill small

Every query bills the person's Google Cloud project. The plugin's guards bound what a single call may cost, and they
record what Google actually charged.

## The cap on a job

Each job carries `maximumBytesBilled`:

| Option | Default | What it does |
|---|---|---|
| `maxBytesBilled` | 10 GiB | the cap on a query unless the call passes `maxBytes` |
| `maxBytesCeiling` | 100 GiB | the most a call may raise the cap to |

The cap is the smaller of `maxBytes` (or `maxBytesBilled`) and `maxBytesCeiling`. `maxBytesCeiling` is an option only,
so a tool call cannot raise it. A query whose estimate is over the cap is refused with `BUDGET_EXCEEDED` before
anything runs.

A read the cap cannot bound is refused with a next step: `plan_query({ sql })` shows the person the estimate, the bytes
and the cap, and `run_query({ planId })` runs it with the plan's cap and a short time limit. A remote function, an
external effect, a row-secured table or an unresolved reference makes the cap unenforceable.

## Estimate first

`estimate({ sql })` is a free dry run. It answers the bytes the statement would scan, the money it would bill at
`onDemandUsdPerTiB` (6.25 by default), and whether the cap bounds it. Nothing runs and nothing bills.

## The budget

`budget` is opt-in, in bytes billed, over a local day and this session:

```json
{ "budget": { "daily": "200GiB", "session": "50GiB", "action": "refuse" } }
```

- `daily` counts what Google billed today, from local midnight.
- `session` counts what Google billed in this OpenCode session.
- `action` is `refuse` (the default, `BUDGET_EXCEEDED` before anything runs) or `warn` (the call runs and the answer
  says how much of the budget is left).

The budget lowers the cap to what it leaves, and it warns when less than a tenth is left. Two calls that run at the
same time read the same remaining budget, so a burst can overshoot by the calls in flight; the recorded spend is what
bounds the next one.

## What Google billed

Every finished read says what Google charged for it: `bytesBilled`, `costUsd` and `cacheHit`. A cached query bills
nothing.

The plugin writes one line per finished job to `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`: the time, the account,
the project, the location, the job id, the bytes billed and the method. It holds no row, no token and no session id. A
budget is counted from that file, so the number is what Google charged, not what it estimated.

A cost on the answer is an on-demand figure at `onDemandUsdPerTiB`. The first TiB a month is free, a reservation or a
flat-rate plan prices differently, and the invoice is Google's.
