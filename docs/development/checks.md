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
| conformance | `plugin-kit check` | T0, T1 on OpenCode 2.4.1 and the first unsupported host, the bus, status, grants and the forbidden scan |
| pack | `node scripts/pack.mjs` | the package holds what a tag install needs |

`dist/index.js` is committed, so a tag install needs no build. When the source moves, run `npm run bundle` and commit
the result; CI builds it again and fails on a diff.

`npm test` runs the tests alone: `test/unit/` against a fake fetch, and `test/host/` against the built bundle in the
real OpenCode 2.4.1 host. The host test loads `dist/`, so build it first.

## The docs site

```sh
python3 -m venv .venv
.venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

`--strict` turns any warning into a failure, a broken link and a page outside the nav included.

## What CI runs

`.github/workflows/ci.yml` has two jobs, both on `boxd-public`:

1. `docs` installs `docs/requirements.txt` and runs `mkdocs build --strict`.
2. `ci` needs `docs`, then runs actionlint, the committed-bundle check, `npm run check`, and an install of the plugin
   from the commit into a real OpenCode 2.4.1.

The required check on `master` is `ci`, so a site that does not build blocks the merge.

`.github/workflows/release.yml` runs on a `v*` tag. It checks the tag against `package.json`, runs the gate, and
publishes the GitHub Release with the packed tarball, the conformance report and `SHA256SUMS`. It checks the files
against `SHA256SUMS` before publishing, and each sum names its file by bare name, so the check also passes in a folder
a person downloads.

`.github/workflows/docs.yml` builds the site on a push to `master` and publishes it to
<https://we-the-rebel-alliance.github.io/bigquery-plugin/>.

See [CONTRIBUTING.md](https://github.com/we-the-rebel-alliance/bigquery-plugin/blob/master/CONTRIBUTING.md) for the
change loop.
