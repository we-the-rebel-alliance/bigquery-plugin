# Changelog

## [0.0.10] - 2026-12-30

- **Canonical README:** reorders the README to the canonical ten sections with separate `## Capabilities` and `## Errors` sections, and pins installation to `#v0.0.10`.
- **Sources and actions coverage:** documents all six sources and all eight actions in the shipped skills, including the `bigquery.datasets`, `bigquery.tables` and `bigquery.routines` list snapshots and every planner and commit pair.
- **Permissions wording:** removes stale permission copy from the README, docs and skills so they describe allow-by-default under `options.access: "all"`: `ask-changes` asks before mutating methods, `read-only` refuses them, and explicit user ask or deny rules always apply.
- **Workflow pin:** pins `reusable-plugin-ci.yml` to commit `b05dc2ef3d171ecce412b4bae157f82f879744ac` and keeps `reusable-plugin-release.yml` at `676c58ee37ae4d3661ffca68150f37bfe84adabc`.
- **Release metadata:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, docs, skills and tests to `0.0.10`, and rebuilds `dist/index.js`.

## 0.0.9 (2026-12-30)

- **Contract `v0.8.3`:** moves to `plugin-contract` `v0.8.3`, commit `cccf84a31421717b335bde9f7d06bf86e5a863ec`, over the same `git+https://` pin.
- **Allow-by-default permissions:** under the default `options.access: "all"` every non-denied method runs without a forced prompt; `ask-changes` asks before each mutating method, `read-only` refuses mutating methods, a method `effect: "deny"` turns it off at every level, and the person's OpenCode ask or deny rules still apply through the permission gate. The plugin no longer claims that billed reads or commits prompt on every route under `all`, and `methodRequiresAsk` is gone from the contract.
- **Fulsome sources audit:** adds three free personal list snapshot sources, `bigquery.datasets`, `bigquery.tables` and `bigquery.routines`, with the new read methods `datasets_read`, `tables_read` and `routines_read`. Each takes an exact confirmed scope of up to 20 projects or project.dataset paths, skips objects outside the account's dataset fence, and answers the registry's `list` shape with at most 50 items. The existing `bigquery.jobs`, `bigquery.saved` and `bigquery.query` sources keep their byte-cap, daily-limit and metering invariants.
- **Actions audit:** the eight declared actions still cover every provider mutation that has a planner and a commit (`write`, `export`, `share`, `delete`, `admin`, `cancel`, `save`, `revoke`); `run_query` stays the read-class metered commit outside the actions, and `accounts_add` and `accounts_remove` stay dynamic account administration without an action.
- **Release metadata:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, docs, skills and tests to `0.0.9`, and rebuilds `dist/index.js`.


## 0.0.8 (2026-12-28)

- **Contract `v0.8.1`:** moves to `plugin-contract` `v0.8.1`, commit `ac7885054679c116c4df5633dfd6a258063fd324`.
- **Host connector-token broker mode (`bigquery`):** adds `mode: "broker"` using the host connector-token kind `"bigquery"` (never `"gws"`), automatic broker mode when a host broker is present and no custom `oauthClient`/`tokenEnv` is configured, honest quiet status `"Your administrator has not set up BigQuery yet"` when unconfigured, and `RATE_LIMITED` mapping on HTTP `429` or explicit rate-limit responses.
- **Limit what an added account may set:** adds a closed `capabilities.accounts.dynamicProfile` schema and runtime validation for `accounts_add` and stored dynamic profiles (`mode` limited to `"interactive"` or `"broker"`, plain identifiers rejecting URLs, templates, paths, and bare `host:port` values). Stored entries that fail validation are skipped and reported without being deleted from storage.
- **Dynamic account defaults:** dynamically added accounts default omitted `access` to `"read"` (never exceeding the first configured account) and inherit `datasets`, `inline`, and `scopes` fences from the first configured account; `signInForm()` offers only Read (without `confirmWrite`) when `level` is `"read"`, and `authorize()` refuses Read and write submissions for read-only accounts. Zero-config installations with `options.accounts` omitted keep interactive Read and Read and write sign-in options on the implicit `default` account.
- **Release metadata:** updates `package.json`, `package-lock.json`, `fixtures/conformance.json`, docs, and tests to `0.0.8`, and rebuilds `dist/index.js`.

