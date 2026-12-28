import {
  CONNECTOR_TOKEN_URL_ENV,
  connectorToken,
  DEFAULT_CONNECTOR_TOKEN_SYMBOL,
  DEFAULT_RESOURCE_TOKEN_SYMBOL,
} from "@we-the-rebel-alliance/plugin-contract/credentials";
import { BigQueryError, sentence } from "../domain/errors.js";
import { type Level, scopesFor } from "../domain/levels.js";
import { idTokenIdentity } from "./id-token.js";

/**
 * Host-neutral connector-token broker client for `mode: "broker"` BigQuery accounts.
 *
 * Delegates token resolution to `@we-the-rebel-alliance/plugin-contract/credentials`'s
 * `connectorToken("bigquery", options)`, keeping Google OAuth client secrets and refresh tokens outside the VM
 * (`Symbol.for("opencode.plugin.connectorToken")` or `OPENCODE_CONNECTOR_TOKEN_URL`). Never passes standalone
 * `ctx.integration`, so broker calls refuse cleanly when the host connector bridge is absent.
 * Cached only in memory until `expiresAtMs - 30s` and never persisted to disk.
 */

export const BIGQUERY_CONNECTOR_KIND = "bigquery" as const;
export const BROKER_REFRESH_MARGIN_MS = 30_000;
export const BROKER_NOT_CONFIGURED_MESSAGE = "Your administrator has not set up BigQuery yet";
export const BROKER_RATE_LIMITED_NEXT = "Rate limit reached; wait for the limit window to reset and retry.";

const BROKER_RATE_LIMIT_PATTERNS = [
  /\b(?:answered|status|http)\s*429\b/iu,
  /\brate\s*[- ]?limit(?:ed|\s+reached|\s+exceeded)\b/iu,
  /\bhourly host token ceiling\s+(?:reached|exceeded)\b/iu,
] as const;

const BROKER_NOT_CONFIGURED_PATTERNS = [
  /\b(?:answered|status|http)\s*404\b/iu,
  /\bnot\s+configured\b/iu,
  /\bnot\s+set\s+up\b/iu,
  /\bno\s+connector\s+(?:is\s+)?configured\b/iu,
  /\bconnector\s+not\s+found\b/iu,
  /\bunknown\s+connector\b/iu,
  /\bmissing\s+connector\b/iu,
] as const;

const BROKER_MISLEADING_RATE_LIMIT_RE = /\bcould not be reached\b|\bsign in again\b/iu;

const MAX_CACHED_KEYS = 512;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function hasBridgeSymbol(): boolean {
  try {
    const store = globalThis as unknown as Record<symbol, unknown>;
    const direct = store[Symbol.for(DEFAULT_CONNECTOR_TOKEN_SYMBOL)];
    if (typeof direct === "function") return true;
    if (isRecord(direct) && (typeof direct["connectorToken"] === "function" || typeof direct["token"] === "function")) {
      return true;
    }
    const shared = store[Symbol.for(DEFAULT_RESOURCE_TOKEN_SYMBOL)];
    return isRecord(shared) && typeof shared["connectorToken"] === "function";
  } catch {
    return false;
  }
}

/** True when a host connector-token endpoint or global bridge is present for this account. */
export function hasHostBroker(
  endpoint?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const trimmedEndpoint = endpoint?.trim();
  const url = trimmedEndpoint !== undefined && trimmedEndpoint !== "" ? trimmedEndpoint : env[CONNECTOR_TOKEN_URL_ENV]?.trim();
  return (url !== undefined && url !== "") || hasBridgeSymbol();
}

/** True when a connector-token broker failure represents a rate limit or HTTP 429 response. */
export function isBrokerRateLimited(code: string, what: string): boolean {
  if (code === "RATE_LIMITED") return true;
  if (code !== "UNAVAILABLE") return false;
  return BROKER_RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(what));
}

/** True when a connector-token broker failure indicates the administrator has not configured BigQuery yet. */
export function isBrokerNotConfigured(code: string, what: string): boolean {
  if (code !== "NEEDS_SIGN_IN" && code !== "UNAVAILABLE") return false;
  return BROKER_NOT_CONFIGURED_PATTERNS.some((pattern) => pattern.test(what));
}

