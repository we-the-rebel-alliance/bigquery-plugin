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
import { type AccountOptions, AccountSchema, type Options } from "./options.js";
import { ownValue } from "./own.js";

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

function parseDynamicProfile(alias: string, raw: Readonly<Record<string, unknown>> | undefined): AccountOptions {
  const parsed = AccountSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".");
    throw new BigQueryError(
      "INPUT_INVALID",
      `Invalid dynamic account profile for '${alias}'${path ? ` at "${path}"` : ""}: ${issue?.message ?? "invalid value"}`,
      "Pass a valid BigQuery account profile object, or omit profile to use interactive defaults.",
    );
  }
  return parsed.data;
}

function applyProfilesToLiveOptions(
  profiles: readonly AccountProfile[],
  staticAccounts: Readonly<Record<string, AccountOptions>>,
  options: Options,
): readonly string[] {
  const nextAccounts: Record<string, AccountOptions> = Object.create(null);
  const problems: string[] = [];
  for (const entry of profiles) {
    const staticProfile = ownValue(staticAccounts, entry.alias);
    if (staticProfile !== undefined) {
      nextAccounts[entry.alias] = staticProfile;
      continue;
    }
    try {
      nextAccounts[entry.alias] = parseDynamicProfile(entry.alias, entry.profile);
    } catch (error) {
      problems.push(`accounts: dynamic account '${entry.alias}' skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Mutate only the `accounts` field so `options` keeps object identity for `authState`'s WeakMap key.
  (options as { accounts?: Record<string, AccountOptions> }).accounts = nextAccounts;
  return problems;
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
        settings = parseDynamicProfile(account.alias, account.profile);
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
    profiles: () => (manager === undefined ? staticProfiles() : manager.profiles()),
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
        const profileProblems = manager === undefined ? [] : applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
        setProblems([...reg.problems, ...profileProblems]);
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
          parseDynamicProfile(probeAlias, input.profile);
        }
        const result = await manager.add(input);
        if (!result.ok) {
          throw managerError(result);
        }
        if (disposed) return strictAddOutput({ ...result.value, problems: [...result.value.problems] });
        const profileProblems = applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
        setProblems([...result.value.problems, ...profileProblems]);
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
            const profileProblems = applyProfilesToLiveOptions(manager.profiles(), staticAccounts, options);
            setProblems([...result.value.problems, ...profileProblems]);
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
