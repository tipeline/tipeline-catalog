# Contributing to the Tipeline catalog

Thanks for helping. Bug reports from real runs are the most useful thing you can send:
most plugins here have only been checked against a fake API so far (see
[Status](README.md#status)). New integrations, fixes and hub workflows are welcome too.

## Before your first pull request: sign the CLA

This repo uses the same [Contributor License Agreement](https://github.com/tipeline/tipeline/blob/main/CLA.md)
as Tipeline itself. When you open your first pull request, the CLA bot comments with
instructions; reply with the statement it asks for. You keep the copyright in your work.

If your employer may own the code you write, your company also needs to sign the
[Corporate CLA](https://github.com/tipeline/tipeline/blob/main/CLA-CORPORATE.md).

## What to send

- **A bug in a plugin:** open an issue with the plugin, the action, the params you passed
  (with tokens removed) and the full error. Errors from a service start with
  `<Service> API error: <status>`, followed by the service's own message, which usually says
  what's wrong.
- **A fix:** a pull request with a test that fails without it.
- **A new integration:** open an issue first, saying which service and actions you have in
  mind. Integrations have to fit the conventions below and be testable with a free or
  trial account. If Core already covers something (HTTP requests, databases, SSH, email,
  files), it should be a workflow, not a plugin.
- **A hub workflow:** follow the workflow conventions in the [README](README.md#conventions).

## Setup

You need **Node.js 24** and a clone of [tipeline](https://github.com/tipeline/tipeline) next
to this repo, so `../tipeline` exists. `check` uses its schemas to validate the same way Core
does.

```bash
# in ../tipeline
npm install && npm run build

# here
npm install
npm run check
npm test
```

To try a plugin in Tipeline itself, see [Getting a plugin into Tipeline](README.md#getting-a-plugin-into-tipeline)
(`npm run sync` is the quick way) and [Testing a plugin](README.md#testing-a-plugin).

## Writing a plugin

[CLAUDE.md → Creating a plugin](CLAUDE.md#creating-a-plugin) has the full rules and a skeleton.
It's written for Claude Code but reads fine on its own. The short version:

- One folder per plugin, `plugins/<id>/`, with `index.mjs`, `package.json`, `image.png`, a
  test in `test/` and a demo workflow in `examples/`. Copy `plugins/google-sheets/` to start.
- Plain `fetch` and no dependencies unless there's no way around it. No bundling, no
  minifying: people read this code before they turn a plugin on.
- Credentials come in as params. A plugin never signs in on its own, and never reads env
  vars or files to find a secret.
- Destructive actions trash or archive by default. Nothing emails or notifies anyone unless
  a param says so.
- `npm run check` and `npm test` must pass with 0 errors and 0 warnings. CI runs both.

**Say how you tested it.** In the pull request, say whether you ran the demo against a real
account or only ran the unit tests.

## Versions and releases

Bump the version (`index.mjs` and `package.json` together for a plugin, `version:` for a
workflow) in any pull request that changes something that gets published. Merging doesn't
publish anything: the maintainer tests each release and publishes it to the hub. See
[Publishing and trust](README.md#publishing-and-trust).

## Branches

**Open your pull request against `dev`, not `main`.** `main` is what the hub is published from,
and `hub-release.json` lists which items are on it; the maintainer adds items there after
testing them, so leave it alone in your pull request. Name
your branch by the kind of change: `feat/…`, `fix/…`, `docs/…` or `chore/…`.

## Security

If you find a security problem, such as a plugin leaking a token, don't open a public issue.
Report it privately via **Security → Report a vulnerability** on the GitHub repo.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE) and the terms of the CLA. The Tipeline name and logo are
covered by the [trademark policy](https://github.com/tipeline/tipeline/blob/main/TRADEMARKS.md).
