// Plugin options (design §12). Strict: an option that is not listed here is refused with OPTIONS_INVALID rather than
// ignored, so a typo cannot silently leave the plugin more open than the person meant. Every option has a default, and
// no option holds a secret: an OAuth client's secret is not a secret for a Desktop client, and a token is named by the
// environment variable that holds it, never written here.
import * as z from "zod";
import { hasHostBroker } from "./auth/broker.js";
import { BigQueryError } from "./domain/errors.js";
import { headlessLevelProblem, LEVELS, type Mode } from "./domain/levels.js";
import { DATASET_ID, LOCATION, PROJECT_ID } from "./domain/reference.js";

const UNITS: Readonly<Record<string, number>> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40 };

/** Bytes from a whole number or a size such as `10GiB`. */
export function parseBytes(value: number | string): number {
  if (typeof value === "number") return value;
  const match = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(value.trim());
  const unit = match ? UNITS[match[2]!] : undefined;
  if (!match || unit === undefined) throw new Error(`not a byte size: ${value}`);
  return Math.round(Number(match[1]) * unit);
}

const bytes = z
  .union([z.number().int().positive(), z.string().regex(/^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/, "use bytes or a size such as 10GiB")])
  .transform(parseBytes)
  .refine((value) => Number.isSafeInteger(value) && value > 0, "use a positive safe byte size");
const envVarName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/, "use an environment variable's name");

/** `"proj.dataset"`, `"proj.*"` or `"*.sales_*"`. */
const datasetPattern = z.string().regex(/^[A-Za-z0-9_*:.-]+\.[A-Za-z0-9_*]+$/, 'use "project.dataset", with * as a wildcard');

/** A Desktop OAuth client: its id and (not secret for a Desktop client) its secret, or Google's downloaded JSON. */
const OAuthClientSchema = z.union([
  z.strictObject({ clientId: z.string().regex(/^[\w.-]+\.apps\.googleusercontent\.com$/), clientSecret: z.string().min(1).optional() }),
  z.strictObject({ installed: z.looseObject({ client_id: z.string(), client_secret: z.string().optional() }) }),
]);

/**
 * One account's profile: what `options.accounts.<alias>` holds, and the schema the manifest names. Every field is
 * optional, so `{}` is the interactive default.
 */
export const AccountSchema = z
  .strictObject({
    mode: z.enum(["interactive", "token", "broker"]).default("interactive"),
    /** Can only lower the sign-in's level (design §3.1); `write` on a headless token account is refused. */
    level: z.enum(LEVELS).optional(),
    billingProject: z.string().regex(PROJECT_ID).optional(),
    location: z.string().regex(LOCATION).optional(),
    /** The dataset fence: deny wins; checked on every path, sources included. */
    datasets: z.strictObject({ allow: z.array(datasetPattern).max(200).optional(), deny: z.array(datasetPattern).max(200).optional() }).optional(),
    /** Datasets whose results never go inline (save-only). */
    inline: z.strictObject({ deny: z.array(datasetPattern).max(200) }).optional(),
    oauthClient: OAuthClientSchema.optional(),
    /** `token` mode: the variable holding an access token. */
    tokenEnv: envVarName.optional(),
    /** Extra scopes, shown in status, such as drive.readonly for Drive external tables. */
    scopes: z.array(z.string().regex(/^https:\/\/www\.googleapis\.com\/auth\/[\w.-]+$/)).max(10).optional(),
  })
  .superRefine((value, context) => {
    const problem = headlessLevelProblem(value.mode, value.level);
    if (problem) context.addIssue({ code: "custom", path: ["level"], message: problem });
    if (value.mode === "token" && value.tokenEnv === undefined) context.addIssue({ code: "custom", path: ["tokenEnv"], message: "a token account names its variable" });
    if (value.mode !== "token" && value.tokenEnv !== undefined) context.addIssue({ code: "custom", path: ["tokenEnv"], message: "only a token account takes tokenEnv" });
    if (value.mode !== "interactive" && value.oauthClient !== undefined) context.addIssue({ code: "custom", path: ["oauthClient"], message: "only an interactive account takes an OAuth client" });
  });

export type AccountOptions = z.output<typeof AccountSchema>;

const SavedQuerySchema = z.strictObject({
  sql: z.string().min(1).max(1_048_576),
  project: z.string().regex(PROJECT_ID).optional(),
  location: z.string().regex(LOCATION).optional(),
  /** At most this many bytes billed per read; 1 GiB by default. */
  maxBytes: bytes.optional(),
  allowUncached: z.boolean().optional(),
});

const BudgetSchema = z.strictObject({ daily: bytes.optional(), session: bytes.optional(), action: z.enum(["refuse", "warn"]).default("refuse") });

