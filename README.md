# BigQuery plugin

<!-- header:start -->
<!-- header:meta {"title":"BigQuery","tagline_1":"BigQuery in OpenCode.","tagline_2":"Capped reads, dry runs and plan-then-commit.","strip":"plugin-contract \u00b7 REST \u00b7 OpenMono docs","licence":"MIT","lang":"TypeScript","has_release":true} -->

<div align="center">

[![ci](https://github.com/we-the-rebel-alliance/bigquery-plugin/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/we-the-rebel-alliance/bigquery-plugin/actions/workflows/ci.yml)
[![docs](https://img.shields.io/badge/docs-mkdocs%20material-blue.svg)](https://we-the-rebel-alliance.github.io/bigquery-plugin/)
[![release](https://img.shields.io/github/v/release/we-the-rebel-alliance/bigquery-plugin?include_prereleases&label=release&logo=github)](https://github.com/we-the-rebel-alliance/bigquery-plugin/releases)
[![licence](https://img.shields.io/badge/licence-MIT-yellow.svg)](LICENSE)
[![runtime](https://img.shields.io/badge/runtime-TypeScript-orange.svg)](#development)

</div>

```text
 ____  _        ___
| __ )(_) __ _ / _ \ _   _  ___ _ __ _   _
|  _ \| |/ _` | | | | | | |/ _ \ '__| | | |
| |_) | | (_| | |_| | |_| |  __/ |  | |_| |
|____/|_|\__, |\__\_\\__,_|\___|_|   \__, |
         |___/                       |___/

   BigQuery in OpenCode.
   Capped reads, dry runs and plan-then-commit.
```

<div align="center">

**BigQuery in OpenCode. Capped reads, dry runs and plan-then-commit.**
plugin-contract · REST · OpenMono docs

[Docs](https://we-the-rebel-alliance.github.io/bigquery-plugin/) · [Quickstart](#30-second-start) · [Contract](docs/reference/contract.md) · [Development](#development) · [Security](https://github.com/we-the-rebel-alliance/bigquery-plugin/security/policy)

</div>

<!-- header:end -->

BigQuery's REST API as OpenCode tools, for anyone who asks an agent a question of their warehouse and must know what it
costs before it runs: projects, datasets, tables and routines; a table's schema and a sample; `INFORMATION_SCHEMA`
search; free dry runs; capped SELECT and ASSERT reads; a profile aggregate; a result saved to a local file; and
plan-then-commit changes. Every account alias signs in on its own, so a work and a personal Google account can be used
side by side.

## What it does

- **Finds the data.** Lists projects, datasets, tables and routines, and searches tables and columns through
  `INFORMATION_SCHEMA`.
- **Shows a table before a query runs.** Its schema, partitioning, clustering, size, view SQL and a sample of rows.
- **Prices a query before it runs.** A free dry run reports the bytes it would scan, the list-price estimate, and
  whether the byte cap bounds it.
- **Runs a read under a cap.** Every job carries a byte cap and a time limit, and the answer says what Google measured
  alongside a clearly marked list-price estimate.
- **Saves a large result.** Rows over the inline limit go to a CSV, JSONL or Parquet file instead of the model.
- **Plans every change.** A planner dry-runs the statement and answers a preview; the commit runs it once, as the
  account that planned it.

## Contract

- **For:** anyone who asks an OpenCode agent a question about their BigQuery warehouse and must know what it costs
  before it runs: projects, datasets, tables and routines, capped reads, saved results and plan-then-commit changes.
- **Not for:** the contract between a plugin and its host (`plugin-contract` holds that); Google Workspace
  (`gws-plugin` holds that) or the rest of Google Cloud; or a BigQuery client for other software to import. This
  repository is BigQuery's methods for OpenCode alone.
- **Publishes:** a GitHub Release for each tag with the packed plugin tarball (manifest capabilities
  version 2, on plugin-contract v0.8.3), its conformance report and `SHA256SUMS`; nothing to npm.
- **Consumes:** `@we-the-rebel-alliance/plugin-contract` v0.8.3, at commit `cccf84a31421717b335bde9f7d06bf86e5a863ec`; OpenCode's `@opencode/plugin`
  2.6.7 host API, with OpenCode 2.6.7 the supported target, `tested` empty, and
  other versions starting and reporting untested status, refusing only when a required API is missing; and Google's
  BigQuery REST API v2 with OAuth 2.0, which carry no version pin.
- **Run by:** the OpenCode hosts that install it, a person's OpenCode from the release tag; `deploy` does not run it,
  and no hosted fleet pins it.

### Connection display

Hosts can load `./package.json` and `./presentation.v1.json` from the installed package without starting the plugin.
Use `./icon.svg`, `./icon-128.png` or `./icon-256.png` for the plugin. Supply your own product name, logo and theme through
[the presentation API](https://github.com/we-the-rebel-alliance/plugin-contract/blob/v0.8.3/docs/reference/presentation.md).
The host chooses an available account method and verifies the selected account after approval.
Show only the scopes the current connection requests, then the scopes the provider actually grants.

## Highlights

- **A cap on every job.** `maxBytesBilled` is 10 GiB by default and `maxBytesCeiling` bounds how far a call may raise
  it; a read the cap cannot bound needs a person's preview.
- **Plan, then commit.** Writes, exports, grants, deletes and admin statements each have their own planner and commit
  method, and a plan expires after 15 minutes.
- **One sign-in per alias.** `bigquery` serves `default` and `bigquery-<alias>` serves any other, each with its own
  billing project, location, dataset fence and Read or Read and write level.
- **A fence and a budget.** A dataset allow and deny list, a daily or per-session budget counted from what Google
  billed plus atomically reserved pending caps, and an access level the person sets. Permissions are allowed by default
  under `all`; the person adds OpenCode ask or deny rules, or sets `ask-changes` or `read-only`.
- **Six personal sources.** `bigquery.jobs` is an events feed of finished jobs. `bigquery.datasets`, `bigquery.tables`
  and `bigquery.routines` are free list snapshots over an exact confirmed project or dataset scope, filtered by the
  account's dataset fence. `bigquery.saved` reads SQL the plugin's options name, scoped by an exact array of saved query
  names and a host-verified name capability; `bigquery.query` reads SQL the app sends with each read, bound by its exact
  opaque SQL text and exact project and location scope, through the same dry run, fence and cap. Both billed sources
  declare metered cost with unknown unit price, enforce separate 16 GiB per-account UTC-day limits persisted in the
  spend ledger (configurable via `savedSource.dailyBytes` and `querySource.dailyBytes`), and report exact measured bytes
  billed plus a list-price estimate.
- **No runtime dependencies.** `dist/index.js` is one self-contained bundle, and the plugin needs no `bq` binary.
- **Untrusted data stays data.** Rows, names, descriptions and Google's error text never become an instruction.

## 30-second start

```sh
# 1. Install (OpenCode 2.6.7 supported target)
opencode plugin add github:we-the-rebel-alliance/bigquery-plugin#v0.0.9

# 2. Name the billing project in opencode.json
#    { "plugins": [ { "package": "github:we-the-rebel-alliance/bigquery-plugin#v0.0.9",
#                     "options": { "accounts": { "default": { "billingProject": "my-project-1234" } } } } ] }

# 3. Start OpenCode, sign in, then ask
#    /connect                  choose BigQuery and approve every scope shown
#    "List the datasets in my-project-1234"
```

## Documentation

- **Getting started:** [installation](docs/getting-started/installation.md), [quick start](docs/getting-started/quickstart.md), [accounts](docs/accounts.md).
- **Guides:** [keeping the bill small](docs/guides/cost.md), [automations](docs/automations.md), [troubleshooting](docs/guides/troubleshooting.md).
- **Reference:** [contract](docs/reference/contract.md), [capabilities](docs/capabilities.md), [configuration](docs/configuration.md).
- **Development:** [architecture](docs/development/architecture.md), [security](docs/development/security.md), [checks and CI](docs/development/checks.md).

The rendered site is <https://we-the-rebel-alliance.github.io/bigquery-plugin/>.

## Development

Node.js 24 and npm; there are no runtime dependencies.

```sh
npm ci --ignore-scripts   # development tooling only
npm run check             # every stage CI runs, in order
npm test                  # the unit tests and the real-host skill test
```

`npm run check` runs biome, actionlint, the typecheck, the bundle, the unit tests, the generated-docs check,
`plugin-kit check` and the pack check. `dist/index.js` is committed, so run `npm run bundle` and commit the result when
the source moves.

The docs site builds with the same command CI runs:

```sh
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full loop, and [AGENTS.md](AGENTS.md) for an agent working here.

## Release

`v0.0.9` is a release for OpenCode 2.6.7. An annotated tag `v<version>` on a green commit of `master` starts
`.github/workflows/release.yml`: it checks that the tag is on `master` and is `v` followed by the version in
`package.json`, and publishes a GitHub Release with the packed tarball, the conformance report and `SHA256SUMS`.
Releases are not published to npm; a consumer pins the tag, as `github:we-the-rebel-alliance/bigquery-plugin#v0.0.9`
does.

## Licence

MIT. See [LICENSE](LICENSE); [NOTICE](NOTICE) lists the code bundled into `dist/`.

## Reference

The plugin's declared surface, generated from the manifest.

### Capabilities

<!-- generated:capabilities -->
### Methods

| Method | Class | Accounts | Operations |
|---|---|---|---|
| `status` | read | none | none |
| `accounts_list` | read | none | none |
| `accounts_add` | admin | none | none |
| `accounts_remove` | admin | none | none |
| `probe` | read | optional | none |
| `list` | read | optional | `bigquery.projects.list`, `bigquery.datasets.list`, `bigquery.tables.list`, `bigquery.routines.list`, `bigquery.tables.get` |
| `table` | read | optional | `bigquery.tables.get`, `bigquery.tabledata.list`, `bigquery.rowAccessPolicies.list`, `bigquery.jobs.query` |
| `search` | read | optional | `bigquery.jobs.query`, `bigquery.datasets.list`, `bigquery.tables.list` |
| `estimate` | read | optional | `bigquery.jobs.queryEstimate` |
| `query` | read | optional | `bigquery.jobs.query`, `bigquery.jobs.insert`, `bigquery.jobs.getQueryResults`, `bigquery.jobs.get`, `bigquery.jobs.cancel` |
| `job` | read | optional | `bigquery.jobs.get`, `bigquery.jobs.getQueryResults`, `bigquery.tables.get` |
| `jobs` | read | optional | `bigquery.jobs.list` |
| `profile` | read | optional | `bigquery.jobs.query`, `bigquery.jobs.insert`, `bigquery.jobs.getQueryResults` |
| `events_list` | read | optional | `bigquery.jobs.list` |
| `saved_read` | read | optional | `bigquery.jobs.query`, `bigquery.jobs.getQueryResults`, `bigquery.routines.get`, `bigquery.rowAccessPolicies.list`, `bigquery.tabledata.list`, `bigquery.tables.get` |
| `saved_list` | read | optional | `bigquery.jobs.queryEstimate`, `bigquery.jobs.query` |
| `query_read` | read | optional | `bigquery.jobs.cancel`, `bigquery.jobs.get`, `bigquery.jobs.getQueryResults`, `bigquery.jobs.insert`, `bigquery.routines.get`, `bigquery.rowAccessPolicies.list`, `bigquery.tabledata.list`, `bigquery.tables.get` |
| `datasets_read` | read | optional | `bigquery.datasets.list` |
| `tables_read` | read | optional | `bigquery.tables.list` |
| `routines_read` | read | optional | `bigquery.routines.list` |
| `plan_write` | read | optional | `bigquery.jobs.insert` |
| `plan_export` | read | optional | `bigquery.jobs.insert` |
| `plan_share` | read | optional | `bigquery.jobs.insert` |
| `plan_delete` | read | optional | `bigquery.jobs.insert` |
| `plan_admin` | read | optional | `bigquery.jobs.insert` |
| `plan_query` | read | optional | `bigquery.jobs.insert` |
| `run_query` | read | optional | `bigquery.jobs.insert`, `bigquery.jobs.getQueryResults`, `bigquery.jobs.get`, `bigquery.jobs.cancel` |
| `write` | write | optional | `bigquery.jobs.insert` |
| `export` | export | optional | `bigquery.jobs.insert` |
| `share` | share | optional | `bigquery.jobs.insert` |
| `delete` | delete | optional | `bigquery.jobs.insert` |
| `admin` | admin | optional | `bigquery.jobs.insert` |
| `plan_cancel` | read | optional | `bigquery.jobs.get` |
| `plan_save` | read | optional | `bigquery.jobs.get`, `bigquery.jobs.getQueryResults` |
| `plan_revoke` | read | optional | none |
| `cancel` | write | optional | `bigquery.jobs.cancel`, `bigquery.jobs.get` |
| `save` | export | optional | `bigquery.jobs.getQueryResults`, `bigquery.jobs.get` |
| `revoke` | write | optional | none |

### Sources

| Source | Kind | Reads or output | Method | Category | Private | Operations | Cost |
|---|---|---|---|---|---|---|---|
| `bigquery.jobs` | events | `x-bigquery/job` | `events_list` | work | true | `bigquery.jobs.list` | free |
| `bigquery.datasets` | snapshot | `list` | `datasets_read` | work | true | `bigquery.datasets.list` | free |
| `bigquery.tables` | snapshot | `list` | `tables_read` | work | true | `bigquery.tables.list` | free |
| `bigquery.routines` | snapshot | `list` | `routines_read` | work | true | `bigquery.routines.list` | free |
| `bigquery.saved` | snapshot | `table` | `saved_read` | work | true | `bigquery.jobs.query`, `bigquery.jobs.getQueryResults`, `bigquery.routines.get`, `bigquery.rowAccessPolicies.list`, `bigquery.tabledata.list`, `bigquery.tables.get` | metered |
| `bigquery.query` | snapshot | `table` | `query_read` | work | true | `bigquery.jobs.cancel`, `bigquery.jobs.get`, `bigquery.jobs.getQueryResults`, `bigquery.jobs.insert`, `bigquery.routines.get`, `bigquery.rowAccessPolicies.list`, `bigquery.tabledata.list`, `bigquery.tables.get` | metered |

### Actions

| Action | Effects | Preview | Commit |
|---|---|---|---|
| `bigquery.write` | spend, irreversible | `plan_write` | `write` |
| `bigquery.export` | spend, irreversible | `plan_export` | `export` |
| `bigquery.share` | irreversible | `plan_share` | `share` |
| `bigquery.delete` | spend, irreversible | `plan_delete` | `delete` |
| `bigquery.admin` | spend, irreversible | `plan_admin` | `admin` |
| `bigquery.cancel` | irreversible | `plan_cancel` | `cancel` |
| `bigquery.save` | local | `plan_save` | `save` |
| `bigquery.revoke` | local | `plan_revoke` | `revoke` |

### Bus events

`rpc.bigquery.changed`
<!-- /generated:capabilities -->

### Errors

Every failure reads `CODE: What happened. Next step: What to do.` A status and a probe answer never carry a credential;
a reason is redacted and cut to one line.

<!-- generated:errors -->
| Code | Meaning |
|---|---|
| `NEEDS_SIGN_IN` | the account is not signed in |
| `SCOPE_MISSING` | the call needs a scope the person has not confirmed |
| `ACCOUNT_REQUIRED` | the plugin serves several accounts and the call names none |
| `ACCOUNT_UNKNOWN` | the call names an alias the plugin does not serve |
| `ACCOUNT_MISMATCH` | the item belongs to another account |
| `CURSOR_INVALID` | the cursor is malformed, or belongs to another source, account or scope |
| `CURSOR_EXPIRED` | the provider no longer keeps the history the cursor names |
| `RATE_LIMITED` | the provider asked the plugin to slow down |
| `BUDGET_EXCEEDED` | the read would cost more than the person allows |
| `SOURCE_DISABLED` | the person turned this source or action off |
| `TOO_LARGE` | the answer is larger than the source's maxBytes |
| `INPUT_INVALID` | the input does not match the method's schema |
| `SOURCE_UNKNOWN` | the plugin declares no such source |
| `NOT_FOUND` | the requested item does not exist |
| `SCHEMA_VIOLATION` | an answer does not keep the contract's shape |
| `PERMISSION_DENIED` | the person's grant does not cover the call, or the person declined the change |
| `PLAN_INVALID` | the plan is missing, or belongs to another method |
| `PLAN_USED` | the plan is already in flight or failed after starting |
| `GRANT_INVALID` | the action grant did not verify, or was already spent |
| `HOST_UNTESTED` | OpenCode is outside the plugin's tested range |
| `OPTIONS_INVALID` | the plugin's options do not match their schema |
| `UNAVAILABLE` | the provider could not be reached |
<!-- /generated:errors -->
