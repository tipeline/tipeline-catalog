# CLAUDE.md

Context for Claude Code sessions in this repo. Read README.md too: it has the commands,
install/test steps and conventions in full. This file adds what a session needs to work
here without the history. The maintainer's machine-specific notes live in
`CLAUDE.local.md` (gitignored); contributors can keep their own there.

## What this repo is

The source of everything published to the **Tipeline hub**: plugins, workflows and apps.
Items are built and tested here; only the maintainer publishes them, and people install them
from the hub, which carries each item's readable source. The repo is public (Apache 2.0,
contributions under the Tipeline CLA; see CONTRIBUTING.md).
The goal is a large catalog of integration plugins in the style of n8n's integrations
(Google first, then Slack, Notion, Airtable, GitHub, HubSpot, etc.), plus workflows and
apps that use them.

Sibling folders the scripts expect next to this repo (`../<name>`):

| Folder | What it is |
|---|---|
| `tipeline/` | The product monorepo (public): Core engine, CLI, Desktop (Electron + Vue), Server, docs, shared packages. Has its own CLAUDE.md. Plugin loading, hub installs and validation live there. `check` needs its `packages/schemas` built (or `TIPELINE_REPO`). |
| `tipeline-hub/` | A separate public repo (`tipeline/tipeline-hub`): the static Astro site for hub.tipeline.com, on Cloudflare. `publish:hub` writes into it; only the maintainer publishes. |
| `tipeline-catalog/` | This repo. |

User-side folders. **Two homes, on purpose:** `~/.tipeline/` is Core's own folder and
`~/Tipeline/` holds only the user's data, so there are no plugins in `~/Tipeline/`.

| Path | What it is |
|---|---|
| `~/.tipeline/plugins/` | Where Core loads plugins (`npm run sync` and hub installs put them here) |
| `~/.tipeline/.env` | Env vars read as `{{ _env.NAME }}` |
| `~/.tipeline/.database/tipeline.db` | SQLite, the user's real data (back it up before touching it) |
| `~/.tipeline/config.json`, `database.json`, `logs/` | Core settings and logs |
| `~/Tipeline/` | The user's own files: workflows, and `hub/`, the local_folder hub `publish:local` writes to |

## Working here

- **Never commit unless asked.** Making a branch and implementing is not a commit. Show the
  work first. Branch off `dev`; pull requests go against `dev`.
- **Confirm before destructive or outward-facing steps.** Deleting files, overwriting
  things in `~/.tipeline/` or `~/Tipeline/`, editing the database, or pushing. Back up first (`sqlite3 …
  ".backup …"`, copy the folder) and say where the backup is.
- **Say plainly what was only unit-tested** and what ran against the real service. Update
  README "Status" when a demo passes against a real account.
- **Never put real credentials, account ids or personal data in the repo.** It's public.
  Demos and workflows read secrets and test targets from `~/.tipeline/.env`.
- Hub content goes **in this repo**, not in `tipeline/examples/`. Every new plugin gets
  published to the local hub (`npm run publish:local`), not just synced.
- The UI says "workflow"; Core code and some CLI/YAML names still say "task" (hub item type
  `task`; Core needs that value, though hub files are in `workflows/`). The assistant is "Assistant" in the UI, "agent" in code.

## How Tipeline runs a plugin (facts from the tipeline repo)

- `apps/core/src/plugin/PluginLoader.ts` scans `~/.tipeline/plugins/*/` for `index.mjs` or
  `index.js` and imports the default export. It must have `group` (string) and `actions`
  (object of async functions `(params, task) => result`).
- Optional export keys: `name`, `description`, `author`, `version`, `image` (URL or path in
  the folder), `params` (per action: `PluginParamDef[]`), `docs` (per action:
  `{ description, example }`), `returns` (per action: `any|string|number|boolean|object|array|date`),
  `rules` (cross-field `{ when: { field, equals }, require: [...] }`), `cacheable` (action names).
- `PluginParamDef`: `name`, `type` (`string|number|boolean|date|html|variable`), `component`
  (`textarea|datetime`), `label`, `description`, `default`, `required`, `enum` (strings only,
  renders a select), `pattern`, `min`, `max`, `precision`. `variable` = any value, usually
  from `{= name =}`; with `component: textarea` it may arrive as a JSON **string**, so
  actions parse it (`parseJsonParam` in each plugin).
- `buildPluginSchema` (in `tipeline/packages/schemas`) turns params into the Zod schema Core
  enforces before every step. Typed fields (number, boolean, enum) accept the literal or a
  template that is exactly `{{ a.b.c }}` or `{= a.b =}`: **no brackets, no filters**. Use
  `.first`, not `[0]`. Strings accept any text.
- **New plugins are registered turned off.** The user turns them on under **Plugins**.
  A plugin's on/off state is kept per group + path.
- **Plugins are named by key, `<namespace>/<group>`** (Core's plugin namespaces, tipeline
  `apps/docs/internals/plugin-namespaces.md`): `tipeline/gmail` from hub.tipeline.com (this
  catalog's `hub.json` declares `"namespace": "tipeline"`), `local/gmail` when added by hand
  (`npm run sync`), `<hub namespace>/gmail` from any other hub. Same-group plugins from
  different sources install side by side. Workflow files here keep plain groups (`gmail`);
  Core pins each step to one installed plugin on install (the hub's own, else Tipeline's,
  else the only one; a file run or install from disk prefers `local/`). Only the same key
  in two folders is skipped ("Group conflict"). Core groups can't be reused; a group can't
  contain `/`.
- **Symlinked folders are skipped** (`readdirSync` `isDirectory()`), hence `npm run sync` copies.
- **Code changes need a Core restart.** The loader imports `index.mjs` without
  cache-busting, so a re-scan or hub update keeps the old module until
  `tipeline stop && tipeline start`. This is a Core bug, not fixed yet.
- Hub plugin install (`apps/core/src/hub/HubSyncService.ts`): verifies the item's
  `checksum` (`sha256:<hex>`) and signature, unzips into
  `~/.tipeline/plugins/hubs/<hub id>/<identifier>` (flat: `index.mjs` at the zip root), runs
  `npm ci --ignore-scripts` when it lists dependencies, loads it as `<hub namespace>/<group>`,
  and links it to the hub. Updates are offered only when the catalog `version` is higher.
  Remove (Plugins page, `tipeline plugin remove <key>`) moves the folder to
  `~/.tipeline/removed-plugins/`.
- Hub catalog item fields (`HubCatalogItem`): `type` (`task|app|plugin`), `identifier`,
  `name`, `description`, `author`, `version`, `updatedAt`, `file`, `checksum`, `image`,
  `group` (plugins: lets workflows that need a group find the plugin), and top-level
  `namespace` in `hub.json`.
- Hub apps reference workflows as `workflows: { alias: { hub: <workflow identifier> } }`;
  installing the app installs those workflows from the same hub.

## How workflows behave (gotchas found while building this repo)

- Params are rendered with LiquidJS. `{{ x }}` gives a string, `{= x =}` the raw value.
  Placeholders meant for a plugin (template documents) must be wrapped in
  `{% raw %}…{% endraw %}`.
- `{= _global.missing =}` resolves to an empty string; `api.auth` treats that as "no token"
  and signs in fresh.
- Writing to `_global.X` (as a `destination` or with `variable.set`) **fails if the global
  doesn't exist**; Core never creates it. That's why every workflow here saves the token in
  a separate `variable.set` step with `onError: continue`.
- Optional `date` variables leave out `value:`; `value: ''` fails validation. Date inputs
  hold a date-time; workflows here turn them into days with
  `new Date(d).toISOString().slice(0, 10)` in a `script.runScript` step, and use local
  today when empty.
- `script.runScript` takes `code` (a function body; `return` the result) and `context`
  (variables passed in by name); its result goes to `destination`.
- Variable types: `string, number, boolean, object, date, array, image, audio, video,
  dbConnection, sshConnection, browser, workbook, oauthToken`. Token globals use
  `oauthToken` ("OAuth Token" in the UI), which can be created with no value.
- Workflow meta needs `name` and `description`; `version` is semver.
- Write hub workflows the way `tipeline/apps/docs/assistant/findable-workflows.md` says:
  `Topic: what it returns` names, first paragraph says what comes back, synonyms in tags,
  labelled public inputs, `output: true` on `summary` + compact data, private working
  variables.

## Conventions in this repo

- One plugin per folder `plugins/<id>/`; `<id>` = hub identifier = install folder.
  Group = id without dashes (`google-sheets` → `googlesheets`).
- Each plugin: `index.mjs`, `package.json` (versions must match; with npm packages, a
  `package-lock.json` too: Core installs with `npm ci --ignore-scripts`), `test/<id>.test.mjs`
  (node:test + `scripts/test-helpers.mjs` `mockFetch`), `examples/<id>-demo.yml` (runs every
  action against a real account and cleans up). `image.png`: the service's official logo,
  512×512 transparent PNG (JPEG/WebP also work, SVG doesn't), declared as `image: 'image.png'`
  in the export; `pack` copies it to the hub's `images/plugin-<id>.png`.
- Plain `fetch`, no SDKs or dependencies unless unavoidable. Never bundle or minify.
- Same file shape in every plugin: header comment (what, install, auth, usage), small
  helpers (`requireParam`, `parseJsonParam`, `<service>Fetch` that throws
  `<API> error: <status> <statusText> - <provider message>`), shared param constants, then
  the export with `actions`, `params`, `returns`, `docs`.
- Errors: `<group>.<action>: "<param>" param is required` style, saying what to do.
- Accept what people paste: Google actions take URLs as well as IDs (`*IdOf` helpers).
- Plugins never do OAuth. Google and Microsoft actions take `accessToken`; workflows sign in
  with `api.auth`. Google token globals, one per product, same scope everywhere:
  `gmailToken` (gmail.modify), `googleSheetsToken` (spreadsheets), `googleDriveToken`
  (drive), `googleCalendarToken` (calendar), `googleDocsToken` (documents + drive).
  Microsoft (tenant `common`, `MICROSOFT_CLIENT_ID`/`MICROSOFT_CLIENT_SECRET`, private
  variable `microsoftToken`): `outlookToken` (Mail.ReadWrite Mail.Send), `outlookCalendarToken`
  (Calendars.ReadWrite), `oneDriveToken` and `excelToken` (Files.ReadWrite), `teamsToken`
  (Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send Chat.ReadWrite); every list
  also has User.Read and offline_access. README "Microsoft sign-in" has the table.
- Other services take their secret as a plain param read from `~/.tipeline/.env`; the
  names are in README "Other services' credentials".
- Hub workflows in `workflows/<id>.yml` (lowercase-dashes; the file name is the identifier),
  with `workflows/<id>.png` as the hub image (the logo of the plugin it uses).
  Apps in `apps/<id>.yml`. Demo workflows in `plugins/*/examples/` are never published.
- Bump versions for every published change; `publish` warns about changes without a bump.
- **Branches and releases:** `dev` is where items are built and tested (`publish:local`);
  `main` is production, the only branch a full `publish:hub` runs from. Every item lives on
  both; `hub-release.json` lists what goes to hub.tipeline.com (`plugins`, `workflows`,
  `apps`), and a full publish removes everything else from the hub. Never add an item to it
  that the user hasn't tested in Tipeline, **installed from the local hub** (`publish:local`,
  then install or update it in the app from the `local_folder` hub on `~/Tipeline/hub`), so
  the install and update path is tested before hub.tipeline.com gets it. Test every released
  workflow too, not only the plugin's demo. `check` makes sure released workflows' plugins and
  apps' workflows are released too.

## Creating a plugin

Follow these steps in order; a plugin isn't done until all of them pass.

1. **Check it's worth a plugin.** If Core already does it (`http`/`api.request`, `database`,
   `ssh`, `email`, `file`, ...), write a workflow instead. Confirm with the user which
   actions matter and whether they have an account to test with.
