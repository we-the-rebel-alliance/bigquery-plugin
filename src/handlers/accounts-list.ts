import { accountsOf } from "@we-the-rebel-alliance/plugin-contract/accounts";
import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events";
import type { MethodCall, MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register";
import { BigQueryError } from "../domain/errors.js";
import { accountsOf as configuredAccountsOf, effectiveAccountMode } from "../options.js";
import { ownValue } from "../own.js";
import { mailtoOwner } from "../sources/owner.js";
import type { HandlerDeps } from "./context.js";
import { EMPTY } from "./schemas.js";

const ACCOUNTS_LIST_OUTPUT = {
  type: "object",
  properties: {
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          account: { type: "string", minLength: 1 },
          email: { type: "string", minLength: 1 },
          mode: { type: "string", enum: ["interactive", "token", "broker"] },
          level: { type: "string", enum: ["read", "write"] },
          active: { type: "boolean" },
        },
        required: ["account", "mode", "level", "active"],
        additionalProperties: false,
      },
    },
    trust: { type: "string", enum: [TRUST] },
  },
  required: ["accounts", "trust"],
  additionalProperties: false,
} as const;

/** `accounts_list`: every signed-in BigQuery alias with its mode, level, email (when known) and active state. */
export function accountsListHandler(deps: HandlerDeps): MethodHandler {
  return {
    description: "List every signed-in BigQuery account alias with its email, auth mode, access level and active state.",
    input: EMPTY,
    output: ACCOUNTS_LIST_OUTPUT,
    async run(_input: Readonly<Record<string, unknown>>, call: MethodCall) {
      const profiles = deps.getProfiles ? deps.getProfiles() : (() => {
        const plan = accountsOf(deps.manifest, deps.options as unknown as Record<string, unknown>);
        return plan.ok ? plan.value.accounts : [];
      })();
      const authCallOptions = call.sessionID !== "" ? { sessionID: call.sessionID } : undefined;
      const accounts: Array<Record<string, unknown>> = [];
      const configuredAccounts = configuredAccountsOf(deps.options);
      for (const profile of profiles) {
        const settings = ownValue(configuredAccounts, profile.alias);
        const mode = settings === undefined ? "interactive" : effectiveAccountMode(deps.options, profile.alias, settings);
        if (mode === "token") {
          const value = settings?.tokenEnv !== undefined ? process.env[settings.tokenEnv] : undefined;
          if (value === undefined || value.trim() === "") continue;
          const decision = await deps.ports.auth.level(profile.alias, call.signal, authCallOptions).catch(() => ({ level: "read" as const }));
          accounts.push({
            account: profile.alias,
            mode,
            level: decision.level,
            active: true,
          });
          continue;
        }
        try {
          const [identity, decision] = await Promise.all([
            deps.ports.auth.identity(profile.alias, call.signal, authCallOptions),
            deps.ports.auth.level(profile.alias, call.signal, authCallOptions),
          ]);
          const owner = identity.verified === false ? undefined : mailtoOwner(identity.email);
          accounts.push({
            account: profile.alias,
            ...(owner === undefined ? {} : { email: owner.label }),
            mode,
            level: decision.level,
            active: true,
          });
        } catch (error) {
          if (error instanceof BigQueryError && error.code === "AUTH_REQUIRED") continue;
          // Signed-out or unreachable aliases stay omitted; status reports them.
        }
      }
      return { accounts, trust: TRUST };
    },
  };
}
