# Set up Slack

The Slack plugin works as a **bot**: a Slack app you create in your workspace, which posts
under its own name. Every action takes the bot's token, which starts with `xoxb-`. Setup takes
about five minutes. You need to be allowed to install apps in the workspace; in your own
workspace you are, while some company workspaces ask an admin to approve.

## 1. Create the app from a manifest

A manifest creates the app with every permission the plugin uses, in one step.

1. Go to [api.slack.com/apps](https://api.slack.com/apps) and click **Create New App** →
   **From a manifest**.
2. Pick your workspace and click **Next**.
3. Choose **YAML**, replace what's there with the manifest below, and click **Next** →
   **Create**.

```yaml
display_information:
  name: Tipeline
  description: Workflows from Tipeline
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: true
  bot_user:
    display_name: Tipeline
    always_online: false
oauth_config:
  scopes:
    bot:
      - chat:write
      - chat:write.customize
      - channels:read
      - channels:history
      - channels:join
      - channels:manage
      - groups:read
      - groups:history
      - groups:write
      - files:write
      - reactions:read
      - reactions:write
      - users:read
      - users:read.email
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

Change `name` and `display_name` if you want the bot to post under another name.

## 2. Install it and copy the token

1. In the app's settings, open **Install App** (or **OAuth & Permissions**) and click
   **Install to Workspace** → **Allow**.
2. Copy the **Bot User OAuth Token** (`xoxb-…`) and put it in `~/.tipeline/.env`, then
   restart Tipeline:

```sh
SLACK_BOT_TOKEN=xoxb-1234-5678-abcd...
SLACK_CHANNEL=tipeline
```

Write the channel name **without the `#`** (or in quotes, `"#tipeline"`): in `.env` an
unquoted `#` starts a comment, so `SLACK_CHANNEL=#tipeline` reads as empty. A channel ID
(`C0123ABCD`) works too.

Workflows read them as `{{ _env.SLACK_BOT_TOKEN }}` and `{{ _env.SLACK_CHANNEL }}`. Anyone
with the token can act as the bot, so keep it out of shared files and screenshots. If it
leaks, open **OAuth & Permissions** → **Revoke tokens**, reinstall, and use the new token.

**Leave Token Rotation off.** With it on, tokens expire after 12 hours and workflows stop
working, and Slack can't turn it off again for that app (you would have to create a new one).
The manifest above leaves it off.

## 3. Add the bot to channels

A new bot isn't in any channel. It can only post and read where it's a member:

- **Any channel:** type `/invite @Tipeline` in the channel (use your bot's name), or open the
  channel's name → **Integrations** → **Add apps**.
- **Public channels:** the **Join Channel** action adds the bot by itself.
- **Direct messages:** pass a person's member ID (or look them up by email with **Find User
  by Email**) as the channel. The message arrives in the app's **Messages** tab for them.

A step that fails with `not_in_channel` means the bot hasn't been added to that channel yet.

## Which permissions do what

The manifest adds all of them. If you created the app by hand, add the ones you need under
**OAuth & Permissions** → **Bot Token Scopes**, then **reinstall** the app (Slack shows a
banner) so the token gets them. A step that's missing one fails with `missing_scope` and
names it.

| For | Scopes |
|---|---|
| Sending, replying, scheduling, editing, deleting | `chat:write` |
| **Post as** and **Icon** on a message | `chat:write.customize` |
| Channel names, Get Channel, members | `channels:read`, `groups:read` |
| History and thread replies | `channels:history`, `groups:history` |
| Create, Update and Archive Channel, Invite and Remove | `channels:manage`, `groups:write` |
| Join Channel | `channels:join` |
| Upload and Delete File | `files:write` |
| Add and Remove Reaction | `reactions:write` |
| Get Reactions (who reacted) | `reactions:read`, `users:read` |
| Finding people, emails in results | `users:read`, `users:read.email` |

`groups:*` is Slack's old name for private channels.

## Channels, messages and people

You can paste what Slack shows you:

- **Channels:** a name (`#general` or `general`), a link (channel name → **Copy link**), or an
  ID (`C0123ABCD`, at the bottom of the channel's details).
- **Messages:** the message's link (**⋯** → **Copy link**). It already says which channel
  it's in, so the Channel field can stay empty. A link to a reply works too: replies go to the
  same thread.
- **People:** an email address, a mention like `<@U0123ABCD>`, or a member ID (a person's
  profile → **⋯** → **Copy member ID**).

## What Slack doesn't allow bots

- **Deleting channels.** Archive Channel is the closest: the channel disappears from the
  sidebar but stays searchable, and someone can unarchive it in Slack.
- **Editing or deleting other people's messages,** or "only visible to you" messages once
  sent.
- **Searching messages.** Slack's search needs a user token and, for its newer search, a paid
  plan. Read a channel's history and filter it in your workflow instead.
- **Buttons that call back.** Clicking a Block Kit button needs a public web address for
  Slack to call, which Tipeline doesn't have. The **Slack: Ask for approval** workflow uses
  reactions instead: people click ✅ or ❌ under the bot's message.
