/**
 * The host-signed action grant `register` verifies (contract §8): a host publishes its Ed25519 public key at
 * `metal.action-key`, or `opencode.action-key` on a host released before that name. This plugin backs the single-use
 * `jti` ledger with a durable file store under its state folder: one receipt file per grant, created with an atomic
 * exclusive create, so two processes or two concurrent calls cannot both spend the same grant and a restart still
 * remembers it. A host with no usable key gets no verifier, and every non-read method over RPC stays behind a permission
 * ask; a grant store that cannot record a receipt refuses with `GRANT_INVALID`, never allows.
 *
 * The key is public by design, and the plugin never signs. The receipt's name is a hash of the grant's `jti`; a second
 * call with the same grant is `GRANT_REPLAYED`. Each receipt file and the directory entry that names it are fsynced,
 * and a newly created receipt directory is fsynced in its parent, so a recorded grant survives a crash. A platform or
 * file system that cannot fsync a directory gets a refusal, never a claim that the receipt is durable.
 */
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { GrantClaims, GrantKeys, GrantStore } from "@we-the-rebel-alliance/plugin-contract/grant";
import type { GrantWiring } from "@we-the-rebel-alliance/plugin-contract/register";
import { stateDirOf } from "./auth/keys.js";

/** The host's published action key, under metal's name first and the earlier name on a host released before it. */
export const METAL_ACTION_KEY = Symbol.for("metal.action-key");
export const OPENCODE_ACTION_KEY = Symbol.for("opencode.action-key");

/** The folder under the plugin's state folder that holds one receipt file per spent grant. */
export const GRANT_RECEIPT_DIR = "grants";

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

/** The file operations the receipt store uses; tests can replace them to prove the durability path. */
export type GrantStoreFs = Pick<typeof import("node:fs"), "closeSync" | "fsyncSync" | "mkdirSync" | "openSync" | "statSync" | "writeSync">;

const NODE_FS: GrantStoreFs = { closeSync, fsyncSync, mkdirSync, openSync, statSync, writeSync };

/** Fsync one directory so a created entry in it is durable; a failure refuses rather than claims durability. */
function fsyncDirectory(path: string, fs: GrantStoreFs): void {
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Make every missing directory from the first existing ancestor down, fsyncing each parent after its creation. */
function ensureDirectory(path: string, fs: GrantStoreFs): void {
  const missing: string[] = [];
  let current = path;
  while (true) {
    let stat: ReturnType<GrantStoreFs["statSync"]>;
    try {
      stat = fs.statSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(current);
      if (parent === current) throw error;
      missing.unshift(current);
      current = parent;
      continue;
    }
    if (!stat.isDirectory()) throw new Error(`${current} is not a directory`);
    break;
  }
  for (const dir of missing) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    fsyncDirectory(dirname(dir), fs);
  }
}

/** The durable single-use ledger: one file per grant, created with O_CREAT|O_EXCL so only one caller can win. */
export function grantStore(stateDir: string, fs: GrantStoreFs = NODE_FS): GrantStore {
  const dir = join(stateDir, GRANT_RECEIPT_DIR);
  return {
    async consume(claims: GrantClaims): Promise<boolean> {
      ensureDirectory(dir, fs);
      const name = createHash("sha256").update(claims.jti).digest("hex");
      const path = join(dir, `${name}.json`);
      let fd: number;
      try {
        fd = fs.openSync(path, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({
            jti: claims.jti,
            act: claims.act,
            digest: claims.digest,
            exp: claims.exp,
            ...(claims.cfm === true ? { cfm: true } : {}),
          })}\n`,
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // The file's own fsync makes its bytes durable; syncing the directory makes its name durable.
      fsyncDirectory(dir, fs);
      return true;
    },
  };
}

/** The grant wiring `register` takes, or undefined when the host publishes no usable key. */
export function grantWiring(
  context: Pick<Plugin.Context, "storage">,
  audience: string,
  stateDirOrScope: string | object = stateDirOf(),
  maybeScope: object = globalThis,
): GrantWiring | undefined {
  void context;
  const stateDir = typeof stateDirOrScope === "string" ? stateDirOrScope : stateDirOf();
  const scope = typeof stateDirOrScope === "object" ? stateDirOrScope : maybeScope;
  const keys = hostGrantKeys(scope);
  if (keys === undefined) return undefined;
  return { keys, audience, store: grantStore(stateDir) };
}
