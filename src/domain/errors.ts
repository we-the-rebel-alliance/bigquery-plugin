/**
 * Every error the plugin raises, in one table: the state a tool result carries with it and what to do next. A message
 * reads `CODE: What happened. Next step: What to do.` `plugin-kit docs` writes the README's Errors table from the
 * contract's own codes, and `src/refusals.ts` maps each plugin code to one of them.
 *
 * `message` and `next` are built only from codes and validated identifiers (`src/domain/identifiers.ts`), never from
 * Google's text or the data: Google's message stays on the error for a log and never enters a refusal's line.
 *
 * This module imports nothing, so scripts can load it directly.
 */

/** The state a tool result carries with a code. `setup` codes stop the plugin from loading, or are shown by status. */
export type ErrorState = "refused" | "failed" | "cancelled" | "setup"

interface ErrorEntry {
  /** The default next step; a raise site may give a more specific one built from validated identifiers. */
  readonly next: string
  readonly state: ErrorState
}

export const ErrorCode = {
  // ── Setup ─────────────────────────────────────────────────────────────
  HOST_UNTESTED: {
    next: "Update OpenCode or the plugin, or set the plugin option allowUntestedHost: true.",
    state: "setup",
  },
  OPTIONS_INVALID: {
    next: "Fix the plugin options in opencode.json; the message names the option.",
    state: "setup",
  },

  // ── Requests ──────────────────────────────────────────────────────────
  INPUT_INVALID: {
    next: "Check the input against the tool's schema, then call it again.",
    state: "refused",
  },
  ACCOUNT_REQUIRED: {
    next: "Pass account with one of the configured aliases; status lists them.",
    state: "refused",
  },
  ACCOUNT_UNKNOWN: {
    next: "Pass a configured alias; status lists them.",
    state: "refused",
  },
  CANCELLED: {
    next: "Do not retry unless the user asks; jobs shows what ran.",
    state: "cancelled",
  },

  // ── Sign-in and levels ────────────────────────────────────────────────
  AUTH_REQUIRED: {
    next: "Ask the user to run /connect and choose BigQuery; for a headless account, set the variable the message names.",
    state: "refused",
  },
  AUTH_SCOPE_MISSING: {
    next: "Ask the user to sign in again and approve every scope listed.",
    state: "refused",
  },
  AUTH_CLIENT_REQUIRED: {
    next: "Enter a Desktop OAuth client in /connect, or set the oauthClient option.",
    state: "refused",
  },
  ACCOUNT_READ_ONLY: {
    next: "Tell the user; only they can sign in again choosing Read and write.",
    state: "refused",
  },
  WRITE_LEVEL_UNVERIFIED: {
    next: "Tell the user; they sign in again choosing Read and write and approve Google's consent screen.",
    state: "refused",
  },
  WRITE_LEVEL_UNAVAILABLE: {
    next: "Tell the user; changes are made in the Google Cloud console or with bq for now.",
    state: "refused",
  },

  // ── Google ────────────────────────────────────────────────────────────
  BILLING_PROJECT_REQUIRED: {
    next: "Call list({}) to see the projects, then set billingProject on the account.",
    state: "refused",
  },
  API_DISABLED: {
    next: "Ask the user to enable the BigQuery API in the Google Cloud console, wait a minute, and retry.",
    state: "refused",
  },
  PERMISSION_DENIED: {
    next: "Ask an admin for the named role; from a script, run the call from a session instead.",
    state: "refused",
  },
  COLUMN_DENIED: {
    next: "Leave those columns out with SELECT * EXCEPT (…), or ask for Fine-Grained Reader.",
    state: "refused",
  },
  DATASET_FENCED: {
    next: "Query allowed datasets, or ask the user to change the account's datasets option.",
    state: "refused",
  },
  NOT_FOUND: {
    next: "Find the exact name with list or search.",
    state: "refused",
  },
  SQL_INVALID: {
    next: "Fix the SQL at that position; table shows the names.",
    state: "refused",
  },
  DRY_RUN_INCOMPLETE: {
    next: "Retry once; if it repeats, report it.",
    state: "refused",
  },
  LEGACY_SQL_REFUSED: {
    next: "Rewrite it in GoogleSQL.",
    state: "refused",
  },
  STATEMENT_NOT_READ: {
    next: "Call plan({ sql }), show the preview to the user, then call the commit tool it names.",
    state: "refused",
  },
  NEEDS_PLAN: {
    next: "Call plan({ sql }) and show the user the preview; with their go-ahead, query({ planId }) for CAP_NOT_ENFORCEABLE, or the commit tool named for the others.",
    state: "refused",
  },
  CAP_NOT_ENFORCEABLE: {
    next: "Change the query to read native tables without row access policies.",
    state: "refused",
  },
  STATEMENT_UNKNOWN: {
    next: "Run it in the Google Cloud console or with bq, and update the plugin.",
    state: "refused",
  },
  SCRIPT_REFUSED: {
    next: "Split the script into single statements.",
    state: "refused",
  },
  SCRIPT_CAP_REQUIRED: {
    next: "Plan it again with maxBytes.",
    state: "refused",
  },
  SCRIPT_NOT_DRY_RUNNABLE: {
    next: "Replace the temporary table with a CTE or a dataset table, then plan again.",
    state: "refused",
  },
  CATEGORY_MISMATCH: {
    next: "Call the tool the message names.",
    state: "refused",
  },
  COST_CAP: {
    next: "Narrow the query, or pass maxBytes up to the ceiling.",
    state: "refused",
  },
  BYTES_BILLED_LIMIT: {
    next: "Narrow the query, or pass maxBytes up to the ceiling.",
    state: "failed",
  },
  BUDGET_REACHED: {
    next: "Wait for the reset, or ask the user to raise budget.",
    state: "refused",
  },
  QUOTA_EXCEEDED: {
    next: "Quotas reset at midnight Pacific time; try again then.",
    state: "refused",
  },
  RATE_LIMITED: {
    next: "Make the same call later.",
    state: "failed",
  },
  JOB_FAILED: {
    next: "Fix the query and run it again; job shows the job.",
    state: "failed",
  },
  JOB_TIMEOUT: {
    next: "Narrow the query, or pass a longer jobTimeoutSeconds.",
    state: "failed",
  },
  UNAVAILABLE: {
    next: "Try again later.",
    state: "failed",
  },
  CLASSIFICATION_DRIFT: {
    next: "jobs shows what ran; report it.",
    state: "failed",
  },

  // ── Files ─────────────────────────────────────────────────────────────
  SAVE_PATH_REFUSED: {
    next: "Save to a path inside the project, or one under allowedRoots.",
    state: "refused",
  },
  SAVE_EXISTS: {
    next: "Choose another path, or pass overwrite: true after the user agrees.",
    state: "refused",
  },
  SAVE_LIMIT: {
    next: "Narrow the query, or ask the user to raise the save limits.",
    state: "refused",
  },
  RESULTS_EXPIRED: {
    next: "Run the query again.",
    state: "refused",
  },

  // ── Plans ─────────────────────────────────────────────────────────────
  PLAN_CHANGED: {
    next: "Plan again and show the new preview.",
    state: "refused",
  },
  ADMIN_DISABLED: {
    next: "Ask the user to set admin.enabled to true.",
    state: "refused",
  },
  PLAN_INVALID: {
    next: "Plan the change again, then commit with the planId the planner answers.",
    state: "refused",
  },
  PLAN_USED: {
    next: "Plan the change again; a plan commits once.",
    state: "refused",
  },
  ADMIN_REASON_REQUIRED: {
    next: "Plan again with reason.",
    state: "refused",
  },
} as const satisfies Record<string, ErrorEntry>