## 0.0.0-beta.4 (2026-12-28)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.8, commit `e8a2dbce6b531a683e8015b1d7c0f1b91029b831`.
- **Source daily limits:** declares `dailyLimit: { limit: 16, unit: "gib" }` beside `cost: { class: "metered" }` on both `bigquery.saved` and `bigquery.query`; `bigquery.jobs` remains free with no daily limit.
- **Persistent UTC-day enforcement:** enforces a separate per-account, per-UTC-day byte limit for `bigquery.saved` (`saved_read`) and `bigquery.query` (`query_read`) atomically under the spend ledger lock in `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`. Limits survive restarts, reset at UTC midnight, clamp the job byte cap to what remains, and refuse with `BUDGET_EXCEEDED` before calling Google when exhausted. Adds optional `savedSource.dailyBytes` and `querySource.dailyBytes` options (16 GiB by default), applied alongside `options.budget` with the strictest remaining limit winning.
- **Token-mode status owner:** `status` now resolves the verified `mailto:` owner via Google's `tokeninfo` endpoint for `token` accounts when the token environment variable is set, caches verified results in memory keyed by alias and token SHA-256 for 5 minutes (invalidated when the token changes), reports `needs_sign_in` when unset or empty, and stays `ready` without `owner` when `tokeninfo` fails transiently or returns unverified.

## 0.0.0-beta.3 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.4, commit `df67af905f984eb7d88ec2eae63bedfa25e61bc2`.
- **Dynamic accounts (`accounts_add` and `accounts_remove`):** adopts `createDynamicAccountsManager` with persistent host storage, registers handlers with live `getAccounts` before calling `sync()`, declares `accounts_add` and `accounts_remove` on the primary `bigquery` RPC (`class: "admin"`, `effect: "ask"`, `accounts: "none"`), keeps `status` and `accounts_list` synced live without restarting, and isolates sibling accounts on remove.
- **Quiet skills:** gates skill registration with `createQuietSurface` until at least one account is connected, refreshing on account changes and revoke.
- **Owner identity and swap refusal:** normalises and validates provider-issued `mailto:` owner emails, binds `bigquery.jobs` cursors with an `o` owner SHA-256 digest (refusing mismatched or unbound cursors for verified `mailto:` owners with `CURSOR_INVALID`), and records `ownerId` on change, query, cancel, save and revoke plans so commits refuse owner swaps with `ACCOUNT_MISMATCH`.
- **Conformance:** records `accounts.isolation` and `accounts.ownerSwap` in `fixtures/conformance.json`.

## 0.0.0-beta.2 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.3, commit `adf52f959f68bab604d8a28c457f7d60a1517986`.
- **Tests:** adds coverage for approving `admin`, `delete`, `export`, `save`, `share` and `write` through the host question, verifying each runs once and a repeated commit replays without running again.
- **Release workflow:** updates the pinned `reusable-plugin-release.yml` commit.

## 0.0.0-beta.1 (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.2, commit `e6eb2d0715665d27fbe5f921171c5de224d2c3bd`.
- **Storage of previews:** the content of a preview is deleted from the local file when its commit ends, or at the next
  preview or start after its 15 minutes if nobody commits it. The answer of a successful commit stays for at least seven
  days, so a repeated commit gets the same answer and nothing runs twice.

## 0.0.0-beta (2026-12-27)

- **Contract:** moves to `plugin-contract` v0.0.0-beta.1, commit `db6f0b6c3d407022e0ec8527df9063589a33fc10`.

`v0.0.0-beta` is a beta release for OpenCode 2.6.7.

- **Host baseline:** the exact OpenCode host moves from `2.6.6` to `2.6.7`, with every `@opencode/*` package pinned at
  `2.6.7` (`@opencode/pty` stays `0.6.1`).
- **Contract pin:** `@we-the-rebel-alliance/plugin-contract` v0.0.0-beta, at commit `78e3b630da527a181959529001963477ddd046ba` (moved from `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`), recorded in `NOTICE`, `README.md` and `docs/reference/contract.md`.
- **Manifest v2:** `capabilities.version` is 2, the host support and recommendation are exact `2.6.7` with `tested`
  empty, `egress` lists the Google hosts, and the package version is `0.0.0-beta`.
- **Actions:** all eight actions carry a title, description, `reversible: false` and combined `effects` (`spend`,
  `irreversible` or `local`); every rendered input field is titled, and previews change nothing.
- **Read-class confirmation:** `plan_query` and `run_query` stay outside the actions; `run_query` is classed `read`
  with `effect: "ask"`. The billed direct reads `query`, `profile`, `table`, `search`, `saved_read` and `query_read`
  also carry `effect: "ask"`, so the host asks on every route; uncharged metadata stays unasked. Byte and cost ceilings,
  the budget, the dataset fence and target selection are checked on both the plan and the run, and SQL placeholders
  are preserved in dry runs and runs.
