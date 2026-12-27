# BigQuery plugin

BigQuery's REST API as OpenCode tools: list projects, datasets, tables and routines; inspect a table; find a column;
estimate a query before it runs; run reads under a byte cap; profile a table; save a result to a local file; and plan
then commit changes. Every account alias signs in on its own, so a work and a personal Google account can be used side
by side.

Queries bill the person's Google Cloud project. Every job carries a byte cap, and a read the cap cannot bound needs a
plan the person previews.

The plugin is built on [plugin-contract](https://github.com/we-the-rebel-alliance/plugin-contract) v0.0.0-beta.2 with
capabilities version 2: one manifest, accounts and access through the contract's modules, and one `register` call for
every method.

## Where to start

| Page | For |
|---|---|
| [Installation](getting-started/installation.md) | install the plugin, sign in and name the billing project |
| [Quick start](getting-started/quickstart.md) | find a table, estimate a query and run a first read |
| [Accounts](accounts.md) | several Google accounts side by side |
| [Keeping the bill small](guides/cost.md) | the byte cap, atomic budget reservations, measured bytes and list-price estimates |
| [Automations](automations.md) | a timer that reads new jobs |
| [Troubleshooting](guides/troubleshooting.md) | what a refusal means and what to do next |
| [Capabilities](capabilities.md) | every method, source and bus event |
| [Configuration](configuration.md) | every option and its default |
| [Architecture](development/architecture.md) | layers, the provider client and what is cached |
| [Security](development/security.md) | what leaves the machine, the scopes and the plan flow |
| [Checks and CI](development/checks.md) | the stages CI runs and the docs build |
| [Release](development/release.md) | what a Release carries and how its sums are checked |
