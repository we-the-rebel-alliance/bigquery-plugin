# Checks and CI

## The local loop

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` runs one stage after another, and stops at the first failure:

| Stage | Command | What it proves |
|---|---|---|
| lint | `biome check .` | the source and the JSON keep the house style |
| workflows | `node scripts/actionlint.mjs` | each workflow parses as a workflow, not only as YAML |
| typecheck | `tsc --noEmit` | the TypeScript type-checks |
| bundle | `npm run bundle` | `dist/index.js` builds from `src/` |
| unit | `vitest run` | the unit tests and the real-host skill test |
| docs | `plugin-kit docs --check` | the generated doc sections match `package.json` |
| conformance | `plugin-kit check` | T0, T1 on OpenCode 2.6.7 and simulated OpenCode 2.7.0 starting and reporting untested status, the bus, status, grants and the forbidden scan |
| pack | `node scripts/pack.mjs` | the package holds what a tag install needs |

`dist/index.js` is committed, so a tag install needs no build. When the source moves, run `npm run bundle` and commit
the result; CI builds it again and fails on a diff.

`npm test` runs the tests alone: `test/unit/` against a fake fetch, and `test/host/` against the built bundle in the
real OpenCode 2.6.7 host. The host test loads `dist/`, so build it first. `test/host/effects.test.ts` drives the built
bundle through real host questions over a deterministic stateful synthetic BigQuery backend, and checks confirmation,
replay, restart, metered reads, dynamic account removal and cursor resumption without a real provider.

## The docs site

```sh
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

`--strict` turns any warning into a failure, a broken link and a page outside the nav included.

## What CI runs

`.github/workflows/ci.yml` calls the org's reusable plugin CI pinned to commit
`b05dc2ef3d171ecce412b4bae157f82f879744ac` (`we-the-rebel-alliance/.github`):

1. `plugin` runs `reusable-plugin-ci.yml` on `boxd-public`: `check` (lint, typecheck, the committed bundle, the tests,
   `plugin-kit check` and the generated-docs check), `docs` (`mkdocs build --strict`), `actionlint`, and `install` (the
   pushed commit installed into a real OpenCode 2.6.7). This workflow caller pins `opencode-version: "2.6.7"`.
2. `pack` installs the dependencies and runs `npm run pack`, the one stage of `npm run check` the reusable does not run.
3. `docs` builds the site locally with `mkdocs build --strict`, then proves the built site carries the OpenMono faces,
   the OpenMono code font and no font host, so the repository's own check sees a docs job in this workflow.
4. `brand` runs `scripts/brand-guard.mjs --self-test` and then the guard, so a product name in a runtime file fails.
5. `repo-check` runs `reusable-repository-check.yml@master` (`kind: plugin`) on `boxd-public`.
6. `ci` needs `plugin`, `pack`, `docs`, `brand` and `repo-check`, and passes only when all five passed. A called workflow
   reports its checks as `plugin / check`, so `ci` is a job of this repository's own workflow: the name the branch rule
   requires.

The required check on `master` is `ci`, so a site that does not build blocks the merge.

`.github/workflows/release.yml` calls the org's reusable plugin release on a `v*` tag. It checks that the tag is on
`master` and is `v` followed by the version in `package.json`, then publishes the GitHub Release from the committed
`dist/` with the packed tarball, the conformance report and `SHA256SUMS`. It checks the files against `SHA256SUMS`
before publishing, and each sum names its file by bare name, so the check also passes in a folder a person downloads.
A second job, `verify`, needs the Release, downloads its published files and runs `sha256sum -c SHA256SUMS` against
them, so what a person sees is what the build wrote. It holds `contents: read` only.

`.github/workflows/docs.yml` builds the site and publishes it to
<https://we-the-rebel-alliance.github.io/bigquery-plugin/> on a push to `master`, with `actions/deploy-pages` and its
two build actions pinned by commit. A manual run on another branch builds and stops.

See [CONTRIBUTING.md](https://github.com/we-the-rebel-alliance/bigquery-plugin/blob/master/CONTRIBUTING.md) for the
change loop.