2. **Name it.** Folder `plugins/<id>/`, lowercase with dashes (`google-sheets`). Group =
   the id without dashes (`googlesheets`); letters and digits only; not a core group
   (`getAvailableGroups()` in `@tipeline/schemas`) and not used by another plugin here or on
   the user's machine (`sqlite3 ~/.tipeline/.database/tipeline.db 'select "group", path from plugin'`).
   If it clashes with something the user already has, ask before renaming anything.
3. **Write `index.mjs`** in the shape below. Rules:
   - Every action is `async (params, task) => result`, validates its own required params
     with `requireParam`, and returns plain JSON (objects/arrays/strings), simplified to
     what a workflow needs: ids, names, links, dates as ISO strings. No raw API envelopes
     unless the action is a raw escape hatch.
   - Every action has an entry in `params`, `returns` and `docs` (description + a YAML
     `example` that passes the schema; `check` validates it).
   - Credentials come in as params (`accessToken`, `auth`, `apiKey`). Never do OAuth,
     never read env vars or files for secrets inside the plugin.
   - Plain `fetch` only. A dependency needs a real reason; if one is needed, import it
     lazily inside the action that uses it, so the rest of the plugin still loads without it.
   - One `<service>Fetch` helper adds auth headers and throws
     `<API name> API error: <status> <statusText> - <provider's message>`.
   - Param errors: `<group>.<action>: "<param>" param is required` or a sentence saying
     what to pass instead.
   - Accept what people paste: URLs as well as IDs (an `idOf` helper), comma/newline lists
     as well as arrays (`parseList`), JSON strings as well as objects (`parseJsonParam`).
   - Booleans can arrive as `'true'`/`'false'` strings: compare with `isTrue`.
     For three-way choices (auto/yes/no), use a string `enum`, not a boolean, because the
     builder may send `false` for an untouched switch.
   - File paths: relative paths resolve against the workflow file (`task.getFilePath()`),
     never overwrite an existing file unless that's the action's point, and a missing
     `path` returns a `data:` URI instead of writing.
   - Destructive actions are explicit: trash by default, permanent delete only behind a
     `permanent` switch; never email or notify anyone unless a param says so.
   - Paginate list actions up to a `maxResults` param with a sensible default and cap.
   - No bundling, no minifying, readable code with comments on the non-obvious parts.
4. **Write `package.json`:** `name: tipeline-plugin-<id>`, `version` equal to the export's,
   `"private": true`, `"type": "module"`, `"main": "index.mjs"`, `"dependencies": {}`.
   Required even with no dependencies: hub installs run `npm install`. Plus the manifest
   Core reads without running the code: `"tipeline": { "group", "name", "permissions": {
   "network": [hosts] | "workflow" | "any", "files": false | "workflow" | "read" | "write",
   "programs": bool } }` (tipeline `apps/docs/hub/plugins.md#permissions`). `check` requires
   it and compares it with the code: group and name as exported, `files` if it imports
   `node:fs`, `programs` if `node:child_process`, every API-URL constant's host in `network`.
   Declare exactly what it uses: Desktop shows it before install, and an update that declares
   more waits for the user's review. Core runs each turned-on plugin in its own locked process
   (files and programs enforced; on macOS also the system sandbox, where `network` is enforced:
   an undeclared host fails the step): with `"files": "workflow"`, mark every param
   that names a local file `file: 'read'` or `file: 'write'`, or the plugin can't open it
   (`check` requires marks when it declares `"workflow"`).
5. **Write `test/<id>.test.mjs`** with `node:test` and `mockFetch` from
   `scripts/test-helpers.mjs`. Cover at least: the URL/method/body each important action
   sends, input handling (URLs, lists, JSON strings), pagination, error messages, and any
   logic of its own (mapping, dates, MIME building). Use `tempDir()` for file actions.
6. **Write `examples/<id>-demo.yml`:** runs every action against a real account, names
   what it creates "Tipeline test …", cleans up after itself, ends with a `system.message`
   that sums up the results, and says in its description what it leaves behind and how to
   set up credentials.
7. **Optionally write hub workflows** in `workflows/` following the findable-workflows
   rules above, and say in their description which plugin (name + group) they need.
8. **Verify:** `npm test` and `npm run check -- --cli` pass with 0 errors and 0 warnings.
9. **Install and publish:** `npm run publish:local`, then install it in the app from the
   local hub (`tipeline hub list` shows it; add it with `tipeline hub add "Local Hub"
   local_folder ~/Tipeline/hub` if missing). `npm run sync -- <id>` is only for quick
   iteration; the local-hub install must pass before a release. Tell the user to turn it on under Plugins (and restart Core if an older
   copy was loaded), and give them the demo command:
   `tipeline workflow run plugins/<id>/examples/<id>-demo.yml -v`.
10. **Update the docs:** add the plugin to README.md's plugin table (and demo table), and to
    "Status" here. Add a token/credential row if it introduces one.

Skeleton (copy `plugins/google-sheets/index.mjs` for a complete real example):

