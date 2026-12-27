// Neutral and alternate-brand screen fixtures plus wrong-account, reassigned-alias, requested-versus-verified scope
// and safe-fallback checks. The host owns the connection state and branding; the plugin supplies only copy and icons.
import { readFileSync } from "node:fs";
import { connectionPage, connectionView, parsePresentation } from "@we-the-rebel-alliance/plugin-contract/presentation";
import { describe, expect, test } from "vitest";
import { manifest } from "../../src/manifest.js";

interface Target {
  readonly host: string;
  readonly subject: string;
  readonly workspace: string;
  readonly provider: string;
  readonly alias: string;
  readonly attempt: string;
}

interface ScreenCase {
  readonly id: string;
  readonly brand: { readonly name: string; readonly accent?: string } | null;
  readonly stage: "review" | "connected" | "failed" | "verifying";
  readonly requestedScopes?: readonly string[];
  readonly account?: string;
  readonly target?: Target;
  readonly observation?: { readonly target: Target; readonly state: "ready" | "needs_sign_in" | "error"; readonly grantedScopes: readonly string[] };
  readonly expect: {
    readonly stage: string;
    readonly accessCount?: number;
    readonly granted?: readonly string[];
    readonly assertNotGranted?: readonly string[];
    readonly access?: readonly string[];
    readonly accessDescriptions?: readonly string[];
    readonly brandShown?: string | null;
  };
}

