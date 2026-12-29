# Tipeline catalog

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/tipeline/tipeline-catalog/badge)](https://scorecard.dev/viewer/?uri=github.com/tipeline/tipeline-catalog)

The source of the plugins, workflows and apps published to the [Tipeline](https://github.com/tipeline/tipeline)
hub: integrations for Google, Microsoft 365, Slack, GitHub, Notion, Stripe and more. Items
are built and tested here, then published to the hub, where people install them from inside
Tipeline. Licensed under [Apache 2.0](LICENSE).

- [What's in here](#whats-in-here)
- [Status](#status)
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
- [Publishing and trust](#publishing-and-trust)
- [Contributing](#contributing)
- [License](#license)

## What's in here

```
plugins/<id>/            one plugin per folder; <id> is its hub identifier and install folder
  index.mjs              the plugin (default export { group, actions, params, returns, docs })
  package.json           required: hub installs run `npm install` in the plugin folder; its
                         "tipeline" block (group, name, permissions) says what the plugin can
                         do, read by Tipeline without running its code
  image.png              icon (Plugins page + hub): 512×512 PNG/JPEG/WebP, set image: 'image.png' in index.mjs
  test/*.test.mjs        unit tests with a fake fetch — not published
  examples/*.yml         demo workflows that run every action against a real account — not published
workflows/<id>.yml       hub workflows   (optional <id>.png next to it)
apps/<id>.yml            hub apps        (workflows only as { hub: <workflow id> })
listings/<plugins|workflows|apps>/<id>/   optional hub page extras: listing.yml, guide.md, images
hub-release.json         the release list: which items publish:hub puts on hub.tipeline.com
hub-featured.json        the featured list: what Tipeline's Home suggests first, in order
scripts/                 check, sync, pack, publish
```

| Plugin | Group | What it does |
|---|---|---|
| `airtable` | `airtable` | List (formula, view), get, create, update/upsert, delete records; bases and schema |
| `discord` | `discord` | Webhook posts (embeds, files) and edits; bot messages (send, edit, read), reactions and who reacted, threads; channels (list, get, create, update, delete); members (list, kick, ban, unban, timeout, roles) |
| `drupal` | `drupal` | Drupal content over JSON:API, plus any authorized API call |
| `drush` | `drush` | Drush over SSH or locally: status, cache, updates, deploy, config, cron, security, logs, login links, database dumps, file transfer |
| `excel` | `excel` | Read, find, append and update rows in OneDrive/SharePoint workbooks; create workbooks and sheets |
| `github` | `github` | Issues and comments, pull requests and reviews, branches, files, repositories and traffic, releases, organization invites, Actions workflows and runs |
| `gmail` | `gmail` | Send (with sender name or alias), reply, search, read messages and threads, drafts (create, list, send, delete), labels (create, add, remove), trash and untrash, save attachments |
| `google-calendar` | `googlecalendar` | Calendars, events (with Meet links), quick add, free/busy |
| `google-docs` | `googledocs` | Create from Markdown/HTML, fill templates, read, edit, export |
| `google-drive` | `googledrive` | List, upload, download/export, folders, move, copy, share, trash |
| `google-sheets` | `googlesheets` | Read, find, append, update and upsert rows; delete rows and columns; spreadsheets and tabs |
| `hubspot` | `hubspot` | Contacts (search, upsert by email), companies, deals and stages, notes, associations |
| `jira` | `jira` | JQL search, create, update, transition, assign, comment (Markdown ↔ ADF), delete |
| `notion` | `notion` | Search, query databases, pages with plain property values, content as Markdown, trash |
| `onedrive` | `onedrive` | List, upload (any size), download or convert to PDF, folders, move, copy, share, delete |
| `outlook` | `outlook` | Send, reply, draft, search, read, file, categorize, trash, save attachments |
| `outlook-calendar` | `outlookcalendar` | Calendars, events (with Teams links), free/busy |
| `slack` | `slack` | Messages (text + blocks, custom name and icon, only-visible-to-one, scheduled), threads (reply, read), files, reactions and who reacted, history; channels (list, get, create, update, archive, join, members, invite, remove); people (by email, by ID, list) |
| `stripe` | `stripe` | Customers, payment links, payments, invoices, subscriptions, refunds |
| `teams` | `teams` | Channel posts and replies, chat messages, teams, channels, chats |
| `telegram` | `telegram` | Bot messages (HTML/Markdown, buttons), photos, documents, videos, audio, GIFs, stickers, albums, locations; edits, pins, deletes; updates, button answers, file downloads; group info and admin |
| `trello` | `trello` | Boards, lists, cards: create, update, move, comment, checklists, archive |
| `twilio` | `twilio` | SMS, WhatsApp, message history, voice calls that speak a text |

Hub workflows: `gmail-unread-emails`, `calendar-events`, `sheets-rows`, `drive-folder-files`,
`docs-from-template`, `docs-document-text`, `outlook-unread-emails`, `excel-rows`,
`slack-send-message`, `slack-ask-approval`, `telegram-send-message`, `telegram-ask-approval`, `discord-ask-approval`, `github-open-issues`, `notion-database-rows`,
`airtable-records`, `jira-issues`, `hubspot-contacts`, `stripe-payments`, `drupal-login-link`,
`drupal-health-summary`, `drupal-files-backup`, `drupal-database-backup`, `drupal-restore-backup`,
`drupal-config-drift`, `drupal-security-updates`, `drupal-deploy`, `drupal-update-pull-request`, `drupal-patch-pull-request`, `drupal-patch-check`,
`drupal-error-alert`, `drupal-admin-audit`, `drupal-sync-to-staging`, `drupal-check-all-sites`, `drupal-broken-links`,
`drupal-import-from-sheet`, `drupal-content-backfill`, `drupal-ai-draft-content`.

Hub apps: `drupal-ops` (Drupal Ops: every Drupal site from a Google Sheet, their latest checks, and each
site's checks (broken links too), backups, deploy, database copy, update PR, restore and login link, using the Drupal workflows).

## Status

Every plugin passes its unit tests, which check the requests it builds against a fake
`fetch`. **Most of them haven't been run against the real service yet**, so expect fixes as
each one gets its first real run. Plugins move to this list once their demo
(`examples/<id>-demo.yml`) has passed against a real account:

| Ran against the real service | Unit-tested only |
|---|---|
| `drupal`, `drush`, `google-drive`, `google-docs`, `gmail`, `google-calendar`, `google-sheets`, `telegram`, `discord`, `slack`, `github` | the other 12 plugins |

If you run a demo, an issue saying whether it worked (and the error if it didn't) helps a
lot.

## Setup

1. Clone this repo next to the [tipeline](https://github.com/tipeline/tipeline) monorepo, so `../tipeline` exists. The checks use
   its `packages/schemas` to validate the same way Core does. Build it once there with
   `npm run build`. If it lives somewhere else, set `TIPELINE_REPO=/path/to/tipeline`.
2. `npm install` here.
3. Have Tipeline installed and Core running (`tipeline status`).
4. A local_folder hub pointing at `~/Tipeline/hub`. Check with `tipeline hub list`; add one
   with `tipeline hub add "My Hub" local_folder ~/Tipeline/hub`.

## Getting a plugin into Tipeline

Core loads plugins from `~/.tipeline/plugins/<folder>`. There are two ways to get one there.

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
     `tipeline hub install plugin <hubId> google-docs`. Get the hub ID from
     `tipeline hub list`.

   This unpacks the zip into `~/.tipeline/plugins/<id>`, replacing whatever was there, and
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
   This copies `plugins/<id>/` to `~/.tipeline/plugins/<id>`, without `examples/` and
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
| `gmail-demo.yml` | the "Tipeline test" label (reused next run); the test emails go to the trash |
| `drupal-demo.yml` | nothing; it deletes its content (needs a Drupal site, see its description) |
| `drush-demo.yml` | a database dump in `examples/downloads/` and re-exported config files; use a test site (see its description) |
| `telegram-demo.yml` | nothing in your chat; it deletes its messages. With `TELEGRAM_GROUP_ID`, Telegram's "changed the group name" notices in that group |
| `slack-demo.yml` | an archived private "tipeline-test-…" channel (bots can't delete channels); it deletes its messages, file and scheduled message |
| `discord-demo.yml` | a "Tipeline test thread" (archives itself after an hour); with `DISCORD_TEST_MEMBER_ID`, that account out of the server (invite it again) |
| `github-demo.yml` | a closed test issue, a closed (merged) test pull request, the test commits, one Actions run; with `GITHUB_INVITE_TOKEN`, a pending organization invitation |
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

The maintainer's routine for every change, from the editor to the live hub. Contributors
only need step 1; see [Publishing and trust](#publishing-and-trust). Tipeline offers an update
only when the version goes up, so every published change needs a bump.

Branches: work happens on `dev` (and feature branches off it), and that's where items are
tested with `publish:local`. `main` is production: the full `publish:hub` only runs there.
Every item lives on both branches; **`hub-release.json` decides what's on the public hub**:

```json
{ "plugins": ["google-sheets"], "workflows": ["sheets-rows"], "apps": [] }
```

`publish:hub` publishes only the listed items, and a full publish removes everything else
from the hub. `publish:local` ignores the list, so you can test anything locally. `check`
fails when the list names an item that doesn't exist, or releases a workflow without its
plugin or an app without its workflows. To release a new item, add it to the list in the
pull request that takes it to `main`, after you've tested it.

**`hub-featured.json` decides what Tipeline promotes**, in order:

```json
["plugins/gmail", "plugins/google-drive", "plugins/google-docs", "plugins/drupal"]
```

`pack` gives each listed item `featured: <position>` in `hub.json` (1 first). Tipeline's Home
shows the first four someone hasn't installed under **Suggested from the Hub**, and the Hub
browser labels them **Featured**. Changing the list needs no version bump: the next publish
refreshes the entries (except an item changed without a bump, which the hub keeps as it was).
An item that isn't released isn't on the public hub, and the others keep their order. `check`
fails when the list names an item that doesn't exist or names one twice.

1. **Make the change and bump the version** (by hand):
   - Plugin: `version` in `index.mjs` **and** `package.json`. `check` fails when they differ.
   - Workflow or app: `version:` in the YAML.
   - Add the release notes to its `listing.yml` (see [Hub listings](#hub-listings)).
2. **Publish to your local hub:** `npm run publish:local`. It reports **Updated** for bumped
   items, and warns about items that changed without a bump.
3. **Test it in Tipeline** (by hand): run `tipeline hub check` (or wait for the background
   sync), then click **Update** on the item. For a plugin, restart Core afterwards (see
   above). Run its demo or workflow.
4. **Merge to `main` and publish to the hub site's folder:** a new item also goes into
   `hub-release.json`. On `main`, run `npm run publish:hub` in your own terminal (add
   `-- --dry-run` to preview). It signs every item with the release key and asks for its
   passphrase (see [Signing key](#signing-key)). Nothing is live yet: it only writes into
   `../tipeline-hub`.
5. **Review and go live** (by hand, in `tipeline-hub`): check the changes, then commit them
   and merge to `main`. Cloudflare builds and deploys the site. See that repo's README.

Desktop auto-updates minor and patch versions, and Core refuses downgrades, so step 5 is the
safety gate: a bad release reaches people when it's merged, and can only be fixed by
publishing a higher version.

What's automatic and what isn't:

| By hand | Done by the scripts |
|---|---|
| Bumping the version | Checks (`check` runs before every pack) |
| Release notes in `listing.yml` | Zipping plugins, checksums, copying files, icons and screenshots |
| Testing in Tipeline | Working out what's new, changed or unchanged on each hub |
| Commit and merge in `tipeline-hub` (the review step) | Page data: inputs, outputs, required plugins, credentials, capabilities and source, read from the item |

While testing:

- **Changed but not bumped:** both publish commands list it and the hub keeps the old file
  and page. Bump and run again.
- **Only some items:** `npm run publish:hub -- gmail sheets-rows`. They must be on the release
  list; anything else is refused.
- **Running it twice is safe:** an unchanged item keeps its file and date. Only its page
  details (tags, changelog, screenshots) are refreshed, so those need no version bump.
- **Full publishes run from `main`:** `publish:hub` with no item names refuses to run on any
  other branch, because it removes items that aren't released there. `--dry-run` and named
  items work from any branch.
- **Removing an item from the hub:** take it off `hub-release.json` (or delete it here) and run
  a full `npm run publish:hub`. It removes the item's `hub.json` entry, files and page data.
  The code can stay in the repo. Publishing only some items leaves it and lists
  it. A build fails if a collection still lists it, so remove it from `content/collections.yml`
  too. People who installed it keep it, but stop getting updates.

### Signing key

Everything on hub.tipeline.com is signed with one Ed25519 key, and Tipeline refuses items
from there that aren't. Create it once with `node scripts/signing-key.mjs`: it asks for a
passphrase (12+ characters) and writes the key, encrypted with that passphrase, to
`~/.tipeline-signing/hub-signing-key.json` (`--out <file>` for another place). It prints the
public key, which goes in `hub-keys.json` here and in `OFFICIAL_HUB_KEYS` in tipeline's
`apps/core/src/hub/officialHub.ts`; `--show` prints it again.

- Keep the key file off this repo, GitHub and Cloudflare. Best is an encrypted USB drive or a
  password manager, with `TIPELINE_SIGNING_KEY=<path>` set when publishing, and a second
  copy somewhere safe.
- `publish:hub` only signs files this checkout builds byte for byte, and refuses a key that
  isn't in `hub-keys.json`. It lists any item left unsigned: Tipeline won't install those.
- **Rotating** (lost, leaked or old key): create a new key, add it to both lists, ship a
  Tipeline release, then publish with it. Remove a leaked key from both lists right away.

## Hub listings

Everything a hub page shows comes from the item itself, except what doesn't belong in its
release file. That goes in an optional `listings/<plugins|workflows|apps>/<id>/listing.yml`,
with any screenshots next to it. `check` rejects unknown fields and missing files.

```yaml
tags: [email, google]            # workflows also keep the tags in their own YAML
repo: https://github.com/…       # shown as "Source repository"
deprecated: Use Gmail 2 instead. # shows a notice on the page
changelog:                       # newest first; publish:hub warns when a new version has none
  - version: 1.0.1
    date: 2026-11-03
    notes: Fixes paging. Markdown works here.
screenshots:
  - file: inbox.png
    caption: The search results
```

For longer help, such as how to set up the service an item talks to, add a `guide.md` in the
same folder (it doesn't need a `listing.yml`). Its first `# Heading` is the guide's title, and
the rest is Markdown; raw HTML is dropped, so `<!-- comments -->` work as private notes.
Images are ordinary Markdown images of files next to it (`![Extend page](extend.png)`);
`publish:hub` copies them with the screenshots, and `check` rejects missing files, links to
other sites and subfolders. `listings/plugins/drupal/guide.md` is an example.

Home page text and collections live in `tipeline-hub`, not here.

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
5. Put the client ID and secret in `~/.tipeline/.env`:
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
3. Put the IDs in `~/.tipeline/.env`:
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

These plugins take their secret as a plain param; workflows read it from `~/.tipeline/.env`.
The names below are the ones the demos and hub workflows use.

| Plugin | Variables | Where to get them |
|---|---|---|
| `telegram` | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | @BotFather → /newbot. The chat id shows in `getUpdates` after you press Start in your bot. |
| `slack` | `SLACK_BOT_TOKEN` (`xoxb-…`) | api.slack.com/apps → your app → OAuth & Permissions (scopes in the plugin header; its setup guide has a manifest). Invite the bot to channels. Leave Token Rotation off. |
| `discord` | `DISCORD_WEBHOOK_URL`, `DISCORD_BOT_TOKEN` | Channel → Integrations → Webhooks; discord.com/developers/applications → Bot. |
| `github` | `GITHUB_TOKEN` | github.com/settings/personal-access-tokens (fine-grained; permissions in its setup guide). |
| `notion` | `NOTION_TOKEN` (`ntn_…`) | notion.so/profile/integrations (Internal). Share pages/databases with it. |
| `airtable` | `AIRTABLE_TOKEN` (`pat…`) | airtable.com/create/tokens. |
| `trello` | `TRELLO_API_KEY`, `TRELLO_TOKEN` | trello.com/power-ups/admin → API key, then the Token link. |
| `jira` | `JIRA_SITE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | id.atlassian.com/manage-profile/security/api-tokens. Workflows join email + token with `api.basicAuth`. |
| `hubspot` | `HUBSPOT_TOKEN` (`pat-…`) | HubSpot → Settings → Integrations → Private Apps. |
| `stripe` | `STRIPE_SECRET_KEY` (`sk_test_…`) | Dashboard (Test mode) → Developers → API keys. |
| `twilio` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | Twilio Console home page; `TWILIO_FROM` is your Twilio number. |
| `drupal` | `DRUPAL_BASE_URL`, `DRUPAL_USER`, `DRUPAL_PASS` | The site root and a Drupal account. Enable the core JSON:API and HTTP Basic Authentication modules. Workflows join user + password with `api.basicAuth`. `drupal-import-from-sheet` also needs JSON:API allowed to create and update (admin/config/services/jsonapi) and reads the sheet with `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. |
| `drush` | `DRUSH_SSH_HOST`, `DRUSH_SSH_USER`, `DRUSH_SSH_KEY_PATH`, `DRUSH_SSH_PASSPHRASE` (only for a key with a passphrase), `DRUSH_PROJECT_DIR`, `DRUSH_SITE_URI` | No secret goes to the plugin: workflows open the connection with Core's `ssh.connect` (key file path, port 22) and pass it on. `DRUSH_PROJECT_DIR` is the Composer project on the server (with `vendor/bin/drush`); `DRUSH_SITE_URI` the site's address, for login links and the health summary's page and certificate checks. |
| `drupal-check-all-sites` (workflow) | `DRUPAL_SITES_SHEET` (optional) | The Google Sheet with one row per site (App, Environment, Name (optional: empty = "App (Environment)"), Production (ticked = never copied into), Site address, SSH host, SSH user, Key file, Project folder, Repository, Checks; an app's rows are its environments, and a database can be copied between them, never into a production one), signed in with `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. Every row has its own SSH settings (the `DRUSH_*` site isn't used, so the results can be passed to the other Drupal workflows unmasked); every key's passphrase is `DRUSH_SSH_PASSPHRASE`, so the sheet holds no secrets. |

Hub workflows that use an AI model call Core's `ai.prompt`. `drupal-content-backfill` reads
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `DEEPSEEK_API_KEY`, by the workflow's "AI provider" input;
`drupal-ai-draft-content` takes the key in its secret "AI API key" variable, which can read any of
those (or a global variable or vault secret).

Hub workflows that send email use Core's `email` action with `SMTP_HOST`, `SMTP_PORT`
(587, STARTTLS), `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM`.

The demos also read a few test targets: `SLACK_CHANNEL`, `SLACK_EMAIL`, `DISCORD_SERVER_ID`,
`DISCORD_CHANNEL_ID`, `DISCORD_TEST_MEMBER_ID` + `DISCORD_TEST_ROLE` (optional, for the
moderation steps: a second account of your own and a role for it), `GITHUB_REPO`, `GITHUB_INVITE_TOKEN` +
`GITHUB_INVITE_ORG` + `GITHUB_INVITE_EMAIL` (optional: a token owned by an organization you own, the organization, and an address of yours; sends a real invitation), `NOTION_PAGE`, `NOTION_DATABASE`, `AIRTABLE_BASE`,
`TRELLO_BOARD`, `JIRA_PROJECT`, `TWILIO_TO`, `TEAMS_TEAM`, `TEAMS_CHANNEL`, `TEAMS_CHAT_TO`, and
`TELEGRAM_GROUP_ID` (optional: a test group where the bot is an admin).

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
| `npm run check` | Plugins load the way Core loads them; exports are complete; versions agree; params build into Core's schema; docs examples and every plugin step in a workflow pass that schema; apps only use hub workflows; `hub-release.json` names real items and releases what they need; `hub-featured.json` names real items, once each. |
| `npm run check -- --cli` | Also runs `tipeline workflow validate` on every YAML (core steps, variables). Core must be running. |
| `npm test` | Plugin and publishing unit tests. |
| `npm run sync [-- <id> ...]` | Copies plugins into `~/.tipeline/plugins/<id>`. |
| `npm run pack` | Builds `dist/hub/` (hub.json, plugin zips, workflows, apps, images) with sha256 checksums. |
| `npm run publish:local` | Packs and merges into `~/Tipeline/hub`. `node scripts/publish.mjs --hub <dir> [--dry-run]` for another folder or a preview. |
| `node scripts/signing-key.mjs [--show]` | Creates the release signing key, or prints its public key. See [Signing key](#signing-key). |
| `npm run publish:hub [-- <id> ...]` | Packs and writes the items on `hub-release.json` (new versions and page data) into `../tipeline-hub`; a full publish, only from `main`, removes the rest. `--dry-run`, `--hub <dir>`, or `TIPELINE_HUB_DIR`. Nothing goes live until it's merged there. |

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| The plugin isn't listed under **Plugins** | Open the page again (it rescans), or restart Core. The folder needs an `index.mjs` exporting `{ group, actions }`. |
| "Group conflict" on the Plugins page | Another folder from the same source has that plugin's key (e.g. two hand-added copies, both `local/gmail`). Remove one. Copies from different hubs, or a hub's and yours, live side by side under different keys. |
| Changed code doesn't take effect | Core still has the old module loaded: `tipeline stop && tipeline start`. |
| `Must be a valid template string` | A number/boolean/choice param uses brackets or filters. Use one dotted path, e.g. `{{ list.first.id }}`. |
| `Global variable "…" does not exist` | Only where a step writes a global without `onError: continue`. Create the global, or add it. |
| A template comes out with empty placeholders | The placeholders were typed in a workflow param without `{% raw %}`. |
| Google `403 … has not been used in project` | Enable that API in the Cloud Console project. |
| Google `403 insufficient authentication scopes` | The saved token has other scopes. Run with the workflow's own scope list; it asks for consent again. |
| Microsoft `AADSTS50011` redirect URI mismatch | Add `http://localhost:3000/oauth2callback` as a **Web** redirect URI in the app registration. |
| Microsoft Graph `403 … Access is denied` | The token lacks a scope (sign in again with the workflow's scope list), or a work tenant needs admin consent. |
| Slack `not_in_channel` | Invite the bot to the channel: `/invite @yourbot`. |
| Notion `object_not_found` / "share the database with your integration" | In Notion, ••• → Connections → add your integration on the page or database. |
| Telegram `chat not found` | The person hasn't pressed Start in your bot yet, or the chat id is wrong; check `getUpdates`. |

## Publishing and trust

Plugins run on your computer with the tokens you give them, so here's how code gets from
this repo to your machine:

- **Only the maintainer publishes to the hub.** A merged pull request publishes nothing.
  Each release is tested in Tipeline and then published by hand (see
  [Releasing a change](#releasing-a-change)).
- **What you install is what's here.** Plugins aren't bundled or minified. Each hub page
  shows the item's source, and the hub checks every download against the sha256 checksum
  in its catalog.
- **Every release is signed.** `publish:hub` signs each item (type, identifier, version and
  checksum) with an Ed25519 release key that never lives on the hub, GitHub or Cloudflare,
  and only signs files this repo rebuilds byte for byte. Tipeline ships with the public key
  (also in `hub-keys.json`) and refuses anything from hub.tipeline.com that isn't signed by
  it, so someone who takes over the hub's hosting still can't ship code to your computer.
- **Packages are pinned and never run scripts.** A plugin with npm packages must include
  its `package-lock.json`; Tipeline installs it with `npm ci --ignore-scripts`.
- **New plugins start turned off.** Tipeline won't run a plugin until you turn it on under
  **Plugins**, so you can read it first.
- **Plugins don't sign in or look for secrets.** Each action takes its credential as a
  param, and the workflow decides where it comes from (`api.auth`, or `~/.tipeline/.env`).
  A plugin only calls its own service's API.

Found a security problem? Report it privately via **Security → Report a vulnerability** on
GitHub, not in a public issue.

## Contributing

Bug reports from real runs, fixes and new integrations are welcome. See
[CONTRIBUTING.md](CONTRIBUTING.md): pull requests go against `dev`, and contributors sign the
same CLA as Tipeline.

## License

[Apache License 2.0](LICENSE). Service logos belong to their owners, and the Tipeline name
and logo are trademarks; see [NOTICE](NOTICE).
