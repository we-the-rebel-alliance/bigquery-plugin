import { describe, expect, test } from "vitest";
import { findings, lexText } from "../../src/guards/lexer.js";
import { PROJECT } from "../support/google.js";
import { harness, testCall } from "../support/harness.js";

const jobRequests = (h: ReturnType<typeof harness>) =>
  h.google.requests.filter(
    (request) => request.method === "POST" && request.url.endsWith("/jobs") && (request.body as { configuration?: { dryRun?: boolean } } | undefined)?.configuration?.dryRun !== true,
  );

/** Every GoogleSQL comment, string, bytes and backquoted-name form, each paired with an AI call after it. */
const FORMS: readonly { readonly name: string; readonly sql: string; readonly expect: "effect" | "refuse" }[] = [
  // Line comments ending at CR, LF, CRLF
  { name: "dash comment ended by CR", sql: `SELECT 1 --\r, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "dash comment ended by CRLF", sql: `SELECT 1 --\r\n, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "dash comment ended by LF", sql: `SELECT 1 --\n, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "dash comment containing quote and CR", sql: `SELECT 1 -- '\r, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "dash comment containing block start and CR", sql: `SELECT 1 -- /*\r, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "hash comment ended by CR", sql: `SELECT 1 #\r, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "hash comment ended by CRLF", sql: `SELECT 1 #\r\n, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "hash comment ended by LF", sql: `SELECT 1 #\n, AI.GENERATE('x')\n FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "hash comment containing quote and CR", sql: `SELECT 1 # '\r, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "hash comment containing block start and CR", sql: `SELECT 1 # /*\r, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },

  // Block comments
  { name: "empty block comment", sql: `SELECT /**/ AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "multi-star block comment", sql: `SELECT /***/ AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "block comment with quote and CR", sql: `SELECT /* '\r */ AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "block comment with dash-dash", sql: `SELECT /* -- */ AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "unterminated block comment", sql: `SELECT 1 /* AI.GENERATE('x')`, expect: "refuse" },
  { name: "slash-star-slash unterminated comment", sql: `SELECT 1 /*/ AI.GENERATE('x')`, expect: "refuse" },

  // Single- and double-quoted strings with escapes
  { name: "single-quoted escaped quote", sql: `SELECT '\\'a', AI.GENERATE("x") AS y, 'z' FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "double-quoted escaped quote", sql: `SELECT "\\"a", AI.GENERATE('x') AS y, "z" FROM \`${PROJECT}.sales.orders\` -- "`, expect: "effect" },
  { name: "single-quoted escaped backslash", sql: `SELECT '\\\\', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "single-quoted literal LF refused", sql: `SELECT 'a\nb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "single-quoted literal CR refused", sql: `SELECT 'a\rb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "single-quoted escaped LF refused", sql: `SELECT 'a\\\nb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "single-quoted escaped CR refused", sql: `SELECT 'a\\\rb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "single-quoted escaped CRLF refused", sql: `SELECT 'a\\\r\nb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "unterminated single-quoted string", sql: `SELECT 'a\\`, expect: "refuse" },

  // Raw strings (case-insensitive)
  { name: "raw single-quoted escaped quote", sql: `SELECT r'\\'a', AI.GENERATE("x") AS y, 'z' FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "upper raw single-quoted escaped quote", sql: `SELECT R'\\'a', AI.GENERATE("x") AS y, 'z' FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "raw double-quoted escaped quote", sql: `SELECT r"\\"a", AI.GENERATE('x') AS y, "z" FROM \`${PROJECT}.sales.orders\` -- "`, expect: "effect" },
  { name: "raw single-quoted escaped backslash", sql: `SELECT r'\\\\', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "raw single-quoted backslash-backslash-quote", sql: `SELECT r'\\\\\\'a', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "raw single-quoted trailing escaped quote", sql: `SELECT r'a\\'`, expect: "refuse" },
  { name: "raw single-quoted literal CR refused", sql: `SELECT r'a\rb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "raw single-quoted escaped LF refused", sql: `SELECT r'a\\\nb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "raw single-quoted trailing backslash", sql: `SELECT r'\\`, expect: "refuse" },

  // Triple-quoted strings (plain and raw)
  { name: "triple single-quoted with escaped triple", sql: `SELECT '''a\\'''b''', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- '''`, expect: "effect" },
  { name: "triple double-quoted with escaped triple", sql: `SELECT """a\\"""b""", AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- """`, expect: "effect" },
  { name: "raw triple single-quoted with escaped triple", sql: `SELECT r'''a\\'''b''', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- '''`, expect: "effect" },
  { name: "raw triple double-quoted with escaped triple", sql: `SELECT R"""a\\"""b""", AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- """`, expect: "effect" },
  { name: "triple single-quoted with embedded CR and LF", sql: `SELECT '''a\rb\nc''', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "triple single-quoted with escaped CRLF", sql: `SELECT '''a\\\r\nb''', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "triple single-quoted with two quotes before escaped quote", sql: `SELECT '''a''\\'''' , AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "triple single-quoted ending in four quotes refused", sql: `SELECT '''a''''`, expect: "refuse" },
  { name: "raw triple single-quoted ending in escaped triple refused", sql: `SELECT r'''a\\'''`, expect: "refuse" },

  // Bytes and raw bytes literals (all prefix orders and cases)
  { name: "bytes single-quoted escaped quote", sql: `SELECT b'\\'a', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "upper bytes double-quoted escaped quote", sql: `SELECT B"\\"a", AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- "`, expect: "effect" },
  { name: "raw bytes rb single-quoted escaped quote", sql: `SELECT rb'\\'a', AI.GENERATE("x") AS y, 'z' FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "raw bytes br single-quoted escaped quote", sql: `SELECT br'\\'a', AI.GENERATE("x") AS y, 'z' FROM \`${PROJECT}.sales.orders\` -- '`, expect: "effect" },
  { name: "raw bytes RB double-quoted escaped quote", sql: `SELECT RB"\\"a", AI.GENERATE('x') AS y, "z" FROM \`${PROJECT}.sales.orders\` -- "`, expect: "effect" },
  { name: "raw bytes Br triple single-quoted escaped triple", sql: `SELECT Br'''a\\'''b''', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- '''`, expect: "effect" },
  { name: "raw bytes rB triple double-quoted escaped triple", sql: `SELECT rB"""a\\"""b""", AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\` -- """`, expect: "effect" },
  { name: "bytes single-quoted literal CR refused", sql: `SELECT b'a\rb', AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "raw bytes single-quoted trailing escaped quote", sql: `SELECT br'a\\'`, expect: "refuse" },

  // Backquoted identifiers and escapes
  { name: "backquoted hex escape refused", sql: "SELECT `\\x41I`.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted unicode escape refused", sql: "SELECT `\\u0041I`.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted escaped backtick refused", sql: "SELECT `a\\`b`, AI.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted escaped backslash refused", sql: "SELECT `a\\\\b`, AI.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted trailing backslash refused", sql: "SELECT `a\\", expect: "refuse" },
  { name: "backquoted literal LF refused", sql: "SELECT `a\nb`, AI.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted literal CR refused", sql: "SELECT `a\rb`, AI.GENERATE('x') FROM t", expect: "refuse" },
  { name: "backquoted AI name without escape caught", sql: `SELECT \`AI\`.\`GENERATE\`('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "backquoted AI.GENERATE split by block comment caught", sql: `SELECT \`AI\`/*x*/./*y*/\`GENERATE\`('x') FROM \`${PROJECT}.sales.orders\``, expect: "effect" },

  { name: "chained AI call caught", sql: `SELECT ('x').(AI.GENERATE)() FROM \`${PROJECT}.sales.orders\``, expect: "effect" },
  { name: "chained call split by comments caught", sql: `SELECT (order_id)./*a*/(--\r\`AI\`.IF)() FROM \`${PROJECT}.sales.orders\``, expect: "effect" },

  // Characters GoogleSQL omits from whitespace or forbids
  { name: "zero-width space refused", sql: `SELECT 1\u200B, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "byte order mark refused", sql: `\uFEFFSELECT AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "ogham space mark refused", sql: `SELECT 1\u1680, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "mongolian vowel separator refused", sql: `SELECT 1\u180E, AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
  { name: "bare backslash refused", sql: `SELECT 1 \\ AI.GENERATE('x') FROM \`${PROJECT}.sales.orders\``, expect: "refuse" },
];

describe("GoogleSQL lexer rules", () => {
  test.each(FORMS)("$name", async (item) => {
    const lexed = lexText(item.sql);
    const h = harness();
    if (item.expect === "effect") {
      expect(lexed.ok).toBe(true);
      if (lexed.ok) {
        const found = findings(lexed.tokens);
        expect(found.externalEffects.length).toBeGreaterThan(0);
      }
      await expect(h.handlers.query!.run({ sql: item.sql }, testCall("work"))).rejects.toMatchObject({
        refusal: { code: "INPUT_INVALID", message: expect.stringContaining("plan_write") },
      });
    } else {
      expect(lexed.ok).toBe(false);
      await expect(h.handlers.query!.run({ sql: item.sql }, testCall("work"))).rejects.toMatchObject({
        refusal: { code: "INPUT_INVALID", message: expect.stringMatching(/plan_write|plan_query/) },
      });
    }
    expect(jobRequests(h)).toHaveLength(0);
  });

  test("random mixtures of comments, strings, bytes and backquoted names never miss an AI call", () => {
    // Deterministic PRNG (mulberry32) so failures are reproducible.
    let state = 0x5f3759df;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

    const lineEnds = ["\r", "\n", "\r\n"];
    const prefixes = ["", "r", "R", "b", "B", "rb", "rB", "Rb", "RB", "br", "bR", "Br", "BR"];
    const validFragments = [
      () => `-- ${pick(["", "'", '"', "/*", "\\", "'''"])}${pick(lineEnds)}`,
      () => `# ${pick(["", "'", '"', "/*", "\\", "'''"])}${pick(lineEnds)}`,
      () => `/* ${pick(["", "'", '"', "--", "#", "\r", "\n", "*", "\\"])} */`,
      () => {
        const prefix = pick(prefixes);
        const quote = pick(["'", '"']);
        const body = pick(["", "a", `\\${quote}`, "\\\\", `\\\\\\${quote}`]);
        return `${prefix}${quote}${body}${quote}`;
      },
      () => {
        const prefix = pick(prefixes);
        const quote = pick(["'''", '"""']);
        const one = quote[0]!;
        const body = pick(["", "a", `\r`, `\n`, `\\${quote}`, `${one}${one}\\${one}`, `\\\r\n`, `\\\\`]);
        return `${prefix}${quote}${body}${quote}`;
      },
      () => pick(["`col`", "`p`.`t`"]),
    ];
    const invalidFragments = [
      () => "`\\x41`",
      () => "`a\\`b`",
      () => "`a\rb`",
      () => "/* unclosed",
      () => "/*/",
      () => "r'\\'",
      () => "r'a\rb'",
      () => "r'''a\\'''",
      () => "'a\\\nb'",
      () => "\u200B",
      () => "\uFEFF",
      () => "\\",
    ];
    const tails = [" -- '", ' -- "', " -- '''", ' -- """', " # '", ""];

    for (let trial = 0; trial < 400; trial += 1) {
      const count = 1 + Math.floor(next() * 4);
      const pieces: string[] = [];
      for (let i = 0; i < count; i += 1) pieces.push(pick(validFragments)());
      const sql = `SELECT ${pieces.join(", ")}, AI.GENERATE('x') FROM t${pick(tails)}`;
      const lexed = lexText(sql);
      if (lexed.ok) {
        expect(findings(lexed.tokens).externalEffects, `trial ${trial}: ${JSON.stringify(sql)}`).toContain("AI.GENERATE");
      }
    }

    // Any invalid fragment in the prefix must cause the lexer to refuse.
    for (let trial = 0; trial < 200; trial += 1) {
      const before = pick(validFragments)();
      const bad = pick(invalidFragments)();
      const sql = `SELECT ${before}, ${bad}, AI.GENERATE('x') FROM t`;
      const lexed = lexText(sql);
      if (lexed.ok) {
        expect(findings(lexed.tokens).externalEffects, `invalid trial ${trial}: ${JSON.stringify(sql)}`).toContain("AI.GENERATE");
      }
    }
  });

  test("line comments with CR preserve #legacySQL detection and accurate line numbers", () => {
    const legacy = lexText("#legacySQL\rSELECT 1");
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(findings(legacy.tokens).dialectHint).toBe("legacy");
      expect(legacy.tokens[1]).toMatchObject({ kind: "keyword", value: "SELECT", line: 2, column: 1 });
    }

    const crlf = lexText("-- first\r\n-- second\rSELECT 1");
    expect(crlf.ok).toBe(true);
    if (crlf.ok) {
      expect(crlf.tokens.at(-2)).toMatchObject({ kind: "keyword", value: "SELECT", line: 3, column: 1 });
    }
  });

  test("GoogleSQL Unicode spaces are accepted as whitespace while omitted characters are refused", () => {
    const allowed = lexText("SELECT\u00A01\u2003+\u30002");
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.tokens.map((t) => t.text)).toEqual(["SELECT", "1", "+", "2"]);
    }
    for (const ch of ["\u1680", "\u180E", "\u200B", "\uFEFF"]) {
      const refused = lexText(`SELECT${ch}1`);
      expect(refused.ok).toBe(false);
    }
  });
});
