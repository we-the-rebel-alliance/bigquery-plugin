# Changelog

## 0.0.3 (2026-12-07)

The first release above the `v0.0.0` wave, cut from the merged wave work.

- The package resets to `0.0.3`, so the release tag sits above the `v0.0.2` line while the wave work, which landed
  on `0.0.0`, publishes for the first time.
- **Contract:** the pin stays at `plugin-contract` v0.4.1 (commit `ae5b758c92cc6652d8738ce130b766026cfbbabd`). RPC
  output schemas carry the Standard Schema validator, so a page with `pattern` keywords answers on OpenCode 2.4.1; the
  sign-in page ships no product brand; and generated tables write `none` for an empty cell.
- **Install and sign-in:** one integration per account alias (`bigquery` for `default`, `bigquery-<alias>` otherwise),
  with Google OAuth. Read and write levels; a `token` profile reads a short-lived access token from an environment
  variable. The plugin holds no runtime dependency.
- **30 methods:** 23 read, 2 write, 2 export, 1 share, 1 delete and 1 admin, reachable as agent tools, in Code Mode and
  over RPC through one `register` call.
- **Declared actions:** every write is an action an app can preview and commit under a host-signed grant:
  `bigquery.write`, `bigquery.export`, `bigquery.share`, `bigquery.delete`, `bigquery.admin`, `bigquery.cancel` and
  `bigquery.save`. Each input schema titles every field, and each commit answers the action's `output` beside the
  contract's trust mark.
- **Reads:** projects, datasets, tables and routines; a table's schema, a sample and its partitions; `INFORMATION_SCHEMA`
  search; free dry runs; SELECT/ASSERT under a byte cap on every job; one job and its rows; recent jobs; a profile
  aggregate; a saved query as a table.
- **Plan then commit:** `plan_write`, `plan_export`, `plan_share`, `plan_delete`, `plan_admin`, `plan_cancel` and
  `plan_save`, each with exactly one committing method that takes only `{ planId }`; the change planners re-run the dry
  run and refuse a changed plan. `plan_query` and `run_query` cover a read the byte cap cannot bound.
- **Sources:** `bigquery.jobs` (events, a cursor bound to the account and scope), `bigquery.saved` and `bigquery.query`
  (both `table` snapshots), with `probe` and `saved_list`.
- **Bus:** `changed` after a job starts or is cancelled.
- **Safety:** the account's dataset fence, a policy-tag rule, a daily or per-session budget counted from what Google
  billed, and the inline row budget.
- The docs site sets code in OpenMono 1.001 and text in Inter 4.1, both self-hosted in `docs/fonts/` with their
  licences and SHA-256 pins. The theme's font loader is off, so no page asks a font host.

## 0.0.0 (2026-12-06)

BigQuery over its REST API as OpenCode methods, on plugin-contract v0.4.1.

- **Contract:** the pin moves to v0.4.1 (commit `ae5b758c92cc6652d8738ce130b766026cfbbabd`). RPC output schemas carry
  the Standard Schema validator, so a page with `pattern` keywords answers on OpenCode 2.4.1; the sign-in page no longer
  ships a product brand; and generated tables write `none` for an empty cell.

- **Install and sign-in:** one integration per account alias (`bigquery` for `default`, `bigquery-<alias>` otherwise),
  with Google OAuth. Read and write levels; a `token` profile reads a short-lived access token from an
  environment variable. The plugin holds no runtime dependency.
- **30 methods:** 23 read, 2 write, 2 export, 1 share, 1 delete and 1 admin, reachable as agent tools, in Code Mode and
  over RPC through one `register` call.
- **Declared actions:** every write is an action an app can preview and commit under a host-signed grant:
  `bigquery.write`, `bigquery.export`, `bigquery.share`, `bigquery.delete`, `bigquery.admin`, `bigquery.cancel` and
  `bigquery.save`. Each input schema titles every field, and each commit answers the action's `output` beside the
  contract's trust mark.
- **Reads:** projects, datasets, tables and routines; a table's schema, a sample and its partitions; `INFORMATION_SCHEMA`
  search; free dry runs; SELECT/ASSERT under a byte cap on every job; one job and its rows; recent jobs; a profile
  aggregate; a saved query as a table.
- **Plan then commit:** `plan_write`, `plan_export`, `plan_share`, `plan_delete`, `plan_admin`, `plan_cancel` and
  `plan_save`, each with exactly one committing method that takes only `{ planId }`; the change planners re-run the dry
  run and refuse a changed plan. `plan_query` and `run_query` cover a read the byte cap cannot bound.
- **Sources:** `bigquery.jobs` (events, a cursor bound to the account and scope), `bigquery.saved` and `bigquery.query`
  (both `table` snapshots), with `probe` and `saved_list`.
- **Bus:** `changed` after a job starts or is cancelled.
- **Safety:** the account's dataset fence, a policy-tag rule, a daily or per-session budget counted from what Google
  billed, and the inline row budget.
- **Docs:** the site sets code in self-hosted OpenMono 1.001 and text in self-hosted Inter 4.1, with their licences and
  pinned sums, so no page asks another host for a font.
- **Skills:** the loader parses each `SKILL.md` frontmatter as YAML with the `yaml` package (bundled into
  `dist/index.js`), so a folded or literal description (`>`, `|`, `>-`, `|-` and their variants) registers the text the
  author wrote, never the marker. A description that is only a block marker, empty or not text refuses setup with
  `SCHEMA_VIOLATION`; the frontmatter `name` must equal the skill's directory.
- **Docs and tests:** generated capabilities and configuration, two skills, and the unit tests over the real provider,
  read guards and handlers; the real 2.4.1 host test parses each `SKILL.md` with `yaml` and asserts the registered
  description equals the parsed text exactly, and the conformance fixture records `accounts.real: false`, because its
  two accounts are synthetic.
- **Release:** the reusable plugin release publishes the tarball, the conformance report and bare-name `SHA256SUMS`;
  nothing is published to npm.
