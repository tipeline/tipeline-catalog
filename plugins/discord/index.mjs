/**
 * Discord plugin — post to a channel through a webhook (no bot needed), or
 * with a bot: send, read and delete messages, react, list channels and start
 * threads, via the Discord API v10.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/discord. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth, two kinds:
 *   - `webhookUrl` for sendWebhookMessage/deleteWebhookMessage: in Discord,
 *     Channel settings → Integrations → Webhooks → New Webhook → Copy URL.
 *     Workflows read it from {{ _env.DISCORD_WEBHOOK_URL }}.
 *   - `botToken` for everything else: create an application at
 *     https://discord.com/developers/applications, Bot → Reset Token. Turn on
 *     "Message Content Intent" there to read other people's messages. Invite
 *     it with OAuth2 → URL Generator, scope "bot", permissions View Channels,
 *     Send Messages, Read Message History, Add Reactions, Create Public
 *     Threads, Send Messages in Threads, Attach Files, Manage Messages.
 *     Workflows read it from {{ _env.DISCORD_BOT_TOKEN }}.
 *
 * IDs: turn on Developer Mode (User Settings → Advanced) to "Copy ID" on
 * servers, channels and messages. Channel and message params also take links
 * (https://discord.com/channels/<server>/<channel>/<message>), which is what
 * "Copy Message Link" gives.
 *
 * Usage in a task YAML: see plugins/discord/examples/discord-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const API_URL = 'https://discord.com/api/v10';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`discord.${actionName}: "${name}" param is required`);
  }
  return value;
}

// embeds are structural — a literal JSON array typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an array/object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `discord.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (file paths) come as an array from a {= name =} reference, a JSON
// array typed in a textarea, or a comma/newline-separated string.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map(String).filter(Boolean);
    } catch {
      // fall through to splitting
    }
  }
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTrue(value) {
  return value === true || value === 'true';
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `auth` is "Bot <token>" for bot calls, or null for webhook URLs (the token
// is in the URL). One retry when rate limited.
async function discordFetch(url, auth, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (response.status === 429 && attempt === 0) {
      const wait = Number((await response.clone().json().catch(() => ({}))).retry_after ?? response.headers.get('retry-after'));
      if (wait <= 30) {
        await sleep(Math.ceil(wait * 1000));
        continue;
      }
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const data = JSON.parse(body);
        message = data.message ?? body;
        // Field errors are nested under "errors"; show them, they say what's wrong.
        if (data.errors) message += ` ${JSON.stringify(data.errors)}`;
      } catch {
        // not JSON — keep the raw body
      }
      throw new Error(`Discord API error: ${response.status} ${response.statusText} - ${message}`);
    }
    return response;
  }
}

function botAuth(params, actionName) {
  return `Bot ${String(requireParam(params, 'botToken', actionName)).trim().replace(/^Bot\s+/i, '')}`;
}

// A webhook URL, with or without discordapp.com or an /api/vN prefix.
function webhookBase(value, actionName) {
  const match = /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/(\d+)\/([\w-]+)/.exec(String(value));
  if (!match) {
    throw new Error(`discord.${actionName}: "webhookUrl" must be a webhook URL like https://discord.com/api/webhooks/<id>/<token>`);
  }
  return `${API_URL}/webhooks/${match[1]}/${match[2]}`;
}

// "https://discord.com/channels/<guild>/<channel>[/<message>]" or a bare ID.
function channelIdOf(value) {
  const match = /\/channels\/(?:\d+|@me)\/(\d+)/.exec(String(value));
  return match ? match[1] : String(value).trim();
}

// The server ID in a channel/message link, for building message links.
function guildOfLink(value) {
  return /\/channels\/(\d+)\//.exec(String(value ?? ''))?.[1];
}

function guildIdOf(value) {
  const match = /\/channels\/(\d+)/.exec(String(value));
  return match ? match[1] : String(value).trim();
}

// Channel and message from a message link, or from the two params.
function resolveMessage(params, actionName) {
  const messageId = String(requireParam(params, 'messageId', actionName)).trim();
  const link = /\/channels\/(?:\d+|@me)\/(\d+)\/(\d+)/.exec(messageId);
  if (link) return { channelId: link[1], messageId: link[2] };
  if (!params?.channelId) {
    throw new Error(`discord.${actionName}: "channelId" param is required when "messageId" is an ID rather than a message link`);
  }
  return { channelId: channelIdOf(params.channelId), messageId };
}

// Message body as JSON, or multipart with payload_json when files are
// attached. `extra` adds fields such as username or message_reference.
function messageBody(params, task, actionName, extra = {}) {
  const embeds = parseJsonParam(params?.embeds, 'embeds', actionName);
  const payload = {
    ...(params?.content ? { content: String(params.content) } : {}),
    ...(embeds ? { embeds: Array.isArray(embeds) ? embeds : [embeds] } : {}),
    // Mentions in text don't ping anyone unless asked; a workflow posting
    // "@everyone" by accident would notify the whole server.
    allowed_mentions: isTrue(params?.allowMentions) ? { parse: ['users', 'roles', 'everyone'] } : { parse: [] },
    ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined)),
  };
  const files = parseList(params?.files).map((file) => {
    const filePath = resolvePath(file, task);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`discord.${actionName}: file not found: ${filePath}`);
    }
    return filePath;
  });
  if (!payload.content && !payload.embeds && files.length === 0) {
    throw new Error(`discord.${actionName}: "content", "embeds" or "files" is required`);
  }
  if (files.length === 0) return JSON.stringify(payload);

  const form = new FormData();
  payload.attachments = files.map((f, i) => ({ id: i, filename: path.basename(f) }));
  form.append('payload_json', JSON.stringify(payload));
  files.forEach((f, i) => form.append(`files[${i}]`, new Blob([fs.readFileSync(f)]), path.basename(f)));
  return form;
}

function simplifyMessage(message, guildId) {
  return {
    id: message.id,
    channelId: message.channel_id,
    content: message.content ?? '',
    author: message.author
      ? { id: message.author.id, username: message.author.username, name: message.author.global_name ?? message.author.username, bot: Boolean(message.author.bot) }
      : null,
    date: message.timestamp ?? null,
    editedDate: message.edited_timestamp ?? null,
    embeds: (message.embeds ?? []).length,
    attachments: (message.attachments ?? []).map((a) => ({ id: a.id, filename: a.filename, url: a.url, size: a.size })),
    reactions: (message.reactions ?? []).map((r) => ({ emoji: r.emoji?.id ? `${r.emoji.name}:${r.emoji.id}` : r.emoji?.name, count: r.count })),
    threadId: message.thread?.id ?? null,
    link: `https://discord.com/channels/${guildId ?? message.guild_id ?? '@me'}/${message.channel_id}/${message.id}`,
  };
}

const CHANNEL_TYPES = {
  0: 'text',
  2: 'voice',
  4: 'category',
  5: 'announcement',
  10: 'announcement-thread',
  11: 'thread',
  12: 'private-thread',
  13: 'stage',
  15: 'forum',
  16: 'media',
};

const WEBHOOK_PARAM = {
  name: 'webhookUrl',
  type: 'string',
  label: 'Webhook URL',
  description: "The channel webhook's URL, e.g. {{ _env.DISCORD_WEBHOOK_URL }}.",
  required: true,
};

const BOT_TOKEN_PARAM = {
  name: 'botToken',
  type: 'string',
  label: 'Bot Token',
  description: 'The bot token from the Developer Portal, e.g. {{ _env.DISCORD_BOT_TOKEN }}.',
  required: true,
};

const CHANNEL_PARAM = {
  name: 'channelId',
  type: 'string',
  label: 'Channel',
  description: "The channel's ID or link (right-click → Copy Link).",
  required: true,
};

const MESSAGE_PARAMS = [
  { name: 'messageId', type: 'string', label: 'Message', description: "The message's link (Copy Message Link) or ID, e.g. {{ sent.link }}.", required: true },
  { ...CHANNEL_PARAM, required: false, description: 'Channel ID or link. Empty when "Message" is a message link.' },
];

const CONTENT_PARAMS = [
  { name: 'content', type: 'string', component: 'textarea', label: 'Text', description: 'Up to 2000 characters of Discord markdown.' },
  {
    name: 'embeds',
    type: 'variable',
    component: 'textarea',
    label: 'Embeds',
    description: 'Up to 10 embeds as JSON, e.g. [{ "title": "Build", "description": "Passed", "color": 3066993, "url": "https://..." }].',
  },
  { name: 'files', file: 'read', type: 'variable', component: 'textarea', label: 'Files', description: 'File paths to attach (list, or comma/newline separated). Relative paths start at the workflow file.' },
  { name: 'allowMentions', type: 'boolean', label: 'Ping mentions', description: 'Off (default): @mentions in the text show but notify no one.', default: false },
];

export default {
  group: 'discord',
  name: 'Discord',
  description: 'Posts to Discord through a webhook, or with a bot sends, reads and deletes messages, reacts, lists channels and starts threads.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async sendWebhookMessage(params, task) {
      const base = webhookBase(requireParam(params, 'webhookUrl', 'sendWebhookMessage'), 'sendWebhookMessage');
      const body = messageBody(params, task, 'sendWebhookMessage', {
        username: params?.username ? String(params.username) : undefined,
        avatar_url: params?.avatarUrl ? String(params.avatarUrl) : undefined,
        thread_name: params?.threadName ? String(params.threadName) : undefined,
      });
      // wait=true makes Discord return the message (otherwise 204 No Content).
      const query = new URLSearchParams({ wait: 'true', ...(params?.threadId ? { thread_id: channelIdOf(params.threadId) } : {}) });
      const response = await discordFetch(`${base}?${query}`, null, { method: 'POST', body });
      return simplifyMessage(await response.json());
    },

    async deleteWebhookMessage(params) {
      const base = webhookBase(requireParam(params, 'webhookUrl', 'deleteWebhookMessage'), 'deleteWebhookMessage');
      const messageId = String(requireParam(params, 'messageId', 'deleteWebhookMessage')).trim().split('/').pop();
      await discordFetch(`${base}/messages/${messageId}`, null, { method: 'DELETE' });
      return { deleted: true, messageId };
    },

    async sendMessage(params, task) {
      const auth = botAuth(params, 'sendMessage');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'sendMessage'));
      const body = messageBody(params, task, 'sendMessage', {
        message_reference: params?.replyTo
          ? { message_id: String(params.replyTo).trim().split('/').pop(), fail_if_not_exists: false }
          : undefined,
      });
      const response = await discordFetch(`${API_URL}/channels/${channelId}/messages`, auth, { method: 'POST', body });
      return simplifyMessage(await response.json(), guildOfLink(params.channelId));
    },

    async getMessages(params) {
      const auth = botAuth(params, 'getMessages');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'getMessages'));
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 1000);
      const after = params?.after ? String(params.after).split('/').pop() : undefined;

      // Pages of up to 100, newest first; with "after", oldest first.
      const messages = [];
      let cursor = params?.before ? String(params.before).split('/').pop() : undefined;
      let afterCursor = after;
      while (messages.length < max) {
        const query = new URLSearchParams({ limit: String(Math.min(max - messages.length, 100)) });
        if (afterCursor) query.set('after', afterCursor);
        else if (cursor) query.set('before', cursor);
        const page = await (await discordFetch(`${API_URL}/channels/${channelId}/messages?${query}`, auth)).json();
        if (page.length === 0) break;
        messages.push(...page);
        if (afterCursor) afterCursor = page.reduce((a, m) => (BigInt(m.id) > BigInt(a) ? m.id : a), afterCursor);
        else cursor = page[page.length - 1].id;
        if (page.length < 100) break;
      }
      return messages.slice(0, max).map((m) => simplifyMessage(m, guildOfLink(params.channelId)));
    },

    async deleteMessage(params) {
      const auth = botAuth(params, 'deleteMessage');
      const { channelId, messageId } = resolveMessage(params, 'deleteMessage');
      await discordFetch(`${API_URL}/channels/${channelId}/messages/${messageId}`, auth, { method: 'DELETE' });
      return { deleted: true, channelId, messageId };
    },

    async listChannels(params) {
      const auth = botAuth(params, 'listChannels');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'listChannels'));
      const channels = await (await discordFetch(`${API_URL}/guilds/${guildId}/channels`, auth)).json();
      const categories = Object.fromEntries(channels.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
      const wanted = params?.type && params.type !== 'all' ? params.type : null;
      return channels
        .map((c) => ({
          id: c.id,
          name: c.name,
          type: CHANNEL_TYPES[c.type] ?? String(c.type),
          category: categories[c.parent_id] ?? null,
          topic: c.topic ?? '',
          position: c.position ?? 0,
          nsfw: Boolean(c.nsfw),
          link: `https://discord.com/channels/${guildId}/${c.id}`,
        }))
        .filter((c) => !wanted || c.type === wanted)
        .sort((a, b) => a.position - b.position);
    },

    async addReaction(params) {
      const auth = botAuth(params, 'addReaction');
      const { channelId, messageId } = resolveMessage(params, 'addReaction');
      // Unicode emoji as is; custom emoji as name:id (from <:name:id>).
      const raw = String(requireParam(params, 'emoji', 'addReaction')).trim();
      const emoji = /^<?a?:?(\w+):(\d+)>?$/.exec(raw)?.slice(1, 3).join(':') ?? raw.replace(/^:|:$/g, '');
      await discordFetch(
        `${API_URL}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
        auth,
        { method: 'PUT' }
      );
      return { channelId, messageId, emoji };
    },

    // From a message: a thread attached to it. Without one: a standalone
    // thread in the channel (or a post in a forum channel, which needs text).
    async createThread(params) {
      const auth = botAuth(params, 'createThread');
      const name = String(requireParam(params, 'name', 'createThread')).slice(0, 100);
      const archiveAfter = Number(params?.autoArchiveMinutes) || 1440;
      let url;
      let body;
      if (params?.messageId) {
        const { channelId, messageId } = resolveMessage(params, 'createThread');
        url = `${API_URL}/channels/${channelId}/messages/${messageId}/threads`;
        body = { name, auto_archive_duration: archiveAfter };
      } else {
        const channelId = channelIdOf(requireParam(params, 'channelId', 'createThread'));
        url = `${API_URL}/channels/${channelId}/threads`;
        body = {
          name,
          auto_archive_duration: archiveAfter,
          type: isTrue(params?.private) ? 12 : 11,
          ...(params?.content ? { message: { content: String(params.content), allowed_mentions: { parse: [] } } } : {}),
        };
      }
      const thread = await (await discordFetch(url, auth, { method: 'POST', body: JSON.stringify(body) })).json();
      if (params?.content && params?.messageId) {
        await discordFetch(`${API_URL}/channels/${thread.id}/messages`, auth, {
          method: 'POST',
          body: JSON.stringify({ content: String(params.content), allowed_mentions: { parse: [] } }),
        });
      }
      return {
        id: thread.id,
        name: thread.name,
        parentId: thread.parent_id,
        link: `https://discord.com/channels/${thread.guild_id ?? '@me'}/${thread.id}`,
      };
    },
  },

  params: {
    sendWebhookMessage: [
      WEBHOOK_PARAM,
      ...CONTENT_PARAMS,
      { name: 'username', type: 'string', label: 'Post as', description: "Name to show instead of the webhook's." },
      { name: 'avatarUrl', type: 'string', label: 'Avatar URL' },
      { name: 'threadId', type: 'string', label: 'Thread', description: 'ID or link of a thread in the channel to post in.' },
      { name: 'threadName', type: 'string', label: 'New forum post title', description: 'For a webhook in a forum channel: creates a post with this title.' },
    ],
    deleteWebhookMessage: [
      WEBHOOK_PARAM,
      { name: 'messageId', type: 'string', label: 'Message', description: 'ID or link of a message this webhook sent, e.g. {{ posted.id }}.', required: true },
    ],
    sendMessage: [
      BOT_TOKEN_PARAM,
      CHANNEL_PARAM,
      ...CONTENT_PARAMS,
      { name: 'replyTo', type: 'string', label: 'Reply to', description: 'ID or link of a message in the same channel to reply to.' },
    ],
    getMessages: [
      BOT_TOKEN_PARAM,
      CHANNEL_PARAM,
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 50, min: 1, max: 1000 },
      { name: 'before', type: 'string', label: 'Before message', description: 'Only messages older than this message (ID or link).' },
      { name: 'after', type: 'string', label: 'After message', description: 'Only messages newer than this message (ID or link).' },
    ],
    deleteMessage: [BOT_TOKEN_PARAM, ...MESSAGE_PARAMS],
    listChannels: [
      BOT_TOKEN_PARAM,
      { name: 'serverId', type: 'string', label: 'Server', description: "The server's ID (right-click the server → Copy Server ID) or a channel link in it.", required: true },
      {
        name: 'type',
        type: 'string',
        label: 'Type',
        enum: ['all', 'text', 'voice', 'category', 'announcement', 'forum', 'stage', 'media'],
        default: 'all',
      },
    ],
    addReaction: [
      BOT_TOKEN_PARAM,
      ...MESSAGE_PARAMS,
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'A Unicode emoji (👍) or a custom one as name:id.', required: true },
    ],
    createThread: [
      BOT_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Thread name', required: true },
      { name: 'messageId', type: 'string', label: 'From message', description: 'Start the thread on this message (ID or link). Empty = a thread in the channel.' },
      { ...CHANNEL_PARAM, required: false, description: 'Channel ID or link. Required unless "From message" is a link.' },
      { name: 'content', type: 'string', component: 'textarea', label: 'First message', description: 'Posted in the new thread. Required for forum channels.' },
      { name: 'private', type: 'boolean', label: 'Private', description: 'Only for threads not started from a message.', default: false },
      {
        name: 'autoArchiveMinutes',
        type: 'string',
        label: 'Archive after',
        description: 'Minutes without activity before the thread is hidden.',
        enum: ['60', '1440', '4320', '10080'],
        default: '1440',
      },
    ],
  },

  returns: {
    sendWebhookMessage: 'object',
    deleteWebhookMessage: 'object',
    sendMessage: 'object',
    getMessages: 'array',
    deleteMessage: 'object',
    listChannels: 'array',
    addReaction: 'object',
    createThread: 'object',
  },

  docs: {
    sendWebhookMessage: {
      description: 'Posts through a channel webhook: text, embeds and files, under any name and avatar. No bot needed. Returns id, channelId and link.',
      example:
        "- group: discord\n  name: sendWebhookMessage\n  params:\n    webhookUrl: '{{ _env.DISCORD_WEBHOOK_URL }}'\n    content: 'Build **passed**'\n    embeds: '[{\"title\": \"Release 1.2\", \"url\": \"https://example.com\", \"color\": 3066993}]'\n    username: Tipeline\n  destination: posted",
    },
    deleteWebhookMessage: {
      description: 'Deletes a message the webhook posted.',
      example:
        "- group: discord\n  name: deleteWebhookMessage\n  params:\n    webhookUrl: '{{ _env.DISCORD_WEBHOOK_URL }}'\n    messageId: '{{ posted.id }}'",
    },
    sendMessage: {
      description: 'Sends a message as the bot, with text, embeds and files, optionally as a reply. Returns id, channelId and link.',
      example:
        "- group: discord\n  name: sendMessage\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    channelId: '{{ _env.DISCORD_CHANNEL_ID }}'\n    content: Daily report attached\n    files: ./report.pdf\n  destination: sent",
    },
    getMessages: {
      description: 'Returns recent messages in a channel (newest first) with id, content, author, date, attachments, reactions and link.',
      example:
        "- group: discord\n  name: getMessages\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    channelId: '{{ _env.DISCORD_CHANNEL_ID }}'\n    maxResults: 20\n  destination: messages",
    },
    deleteMessage: {
      description: 'Deletes a message: the bot\'s own, or anyone\'s with Manage Messages.',
      example:
        "- group: discord\n  name: deleteMessage\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'",
    },
    listChannels: {
      description: "Lists a server's channels with id, name, type, category, topic and link.",
      example:
        "- group: discord\n  name: listChannels\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    type: text\n  destination: channels",
    },
    addReaction: {
      description: 'Reacts to a message with an emoji.',
      example:
        "- group: discord\n  name: addReaction\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    emoji: '✅'",
    },
    createThread: {
      description: 'Starts a thread on a message or in a channel (a post, in forum channels), optionally with a first message. Returns id, name and link.',
      example:
        "- group: discord\n  name: createThread\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    name: Discussion\n    content: Let's talk about it here.\n  destination: thread",
    },
  },
};
