# Installation

The plugin supports and recommends OpenCode `2.6.7` exactly; other releases start and report untested status. It has
no runtime dependencies: `dist/index.js` is one self-contained bundle, and there is no `bq` binary to install.
`v0.0.10` is a release for OpenCode 2.6.7.

## Install the plugin

```sh
opencode plugin add github:we-the-rebel-alliance/bigquery-plugin#v0.0.10
```

A release is a tag, so `#v0.0.10` pins the version; see [Releases](https://github.com/we-the-rebel-alliance/bigquery-plugin/releases)
for the current tag.

## Sign in

1. Create a Google Cloud project with the BigQuery API enabled, or use one you already have.
2. Run `/connect` in OpenCode and choose **BigQuery**. Sign in with Google and approve every scope shown; the BigQuery
   scope is the one the plugin needs.
3. Name the account's billing project in the plugin's options, unless every call passes `project`:

```json
{
  "plugins": [
    {
      "package": "github:we-the-rebel-alliance/bigquery-plugin#v0.0.10",
      "options": { "accounts": { "default": { "billingProject": "my-project-1234" } } }
    }
  ]
}
```

With no `accounts` option the plugin serves one interactive account, `default`. A call that names no `project` uses the
account's `billingProject`; with neither, it is refused and the next step says to set one.

## Several accounts

Each alias in `options.accounts` is its own OpenCode integration, `bigquery` for `default` and `bigquery-<alias>` for
any other:

```json
{ "accounts": { "work": { "billingProject": "work-project" }, "personal": { "billingProject": "home-project" } } }
```

Run `/connect` once per alias. Every method that reads or changes BigQuery directly takes `account`; with one account it
may be left out, with several a missing one is `ACCOUNT_REQUIRED` and its next step lists the aliases. A commit takes
only `{ planId }` and runs as the account that made its plan.

A `token` account reads a short-lived access token from an environment variable instead:

```json
{ "accounts": { "ci": { "mode": "token", "tokenEnv": "GOOGLE_ACCESS_TOKEN", "billingProject": "ci-project" } } }
```

## Read or Read and write

The sign-in's level is Read or Read and write. Read runs every read and refuses change commits (`write`, `export`,
`share`, `delete`, `admin`) before Google is called; it can still cancel this plugin's read jobs, save finished results
to a local file and revoke its local sign-in. Only the person can sign in again choosing Read and write. For Google
itself to refuse changes, ask an administrator to grant BigQuery Job User and Data Viewer, and nothing that can write.

Permissions are allowed by default under the plugin's `access: "all"` option: every non-denied method runs without a
forced prompt. Set `access: "ask-changes"` to ask before each mutating method, or `access: "read-only"` to run reads and
turn mutating methods off. A method with `effect: "deny"` is turned off at every level, and the person's OpenCode ask or
deny rules always apply through the permission gate.

## Next

- [Quick start](quickstart.md): a first table, a first estimate and a first read.
- [Configuration](../configuration.md): every option and its default.
- [Accounts](../accounts.md): the sign-in mechanism and the profile fields.