/** The per-account, per-UTC-day byte limit applied separately to `bigquery.saved` and `bigquery.query` by default. */
export const DEFAULT_SOURCE_DAILY_BYTES = 16 * 2 ** 30;

/** Limits on the `bigquery.saved` source, set once by a host. */
const SavedSourceSchema = z.strictObject({
  dailyBytes: bytes.optional(),
});

/**
 * `bigquery.query`'s limits, which a host sets once: the byte cap on one read of app-supplied SQL, never above
 * `maxBytesCeiling`, the per-account UTC-day byte limit, and whether a query BigQuery cannot serve from its cache may
 * run at all (every such read bills).
 */
const QuerySourceSchema = z.strictObject({
  maxBytes: bytes.optional(),
  dailyBytes: bytes.optional(),
  allowUncached: z.boolean().default(false),
});

export const OptionsSchema = z
  .strictObject({
    access: z.enum(["all", "ask-changes", "read-only"]).default("all"),
    /** Aliases to account settings; with none, one `default` interactive account. */
    accounts: z.record(z.string().regex(/^[a-z][a-z0-9]{0,31}$/, "use a short lowercase alias"), AccountSchema).optional(),
    oauthClient: OAuthClientSchema.optional(),
    redirectUri: z.string().min(1).optional(),
    callbackPort: z.number().int().min(1).max(65_535).optional(),
    maxBytesBilled: bytes.default(10 * 2 ** 30),
    maxBytesCeiling: bytes.default(100 * 2 ** 30),
    budget: BudgetSchema.optional(),
    onDemandUsdPerTiB: z.number().positive().max(1000).default(6.25),
    maxRows: z.number().int().min(1).max(500).default(50),
    maxInlineBytes: bytes
      .refine((value) => value <= 256 * 2 ** 10, "at most 256 KiB")
      .default(32 * 2 ** 10),
    maxSaveRows: z.number().int().min(1).max(100_000_000).default(1_000_000),
    maxSaveBytes: bytes.default(256 * 2 ** 20),
    resultsDir: z.string().min(1).max(1024).default(".bigquery/results"),
    allowedRoots: z.array(z.string().min(1).max(4096)).max(20).default([]),
    jobTimeoutSeconds: z.number().int().min(1).max(21_600).default(600),
    uncappedTimeoutSeconds: z.number().int().min(1).max(21_600).default(120),
    maxConcurrentJobs: z.number().int().min(1).max(32).default(4),
    scripts: z.boolean().default(true),
    uncappedReads: z.enum(["ask", "refuse"]).default("ask"),
    policyTagged: z.enum(["withhold", "allow"]).default("withhold"),
    savedQueries: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), SavedQuerySchema).default({}),
    savedSource: SavedSourceSchema.optional(),
    querySource: QuerySourceSchema.optional(),
    admin: z.strictObject({ enabled: z.boolean().default(true), requireReason: z.boolean().default(true) }).default({ enabled: true, requireReason: true }),
    allowUntestedHost: z.boolean().default(false),
  })
  .superRefine((value, context) => {
    if (value.maxBytesBilled > value.maxBytesCeiling) context.addIssue({ code: "custom", path: ["maxBytesBilled"], message: "the default cap is above maxBytesCeiling" });
    if (value.redirectUri !== undefined && value.callbackPort === undefined) context.addIssue({ code: "custom", path: ["redirectUri", "callbackPort"], message: "redirectUri needs callbackPort" });
    for (const [name, saved] of Object.entries(value.savedQueries)) {
      if (saved.maxBytes !== undefined && saved.maxBytes > value.maxBytesCeiling) context.addIssue({ code: "custom", path: ["savedQueries", name, "maxBytes"], message: "above maxBytesCeiling" });
    }
    if (value.querySource?.maxBytes !== undefined && value.querySource.maxBytes > value.maxBytesCeiling) {
      context.addIssue({ code: "custom", path: ["querySource", "maxBytes"], message: "above maxBytesCeiling" });
    }
  });

export type Options = z.output<typeof OptionsSchema>;

/** Tracks accounts whose `mode` was explicitly set in static or dynamic input, without mutating `AccountOptions`. */
const explicitModeAccounts = new WeakMap<AccountOptions, boolean>();

/** Record whether `account` had an explicit `mode` field in its source configuration. */
export function markExplicitAccountMode(account: AccountOptions, explicit: boolean): AccountOptions {
  if (explicit) explicitModeAccounts.set(account, true);
  else explicitModeAccounts.delete(account);
  return account;
}

/** True when `account` can automatically use host connector-token broker mode. */
export function shouldAutoBroker(
  options: Pick<Options, "oauthClient">,
  settings: AccountOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (settings.mode === "broker") return true;
  if (settings.mode === "token") return false;
  if (explicitModeAccounts.get(settings) === true) return false;
  if (settings.oauthClient !== undefined || options.oauthClient !== undefined || settings.tokenEnv !== undefined) {
    return false;
  }
  return hasHostBroker(undefined, env);
}

