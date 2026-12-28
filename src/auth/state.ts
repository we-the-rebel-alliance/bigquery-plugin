/**
 * The seam between the auth port and OpenCode's integration directory, plus the state one plugin instance shares between
 * them.
 *
 * `attachAuthHost` and `createAuthPort` are both built before `register` runs, and OpenCode owns the credential store.
 * Both sides therefore key this state by the exact `Options` object the plugin passed to them; `src/index.ts` builds
 * one object and hands it to `attachAuthHost`, `createAuthPort`, `createProvider` and the handlers. A second plugin
 * instance in one process gets its own entry, and disposing one registration does not detach another.
 *
 * The types are structural twins of the public plugin API's connection surface, so no private host package is imported.
 */
import type { BrokerCredentialCache } from "./broker.js"
import { stateDirOf } from "./keys.js"

/** OpenCode's connection info, reduced to what auth reads. */
export interface HostConnection {
  readonly id?: string
  readonly type?: string
  readonly [key: string]: unknown
}

/** OpenCode's credential value, reduced to an OAuth credential. */
export interface HostCredential {
  readonly type: string
  readonly methodID?: string
  readonly refresh?: string
  readonly access?: string
  readonly expires?: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface AuthHost {
  readonly active: (integrationID: string) => Promise<HostConnection | undefined>
  readonly resolve: (connection: HostConnection) => Promise<HostCredential | undefined>
  /** Marks the connection as needing a sign-in, so the host shows it natively; best effort. */
  readonly report?: (integrationID: string, connection: HostConnection, message: string) => Promise<void>
}

/** One access token, in memory only (design §3.2). */
export interface CachedToken {
  readonly keyId: string
  readonly token: string
  readonly expiresAt: number
  readonly scopes: readonly string[]
}

/** Verified `tokeninfo` identity for a `token` account, keyed by alias and checked against the token's SHA-256. */
export interface CachedTokenIdentity {
  readonly tokenHash: string
  readonly email: string
  readonly expiresAt: number
}

export interface AuthState {
  host?: AuthHost
  /** `$XDG_STATE_HOME/bigquery-plugin`, or a test's folder. */
  readonly stateDir: string
  /** Access tokens by alias; never written anywhere. */
  readonly tokens: Map<string, CachedToken>
  /** Verified `tokeninfo` identities by alias for `token` mode; memory only, never holds the raw token. */
  readonly tokenIdentities: Map<string, CachedTokenIdentity>
  /** Google's scope list from this process's latest refresh, by `alias|keyId` (design §3.1's second check). */
  readonly refreshed: Map<string, readonly string[]>
  /** A refresh token Google returned on a refresh, when one came back; memory only, for this process. */
  readonly rotated: Map<string, string>
  /** One in-flight refresh per `alias|keyId`, so parallel calls cannot mint two tokens. */
  readonly inflight: Map<string, Promise<CachedToken>>
  /** `DPoP-Nonce` by keyId, as Google last gave it. */
  readonly nonces: Map<string, string>
  /** Revoked interactive credential markers by alias (`keyId`, or `conn:<id>` when no sign-in record was present). */
  readonly revokedKeys: Map<string, Set<string>>
  /** Monotonic per-alias generation bumped whenever a revoke starts or records a marker. */
  readonly revokeGeneration: Map<string, number>
  /** Freshly completed (non-revoked) interactive sign-in key IDs awaiting host persistence confirmation. */
  readonly pendingSignInKeys: Map<string, Set<string>>
  /** Monotonic per-alias generation bumped whenever a new interactive sign-in completes. */
  readonly signInGeneration: Map<string, number>
  /** Sign-in generation recorded for each `alias|keyId` when `completeSignIn` issued it (persists past pending confirmation). */
  readonly keySignInGen: Map<string, number>
  /** Optional in-memory broker credential cache shared with `forgetAlias` for per-alias invalidation. */
  brokerCache?: BrokerCredentialCache
}

const states = new WeakMap<object, AuthState>()

/** The state for one plugin instance. */
export function authState(options: object, stateDir: string = stateDirOf()): AuthState {
  const found = states.get(options)
  if (found) return found
  const state: AuthState = {
    stateDir,
    tokens: new Map(),
    tokenIdentities: new Map(),
    refreshed: new Map(),
    rotated: new Map(),
    inflight: new Map(),
    nonces: new Map(),
    revokedKeys: new Map(),
    revokeGeneration: new Map(),
    pendingSignInKeys: new Map(),
    signInGeneration: new Map(),
    keySignInGen: new Map(),
  }
  states.set(options, state)
  return state
}

/** Attaches the host's credential store; returns the dispose that detaches it. */
export function attachHost(state: AuthState, host: AuthHost): () => void {
  state.host = host
  return () => {
    if (state.host === host) delete state.host
  }
}

/** The answer key for one sign-in: a re-sign-in makes a new key, so the old answer cannot decide the new level. */
export const answerKey = (alias: string, keyId: string) => `${alias}|${keyId}`

/** Forgets one alias's memory: a new sign-in, or a sign-out. */
export function forgetAlias(state: AuthState, alias: string): void {
  state.tokens.delete(alias)
  state.tokenIdentities.delete(alias)
  state.brokerCache?.invalidate(alias)
  for (const key of [...state.refreshed.keys()]) if (key.startsWith(`${alias}|`)) state.refreshed.delete(key)
  for (const key of [...state.rotated.keys()]) if (key.startsWith(`${alias}|`)) state.rotated.delete(key)
  for (const key of [...state.inflight.keys()]) if (key.startsWith(`${alias}|`)) state.inflight.delete(key)
}

/** Advance the per-alias revoke generation so in-flight refreshes cannot repopulate caches after revoke begins. */
export function bumpRevokeGeneration(state: AuthState, alias: string): number {
  const next = (state.revokeGeneration.get(alias) ?? 0) + 1
  state.revokeGeneration.set(alias, next)
  state.pendingSignInKeys.delete(alias)
  return next
}

/** Advance the per-alias sign-in generation when a new interactive sign-in completes. */
export function bumpSignInGeneration(state: AuthState, alias: string, keyId?: string): number {
  const next = (state.signInGeneration.get(alias) ?? 0) + 1
  state.signInGeneration.set(alias, next)
  if (keyId !== undefined) state.keySignInGen.set(answerKey(alias, keyId), next)
  return next
}

/** Track a freshly completed sign-in `keyId` so a slow host persistence write past the poll window can still clear `conn:<id>`. */
export function recordPendingSignInKey(state: AuthState, alias: string, keyId: string): void {
  const markers = state.revokedKeys.get(alias)
  if (markers?.has(keyId)) return
  let pending = state.pendingSignInKeys.get(alias)
  if (!pending) {
    pending = new Set()
    state.pendingSignInKeys.set(alias, pending)
  }
  pending.add(keyId)
}

/** True when `alias` currently holds any connection-level fallback revocation marker. */
export function hasConnRevocationMarker(state: AuthState, alias: string): boolean {
  const markers = state.revokedKeys.get(alias)
  if (!markers) return false
  for (const marker of markers) {
    if (marker.startsWith("conn:")) return true
  }
  return false
}

/** Record a revoked credential marker so every surface agrees until a fresh sign-in is persisted. */
export function markKeyRevoked(state: AuthState, alias: string, marker: string, options?: { readonly bumpGeneration?: boolean }): void {
  if (options?.bumpGeneration !== false) bumpRevokeGeneration(state, alias)
  let markers = state.revokedKeys.get(alias)
  if (!markers) {
    markers = new Set()
    state.revokedKeys.set(alias, markers)
  }
  markers.add(marker)
}

/** Check whether the active credential for `alias` matches a locally revoked sign-in. */
export function isCredentialRevoked(
  state: AuthState,
  alias: string,
  keyId: string | undefined,
  connectionId: string | undefined,
  options?: { readonly confirmOnPending?: boolean },
): boolean {
  const markers = state.revokedKeys.get(alias)
  if (!markers) return false
  if (keyId !== undefined && markers.has(keyId)) return true
  if (connectionId !== undefined && markers.has(`conn:${connectionId}`)) {
    if (options?.confirmOnPending === true && keyId !== undefined && state.pendingSignInKeys.get(alias)?.has(keyId)) {
      confirmPersistedKeyId(state, alias, keyId)
      return false
    }
    return true
  }
  return false
}

/**
 * Clear connection-level fallback revocation markers for `alias` once a fresh sign-in `keyId` (not itself revoked)
 * has been confirmed persisted by the host.
 */
export function confirmPersistedKeyId(state: AuthState, alias: string, keyId: string): void {
  const pending = state.pendingSignInKeys.get(alias)
  const isPending = Boolean(pending?.has(keyId))
  if (pending) {
    pending.delete(keyId)
    if (pending.size === 0) state.pendingSignInKeys.delete(alias)
  }
  if (!isPending) return
  const markers = state.revokedKeys.get(alias)
  if (!markers || markers.has(keyId)) return
  for (const marker of [...markers]) {
    if (marker.startsWith("conn:")) markers.delete(marker)
  }
  if (markers.size === 0) state.revokedKeys.delete(alias)
}

/** The OAuth credential of one integration, or undefined when there is no active connection or it is not OAuth. */
export async function activeCredential(host: AuthHost, integrationID: string): Promise<{ readonly connection: HostConnection; readonly credential: HostCredential } | undefined> {
  let connection: HostConnection | undefined
  try {
    connection = await host.active(integrationID)
  } catch {
    return undefined
  }
  if (!connection) return undefined
  let credential: HostCredential | undefined
  try {
    credential = await host.resolve(connection)
  } catch {
    return undefined
  }
  if (!credential || credential.type !== "oauth") return undefined
  return { connection, credential }
}

export async function reportNeedsSignIn(host: AuthHost, integrationID: string, connection: HostConnection, message: string): Promise<void> {
  if (!host.report) return
  try {
    await host.report(integrationID, connection, message)
  } catch {
    // Reporting is best effort; it must never change the call's result.
  }
}
