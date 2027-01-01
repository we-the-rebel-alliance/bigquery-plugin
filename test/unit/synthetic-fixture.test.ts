import { isTrustedSyntheticFixture, type SyntheticEffectInput, type SyntheticFetchRequest, type SyntheticProviderContext, syntheticProviderFixture } from "@we-the-rebel-alliance/plugin-contract/conformance";
import { describe, expect, test } from "vitest";
import { manifest } from "../../src/manifest.js";
import {
  ADMIN_SQL,
  BIGQUERY_FIXTURE_NOW,
  BIGQUERY_FIXTURE_REFERENCE,
  type BigQueryFixtureAttempt,
  type BigQueryFixtureState,
  bigQueryAnswerAsk,
  bigQueryFetch,
  bigquerySyntheticFixture,
  CANCEL_JOB,
  callBigQueryFetch,
  canonicalJson,
  clone,
  createBigQueryFixtureProvider,
  createBigQueryFixtureState,
  createFixture,
  DATASET,
  DELETE_SQL,
  EXPORT_SQL,
  FIELDS,
  FIXTURE_ACCOUNTS,
  FIXTURE_EXPECTED_EFFECTS,
  FIXTURE_INPUTS,
  type FixtureAlias,
  LOCATION,
  ORDER_ROWS,
  PERSONAL_EVENT_1,
  PROJECT,
  READ_JOB,
  RESTRICTED_SQL,
  SHARE_SQL,
  SINCE,
  WORK_EVENT_1,
  WORK_EVENT_2,
  WRITE_SQL,
} from "../conformance/synthetic-fixture.js";
import { effectProblems, sameJson, stateProblems } from "../support/synthetic-effects.js";

const API = "https://bigquery.googleapis.com/bigquery/v2";
const TOKEN = "https://oauth2.googleapis.com/token";

const authHeaders = (alias: FixtureAlias) => ({
  authorization: `Bearer synthetic-bigquery-${alias}`,
  accept: "application/json",
  "content-type": "application/json",
});

const formHeaders = { "content-type": "application/x-www-form-urlencoded", accept: "application/json", dpop: "synthetic-dpop-proof" };

function request(url: string, method: string, headers: Record<string, string>, body: unknown, account?: string): SyntheticFetchRequest {
  const text = typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body);
  let json: unknown;
  if (typeof body !== "string" && body !== undefined) json = clone(body);
  return { url, method, headers, body: text, json, ...(account === undefined ? {} : { account }) };
}

function jobBody(sql: string, options: { dryRun: boolean; jobId?: string; project?: string; location?: string; maxBytes?: string; extra?: Record<string, unknown> }) {
  const query: Record<string, unknown> = { query: sql, useLegacySql: false };
  if (!options.dryRun) query["maximumBytesBilled"] = options.maxBytes ?? "10737418240";
  if (!options.dryRun) query["useQueryCache"] = false;
  return {
    jobReference: {
      projectId: options.project ?? PROJECT,
      ...(options.jobId === undefined ? {} : { jobId: options.jobId }),
      ...(options.location === undefined ? {} : { location: options.location }),
    },
    configuration: {
      query,
      dryRun: options.dryRun,
      ...(options.dryRun ? {} : { jobTimeoutMs: "600000", labels: { oc_plugin: "bigquery-plugin", oc_tool: "write", oc_session: "0000000000000000" } }),
      ...(options.extra === undefined ? {} : options.extra),
    },
  };
}

interface AdapterResult {
  readonly ok: boolean;
  readonly response?: { readonly status?: number; readonly headers?: Readonly<Record<string, string>>; readonly body?: unknown };
  readonly error?: string;
  readonly state: BigQueryFixtureState;
  readonly effects: SyntheticEffectInput[];
  readonly attempts: BigQueryFixtureAttempt[];
}

const bodyOf = (response: { readonly body?: unknown } | undefined): Record<string, any> =>
  typeof response?.body === "string" ? (JSON.parse(response.body) as Record<string, any>) : ((response?.body ?? {}) as Record<string, any>);

