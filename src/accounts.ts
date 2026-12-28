// Accounts: several aliases at once, each a profile in `options.accounts` (or added dynamically via `ctx.storage`)
// and its own `<name>-<alias>` integration (contract §5). The contract's `accounts` module derives the aliases,
// validates each profile and registers the integration; this file supplies only what is Google's: the OAuth method
// each alias signs in with and live dynamic account syncing.
import {
  type AccountProfile,
  type AccountStorage,
  type AccountsRegistration,
  createDynamicAccountsManager,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
  type DynamicAccountsManager,
  registerAccounts,
} from "@we-the-rebel-alliance/plugin-contract/accounts";
import { type AuthContext, authHost, integrationMethod, type RevokeSnapshot } from "./auth/index.js";
import { BigQueryError } from "./domain/errors.js";
import { manifest } from "./manifest.js";
import { type AccountOptions, markExplicitAccountMode, type Options } from "./options.js";
import { ownValue } from "./own.js";

/** Closed allow-list matching `plugin-contract`'s `DYNAMIC_ACCOUNT_PROFILE_FIELDS`. */
export const DYNAMIC_ACCOUNT_PROFILE_FIELDS = [
  "access",
  "mode",
  "method",
  "auth",
  "environment",
  "region",
  "accountId",
  "clientId",
  "attribution",
  "features",
  "scopes",
  "oauth",
] as const;

