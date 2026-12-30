# Configuration

The plugin's options, their types and their defaults, generated from `capabilities.options`. `plugin-kit docs` writes
the table; edit the schema in `package.json`, never the table.

<!-- generated:configuration -->
| Option | Type | Default | Description |
|---|---|---|---|
| `access` | `all` \| `ask-changes` \| `read-only` | `"all"` | How much the plugin's methods may do: all allows every method by default, ask-changes asks before each change, and read-only runs reads only. A user ask or deny rule still applies. |
| `accounts` | object | none | One profile per account alias, such as work and personal. Each alias signs in to its own integration. |
| `allowUntestedHost` | boolean | `false` | Accepted and has no effect. The plugin starts on other OpenCode versions, and status reports them as untested. |
| `oauthClient` | object | none | A Desktop OAuth client for every account, when a profile names none. |
| `redirectUri` | string | none | The OAuth redirect URI, when the plugin cannot open its own loopback listener. |
| `callbackPort` | integer | none | The loopback port the OAuth redirect listens on; required with redirectUri. |
| `maxBytesBilled` | integer \| string | `"10GiB"` | The byte cap on a query unless the call passes maxBytes: a whole number or a size such as 10GiB. |
| `maxBytesCeiling` | integer \| string | `"100GiB"` | The most a call may raise the byte cap to, as a whole number or a size such as 100GiB. |
| `budget` | object | none | An atomic spend budget counted from what Google billed plus pending reservations: daily or per session bytes, and whether to refuse or warn. |
| `onDemandUsdPerTiB` | number | `6.25` | The on-demand list-price estimate per TiB scanned for reported costUsd; Google's list price is 6.25 per TiB (checked 23 December 2026), and the invoice is authoritative. |
| `maxRows` | integer | `50` | Rows a query returns to the model unless the call asks for another count. |
| `maxInlineBytes` | integer \| string | `"32KiB"` | The most bytes of rows one answer carries to the model; more rows are saved to a file instead. |
| `maxSaveRows` | integer | `1000000` | The most rows save writes to a local file. |
| `maxSaveBytes` | integer \| string | `"256MiB"` | The most bytes save writes to a local file. |
| `resultsDir` | string | `".bigquery/results"` | The folder save writes under, relative to the project. |
| `allowedRoots` | array | `[]` | Extra folders save may write into, besides the project. |
| `jobTimeoutSeconds` | integer | `600` | The time limit on a query or change job. |
| `uncappedTimeoutSeconds` | integer | `120` | The shorter time limit on a read the byte cap cannot bound. |
| `maxConcurrentJobs` | integer | `4` | Jobs this plugin runs at once for one account. |
| `scripts` | boolean | `true` | Allow a script (several statements) to be planned and committed. |
| `uncappedReads` | `ask` \| `refuse` | `"ask"` | ask lets a read the byte cap cannot bound run from a plan; refuse always refuses it. |
| `policyTagged` | `withhold` \| `allow` | `"withhold"` | Whether rows from policy-tagged columns are withheld from the model or allowed. |
| `savedQueries` | object | `{}` | The saved queries the bigquery.saved source may run, by name: their SQL, project, location, cap and whether a cache hit is allowed. |
| `savedSource` | object | none | Limits on the bigquery.saved source: the UTC-day byte limit per account. |
| `querySource` | object | none | Limits on the bigquery.query source: the byte cap on one read of app-supplied SQL (never above maxBytesCeiling), the UTC-day byte limit per account, and whether a query BigQuery cannot serve from its cache may run at all. |
| `admin` | object | `{"enabled":true,"requireReason":true}` | Admin statements (reservations, capacity, connections, IAM): whether they may be planned, and whether a reason is required. |
<!-- /generated:configuration -->

## Examples

### Sign in to two accounts

```json
{
  "options": {
    "accounts": {
      "work": { "billingProject": "work-project-1234", "location": "EU" },
      "personal": { "billingProject": "home-project-5678" }
    }
  }
}
```

Run `/connect` once per alias; the integrations are `bigquery-work` and `bigquery-personal`.

### Permissions and ask before every change

The default `access: "all"` is allow-by-default: every non-denied method runs without a forced prompt, and the
person's OpenCode ask or deny rules still apply through the permission gate. To ask before every mutating method, set:

```json
{ "options": { "access": "ask-changes", "accounts": { "work": { "billingProject": "work-project-1234" } } } }
```

`ask-changes` asks before each method that changes something (any non-read class and any method that commits a plan,
including `run_query`), while reads stay allowed. `read-only` refuses mutating methods and runs reads only. A method
`effect: "deny"` turns it off at every level. The billed reads and commits still declare `effect: "ask"` to mark them
as confirmation-sensitive; the marker does not itself prompt under `all`, and a prompt comes from `ask-changes` for
mutating methods or from the person's own ask or deny rule.

### A tighter cap and a daily budget

```json
{
  "options": {
    "maxBytesBilled": "5GiB",
    "maxBytesCeiling": "50GiB",
    "budget": { "daily": "200GiB", "session": "50GiB", "action": "refuse" },
    "accounts": { "work": { "billingProject": "work-project-1234" } }
  }
}
```

