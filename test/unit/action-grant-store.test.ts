import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { GRANT_RECEIPT_DIR, type GrantStoreFs, grantStore } from "../../src/action-grant.js";

const claims = {
  aud: "@we-the-rebel-alliance/bigquery-plugin",
  consumer: "consumer:test",
  capability: "bigquery.cancel",
  account: "work",
  scope: {},
  act: "bigquery.cancel",
  digest: `sha256:${"c".repeat(64)}`,
  manifest: `sha256:${"d".repeat(64)}`,
  iat: 1,
  exp: 2_000_000_000,
  jti: "grant_durable",
} as never;

describe("action grant receipt store", () => {
  test("consume fsyncs the receipt, its grants directory and each newly created directory parent", async () => {
    const root = nodeFs.mkdtempSync(join(tmpdir(), "bigquery-grant-durable-"));
    try {
      const stateDir = join(root, "bigquery-plugin");
      const synced: { readonly ino: number; readonly directory: boolean }[] = [];
      const wrapped: GrantStoreFs = {
        ...nodeFs,
        fsyncSync(fd) {
          const stat = nodeFs.fstatSync(fd);
          synced.push({ ino: stat.ino, directory: stat.isDirectory() });
          return nodeFs.fsyncSync(fd);
        },
      };
      await expect(grantStore(stateDir, wrapped).consume(claims)).resolves.toBe(true);
      const grants = join(stateDir, GRANT_RECEIPT_DIR);
      const receipt = join(grants, `${createHash("sha256").update("grant_durable").digest("hex")}.json`);
      expect(nodeFs.readFileSync(receipt, "utf8")).toContain('"jti":"grant_durable"');
      expect(synced.some((entry) => !entry.directory)).toBe(true);
      const directoryInos = synced.filter((entry) => entry.directory).map((entry) => entry.ino);
      expect(directoryInos).toEqual(expect.arrayContaining([nodeFs.statSync(root).ino, nodeFs.statSync(stateDir).ino, nodeFs.statSync(grants).ino]));
    } finally {
      nodeFs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("consume refuses when the platform cannot fsync the receipt directory", async () => {
    const stateDir = nodeFs.mkdtempSync(join(tmpdir(), "bigquery-grant-unsupported-"));
    try {
      const unavailable: GrantStoreFs = {
        ...nodeFs,
        fsyncSync(fd) {
          if (nodeFs.fstatSync(fd).isDirectory()) {
            const error = new Error("directory fsync is unavailable") as NodeJS.ErrnoException;
            error.code = "EINVAL";
            throw error;
          }
          return nodeFs.fsyncSync(fd);
        },
      };
      await expect(grantStore(stateDir, unavailable).consume(claims)).rejects.toMatchObject({ code: "EINVAL" });
    } finally {
      nodeFs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
