# Set up Discord

The Discord plugin can post in two ways: through a **webhook** or as a **bot**. A webhook is
the quickest way to post into one channel. A bot takes a few more minutes to set up, but it
can also read messages, react, start threads and post in any channel it can see. You can set
up one or both.

Everything happens in a **server** (Discord also calls it a guild), where you need the
**Manage Webhooks** permission for a webhook and **Manage Server** to invite a bot. Your own
server gives you both. If you only see Direct Messages (`discord.com/channels/@me`), create
one: click **+** (Add a Server) at the bottom of the server list → **Create My Own**.
Discord's desktop app or discord.com in a browser is easier than the phone app for copying
tokens and IDs.

## Webhook or bot?

| | Webhook | Bot |
|---|---|---|
| Actions | Send, Edit and Delete Webhook Message | Messages, reactions, threads, channels and members (see below) |
| Where it posts | The one channel it was created in (and its threads) | Any channel the bot can see |
| Name and picture | Whatever you choose, on each message | Always the bot's own name and icon |
| Can read messages | No | Yes |
| Setup | Copy one URL | Create an application, invite the bot, copy a token |
| Param | `webhookUrl` | `botToken` |

**Use a webhook** when a workflow only posts: alerts, reports, "build passed", a daily
summary. Each message can carry its own name and picture (**Post as** and **Avatar URL**), so
one webhook can look like "Backups" in one workflow and "Sales report" in another.

**Use a bot** when a workflow needs to read the channel, react or see who reacted, start
threads, delete other people's messages, or post in more than one channel. The "Discord: Ask
for approval" workflow needs a bot. The bot always shows up under the same
name and icon, set once in the Developer Portal.

Messages from both show an **APP** tag. If they look different in the channel (for example a
purple avatar and a grey one), that's the webhook's default avatar next to a bot that has no
icon yet; see "Name and picture" below.

## 1. Create a webhook

1. In your server, hover over the channel and click the **gear** (Edit Channel), or
   right-click the channel → **Edit Channel**.
2. Open **Integrations** → **Webhooks** → **New Webhook**.
3. Click the new webhook to open it. Optionally rename it and upload a picture: they become
   the default name and avatar for its messages.
4. Click **Copy Webhook URL** and put it in `~/.tipeline/.env`, then restart Tipeline:

```sh
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/1234567890/abc...
```

Workflows read it as `{{ _env.DISCORD_WEBHOOK_URL }}`. Anyone with the URL can post in that
channel, so keep it out of shared files and screenshots. If it leaks, delete the webhook and
create a new one.

## 2. Create a bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and
   click **New Application**. Its name is the name the bot posts under (for example
   "Tipeline").
2. Optional: on **General Information**, upload an **App Icon**. This is the bot's picture.
3. Open the **Bot** tab and click **Reset Token**. Copy the token: Discord shows it only
   once. Anyone with it controls the bot.
4. On the same page, under **Privileged Gateway Intents**, turn on **Message Content
   Intent** and save. Without it, Get Messages returns other people's messages with empty
   text.
5. Put the token in `~/.tipeline/.env` and restart Tipeline:

```sh
DISCORD_BOT_TOKEN=MTIz...
```

Workflows read it as `{{ _env.DISCORD_BOT_TOKEN }}`. If the token leaks, click **Reset
Token** again and put the new one in `.env`.

## 3. Invite the bot to your server

A new bot isn't in any server yet.

1. In the Developer Portal, open **OAuth2** → **URL Generator**.
2. Under **Scopes**, tick **bot**.
3. Under **Bot Permissions**, tick what your workflows need:

   | For | Permissions |
   |---|---|
   | Messages, reactions, threads | **View Channels**, **Send Messages**, **Read Message History**, **Add Reactions**, **Attach Files**, **Create Public Threads**, **Send Messages in Threads** |
   | Deleting other people's messages | **Manage Messages** |
   | Create, Update and Delete Channel | **Manage Channels** |
   | Kick Member | **Kick Members** |
   | Ban and Unban Member | **Ban Members** |
   | Timeout Member | **Moderate Members** |
   | Add and Remove Role | **Manage Roles** |

4. Copy the generated URL at the bottom, open it in your browser, pick your server and click
   **Authorize**.

The bot now appears in the server's member list (offline: it doesn't need to be "online" to
post). For a private channel, also add the bot, or a role it has, in the channel's
**Permissions**.

## 4. Copy server, channel and message IDs

Bot actions take IDs. To see them:

1. Open **User Settings** (the gear next to your name) → **Advanced** and turn on
   **Developer Mode**.
2. Right-click the server icon → **Copy Server ID**.
3. Right-click a channel → **Copy Channel ID**.
4. On a message: **⋯** (More) → **Copy Message ID**, or **Copy Message Link**.

Quicker: open a channel and look at the address bar. In
`https://discord.com/channels/123456789012345678/987654321098765432` the first number is the
server ID and the second is the channel ID. Channel and message params take these links as
well as IDs.

Save the ones your workflows use in `.env` too:

```sh
DISCORD_SERVER_ID=123456789012345678
DISCORD_CHANNEL_ID=987654321098765432
```

Tipeline hides values from `.env` in run output, IDs included, so a run shows the channel as
`[REDACTED]`, also inside message links. The steps still get the real value. To see the
channel in a run, type it into the workflow's Channel field instead of leaving it to `.env`.

Already invited the bot and need more permissions later? You don't have to invite it again:
in **Server Settings** → **Roles**, open the bot's role (it has the bot's name) and turn the
permissions on there.

## Members and moderation

**List Members** needs one more switch: in the Developer Portal, **Bot** → **Privileged
Gateway Intents** → **Server Members Intent**. Without it Discord answers "Missing Access".

Kick, Ban, Timeout and the role actions follow Discord's role order:

- The bot can only act on people whose **highest role is below the bot's**. In **Server
  Settings** → **Roles**, drag the bot's role above the roles of the people it should
  moderate.
- It can only give or take roles that are **below its own**.
- Nobody can moderate the **server owner**.

When one of these is the problem, the step fails with "Missing Permissions" and says which.

Members are named by user ID (right-click → **Copy User ID**) or a mention like `<@123>`.
Roles can be given by name. Every moderation action takes a **Reason**, which shows in the
server's **Audit Log**. Ban works on people who aren't in the server yet, which keeps them
from joining. Delete Channel is for good: Discord has no trash for channels.

## Name and picture

- **Webhook, for every message:** Edit Channel → Integrations → Webhooks → open the webhook,
  change its name and picture, and save.
- **Webhook, for one message:** set **Post as** and **Avatar URL** (a public image link) in
  Send Webhook Message. They override the webhook's defaults for that message only.
- **Bot:** change the application's name and **App Icon** on **General Information** in the
  Developer Portal (or the bot's own on the **Bot** tab).

To make both look the same in a channel, give them the same name and picture.

## Files and embeds

Send Message and Send Webhook Message attach files by path: one path, or several separated by
commas or new lines. Relative paths start at the workflow file's folder. Discord limits
uploads to 10 MB per message unless the server is boosted.

**Embeds** are the cards with a coloured bar, title, link and fields. Pass them as a list,
for example `[{"title": "Release 1.2", "url": "https://example.com", "color": 3066993}]`;
the colour is a number (3066993 is green).
