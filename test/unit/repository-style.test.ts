// how-we-work/repository-style.md, as this repository keeps it: the README's sections, the MkDocs site with a page in
// each of its four sections, the docs job the required `ci` check needs, the Pages deploy held to the default branch,
// and a Release whose SHA256SUMS a person can check in the folder they download. A later edit that drops one fails here
// rather than in the organisation's check.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

const REPO = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, REPO), "utf8");

const SECTIONS = ["What it does", "Contract", "Highlights", "30-second start", "Documentation", "Development", "Release", "Licence"];
const CONTRACT = ["For", "Not for", "Publishes", "Consumes", "Run by"];
const NAV = ["Getting started:", "Guides:", "Reference:", "Development:"];

/** The five labelled lines of a `## Contract` section, in the standard's order, with their text. */
function contract(text: string): { label: string; text: string }[] {
  const section = text.match(/^#{1,6}\s+Contract\s*$([\s\S]*?)(?=^#{1,6}\s|\Z)/m);
  if (section === null) return [];
  return CONTRACT.map((label) => {
    const line = section[1]!.match(new RegExp(`^\\s*[-*]\\s+\\*\\*${label}:\\*\\*(.*)$`, "m"));
    return { label, text: line?.[1]?.trim() ?? "" };
  });
}

interface Step {
  readonly run?: unknown;
}
interface Job {
  readonly steps?: readonly Step[];
}
interface Workflow {
  readonly jobs?: Readonly<Record<string, Job>>;
}

const workflow = (path: string): Workflow => parse(read(path), { logLevel: "error" }) as Workflow;

/** The `run` scripts of a workflow's steps, in order across its jobs. */
function stepScripts(path: string): string[] {
  return Object.values(workflow(path).jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).map((step) => (typeof step.run === "string" ? step.run : "")),
  );
}

/** The first step script and trimmed line that match the pattern, with the script's place in the workflow. */
function findLine(path: string, pattern: RegExp): { readonly at: number; readonly line: string } | undefined {
  const scripts = stepScripts(path);
  for (const [at, script] of scripts.entries()) {
    for (const line of script.split("\n")) {
      if (pattern.test(line.trim())) return { at, line: line.trim() };
    }
  }
  return undefined;
}

/** `findLine`, or a failure naming what the workflow misses. */
function findLineOrFail(path: string, pattern: RegExp, missing: string): { readonly at: number; readonly line: string } {
  const found = findLine(path, pattern);
  if (found === undefined) throw new Error(missing);
  return found;
}

const RELEASE = ".github/workflows/release.yml";

