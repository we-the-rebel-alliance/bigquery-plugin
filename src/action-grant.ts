/**
 * The host-signed action grant `register` verifies (contract §8): a host publishes its Ed25519 public key at
 * `metal.action-key`, or `opencode.action-key` on a host released before that name, and this plugin keeps each grant's
 * single-use `jti` receipt in OpenCode's durable storage. A host with no usable key, or no usable storage, gets no
 * verifier: the plugin still starts, and every non-read method over RPC stays behind a permission ask.
 *
 * The key is public by design, and the plugin never signs. The receipt's key is the grant's `jti`; a second call with
 * the same grant is `GRANT_REPLAYED`.
 */
import { createPublicKey, type KeyObject } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { GrantClaims, GrantKeys, GrantStore } from "@we-the-rebel-alliance/plugin-contract/grant";
import type { GrantWiring } from "@we-the-rebel-alliance/plugin-contract/register";

/** The host's published action key, under metal's name first and the earlier name on a host released before it. */
export const METAL_ACTION_KEY = Symbol.for("metal.action-key");
export const OPENCODE_ACTION_KEY = Symbol.for("opencode.action-key");

/** The storage prefix for one grant's receipt. */
export const GRANT_RECEIPT_PREFIX = "bigquery.grant.jti:";

const KID = /^[A-Za-z0-9._:-]{1,64}$/;
const PRIVATE_PEM = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
type Plain = Record<string, unknown>;
const plain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);

/** The public key as a host publishes it: an Ed25519 JWK, a PEM public key, or a public `KeyObject`. */
function publicKeyOf(value: unknown): KeyObject | undefined {
  if (typeof value === "object" && value !== null && !(value instanceof Uint8Array)) {
    const held = value as { type?: unknown; asymmetricKeyType?: unknown; export?: unknown; kty?: unknown; crv?: unknown; x?: unknown; d?: unknown };
    if (held.type === "public" && held.asymmetricKeyType === "ed25519" && typeof held.export === "function") return value as KeyObject;
    if (held.kty === "OKP" && held.crv === "Ed25519" && typeof held.x === "string" && held.x !== "" && held["d"] === undefined) {
      try {
        const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: held.x }, format: "jwk" });
        return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : undefined;
      } catch {
        return undefined;
      }
    }
  }
  if (typeof value === "string" && !PRIVATE_PEM.test(value)) {
    try {
      const key = createPublicKey(value);
      return key.type === "public" && key.asymmetricKeyType === "ed25519" ? key : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The published entry as the verifier's keys, or undefined when it is not a usable public key. */
function keysOf(value: unknown): GrantKeys | undefined {
  if (!plain(value) || typeof value["kid"] !== "string" || !KID.test(value["kid"])) return undefined;
  const key = publicKeyOf(value["jwk"] ?? value["publicKey"]);
  if (key === undefined) return undefined;
  const revoked = Array.isArray(value["revoked"]) && value["revoked"].every((id): id is string => typeof id === "string") ? [...value["revoked"]] : undefined;
  return { keys: { [value["kid"]]: key }, ...(revoked === undefined ? {} : { revoked }) };
}

/** The host's published key, read at registration time, or undefined when there is none. */
export function hostGrantKeys(scope: object = globalThis): GrantKeys | undefined {
  const globals = scope as Record<PropertyKey, unknown>;
  return keysOf(globals[METAL_ACTION_KEY] ?? globals[OPENCODE_ACTION_KEY]);
}

/** The durable single-use ledger over OpenCode's storage. A failing store makes the verifier refuse, never allow. */
export function grantStore(context: Pick<Plugin.Context, "storage">): GrantStore {
  const inFlight = new Set<string>();
  return {
    async consume(claims: GrantClaims): Promise<boolean> {
      const key = `${GRANT_RECEIPT_PREFIX}${claims.jti}`;
      if (inFlight.has(key)) return false;
      inFlight.add(key);
      try {
        if ((await context.storage.get(key)) !== undefined) return false;
        await context.storage.set(key, { exp: claims.exp, act: claims.act });
        return true;
      } finally {
        inFlight.delete(key);
      }
    },
  };
}

/** The grant wiring `register` takes, or undefined when the host publishes no usable key or has no usable storage. */
export function grantWiring(context: Pick<Plugin.Context, "storage">, audience: string, scope: object = globalThis): GrantWiring | undefined {
  const keys = hostGrantKeys(scope);
  if (keys === undefined) return undefined;
  if (typeof context.storage?.get !== "function" || typeof context.storage?.set !== "function") return undefined;
  return { keys, audience, store: grantStore(context) };
}
