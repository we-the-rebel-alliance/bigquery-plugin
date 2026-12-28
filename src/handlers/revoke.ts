import { TRUST } from "@we-the-rebel-alliance/plugin-contract/events";
import { COMMIT_INPUT, type MethodCall, type MethodHandler, RegisterError, refusal } from "@we-the-rebel-alliance/plugin-contract/register";
import { mapped } from "../refusals.js";
import { assertPlanOwner, currentMailtoOwnerId, mailtoOwner } from "../sources/owner.js";
import type { HandlerDeps } from "./context.js";
import { EMPTY } from "./schemas.js";

const REVOKE_RESULT = {
  title: "Revoke result",
  type: "object",
  properties: {
    account: { type: "string", minLength: 1 },
    revoked: { type: "boolean" },
  },
  required: ["account", "revoked"],
  additionalProperties: false,
} as const;

const REVOKE_OUTPUT = {
  type: "object",
  properties: {
    output: REVOKE_RESULT,
    trust: { type: "string", enum: [TRUST] },
  },
  required: ["output", "trust"],
  additionalProperties: false,
} as const;

const PLAN_REVOKE_OUTPUT = {
  type: "object",
  properties: {
    method: { type: "string", enum: ["revoke"] },
    output: REVOKE_RESULT,
    changes: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 500 } },
    cost: { type: "string" },
    trust: { type: "string", enum: [TRUST] },
    ownerId: { type: "string", minLength: 1 },
  },
  required: ["method", "output", "changes", "cost", "trust"],
  additionalProperties: false,
} as const;

/** Preview revoking one BigQuery account alias locally. */
export function planRevokeHandler(deps?: HandlerDeps): MethodHandler {
  return {
    description: "Preview revoking the local BigQuery sign-in state for one account alias.",
    input: EMPTY,
    output: PLAN_REVOKE_OUTPUT,
    run: mapped(async (_input: Readonly<Record<string, unknown>>, call: MethodCall) => {
      const authCallOptions = call.sessionID !== "" ? { sessionID: call.sessionID } : undefined;
      const ownerId = deps === undefined ? undefined : await currentMailtoOwnerId(deps.ports.auth, call.account, call.signal, authCallOptions);
      return {
        method: "revoke",
        output: { account: call.account, revoked: true },
        changes: [`Revoke the local BigQuery sign-in state for account "${call.account}" only.`],
        cost: "Revoking local sign-in state is free.",
        trust: TRUST,
        ...(ownerId === undefined ? {} : { ownerId }),
      };
    }),
  };
}

/** Commit revoking one BigQuery account alias locally without affecting other aliases. */
export function revokeHandler(deps: HandlerDeps): MethodHandler {
  return {
    description: "Revoke the local BigQuery sign-in state for one account alias after preview confirmation.",
    input: COMMIT_INPUT,
    output: REVOKE_OUTPUT,
    run: mapped(async (_input: Readonly<Record<string, unknown>>, call: MethodCall) => {
      const plan = typeof call.plan === "object" && call.plan !== null && !Array.isArray(call.plan) ? (call.plan as Record<string, unknown>) : {};
      const output = typeof plan["output"] === "object" && plan["output"] !== null && !Array.isArray(plan["output"]) ? (plan["output"] as Record<string, unknown>) : {};
      if (plan["method"] !== "revoke" || output["account"] !== call.account) {
        throw new RegisterError(refusal("PLAN_INVALID", "The stored plan is not the preview plan_revoke answered", "Plan the revoke again, then commit the new planId."));
      }
      const rawOwnerId = plan["ownerId"];
      if (rawOwnerId !== undefined) {
        const parsed = typeof rawOwnerId === "string" && rawOwnerId.startsWith("mailto:") ? mailtoOwner(rawOwnerId.slice("mailto:".length)) : undefined;
        if (parsed === undefined || parsed.id !== rawOwnerId) {
          throw new RegisterError(refusal("PLAN_INVALID", "The stored plan carries an invalid owner binding.", "Plan the revoke again, then commit the new planId."));
        }
      }
      const authCallOptions = call.sessionID !== "" ? { sessionID: call.sessionID } : undefined;
      await assertPlanOwner(deps.ports.auth, call.account, rawOwnerId, call.signal, authCallOptions);
      await deps.revokeAccount?.(call.account, call.signal);
      return { output: { account: call.account, revoked: true }, trust: TRUST };
    }),
  };
}
