# Quick start

This page assumes the plugin is installed and the account is signed in, as [Installation](installation.md) describes.
Ask the agent in words; it chooses the tool. In a session the tool is `bigquery_<method>`, and in Code Mode it is
`tools.bigquery.<method>`.

## Find the data

Ask for the datasets in the billing project:

> List the datasets in `my-project-1234`.

The agent calls `list({ project: "my-project-1234" })`. With no project it lists the projects the account can see, with
a dataset it lists that dataset's tables, and `kind: "routines"` lists the dataset's routines.

To find a table by name or description, ask for it: `search({ project, query })` reads `INFORMATION_SCHEMA`, is
billed at least 10 MB per view it reads, and asks before every call.

## Look at a table

> Show me `my-project-1234.analytics.orders` and five rows.

The agent calls `table({ project, dataset: "analytics", table: "orders", sample: 5 })`, which answers with the schema,
partitioning, clustering, size, view SQL and the rows.

## Price a query

> Estimate `SELECT order_date, SUM(total) FROM my-project-1234.analytics.orders GROUP BY order_date`.

`estimate({ sql })` is a free dry run: the statement type, the objects it reads, the bytes it would scan, the list-price
estimate (`costUsd` with `costBasis: "list-price-estimate"`), and whether the byte cap bounds it. Nothing runs.

## Run a read

> Run that.

`query({ sql })` dry-runs the statement again, asks the person, then runs it under the account's byte cap (10 GiB by
default) and a time limit, reserving the cap in the spend ledger first. The answer says what Google measured
(`bytesBilled`, `bytesProcessed`, `cacheHit`) beside the list-price estimate, and the agent reads that line back to the
person when a query was large. If the outcome is uncertain or the ledger failed, check `jobs` and the ledger before
another paid call; never retry automatically.

A side-effect-free read the cap cannot bound, such as one over a row-secured table or an external table, is refused
with a next step: `plan_query({ sql })` shows the person a preview, and `run_query({ planId })` runs it with the plan's
cap. A read with an external effect, an unresolved reference or a temporary function is not a `plan_query` read: the
refusal names `plan_write`.

## Save a large result

Rows beyond `maxRows` (50 by default) or `maxInlineBytes` are not sent inline. The answer carries `returned`,
`totalRows` and `truncated` flags for rows, cells and bytes. When anything was cut, `next` names `plan_save`:

```
plan_save({ jobId, path: "results/orders.csv", format: "csv" })
```

`format` is `csv`, `jsonl` or `parquet`. The path must be inside the project, under `resultsDir` or an `allowedRoots`
entry, and an existing file is not replaced unless `overwrite: true`.

## Change something

Never run a change through `query`: it refuses DML, DDL, DCL and scripts. A change is planned, previewed by the person,
then committed with only the plan's id:

1. `plan_write({ sql })` (or `plan_export`, `plan_share`, `plan_delete`, `plan_admin`) dry-runs the statement and says
   what it would do, the bytes and the cost. Nothing runs.
2. The person reads that preview and agrees.
3. `write({ planId })` (or the matching commit) re-checks the statement and runs it once, as the account that planned
   it. A plan expires after 15 minutes and commits once.

## Next

- [Keeping the bill small](../guides/cost.md): the byte cap, the budget and what Google billed.
- [Capabilities](../capabilities.md): every method, source and bus event.
- [Troubleshooting](../guides/troubleshooting.md): what a refusal means and what to do next.