/** True when a `BigQueryError` carries the broker unconfigured administrator message. */
export function isBrokerNotConfiguredError(error: unknown): boolean {
  return error instanceof BigQueryError && error.code === "AUTH_REQUIRED" && error.detail === sentence(BROKER_NOT_CONFIGURED_MESSAGE);
}

/** The scopes requested from the host broker for a BigQuery account at `level`. */
export function brokerScopes(level: Level, extraScopes: readonly string[] = []): readonly string[] {
  const base = scopesFor(level);
  if (extraScopes.length === 0) return [...base];
  return [...base, ...extraScopes.filter((scope) => !base.includes(scope))];
}

function normalizeScopeKey(scopes: readonly string[]): readonly string[] {
  return [...new Set(scopes.map((entry) => entry.trim()).filter((entry) => entry !== ""))].sort();
}

function normalizeExpiryMs(
  expiresAt: number | undefined,
  expiresIn: number | undefined,
  nowMs: number,
): number | undefined {
  if (expiresAt !== undefined && Number.isFinite(expiresAt)) {
    return expiresAt > 1e12 ? expiresAt : expiresAt * 1000;
  }
  if (expiresIn !== undefined && Number.isFinite(expiresIn)) {
    return nowMs + Math.max(0, Math.floor(expiresIn)) * 1000;
  }
  return undefined;
}

export interface BrokerCredential {
  readonly accessToken: string;
  readonly grantedScopes: readonly string[];
  readonly scopesReported: boolean;
  readonly email?: string;
  readonly domain?: string;
  readonly expiresAtMs?: number;
}

interface BrokerResolveOptions {
  readonly sessionID?: string;
  readonly scopes: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly forceRefresh?: boolean;
}

function emailFromBrokerValue(value: Record<string, unknown>, nowMs: number): string | undefined {
  if (typeof value["email"] === "string" && value["email"].trim() !== "") {
    return value["email"].trim();
  }
  const rawIdToken =
    typeof value["id_token"] === "string"
      ? value["id_token"]
      : typeof value["idToken"] === "string"
        ? value["idToken"]
        : undefined;
  if (rawIdToken === undefined || rawIdToken.trim() === "") return undefined;
  const parsed = idTokenIdentity(rawIdToken, { clientId: "", now: nowMs });
  return parsed?.email;
}

/** Resolve one short-lived BigQuery credential from `plugin-contract`'s `connectorToken("bigquery", ...)`. */
export async function resolveBrokerCredential(
  alias: string,
  options: BrokerResolveOptions,
  signal?: AbortSignal,
): Promise<BrokerCredential> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const requestedScopes = [...options.scopes];
  const scope = requestedScopes.length > 0 ? requestedScopes.join(" ") : undefined;
  const sessionID = options.sessionID !== undefined && options.sessionID !== "" ? options.sessionID : undefined;

  const result = await connectorToken(BIGQUERY_CONNECTOR_KIND, {
    account: alias,
    ...(sessionID === undefined ? {} : { sessionID }),
    ...(scope === undefined ? {} : { scope }),
    scopes: requestedScopes,
    env,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.forceRefresh === true ? { forceRefresh: true } : {}),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!result.ok) {
    if (isBrokerRateLimited(result.code, result.what)) {
      const cleaned = result.what.replace(/[.\s]+$/u, "").trim();
      const what =
        cleaned === "" || BROKER_MISLEADING_RATE_LIMIT_RE.test(cleaned)
          ? `The host connector-token broker rate limit was reached for '${alias}'`
          : cleaned;
      throw new BigQueryError("RATE_LIMITED", what, BROKER_RATE_LIMITED_NEXT);
    }
    if (isBrokerNotConfigured(result.code, result.what)) {
      throw new BigQueryError(
        "AUTH_REQUIRED",
        BROKER_NOT_CONFIGURED_MESSAGE,
        "Ask your workspace administrator to configure BigQuery, then try again.",
      );
    }
    if (result.code === "NEEDS_SIGN_IN") {
      const what = result.what.replace(/[.\s]+$/u, "").trim() || `'${alias}' is not authorised in the host connector-token broker`;
      const next =
        result.next.trim() !== ""
          ? result.next
          : "Authorise BigQuery in your workspace connector settings and try again.";
      throw new BigQueryError("AUTH_REQUIRED", what, next);
    }
    if (result.code === "PERMISSION_DENIED") {
      throw new BigQueryError("PERMISSION_DENIED", result.what, result.next);
    }
    if (result.code === "INPUT_INVALID") {
      throw new BigQueryError("INPUT_INVALID", result.what, result.next);
    }
    throw new BigQueryError("UNAVAILABLE", result.what, result.next);
  }

  const nowMs = now();
  const expiresAtMs = normalizeExpiryMs(result.value.expiresAt, result.value.expiresIn, nowMs);
  const scopesReported = result.value.grantedScopes !== undefined;
  const grantedScopes = scopesReported ? [...result.value.grantedScopes!] : [...requestedScopes];
  const email = emailFromBrokerValue(result.value as unknown as Record<string, unknown>, nowMs);

  return {
    accessToken: result.value.accessToken,
    grantedScopes,
    scopesReported,
    ...(email === undefined ? {} : { email }),
    ...(result.value.domain === undefined ? {} : { domain: result.value.domain }),
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  };
}