const presentation = parsePresentation(JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8")), manifest);
const providerIcon = "data:image/png;base64," + readFileSync(new URL("../../assets/icon-128.png", import.meta.url)).toString("base64");
const fixture = JSON.parse(readFileSync(new URL("../../fixtures/screens/connection-cases.json", import.meta.url), "utf8")) as { readonly cases: readonly ScreenCase[] };

function inputOf(entry: ScreenCase) {
  return {
    presentation,
    providerIcon,
    stage: entry.stage,
    ...(entry.brand === null ? {} : { brand: entry.brand }),
    ...(entry.requestedScopes === undefined ? {} : { scopes: entry.requestedScopes }),
    ...(entry.account === undefined ? {} : { account: entry.account }),
    ...(entry.target === undefined ? {} : { target: entry.target }),
    ...(entry.observation === undefined ? {} : { observation: entry.observation }),
  };
}

describe("connection screens", () => {
  test("the shipped sidecar matches the manifest and describes every default requested scope", () => {
    expect(presentation.provider).toEqual({ id: "bigquery", label: "BigQuery" });
    expect(presentation.connection?.setup).toEqual({ kind: "provider_registration", audience: "admin" });
    for (const scope of [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/bigquery",
      "https://www.googleapis.com/auth/bigquery.insertdata",
      "https://www.googleapis.com/auth/cloud-platform",
    ]) {
      expect(presentation.connection?.scopeDescriptions?.[scope], scope).toBeTruthy();
    }
  });

  test("every synthetic screen fixture matches its expected stage, brand and access list", () => {
    for (const entry of fixture.cases) {
      const input = inputOf(entry);
      const view = connectionView(input);
      expect(view.stage, entry.id).toBe(entry.expect.stage);
      expect(view.provider, entry.id).toBe("BigQuery");
      expect(view.access.length, entry.id).toBe(entry.expect.accessCount ?? view.access.length);
      if (entry.expect.granted !== undefined) expect(view.access.map((item) => item.scope), entry.id).toEqual(entry.expect.granted);
      for (const notGranted of entry.expect.assertNotGranted ?? []) expect(view.access.map((item) => item.scope), entry.id).not.toContain(notGranted);
      if (entry.expect.access !== undefined) expect(view.access.map((item) => item.scope), entry.id).toEqual(entry.expect.access);
      if (entry.expect.accessDescriptions !== undefined) expect(view.access.map((item) => item.description), entry.id).toEqual(entry.expect.accessDescriptions);
      if (entry.expect.brandShown === null) {
        expect(view.title + view.body, entry.id).not.toContain("Northwind");
      }
      const html = connectionPage(input);
      if (entry.expect.brandShown === null) {
        expect(html, entry.id).not.toContain("Northwind");
        expect(html, entry.id).not.toContain("Acme Workspace");
      } else if (entry.expect.brandShown !== undefined) {
        expect(html, entry.id).toContain(entry.expect.brandShown);
      }
      expect(html, entry.id).toContain('http-equiv="Content-Security-Policy"');
      expect(html, entry.id).not.toMatch(/<form|<script/i);
    }
  });

  test("neutral and two alternate brands render separately, and brand or scope text is escaped", () => {
    const neutral = connectionPage({ presentation, providerIcon, stage: "review", scopes: ["openid"] });
    const northwind = connectionPage({ presentation, providerIcon, stage: "review", brand: { name: "Northwind Analytics", accent: "#1f6f5c" }, scopes: ["openid"] });
    const acme = connectionPage({ presentation, providerIcon, stage: "review", brand: { name: "Acme Workspace", accent: "#7a3e9d" }, scopes: ["openid"] });
    expect(neutral).not.toContain("Northwind Analytics");
    expect(neutral).not.toContain("Acme Workspace");
    expect(northwind).toContain("Northwind Analytics");
    expect(northwind).not.toContain("Acme Workspace");
    expect(acme).toContain("Acme Workspace");
    expect(acme).not.toContain("Northwind Analytics");
    expect(northwind).toContain("--accent:#1f6f5c");
    expect(acme).toContain("--accent:#7a3e9d");

    const strange = fixture.cases.find((entry) => entry.id === "unknown-scope-uses-safe-fallback")!;
    const html = connectionPage(inputOf(strange));
    expect(html).toContain("Workspace &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("https://www.googleapis.com/auth/unknown.scope");
  });

  test("a connected screen requires a matching target and shows only verified granted scopes", () => {
    const connected = fixture.cases.find((entry) => entry.id === "connected-shows-verified-scopes-only")!;
    const view = connectionView(inputOf(connected));
    expect(view.stage).toBe("connected");
    expect(view.access.map((item) => item.scope)).not.toContain("https://www.googleapis.com/auth/bigquery.insertdata");
    expect(view.access.map((item) => item.description)).toContain("Use BigQuery data and jobs, including changes allowed by your Google Cloud permissions.");
    const html = connectionPage(inputOf(connected));
    expect(html).toContain("Granted access (3)");
    expect(html).not.toContain("Requested access");
    expect(html).not.toContain("bigquery.insertdata");

    for (const id of ["wrong-account-is-not-connected", "reassigned-alias-is-not-connected"]) {
      const entry = fixture.cases.find((candidate) => candidate.id === id)!;
      const failed = inputOf(entry);
      expect(connectionView(failed).stage).toBe("failed");
      expect(connectionView(failed).access).toEqual([]);
      const page = connectionPage(failed);
      expect(page).toContain('data-stage="failed"');
      expect(page).not.toContain("Granted access");
      expect(page).not.toContain("Connected");
    }
  });

  test("a callback alone is verifying, not connected, and a missing observation cannot claim connection", () => {
    const connected = fixture.cases.find((entry) => entry.id === "connected-shows-verified-scopes-only")!;
    const noEvidence = connectionView({ presentation, providerIcon, stage: "connected" });
    expect(noEvidence.stage).toBe("verifying");
    const wrongProvider = connectionView({
      ...inputOf(connected),
      observation: { ...connected.observation!, target: { ...connected.observation!.target, provider: "other" } },
    });
    expect(wrongProvider.stage).toBe("failed");
    const notReady = connectionView({ ...inputOf(connected), observation: { ...connected.observation!, state: "needs_sign_in" } });
    expect(notReady.stage).toBe("failed");
  });
});
