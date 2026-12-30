import {
  ACCOUNTS_ADD_SCHEMA,
  ACCOUNTS_REMOVE_SCHEMA,
  type DynamicAccountAddInput,
  type DynamicAccountAddOutput,
  type DynamicAccountRemoveInput,
  type DynamicAccountRemoveOutput,
} from "@we-the-rebel-alliance/plugin-contract/accounts";
import type { JsonSchema } from "@we-the-rebel-alliance/plugin-contract/manifest";
import { type MethodHandler, RegisterError, refusal } from "@we-the-rebel-alliance/plugin-contract/register";
import { mapped } from "../refusals.js";

export const ACCOUNTS_ADD_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    addedAt: { type: "string", minLength: 1 },
    label: { type: "string" },
    ownerId: { type: "string" },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "addedAt", "problems"],
  additionalProperties: false,
};

export const ACCOUNTS_REMOVE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    alias: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    removed: { const: true },
    problems: { type: "array", items: { type: "string" } },
  },
  required: ["alias", "name", "removed", "problems"],
  additionalProperties: false,
};

/** `accounts_add`: add a dynamic BigQuery account alias live with no restart. */
export function accountsAddHandler(add?: (input?: DynamicAccountAddInput) => Promise<DynamicAccountAddOutput>): MethodHandler {
  return {
    description: "Add a BigQuery account alias dynamically without restarting OpenCode. Inputs: optional alias (never default), profile, label and ownerId. Admin action; ask-changes asks first.",
    input: ACCOUNTS_ADD_SCHEMA,
    output: ACCOUNTS_ADD_OUTPUT,
    run: mapped(async (input) => {
      if (add === undefined) {
        throw new RegisterError(
          refusal("INPUT_INVALID", "Dynamic accounts are not enabled in this runtime.", "Configure accounts under options.accounts in opencode.json and reload."),
        );
      }
      return await add(input as DynamicAccountAddInput);
    }),
  };
}

/** `accounts_remove`: remove one dynamic BigQuery account alias without touching siblings. */
export function accountsRemoveHandler(remove?: (input: DynamicAccountRemoveInput) => Promise<DynamicAccountRemoveOutput>): MethodHandler {
  return {
    description: "Remove one dynamically added BigQuery account alias without affecting sibling accounts. Inputs: alias. Admin action; ask-changes asks first.",
    input: ACCOUNTS_REMOVE_SCHEMA,
    output: ACCOUNTS_REMOVE_OUTPUT,
    run: mapped(async (input) => {
      if (remove === undefined) {
        throw new RegisterError(
          refusal("INPUT_INVALID", "Dynamic accounts are not enabled in this runtime.", "Remove static accounts from options.accounts in opencode.json and reload."),
        );
      }
      return await remove(input as unknown as DynamicAccountRemoveInput);
    }),
  };
}
