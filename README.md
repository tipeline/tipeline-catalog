# Tipeline catalog

The source of the plugins, workflows and apps published to the Tipeline hub. Build and test
items here, then publish them; people get them from the hub, which carries each item's
readable source, so this repo can stay private.

- [What's in here](#whats-in-here)
- [Setup](#setup)
- [Getting a plugin into Tipeline](#getting-a-plugin-into-tipeline)
- [Testing a plugin](#testing-a-plugin)
- [Releasing a change](#releasing-a-change)
- [Adding a plugin](#adding-a-plugin)
- [Google sign-in](#google-sign-in)
- [Microsoft sign-in](#microsoft-sign-in)
- [Other services' credentials](#other-services-credentials)
- [Conventions](#conventions)
- [Commands](#commands)
- [Troubleshooting](#troubleshooting)

## What's in here

```
plugins/<id>/            one plugin per folder; <id> is its hub identifier and install folder
  index.mjs              the plugin (default export { group, actions, params, returns, docs })
  package.json           required: hub installs run `npm install` in the plugin folder
  image.png              icon (Plugins page + hub): 512×512 PNG/JPEG/WebP, set image: 'image.png' in index.mjs
  test/*.test.mjs        unit tests with a fake fetch — not published
  examples/*.yml         demo workflows that run every action against a real account — not published
workflows/<id>.yml       hub workflows   (optional <id>.png next to it)
apps/<id>.yml            hub apps        (workflows only as { hub: <workflow id> })
scripts/                 check, sync, pack, publish
```

| Plugin | Group | What it does |
|---|---|---|
| `airtable` | `airtable` | List (formula, view), get, create, update/upsert, delete records; bases and schema |
| `discord` | `discord` | Webhook posts (embeds, files); bot messages, reactions, channels, threads |
| `drupal` | `drupal` | Drupal content over JSON:API, plus any authorized API call |
| `excel` | `excel` | Read, find, append and update rows in OneDrive/SharePoint workbooks; create workbooks and sheets |
| `github` | `github` | Issues and comments, pull requests, files, releases, Actions runs |
| `gmail` | `gmail` | Send, reply, draft, search, read, label, trash, save attachments |
| `google-calendar` | `googlecalendar` | Calendars, events (with Meet links), quick add, free/busy |
| `google-docs` | `googledocs` | Create from Markdown/HTML, fill templates, read, edit, export |
| `google-drive` | `googledrive` | List, upload, download/export, folders, move, copy, share, trash |
| `google-sheets` | `googlesheets` | Read, find, append and update rows; spreadsheets and tabs |
| `hubspot` | `hubspot` | Contacts (search, upsert by email), companies, deals and stages, notes, associations |
| `jira` | `jira` | JQL search, create, update, transition, assign, comment (Markdown ↔ ADF), delete |
| `notion` | `notion` | Search, query databases, pages with plain property values, content as Markdown, trash |
| `onedrive` | `onedrive` | List, upload (any size), download or convert to PDF, folders, move, copy, share, delete |
| `outlook` | `outlook` | Send, reply, draft, search, read, file, categorize, trash, save attachments |
| `outlook-calendar` | `outlookcalendar` | Calendars, events (with Teams links), free/busy |
| `slack` | `slack` | Messages and threads (text + blocks), files, reactions, channels, history, users |
| `stripe` | `stripe` | Customers, payment links, payments, invoices, subscriptions, refunds |
| `teams` | `teams` | Channel posts and replies, chat messages, teams, channels, chats |
| `telegram` | `telegram` | Bot messages (HTML/Markdown, buttons), photos, documents, edits, updates |
| `trello` | `trello` | Boards, lists, cards: create, update, move, comment, checklists, archive |
| `twilio` | `twilio` | SMS, WhatsApp, message history, voice calls that speak a text |

Hub workflows: `gmail-unread-emails`, `calendar-events`, `sheets-rows`, `drive-folder-files`,
`docs-from-template`, `docs-document-text`, `outlook-unread-emails`, `excel-rows`,
`slack-send-message`, `telegram-send-message`, `github-open-issues`, `notion-database-rows`,
`airtable-records`, `jira-issues`, `hubspot-contacts`, `stripe-payments`.

## Setup

1. Clone this repo next to the tipeline monorepo, so `../tipeline` exists. The checks use
   its `packages/schemas` to validate the same way Core does. Build it once there with
   `npm run build`. If it lives somewhere else, set `TIPELINE_REPO=/path/to/tipeline`.
2. `npm install` here.
3. Have Tipeline installed and Core running (`tipeline status`).
4. A local_folder hub pointing at `~/Tipeline/hub`. Check with `tipeline hub list`; add one
   with `tipeline hub add "My Hub" local_folder ~/Tipeline/hub`.

## Getting a plugin into Tipeline

Core loads plugins from `~/Tipeline/plugins/<folder>`. There are two ways to get one there.

### A. Through the hub — tests exactly what people will get

1. Publish this repo into your local hub:
   ```bash
   npm run publish:local
   ```
   This runs `check`, zips every plugin, and copies the zips, workflows, apps and images
   into `~/Tipeline/hub`, merging them into `~/Tipeline/hub/hub.json`. Items already in the
   hub that this repo doesn't have are left alone. It prints what was added, updated and
   unchanged.
2. Install it:
   - Desktop: **Hub → your hub → Plugins → Install**.
   - Terminal: `tipeline hub install plugin <hubId> <id>`, e.g.
     `tipeline hub install plugin c2Rpuw4gyICRTL5J57_Lw google-docs`. Get the hub ID from
     `tipeline hub list`.

   This unpacks the zip into `~/Tipeline/plugins/<id>`, replacing whatever was there, and
   runs `npm install` in it.
3. Open **Plugins** and turn it on. New plugins always start turned off.
4. Install the plugin's hub workflows the same way (**Hub → Workflows**, or
   `tipeline hub install workflow <hubId> <id>`).

### B. Straight into the plugins folder — quick loop while writing code

1. Copy it in:
   ```bash
   npm run sync -- google-docs        # one or more plugins
   npm run sync                       # all of them
   ```
   This copies `plugins/<id>/` to `~/Tipeline/plugins/<id>`, without `examples/` and
   `test/`. Other files already in the target, like `node_modules`, are kept. It runs
   `npm install` when the plugin has dependencies and its package.json changed. It copies
   instead of symlinking because Core skips symlinked folders.
2. Open **Plugins** so Core rescans the folder, and turn the plugin on.

A plugin copied with `sync` isn't linked to the hub, so the Hub page won't offer it updates.
Installing it from the hub (A) replaces it and links it.

### After changing a plugin's code: restart Core

Core imports a plugin's `index.mjs` once per process. After you sync or update changed code,
Core keeps running the old code until it restarts:

```bash
tipeline stop && tipeline start
```

## Testing a plugin

1. **Static checks and unit tests** — no account needed:
   ```bash
   npm run check          # add -- --cli to also run Core's `tipeline workflow validate`
   npm test
   ```
   The unit tests check the requests a plugin builds against a fake `fetch`, not what the
   real API returns.
2. **Get it into Tipeline** with A or B above, and turn it on.
3. **Set up the service's credentials.** See [Google sign-in](#google-sign-in),
   [Microsoft sign-in](#microsoft-sign-in) or [Other services' credentials](#other-services-credentials);
   each demo's description lists exactly what it needs.
4. **Run its demo** from this repo:
   ```bash
   tipeline workflow run plugins/<id>/examples/<id>-demo.yml -v
   ```
   Each demo uses every action of its plugin and ends with a message that sums up what it
   did. It cleans up where it can; its description says what it leaves behind. Files it
   saves go into `plugins/<id>/examples/downloads/`, which git ignores.
5. **Run the hub workflows** that use it, from the Desktop app, so you see their forms and
   outputs the way people will.

| Demo | Leaves behind |
|---|---|
| `google-docs-demo.yml` | two "Tipeline test …" documents in My Drive |
| `google-sheets-demo.yml` | a "Tipeline test …" spreadsheet |
| `google-drive-demo.yml` | a "Tipeline test …" folder in the trash |
| `google-calendar-demo.yml` | nothing; it deletes its events |
| `gmail-demo.yml` | a "Tipeline test draft …" in Drafts; the test emails go to the trash |
| `drupal-demo.yml` | nothing; it deletes its content (needs a Drupal site, see its description) |
| `telegram-demo.yml` | nothing; it deletes its messages |
| `slack-demo.yml` | nothing; it deletes its messages and file |
| `discord-demo.yml` | a "Tipeline test thread" (archives itself after an hour) |
| `github-demo.yml` | a closed test issue, the test commits, one Actions run |
| `notion-demo.yml` | two test pages in Notion's trash |
| `airtable-demo.yml` | nothing; it deletes its records |
| `trello-demo.yml` | nothing; it deletes its card |
| `jira-demo.yml` | nothing; it deletes its issue |
| `hubspot-demo.yml` | a test contact, company, deal and note in the recycling bin |
| `stripe-demo.yml` | test-mode data only: a customer, product, refunded payment, void invoice |
| `twilio-demo.yml` | nothing; uses about $0.03 of trial credit (an SMS, a WhatsApp message and a call to you) |
| `outlook-demo.yml` | the test emails in Sent Items and Deleted Items |
| `outlook-calendar-demo.yml` | nothing; it deletes its events |
| `onedrive-demo.yml` | a "Tipeline test …" folder in the recycle bin |
| `excel-demo.yml` | a "Tipeline test …" workbook in OneDrive |
| `teams-demo.yml` | a channel post and reply, and a chat message if `TEAMS_CHAT_TO` is set |

## Releasing a change

The routine for every change, from your editor to the Drupal hub. Tipeline offers an update
only when the version goes up, so every published change needs a bump.

1. **Make the change and bump the version** (by hand):
   - Plugin: `version` in `index.mjs` **and** `package.json`. `check` fails when they differ.
   - Workflow or app: `version:` in the YAML.
2. **Publish to your local hub:** `npm run publish:local`. It reports **Updated** for bumped
   items, and warns about items that changed without a bump.
3. **Test it in Tipeline** (by hand): run `tipeline hub check` (or wait for the background
   sync), then click **Update** on the item. For a plugin, restart Core afterwards (see
   above). Run its demo or workflow.
4. **Upload to the Drupal hub:** `npm run publish:hub` (add `-- --dry-run` to preview). New
   versions arrive as drafts. See [Publishing to the Drupal hub](#publishing-to-the-drupal-hub).
5. **Publish the drafts in Drupal** (by hand): under **Content**, publish the new release,
   and the item too if it's new or its name, description, tags or icon changed. Only then
   does it appear in the hub's `hub.json` for Tipeline.

What's automatic and what isn't:

| By hand | Done by the scripts |
|---|---|
| Bumping the version | Checks (`check` runs before every pack) |
| Testing in Tipeline | Zipping plugins, checksums, copying files and icons |
| Changelog notes (optional, `--notes`) | Working out what's new, changed or unchanged on each hub |
| Publishing the drafts in Drupal (the review step) | Uploading the file, name, full description, tags and icon |
| | On the hub: inputs, outputs, required plugins, credentials and capabilities, read from the file |

While testing:

- **Changed but not bumped:** both publish commands list it under "Changed but same
  version" and the Drupal hub isn't sent anything. Bump and run again.
- **Fixing a draft you haven't published yet:** bump again, or delete that draft release
  in Drupal and rerun with the same version.
- **Only some items:** `npm run publish:hub -- gmail sheets-rows`. `--notes` applies to
  every release in the run, so combine the two when only some items changed.
- **Running it twice is safe:** what's already on the hub shows as **Unchanged** and isn't
  sent again.
- **Moving to hub.tipeline.com:** same routine; change `TIPELINE_HUB_URL` and
  `TIPELINE_HUB_KEY` (a key made on that site) in `.env`, and drop `TIPELINE_HUB_CA`.

## Publishing to the Drupal hub

`npm run publish:hub` does for the Drupal hub site (the `tipeline-hub` project,
hub.tipeline.com) what `publish:local` does for `~/Tipeline/hub`. It packs the repo, asks the
hub which versions it already has, and uploads the new ones through the hub's publish API
(the `tipeline_hub_publish` module). **Everything arrives as a draft**: review and publish
the item and its release in Drupal (**Content**). Drafts don't appear in the hub's
`hub.json`, so Tipeline doesn't see them until they're published.

One-time setup:

1. On the hub, enable the module and make a key for your publisher account. The account
   needs the **Publisher** role and a **Publisher ID** (Edit account; it can't change once
   set). Without the ID, `hub.json` lists your items with no publisher and your name on
   item pages isn't a link. The key is shown once; making a new one replaces it.
   ```bash
   drush en tipeline_hub_publish
   drush tipeline-hub:publish-key <your user name>
   ```
2. Put the settings in `tipeline-catalog/.env` (gitignored):
   ```bash
   TIPELINE_HUB_URL=https://dev.tipeline-hub.drt.localhost
   TIPELINE_HUB_KEY=thp_…
   # Only for a local site with its own CA, e.g. Caddy's:
   # docker exec dresktop-caddy cat /data/caddy/pki/authorities/local/root.crt > ~/.config/caddy-root.crt
   TIPELINE_HUB_CA=~/.config/caddy-root.crt
   ```

Then:

```bash
npm run publish:hub -- --dry-run                 # what would be uploaded
npm run publish:hub                              # everything new
npm run publish:hub -- google-sheets sheets-rows # only these
npm run publish:hub -- --notes "Fixes paging."   # changelog notes for this run's releases
```

How it decides:

- Items are matched on their identifier (folder or file name), the same as in the local hub,
  so installs, plugin folders and apps' `hub:` references stay the same everywhere. The
  items belong to the key's account.
- New item or higher version: uploaded. Same version and file: **Unchanged**. Same version,
  different file: reported, not uploaded; bump the version. Lower than the hub's: skipped.
- The item's name, description (the whole Markdown, not just the first paragraph), tags
  and icon go with each upload. Changes to an item that's already published are saved as a
  new draft revision, so the published page stays as it is until you publish the draft.
- The hub refuses a plugin whose group another item on the hub already uses, and anything
  its release form would refuse (the version inside the file must match, and so on). The
  messages are printed under **Failed**.

## Adding a plugin

The full rules, with a skeleton to copy, are in [CLAUDE.md → Creating a plugin](CLAUDE.md#creating-a-plugin).
In short:

1. Create `plugins/<id>/` (lowercase, dashes) with `index.mjs` and `package.json`. Copy an
   existing plugin as a starting point; `google-sheets` is a good small one.
2. Pick a `group`: letters and digits only, not a core group, not used by another plugin.
   The other plugins are named `<id>` with the dashes removed (`google-sheets` → `googlesheets`).
3. Give every action `params`, `returns` and `docs` (description + YAML example).
4. Write `test/<id>.test.mjs` with `scripts/test-helpers.mjs`'s `mockFetch`.
5. Write `examples/<id>-demo.yml` that runs every action and cleans up.
6. Optionally write a hub workflow in `workflows/`.
7. `npm run check -- --cli`, `npm test`, then test it as above.

## Google sign-in

Plugins never sign in themselves. Each workflow signs in with Tipeline's built-in `api.auth`
step and passes `access_token` to every action as `accessToken`.

**One-time setup (covers every Google plugin):**

1. In https://console.cloud.google.com, create or pick a project.
2. **APIs & Services → Library:** enable the APIs you'll use: Gmail, Google Sheets,
   Google Drive, Google Calendar, Google Docs (Docs also needs Drive).
3. **OAuth consent screen:** user type External, then add your own account under
   **Test users**.
4. **Credentials → Create credentials → OAuth client ID → Desktop app.** It allows the
   `http://localhost:3000/oauth2callback` redirect Tipeline uses.
5. Put the client ID and secret in `~/Tipeline/.env`:
   ```
   GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=xxxxxxxx
   ```
6. Optional: create the global variables below in **Variables**, type **OAuth Token**
   (no value needed), so the sign-in is reused between runs. Without
   them a workflow still runs, but asks you to sign in every time.

The first run opens Google's sign-in in the browser. "Google hasn't verified this app" is
normal for an app in testing; click Continue. While the app is in testing, a sign-in lasts
7 days, then you're asked again.

Each product has one global token variable, used with the same scope by every workflow here,
so workflows share one sign-in without asking again:

| Product | Scope | Global variable |
|---|---|---|
| Gmail | `gmail.modify` | `gmailToken` |
| Sheets | `spreadsheets` | `googleSheetsToken` |
| Drive | `drive` | `googleDriveToken` |
| Calendar | `calendar` | `googleCalendarToken` |
| Docs | `documents` + `drive` | `googleDocsToken` |

How a workflow uses it: pass the global as `token:` to `api.auth` (empty or missing means a
fresh sign-in), put the result in a private `googleToken` variable, then save it back with
`variable.set` and `onError: continue`, because Core doesn't create missing globals.

## Microsoft sign-in

The Microsoft 365 plugins (`outlook`, `outlook-calendar`, `onedrive`, `excel`, `teams`) work
like the Google ones: each workflow signs in with `api.auth` against
`login.microsoftonline.com` and passes `access_token` to every action as `accessToken`.

**One-time setup (covers every Microsoft plugin):**

1. In https://entra.microsoft.com → **App registrations → New registration**: any name,
   **Accounts in any organizational directory and personal Microsoft accounts**, redirect
   URI platform **Web**, `http://localhost:3000/oauth2callback`.
2. **Certificates & secrets → New client secret**. Copy its **Value** (shown once).
3. Put the IDs in `~/Tipeline/.env`:
   ```
   MICROSOFT_CLIENT_ID=<Application (client) ID>
   MICROSOFT_CLIENT_SECRET=<the secret's Value>
   ```
4. Optional: create the global variables below in **Variables**, type **OAuth Token**, so the
   sign-in is reused between runs.

The endpoints are `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` and
`…/token`; `common` takes both personal (outlook.com) and work or school accounts. Every
scope list includes `offline_access`, which is what lets Tipeline refresh the token.

| Product | Scopes | Global variable |
|---|---|---|
| Outlook mail | `Mail.ReadWrite Mail.Send User.Read offline_access` | `outlookToken` |
| Outlook Calendar | `Calendars.ReadWrite User.Read offline_access` | `outlookCalendarToken` |
| OneDrive | `Files.ReadWrite User.Read offline_access` | `oneDriveToken` |
| Excel | `Files.ReadWrite User.Read offline_access` | `excelToken` |
| Teams | `Team.ReadBasic.All Channel.ReadBasic.All ChannelMessage.Send Chat.ReadWrite User.Read offline_access` | `teamsToken` |

Personal accounts cover Outlook, Outlook Calendar (except free/busy), OneDrive and Excel.
Teams, Teams meeting links and free/busy need a work or school account; a free Microsoft
365 developer tenant works. Some work tenants require an admin to approve new apps.

## Other services' credentials

These plugins take their secret as a plain param; workflows read it from `~/Tipeline/.env`.
The names below are the ones the demos and hub workflows use.

| Plugin | Variables | Where to get them |
|---|---|---|
| `telegram` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | @BotFather → /newbot. The chat id shows in `getUpdates` after you press Start in your bot. |
| `slack` | `SLACK_BOT_TOKEN` (`xoxb-…`) | api.slack.com/apps → your app → OAuth & Permissions (scopes in the plugin header). Invite the bot to channels. |
| `discord` | `DISCORD_WEBHOOK_URL`, `DISCORD_BOT_TOKEN` | Channel → Integrations → Webhooks; discord.com/developers/applications → Bot. |
| `github` | `GITHUB_TOKEN` | github.com/settings/personal-access-tokens (fine-grained). |
| `notion` | `NOTION_TOKEN` (`ntn_…`) | notion.so/profile/integrations (Internal). Share pages/databases with it. |
| `airtable` | `AIRTABLE_TOKEN` (`pat…`) | airtable.com/create/tokens. |
| `trello` | `TRELLO_API_KEY`, `TRELLO_TOKEN` | trello.com/power-ups/admin → API key, then the Token link. |
| `jira` | `JIRA_SITE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | id.atlassian.com/manage-profile/security/api-tokens. Workflows join email + token with `api.basicAuth`. |
| `hubspot` | `HUBSPOT_TOKEN` (`pat-…`) | HubSpot → Settings → Integrations → Private Apps. |
| `stripe` | `STRIPE_SECRET_KEY` (`sk_test_…`) | Dashboard (Test mode) → Developers → API keys. |
| `twilio` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | Twilio Console home page; `TWILIO_FROM` is your Twilio number. |

The demos also read a few test targets: `SLACK_CHANNEL`, `SLACK_EMAIL`, `DISCORD_SERVER_ID`,
`DISCORD_CHANNEL_ID`, `GITHUB_REPO`, `NOTION_PAGE`, `NOTION_DATABASE`, `AIRTABLE_BASE`,
`TRELLO_BOARD`, `JIRA_PROJECT`, `TWILIO_TO`, `TEAMS_TEAM`, `TEAMS_CHANNEL`, `TEAMS_CHAT_TO`.

## Conventions

**Plugins**

- No OAuth inside plugins. Google and Microsoft plugins take `accessToken` from `api.auth`;
  other services take whatever credential they use (a bot token, an API key, a Basic auth
  value) as a plain param.
- Plain `fetch`, no SDKs, unless a dependency is really needed. Fewer dependencies means
  faster, safer hub installs.
- Don't bundle or minify. Core turns new plugins off until someone reads them or trusts
  where they came from, so the code has to stay readable.
- Take what people paste: actions accept links as well as IDs (files, channels, messages,
  issues, records), comma lists as well as arrays, JSON text as well as objects.
- Destructive actions trash or archive by default; permanent deletes sit behind a
  `permanent` switch or are their own explicitly named action. Nothing emails or notifies
  anyone unless a param says so.
- Errors start with `<group>.<action>:` and say what to do; API errors include the
  provider's message.
- Typed params (number, boolean, enum) only take a template that is exactly one dotted path,
  such as `{{ rows.first._row }}`, not `{{ rows[0]._row }}`. `check` catches this; Core's own
  validate doesn't when the plugin isn't loaded.

**Workflows**

- Follow *Writing Workflows the Assistant Can Find* in the Tipeline docs: `Topic: what it
  returns` names, a first paragraph that says what comes back, synonyms in tags, labelled
  public inputs, and `output: true` on a `summary` plus compact data.
- Say in the description which plugin it needs, by name and group.
- Placeholders typed into a param (such as a template's `{{ customer }}`) must be wrapped in
  `{% raw %}…{% endraw %}`, or Tipeline fills them in before the plugin sees them.
- Optional `date` inputs leave out `value:`; an empty string fails validation.

## Commands

| Command | What it does |
|---|---|
| `npm run check` | Plugins load the way Core loads them; exports are complete; versions agree; params build into Core's schema; docs examples and every plugin step in a workflow pass that schema; apps only use hub workflows. |
| `npm run check -- --cli` | Also runs `tipeline workflow validate` on every YAML (core steps, variables). Core must be running. |
| `npm test` | Plugin unit tests. |
| `npm run sync [-- <id> ...]` | Copies plugins into `~/Tipeline/plugins/<id>`. |
| `npm run pack` | Builds `dist/hub/` (hub.json, plugin zips, workflows, apps, images) with sha256 checksums. |
| `npm run publish:local` | Packs and merges into `~/Tipeline/hub`. `node scripts/publish.mjs --hub <dir> [--dry-run]` for another folder or a preview. |
| `npm run publish:hub [-- <id> ...]` | Packs and uploads new versions to the Drupal hub as drafts. `--dry-run`, `--notes "<markdown>"`, `--hub <url>`. See [Publishing to the Drupal hub](#publishing-to-the-drupal-hub). |

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| The plugin isn't listed under **Plugins** | Open the page again (it rescans), or restart Core. The folder needs an `index.mjs` exporting `{ group, actions }`. |
| "Group conflict" on the Plugins page | Another plugin already uses that group, maybe an older copy in a different folder. Remove one or rename its group. |
| Changed code doesn't take effect | Core still has the old module loaded: `tipeline stop && tipeline start`. |
| `Must be a valid template string` | A number/boolean/choice param uses brackets or filters. Use one dotted path, e.g. `{{ list.first.id }}`. |
| `publish:hub`: `ENOENT … caddy-root.crt` or "unable to get local issuer certificate" | The local site's CA isn't saved where `TIPELINE_HUB_CA` points. Save it: `docker exec dresktop-caddy cat /data/caddy/pki/authorities/local/root.crt > ~/.config/caddy-root.crt` |
| `publish:hub`: 403 Forbidden | Wrong or revoked `TIPELINE_HUB_KEY`, or the account lacks the Publisher role. Make a new key with `drush tipeline-hub:publish-key <user>`. |
| `publish:hub`: "The group … is already used by …" | Another item on the hub has that plugin group (e.g. the dummy "Drupal" item on the local site). Remove it, or rename your plugin's group. |
| PHP changes to the hub module don't take effect | The site's opcache rechecks files every 60 seconds; wait a minute. |
| `Global variable "…" does not exist` | Only where a step writes a global without `onError: continue`. Create the global, or add it. |
| A template comes out with empty placeholders | The placeholders were typed in a workflow param without `{% raw %}`. |
| Google `403 … has not been used in project` | Enable that API in the Cloud Console project. |
| Google `403 insufficient authentication scopes` | The saved token has other scopes. Run with the workflow's own scope list; it asks for consent again. |
| Microsoft `AADSTS50011` redirect URI mismatch | Add `http://localhost:3000/oauth2callback` as a **Web** redirect URI in the app registration. |
| Microsoft Graph `403 … Access is denied` | The token lacks a scope (sign in again with the workflow's scope list), or a work tenant needs admin consent. |
| Slack `not_in_channel` | Invite the bot to the channel: `/invite @yourbot`. |
| Notion `object_not_found` / "share the database with your integration" | In Notion, ••• → Connections → add your integration on the page or database. |
| Telegram `chat not found` | The person hasn't pressed Start in your bot yet, or the chat id is wrong; check `getUpdates`. |
