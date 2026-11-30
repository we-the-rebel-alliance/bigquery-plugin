// how-we-work/repository-style.md, as this repository keeps it: the README's sections, the MkDocs site with a page in
// each of its four sections, the docs job the required `ci` check needs, and the Pages deploy held to the default
// branch. A later edit that drops one fails here rather than in the organisation's check.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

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

  test("the ci job needs the docs job, which builds the site with --strict on the public runner", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/\n {2}docs:\n/);
    expect(ci).toMatch(/\n {4}needs: docs\n/);
    expect(ci).toContain("mkdocs build --strict");
    expect(ci).toMatch(/runs-on: boxd-public/);
  });

  test("the Pages deploy is held to a push to the default branch", () => {
    const docs = read(".github/workflows/docs.yml");
    const deploy = docs.slice(docs.indexOf("\n  deploy:\n"));
    expect(deploy).toContain("actions/deploy-pages@");
    expect(deploy).toMatch(/^ {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'$/m);
  });
});
