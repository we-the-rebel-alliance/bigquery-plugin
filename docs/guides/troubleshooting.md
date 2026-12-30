# Troubleshooting

Every failure reads `CODE: What happened. Next step: What to do.` The next step is the plugin's own, built from its
codes and from validated identifiers, never from Google's text.

## The tools are missing

The plugin did not load, or the host lacks an API that it requires. Run `npx plugin-kit check` in a checkout of the
repository and read `status`. The plugin supports OpenCode `2.6.7` exactly; other releases start and report
untested status, and the reserved `allowUntestedHost` option changes nothing.

## The account is not signed in

`NEEDS_SIGN_IN` means the account has no usable credential. Run `/connect` and choose the account the next step names.
A `token` account (`"mode": "token"`) needs its environment variable set.

`SCOPE_MISSING` means the sign-in lacks a scope the call needs. Sign in again and approve every scope shown.

## The call names an account the plugin does not serve

- `ACCOUNT_REQUIRED`: several accounts are configured and the call names none. Pass `account` with one of the aliases
  the next step lists.
- `ACCOUNT_UNKNOWN`: the alias is not one of the configured accounts.
- `ACCOUNT_MISMATCH`: the item belongs to another account, such as a job another alias started.

## The call would cost too much

`BUDGET_EXCEEDED` has one of several causes: the estimate is over the cap, the budget is spent or its pending
reservations leave no room, or Google's own quota for the project is reached. Narrow the query, raise `maxBytes` up to
`maxBytesCeiling`, or ask the person to raise the budget. See [Keeping the bill small](cost.md).

A read refused with a next step that names `plan_query` is a side-effect-free read the byte cap cannot bound. Plan it,
show the person the preview, then commit with `run_query`. A read with an external effect, an unresolved reference or a
temporary function names `plan_write` instead, because it is not a `plan_query` read.

## A cost is uncertain or the ledger failed

`UNAVAILABLE` with a message about an uncertain outcome or the spend ledger means no automatic retry is safe: a job may
have started, may have finished without valid measured bytes billed, a post-dispatch status read may have failed, or
the job may have billed without its settlement being recorded. Check `jobs` for the job id named in the message and
reconcile `$XDG_STATE_HOME/bigquery-plugin/spend.jsonl` before another paid call. A `LEDGER_UNSETTLED` warning on a
finished answer means its reservation stays held until the ledger is repaired and reconciled. A corrupt ledger line
fails closed with an explicit corruption error; fix the damaged line from your own records before another paid call. A
ledger that cannot reserve refuses a paid job before it runs (`UNAVAILABLE`), so fix the folder permissions or disk space
first.

## A change is refused

- `PLAN_INVALID`: the plan is missing, belongs to another method, or changed since its preview. Plan again.
- `PLAN_USED`: a plan commits once. Plan the change again.
- `PERMISSION_DENIED`: the account, the dataset fence or the person's rules refuse it. Do not widen it yourself.
- A Read account refuses every commit before Google is called. Only the person can sign in again choosing Read and
  write.

## A result cannot be saved

`INPUT_INVALID` with a path in it means the target is outside the project, `resultsDir` and every `allowedRoots` entry,
or the file exists and `overwrite` is not true. `TOO_LARGE` means the result is over `maxSaveBytes` or
`maxSaveRows`. A result table expires 24 hours after its query ran; run the query again.

## Something else

- `RATE_LIMITED`: Google asked the plugin to slow down. Wait a moment and retry.
- `INPUT_INVALID`: the input or the SQL does not match the method's schema. Fix it and retry.
- `UNAVAILABLE`: Google did not answer, the plugin failed, or a paid outcome is uncertain. Check the job id and the
  spend ledger before retrying any paid call; do not retry an uncertain job automatically. Check `status`, then the
  OpenCode log.