- **Metering:** every paid job atomically reserves its byte cap in the spend ledger before dispatch, so concurrent
  calls cannot overspend a budget; measured `bytesBilled` settles the reservation, missing or contradictory usage or a
  failed post-dispatch status read is uncertain with the reservation kept, and ledger failures refuse before dispatch
  or surface as `LEDGER_UNSETTLED`. Corrupt ledger lines fail closed explicitly, and a later uncertain record never
  overwrites a settled measurement. Reported USD is labelled `costBasis: "list-price-estimate"` against Google's 6.25
  USD/TiB on-demand price, never an invoice; source answers report exact measured bytes in `cost.units` and the rounded
  list-price estimate in `cost.usd_micros`.
- **Sources:** all three sources declare `category: work` and `private: true`; the two billed snapshot sources declare
  `cost.class: "metered"` with unknown unit price. `bigquery.query` binds its exact SQL in the `sql` scope key,
  explicit empty or unknown scopes are refused before any provider call, and callers can rely on the advertised `bus`
  signal and per-account cursor binding.
- **Screens and sign-in:** neutral and two alternate-brand screen fixtures plus wrong-account and reassigned-alias
  cases prove requested versus verified scopes and safe fallback copy; the host owns connection state and the callback
  page stays a receipt.
- **Skills and docs:** tool references, examples, generated docs and the CI caller's OpenCode version are refreshed for
  the beta; the SQL skill's named and positional placeholders are checked.
- **Checks:** local unit tests exercise the real handlers over independent synthetic provider state, including
  confirmation refusals with valid plans, approved execution, duplicate protection and uncertain outcomes.

## 0.0.7 (2026-12-20)

- Export `presentation.v1.json` and the SVG and PNG icons for neutral and branded hosts.
- Pin `plugin-contract` `v0.10.0`, commit `2b82d278d07186852382fba26b51f974f3529466`.
- Check the connection metadata and exported artwork in the packed plugin.
- Use the shared neutral callback page and confirm the account in the host after approval.

## 0.0.6 (2026-12-19)

- **OpenCode 2.6.6 and contract pin (`v0.9.0`):** upgrades `@opencode/plugin` and `@opencode/sdk` to `2.6.6`, sets `host.opencode` to `>=2.5.1 <2.7.0` (`tested: ["2.6.6", "2.5.1"]`), and pins `@we-the-rebel-alliance/plugin-contract` (`plugin-contract` v0.9.0) at commit `d4a0d0db5b48e06d883555ab9fb39ba94e6c692a` over `git+https://`.

## 0.0.5 (2026-12-14)

The OpenCode 2.5.1 baseline and Decision 0058: the host API, the contract, the reusable workflows and the repository
standard move up together, and no method, schema, source or action changes.

- **Contract:** pinned to `plugin-contract` v0.6.0, commit `b3af392c48abf670a85706b13230af0db119d63e`, with the
  `telemetry: { version }` registration this plugin already passes.
- **Host:** tested on OpenCode 2.5.1, inside the new `>=2.4.5 <2.6.0` range. The dev dependencies `@opencode/plugin` and
  `@opencode/sdk` pin 2.5.1, and the host tests boot that release.
- **CI:** the reusable plugin CI and repository check workflows of `we-the-rebel-alliance/.github` are called at
  `master`, with `opencode-version: "2.5.1"` in the install smoke test. A new `repo-check` job runs the organisation's
  repository standards checker and joins the required `ci` aggregate. The reusable plugin release stays pinned at
  commit `df619fa03ec7fcd69cf0c415170edc204c6418b9`.
- **Repository:** the licence names `we-the-rebel-alliance`, the README carries the managed banner, and `AGENTS.md`
  stays inside its 120-line budget with no dated host literal.

## 0.0.4 (2026-12-08)

The OpenCode 2.4.5 baseline: the host API, the contract and the reusable workflows move up together, and no method,
schema, source or action changes.

- **Contract:** pinned to `plugin-contract` v0.4.3, commit `a1c2ddc6f4337d061285081cb70a884ce8891f90`. This release is
  built and tested against OpenCode 2.4.5 and adds `AutomationApi.run` and the `share_preview` read class; the manifest
  is unchanged.
- **Host:** tested on OpenCode 2.4.5, inside the unchanged `>=2.4.1 <2.5.0` range. The dev dependencies
  `@opencode/plugin`, `@opencode/sdk` and `@opencode/client` pin 2.4.5, and the host tests boot that release.
- **CI:** the reusable `ci` and `release` workflows of `we-the-rebel-alliance/.github` are pinned at commit
  `9845d9676dc7424f09171cec82ebefa97e77b88a`, which installs 2.4.5 in the smoke test and hands the runner's CA
  bundle to Node, so a job that fetches over TLS no longer fails with a chain error.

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
