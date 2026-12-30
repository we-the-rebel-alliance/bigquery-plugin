// how-we-work/repository-style.md, as this repository keeps it: the README's sections, the MkDocs site with a page in
// each of its four sections, the org's reusable workflows behind the required `ci` check, and the clean template
// baseline: no copy of an organisation default, a private package and a description in house style. A later edit that
// drops one fails here rather than in the organisation's check.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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
  readonly uses?: unknown;
  readonly needs?: unknown;
  readonly if?: unknown;
  readonly permissions?: Readonly<Record<string, unknown>>;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly "runs-on"?: unknown;
}
interface Workflow {
  readonly jobs?: Readonly<Record<string, Job>>;
}

const workflow = (path: string): Workflow => parse(read(path), { logLevel: "error" }) as Workflow;

const CI = ".github/workflows/ci.yml";
const DOCS = ".github/workflows/docs.yml";
const RELEASE = ".github/workflows/release.yml";
const REUSABLE = "we-the-rebel-alliance/.github/.github/workflows";
// The reviewed workflow commits of we-the-rebel-alliance/.github. The repository check follows master.
const PLUGIN_CI_PIN = "b05dc2ef3d171ecce412b4bae157f82f879744ac";
const RELEASE_PIN = "676c58ee37ae4d3661ffca68150f37bfe84adabc";

