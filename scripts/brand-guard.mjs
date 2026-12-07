// The repository's brand guard: no runtime file names a product of ours (principle 4.5). The organisation's check
// reads runtime files with their comments dropped; this guard reads the tracked runtime files whole, so a name in a
// comment fails too. Its own pattern is built from pieces, so the guard does not carry the names it bans.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const NAMES = ["jel" + "ly", "toq" + "an"];
const THIRD = "ru" + "ne";
// The first two names match as the organisation's guard matches them, including a name joined by an underscore. The
// third keeps its letter guard, so the ordinary word for trimming a tree is not a finding.
const BRAND = new RegExp(`(?:${NAMES.join("|")})[-\\w.+]*|(?<![A-Za-z])${THIRD}[-\\w.+]*`, "i");
const RUNTIME = /\.(?:ts|js|mjs|cjs|json|ya?ml|html|css|sql)$/;
const SKIP = /(?:^|\/)(?:dist|test|fixtures|docs|node_modules)(?:\/|$)|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb)$/;

/** Every brand name in one text, as line numbers. */
function findings(text) {
  const lines = [];
  for (const [index, line] of text.split("\n").entries()) if (BRAND.test(line)) lines.push(index + 1);
  return lines;
}

/** The tracked runtime files, each read as text. */
function runtimeFiles() {
  return execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter((path) => path !== "" && RUNTIME.test(path) && !SKIP.test(path));
}

if (process.argv.includes("--self-test")) {
  const planted = `A page that names ${["jel", "ly"].join("")} in its text.`;
  if (findings(planted).length !== 1) {
    console.error("brand-guard: the self-test did not find the planted name");
    process.exit(1);
  }
  if (findings("A page that names no product of ours.").length !== 0) {
    console.error("brand-guard: the self-test found a name in clean text");
    process.exit(1);
  }
  if (findings(`src/${["toq", "an"].join("")}/file.ts`).length !== 1) {
    console.error("brand-guard: the self-test did not find the planted name in a path");
    process.exit(1);
  }
  console.log("brand-guard: self-test ok");
  process.exit(0);
}

const found = runtimeFiles().flatMap((path) => [
  ...findings(path).map((line) => `${path}:${line} in its path`),
  ...findings(readFileSync(path, "utf8")).map((line) => `${path}:${line}`),
]);
if (found.length > 0) {
  for (const where of found) console.error(`brand-guard: ${where} names a product of ours`);
  process.exit(1);
}
console.log(`brand-guard: ok (${runtimeFiles().length} runtime files)`);