describe("repository style", () => {
  test("the README carries the standard's sections, in order", () => {
    const prose = read("README.md")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/`[^`\n]*`/g, "");
    const heads = [...prose.matchAll(/^##\s+(.+)$/gm)].map((match) => match[1]!.trim().toLowerCase());
    const found = heads
      .map((head) => SECTIONS.find((section) => head.startsWith(section.toLowerCase())))
      .filter((section): section is string => section !== undefined);
    expect(found).toEqual(SECTIONS);
  });

  test("the README and the docs page carry the contract's five lines, in order", () => {
    const readme = contract(read("README.md"));
    expect(readme.map((line) => line.label)).toEqual(CONTRACT);
    for (const line of readme) expect(line.text, line.label).not.toBe("");
    expect(existsSync(new URL("docs/reference/contract.md", REPO))).toBe(true);
    const page = contract(read("docs/reference/contract.md"));
    expect(page.map((line) => line.label)).toEqual(CONTRACT);
    for (const line of page) expect(line.text, line.label).not.toBe("");
    expect(read("mkdocs.yml")).toContain("- Contract: reference/contract.md");
  });

  test("the docs site is Material, with a page in each of the four sections", () => {
    const mkdocs = read("mkdocs.yml");
    expect(mkdocs).toContain("name: material");
    for (const section of NAV) expect(mkdocs).toContain(section);
    expect(existsSync(new URL("docs/index.md", REPO))).toBe(true);
    const pages = [...mkdocs.matchAll(/^\s+- .+: (\S+\.md)$/gm)].map((match) => match[1]!);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) expect(existsSync(new URL(`docs/${page}`, REPO)), page).toBe(true);
    const written = readdirSync(new URL("docs/", REPO), { recursive: true })
      .map(String)
      .filter((path) => path.endsWith(".md"));
    for (const page of written) expect(mkdocs, page).toContain(`: ${page}`);
  });

  test("every docs requirement is pinned", () => {
    const lines = read("docs/requirements.txt")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain("==");
  });

  test("every install line pins the package's version, and the changelog names it", () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    const pages = [
      "README.md",
      ...readdirSync(new URL("docs/", REPO), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".md"))
        .map((path) => `docs/${path}`),
    ];
    const pins = pages.flatMap((path) =>
      [...read(path).matchAll(/bigquery-plugin#(v\d+\.\d+\.\d+)/g)].map((match) => ({ path, pin: match[1]! })),
    );
    expect(pins.length, "no install line pins a release tag").toBeGreaterThan(0);
    for (const { path, pin } of pins) expect(pin, `${path} pins ${pin}`).toBe(`v${version}`);
    const heading = read("CHANGELOG.md").match(/^## (\d+\.\d+\.\d+) \(/m);
    expect(heading?.[1], "the changelog's newest section").toBe(version);
  });

  test("the ci job needs the docs job, which builds the site with --strict on the public runner", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/\n {2}docs:\n/);
    expect(ci).toMatch(/\n {4}needs: docs\n/);
    expect(ci).toContain("mkdocs build --strict");
    expect(ci).toMatch(/runs-on: boxd-public/);
  });

  // A single failed request for the actionlint release failed a whole check with no code at fault, so every workflow
  // that downloads it retries a transient error. The checksum check that follows, and the pinned version, stay as they
  // are.
  test("every actionlint download retries, so one failed request does not fail the check", () => {
    const retry = ["--retry 5", "--retry-delay 5", "--retry-all-errors", "--connect-timeout 20"];
    const downloads = readdirSync(new URL(".github/workflows/", REPO))
      .filter((name) => name.endsWith(".yml"))
      .flatMap((name) => {
        const path = `.github/workflows/${name}`;
        return stepScripts(path)
          .flatMap((script) => script.split("\n"))
          .map((line) => line.trim())
          .filter((line) => /^curl\b/.test(line) && line.includes("actionlint_"))
          .map((line) => ({ path, line }));
      });
    expect(downloads.length, "no workflow downloads actionlint with curl").toBeGreaterThan(0);
    const missing = downloads
      .filter(({ line }) => !retry.every((flag) => line.includes(flag)))
      .map(({ path, line }) => `${path}: ${line}`);
    expect(missing, "an actionlint download does not retry a transient error").toEqual([]);
  });

  test("the Pages deploy is held to a push to the default branch", () => {
    const docs = read(".github/workflows/docs.yml");
    const deploy = docs.slice(docs.indexOf("\n  deploy:\n"));
    expect(deploy).toContain("actions/deploy-pages@");
    expect(deploy).toMatch(/^ {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'$/m);
  });

  test("the Release's SHA256SUMS names bare files, so sha256sum -c passes on a download", () => {
    const write = findLineOrFail(RELEASE, /sha256sum\b.*> .*SHA256SUMS\)?$/, "release.yml writes no SHA256SUMS");
    expect(write.line, "release.yml writes SHA256SUMS with a folder in each name").toBe(
      "(cd release && sha256sum ./*.tgz ./conformance.json > SHA256SUMS)",
    );
    const check = findLineOrFail(RELEASE, /sha256sum -c SHA256SUMS\)?$/, "release.yml does not check SHA256SUMS");
    expect(check.line, "release.yml checks SHA256SUMS somewhere else").toBe("(cd release && sha256sum -c SHA256SUMS)");
    expect(check.at, "release.yml checks SHA256SUMS before it writes them").toBeGreaterThan(write.at);

    const directory = mkdtempSync(join(tmpdir(), "release-sums-"));
    const download = mkdtempSync(join(tmpdir(), "release-download-"));
    try {
      mkdirSync(join(directory, "release"));
      writeFileSync(join(directory, "release", "example-0.0.0.tgz"), "the tarball");
      writeFileSync(join(directory, "release", "conformance.json"), "{}\n");
      execFileSync("bash", ["-c", `set -euo pipefail\n${write.line}\n${check.line}`], { cwd: directory, stdio: "pipe" });
      const sums = readFileSync(join(directory, "release", "SHA256SUMS"), "utf8").trim().split("\n");
      expect(sums, "SHA256SUMS does not name both release files").toHaveLength(2);
      for (const line of sums) {
        const name = line.split(/\s+/).slice(1).join(" ");
        expect(name, `SHA256SUMS names ${name}, not a file beside it`).toMatch(/^\.\/[^/]+$/);
      }
      for (const file of ["example-0.0.0.tgz", "conformance.json", "SHA256SUMS"]) {
        copyFileSync(join(directory, "release", file), join(download, file));
      }
      execFileSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: download, stdio: "pipe" });
    } finally {
      rmSync(directory, { recursive: true, force: true });
      rmSync(download, { recursive: true, force: true });
    }
  });
});
