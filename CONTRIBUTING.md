# Contributing

The plugin follows [the plugin standard](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/plugin-standard.md)
and [the contract](https://github.com/we-the-rebel-alliance/plugin-contract/blob/master/docs/reference/contract.md). Read
[AGENTS.md](AGENTS.md) before changing anything.

## Set up

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` runs biome, actionlint, the typecheck, the bundle, the unit tests, the generated-docs check,
`plugin-kit check` (the contract's gate, including T1 on OpenCode 2.6.7 and simulated OpenCode 2.7.0 starting and reporting untested status), the
real-host skill test and the pack check, in that order. The host test loads the built bundle, so `npm run bundle` runs
before it.

The docs site builds with the same command CI runs:

```sh
python3 -m venv .venv && .venv/bin/pip install -r docs/requirements.txt
.venv/bin/mkdocs build --strict
```

`--strict` fails on a broken link or a page outside the nav. `mkdocs.yml` lists every page in one of its four sections:
getting started, guides, reference and development.

## Change a capability

1. Edit `capabilities` in `package.json`: a method, source or action, with its class, operations, accounts and cost.
2. Write the handler in `src/handlers/`; put the provider call in `src/provider/`.
3. Add a unit test, then record fixtures for two accounts:
   `RECORD_CONFORMANCE=1 npx vitest run test/unit/conformance.test.ts` rewrites `fixtures/conformance.json`, and
   `npx plugin-kit record --account <alias>` redacts it. A normal `npm test` only reads it.
4. Run `npx plugin-kit docs` to regenerate the generated doc sections, then `npm run check`.
5. Describe the change in `docs/capabilities.md` and, if agents use it, in `skills/bigquery/SKILL.md`.

## Commits and releases

Conventional commits, one change per pull request. `dist/index.js` is committed, so a tag install needs no build:
regenerate it with `npm run bundle` and commit it; CI runs the bundle and `git diff --exit-code dist/`, so a stale
bundle fails. `v0.0.0-beta.3` is a beta release for OpenCode 2.6.7. An annotated tag `v<version>` on a green commit of
`master` starts `release.yml`, which checks the tag against `master` and the version before publishing the GitHub
Release with the packed tarball, the conformance report and `SHA256SUMS`.