export type ErrorCode = keyof typeof ErrorCode

/** Warnings: a result that ran, with something the model should know. Never a refusal. */
export const WarningCode = {
  ESTIMATE_LOWER_BOUND: "The estimate is a lower bound, such as for an external source.",
  BUDGET_WARN: "The budget is nearly spent.",
  POLICY_TAGGED_SOURCE: "A referenced table has policy-tagged columns the query might read, so no rows are inline; save the result instead.",
  INLINE_DENIED: "A referenced dataset is save-only by the account's inline option, so no rows are inline.",
} as const

export type WarningCode = keyof typeof WarningCode

/** The one error text: `CODE: What happened. Next step: What to do.` Both parts are sentences. */
const errorText = (code: ErrorCode, detail: string, next: string = ErrorCode[code].next) =>
  `${code}: ${sentence(detail)} Next step: ${sentence(next)}`

/** Google's own error, kept apart from `message` and `next` because it can carry data (`ERROR(CONCAT(...))`). */
interface GoogleErrorText {
  readonly reason?: string
  readonly location?: string
  /** Google's message, cut to 500 characters. Untrusted. */
  readonly message?: string
  readonly trust: "untrusted"
}

export interface ErrorExtras {
  readonly googleError?: GoogleErrorText
}

/** A plugin error: a code from the table, what happened, and the next step. */
export class BigQueryError extends Error {
  readonly code: ErrorCode
  /** What happened, without the code or the next step: the form the tools RPC reports as `what`. */
  readonly detail: string
  readonly next: string
  readonly state: ErrorState
  readonly extras: ErrorExtras

  constructor(code: ErrorCode, detail: string, next?: string, extras: ErrorExtras = {}) {
    super(errorText(code, detail, next))
    this.name = "BigQueryError"
    this.code = code
    this.detail = sentence(detail)
    this.next = sentence(next ?? ErrorCode[code].next)
    this.state = ErrorCode[code].state
    this.extras = extras
  }
}

/** Starts `text` with a capital and ends it with a full stop unless it already ends a sentence. */
export function sentence(text: string): string {
  const trimmed = text.trim()
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  return /[.!?]$/.test(capital) ? capital : `${capital}.`
}
