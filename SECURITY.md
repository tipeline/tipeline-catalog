# Security policy

## Reporting a vulnerability

Please report security problems **privately**, not in a public issue:
[report a vulnerability](https://github.com/tipeline/tipeline-catalog/security/advisories/new) (GitHub's
private vulnerability reporting). Only the maintainers see it.

Include the plugin or workflow and its version, what an attacker could do, and the steps that show
it. We'll confirm we received it, keep you updated while we fix it, and credit you in the advisory
unless you'd rather not be named.

## Supported versions

Fixes go into a new version of the affected plugin or workflow on
[Tipeline Hub](https://hub.tipeline.com). Tipeline installs it by itself unless it asks for more
permissions, which waits for your review.

## What's in scope

This repository is the source of the plugins, workflows and apps published on Tipeline Hub. For
example:

- A plugin that connects to hosts, reads or writes files, or runs programs beyond what its
  `package.json` declares.
- A plugin or workflow that leaks the credentials it's given, or sends data somewhere it shouldn't.
- A workflow that does something its description and capabilities don't show.

Problems with Tipeline itself (its sandbox, signature checks or policy):
[tipeline](https://github.com/tipeline/tipeline/security/advisories/new).
Problems with the hub website: [tipeline-hub](https://github.com/tipeline/tipeline-hub/security/advisories/new).
