# Contract

What this repository is for, what it is not for, what it publishes, what it consumes and who runs it. The
[repository style](https://github.com/we-the-rebel-alliance/principles/blob/master/how-we-work/repository-style.md#the-contract)
asks every repository to state the same five lines; this page is the full version.

- **For:** anyone who asks an OpenCode agent a question about their BigQuery warehouse and must know what it costs
  before it runs. It lists projects, datasets, tables and routines, shows a table's schema and a sample, searches
  `INFORMATION_SCHEMA`, prices a query with a free dry run, runs reads under a byte cap, saves a large result to a local
  file, and plans every change before a separate commit runs it. Each account alias signs in on its own.

- **Not for:** the contract between a plugin and its host, which
  [`plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract) holds; Google Workspace, which
  [`gws-plugin`](https://github.com/we-the-rebel-alliance/gws-plugin) holds, or the rest of Google Cloud; or a BigQuery
  client library, CLI or MCP server for other software to import or call. This repository is BigQuery's methods for an
  OpenCode session alone.

- **Publishes:** a GitHub Release for each `v<version>` tag, holding:

  - the packed plugin tarball, whose manifest `capabilities.version` is 1 and which is built on plugin-contract v0;
  - `conformance.json`, the plugin-contract v0 conformance report;
  - `SHA256SUMS`, the SHA-256 digest of each file in the release.

  Nothing is published to npm; a consumer installs the tarball or pins the tag, as
  `github:we-the-rebel-alliance/bigquery-plugin#v0.0.7` does. The docs site is published separately to GitHub Pages
  from `master`, not as a release artefact.

- **Consumes:** from other repositories and the vendor:

  - [`@we-the-rebel-alliance/plugin-contract`](https://github.com/we-the-rebel-alliance/plugin-contract) v0.0.0-beta,
    pinned in `package-lock.json` to commit `06404083bb6a9f201e05c95410afefcbee0ca570`. It is a development
    dependency; the runtime modules the plugin uses are bundled into `dist/index.js`.
  - OpenCode's `@opencode/plugin` 2.6.4 host API, pinned exactly in `devDependencies`; the plugin accepts hosts from
    2.5.1 to below 2.7.0 and is tested on 2.6.4.
  - Google's BigQuery REST API v2 and OAuth 2.0 endpoints, the vendor's live API, which carry no version pin.

- **Run by:** the OpenCode hosts that install it from its release tag, which is a person's OpenCode. `deploy` does not
  run it, and no hosted fleet pins it, so it is not part of a curated plugin set.

## The line in code

From `plugin-contract` it takes the manifest shape, the accounts module, the error table and the one `register` call,
all bundled at build time. From OpenCode it takes only the public `@opencode/plugin` 2.6.4 API. It imports no host or
app internals and has no runtime dependency.