async function callAdapter(
  requestValue: SyntheticFetchRequest,
  options: { readonly state?: BigQueryFixtureState; readonly account?: FixtureAlias } = {},
): Promise<AdapterResult> {
  const state = options.state ?? createBigQueryFixtureState();
  const effects: SyntheticEffectInput[] = [];
  const attempts: BigQueryFixtureAttempt[] = [];
  const context: SyntheticProviderContext = {
    state: state as unknown as Record<string, unknown>,
    ...(options.account === undefined ? {} : { account: options.account }),
    credentials: { work: "synthetic-bigquery-work", personal: "synthetic-bigquery-personal" },
    recordEffect(effect) {
      effects.push(clone(effect));
    },
  };
  try {
    const response = await callBigQueryFetch(requestValue, context, (attempt) => attempts.push(attempt));
    return { ok: true, response, state, effects, attempts };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), state, effects, attempts };
  }
}

function apiRequest(alias: FixtureAlias, path: string, method = "GET", body?: unknown, query = ""): SyntheticFetchRequest {
  return request(`${API}${path}${query}`, method, authHeaders(alias), body, alias);
}

async function jobInsert(alias: FixtureAlias, sql: string, dryRun: boolean, jobId?: string, state?: BigQueryFixtureState, extra?: Record<string, unknown>) {
  return await callAdapter(
    apiRequest(alias, `/projects/${PROJECT}/jobs`, "POST", jobBody(sql, { dryRun, ...(jobId === undefined ? {} : { jobId }), ...(sql === RESTRICTED_SQL ? { maxBytes: String(2 * 2 ** 20) } : {}), ...(extra === undefined ? {} : { extra }) })),
    { ...(state === undefined ? {} : { state }), account: alias },
  );
}

