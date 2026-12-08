// Greenfield means no dead code: every module under `src/` is reachable from the plugin's one entry, so a file nothing
// imports is a leftover rather than something the bundle carries. This walks the import graph from `src/index.ts` and
// fails on a source file it never reaches; the sweep that removed `src/redact.ts`, `src/provider/values.ts` and
// `src/provider/paging.ts` is what this keeps from coming back.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = new URL("../../", import.meta.url).pathname;

/** Every relative specifier a source file imports or re-exports, resolved to a `.ts` path, no comment counted. */
function importedFiles(file: string, sources: ReadonlySet<string>): string[] {
  const text = readFileSync(join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
  const out: string[] = [];
  for (const match of text.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:type\s+)?(?:import|export)\s+[\s\S]*?\s+from\s+["']([^"']+)["']/g)) {
    const specifier = match[1]!;
    if (!specifier.startsWith(".")) continue;
    const base = normalize(join(dirname(file), specifier.replace(/\.js$/, "")));
    for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
      if (sources.has(candidate)) {
        out.push(candidate);
        break;
      }
    }
  }
  return out;
}

/** The source files reachable from the entry, by relative import. */
function reachableFrom(entry: string, sources: ReadonlySet<string>): Set<string> {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const next of importedFiles(file, sources)) walk(next);
  };
  walk(entry);
  return seen;
}

describe("the source tree", () => {
  test("every module under src/ is reachable from src/index.ts, so none is dead code", () => {
    expect(existsSync(join(ROOT, "src/index.ts")), "src/index.ts is missing").toBe(true);
    const sources = new Set(
      readdirSync(join(ROOT, "src"), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".ts"))
        .map((path) => relative(ROOT, join(ROOT, "src", path))),
    );
    expect(sources.size, "src/ holds no TypeScript file").toBeGreaterThan(0);
    const reached = reachableFrom("src/index.ts", sources);
    const unreachable = [...sources].filter((file) => !reached.has(file)).sort();
    expect(unreachable, "a source file is not reachable from src/index.ts").toEqual([]);
  });
});