export interface BrokerCredentialCache {
  (
    alias: string,
    callOptions: {
      readonly scopes: readonly string[];
      readonly sessionID?: string;
      readonly forceRefresh?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrokerCredential>;
  invalidate(alias: string, sessionID?: string, scopes?: readonly string[]): void;
}

function brokerAliasPrefix(alias: string): string {
  return `[${JSON.stringify(alias)},`;
}

function brokerSessionPrefix(alias: string, sessionID: string): string {
  return `[${JSON.stringify(alias)},${JSON.stringify(sessionID)},`;
}

function brokerCacheKey(alias: string, scopeKey: readonly string[], sessionID: string | undefined): string {
  return JSON.stringify([alias, sessionID ?? "", scopeKey]);
}

/** In-memory cache of short-lived broker credentials keyed injectively by `(alias, scopeList, sessionKey)`. */
export function createBrokerCredentialCache(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
} = {}): BrokerCredentialCache {
  const cache = new Map<string, BrokerCredential>();
  const invalidated = new Set<string>();
  const aliasGeneration = new Map<string, number>();
  const keyGeneration = new Map<string, number>();
  const inFlight = new Map<string, number>();
  const keyAliasRefreshedGen = new Map<string, number>();
  const now = options.now ?? Date.now;

  const markInvalidated = (key: string) => {
    invalidated.delete(key);
    invalidated.add(key);
    if (invalidated.size > MAX_CACHED_KEYS) {
      for (const oldest of invalidated) {
        if (!inFlight.has(oldest)) {
          invalidated.delete(oldest);
          if (invalidated.size <= MAX_CACHED_KEYS) break;
        }
      }
    }
  };

  const pruneCache = (ts: number) => {
    if (cache.size <= MAX_CACHED_KEYS) return;
    for (const [k, v] of cache) {
      if (v.expiresAtMs !== undefined && ts + BROKER_REFRESH_MARGIN_MS >= v.expiresAtMs) cache.delete(k);
    }
    while (cache.size > MAX_CACHED_KEYS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const resolve = async (
    alias: string,
    callOptions: {
      readonly scopes: readonly string[];
      readonly sessionID?: string;
      readonly forceRefresh?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrokerCredential> => {
    const sessionID = callOptions.sessionID !== undefined && callOptions.sessionID !== "" ? callOptions.sessionID : undefined;
    const scopeKey = normalizeScopeKey(callOptions.scopes);
    const key = brokerCacheKey(alias, scopeKey, sessionID);
    const startAliasGen = aliasGeneration.get(alias) ?? 0;
    const existingKeyGen = keyGeneration.get(key) ?? 0;
    const startKeyGen = callOptions.forceRefresh === true ? existingKeyGen + 1 : existingKeyGen;
    if (callOptions.forceRefresh === true) {
      keyGeneration.set(key, startKeyGen);
      markInvalidated(key);
    }
    const aliasInvalidatedForKey = (keyAliasRefreshedGen.get(key) ?? 0) < startAliasGen;
    const forceRefresh = callOptions.forceRefresh === true || invalidated.has(key) || aliasInvalidatedForKey;
    if (forceRefresh) {
      cache.delete(key);
    } else {
      const cached = cache.get(key);
      if (cached !== undefined && (cached.expiresAtMs === undefined || now() + BROKER_REFRESH_MARGIN_MS < cached.expiresAtMs)) {
        return cached;
      }
    }
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    try {
      const fresh = await resolveBrokerCredential(
        alias,
        {
          scopes: callOptions.scopes,
          ...(sessionID === undefined ? {} : { sessionID }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(forceRefresh ? { forceRefresh: true } : {}),
          now,
        },
        signal,
      );
      const stillCurrent =
        !signal?.aborted &&
        (aliasGeneration.get(alias) ?? 0) === startAliasGen &&
        (keyGeneration.get(key) ?? 0) === startKeyGen;
      if (stillCurrent) {
        invalidated.delete(key);
        if (startAliasGen > 0) {
          keyAliasRefreshedGen.delete(key);
          keyAliasRefreshedGen.set(key, startAliasGen);
          if (keyAliasRefreshedGen.size > MAX_CACHED_KEYS) {
            const oldest = keyAliasRefreshedGen.keys().next().value;
            if (oldest !== undefined) keyAliasRefreshedGen.delete(oldest);
          }
        }
        const ts = now();
        if (fresh.expiresAtMs !== undefined && ts + BROKER_REFRESH_MARGIN_MS < fresh.expiresAtMs) {
          cache.delete(key);
          cache.set(key, fresh);
          pruneCache(ts);
        } else {
          cache.delete(key);
        }
      }
      return fresh;
    } finally {
      const remaining = (inFlight.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        inFlight.delete(key);
        keyGeneration.delete(key);
      } else {
        inFlight.set(key, remaining);
      }
    }
  };

  return Object.assign(resolve, {
    invalidate(alias: string, sessionID?: string, scopes?: readonly string[]) {
      if (sessionID !== undefined && sessionID !== "") {
        if (scopes !== undefined) {
          const key = brokerCacheKey(alias, normalizeScopeKey(scopes), sessionID);
          if (inFlight.has(key)) keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1);
          cache.delete(key);
          markInvalidated(key);
          return;
        }
        const prefix = brokerSessionPrefix(alias, sessionID);
        const matched = new Set<string>([brokerCacheKey(alias, [], sessionID)]);
        for (const existing of cache.keys()) if (existing.startsWith(prefix)) matched.add(existing);
        for (const existing of inFlight.keys()) if (existing.startsWith(prefix)) matched.add(existing);
        for (const existing of invalidated) if (existing.startsWith(prefix)) matched.add(existing);
        for (const key of matched) {
          if (inFlight.has(key)) keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1);
          cache.delete(key);
          markInvalidated(key);
        }
        return;
      }
      aliasGeneration.set(alias, (aliasGeneration.get(alias) ?? 0) + 1);
      const prefix = brokerAliasPrefix(alias);
      for (const existing of [...cache.keys()]) {
        if (existing.startsWith(prefix)) cache.delete(existing);
      }
      for (const existing of [...invalidated]) {
        if (existing.startsWith(prefix)) invalidated.delete(existing);
      }
      for (const existing of [...keyAliasRefreshedGen.keys()]) {
        if (existing.startsWith(prefix)) keyAliasRefreshedGen.delete(existing);
      }
      for (const existing of [...keyGeneration.keys()]) {
        if (existing.startsWith(prefix) && !inFlight.has(existing)) keyGeneration.delete(existing);
      }
    },
  });
}