describe("the programmatic BigQuery syntheticProviderFixture", () => {
  test("is trusted, matches the immutable reference, covers every method input and action effect, and rejects tampered factories", async () => {
    expect(isTrustedSyntheticFixture(bigquerySyntheticFixture)).toBe(true);
    expect(bigquerySyntheticFixture.plugin).toBe("bigquery");
    expect(BIGQUERY_FIXTURE_REFERENCE.plugin).toBe("bigquery");
    expect(bigquerySyntheticFixture.accounts).toEqual(FIXTURE_ACCOUNTS);
    expect(bigquerySyntheticFixture.state).toEqual(createBigQueryFixtureState());
    expect(bigquerySyntheticFixture.inputs).toEqual(FIXTURE_INPUTS);
    expect(bigquerySyntheticFixture.expectedEffects).toEqual(FIXTURE_EXPECTED_EFFECTS);
    for (const account of bigquerySyntheticFixture.accounts) expect(account.credential).toMatch(/^synthetic-/);
    expect(bigquerySyntheticFixture.accounts.map((account) => account.alias)).toEqual(["work", "personal"]);

    // The reference rows and tables are deeply frozen and cannot be mutated by a test or an adapter.
    const assertFrozen = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return;
      expect(Object.isFrozen(value)).toBe(true);
      for (const child of Object.values(value as Record<string, unknown>)) assertFrozen(child);
    };
    assertFrozen(BIGQUERY_FIXTURE_REFERENCE);
    expect(() => {
      const probe = BIGQUERY_FIXTURE_REFERENCE.inputs as Record<string, Record<string, unknown>>;
      probe["plan_write"]!["sql"] = "tampered";
    }).toThrow();

    const previews = manifest.actions.map((action) => action.preview).sort();
    const effects = Object.keys(bigquerySyntheticFixture.expectedEffects).sort();
    expect(effects).toEqual(["admin", "cancel", "delete", "export", "run_query", "share", "write"]);
    for (const preview of previews) expect(bigquerySyntheticFixture.inputs[preview], preview).toBeDefined();
    for (const method of [
      "status",
      "accounts_list",
      "accounts_add",
      "accounts_remove",
      "probe",
      "events_list",
      "saved_read",
      "saved_list",
      "query_read",
      "datasets_read",
      "tables_read",
      "routines_read",
      "table",
      "search",
      "query",
      "profile",
      "plan_query",
      "plan_revoke",
    ]) {
      expect(bigquerySyntheticFixture.inputs[method], method).toBeDefined();
    }
    expect(bigquerySyntheticFixture.inputs["events_list"]).toEqual({ source: "jobs", since: SINCE, limit: 1 });
    expect(bigquerySyntheticFixture.inputs["plan_write"]).toEqual({ sql: WRITE_SQL });

    let captured: Record<string, unknown> | undefined;
    let calls = 0;
    const custom = createFixture((spec) => {
      captured = spec as unknown as Record<string, unknown>;
      expect(calls, "factory must not run before validation").toBe(0);
      calls += 1;
      return syntheticProviderFixture(spec);
    });
    expect(calls).toBe(1);
    expect(isTrustedSyntheticFixture(custom)).toBe(true);
    expect(captured?.["plugin"]).toBe("bigquery");
    expect(captured?.["accounts"]).toEqual(FIXTURE_ACCOUNTS);
    expect(captured?.["state"]).toEqual(createBigQueryFixtureState());
    expect(captured?.["inputs"]).toEqual(FIXTURE_INPUTS);
    expect(captured?.["expectedEffects"]).toEqual(FIXTURE_EXPECTED_EFFECTS);
    expect(captured?.["fetch"]).toBe(bigQueryFetch);
    expect(captured?.["answerAsk"]).toBe(bigQueryAnswerAsk);
    expect(Object.hasOwn(captured ?? {}, "options")).toBe(false);
    expect(Object.hasOwn(captured ?? {}, "localAccountChanges")).toBe(false);
    expect(Object.hasOwn(captured ?? {}, "status")).toBe(false);
    expect(custom.state).not.toBe(bigquerySyntheticFixture.state);
    expect(custom.state).toEqual(bigquerySyntheticFixture.state);
    expect(bigQueryAnswerAsk({ action: "bigquery.write", resources: ["work:*"], probe: "refusal" })).toBe("deny");
    expect(bigQueryAnswerAsk({ action: "bigquery.write", resources: ["work:*"], probe: "approval" })).toBe("approve");

    expect(() =>
      createFixture((spec) =>
        syntheticProviderFixture({
          ...spec,
          state: { ...spec.state, tampered: true },
        }),
      ),
    ).toThrow(/immutable reference/);
    expect(() =>
      createFixture((spec) =>
        syntheticProviderFixture({
          ...spec,
          plugin: "other",
        }),
      ),
    ).toThrow(/another plugin/);
    expect(() =>
      createFixture((spec) =>
        syntheticProviderFixture({
          ...spec,
          expectedEffects: { ...spec.expectedEffects, write: { ...spec.expectedEffects!["write"]!, operation: "tampered.op" } },
        }),
      ),
    ).toThrow(/immutable reference/);

    let withControls: Record<string, unknown> | undefined;
    const configured = createFixture(
      (spec) => {
        withControls = spec as unknown as Record<string, unknown>;
        return syntheticProviderFixture(spec);
      },
      {
        options: { savedQueries: { revenue: { sql: "SELECT 1" } } },
        localAccountChanges: { add: { alias: "fixturetemp" }, remove: { alias: "fixturetemp" } },
        status: { synthetic: true },
        uncertain: { method: "write" },
      },
    );
    expect(isTrustedSyntheticFixture(configured)).toBe(true);
    expect(withControls?.["options"]).toEqual({ savedQueries: { revenue: { sql: "SELECT 1" } } });
    expect(withControls?.["localAccountChanges"]).toEqual({ add: { alias: "fixturetemp" }, remove: { alias: "fixturetemp" } });
    expect(withControls?.["status"]).toEqual({ synthetic: true });
    expect(withControls?.["uncertain"]).toEqual({ method: "write" });
    expect(() => createFixture({ options: { access: "all" } })).toThrow(/reserved/);
    expect(() => createFixture({ options: { accounts: {} } })).toThrow(/reserved/);
    expect(() => createFixture({ options: { someToken: "real-looking" } })).toThrow(/cannot be supplied/);
    expect(() => createFixture({ unknown: true } as never)).toThrow(/unknown control/);
    expect(() => createFixture({ status: { access: "all", token: "not-synthetic" } } as never)).toThrow(/cannot be supplied/);

    const separateSpecifier: string = "../conformance/synthetic-fixture.ts?separate-instance=1";
    const separate = (await import(/* @vite-ignore */ separateSpecifier)) as typeof import("../conformance/synthetic-fixture.js");
    expect(separate.bigQueryFetch).not.toBe(bigQueryFetch);
    expect(separate.bigQueryAnswerAsk).not.toBe(bigQueryAnswerAsk);
    let secondSpec: Record<string, unknown> | undefined;
    const second = separate.createFixture((spec) => {
      secondSpec = spec as unknown as Record<string, unknown>;
      return syntheticProviderFixture(spec);
    });
    expect(isTrustedSyntheticFixture(second)).toBe(true);
    expect(secondSpec?.["fetch"]).toBe(separate.bigQueryFetch);
    expect(secondSpec?.["answerAsk"]).toBe(separate.bigQueryAnswerAsk);
    expect(secondSpec?.["expectedEffects"]).toEqual(FIXTURE_EXPECTED_EFFECTS);
    expect(second.expectedEffects).toEqual(bigquerySyntheticFixture.expectedEffects);
  });

  test("answers the token endpoint exactly and rejects wrong refresh, DPoP, headers and extra form fields", async () => {
    const good = request(TOKEN, "POST", formHeaders, "grant_type=refresh_token&refresh_token=synthetic-refresh-work&client_id=synthetic-client.apps.googleusercontent.com");
    const result = await callAdapter(good, { account: "work" });
    expect(result.ok).toBe(true);
    expect(result.response).toEqual({
      status: 200,
      headers: { "content-type": "application/json", date: new Date(BIGQUERY_FIXTURE_NOW).toUTCString() },
      body: JSON.stringify({
        access_token: "synthetic-bigquery-work",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/bigquery https://www.googleapis.com/auth/bigquery.insertdata",
      }),
    });
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({ ok: true, applied: false, alias: "work", contextAccount: "work", url: TOKEN, method: "POST" });
    expect(result.effects).toEqual([]);
    expect(result.state).toEqual(createBigQueryFixtureState());

    const badToken = request(TOKEN, "POST", formHeaders, "grant_type=refresh_token&refresh_token=synthetic-refresh-personal&client_id=c", "work");
    const wrong = await callAdapter(badToken, { account: "work" });
    expect(wrong.ok).toBe(false);
    expect(wrong.attempts).toEqual([expect.objectContaining({ ok: false, applied: false })]);
    expect(wrong.effects).toEqual([]);
    expect(wrong.state).toEqual(createBigQueryFixtureState());

    for (const [label, value] of [
      ["missing dpop", request(TOKEN, "POST", { ...formHeaders, dpop: "" }, "grant_type=refresh_token&refresh_token=synthetic-refresh-work&client_id=c")],
      ["extra form", request(TOKEN, "POST", formHeaders, "grant_type=refresh_token&refresh_token=synthetic-refresh-work&client_id=c&extra=1")],
      ["wrong grant", request(TOKEN, "POST", formHeaders, "grant_type=authorization_code&refresh_token=synthetic-refresh-work&client_id=c")],
      ["foreign host", request("https://example.test/token", "POST", formHeaders, "grant_type=refresh_token&refresh_token=synthetic-refresh-work&client_id=c")],
    ] as const) {
      const attempt = await callAdapter(value, { account: "work" });
      expect(attempt.ok, label).toBe(false);
      expect(attempt.attempts, label).toHaveLength(1);
      expect(attempt.attempts[0], label).toMatchObject({ ok: false, applied: false });
      expect(attempt.effects, label).toEqual([]);
      expect(attempt.state, label).toEqual(createBigQueryFixtureState());
    }
  });

  test("drives every provider mutation with exact effects, complete state transitions and sibling isolation", async () => {
    const cases: readonly {
      readonly key: string;
      readonly sql: string;
      readonly run: (state: BigQueryFixtureState, index: number) => Promise<AdapterResult>;
      readonly check: (response: { readonly status?: number; readonly body?: unknown }) => void;
    }[] = [
      {
        key: "write",
        sql: WRITE_SQL,
        run: (state, index) => jobInsert("work", WRITE_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state),
        check: (response) => {
          const body = bodyOf(response);
          expect(response.status).toBe(200);
          expect(body["status"]).toEqual({ state: "DONE" });
          expect(body["statistics"]["query"]).toMatchObject({ statementType: "CREATE_TABLE", ddlOperationPerformed: "CREATE", totalBytesProcessed: "0", totalBytesBilled: "1048576" });
          expect(body["jobReference"]["jobId"]).toBe("oc_00000000-0000-4000-8000-000000000001");
        },
      },
      {
        key: "export",
        sql: EXPORT_SQL,
        run: (state, index) => jobInsert("work", EXPORT_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state),
        check: (response) => {
          const body = bodyOf(response);
          expect(body["statistics"]["query"]["statementType"]).toBe("EXPORT_DATA");
          expect(body["statistics"]["query"]["totalBytesBilled"]).toBe("1048576");
        },
      },
      {
        key: "share",
        sql: SHARE_SQL,
        run: (state, index) => jobInsert("work", SHARE_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state),
        check: (response) => {
          const body = bodyOf(response);
          expect(body["statistics"]["query"]["statementType"]).toBe("GRANT_ON_TABLE");
          expect(body["statistics"]["query"]["totalBytesBilled"]).toBe("1048576");
        },
      },
      {
        key: "delete",
        sql: DELETE_SQL,
        run: (state, index) => jobInsert("work", DELETE_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state),
        check: (response) => {
          const body = bodyOf(response);
          expect(body["statistics"]["query"]).toMatchObject({ statementType: "DELETE", numDmlAffectedRows: "1", totalBytesBilled: "1048576" });
        },
      },
      {
        key: "admin",
        sql: ADMIN_SQL,
        run: (state, index) => jobInsert("work", ADMIN_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state),
        check: (response) => {
          const body = bodyOf(response);
          expect(body["statistics"]["query"]["statementType"]).toBe("CREATE_RESERVATION");
          expect(body["statistics"]["query"]["totalBytesBilled"]).toBe("0");
        },
      },
      {
        key: "cancel",
        sql: "cancel",
        run: async (state) => {
          const read = await callAdapter(apiRequest("work", `/projects/${PROJECT}/jobs/${CANCEL_JOB}`, "GET", undefined, `?location=${LOCATION}`), { state, account: "work" });
          expect(read.ok).toBe(true);
          expect(bodyOf(read.response)["status"]).toEqual({ state: "RUNNING" });
          return await callAdapter(apiRequest("work", `/projects/${PROJECT}/jobs/${CANCEL_JOB}/cancel`, "POST", undefined, `?location=${LOCATION}`), { state, account: "work" });
        },
        check: (response) => {
          const body = bodyOf(response);
          expect(response.status).toBe(200);
          expect(body["kind"]).toBe("bigquery#jobCancelResponse");
          expect(body["job"]["status"]).toEqual({ state: "DONE" });
        },
      },
      {
        key: "run_query",
        sql: RESTRICTED_SQL,
        run: async (state, index) => {
          const dry = await jobInsert("work", RESTRICTED_SQL, true, undefined, state);
          expect(dry.ok).toBe(true);
          expect(dry.effects).toEqual([]);
          expect(dry.state).toEqual(createBigQueryFixtureState());
          return await jobInsert("work", RESTRICTED_SQL, false, `oc_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, state);
        },
        check: (response) => {
          const body = bodyOf(response);
          expect(body["statistics"]["query"]["statementType"]).toBe("SELECT");
          expect(body["statistics"]["query"]["referencedTables"]).toEqual([{ projectId: PROJECT, datasetId: DATASET, tableId: "restricted_orders" }]);
        },
      },
    ];
    for (const [index, entry] of cases.entries()) {
      const state = createBigQueryFixtureState();
      const before = clone(state);
      const result = await entry.run(state, index + 1);
      expect(result.ok, `${entry.key}: ${result.error ?? ""}`).toBe(true);
      const expected = FIXTURE_EXPECTED_EFFECTS[entry.key];
      expect(expected, entry.key).toBeDefined();
      expect(result.effects, entry.key).toHaveLength(1);
      expect(effectProblems(result.effects, before, result.state, expected), entry.key).toEqual([]);
      expect(stateProblems(before, result.state, expected), entry.key).toEqual([]);
      expect(result.state.accounts.personal, `${entry.key} personal state`).toEqual(before.accounts.personal);
      entry.check(result.response ?? {});
      expect(result.attempts.every((attempt) => attempt.ok), `${entry.key} attempts`).toBe(true);
    }
  });

  test("records full ordered attempts before validation for refused attempts before success and after an applied write", async () => {
    const state = createBigQueryFixtureState();
    const before = clone(state);
    const good = apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", jobBody(WRITE_SQL, { dryRun: false, jobId: "oc_00000000-0000-4000-8000-000000000001" }));

    // A refused attempt before the success: unknown extra body field, recorded with all fields and no effect.
    const badBody = jobBody(WRITE_SQL, { dryRun: false, jobId: "oc_00000000-0000-4000-8000-000000000001", extra: { __undeclared_argument: "sentinel" } });
    const refusedBefore = await callAdapter(apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", badBody), { state, account: "work" });
    expect(refusedBefore.ok).toBe(false);
    expect(refusedBefore.attempts).toHaveLength(1);
    expect(refusedBefore.attempts[0]).toMatchObject({
      ok: false,
      applied: false,
      alias: "work",
      contextAccount: "work",
      url: `${API}/projects/${PROJECT}/jobs`,
      method: "POST",
      json: badBody,
    });
    expect(refusedBefore.attempts[0]?.body).toBe(JSON.stringify(badBody));
    expect(refusedBefore.effects).toEqual([]);
    expect(refusedBefore.state).toEqual(before);

    const success = await callAdapter(good, { state, account: "work" });
    expect(success.ok, success.error).toBe(true);
    expect(success.attempts).toHaveLength(1);
    expect(success.attempts[0]).toMatchObject({ ok: true, applied: true, alias: "work", contextAccount: "work", json: good.json });
    expect(success.attempts[0]?.effect).toEqual(success.effects[0]);
    expect(success.effects).toHaveLength(1);
    const after = clone(state);
    const effectsAfter = clone(success.effects);

    // A refused attempt after the applied write leaves the complete state, effects and earlier trace intact.
    const badAfter = apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", jobBody(DELETE_SQL, { dryRun: false, jobId: "oc_00000000-0000-4000-8000-000000000002", extra: { __extra: null } }));
    const refusedAfter = await callAdapter(badAfter, { state, account: "work" });
    expect(refusedAfter.ok).toBe(false);
    expect(refusedAfter.attempts).toHaveLength(1);
    expect(refusedAfter.attempts[0]).toMatchObject({ ok: false, applied: false, json: badAfter.json });
    expect(refusedAfter.attempts[0]?.json).toHaveProperty("configuration.__extra", null);
    expect(refusedAfter.effects).toEqual([]);
    expect(refusedAfter.state).toEqual(after);
    expect(success.effects).toEqual(effectsAfter);
    expect(refusedAfter.attempts[0]?.seq).toBeGreaterThan(success.attempts[0]?.seq ?? 0);

    // A combined trace across all three boundary calls shows the ordered refused/success/refused sequence.
    const sequenceState = createBigQueryFixtureState();
    const sequenceEffects: SyntheticEffectInput[] = [];
    const sequenceAttempts: BigQueryFixtureAttempt[] = [];
    const context: SyntheticProviderContext = {
      state: sequenceState as unknown as Record<string, unknown>,
      account: "work",
      credentials: {},
      recordEffect(effect) {
        sequenceEffects.push(clone(effect));
      },
    };
    for (const bad of [badBody, undefined, badAfter]) {
      if (bad === undefined) await callBigQueryFetch(good, context, (attempt) => sequenceAttempts.push(attempt));
      else await callBigQueryFetch(apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", bad), context, (attempt) => sequenceAttempts.push(attempt)).catch(() => undefined);
    }
    expect(sequenceAttempts.map((attempt) => [attempt.ok, attempt.applied])).toEqual([
      [false, false],
      [true, true],
      [false, false],
    ]);
    expect(sequenceEffects).toHaveLength(1);
    expect(sequenceState.accounts.work.tables).toHaveProperty(`${PROJECT}.${DATASET}.orders_copy`);
    expect(sequenceState.accounts.personal).toEqual(createBigQueryFixtureState().accounts.personal);
  });

  test("rejects wrong aliases, foreign servers, unknown query arguments, malformed payloads and explicit nulls before dispatch", async () => {
    const state = createBigQueryFixtureState();
    const before = clone(state);
    const badRequests: readonly [string, SyntheticFetchRequest, FixtureAlias][] = [
      ["wrong authorization alias", apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", jobBody(WRITE_SQL, { dryRun: true })), "personal"],
      ["foreign server", request("https://example.test/bigquery/v2/projects/alpha-analytics/jobs", "POST", authHeaders("work"), jobBody(WRITE_SQL, { dryRun: true }), "work"), "work"],
      ["unknown query argument", apiRequest("work", `/projects/${PROJECT}/datasets`, "GET", undefined, "?unknown=1"), "work"],
      ["unknown header", request(`${API}/projects/${PROJECT}/datasets`, "GET", { ...authHeaders("work"), "x-extra": "1" }, undefined, "work"), "work"],
      ["legacy SQL true", apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", { ...jobBody(WRITE_SQL, { dryRun: true }), configuration: { ...jobBody(WRITE_SQL, { dryRun: true }).configuration, query: { query: WRITE_SQL, useLegacySql: true } } }), "work"],
      ["explicit null useQueryCache", apiRequest("work", `/projects/${PROJECT}/jobs`, "POST", { ...jobBody(WRITE_SQL, { dryRun: true }), configuration: { ...jobBody(WRITE_SQL, { dryRun: true }).configuration, query: { query: WRITE_SQL, useLegacySql: false, useQueryCache: null } } }), "work"],
      ["malformed JSON body", request(`${API}/projects/${PROJECT}/jobs`, "POST", authHeaders("work"), "{not-json", "work"), "work"],
      ["missing body", request(`${API}/projects/${PROJECT}/jobs`, "POST", authHeaders("work"), undefined, "work"), "work"],
      ["wrong scope project", apiRequest("work", `/projects/alpha-analytics/jobs`, "POST", jobBody(WRITE_SQL, { dryRun: true, project: "other-project" })), "work"],
      ["unknown method route", apiRequest("work", `/projects/${PROJECT}/nonsense`, "GET"), "work"],
    ];
    for (const [label, value, contextAccount] of badRequests) {
      const result = await callAdapter(value, { state, account: contextAccount });
      expect(result.ok, label).toBe(false);
      expect(result.attempts, label).toHaveLength(1);
      expect(result.attempts[0], label).toMatchObject({ ok: false, applied: false, contextAccount });
      expect(result.attempts[0]?.error, label).toBeTruthy();
      expect(result.effects, label).toEqual([]);
      expect(result.state, label).toEqual(before);
    }
    const wrongAccount = await callAdapter(apiRequest("personal", `/projects/${PROJECT}/jobs`, "POST", jobBody(WRITE_SQL, { dryRun: true })), { state, account: "work" });
    expect(wrongAccount.ok).toBe(false);
    expect(wrongAccount.state).toEqual(before);
  });

  test("answers complete transport responses and preserves the jobs.list time filter", async () => {
    const state = createBigQueryFixtureState();
    const dry = await jobInsert("work", WRITE_SQL, true, undefined, state);
    expect(dry.ok).toBe(true);
    expect(dry.response).toEqual({
      status: 200,
      headers: { "content-type": "application/json", date: new Date(BIGQUERY_FIXTURE_NOW).toUTCString() },
      body: JSON.stringify({
        kind: "bigquery#job",
        jobReference: { projectId: PROJECT, jobId: "job_dry", location: LOCATION },
        statistics: {
          query: {
            statementType: "CREATE_TABLE",
            totalBytesProcessed: "0",
            totalBytesProcessedAccuracy: "PRECISE",
            ddlOperationPerformed: "CREATE",
            ddlTargetTable: { projectId: PROJECT, datasetId: DATASET, tableId: "orders_copy" },
          },
        },
      }),
    });
    expect(dry.effects).toEqual([]);
    expect(dry.state).toEqual(state);

    const tables = await callAdapter(apiRequest("work", `/projects/${PROJECT}/datasets/${DATASET}/tables`), { state, account: "work" });
    expect(tables.response).toEqual({
      status: 200,
      headers: { "content-type": "application/json", date: new Date(BIGQUERY_FIXTURE_NOW).toUTCString() },
      body: JSON.stringify({
        tables: [
          { kind: "bigquery#table", tableReference: { projectId: PROJECT, datasetId: DATASET, tableId: "orders" }, type: "TABLE", location: LOCATION },
          { kind: "bigquery#table", tableReference: { projectId: PROJECT, datasetId: DATASET, tableId: "restricted_orders" }, type: "TABLE", location: LOCATION },
        ],
        totalItems: 2,
      }),
    });
    expect(tables.attempts[0]?.url).toBe(`${API}/projects/${PROJECT}/datasets/${DATASET}/tables`);

    const min = BIGQUERY_FIXTURE_NOW - 2_000_000;
    const max = BIGQUERY_FIXTURE_NOW - 1_000_000;
    const list = await callAdapter(
      apiRequest("work", `/projects/${PROJECT}/jobs`, "GET", undefined, `?allUsers=false&projection=FULL&maxResults=100&stateFilter=DONE&minCreationTime=${min}&maxCreationTime=${max}`),
      { state, account: "work" },
    );
    expect(list.ok).toBe(true);
    const listed = bodyOf(list.response) as { jobs: { jobReference: { jobId: string } }[]; totalItems: number };
    expect(listed.jobs.map((item) => item.jobReference.jobId)).toEqual([WORK_EVENT_2]);
    expect(listed.totalItems).toBe(1);
    expect(list.attempts[0]?.url).toContain(`minCreationTime=${min}`);
    expect(list.attempts[0]?.url).toContain(`maxCreationTime=${max}`);
    expect(list.attempts[0]?.url).toContain("stateFilter=DONE");
    expect(list.effects).toEqual([]);

    // Both event jobs and the seeded readable job are inside the unfiltered walk; personal jobs are separate.
    const full = await callAdapter(apiRequest("work", `/projects/${PROJECT}/jobs`, "GET", undefined, "?allUsers=false&projection=FULL&maxResults=100&stateFilter=DONE"), { state, account: "work" });
    const fullIds = (bodyOf(full.response) as { jobs: { jobReference: { jobId: string } }[] }).jobs.map((item) => item.jobReference.jobId);
    expect(fullIds).toEqual([READ_JOB, WORK_EVENT_2, WORK_EVENT_1]);
    const personal = await callAdapter(apiRequest("personal", `/projects/${PROJECT}/jobs`, "GET", undefined, "?allUsers=false&projection=FULL&maxResults=100&stateFilter=DONE"), { state, account: "personal" });
    const personalIds = (bodyOf(personal.response) as { jobs: { jobReference: { jobId: string } }[] }).jobs.map((item) => item.jobReference.jobId);
    expect(personalIds).toEqual([READ_JOB, PERSONAL_EVENT_1]);
    expect(new Set([...fullIds, ...personalIds]).size).toBe(4);

    const queryResults = await callAdapter(apiRequest("work", `/projects/${PROJECT}/queries/${READ_JOB}`, "GET", undefined, "?timeoutMs=0&maxResults=100&location=US&formatOptions.useInt64Timestamp=true"), { state, account: "work" });
    expect(queryResults.response?.body).toEqual(
      JSON.stringify({
        kind: "bigquery#getQueryResultsResponse",
        jobReference: { projectId: PROJECT, jobId: READ_JOB, location: LOCATION },
        jobComplete: true,
        schema: { fields: FIELDS },
        totalRows: String(ORDER_ROWS.length),
        rows: ORDER_ROWS,
      }),
    );
  });

  test("the provider wrapper separates attempts from effects, routes both aliases and resets cleanly", async () => {
    const provider = createBigQueryFixtureProvider();
    const token = await provider.fetch(TOKEN, {
      method: "POST",
      headers: formHeaders,
      body: "grant_type=refresh_token&refresh_token=synthetic-refresh-personal&client_id=synthetic-client.apps.googleusercontent.com",
    });
    expect(token.status).toBe(200);
    expect(await token.json()).toMatchObject({ access_token: "synthetic-bigquery-personal" });
    const response = await provider.fetch(`${API}/projects/${PROJECT}/jobs`, {
      method: "POST",
      headers: authHeaders("personal"),
      body: JSON.stringify(jobBody(WRITE_SQL, { dryRun: false, jobId: "oc_00000000-0000-4000-8000-000000000009" })),
    });
    expect(response.status).toBe(200);
    expect((await response.json()) as Record<string, any>).toMatchObject({ jobReference: { jobId: "oc_00000000-0000-4000-8000-000000000009" } });
    expect(provider.attempts.map((attempt) => [attempt.url.startsWith(TOKEN), attempt.ok, attempt.applied])).toEqual([
      [true, true, false],
      [false, true, true],
    ]);
    expect(provider.effects).toHaveLength(1);
    expect(provider.effects[0]).toMatchObject({ operation: "bigquery.jobs.insert.CREATE_TABLE", account: "personal", target: `${PROJECT}.${DATASET}.orders_copy` });
    expect(provider.state.accounts.personal.tables).toHaveProperty(`${PROJECT}.${DATASET}.orders_copy`);
    expect(provider.state.accounts.work.tables).not.toHaveProperty(`${PROJECT}.${DATASET}.orders_copy`);
    await expect(provider.fetch(`${API}/projects/${PROJECT}/datasets`, { method: "GET", headers: { ...authHeaders("personal"), "x-extra": "1" } })).rejects.toThrow(/invalid synthetic/);
    expect(provider.attempts).toHaveLength(3);
    expect(provider.attempts[2]).toMatchObject({ ok: false, applied: false });
    expect(provider.effects).toHaveLength(1);
    provider.reset();
    expect(provider.attempts).toEqual([]);
    expect(provider.effects).toEqual([]);
    expect(provider.state).toEqual(createBigQueryFixtureState());
  });
});
