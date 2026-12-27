import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { authorizationInstructions, integrationIdFor, signInScopes } from "../../src/auth/form.js";
import { authorizeGoogle } from "../../src/auth/google.js";
import { resolveRedirect } from "../../src/auth/redirect.js";
import { scopesFor } from "../../src/domain/levels.js";

describe("sign-in page", () => {
  test("the two sign-in levels explain every requested scope", () => {
    const descriptions = JSON.parse(readFileSync(new URL("../../presentation.v1.json", import.meta.url), "utf8")).connection.scopeDescriptions;
    for (const scope of [...scopesFor("read"), ...scopesFor("write")]) expect(descriptions[scope]).toBeTruthy();
  });

  test("alias changes derive each integration id and requested scopes, with extra scopes listed once", () => {
    expect(integrationIdFor("default")).toBe("bigquery");
    expect(integrationIdFor("work")).toBe("bigquery-work");
    expect(integrationIdFor("personal")).toBe("bigquery-personal");
    expect(integrationIdFor("not an alias!")).toBe("bigquery-account");
    expect(signInScopes("read")).toEqual(scopesFor("read"));
    expect(signInScopes("write", ["https://www.googleapis.com/auth/drive.readonly", scopesFor("read")[0]!])).toEqual([
      ...scopesFor("write"),
      "https://www.googleapis.com/auth/drive.readonly",
    ]);
    const instructions = authorizationInstructions("work", "write", ["https://www.googleapis.com/auth/drive.readonly"]);
    expect(instructions).toContain("for work with Read and write access");
    expect(instructions).toContain("Read and write");
    expect(instructions).toContain("https://www.googleapis.com/auth/bigquery.insertdata");
    expect(instructions).toContain("https://www.googleapis.com/auth/drive.readonly");
    expect(instructions).not.toContain("undefined");
  });

  test("the successful exchange is a receipt until the host checks the account", async () => {
    const access_token = crypto.randomUUID();
    const refresh_token = crypto.randomUUID();
    const authorization = await authorizeGoogle({
      alias: "default",
      client: { clientId: "test.apps.googleusercontent.com" },
      level: "read",
      redirect: resolveRedirect({}),
      options: {
        fetch: (async () => Response.json({ access_token, refresh_token, expires_in: 3600 })) as typeof fetch,
        timeoutMs: 5_000,
      },
    });
    const url = new URL(authorization.url);
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    callback.searchParams.set("code", "test-code");
    const answer = await fetch(callback);
    const page = await answer.text();
    expect(answer.status).toBe(200);
    expect(page).toContain("<title>Approval received · BigQuery</title>");
    expect(page).toContain('data-stage="received"');
    expect(page).toContain('src="data:image/png;base64,');
    expect(page).not.toContain(access_token);
    expect(page).not.toContain(refresh_token);
    expect(page).not.toMatch(/connected|OpenCode|test-code|<script|<form/i);
    await authorization.callback;
  });

  test("the callback answer carries no product brand", async () => {
    const authorization = await authorizeGoogle({
      alias: "default",
      client: { clientId: "test.apps.googleusercontent.com" },
      level: "read",
      redirect: resolveRedirect({}),
      options: { timeoutMs: 60_000 },
    });
    const callback = new URL(authorization.url).searchParams.get("redirect_uri")!;
    const answer = await fetch(`${callback}?state=wrong`);
    expect(answer.status).toBe(400);
    const page = await answer.text();
    expect(page).toContain('data-stage="failed"');
    expect(page).toContain("The OAuth state did not match. Start the sign-in again.");
    expect(page).not.toMatch(/OpenCode|class="brand"|<script|<form/);
    const otherProducts = new RegExp(`\\b(?:${["jel" + "ly", "toq" + "an", "ru" + "ne"].join("|")})\\b`, "i");
    expect(page).not.toMatch(otherProducts);
    await authorization.callback.catch(() => undefined);
  });
});
