import { createHash } from "node:crypto";
import type { EventsOwner } from "@we-the-rebel-alliance/plugin-contract/events";
import { BigQueryError } from "../domain/errors.js";
import type { AuthPort } from "../ports.js";
import { sourceError } from "./errors.js";

const EMAIL_LABEL = /^[^\s@/?#\\]+@[^\s@/?#\\]+\.[^\s@/?#\\]+$/u;
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** Validate and normalise a provider-reported email address into a `mailto:` owner identity. */
export function mailtoOwner(raw: string | undefined): EventsOwner | undefined {
  const email = raw?.trim().toLowerCase();
  if (email === undefined || email === "" || email.length > 200 || CONTROL_CHAR.test(email) || LONE_SURROGATE.test(email) || !EMAIL_LABEL.test(email)) {
    return undefined;
  }
  const at = email.indexOf("@");
  const domain = email.slice(at + 1);
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return undefined;
  }
  return { id: `mailto:${email}`, label: email };
}

/** Build the fallback account owner when no verified email is available. */
export function fallbackOwner(account: string): EventsOwner {
  return { id: `bigquery:account:${account}`, label: `BigQuery account ${account}` };
}

/** Resolve the current account owner from `auth.identity`, falling back to `bigquery:account:<alias>`. */
export async function resolveOwner(
  auth: Pick<AuthPort, "identity">,
  account: string,
  signal: AbortSignal,
  options?: { readonly sessionID?: string },
): Promise<EventsOwner> {
  const identity = await auth.identity(account, signal, options);
  if (identity.verified === false) return fallbackOwner(account);
  return mailtoOwner(identity.email) ?? fallbackOwner(account);
}

/** Resolve only a verified `mailto:` owner id for binding plans; returns `undefined` when unavailable. */
export async function currentMailtoOwnerId(
  auth: Pick<AuthPort, "identity">,
  account: string,
  signal: AbortSignal,
  options?: { readonly sessionID?: string },
): Promise<string | undefined> {
  try {
    const identity = await auth.identity(account, signal, options);
    if (identity.verified === false) return undefined;
    return mailtoOwner(identity.email)?.id;
  } catch (error) {
    if (error instanceof BigQueryError && error.code === "CANCELLED") throw error;
    return undefined;
  }
}

/** Fail closed with `ACCOUNT_MISMATCH` if a plan recorded an owner and the currently signed-in owner differs. */
export async function assertPlanOwner(
  auth: Pick<AuthPort, "identity">,
  account: string,
  plannedOwnerId: string | undefined,
  signal: AbortSignal,
  options?: { readonly sessionID?: string },
): Promise<void> {
  if (plannedOwnerId === undefined) return;
  let current: string | undefined;
  try {
    const identity = await auth.identity(account, signal, options);
    current = identity.verified === false ? undefined : mailtoOwner(identity.email)?.id;
  } catch (error) {
    if (error instanceof BigQueryError && (error.code === "CANCELLED" || error.code === "AUTH_REQUIRED")) throw error;
    current = undefined;
  }
  if (current !== plannedOwnerId) {
    throw new BigQueryError(
      "ACCOUNT_MISMATCH",
      `The signed-in owner of account '${account}' changed since this plan was made`,
      "Plan the action again for the currently signed-in account.",
    );
  }
}

/** Short SHA-256 digest binding an events cursor to the account owner that produced it. */
export function ownerHash(ownerId: string): string {
  return createHash("sha256").update(ownerId).digest("hex").slice(0, 16);
}

/** True when a cursor owner-hash field has the expected 16 lowercase hex digit shape. */
export function isOwnerHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/u.test(value);
}

/**
 * Verify that a resumed cursor belongs to the current owner of `account`.
 * A mismatched digest is always refused. A verified `mailto:` owner also refuses legacy cursors missing `o`.
 */
export function assertCursorOwner(cursorHash: string | undefined, owner: EventsOwner, account: string): void {
  const expected = ownerHash(owner.id);
  if (cursorHash !== undefined) {
    if (cursorHash !== expected) {
      throw sourceError(
        "CURSOR_INVALID",
        `The cursor belongs to a different account owner for '${account}'.`,
        "Call events_list without a cursor to start a fresh read for the currently signed-in account.",
      );
    }
    return;
  }
  if (owner.id.startsWith("mailto:")) {
    throw sourceError(
      "CURSOR_INVALID",
      `The cursor is not bound to the current owner of '${account}'.`,
      "Call events_list without a cursor to start a fresh read for the currently signed-in account.",
    );
  }
}
