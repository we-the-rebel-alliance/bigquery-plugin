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

## The programmatic synthetic provider fixture

`test/conformance/synthetic-fixture.ts` builds a trusted programmatic `syntheticProviderFixture` for the pinned
`@we-the-rebel-alliance/plugin-contract` 0.8.3 surface. It exports `createFixture(factory = syntheticProviderFixture)` so
a caller and a separate conformance run can share the same trusted fixture identity, captures an immutable reference
before invoking the supplied factory once with one argument, and checks the returned own data descriptors, recursively
frozen public contents, plugin identity, accounts, state, inputs and expected effects against it. It rejects extra,
hidden, symbol, accessor, sparse, decorated or mutable fields, validates opt-in `options`, `mcpStatus` and `uncertain`
against the supplied controls, and never invokes getters. The fixture models two independent synthetic accounts (`work`
and `personal`) over the BigQuery REST v2 transport, with exact positive inputs for the source, read, plan and account
methods, explicit complete before/after state transitions for every provider-backed mutation (`write`, `export`,
`share`, `delete`, `admin`, `cancel` and `run_query`), real GoogleSQL validation (invalid or unsupported statements
answer HTTP 400 with no state change or effect), strict request and cancellation validation (project, location, job
state and duplicate ids), per-provider runtime job isolation, and ordered attempts recorded separately from applied
effects, including HTTP failures as failed attempts.

`test/unit/synthetic-fixture.test.ts` drives the adapter directly and checks exact transport responses, refusals,
explicit nulls, time filters, sibling isolation and complete state transitions. It also loads clean and instrumented
copies of the exact contract distribution to check the owning kit's trust and adapter identity, the combined
public-data/callback/tool proof, public mutation rejection, hidden-private mutation detection, and clean disposal of
its disposable copies. `test/host/synthetic-fixture.test.ts` packs the tarball, byte-checks its `dist/index.js`, and
loads it in the pinned OpenCode 2.6.7 embedded host with model-free activation (`resume: false`), no model fetch, and no
network fallback outside the synthetic transport. It covers all eight action previews and commits with exact complete
answers and ordered attempts, fresh exact permission questions completed before dispatch for each call, explicit
decline, approved commit, zero-dispatch replay and recovery from a lost commit reply without a second dispatch or
effect, exact local save-file bytes/hash/tree and replay, local revoke and replay, exact accounts_list outputs,
persisted dynamic-account records, complete integration sets before and after add/remove/deny/reopen, the six sources
with exact complete answers and ordered attempts, fresh exact free-read traces including metadata reads, the ask-rule
reads, `run_query`, and durable events cursors across restarts including wrong alias, scope and owner rejections
(including the terminal cursor), exact time filters and safe owner binding behind an unchanged alias.

The fixture does not fake provider effects for local writes: `save`, `revoke`, `accounts_add` and `accounts_remove` are
checked against real host file, auth, storage and integration state. Revocation is proved to block the revoked alias
and keep its sibling active in the running host; the fixture does not claim host credential-store deletion on restart.
Newer-kit `options`, `mcpStatus`, `localAccountChanges`, `status` and `uncertain` controls are accepted only when
supplied through the overload and never supply permissions or authority. Pinned contract 0.8.3 does not provide this
plugin a usable interactive sign-in record or DPoP key from a synthetic fixture credential, and its generic T1
direct-mutation probe treats those local writes as provider effects. Passing plugin options such as `savedQueries`,
`resultsDir` and `allowedRoots` to a generic conformance run also needs newer-kit option support. The focused tests
therefore do not run the old generic worker or `plugin-kit check`; those generic conformance checks still need shared
host support and are not claimed by this fixture. The fixture also does not claim real BigQuery query coverage beyond
its documented synthetic statement forms. No live BigQuery, Google, account, credential, model or release qualification
is involved.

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