```js
/**
 * <Service> plugin — <what it does, in one sentence>, via the <API name and version>.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/<id>. No npm dependencies.
 *
 * Auth: <what credential each action takes and how a workflow gets it>.
 *
 * Usage in a task YAML: see plugins/<id>/examples/<id>-demo.yml
 */

const API_URL = 'https://api.example.com/v1';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`<group>.${actionName}: "${name}" param is required`);
  }
  return value;
}

async function serviceFetch(url, token, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      message = JSON.parse(body).error?.message ?? body;
    } catch {
      // not JSON — keep the raw body
    }
    throw new Error(`<Service> API error: ${response.status} ${response.statusText} - ${message}`);
  }
  return response;
}

const TOKEN_PARAM = { name: 'accessToken', type: 'string', label: 'Access Token', required: true };

export default {
  group: '<group>',
  name: '<Service>',
  description: '<One sentence: what people can do with it.>',
  author: 'Tipeline',
  version: '1.0.0',

  actions: {
    async listThings(params) {
      const accessToken = requireParam(params, 'accessToken', 'listThings');
      const response = await serviceFetch(`${API_URL}/things`, accessToken);
      return ((await response.json()).items ?? []).map(({ id, name, url }) => ({ id, name, url }));
    },
  },

  params: {
    listThings: [TOKEN_PARAM],
  },

  returns: {
    listThings: 'array',
  },

  docs: {
    listThings: {
      description: 'Lists the things, with id, name and url.',
      example:
        "- group: <group>\n  name: listThings\n  params:\n    accessToken: '{{ token.access_token }}'\n  destination: things",
    },
  },
};
```

## Integration roadmap

**All 12 rows below are built, unit-tested only** (README "Status" tracks which have run
against the real service). The next job is running each demo against the real service and
fixing what breaks. Kept for the gotchas and as the model for the next batch: build the
easiest to set up and test first, ask which accounts the user has, and check the provider's current API docs first (these APIs change: versions, deprecations).

API versions targeted: GitHub `2026-03-10`, Notion `2026-03-11` (data sources + Markdown
endpoints), HubSpot date-versioned paths `/crm/objects/2026-09/…`, Jira enhanced search
`/rest/api/3/search/jql`, Graph v1.0, Twilio 2010-04-01, Discord v10, Stripe unpinned
(account default).

| # | Plugin (`id` / group) | Sign-in (plugin param) | Test account | First actions |
|---|---|---|---|---|
| 1 | `telegram` / `telegram` | Bot token from @BotFather (`botToken`) | Any Telegram account, free | sendMessage (Markdown/HTML, buttons), sendPhoto, sendDocument, editMessage, deleteMessage, getUpdates |
| 2 | `slack` / `slack` | Bot token `xoxb-…` from a Slack app (`botToken`) | Free Slack workspace | sendMessage (text + blocks), replyInThread, updateMessage, listChannels, getChannelHistory, uploadFile, addReaction, findUserByEmail |
| 3 | `discord` / `discord` | Webhook URL (`webhookUrl`) for posting; bot token (`botToken`) for the rest | Free Discord server | sendWebhookMessage (embeds, files), sendMessage, listChannels, getMessages, addReaction, createThread |
| 4 | `github` / `github` | Fine-grained personal access token (`token`) | Free GitHub account + a test repo | createIssue, searchIssues, updateIssue, addComment, listPullRequests, getFile, createOrUpdateFile, createRelease, triggerWorkflow, listWorkflowRuns |
| 5 | `notion` / `notion` | Internal integration token (`token`); pages/databases must be shared with the integration | Free Notion workspace | search, queryDatabase, createPage (with properties), updatePage, getPageContent (as text/Markdown), appendContent, archivePage |
| 6 | `airtable` / `airtable` | Personal access token (`token`) with data.records:read/write, schema.bases:read | Free Airtable plan | listRecords (formula, view), getRecord, createRecords, updateRecords (with upsert), deleteRecords, listBases, getBaseSchema |
| 7 | `trello` / `trello` | API key + token (`apiKey`, `token`) | Free Trello account | listBoards, listLists, listCards, createCard, updateCard, moveCard, addComment, addChecklist |
| 8 | `jira` / `jira` | Site URL + email + API token as Basic auth (`siteUrl`, `auth` from `api.basicAuth`) | Jira Cloud free (up to 10 users) | searchIssues (JQL), getIssue, createIssue, updateIssue, transitionIssue, addComment, assignIssue |
| 9 | `hubspot` / `hubspot` | Private app access token (`token`), no OAuth needed | Free HubSpot CRM | searchContacts, createOrUpdateContact (by email), getContact, createDeal, updateDealStage, searchCompanies, createNote, associate |
| 10 | `stripe` / `stripe` | Secret key, test mode `sk_test_…` (`secretKey`) | Free Stripe account, test mode | searchCustomers, createCustomer, createPaymentLink, listPayments, createInvoice (+ finalize/send), listSubscriptions, createRefund |
| 11 | `twilio` / `twilio` | Account SID + auth token (`accountSid`, `authToken`) | Twilio trial (free credit) | sendSms, sendWhatsApp, listMessages, getMessage, makeCall (spoken text) |
| 12 | Microsoft 365: `outlook`, `outlook-calendar`, `onedrive`, `excel`, `teams` | OAuth with `api.auth` against login.microsoftonline.com (`accessToken`), like Google | Azure app registration; a personal Outlook account covers mail/calendar/OneDrive/Excel, Teams needs a work or school account | Mirror the Google plugins: mail like `gmail`, calendar like `google-calendar`, files like `google-drive`, workbook rows like `google-sheets`; Teams: sendChannelMessage, sendChatMessage, listChannels |

Gotchas to plan for:

- **Slack:** `files.upload` is retired; upload with `files.getUploadURLExternal` +
  `files.completeUploadExternal`. The bot must be invited to a channel to post there.
  Token Rotation must stay off (tokens expire after 12 hours and it can't be undone for the
  app). Button clicks need a public request URL, so `slack-ask-approval` polls reactions
  (`getReactions`), like the Discord one. Bots can archive channels but not delete them.
- **Telegram:** `getUpdates` doesn't work while a webhook is set, and each update is
  returned until a later call passes `offset`.
- **GitHub:** send `X-GitHub-Api-Version`; file contents are base64 and updates need the
  file's current `sha`.
- **Notion:** send the `Notion-Version` header. Newer API versions split databases into
  "data sources", so check which version to target. Page content is blocks, not text:
  convert to and from Markdown in the plugin.
- **Airtable:** max 10 records per write request and 5 requests per second per base;
  batch and pace inside the action.
- **Jira:** descriptions and comments use Atlassian Document Format (JSON). Accept plain
  text or Markdown and convert.
- **Stripe:** request bodies are form-encoded (`a[b]=c`), not JSON. Only use test keys in
  demos.
- **Twilio:** trial accounts can only text verified numbers; WhatsApp needs the sandbox.
- **Microsoft Graph:** Excel calls need a workbook session for writes; personal and work
  accounts expose different features.

Credentials for these: plugins take the secret as a plain param. Workflows read it from
`~/.tipeline/.env` (`{{ _env.SLACK_BOT_TOKEN }}`, `TELEGRAM_BOT_TOKEN`, `GITHUB_TOKEN`,
`NOTION_TOKEN`, `AIRTABLE_TOKEN`, `TRELLO_API_KEY` + `TRELLO_TOKEN`, `JIRA_SITE_URL` +
`JIRA_EMAIL` + `JIRA_API_TOKEN`, `HUBSPOT_TOKEN`, `STRIPE_SECRET_KEY`, `TWILIO_ACCOUNT_SID` +
`TWILIO_AUTH_TOKEN`). Added while building: `TELEGRAM_CHAT_ID`,
`DISCORD_WEBHOOK_URL`, `DISCORD_BOT_TOKEN`, `TWILIO_FROM`, `MICROSOFT_CLIENT_ID` +
`MICROSOFT_CLIENT_SECRET`, and demo-only test targets (listed in the README).

Logos: Commons had full-colour icons for Telegram, Slack, GitHub, Notion and the 2025
Microsoft set; the rest (Discord, Airtable, Trello, Jira, HubSpot, Stripe, Twilio) are
Simple Icons (CC0) in the brand colour. Rendered to 512×512 with `@resvg/resvg-js` in a
scratch folder (not a repo dependency). `outlook-calendar` uses the Outlook icon.

Later candidates: Dropbox, Asana, ClickUp, Todoist, monday.com, Mailchimp, Shopify,
WooCommerce, Zoom, YouTube, WhatsApp Business (Meta Cloud API). Skip what Core already
covers: `http`/`api.request`, `database`, `ssh`, `email`, `ai`.

## Scripts