const ALLOWED_DYNAMIC_FIELDS: ReadonlySet<string> = new Set(DYNAMIC_ACCOUNT_PROFILE_FIELDS);
const ALLOWED_DYNAMIC_OAUTH_FIELDS: ReadonlySet<string> = new Set(["clientId"]);
const ALLOWED_DYNAMIC_MODES: ReadonlySet<string> = new Set(["interactive", "broker"]);
const DYNAMIC_ENUM_FIELDS: ReadonlySet<string> = new Set(["access", "mode", "method", "auth", "environment", "region"]);
const DYNAMIC_IDENTIFIER_FIELDS: ReadonlySet<string> = new Set(["accountId", "clientId"]);

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const BARE_HOST_PORT_RE = /^\[[^\]]+\](?::\d+)?$|^[a-z0-9.-]+:\d+$/i;
const ENV_TEMPLATE_RE = /\{env:|\$\{/i;
const IDENTIFIER_BAD_RE = /[/\\?#@\s]/;
const SCOPE_BAD_RE = /[/\\?#@\s]|^[a-z][a-z0-9+.-]*:\/\//i;
const MAX_IDENTIFIER_LEN = 256;
const MAX_SCOPE_LEN = 256;
const MAX_LIST_ITEMS = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function identifierProblem(value: unknown, where: string): string | undefined {
  if (typeof value !== "string") return `${where}: must be a string identifier`;
  if (value.trim().length === 0) return `${where}: must not be empty`;
  if (value.length > MAX_IDENTIFIER_LEN) return `${where}: must be at most ${MAX_IDENTIFIER_LEN} characters`;
  if (CONTROL_CHARS.test(value)) return `${where}: must not contain control characters`;
  if (ENV_TEMPLATE_RE.test(value)) return `${where}: must not reference an environment variable`;
  if (URL_SCHEME_RE.test(value) || BARE_HOST_PORT_RE.test(value) || value.includes("://") || IDENTIFIER_BAD_RE.test(value)) {
    return `${where}: must be a plain identifier, not a URL, host, path or address`;
  }
  return undefined;
}

function enumValueProblem(value: unknown, where: string): string | undefined {
  if (typeof value !== "string") return `${where}: must be a string`;
  if (value.trim().length === 0) return `${where}: must not be empty`;
  if (CONTROL_CHARS.test(value)) return `${where}: must not contain control characters`;
  if (ENV_TEMPLATE_RE.test(value)) return `${where}: must not reference an environment variable`;
  if (value.includes("://") || value.includes("/") || value.includes("\\")) {
    return `${where}: must be a fixed option name, not a URL or path`;
  }
  return undefined;
}

function scopeValueProblem(value: unknown, where: string): string | undefined {
  if (typeof value !== "string") return `${where}: must be a string`;
  if (value.trim().length === 0) return `${where}: must not be empty`;
  if (value.length > MAX_SCOPE_LEN) return `${where}: must be at most ${MAX_SCOPE_LEN} characters`;
  if (CONTROL_CHARS.test(value)) return `${where}: must not contain control characters`;
  if (ENV_TEMPLATE_RE.test(value)) return `${where}: must not reference an environment variable`;
  if (SCOPE_BAD_RE.test(value)) return `${where}: must be a plain scope name, not a URL or path`;
  return undefined;
}

function dynamicProfileIssue(raw: Record<string, unknown>, baseAccount: AccountOptions | undefined): string | undefined {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_DYNAMIC_FIELDS.has(key)) {
      return `at "${key}": is not allowed on a dynamically added account`;
    }
    const value = raw[key];
    if (value === undefined) continue;
    if (key === "mode") {
      const enumIssue = enumValueProblem(value, "mode");
      if (enumIssue !== undefined) return `at "${enumIssue}"`;
      if (!ALLOWED_DYNAMIC_MODES.has(value as string)) {
        return 'at "mode": must be "interactive" or "broker" on a dynamically added account';
      }
      continue;
    }
    if (key === "access") {
      const enumIssue = enumValueProblem(value, "access");
      if (enumIssue !== undefined) return `at "${enumIssue}"`;
      if (value !== "read" && value !== "write") {
        return 'at "access": must be "read" or "write"';
      }
      if (value === "write" && baseAccount?.level !== "write") {
        return 'at "access": "write" exceeds the rights of the first account';
      }
      continue;
    }
    if (key === "oauth") {
      if (!isPlainObject(value)) return 'at "oauth": must be a plain object';
      for (const oauthKey of Object.keys(value)) {
        if (!ALLOWED_DYNAMIC_OAUTH_FIELDS.has(oauthKey)) {
          return `at "oauth.${oauthKey}": is not allowed on a dynamically added account`;
        }
        const oauthValue = value[oauthKey];
        if (oauthValue !== undefined) {
          const issue = identifierProblem(oauthValue, `oauth.${oauthKey}`);
          if (issue !== undefined) return `at "${issue}"`;
        }
      }
      continue;
    }
    if (key === "attribution") {
      if (typeof value !== "boolean") return 'at "attribution": must be a boolean';
      continue;
    }
    if (DYNAMIC_IDENTIFIER_FIELDS.has(key)) {
      const issue = identifierProblem(value, key);
      if (issue !== undefined) return `at "${issue}"`;
      continue;
    }
    if (DYNAMIC_ENUM_FIELDS.has(key)) {
      const issue = enumValueProblem(value, key);
      if (issue !== undefined) return `at "${issue}"`;
      continue;
    }
    if (key === "features") {
      if (Array.isArray(value)) {
        if (value.length > MAX_LIST_ITEMS) return `at "features": must contain at most ${MAX_LIST_ITEMS} items`;
        for (let i = 0; i < value.length; i += 1) {
          const issue = identifierProblem(value[i], `features[${i}]`);
          if (issue !== undefined) return `at "${issue}"`;
        }
      } else if (isPlainObject(value)) {
        for (const [featureKey, featureVal] of Object.entries(value)) {
          if (typeof featureVal !== "boolean") return `at "features.${featureKey}": must be a boolean`;
        }
      } else {
        return 'at "features": must be an array of feature names or a map of booleans';
      }
      continue;
    }
    if (key === "scopes") {
      if (!Array.isArray(value)) return 'at "scopes": must be an array of scope names';
      if (value.length > MAX_LIST_ITEMS) return `at "scopes": must contain at most ${MAX_LIST_ITEMS} items`;
      const allowedScopes = baseAccount !== undefined ? new Set(baseAccount.scopes ?? []) : undefined;
      for (let i = 0; i < value.length; i += 1) {
        const issue = scopeValueProblem(value[i], `scopes[${i}]`);
        if (issue !== undefined) return `at "${issue}"`;
        if (allowedScopes !== undefined && !allowedScopes.has(value[i] as string)) {
          return `at "scopes": "${value[i] as string}" exceeds the scopes allowed on the first account`;
        }
      }
    }
  }
  return undefined;
}

/** The plugin's context as account registration reads it. */
export interface AccountsContext extends AuthContext {
  readonly integration: AuthContext["integration"] & {
    transform: (callback: (editor: unknown) => void) => Promise<unknown>;
    reload?: () => Promise<unknown>;
  };
  readonly mcp: {
    transform: (callback: (editor: unknown) => void) => Promise<unknown>;
    reload?: () => Promise<unknown>;
  };
  readonly storage?: AccountStorage;
}

/** What registering the accounts needs: the context, the options and the runtime's fetch. */
export interface AccountsRequest {
  readonly context: AccountsContext;
  readonly options: Options;
  readonly fetch: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly stateDir?: string;
  readonly onProblemsChanged?: (problems: readonly string[]) => void;
  readonly beforeAccountRemoved?: (alias: string) => Promise<RevokeSnapshot | undefined>;
  readonly onAccountRemoved?: (alias: string, snapshot?: RevokeSnapshot) => void | Promise<void>;
  readonly onAccountsChanged?: () => void;
  readonly onSignedIn?: (alias: string, keyId: string) => void;
  readonly onAccountRevoked?: (alias: string) => void;
}

export interface BigQueryAccounts {
  profiles(): readonly AccountProfile[];
  problems(): readonly string[];
  sync(): Promise<AccountsRegistration>;
  add(input?: DynamicAccountAddInput): Promise<DynamicAccountAddOutput>;
  remove(input: DynamicAccountRemoveInput): Promise<DynamicAccountRemoveOutput>;
  dispose(): Promise<void>;
}

function hostStorageOf(context: AccountsContext): AccountStorage | undefined {
  const candidate = context.storage;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const record = candidate as { get?: unknown; set?: unknown };
  if (typeof record.get !== "function" || typeof record.set !== "function") return undefined;
  return candidate;
}

function strictAddOutput(value: DynamicAccountAddOutput): DynamicAccountAddOutput {
  return {
    alias: value.alias,
    name: value.name,
    addedAt: value.addedAt,
    ...(value.label === undefined ? {} : { label: value.label }),
    ...(value.ownerId === undefined ? {} : { ownerId: value.ownerId }),
    problems: [...value.problems],
  };
}

function strictRemoveOutput(value: DynamicAccountRemoveOutput): DynamicAccountRemoveOutput {
  return {
    alias: value.alias,
    name: value.name,
    removed: true,
    problems: [...value.problems],
  };
}

function parseDynamicProfile(
  alias: string,
  raw: Readonly<Record<string, unknown>> | undefined,
  baseAccount: AccountOptions | undefined,
): AccountOptions {
  if (raw !== undefined && !isPlainObject(raw)) {
    throw new BigQueryError(
      "INPUT_INVALID",
      `Invalid dynamic account profile for '${alias}': must be a plain object`,
      "Pass a valid BigQuery account profile object, or omit profile to use defaults.",
    );
  }
  const source = raw ?? {};
  const issue = dynamicProfileIssue(source, baseAccount);
  if (issue !== undefined) {
    throw new BigQueryError(
      "INPUT_INVALID",
      `Invalid dynamic account profile for '${alias}' ${issue}`,
      "Pass only allowed dynamic account profile fields (mode: interactive or broker), or omit profile to use defaults.",
    );
  }
  const explicitMode = Object.hasOwn(source, "mode") && source["mode"] !== undefined;
  const mode = source["mode"] === "broker" ? "broker" : "interactive";
  const requestedAccess = source["access"];
  const level =
    requestedAccess === "read"
      ? "read"
      : requestedAccess === "write" && baseAccount?.level === "write"
        ? "write"
        : (baseAccount?.level ?? "read");
  return markExplicitAccountMode(
    {
      mode,
      level,
      ...(baseAccount?.datasets !== undefined ? { datasets: baseAccount.datasets } : {}),
      ...(baseAccount?.inline !== undefined ? { inline: baseAccount.inline } : {}),
      ...(baseAccount?.scopes !== undefined ? { scopes: [...baseAccount.scopes] } : {}),
    },
    explicitMode,
  );
}

function firstStaticAccount(staticAccounts: Readonly<Record<string, AccountOptions>>): AccountOptions | undefined {
  const firstKey = Object.keys(staticAccounts)[0];
  return firstKey === undefined ? undefined : ownValue(staticAccounts, firstKey);
}

function applyProfilesToLiveOptions(
  profiles: readonly AccountProfile[],
  staticAccounts: Readonly<Record<string, AccountOptions>>,
  options: Options,
): { readonly problems: readonly string[]; readonly invalidAliases: ReadonlySet<string> } {
  const nextAccounts: Record<string, AccountOptions> = Object.create(null);
  const problems: string[] = [];
  const invalidAliases = new Set<string>();
  const baseAccount = firstStaticAccount(staticAccounts);
  for (const entry of profiles) {
    const staticProfile = ownValue(staticAccounts, entry.alias);
    if (staticProfile !== undefined) {
      nextAccounts[entry.alias] = staticProfile;
      continue;
    }
    try {
      nextAccounts[entry.alias] = parseDynamicProfile(entry.alias, entry.profile, baseAccount);
    } catch (error) {
      invalidAliases.add(entry.alias);
      problems.push(`accounts: dynamic account '${entry.alias}' skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Mutate only the `accounts` field so `options` keeps object identity for `authState`'s WeakMap key.
  (options as { accounts?: Record<string, AccountOptions> }).accounts = nextAccounts;
  return { problems, invalidAliases };
}

/**
 * Create the BigQuery accounts controller backed by `createDynamicAccountsManager` when the host provides
 * `ctx.storage`. Call `profiles()` inside `register(..., { getAccounts })` BEFORE calling `sync()`.
 */
export function createPluginAccounts(request: AccountsRequest): BigQueryAccounts {
  const { context, options } = request;
  const host = authHost(context);
  const staticAccounts: Record<string, AccountOptions> = options.accounts ? { ...options.accounts } : {};
  // Keep a static snapshot for the contract manager so live updates to `options.accounts` never look like static duplicates.
  const staticOptions: Record<string, unknown> = {
    ...options,
    ...(Object.keys(staticAccounts).length > 0 ? { accounts: { ...staticAccounts } } : { accounts: undefined }),
  };
  if (Object.keys(staticAccounts).length === 0) delete staticOptions["accounts"];
  const storage = hostStorageOf(context);
  const auth = (account: { readonly alias: string; readonly profile?: Readonly<Record<string, unknown>> }, integrationID: string) => {
    const staticSettings = ownValue(staticAccounts, account.alias);
    let settings: AccountOptions;
    if (staticSettings !== undefined) {
      settings = staticSettings;
    } else {
      try {
        settings = parseDynamicProfile(account.alias, account.profile, firstStaticAccount(staticAccounts));
      } catch {
        return [];
      }
    }
    const method = integrationMethod({
      options,
      alias: account.alias,
      settings,
      host,
      fetch: request.fetch,
      now: request.now ?? Date.now,
      ...(request.stateDir === undefined ? {} : { stateDir: request.stateDir }),
      ...(request.onSignedIn === undefined ? {} : { onSignedIn: request.onSignedIn }),
      ...(request.onAccountRevoked === undefined ? {} : { onRevoked: request.onAccountRevoked }),
    });
    return [{ ...method, integrationID }];
  };
  const manager: DynamicAccountsManager | undefined =
    storage === undefined
      ? undefined
      : createDynamicAccountsManager(
          { integration: context.integration, mcp: context.mcp, storage },
          {
            manifest,
            options: staticOptions,
            auth,
          },
        );
  let lastProblems: string[] = [];
  let invalidDynamicAliases: ReadonlySet<string> = new Set();
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();
  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const setProblems = (problems: readonly string[]) => {
    lastProblems = [...problems];
    request.onProblemsChanged?.(lastProblems);
  };
  const staticProfiles = (): readonly AccountProfile[] => {
    const aliases = Object.keys(staticAccounts);
    return aliases.length > 0 ? aliases.map((alias) => ({ alias, profile: { ...ownValue(staticAccounts, alias) } })) : [{ alias: "default", profile: {} }];
  };
  const managerError = (result: { readonly code: string; readonly what: string; readonly next: string }): BigQueryError =>
    new BigQueryError(result.code === "ACCOUNT_UNKNOWN" ? "ACCOUNT_UNKNOWN" : "INPUT_INVALID", `${result.code}: ${result.what}`, result.next);

  return {
    profiles: () =>
      manager === undefined
        ? staticProfiles()
        : manager.profiles().filter((profile) => ownValue(staticAccounts, profile.alias) !== undefined || !invalidDynamicAliases.has(profile.alias)),
    problems: () => lastProblems,
    sync() {
      return runSerialized(async () => {
        if (disposed) {
          throw new BigQueryError("UNAVAILABLE", "The account controller has already been disposed", "Reload the plugin and try again.");
        }
        const reg =
          manager !== undefined
            ? await manager.sync()
            : await registerAccounts(context, {
                manifest,
                options: staticOptions,
                auth,
              });
        if (disposed) return reg;
        const applied =
          manager === undefined
            ? { problems: [] as readonly string[], invalidAliases: new Set<string>() }
            : applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
        invalidDynamicAliases = applied.invalidAliases;
        setProblems([...reg.problems, ...applied.problems]);
        request.onAccountsChanged?.();
        return { ...reg, problems: [...lastProblems] };
      });
    },
    add(input) {
      return runSerialized(async () => {
        if (disposed) {
          throw new BigQueryError("UNAVAILABLE", "The account controller has already been disposed", "Reload the plugin and try again.");
        }
        if (manager === undefined) {
          throw new BigQueryError("INPUT_INVALID", "This host does not provide persistent storage for dynamic accounts", "Configure accounts under options.accounts in opencode.json and reload.");
        }
        if (input?.alias === "default") {
          throw new BigQueryError("INPUT_INVALID", "Account alias 'default' is reserved", "Omit alias to generate one, or choose a non-default alias.");
        }
        if (input?.profile !== undefined) {
          const probeAlias = input.alias !== undefined ? input.alias : "a000000000000";
          parseDynamicProfile(probeAlias, input.profile, firstStaticAccount(staticAccounts));
        }
        const result = await manager.add(input);
        if (!result.ok) {
          throw managerError(result);
        }
        if (disposed) return strictAddOutput({ ...result.value, problems: [...result.value.problems] });
        const applied = applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
        invalidDynamicAliases = applied.invalidAliases;
        setProblems([...result.value.problems, ...applied.problems]);
        request.onAccountsChanged?.();
        return strictAddOutput({ ...result.value, problems: lastProblems });
      });
    },
    remove(input) {
      return runSerialized(async () => {
        if (disposed) {
          throw new BigQueryError("UNAVAILABLE", "The account controller has already been disposed", "Reload the plugin and try again.");
        }
        if (manager === undefined) {
          throw new BigQueryError("INPUT_INVALID", "This host does not provide persistent storage for dynamic accounts", "Remove static accounts from options.accounts in opencode.json and reload.");
        }
        const isDynamicTarget =
          input.alias !== "default" &&
          ownValue(staticAccounts, input.alias) === undefined &&
          manager.profiles().some((profile) => profile.alias === input.alias);
        // Snapshot the active credential marker before `manager.remove` removes/reloads the integration.
        const snapshot = isDynamicTarget ? await request.beforeAccountRemoved?.(input.alias) : undefined;
        const result = await manager.remove(input);
        if (!result.ok) {
          throw managerError(result);
        }
        // Revoke while the removed alias is still present in live `options.accounts` so `revokeAliasAuth` sees its mode.
        try {
          await request.onAccountRemoved?.(result.value.alias, snapshot);
        } finally {
          if (!disposed) {
            const applied = applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
            invalidDynamicAliases = applied.invalidAliases;
            setProblems([...result.value.problems, ...applied.problems]);
            request.onAccountsChanged?.();
          }
        }
        return strictRemoveOutput({ ...result.value, problems: disposed ? [...result.value.problems] : lastProblems });
      });
    },
    async dispose() {
      disposed = true;
      await queue;
    },
  };
}

/**
 * Register one integration per configured alias. The transform is cheap, synchronous and never throws; a problem is
 * recorded in the answer for status and never takes the plugin down.
 */
export async function registerPluginAccounts(request: AccountsRequest): Promise<AccountsRegistration> {
  const controller = createPluginAccounts(request);
  return controller.sync();
}

export type { AccountsRegistration };
