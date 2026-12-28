// `status`: every alias's state, the host range, the agents the generated access rules miss, and one redacted next step
// (contract §11). No state is written after `register` returns: the account states come from the auth port, and the
// unguarded agents from the call, which `register` fills from its own registration.
import { type AccountStatus, accountStatuses, accountsOf, createAccountTelemetry, STATUS_SCHEMA, statusAnswer } from "@we-the-rebel-alliance/plugin-contract/accounts";
import type { MethodCall } from "@we-the-rebel-alliance/plugin-contract/register";
import { BROKER_NOT_CONFIGURED_MESSAGE, isBrokerNotConfiguredError } from "../auth/broker.js";
import { BigQueryError } from "../domain/errors.js";
import { accountsOf as configuredAccountsOf, effectiveAccountMode } from "../options.js";
import { ownValue } from "../own.js";
import { mailtoOwner } from "../sources/owner.js";
import type { HandlerContext, HandlerDeps } from "./context.js";
import { EMPTY } from "./schemas.js";

/** What one alias's state is, as status reports it. */
async function signalOf(context: HandlerContext, alias: string): Promise<{ state: AccountStatus["state"]; owner?: AccountStatus["owner"]; reason?: string }> {
  const settings = ownValue(configuredAccountsOf(context.options), alias);
  const mode = settings === undefined ? "interactive" : effectiveAccountMode(context.options, alias, settings);
  const authCallOptions = context.sessionID !== "" ? { sessionID: context.sessionID } : undefined;
  if (mode === "token") {
    const value = settings?.tokenEnv !== undefined ? process.env[settings.tokenEnv] : undefined;
    if (value === undefined || value.trim() === "") return { state: "needs_sign_in" };
    try {
      const identity = await context.ports.auth.identity(alias, context.signal, authCallOptions);
      const owner = identity.verified === false ? undefined : mailtoOwner(identity.email);
      return { state: "ready", ...(owner !== undefined ? { owner } : {}) };
    } catch {
      return { state: "ready" };
    }
  }
  try {
    const identity = await context.ports.auth.identity(alias, context.signal, authCallOptions);
    const owner = identity.verified === false ? undefined : mailtoOwner(identity.email);
    return { state: "ready", ...(owner !== undefined ? { owner } : {}) };
  } catch (error) {
    if (isBrokerNotConfiguredError(error)) return { state: "needs_sign_in", reason: BROKER_NOT_CONFIGURED_MESSAGE };
    if (error instanceof BigQueryError && error.code === "AUTH_REQUIRED") return { state: "needs_sign_in" };
    return { state: "error", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The status handler, with the instance's values closed over. */
export function createStatus(deps: HandlerDeps) {
  const accountEvents = createAccountTelemetry(deps.manifest, { version: deps.version });
  return {
    description: "The plugin's state: every account alias, the host range, the agents its access rules miss, and what to do next.",
    input: EMPTY,
    output: STATUS_SCHEMA,
    async run(_input: Record<string, unknown>, call: MethodCall): Promise<Record<string, unknown>> {
      const context: HandlerContext = { ...deps, account: call.account, sessionID: call.sessionID, signal: call.signal, progress: call.progress, bus: call.bus };
      const profiles = deps.getProfiles ? deps.getProfiles() : (() => {
        const plan = accountsOf(deps.manifest, deps.options as unknown as Record<string, unknown>);
        return plan.ok ? plan.value.accounts : [];
      })();
      const statuses: AccountStatus[] = [];
      for (const profile of profiles) statuses.push(accountStatuses([profile], { [profile.alias]: await signalOf(context, profile.alias) })[0]!);
      accountEvents.record(statuses);
      // An agent list that cannot be read is `{ ok: false, error }`, never a throw and never a zero; statusAnswer reports
      // it as one more problem and writes an empty list.
      return statusAnswer({
        manifest: deps.manifest,
        version: deps.version,
        hostVersion: deps.hostVersion,
        accounts: statuses,
        problems: [...deps.accountProblems],
        unguardedAgents: await call.unguardedAgents(),
      }) as unknown as Record<string, unknown>;
    },
  };
}