/** The `run` scripts of a workflow's steps, in order across its jobs. */
function stepScripts(path: string): string[] {
  return Object.values(workflow(path).jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).map((step) => (typeof step.run === "string" ? step.run : "")),
  );
}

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
      .filter((path) => path.endsWith(".md") && !path.startsWith("fonts/"));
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
    const expected = `v${version}`;
    const pages = [
      "README.md",
      ...readdirSync(new URL("docs/", REPO), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".md"))
        .map((path) => `docs/${path}`),
    ];
    const pins = pages.flatMap((path) =>
      [...read(path).matchAll(/bigquery-plugin#(beta-v\d+\.\d+\.\d+|v\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?)/g)].map((match) => ({ path, pin: match[1]! })),
    );
    expect(pins.length, "no install line pins a release tag").toBeGreaterThan(0);
    for (const { path, pin } of pins) expect(pin, `${path} pins ${pin}`).toBe(expected);
    const heading = read("CHANGELOG.md").match(/^## \[(\d+\.\d+\.\d+(?:-beta(?:\.\d+)?)?)\] - \d{4}-\d{2}-\d{2}$/m);
    expect(heading?.[1], "the changelog's newest section").toBe(version);
  });

  test("the required ci job calls the reusable plugin CI, and needs the pack job the gate leaves out", () => {
    const ci = read(CI);
    expect(ci, "ci.yml does not run in the merge queue").toContain("\n  merge_group:\n");
    expect(ci).toContain("\n  group: ci-${{ github.workflow }}-${{ github.ref }}\n");
    expect(ci).toContain("\n  cancel-in-progress: ${{ github.ref != 'refs/heads/master' }}\n");
    const jobs = workflow(CI).jobs ?? {};
    expect(jobs.plugin?.uses, "ci.yml does not call the reusable plugin CI").toBe(
      `${REUSABLE}/reusable-plugin-ci.yml@${PLUGIN_CI_PIN}`,
    );
    expect(jobs.plugin?.with).toEqual({ runner: "boxd-public", install: true, "opencode-version": "2.6.7" });
    expect(jobs.pack?.steps?.map((step) => step.run), "ci.yml does not keep the pack stage").toContain("npm run pack");
    expect(jobs["repo-check"]?.uses, "ci.yml does not call the organisation repository check").toBe(
      `${REUSABLE}/reusable-repository-check.yml@master`,
    );
    expect(jobs["repo-check"]?.with, "the repository check names another runner or kind").toEqual({
      runner: "boxd-public",
      kind: "plugin",
    });
    expect(jobs.ci?.if, "the required ci job must run after a failed job too").toBe("always()");
    expect(jobs.ci?.needs, "the required ci job does not need every job").toEqual([
      "plugin",
      "pack",
      "docs",
      "brand",
      "repo-check",
    ]);
    expect(jobs.docs?.steps?.map((step) => step.run), "ci.yml has no local docs build").toContain(
      'mkdocs build --strict --site-dir "$RUNNER_TEMP/site"',
    );
    expect(
      (jobs.brand?.steps ?? []).map((step) => step.run).filter((run): run is string => typeof run === "string"),
      "ci.yml has no brand guard",
    ).toEqual(["node scripts/brand-guard.mjs --self-test", "node scripts/brand-guard.mjs"]);
  });

  // The reusable workflow downloads actionlint, with a retry on a transient error and the pinned checksum, so no
  // workflow here carries its own download. The local `npm run check` runs scripts/actionlint.mjs, which pins the same
  // release and verifies it.
  test("actionlint is the reusable workflow's job, and the local script pins its release", () => {
    const downloads = readdirSync(new URL(".github/workflows/", REPO))
      .filter((name) => name.endsWith(".yml"))
      .flatMap((name) => {
        const path = `.github/workflows/${name}`;
        return stepScripts(path)
          .flatMap((script) => script.split("\n"))
          .map((line) => line.trim())
          .filter((line) => /^curl\b/.test(line) && line.includes("actionlint_"))
          .map((line) => `${path}: ${line}`);
      });
    expect(downloads, "a workflow downloads actionlint; the pinned reusable workflow owns it").toEqual([]);
    const script = read("scripts/actionlint.mjs");
    expect(script).toContain('const VERSION = "1.7.12"');
    expect(script).toContain('createHash("sha256")');
  });

  test("every job runs on the org's public runner", () => {
    for (const path of [CI, DOCS, RELEASE]) {
      for (const [name, job] of Object.entries(workflow(path).jobs ?? {})) {
        expect(job["runs-on"] ?? job.with?.runner, `${path}: ${name}`).toBe("boxd-public");
      }
    }
  });

  test("the docs workflow publishes with pinned Pages actions, on a push to master only", () => {
    const docs = read(DOCS);
    expect(docs).toMatch(/\n {2}push:\n {4}branches:\n {6}- master\n/);
    expect(docs, "docs.yml cannot be run by hand").toContain("\n  workflow_dispatch:\n");
    const jobs = workflow(DOCS).jobs ?? {};
    const deploy = jobs.deploy;
    expect(deploy?.if, "the deploy is not held to a push to master").toBe(
      "github.event_name == 'push' && github.ref == 'refs/heads/master'",
    );
    expect(deploy?.permissions).toEqual({ pages: "write", "id-token": "write" });
    expect(JSON.stringify(deploy), "the deploy action is not pinned").toContain(
      "actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346",
    );
    expect(JSON.stringify(jobs.build), "the Pages build actions are not pinned").toContain(
      "actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d",
    );
    expect(JSON.stringify(jobs.build)).toContain("actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9");
  });

  test("the Release calls the reusable plugin release, whose files the verify job checks against SHA256SUMS", () => {
    const release = read(RELEASE);
    const jobs = workflow(RELEASE).jobs ?? {};
    const job = jobs.release;
    expect(job?.uses, "release.yml does not call the reusable plugin release").toBe(
      `${REUSABLE}/reusable-plugin-release.yml@${RELEASE_PIN}`,
    );
    expect(job?.permissions, "the calling job cannot create the Release").toEqual({ contents: "write" });
    expect(job?.with?.runner).toBe("boxd-public");
    // The reusable release writes the sums; this repository's verify job downloads the published files and checks them,
    // so a person installs exactly what the build wrote.
    expect(jobs.verify?.needs, "the verify job does not wait for the Release").toEqual(["release"]);
    expect(jobs.verify?.permissions, "the verify job needs no write token").toEqual({ contents: "read" });
    expect(
      (jobs.verify?.steps ?? []).map((step) => step.run).filter((run): run is string => typeof run === "string"),
      "release.yml does not verify SHA256SUMS",
    ).toEqual([expect.stringContaining("sha256sum -c SHA256SUMS")]);
    expect(release, "release.yml works around the contract's URL").not.toContain("insteadOf");
  });

  test("no organisation default is copied here", () => {
    for (const path of [".github/ISSUE_TEMPLATE", ".github/PULL_REQUEST_TEMPLATE.md", "SECURITY.md"]) {
      expect(existsSync(new URL(path, REPO)), `${path} is copied here; it lives in we-the-rebel-alliance/.github`).toBe(
        false,
      );
    }
    expect(existsSync(new URL(".github/CODEOWNERS", REPO)), "CODEOWNERS is missing").toBe(true);
  });

  test("the package is private, version 0.0.10, and its description is in house style", () => {
    const pkg = JSON.parse(read("package.json")) as { private?: boolean; description?: string; version?: string };
    expect(pkg.private, "package.json is not private").toBe(true);
    expect(pkg.version, "the package is not 0.0.10").toBe("0.0.10");
    const description = pkg.description ?? "";
    expect(description, "the description is empty").not.toBe("");
    expect(description.length, "the description is longer than 120 characters").toBeLessThanOrEqual(120);
    expect(description, "the description ends with a full stop").not.toMatch(/\.$/);
  });

  test("the site names the repository by its own name, and the guides point at the published standard", () => {
    expect(read("mkdocs.yml")).toContain("\nrepo_name: bigquery-plugin\n");
    const agents = read("AGENTS.md");
    expect(agents).toContain("docs/reference/plugin-standard.md");
    expect(agents).toContain("docs/reference/contract.md");
    expect(agents, "AGENTS.md links a page that moved").not.toMatch(/docs\/(?:plugin-standard|contract)\.md/);
  });

  test("no brand word appears in the repository, and no forbidden-allow exception names one", () => {
    // Built from pieces so this test's own source carries no brand word.
    const names = ["jel" + "ly", "toq" + "an"];
    const third = "ru" + "ne";
    const brand = new RegExp(`(?:${names.join("|")})[-\\w.+]*|(?<![A-Za-z])${third}[-\\w.+]*`, "i");
    const roots = ["src", "test", "docs", "skills", "scripts", ".github"];
    const text = (path: string) => readFileSync(new URL(path, REPO), "utf8");
    const found: string[] = [];
    const scan = (path: string) => {
      if (brand.test(path)) found.push(`${path}: its path`);
      if (!/\.(?:md|ts|js|mjs|json|yml|yaml|css|html|txt)$/.test(path)) return;
      for (const [line, value] of text(path).split("\n").entries()) if (brand.test(value)) found.push(`${path}:${line + 1}`);
    };
    for (const path of ["README.md", "AGENTS.md", "CONTRIBUTING.md", "CHANGELOG.md", "package.json", "mkdocs.yml", "dist/index.js"]) scan(path);
    for (const root of roots) {
      for (const path of readdirSync(new URL(`${root}/`, REPO), { recursive: true }).map(String)) {
        if (path.endsWith(".woff2")) continue;
        scan(`${root}/${path}`);
      }
    }
    expect(found, "a brand word appears").toEqual([]);
    expect(existsSync(new URL(".plugin-kit/forbidden-allow", REPO)), "the forbidden allowlist still holds an exception").toBe(false);
  });

  test("the docs site self-hosts OpenMono and Inter, pinned by sum, with no font host", () => {
    const faces = ["OpenMono-Regular.woff2", "OpenMono-Italic.woff2", "OpenMono-SemiBold.woff2", "OpenMono-Bold.woff2"];
    const attribution = read("docs/fonts/openmono/ATTRIBUTION.md");
    const css = read("docs/stylesheets/extra.css");
    expect(attribution).toContain("anomalyco/openmono");
    expect(read("docs/fonts/openmono/OFL.txt")).toContain("SIL OPEN FONT LICENSE Version 1.1");
    for (const face of faces) {
      const path = `docs/fonts/openmono/${face}`;
      expect(existsSync(new URL(path, REPO)), path).toBe(true);
      const sum = createHash("sha256").update(readFileSync(new URL(path, REPO))).digest("hex");
      expect(attribution, `${face} is unpinned`).toContain(sum);
      expect(css, `${face} has no @font-face`).toContain(`url("../fonts/openmono/${face}")`);
    }
    for (const face of ["InterVariable.woff2", "InterVariable-Italic.woff2"]) {
      const path = `docs/fonts/inter/${face}`;
      expect(existsSync(new URL(path, REPO)), path).toBe(true);
      const sum = createHash("sha256").update(readFileSync(new URL(path, REPO))).digest("hex");
      expect(read("docs/fonts/inter/ATTRIBUTION.md"), `${face} is unpinned`).toContain(sum);
      expect(css, `${face} has no @font-face`).toContain(`url("../fonts/inter/${face}")`);
    }
    expect(css).toContain('--md-code-font: "OpenMono"');
    expect(css).toContain('--md-text-font: "Inter"');
    expect(read("mkdocs.yml")).toContain("\n  font: false\n");
    const fontHost = /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|fonts\.bunny\.net|fontsource/;
    const pages = readdirSync(new URL("docs/", REPO), { recursive: true })
      .map(String)
      .filter((path) => /\.(?:md|css|html|js|yml|yaml)$/.test(path));
    for (const page of pages) expect(read(`docs/${page}`), `${page} names a font host`).not.toMatch(fontHost);
    expect(read("mkdocs.yml"), "mkdocs.yml names a font host").not.toMatch(fontHost);
  });

  test("the contract pin, lockfile, installed package and notice name v0.8.3 at its commit over https", () => {
    const tag = "v0.8.3";
    const version = "0.8.3";
    const commit = "cccf84a31421717b335bde9f7d06bf86e5a863ec";
    const name = "@we-the-rebel-alliance/plugin-contract";
    const url = "git+https://github.com/we-the-rebel-alliance/plugin-contract.git";
    const pkg = JSON.parse(read("package.json")) as { devDependencies?: Record<string, string> };
    expect(pkg.devDependencies?.[name], "package.json names another contract pin").toBe(`${url}#${tag}`);
    const lockText = read("package-lock.json");
    expect(lockText, "the lockfile keeps an ssh URL").not.toContain("ssh://");
    const lock = JSON.parse(lockText) as { packages?: Record<string, { version?: string; resolved?: string; devDependencies?: Record<string, string> }> };
    expect(lock.packages?.[""]?.devDependencies?.[name], "the lockfile's root pin differs").toBe(`${url}#${tag}`);
    const entry = lock.packages?.[`node_modules/${name}`];
    expect(entry?.version, "the lockfile names another contract version").toBe(version);
    expect(entry?.resolved, "the lockfile records another contract commit or URL").toBe(`${url}#${commit}`);
    const installed = JSON.parse(read(`node_modules/${name}/package.json`)) as { version?: string };
    expect(installed.version, "the installed contract is not 0.8.3").toBe(version);
    expect(read("NOTICE"), "NOTICE does not name the installed contract").toContain(`## ${name} ${version} (MIT)`);
    for (const path of ["README.md", "docs/reference/contract.md"]) {
      const text = read(path);
      expect(text, `${path} does not name ${tag}`).toContain(tag);
      expect(text, `${path} does not name ${commit}`).toContain(commit);
    }
    for (const path of [".npmrc", CI, RELEASE, DOCS]) {
      if (existsSync(new URL(path, REPO))) {
        expect(read(path), `${path} works around the contract's URL`).not.toContain("insteadOf");
      }
    }
  });

  test("no em or en dash appears in shipped prose, the fixture or the bundle", () => {
    const pages = [
      "README.md",
      "CHANGELOG.md",
      "fixtures/conformance.json",
      "dist/index.js",
      ...readdirSync(new URL("docs/", REPO), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".md"))
        .map((path) => `docs/${path}`),
      ...readdirSync(new URL("skills/", REPO), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".md"))
        .map((path) => `skills/${path}`),
    ];
    for (const page of pages) {
      const text = read(page);
      expect(text, `${page} carries an em dash`).not.toContain("\u2014");
      expect(text, `${page} carries an en dash`).not.toContain("\u2013");
    }
  });

  test("shipped docs, skills and the changelog use British English without contractions", () => {
    const pages = [
      "README.md",
      "CHANGELOG.md",
      "skills/bigquery/SKILL.md",
      "skills/bigquery-sql/SKILL.md",
      ...readdirSync(new URL("docs/", REPO), { recursive: true })
        .map(String)
        .filter((path) => path.endsWith(".md") && !path.startsWith("fonts/"))
        .map((path) => `docs/${path}`),
    ];
    const contractions = /\b(?:can't|won't|isn't|aren't|doesn't|don't|didn't|couldn't|shouldn't|wouldn't|hasn't|haven't|hadn't|it's|that's|there's|what's|we're|we've|we'll|you're|you've|you'll|they're|they've|they'll|i'm|i've|i'll|i'd)\b/i;
    for (const page of pages) {
      const text = read(page);
      expect(text, `${page} carries a contraction`).not.toMatch(contractions);
    }
  });
});
