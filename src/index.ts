// The server entry: one `register` call wires every method through the contract's doors (contract §9), the accounts
// controller registers one integration per static or dynamic alias, and skills stay quiet until an account is connected.
import { Plugin } from "@opencode/plugin";
import { createQuietSurface, hasConnectedAccount, type QuietSurface } from "@we-the-rebel-alliance/plugin-contract/accounts";
import { assertHost, register } from "@we-the-rebel-alliance/plugin-contract/register";
import { createPluginAccounts } from "./accounts.js";
import { grantWiring } from "./action-grant.js";
import { type AuthContext, attachAuthHost, authHost, captureRevokeSnapshot, createAuthPort, hasPersistedSignIn, revokeAliasAuth } from "./auth/index.js";
import { stateDirOf } from "./auth/keys.js";
import { authState } from "./auth/state.js";
import { BigQueryError } from "./domain/errors.js";
import { createHandlers } from "./handlers/index.js";
import { manifest, packageFile, version } from "./manifest.js";
import { accountsOf, effectiveAccountMode, loadOptions } from "./options.js";
import { ownValue } from "./own.js";
import { createProvider } from "./provider/index.js";
import { readSkills, registerSkills } from "./skills.js";
import { createSkillsSync, type SkillsSync } from "./skills-sync.js";

export default Plugin.define({
  id: manifest.plugin.name,
  async setup(context) {
    // A host that lacks a required API is refused before anything is registered, so it leaves no half-wired plugin behind.
    assertHost(context, manifest);
    const options = loadOptions(context.options);
    const stateDir = stateDirOf();
    const detach = attachAuthHost(options, authHost(context as unknown as AuthContext), stateDir);
    const disposers: (() => void | Promise<void>)[] = [detach];
    try {
      const auth = createAuthPort({ options, fetch: globalThis.fetch, stateDir });
      const ports = createProvider({ options, auth, fetch: globalThis.fetch, stateDir });
      const accountProblems: string[] = [];
      let skillsSync: SkillsSync | undefined;
      let skillSurface: QuietSurface | undefined;
      let pendingSkillsSync = false;
      const scheduleSkillsSync = (): void => {
        if (skillsSync !== undefined) skillsSync.sync();
        else pendingSkillsSync = true;
      };
      let disposed = false;
      const signInSequence = new Map<string, number>();
      const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
      const waitDelay = (ms: number): Promise<void> =>
        new Promise((resolve) => {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            resolve();
          }, ms);
          timer.unref?.();
          pendingTimers.add(timer);
        });
      disposers.push(() => {
        disposed = true;
        for (const timer of pendingTimers) clearTimeout(timer);
        pendingTimers.clear();
      });
      const refreshAfterSignIn = (alias: string, keyId: string): void => {
        const seq = (signInSequence.get(alias) ?? 0) + 1;
        signInSequence.set(alias, seq);
        const revokeGen = authState(options, stateDir).revokeGeneration.get(alias) ?? 0;
        void (async () => {
          const authCtx = context as unknown as AuthContext;
          const delays = [0, 20, 60, 150, 350, 800, 1500, 2500];
          for (const delay of delays) {
            if (delay === 0) await Promise.resolve();
            else await waitDelay(delay);
            if (disposed || signInSequence.get(alias) !== seq) return;
            if (await hasPersistedSignIn(authCtx, options, stateDir, alias, keyId, () => !disposed && signInSequence.get(alias) === seq, revokeGen)) {
              if (!disposed && signInSequence.get(alias) === seq) {
                scheduleSkillsSync();
              }
              return;
            }
          }
        })().catch(() => undefined);
      };
      const accounts = createPluginAccounts({
        context: context as never,
        options,
        fetch: globalThis.fetch,
        stateDir,
        onProblemsChanged: (problems) => {
          accountProblems.splice(0, accountProblems.length, ...problems);
        },
        onSignedIn: refreshAfterSignIn,
        onAccountRevoked: (alias) => {
          signInSequence.set(alias, (signInSequence.get(alias) ?? 0) + 1);
          scheduleSkillsSync();
        },
        beforeAccountRemoved: (alias) => captureRevokeSnapshot(context as unknown as AuthContext, options, alias),
        onAccountRemoved: async (alias, snapshot) => {
          signInSequence.set(alias, (signInSequence.get(alias) ?? 0) + 1);
          await revokeAliasAuth(context as unknown as AuthContext, options, stateDir, alias, snapshot);
        },
        onAccountsChanged: () => {
          scheduleSkillsSync();
        },
      });
      disposers.push(() => accounts.dispose());
      const fetchAccountStatuses = async (): Promise<readonly { readonly state: "ready" | "needs_sign_in" | "error" }[]> => {
        const statuses: { state: "ready" | "needs_sign_in" | "error" }[] = [];
        const controller = new AbortController();
        const configuredAccounts = accountsOf(options);
        for (const profile of accounts.profiles()) {
          const settings = ownValue(configuredAccounts, profile.alias) ?? undefined;
          const mode = settings === undefined ? "interactive" : effectiveAccountMode(options, profile.alias, settings);
          if (mode === "token") {
            const value = settings?.tokenEnv !== undefined ? process.env[settings.tokenEnv] : undefined;
            statuses.push({ state: value !== undefined && value.trim() !== "" ? "ready" : "needs_sign_in" });
            continue;
          }
          try {
            await ports.auth.identity(profile.alias, controller.signal);
            statuses.push({ state: "ready" });
          } catch (error) {
            if (error instanceof BigQueryError && error.code === "AUTH_REQUIRED") statuses.push({ state: "needs_sign_in" });
            else statuses.push({ state: "error" });
          }
        }
        return statuses;
      };
      const handlers = createHandlers({
        manifest,
        ports,
        options,
        version,
        hostVersion: context.app.version,
        accountProblems,
        getProfiles: () => accounts.profiles(),
        addAccount: (input) => accounts.add(input),
        removeAccount: (input) => accounts.remove(input),
        revokeAccount: async (alias) => {
          signInSequence.set(alias, (signInSequence.get(alias) ?? 0) + 1);
          await revokeAliasAuth(context as unknown as AuthContext, options, stateDir, alias);
          scheduleSkillsSync();
        },
      });
      const grant = grantWiring(context, packageFile.name, stateDir);
      // Register handlers and access rules with live getAccounts BEFORE syncing dynamic integrations.
      const registration = await register(context, manifest, handlers, {
        ...(grant === undefined ? {} : { grant }),
        telemetry: { version },
        getAccounts: () => accounts.profiles(),
      });
      disposers.push(() => registration.dispose());
      await accounts.sync();
      // Validate packaged skill files eagerly, but keep them quiet until at least one account is connected.
      const skills = readSkills();
      const initialStatuses = await fetchAccountStatuses();
      skillSurface = await createQuietSurface({
        connected: hasConnectedAccount(initialStatuses),
        register: async () => {
          const registered = await registerSkills(context, skills);
          return () => registered.dispose();
        },
      });
      const activeSurface = skillSurface;
      disposers.push(() => activeSurface.dispose());
      skillsSync = createSkillsSync({
        fetchStatuses: fetchAccountStatuses,
        setConnected: (connected) => activeSurface.setConnected(connected),
      });
      if (pendingSkillsSync) {
        pendingSkillsSync = false;
        skillsSync.sync();
      }
      disposers.push(() => skillsSync?.dispose());
      return async () => {
        for (const dispose of disposers.reverse()) await dispose();
      };
    } catch (error) {
      for (const dispose of disposers.reverse()) await Promise.resolve(dispose()).catch(() => undefined);
      throw error;
    }
  },
});
