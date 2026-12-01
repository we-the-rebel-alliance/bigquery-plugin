import { TOQAN_BRAND } from "@we-the-rebel-alliance/plugin-contract/accounts";
import { describe, expect, test } from "vitest";
import { authorizeGoogle } from "../../src/auth/google.js";
import { resolveRedirect } from "../../src/auth/redirect.js";

describe("sign-in page", () => {
  test("the callback answer carries the brand and no other product", async () => {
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
    expect(page).toContain(TOQAN_BRAND.name);
    expect(page.toLowerCase()).not.toContain("jelly");
    await authorization.callback.catch(() => undefined);
  });
});