/** Effective authentication mode for one account, honouring explicit `mode`, `oauthClient`, `tokenEnv` and host broker detection. */
export function effectiveAccountMode(
  options: Pick<Options, "oauthClient">,
  _alias: string,
  settings: AccountOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Mode {
  if (settings.mode === "broker" || settings.mode === "token") return settings.mode;
  return shouldAutoBroker(options, settings, env) ? "broker" : "interactive";
}

/** The accounts, with the default when none is configured. */
export function accountsOf(
  options: Pick<Options, "accounts" | "oauthClient">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, AccountOptions>> {
  if (options.accounts && Object.keys(options.accounts).length > 0) return options.accounts;
  const mode: Mode = options.oauthClient === undefined && hasHostBroker(undefined, env) ? "broker" : "interactive";
  return { default: { mode } };
}

/** The dataset id pattern, re-exported for the fence. */
export { DATASET_ID };

const EXAMPLE = `"plugins": [{ "package": "github:we-the-rebel-alliance/bigquery-plugin#v0.0.0-beta.4", "options": { "access": "ask-changes" } }]`;

const SAVED_PROTO_KEY = "__proto__";

/**
 * Zod's record parser strips `__proto__` so an input cannot reach an assignment setter. Keep an explicitly configured
 * own saved-query key under a safe placeholder during validation and restore it as an own data property afterwards.
 */
function preserveOwnProtoSaved(raw: unknown): { readonly input: unknown; readonly placeholder?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { input: raw };
  const options = raw as Record<string, unknown>;
  const saved = options["savedQueries"];
  if (typeof saved !== "object" || saved === null || Array.isArray(saved) || !Object.hasOwn(saved, SAVED_PROTO_KEY)) return { input: raw };
  let placeholder = "__proto_saved_query__";
  while (Object.hasOwn(saved, placeholder)) placeholder = `${placeholder}_`;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(saved)) {
    const value = (saved as Record<string, unknown>)[key];
    if (key === SAVED_PROTO_KEY) Object.defineProperty(copy, placeholder, { value, enumerable: true, writable: true, configurable: true });
    else copy[key] = value;
  }
  return { input: { ...options, savedQueries: copy }, placeholder };
}

/** The options, parsed with their defaults, or `OPTIONS_INVALID` named by its path. */
export function loadOptions(raw: unknown): Options {
  const prepared = preserveOwnProtoSaved(raw ?? {});
  const result = OptionsSchema.safeParse(prepared.input);
  if (result.success) {
    if (prepared.placeholder !== undefined) {
      const savedQueries = result.data.savedQueries as Record<string, Options["savedQueries"][string]>;
      const value = savedQueries[prepared.placeholder];
      delete savedQueries[prepared.placeholder];
      if (value !== undefined) Object.defineProperty(savedQueries, SAVED_PROTO_KEY, { value, enumerable: true, writable: true, configurable: true });
    }
    const rawOptions = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    const rawAccounts =
      rawOptions !== undefined && typeof rawOptions["accounts"] === "object" && rawOptions["accounts"] !== null && !Array.isArray(rawOptions["accounts"])
        ? (rawOptions["accounts"] as Record<string, unknown>)
        : undefined;
    if (result.data.accounts !== undefined) {
      for (const [alias, settings] of Object.entries(result.data.accounts)) {
        const rawAccount =
          rawAccounts !== undefined && Object.hasOwn(rawAccounts, alias) && typeof rawAccounts[alias] === "object" && rawAccounts[alias] !== null && !Array.isArray(rawAccounts[alias])
            ? (rawAccounts[alias] as Record<string, unknown>)
            : undefined;
        const explicitMode = rawAccount !== undefined && Object.hasOwn(rawAccount, "mode") && rawAccount["mode"] !== undefined;
        markExplicitAccountMode(settings, explicitMode);
      }
    }
    return result.data;
  }
  const issue = result.error.issues[0];
  const issuePath = prepared.placeholder === undefined ? issue?.path : issue?.path.map((part) => (part === prepared.placeholder ? SAVED_PROTO_KEY : part));
  const path = issue?.code === "unrecognized_keys" ? [...(issuePath ?? []), issue.keys[0]].join(".") : issuePath?.join(".");
  const message = issue?.code === "unrecognized_keys" ? "this option does not exist" : (issue?.message ?? "invalid value");
  throw new BigQueryError("OPTIONS_INVALID", path ? `Invalid plugin option "${path}": ${message}` : `Invalid plugin options: ${message}`, `Fix the plugin's options in opencode.json, for example ${EXAMPLE}`);
}
