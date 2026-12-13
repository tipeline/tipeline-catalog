# Set up your Telegram bot

The Telegram plugin works through a **bot**: a Telegram account your workflows control.
Creating one is free and takes a few minutes. You need a Telegram account (sign up in the
phone app; Telegram Desktop or web.telegram.org is easier for copying tokens afterwards).

## 1. Create the bot

1. In Telegram, search for **@BotFather** (the official one has a blue check) and open it.
2. Send `/newbot`. Give it a display name (for example "Reports") and a username that ends
   in `bot` (for example `acme_reports_bot`).
3. BotFather replies with a **token** like `123456789:AAH…`. Anyone with it controls the bot,
   so keep it out of shared files and screenshots.
4. Put it in `~/.tipeline/.env` and restart Tipeline:

```sh
TELEGRAM_BOT_TOKEN=123456789:AAH...
```

Workflows read it as `{{ _env.TELEGRAM_BOT_TOKEN }}`. If the token ever leaks, send
`/revoke` to BotFather and put the new one in `.env`.

## 2. Find your chat ID

A bot can't message anyone first: the person has to open it and press **Start**.

1. Open your bot (BotFather's reply links to `t.me/<username>`) and press **Start**, or
   send it any message.
2. Run a workflow with the **Get Updates** action. Your message shows up with a `chatId`:
   a positive number. That's the chat ID to send to.
3. Save it in `.env` too, for example `TELEGRAM_CHAT_ID=987654321`.

Tipeline hides values from `.env` in run output, IDs included, so a run shows the chat as
`[REDACTED]`. The steps still get the real value. To see the chat in a run, type it into the
workflow's Chat field instead of leaving it to `.env`.

The bot's own ID (the number before the `:` in the token) is not a chat ID: sending to it
fails with "the bot can't send messages to the bot".

## 3. Use it in a group (optional)

1. Create a group, or open one, and add your bot as a member.
2. To change the group's title or description, or pin messages, make the bot an
   **administrator** with **Change Group Info** and **Pin Messages**.
3. Bots in groups only see commands and mentions by default, so send
   `/start@<your bot's username>` in the group.
4. Run **Get Updates**. The group's message has a negative `chatId`. Groups that start with
   `-100` are supergroups; a new group can have a shorter negative ID.

Telegram turns a group into a supergroup when you change some settings (making the bot an
admin can do it). The group then gets a new `-100…` ID and the old one stops working, so
use the newest ID Get Updates shows. For a public channel you can also use `@channelname`;
the bot must be an admin there to post.

## How buttons and replies work

Send Message can add buttons. A button with a `url` opens a link; a button with `data`
comes back to the bot when someone presses it:

1. **Send Message** sends the message with its buttons and returns right away.
2. The press goes to Telegram, which keeps it for the bot. **Get Updates** returns it as a
   `callback_query` with the button's `data` and a `callbackId`. With **Wait**, Get Updates
   holds on (up to 50 seconds) until something arrives, so a workflow can wait for an answer.
3. **Answer Callback** with that `callbackId` stops the loading spinner on the button and
   can show a short notice or a pop-up.

Get Updates returns everything the bot received in order: messages, presses, and notices
such as "pinned a message" or "added to the group". With **Mark as read** on (the default),
each update is returned once. Telegram keeps unread updates for 24 hours.