| | |
|---|---|
| `npm run check [-- --cli] [-- --strict]` | Static validation using `../tipeline/packages/schemas/dist` (override with `TIPELINE_REPO`); `--cli` adds `tipeline workflow validate` per YAML (needs a running Core); `--strict` fails on warnings (CI uses it). Run before handing work back. |
| `npm test` | Unit tests. |
| `npm run sync [-- <id>…]` | Copy plugins into `~/.tipeline/plugins/`. |
| `npm run pack` | Build `dist/hub/`. |
| `npm run publish:local` | Pack + merge into `~/Tipeline/hub`. `--dry-run` via `node scripts/publish.mjs --hub <dir> --dry-run`. |
| `node scripts/signing-key.mjs [--show]` | Creates the release signing key (passphrase-encrypted, default `~/.tipeline-signing/hub-signing-key.json`, or `TIPELINE_SIGNING_KEY`), or prints its public key for `hub-keys.json` and Core's `apps/core/src/hub/officialHub.ts`. |
| `npm run publish:hub [-- <id>…]` | Pack + write the items on `hub-release.json` (new versions and page data) into `../tipeline-hub` (`scripts/hub-data.mjs` works out the page data). Nothing goes live until it's merged there. Maintainer only (needs `../tipeline-hub` checked out, and merging there is what releases), and only after the items were tested in Tipeline. Signs every item it leaves on the hub, so it asks for the signing key's passphrase on a terminal: the maintainer runs it, not Claude (`--dry-run` needs no key). Core refuses unsigned items from hub.tipeline.com. |

`scripts/lib.mjs` holds the shared paths and loaders; `scripts/release.mjs` reads and checks `hub-release.json`; `check.mjs` also validates each
plugin's docs examples and every plugin step in every YAML against that action's schema.

## Status

