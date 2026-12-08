# Release

The owner cuts a release on `master` with `npx plugin-kit release <version>`, which tags `v<version>`. The tag runs
`.github/workflows/release.yml`, which calls the org's reusable plugin release: it checks that the tag is on `master`
and is `v` followed by the version in `package.json`, then publishes a GitHub Release with generated notes from the
committed `dist/`. Releases are not published to npm; a consumer pins the tag, as
`github:we-the-rebel-alliance/bigquery-plugin#v0.0.4` does.

## What a Release carries

| File | What it is |
|---|---|
| `<name>-plugin-<version>.tgz` | the packed tarball |
| `conformance.json` | `plugin-kit check --json`, the conformance report |
| `SHA256SUMS` | the SHA-256 digest of each file |

Each line of `SHA256SUMS` names its file by bare name, such as `conformance.json`, because the reusable workflow writes
the sums from inside `release/`. A step then runs `sha256sum -c SHA256SUMS` there, before the Release is published, so
the build proves what a person receives.

## The verify job

`release.yml` also runs `verify`: it needs `release`, downloads the published files with `gh release download` and runs
`sha256sum -c SHA256SUMS` against them, so the assets a person sees are proved to be the ones the build wrote. It holds
`contents: read` only.

The same check passes in the folder a download lands in:

```sh
sha256sum -c SHA256SUMS
```