`budget` counts what Google actually billed plus unresolved reservations from the ledger at
`$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`; each job reserves its whole byte cap atomically before dispatch, and a
query that would exceed the budget is `BUDGET_EXCEEDED`. A ledger that cannot reserve refuses the job before it runs;
an unsettled reservation stays held and is surfaced, never swallowed.

Reported `costUsd` is an on-demand list-price estimate at `onDemandUsdPerTiB` (Google's pricing page lists 6.25 USD
per TiB, checked 23 December 2026). The first TiB each month is free, reservations and flat-rate plans price
differently, and Google's invoice is authoritative. Measured usage stays `bytesBilled`.

### Keep one dataset off this machine

```json
{
  "options": {
    "accounts": {
      "work": {
        "billingProject": "work-project-1234",
        "datasets": { "allow": ["work-project-1234.analytics", "work-project-1234.raw"] },
        "inline": { "deny": ["work-project-1234.hr"] }
      }
    }
  }
}
```

`datasets.allow` is a fence: every object a read or a change touches must be inside it. `datasets.deny` wins over allow.
`inline.deny` keeps a dataset's rows out of the model: a read over it answers save-only, with `next` naming `plan_save`.

### A saved query for the `bigquery.saved` source

```json
{
  "options": {
    "accounts": { "work": { "billingProject": "work-project-1234" } },
    "savedQueries": {
      "revenue_today": {
        "sql": "SELECT order_date, SUM(total) AS revenue FROM `work-project-1234.analytics.orders` WHERE order_date = CURRENT_DATE() GROUP BY order_date",
        "maxBytes": "1GiB"
      }
    }
  }
}
```

The source's scope's `queries` is the exact non-empty array of saved query names a person confirmed; each read names
one of them in `params.name`, which the host must verify with the `"bigquery.saved.name"` capability for that exact name,
account, confirmed scope and destination. The plugin also refuses a name outside the confirmed scope and runs that
saved query's configured SQL. `saved_list` lists every saved query with its SQL and a free estimate, and narrows to the
confirmed `queries` scope when given. A saved query that omits `project` or `location` uses the account's `billingProject`
or `location` at read time. `CURRENT_DATE()` and other per-call functions make a query uncacheable: set
`allowUncached: true` if every read may bill.

### The `bigquery.query` source: SQL from the app

```json
{
  "options": {
    "accounts": { "work": { "billingProject": "work-project-1234" } },
    "querySource": { "maxBytes": "1GiB", "allowUncached": true }
  }
}
```

`bigquery.query` takes its statement from each read, in the snapshot's `params`: `{ "sql": "SELECT …", "project": "…",
"location": "…" }`. All three params are required: `sql` is the exact opaque statement, including whitespace, comments
and line breaks, while `project` and `location` are exact scalars. The scope keys `sql`, `project` and `location` bind
all three before any provider call; a missing key, array where a scalar is required, string where a set is required,
empty or unknown scope, or any different value is refused before any provider call. The account's `billingProject` and
`location` remain defaults for the `query` method and for saved queries, but they never replace the confirmed
`bigquery.query` project or location. Nothing about the read is weaker than an agent's `query`: the dry run decides the
statement's type, the expansion, the fence, the policy-tag rule and the cap, and a statement that is not a read is
refused. The source is `private: true` because an app-supplied query can return personal or mixed data.

`querySource.maxBytes` is the byte cap on one read of app-supplied SQL (1 GiB by default, never above
`maxBytesCeiling`). `querySource.dailyBytes` and `savedSource.dailyBytes` set the separate per-account, per-UTC-day byte
limits for `bigquery.query` and `bigquery.saved` (16 GiB each by default, matching the manifest `dailyLimit`
declarations). They are persisted in `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl`, reset at UTC midnight, and apply
alongside `options.budget` with the strictest remaining limit winning. `querySource.allowUncached` decides whether a
statement BigQuery cannot serve from its cache, such as one using `CURRENT_DATE()`, may run at all: every such read
bills, so it is off by default. A host that reads a source allows about 30 seconds per call; `bigquery.query` and
`bigquery.saved` wait at most 23 seconds for their job and then answer `UNAVAILABLE`, so the call ends cleanly instead
of being cut off.

The answer is the registry's `table` shape: at most 8 columns and 100 rows, each cell a string, number, boolean or null.
A query that returns more is `TOO_LARGE`, never silently cut, and a source's `maxBytes` (256 KiB for both snapshot
sources) bounds the whole answer. Both billed snapshot sources declare `cost.class: "metered"` without a unit price
because Google's effective charge depends on free-tier, reservation and flat-rate terms. Each snapshot reports
`cost.units` as exact measured bytes billed (never a floored TiB count) and `cost.usd_micros` as the list-price estimate
rounded up to whole microdollars; a missing or contradictory measured byte count is uncertain and never zero.

### Headless machine

```json
{ "options": { "accounts": { "default": { "mode": "token", "tokenEnv": "GOOGLE_ACCESS_TOKEN", "billingProject": "work-project-1234" } } } }
```

A token account holds no refresh token and is always Read. Set the variable from your secret store; never write the
token into the config.