- 23 plugins (versions in each `index.mjs`) and 38 hub workflows and 1 app (`drupal-ops`), listed in README.md. `hub-release.json` lists `drupal` (1.0.4, first released 2026-11-20; 1.0.4 adds
  its setup guide), `drush` (1.0.0, 2026-11-22), `google-drive` and `google-docs` (1.0.0,
  2026-11-24), `gmail` (1.1.1, first released 2026-11-25), `google-calendar` (1.1.0, 2026-11-28), `google-sheets` and `telegram` (1.1.0, 2026-11-29; telegram has a setup guide), `discord` (1.1.0, first released 2026-12-06 with a setup guide; 1.1.0 on 2026-12-12 adds n8n's remaining operations), `slack` (1.1.0, first released 2026-12-12, with a setup guide and app manifest), `github` (1.1.0, first released 2026-12-14, 42 actions with a setup guide) and the workflows `drupal-login-link` and `drupal-health-summary` (1.0.0, 2026-11-24),
  `drupal-database-backup`, `drupal-files-backup` and `drupal-restore-backup` (1.0.0, 2026-11-25;
  the restore needs Core's fix for resuming approved runs with empty live variables),
  `gmail-unread-emails` (1.0.1, 2026-11-27), and `telegram-send-message` and
  `telegram-ask-approval` (1.0.0, 2026-11-29), `discord-ask-approval` and `slack-ask-approval` (1.0.0, 2026-12-12), `slack-send-message` (1.0.1, 2026-12-12), `github-open-issues` (1.0.0, 2026-12-14), and on 2026-12-15 `drush` 1.0.3, `drupal-database-backup` 1.1.0 and the new `drupal-config-drift` and `drupal-security-updates` (1.0.0).
- All unit tests and `check` pass; CI (`.github/workflows/ci.yml`) runs `check --strict` and
  `npm test` against tipeline `main` on every push and pull request.
- **Only `drupal`, `drush`, `google-drive`, `google-docs`, `gmail`, `google-calendar`,
  `google-sheets`, `telegram`, `discord`, `slack` and `github` have run against the real service** (tested by the
  maintainer, 2026-11-20, 2026-11-22, 2026-11-24, 2026-11-25, 2026-11-28 and 2026-11-29,
  google-sheets 1.1.0; telegram 1.1.0 on 2026-11-29; discord 1.0.0 on 2026-12-06, and 1.1.0's demo, all 23 actions with moderation, on 2026-12-12, as were the approve, decline and timeout paths of the `discord-ask-approval` workflow; slack 1.1.0's demo, all 27 actions, on 2026-12-12 against the maintainer's test workspace, and the approve, decline and timeout paths of `slack-ask-approval`; github 1.1.0's demo, all 42 actions, on 2026-12-14 against a private test repository, from the CLI by Claude and in the desktop app by the maintainer, who also sent a real organization invite); the other 12, the other Google
  plugins included, are unit-tested only. Expect fixes from their first real runs.
  README "Status" is the record of which ones have.
- 2026-12-15 release (`npm run publish:hub -- drush drupal-config-drift drupal-security-updates
  drupal-database-backup`): `drush` 1.0.3 fixes `securityCheck` (Composer 2.7 exit codes, sparse
  advisory lists, pre-release versions read as Composer does, no duplicate advisories) and
  `download` into an existing folder, which failed under plugin permissions. Tested against a
  local copy of the maintainer's site by Claude from the CLI and by the maintainer in the app,
  installed from the Local Hub (database backup: three runs with Google Drive retention).
- 2026-12-15 evening release (by name): the folder fix in `drush` 1.0.4, `google-drive` and
  `google-docs` 1.0.2, `github` 1.1.1, `telegram` 1.1.2 (only drush ran for real; `onedrive` 1.0.2 has
  it too but isn't released), and the Drupal workflows `drupal-restore-backup` and
  `drupal-health-summary` 1.1.2, `drupal-files-backup`, `drupal-login-link` and
  `drupal-database-backup` 1.1.1, `drupal-config-drift` and `drupal-security-updates` 1.0.1 (site
  inputs, "~" key paths). The maintainer ran every Drupal workflow in the app against a Docker dev site,
  installed from the Local Hub. Everything on `hub-release.json` is now at its repo version, so a full
  `publish:hub` is fine again (its dry run flags `discord`, `gmail` and `slack` as changed at the same
  version, but the files in their zips match the hub's; only the packing differs). Needs tipeline's plugin update check fix (PR #33) in a Core release, or
  Core holds these plugin updates back as breaking.
- 2026-12-16 release (by name): the new workflow `drupal-deploy`
  1.0.0 (fast-forward deploy with approval, database backup, maintenance mode, `drush deploy`, page checks,
  and rollback of code, packages and database) and `drush` 1.0.6 (maintenance mode read right on Drush 13.7,
  where it always said "off"; `status` drops `db-password`, which ended up in run history). Tested against
  the Docker staging site (`stage.tico-guide.drt`, SSH on 127.0.0.1:2223, a local bare repo as the remote):
  by Claude from the CLI (refusals, backup failure, deploy, up to date, composer and `drush deploy`
  rollbacks) and by the maintainer in the app from a clean `~/.tipeline`, installed from the Local Hub
  (up to date, reject, approve). Not run for real: the approval timeout, and a rollback set off by a broken
  page (Core can't reach `.localhost` sites).
- 2026-12-16 release (by name, catalog https://github.com/tipeline/tipeline-catalog/pull/36 and
  https://github.com/tipeline/tipeline-catalog/pull/37, hub https://github.com/tipeline/tipeline-hub/pull/28):
  `drupal-deploy` 1.1.0, `drupal-health-summary` and `drupal-restore-backup` 1.1.3, `drupal-database-backup`,
  `drupal-files-backup` and `drupal-login-link` 1.1.2, `drupal-config-drift` and `drupal-security-updates`
  1.0.2. Tested by Claude only, from the CLI, not in the app. Every Drupal workflow takes
  `host:port` in "SSH host", the database backup and restore remove the empty dated folder Drush leaves in
  `~/drush-backups`, and `drupal-deploy` 1.1.0 keeps the newest N before-deploy backups (default 10). Run by
  Claude from the CLI against staging on port 2223: health summary, config drift, security updates, database
  backup, and a deploy with retention. Also run on 2026-12-16, the same way: files backup (2.0 GB, no Drive),
  restore installed from the Local Hub and approved from the CLI (database, files with "Remove files not in the
  backup", and undoing a database restore with its before-restore file), and login link (unknown address, then
  a real email to the staging admin). Installing the restore requires a Google Drive plugin even when it doesn't
  restore from Drive.

## Open follow-ups

- Every Drupal workflow takes the site as inputs (site address, SSH host, user, key file,
  project folder), each falling back to its `DRUSH_*` value in `~/.tipeline/.env`, so one
  workflow serves many sites and a future Drupal app can pass the site in. Key passphrases
  still come only from `DRUSH_SSH_PASSPHRASE`; decide per-site secrets before the multi-site
  loop.
- Plugins that save a file create its folder with an `ensureFolderFor` helper: with
  `"files": "workflow"` Core grants read on the file only and write from the first missing
  folder, so Node refuses `mkdirSync` (even recursive) on an existing folder, and `stat` on a
  missing one. The helper tries `mkdirSync` and takes `ERR_ACCESS_DENIED` as "already there".
  Test it with `runUnderFileGrants` from `scripts/test-helpers.mjs`, which runs an action
  under Core's grants. In `drush` 1.0.4, `google-drive` and `google-docs` 1.0.2, `onedrive`
  1.0.2, `github` 1.1.1 and `telegram` 1.1.2 (drush 1.0.3 fixed existing folders but broke
  new ones).
- Core, found with `drupal-deploy` (fixed on tipeline branch `fix/core-drupal-deploy-findings`, unit-tested,
  not merged or released): values from `_env` were masked before an approval but shown in plain text in the
  steps after the run resumes; a workflow installed from a file pinned its steps to `tipeline/<group>` even
  when that plugin was off and another of the group was on.
- Run every other demo against a real account and fix what breaks (the other Google ones too).
- Next integrations: the "Later candidates" under [Integration roadmap](#integration-roadmap).
- Released 2026-12-17 (catalog https://github.com/tipeline/tipeline-catalog/pull/39, https://github.com/tipeline/tipeline-catalog/pull/40
  and https://github.com/tipeline/tipeline-catalog/pull/41, hub https://github.com/tipeline/tipeline-hub/pull/29): workflow
  `drupal-update-pull-request` 1.0.1. Reads composer.json/composer.lock from GitHub, runs `composer audit` and `composer update -W --no-install`
  in a temporary folder on the server (no GitHub access needed there), commits composer.lock to
  `tipeline/drupal-updates-<date>` and opens a PR. Run by Claude from the CLI against staging and the real repo
  (`jdeg/ticoguide` PR #1: 73 packages, 187 advisories); the "already open" path too. 1.0.1 (messages on
  `flow.stop`) ran in the app from the Local Hub, "no advisories" path. Not run:
  "nothing changed", `packages: all` / a list. Composer 2.7 has no `audit --abandoned`.
- `drupal-update-pull-request` 1.0.2–1.0.3 (not released): `--no-plugins` skipped Composer's allow-plugins check, so
  PR #1 (core 11.5) brought `symfony/runtime`, a plugin `composer.json` doesn't mention, and the staging deploy
  failed at `composer install` (rolled back fine). 1.0.2 lists such plugins (`newPlugins`), opens the PR as a
  draft and puts a warning first. Run by Claude from the CLI against a temporary base branch at the old commit.
- Deploying jdeg/ticoguide PR #1 (Drupal core 11.3.5 → 11.5.1) to staging, 2026-12-17 (deployed at 7e838672 after the fixes below and the site changes), found (not released):
  `drupal-deploy` 1.1.2 runs `drush deploy` through `ssh.exec` so its error shows (the Drush plugin throws and
  `onError: continue` drops the error); `COLUMNS=500` for Composer and Drush; the rollback refreshes Git's index
  before `git reset --keep` ("not uptodate") and marks Composer plugins the old composer.json blocks as `false`
  for its `composer install`; "auto" runs Composer when the commits touch Composer-installed folders, and first
  removes package folders whose tracked files the commits delete (Git leaves them half empty, Composer then skips
  them). `drupal-update-pull-request` 1.0.3 also updates `drush/drush` with core (Drush 13.7 can't run deploy hooks
  on Drupal 11.5; 13.8.1 can) and tells you to export config after a new core minor version. The site needed:
  `symfony/runtime` in allow-plugins, config exported after `updatedb`, contrib folders no longer tracked, Drush 13.8.1.
- New, not released (2026-12-17, branch `feat/drupal-error-alert-admin-audit`): workflows `drupal-error-alert`
  (dblog entries of at least Error in the last N minutes, grouped, ignorable types, alert + email, resolves when
  quiet) and `drupal-admin-audit` (user 1 and every role that's admin or has a powerful permission; flags new,
  unexpected, unused or never-used admins; alert + email). Both read with `drush php:eval` (watchdog:show dates have
  no year). Run by Claude from the CLI against staging: errors with test criticals (alert, then ignored → resolved),
  audit with defaults, a temporary admin account, and nothing to flag. Then installed from the Local Hub and run
  as saved runs (with `drupal-deploy` 1.1.2 and `drupal-update-pull-request` 1.0.3): all four completed, alerts in
  Needs you. On `hub-release.json`. Not run: email, clicking through the desktop app.
- Released 2026-12-17 (catalog https://github.com/tipeline/tipeline-catalog/pull/46 and https://github.com/tipeline/tipeline-catalog/pull/47,
  hub https://github.com/tipeline/tipeline-hub/pull/31): workflow `drupal-sync-to-staging` 1.0.0.
  Checks both sites, asks for approval, backs up staging's database, copies the live database (and optionally the
  files) through this computer, puts staging's own database back if the import fails, then `drush sql:sanitize`
  (default on) and `drush deploy` or a cache rebuild. The live site falls back to `DRUSH_*`; staging is always typed
  in; refuses the same site/database. No drush plugin change (`drush.run sql:sanitize`). Run by Claude, installed
  from the Local Hub (dev site → staging): database with deploy (copied and sanitized; `drush deploy` failed on a
  real config difference and the run said so), database + files with "remove extra" and cache (synced). Staging
  then put back with the restore workflow. Then run by the maintainer in the desktop app from the Local Hub (database,
  sanitize, cache: synced, 350 nodes, sanitized emails; staging put back afterwards). On `hub-release.json`. Not run:
  the import-failure rollback.
- Core bug, found with it: `fileGrantsFor` grants a file param's **real** path (`/private/var/…`), but the plugin
  opens the path it was given (`/var/…`) and Node's permission check doesn't resolve symlinks, so any plugin file
  under a symlink (macOS `TMPDIR`, `/tmp`) is refused ("Access to this API has been restricted"). Fix in
  tipeline `apps/core/src/plugin/PluginHosts.ts`: grant both paths. Workflows keep scratch files in `~/.tipeline/tmp`.
- Core bug: `flow.stop` with no `params` fails in the app with "Required" (`FlowActions.stop` validates
  `undefined`; runs from a file pass `{}`, so the CLI misses it). Give every `flow.stop` a `message`;
  `drupal-update-pull-request` 1.0.1 does. Fix in tipeline: `params ?? {}`.
- Workflow `drupal-patch-pull-request` (started 2026-12-20, branch `feat/drupal-patch-pull-request`; 1.0.2 on `hub-release.json`
  2026-12-22). 1.0.0:
  Takes a drupal.org issue (link or number), one merge request or a patch file link; the server looks up the issue
  (api-d7 for title, status, project, files; git.drupalcode.org's API for merge requests from the issue fork
  `issue/<project>-<nid>`, merged ones skipped) and tries open MRs, then the newest patch files (no interdiffs), then
  closed MRs, with `git apply --check` after a `composer install` in a temporary folder. The first that applies is saved
  to `patches/` (never linked: MR diffs change), listed in composer.json `extra.patches` (or the patches file),
  `composer update --lock`, then composer-patches applies it and a reverse `git apply --check` makes sure it did:
  `composer patches-repatch` (2.0.0) **exits 0 when a patch fails**; 1.x needs `COMPOSER_EXIT_ON_PATCH_FAILURE=1`.
  A site without composer-patches gets `^2.0` and `allow-plugins`. One PR per issue, stops if the site already has a
  patch from it. Run by Claude with the scripts in Node and the server steps over SSH against staging (core issue
  2869592: six files that don't apply, then MR !17571; admin_toolbar MR !184 on top, and on a composer-patches 1 site;
  already patched; no candidate applies). Then run by Claude from the CLI against staging and `jdeg/ticoguide`:
  admin_toolbar MR !184 as draft https://github.com/jdeg/ticoguide/pull/4 (4 files, one commit each; closed and its
  branch deleted afterwards), and a second run stopped at "already open". `forEachLoop`'s `currentItem` must be a
  declared variable. Not run: in the desktop app, from the Local Hub.
  1.0.1 (2026-12-21): some projects (honeypot, field_group) moved their issues to GitLab work items on
  git.drupalcode.org, numbered on from drupal.org's nodes, so **a number can be another project's drupal.org issue**
  (honeypot's 3610712 on GitLab is a commerce_ifthenpay issue on drupal.org). With a project hint (GitLab or drupal.org
  link, or "Package") it looks on GitLab first (`/issues/<n>`, `related_merge_requests`, patch links in notes; status
  from `state::`/`why::` labels), and refuses a drupal.org issue of another project. Run by Claude with the Node
  harness against staging: honeypot #3610712 MR !73 and easy_breadcrumb #3493554 MR !139 apply; field_group
  #3625552 MR !171 doesn't apply to 4.0.0.
  1.0.2: a base branch that doesn't exist (or no composer.json) is explained instead of a bare GitHub 404.
  The maintainer ran 1.0.2 in the desktop app, installed from the Local Hub, against staging and `jdeg/ticoguide`:
  easy_breadcrumb #3493554 MR !139 as draft https://github.com/jdeg/ticoguide/pull/5 (kept open). Checks that a patch
  applies, not that the patched module works: that's the PR's review and a staging deploy.
- Released 2026-12-22 (catalog https://github.com/tipeline/tipeline-catalog/pull/54 and https://github.com/tipeline/tipeline-catalog/pull/55,
  hub https://github.com/tipeline/tipeline-hub/pull/34): workflow `drupal-patch-check` 1.0.1 with `drupal-patch-pull-request` 1.0.3. 1.0.0: reads every
  patch from the server's project folder (composer.json `extra.patches` and the patches file, no GitHub), looks up
  each patch's issue (drupal.org, or GitLab first for the package's project; MR state from merge request links and
  this catalog's `-mr-<n>` file names), runs `composer install --no-plugins` in a temporary folder (so packages are
  as released and composer-patches doesn't run), checks each patch forwards (git, then `patch -f` for fuzz) and
  backwards (git only: "already in"), then `composer update` of the patched packages (core with `drupal/core-*`)
  and checks again. Status per patch: broken, remove, blocks update, remove on update, changed (patches.lock.json
  checksum), ok; alert critical/warning, resolved when fine; optional email. **`patch --batch` takes a patch
  that looks already applied as reversed and "applies" it**: use `-f`. `drupal-patch-pull-request` 1.0.3 has that
  fix too; run by Claude from the CLI only (PHP linted; field_group #3625552, no candidate applies, no PR),
  released with the patch check on the maintainer's go without an app run.
  Run by Claude from the CLI against staging (port 2223) with fixture folders
  in `/root/tipeline-patch-fixture*` (PR #5's files plus crafted token/admin_toolbar/honeypot patches, a core and
  a honeypot MR link, a missing file, a package not installed, a changed checksum): every status, updates off,
  no patches, composer-patches not installed, all fine, a wrong folder. Not run: email, in the desktop app,
  from the Local Hub. 1.0.1 (and `drupal-patch-pull-request` 1.0.3): GitLab's `state::rtbc` reads "RTBC", not "Rtbc".
  The maintainer then ran 1.0.0 and 1.0.1 in the desktop app (2026-12-22), installed from the Local Hub, against the
  main fixture: every status, RTBC, the alert raised and then updated. On `hub-release.json`.
- New, merged into dev (2026-12-23, https://github.com/tipeline/tipeline-catalog/pull/56), not released: workflow `drupal-broken-links` 1.0.0, the first
  content workflow. One `drush php:eval` reads the links in text, text-with-summary and link fields of nodes, terms,
  blocks, menu links and paragraphs (a paragraph counts for the page it's on; one from an older revision is skipped),
  every translation, published only unless asked. Links to the site are checked inside Drupal: path validator (aliases,
  language prefixes, routes), `redirect` module, public/private files on disk (image-style copies by their original),
  unpublished or deleted targets, `entity:` links. Links to other sites: Guzzle Pool from the server, 10 at a time,
  taking turns between hosts, GET dropped after the headers; a host that refuses 3 times with no success (403, 429) isn't
  asked again; "unable to verify the first certificate" (a missing intermediate, which browsers work around) is retried
  without verification. 401/403/429 go to "Couldn't check", not broken. Alert warning, resolved when clean; optional
  email. Run by Claude from the CLI against staging (port 2223): 383 links in 4 seconds, 24 broken, each checked by hand
  (15 internal 404s, 8 sinac.go.cr 404s, a dead domain); Expedia and Viator refuse link checkers. Then a temporary node
  and menu links with crafted links (unpublished, deleted, missing file, existing file and style copy, www and http
  addresses, `entity:` link, 410, expired certificate, ignored), "include unpublished", external off, the clean path
  (alert resolved, then raised again), a wrong folder. Test content deleted. The maintainer then ran it in the desktop
  app (2026-12-23), installed from the Local Hub, against staging. On `hub-release.json`. Not run: email.
- New, not released (2026-12-23, branch `feat/drupal-ops-broken-links`):
  `drupal-check-all-sites` 1.7.0 adds "Check links too" (`checkLinks`, off by default: links to other sites make it
  slow on big sites). It runs the broken links PHP per site and adds `brokenLinks` and `brokenLinkPages` to each row
  (null when off), a warning, and `totals.brokenLinks` (sites with broken links). The PHP is a copy of
  `drupal-broken-links`'s `CHECK_PHP` (a hub workflow can't call another); `test/shared-code.test.mjs` fails when
  the two differ. App `drupal-ops` 1.11.0: a "Broken links" check button on the Site page (runnable `brokenLinks`,
  the row's settings), every button waits for it, and "Broken links" in the Sites table's row details. The app's
  "Check all sites" leaves links off; a scheduled run with it on fills the figure in. Run by Claude from the CLI:
  check-all-sites with a JSON list (staging and dev, links on: 24 broken links on 14 pages each, 19 s; links off:
  the step skipped; list only). The app passes `check` and Core's `parseAppSource` (hub refs resolved). The maintainer
  then installed app 1.11.0 and check-all-sites 1.7.0 in the desktop app from the Local Hub (2026-12-23) and ran the check
  with links on (both Docker sites: 24 broken links on 14 pages). Desktop issues it found, fixed in tipeline
  https://github.com/tipeline/tipeline/pull/49 (merged into dev, not in a Core release): the Apps list didn't say which
  hub an app came from (two Drupal Ops read the same), "Plugins it needs" read as if a kept plugin weren't installed,
  and a boolean input's label always said "True".
- New, not released (2026-12-23, branch `feat/drupal-import-from-sheet`): workflow `drupal-import-from-sheet` 1.0.0
  with `drupal` 1.1.0. Creates and updates nodes from a Google Sheet's rows: columns matched to fields by name or
  label, or by "Columns to fields"; a row finds its node by the link the last run wrote back, else by "Key column"
  (a field such as an SKU, or Node ID); only changed fields are PATCHed; dry run on by default; link and status
  written back (null cells keep what they had). Field types come from `field_config`/`field_storage_config` (config
  entities can't be filtered in JSON:API, so every page is read) and, for accounts that can't read them, are guessed
  from one existing node. References by name, title or ID (terms, content, users, media; new terms when the field
  auto-creates), no images/files/paragraphs. `drupal` 1.1.0 adds `returnErrors` to every action: a site error comes
  back as `{ error, status }` instead of failing the step, because `onError: continue` loses the message.
  `test/drupal-import-from-sheet.test.mjs` runs the workflow's scripts against a fake JSON:API site. Run by Claude
  with a Node harness (the real plugin actions and the workflow's own scripts, not Core) against staging's hotel type
  and a "Tipeline test" sheet: dry run, import (decimals, integer, date, links, existing and new amenity terms,
  destination by title, required Body caught), re-run unchanged, price edit, key match after clearing a link,
  Drupal's 422 written to the sheet, a deleted node. Test nodes and term deleted. Staging now has `jsonapi` and
  `basic_auth` on, JSON:API writable and an administrator `tipeline_import` (config drift will show it). **Core can't
  reach staging**: Node doesn't resolve `*.localhost`, and plugin hosts get no `NODE_EXTRA_CA_CERTS`
  (`hostEnv` in `PluginHosts.ts`), so Caddy's local CA isn't trusted; staging's plain HTTP port forwarded to 127.0.0.1 works. The maintainer ran
  1.0.0 in the desktop app from the Local Hub (dry run, import); its update failed: an op with no relationship changes
  had `relationships: null`, and Core can't render null into `{= op.relationships =}`, so the plugin got the template
  text. 1.0.1 always sends objects, and marks `drupalAuth` `secret` (the Basic header was in run history in plain
  text; `jira-issues` 1.0.1 and the drupal demo had the same gap). 1.0.1's import, update and unchanged rerun ran in
  Core from the CLI against staging (http://127.0.0.1:8082), then the maintainer ran 1.0.1 in the desktop app from the
  Local Hub (update, auth redacted). On `hub-release.json` with `drupal` 1.1.0.
- Released 2026-12-25 (catalog https://github.com/tipeline/tipeline-catalog/pull/63 and https://github.com/tipeline/tipeline-catalog/pull/64,
  hub https://github.com/tipeline/tipeline-hub/pull/38): workflow `drupal-content-backfill` 1.0.2,
  the first AI workflow (the content-governance report's priority 1, replacing the planned `drupal-ai-summaries`). One
  `drush php:eval` (`READ_PHP`) finds pages with an empty (or, with "Also fix too short or too long", out-of-range)
  summary, meta description, meta title (Metatag's effective values, tokens replaced) or tags (only terms the field's
  vocabulary has); `ai.prompt` drafts five pages per request as JSON; a script cleans and cuts each value; rows go to a
  Google Sheet tab as pending (Site, Node, Language, …, Current, Proposed, Confidence, Status, Message, Updated); review
  mode waits on `approval.request` (`onReject: continue`, "Time to review" default 7d), re-reads the sheet and applies
  the approved rows with a second `drush php:eval` (`APPLY_PHP`): one new revision per page, a row whose value changed
  since the draft is refused. Modes draft and apply for schedules. Writes go through Drush, not JSON:API (no
  `jsonapi`/`basic_auth` needed, and Metatag's field is written with `metatag_data_encode`). Keys:
  `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`. Run by Claude against staging (port 2223) with a Node harness
  (the workflow's own scripts + real Drush over SSH, a canned model reply, a fake sheet): the read (282 pages, the
  Metatag note), and the apply on test hotels 2045/2048 (summary, edited summary, tags; revisions logged; a second apply
  refused as changed), then put back. The maintainer then ran it in the desktop app (2026-12-24), installed from the
  Local Hub, against staging's test hotels with a real model call and a real Google Sheet: review mode drafted 4
  summaries (short, flagged: the test hotels have a sentence of text; no amenity fitted two of them, so no tags), the
  run was approved with every row still pending, so nothing was applied (1.0.1 says so plainly); then apply mode
  applied 2 approved rows, one with an edited Proposed (revisions logged on staging). For meta tags and translations,
  staging got a Meta tags field on hotels, Spanish and translatable hotels (2026-12-25); the maintainer then ran 1.0.2
  in the app: a Spanish translation's summary and meta description drafted in Spanish and applied to that translation
  only (the English page untouched), a too-short meta title drafted and applied to the Meta tags field during the
  approval (rows marked while the run waited), "Also fix too short or too long", a rejected run and a timed-out one
  (2m; nothing applied, rows kept pending). 1.0.1 and 1.0.2 only reword the summary (a run approved with no row
  approved; nothing found with the length switch off). Not run: tags with real terms applied from the app (the Node
  harness applied them), scheduled runs in draft or apply mode, a site with several Metatag fields.
  Core's `ai.prompt` defaults to retired models (`claude-3-5-sonnet-20241022`, `gpt-4-turbo-preview`), so the workflow
  always passes a model; it also sends `top_p` with `temperature`, which didn't break the maintainer's run.
- New (2026-12-25, branch `feat/drupal-ai-draft-content`), on `hub-release.json`: workflow
  `drupal-ai-draft-content` 1.0.8, the content report's priority 2 (n8n's AI blog-post templates 2187 and 3085, for Drupal).
  A typed-in topic (keywords, facts and notes) or a Google Sheet of topics (Topic required; Keywords, Notes, Content type,
  Site optional; rows with an empty Status or "ready"; the workflow adds and fills Status, Title, Page, Edit, Words,
  Message, Updated). One `drush php:eval` (`INFO_PHP`) checks content types, author (user 1 by default), language, text
  format (basic_html, else full_html), the moderation Draft state, Metatag's title suffix and the tags vocabulary; one
  `ai.prompt` per topic plans the page as JSON (title, intro, sections with points, and summary / meta description /
  meta title / tags when asked and the content type has them); one per part writes it as HTML; a script keeps only
  `p ul ol li h3 strong em` (no links or images), turns Markdown into HTML, counts `[FACT NEEDED: …]` (the model is told
  to write that instead of inventing facts), and holds the extra fields to the backfill's lengths. `CREATE_PHP` saves each
  page **unpublished** (Draft under content moderation; unpublished again if a module published it) with a revision log,
  one `php:eval` per page so a long page can't hit the server's argument length limit. "Save to the site" off returns
  the pages without saving or touching the sheet. Default model claude-sonnet-5-5 (writing, not metadata). 1.0.1: the key is one secret variable, "AI API key" (`aiApiKey`), that the user types in or points at any `.env` value, global or vault secret (the desktop's variable source), instead of `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY` by provider (the maintainer's ask). 1.0.2: refuses a key of the wrong kind for "AI provider" (`sk-ant-` vs `sk-`; only the kind reaches the script), and stops when no plan request gets a reply (the maintainer's first run sent a DeepSeek key to Anthropic and `onError: continue` hid the 401). The maintainer then ran 1.0.2 in the desktop app from the Local Hub with DeepSeek, save off (staging/dev blog, "Naruto Shippuden": 805 words, good structure; the intro and first section repeated the same fact, uneven blank lines). 1.0.3: the plan keeps intro points to a lead-in and each detail in one section, every part's request says what not to repeat, a part that restates its own heading loses it, and the HTML is one block per line. The maintainer then ran 1.0.3 in the app from the Local Hub: a saved draft (typed topic), and a sheet run (Topic, Keywords, Content type columns; two blog drafts saved, a "recipe" row refused). The text showed [FACT NEEDED] on settled facts (Messi's birth date) while finer details went unmarked, an editor's note inside a marker, introductions describing the page ("This page is for readers who…"), the first section repeating the introduction, and a two-word topic ("GOAT" + "scores") read literally. 1.0.4: facts rule (state settled, well-documented facts; mark only unknown or possibly changed ones: current status, running totals, prices, hours; no notes in markers), no sentences about the page or its readers, the plan's first section isn't an overview, the introduction is written first and every section request gets its text (steps "Write the introductions", "Give the sections the introduction", "Write the sections"; same number of requests), and the Topic descriptions ask for a page subject, not one or two words. The maintainer ran 1.0.4 in the app (sheet, three topics, save off): the facts rule and introductions worked, but a Messi page said he's the Champions League's all-time top scorer (Ronaldo is) and described the 2022 final two ways (two sections both covered it), and one introduction said "What follows…". 1.0.5: "Check the facts" (`review`, on by default): one more request per page lists claims that look wrong, contradict the page or need checking, as JSON; they go first in the sheet's Message, in the run's `pages[].checks` and summary, and in the Drupal revision log ("Check: …"); the text isn't changed, and a failed check says "facts not checked". Prompts: leave out unknown facts the text can do without instead of marking them, and "What follows"/"Below" are forbidden; an introduction that still talks about the page is flagged in Message. The check is model-independent in purpose (sections are written separately, so any model can contradict itself); a stronger model makes fewer factual errors. Revision log checked on staging with a canned check (node saved, log read, deleted). 1.0.6 (2026-12-28), after the maintainer's 1.0.5 sheet run (DeepSeek, three blog topics,
  save off, meta tags and `field_category_blog` tags; staging got a Meta tags field on blog and hotel for it): the fact
  check worked (23 claims), but a meta title too long for " | TicoGuide" was cut on "and", a summary ended "This page walks
  through…", and "Save to the site" off still added the output columns to the tab. Now a too-long meta title is cut between
  words without a trailing joining word (and noted in Message), sentences about the page are dropped from the summary and
  meta description, and save off adds no columns (rows aren't written then; an empty tab still gets its header). The maintainer's 1.0.6 save run (node 2058: unpublished, summary, meta title
  and description, checks in the revision log) passed. 1.0.7: the sheet's Message is one item per line ("Check N claims
  (below)", the notes, then a "•" line per claim) instead of one "; " run. The maintainer's 1.0.7 run with a typed topic (hotel, `field_amenities`, check and save off) returned
  the page only (no amenity picked: the topic says nothing about one). 1.0.8 only rewrites the description in Markdown. No images
  yet (needs an image API and a file upload). Run by Claude with a Node harness (the workflow's own scripts + real Drush
  over SSH against staging, canned model replies, no sheet): the site check (blog, hotel, an unknown author), and a
  hotel saved with summary and amenity tags (an unknown term left out), checked in Drupal and deleted. Every app run used
  DeepSeek, installed from the Local Hub. Not run: content moderation (staging has none), Anthropic and OpenAI models, email.
- Core fixes, in the tipeline repo on their own branches: plugin reload without a restart;
  optionally auto-create missing globals for token reuse; maybe Core-managed credentials
  with token refresh, so plugins could declare `credentials` instead of taking a token.
- Triggers (n8n's "on new email" style) don't exist in Tipeline; only schedules. Decide
  before building trigger-like workflows.
- New, not released (2026-12-18, branch `feat/drupal-check-all-sites`): workflow `drupal-check-all-sites`
  1.2.0, the multi-site loop the Drupal Ops app will build on. Reads the site list from a Google Sheet
  (`DRUPAL_SITES_SHEET`, columns Name, Site address, SSH host, SSH user, Key file, Project folder, Staging
  address, Checks) or a JSON list, every row with its own SSH settings (no `DRUSH_*` fallback: Core hides `.env`
  values a run read in its history, and the Drupal Ops app reads the rows from there); for each site, in one pass, the health
  summary's checks, security updates, errors in the last 24 hours, configuration drift and the admin audit's
  flags; returns one row per site (`sites`), `totals` and one alert for all sites. Checks run inline with the
  drush plugin: a hub workflow can't call other hub workflows (`subtask.exec` needs an installed id or a
  file; only apps can point at hub items). Core keeps a variable's old value when a step returns a list
  into an object variable, so `config:status` is read as text. "Staging site" names another row (its settings
  come back in the row's `staging`); "Repository" is optional. Run by Claude from the CLI with JSON lists
  (staging on port 2223, dev, a closed SSH port, rows missing an address or a key file, an unticked row, a
  staging reference by name and a missing one), and installed from the Local Hub as a saved run. The maintainer
  ran it from the app with a Google Sheet (2 sites, both needing a look). Not run: email, the all-healthy path.
  1.1.0 adds "Only read the list" (`listOnly`): the rows without checking (status `unchecked`, or a site's
  result from `earlierResults` when its name and address match), no alert raised or closed, no email; the
  "All healthy" branch is now `elseIf health == ok`. Run by Claude from the CLI with a JSON list only.
  1.2.0 adds "Only this site" (`onlySite`, a row's Name or Site address): reads the whole list, checks that
  site, the others come back from `earlierResults` (or unchecked) in the list's order, a `checkedSite` output with the
  checked row, and no alert raised or closed and no email (`result.alert` is empty). Run by Claude from the CLI
  with a JSON list (dev + staging on 2223: staging checked by name and by address, dev kept from earlier results;
  an unknown name fails with a clear message).
  1.3.0 (2026-12-19) groups a site's environments: columns App (compared without case, spaces or punctuation:
  "Tico Guide" = "tico_guide") and Environment. An app's row whose Environment is live/production/prod/prd gets
  `copies` (the app's other complete rows: name, environment, settings, plus `label`/`value` for a select); the
  others get `copyOf`. The single `staging` output is gone; an old "Staging site" column still adds one copy.
  Copies never include a live row or the same address. Unticked rows can be copies but aren't in `sites`. Run by
  Claude from the CLI with a JSON list (list only: live with two copies across App spellings, an incomplete row
  left out, legacy column; and staging checked for real with `onlySite`), plus the list steps in Node (a second
  live row, a legacy reference to no row).
  1.4.0 (2026-12-19): Name is optional; empty = "App (Environment)" (e.g. "Tico Guide (live)"), App alone without
  an Environment, else the address; two made-up names that clash get " – <host>". A made-up name's select label
  doesn't repeat the environment. Run the same way (Node list steps; staging checked for real by "tico guide
  (staging)"). App `drupal-ops` 1.8.1 only changes its help text to match.
  1.5.0 (2026-12-19), like Acquia Cloud's environments: a Production column (checkbox; empty = ticked when the
  Environment is live/production/prod/prd, an explicit FALSE wins). Each row gets `environments` (its App's complete
  rows, itself included) and `copyTargets` (the same without production ones); `copies`, `copyOf` and the
  "Staging site" column are gone. App `drupal-ops` 1.9.0: Production column, and the Copy database form has From
  (environments, empty = this site) and To (copyTargets, empty = the first that isn't From); the runnable never
  picks a production site even if one were sent. Tested: list steps in Node, the sync runnable's templates
  rendered with LiquidJS, staging checked for real from the CLI; `parseAppSource` and `check` pass. Restore,
  deploy and backups still run on production sites (with their approvals).
  1.5.1 / app 1.9.1: in the app (1.9.0) From and To didn't show. The desktop checks each form field with
  `appFormFieldSchema` once bindings resolve, a select's options must be exactly `{ label, value }` (strict), and a
  field that fails is dropped silently; `environments` carried the settings too. Now `fromOptions`/`toOptions` hold
  label/value only. Checked against `appFormFieldSchema` with resolved options (1.9.0's: dropped; 1.9.1's: drawn).
  1.6.0 / app 1.10.0: From is always the site whose page is open (no dropdown); `copyTargets`/`toOptions` are the
  app's other environments that aren't production (`fromOptions` gone). To copy staging → dev, open staging.
  Tested the same way (Node, LiquidJS, `appFormFieldSchema`, a list-only run from the CLI).
  1.10.2 (2026-12-20): every action button on the Site page (checks, backups, Check this site) waits while any
  of the page's runs is going. A button group only disables its own buttons while a run it started is going, so the
  backups and Check this site stayed clickable during a check, and every action writes the same Result panel.
  `check` passes. The maintainer tested app 1.10.2 with `drupal-check-all-sites` 1.6.0 in the desktop app on
  2026-12-20, a fresh install from the Local Hub on a clean `~/.tipeline`. Both on `hub-release.json`.
  The same test ran `drupal-sync-to-staging` 1.1.0 (checks before approval that staging's code has every
  bundle the live site has content of). **Released 2026-12-20**, all three (catalog
  https://github.com/tipeline/tipeline-catalog/pull/48, https://github.com/tipeline/tipeline-catalog/pull/49,
  dev → main https://github.com/tipeline/tipeline-catalog/pull/50, hub https://github.com/tipeline/tipeline-hub/pull/32):
  Drupal Ops is the hub's first app.
- New, not released (same branch): app `drupal-ops` 1.6.0, the catalog's first app. Sites page (KPIs, a table
  of the latest check, a run console, latest runs), a hidden Site page (checks, backups, deploy, sync to
  staging, update PR, restore, login link, all with the row's own settings; actions hidden when the row is
  incomplete, so a workflow never falls back to the `.env` site), Approvals and runs (Site list until 1.2.0). Passes Core's
  app schema (`parseAppSource`) and `check`; installed here from the Local Hub (with `localhub/googlesheets`,
  installed and turned on for it). The Sites page keeps the latest check in app state (`sites`, `totals`), set
  from "Check all sites"'s run outputs, so it's empty each time the app opens until you check again. Reading the
  latest run on open needs a Core change: history runnables return list and object variables as JSON text
  (a table can't show it); then add `source: variables` history runnables on load that `setState` the same keys.
  Step identifiers can't be used instead: every install gives steps fresh ones (`utils/ActionIdentifiers.ts`).
  1.0.0 read history only and showed nothing after a check (maintainer, in the app).
  1.0.2, after the maintainer's first look in the app: the Site page's result names the check or action it
  belongs to (`siteAction`), all check buttons are outlined (a button's `variant` can't be a binding), and a run
  stopped at an approval opens Approvals and runs. Desktop issues found, for the tipeline repo: a hidden page
  leaves no menu tab marked, approval cards are cramped, and the runs list keeps a paused run as waiting for up
  to 30 s after it's approved (`RunsWidget.vue` polls fast only for running/pending).
  1.1.0, after the maintainer's second look: the Sites page reads the list on open (runnable `listSites`,
  `trigger: load`, `persist: false`, passing `state.sites` as `earlierResults`, since load runnables rerun
  every time the page shows) and "Check all sites" fills the rows in; the Site page's status pill moved into
  Details; backups are two buttons, not a menu that ran on selection. Published to the Local Hub. 1.1.1 takes the maintainer's layout from the app: alerts frameless and centred vertically, the two cards on Approvals and runs fill to the bottom. 1.2.0 drops the Site list page: its
  settings are in each Sites row's details and its column help in the "No sites yet" alert (the builder's Preview opens
  on the selected page, and Site list had no runnable to read the sheet). 1.5.0: one Sites table, the old Site list's
  columns plus Status (grey `unchecked` until a check); each row expands to the check's main figures (summary,
  Drupal, security updates, errors, config changes, admins, certificate, checked); the rest is on the Site page. 1.5.1: the Site page's "Not checked yet" line names the check buttons under Actions (it said "run a check below", and no button is called that), and says nothing about checking when the row is incomplete. 1.6.0: a "Check this site" button top right on the Site page (runnable `checkSite`: the all-sites
  check with `onlySite` and `earlierResults: state.sites`; it updates the Sites table and re-opens the page with
  the new row); the "Not checked yet" line points at it. Not tried in the app yet. 1.8.0 (2026-12-19, needs
  `drupal-check-all-sites` 1.3.0): App and Environment columns (App with a select filter), "Copy of" instead of
  Staging site; the Site page's "Sync to staging" tab is "Copy database", with a "Copy to" select of the row's
  `copies` (empty = the first; the runnable finds the chosen copy with a Liquid loop) and a note on a copy or on
  a site with none. A form can't take `visible` (Core's form props are strict), so the form shows even with no
  copies; submitting then sends empty targets and the sync workflow refuses. Passes Core's `parseAppSource`
  (from source) and `check`; not tried in the app yet.
