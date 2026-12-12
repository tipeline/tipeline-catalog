/**
 * Discord plugin — post to a channel through a webhook (no bot needed), or
 * with a bot: send, edit, read and delete messages, react and see who
 * reacted, start threads, manage channels, and list and moderate members
 * (kick, ban, timeout, roles), via the Discord API v10.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/discord. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth, two kinds:
 *   - `webhookUrl` for sendWebhookMessage, editWebhookMessage and
 *     deleteWebhookMessage: in Discord,
 *     Channel settings → Integrations → Webhooks → New Webhook → Copy URL.
 *     Workflows read it from {{ _env.DISCORD_WEBHOOK_URL }}.
 *   - `botToken` for everything else: create an application at
 *     https://discord.com/developers/applications, Bot → Reset Token. Turn on
 *     "Message Content Intent" there to read other people's messages. Invite
 *     it with OAuth2 → URL Generator, scope "bot", permissions View Channels,
 *     Send Messages, Read Message History, Add Reactions, Create Public
 *     Threads, Send Messages in Threads, Attach Files, Manage Messages; for
 *     the channel actions Manage Channels; for the member actions Kick
 *     Members, Ban Members, Moderate Members and Manage Roles, plus "Server
 *     Members Intent" on the Bot page for listMembers. Moderation only works
 *     on members whose highest role is below the bot's.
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

// Discord's message responses don't say which server they're in, and a
// link needs it ("@me" only works for DMs). When the params didn't carry it
// (a channel or message link), ask for the channel once and remember it.
const guildCache = new Map();
async function guildFor(channelId, auth, ...hints) {
  for (const hint of hints) {
    const guild = guildOfLink(hint);
    if (guild) return guild;
  }
  if (guildCache.has(channelId)) return guildCache.get(channelId);
  try {
    const channel = await (await discordFetch(`${API_URL}/channels/${channelId}`, auth)).json();
    // Threads and DMs: guild_id when it's in a server, otherwise a DM ("@me").
    const guild = channel?.guild_id ?? (channel?.type === 1 || channel?.type === 3 ? '@me' : undefined);
    if (guild) guildCache.set(channelId, guild);
    return guild;
  } catch {
    return undefined; // no access to the channel itself: the link falls back to @me
  }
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

// Body for an edit: only the fields given change. Files can't be added on
// an edit (Discord would replace the existing ones), so they're not offered.
function editBody(params, actionName) {
  const embeds = parseJsonParam(params?.embeds, 'embeds', actionName);
  const hasContent = params?.content !== undefined && params?.content !== null && params?.content !== '';
  if (!hasContent && !embeds) {
    throw new Error(`discord.${actionName}: "content" or "embeds" is required`);
  }
  return JSON.stringify({
    ...(hasContent ? { content: String(params.content) } : {}),
    ...(embeds ? { embeds: Array.isArray(embeds) ? embeds : [embeds] } : {}),
    allowed_mentions: isTrue(params?.allowMentions) ? { parse: ['users', 'roles', 'everyone'] } : { parse: [] },
  });
}

// Unicode emoji as is; custom emoji as name:id (from <:name:id> or :name:id:).
function emojiOf(params, actionName) {
  const raw = String(requireParam(params, 'emoji', actionName)).trim();
  return /^<?a?:?(\w+):(\d+)>?$/.exec(raw)?.slice(1, 3).join(':') ?? raw.replace(/^:|:$/g, '');
}

// A message ID from an ID or a message link.
function messageIdOf(value) {
  return String(value).trim().split('/').pop();
}

function simplifyUser(user) {
  return { id: user.id, username: user.username, name: user.global_name ?? user.username, bot: Boolean(user.bot) };
}

function simplifyMessage(message, guildId) {
  return {
    id: message.id,
    channelId: message.channel_id,
    content: message.content ?? '',
    author: message.author ? simplifyUser(message.author) : null,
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

const CREATABLE_TYPES = { text: 0, voice: 2, category: 4, announcement: 5, stage: 13, forum: 15, media: 16 };

function simplifyChannel(c, guildId, categories = {}) {
  return {
    id: c.id,
    name: c.name,
    type: CHANNEL_TYPES[c.type] ?? String(c.type),
    category: categories[c.parent_id] ?? null,
    categoryId: c.parent_id ?? null,
    topic: c.topic ?? '',
    position: c.position ?? 0,
    nsfw: Boolean(c.nsfw),
    slowmodeSeconds: c.rate_limit_per_user ?? 0,
    link: `https://discord.com/channels/${guildId ?? c.guild_id ?? '@me'}/${c.id}`,
  };
}

// A category by ID or by name (case doesn't matter), for creating or moving
// a channel.
async function categoryIdOf(value, guildId, auth, actionName) {
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return text;
  const channels = await (await discordFetch(`${API_URL}/guilds/${guildId}/channels`, auth)).json();
  const found = channels.find((c) => c.type === 4 && c.name.toLowerCase() === text.toLowerCase());
  if (!found) {
    const names = channels.filter((c) => c.type === 4).map((c) => c.name);
    throw new Error(`discord.${actionName}: no category named "${text}". Categories: ${names.join(', ') || 'none'}`);
  }
  return found.id;
}

// A user from an ID, a mention (<@123>, <@!123>) or a profile link.
function userIdOf(value, actionName) {
  const text = String(value).trim();
  const id = /^<@!?(\d+)>$/.exec(text)?.[1] ?? /\/users\/(\d+)/.exec(text)?.[1] ?? (/^\d+$/.test(text) ? text : null);
  if (!id) {
    throw new Error(`discord.${actionName}: "user" must be a user ID (right-click the person → Copy User ID) or a mention like <@123>`);
  }
  return id;
}

// A role by ID, mention (<@&123>) or name (case doesn't matter).
async function roleIdOf(value, guildId, auth, actionName) {
  const text = String(value).trim();
  const id = /^<@&(\d+)>$/.exec(text)?.[1] ?? (/^\d+$/.test(text) ? text : null);
  if (id) return id;
  const roles = await (await discordFetch(`${API_URL}/guilds/${guildId}/roles`, auth)).json();
  const found = roles.find((r) => r.name.toLowerCase() === text.replace(/^@/, '').toLowerCase());
  if (!found) {
    const names = roles.filter((r) => r.name !== '@everyone').map((r) => r.name);
    throw new Error(`discord.${actionName}: no role named "${text}". Roles: ${names.join(', ') || 'none'}`);
  }
  return found.id;
}

// The reason shows in the server's Audit Log.
function reasonHeader(params) {
  return params?.reason ? { 'X-Audit-Log-Reason': encodeURIComponent(String(params.reason).slice(0, 512)) } : {};
}

// Discord answers a missing channel permission with a bare 403; say which.
async function needsManageChannels(promise) {
  try {
    return await promise;
  } catch (error) {
    if (/API error: 403/.test(error.message)) {
      error.message += " (the bot needs the Manage Channels permission: Server Settings → Roles → the bot's role)";
    }
    throw error;
  }
}

// Discord answers moderation it won't allow with a bare 403; say why.
async function moderate(promise, permission) {
  try {
    return await promise;
  } catch (error) {
    if (/API error: 403/.test(error.message)) {
      error.message += ` (the bot needs ${permission}, and its highest role must be above the member's; the server owner can't be moderated)`;
    }
    throw error;
  }
}

function simplifyMember(m, roleNames = {}) {
  const user = m.user ?? {};
  const until = m.communication_disabled_until;
  return {
    id: user.id,
    username: user.username,
    name: m.nick ?? user.global_name ?? user.username,
    nickname: m.nick ?? null,
    bot: Boolean(user.bot),
    roles: (m.roles ?? []).map((id) => ({ id, name: roleNames[id] ?? null })),
    joinedDate: m.joined_at ?? null,
    timedOutUntil: until && new Date(until) > new Date() ? until : null,
  };
}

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

const SERVER_PARAM = {
  name: 'serverId',
  type: 'string',
  label: 'Server',
  description: "The server's ID (right-click the server → Copy Server ID) or a channel link in it.",
  required: true,
};

const USER_PARAM = {
  name: 'user',
  type: 'string',
  label: 'Member',
  description: "The person's user ID (right-click → Copy User ID) or a mention like <@123>.",
  required: true,
};

const ROLE_PARAM = { name: 'role', type: 'string', label: 'Role', description: 'Role name or ID.', required: true };

const REASON_PARAM = { name: 'reason', type: 'string', label: 'Reason', description: "Shown in the server's Audit Log." };

// Edits change only what's given; files stay as they were.
const EDIT_PARAMS = [
  { name: 'content', type: 'string', component: 'textarea', label: 'New text', description: 'Up to 2000 characters of Discord markdown. Empty = keep the current text.' },
  {
    name: 'embeds',
    type: 'variable',
    component: 'textarea',
    label: 'New embeds',
    description: 'Replace the embeds with these (JSON list); [] removes them. Empty = keep the current ones.',
  },
  { name: 'allowMentions', type: 'boolean', label: 'Ping mentions', description: 'Off (default): @mentions in the text show but notify no one.', default: false },
];

// addRole/removeRole: same call, PUT to add, DELETE to remove.
async function changeRole(params, actionName, method) {
  const auth = botAuth(params, actionName);
  const guildId = guildIdOf(requireParam(params, 'serverId', actionName));
  const userId = userIdOf(requireParam(params, 'user', actionName), actionName);
  const roleId = await roleIdOf(requireParam(params, 'role', actionName), guildId, auth, actionName);
  await moderate(
    discordFetch(`${API_URL}/guilds/${guildId}/members/${userId}/roles/${roleId}`, auth, { method, headers: reasonHeader(params) }),
    "the Manage Roles permission (and the role itself must be below the bot's highest role)"
  );
  return { serverId: guildId, userId, roleId, [method === 'PUT' ? 'added' : 'removed']: true };
}

export default {
  group: 'discord',
  name: 'Discord',
  description: 'Posts to Discord through a webhook, or with a bot sends, edits, reads and deletes messages, reacts and sees who reacted, starts threads, manages channels, and lists and moderates members.',
  author: 'Tipeline',
  version: '1.1.0',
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

    async editWebhookMessage(params) {
      const base = webhookBase(requireParam(params, 'webhookUrl', 'editWebhookMessage'), 'editWebhookMessage');
      const messageId = messageIdOf(requireParam(params, 'messageId', 'editWebhookMessage'));
      const body = editBody(params, 'editWebhookMessage');
      const query = params?.threadId ? `?${new URLSearchParams({ thread_id: channelIdOf(params.threadId) })}` : '';
      const response = await discordFetch(`${base}/messages/${messageId}${query}`, null, { method: 'PATCH', body });
      return simplifyMessage(await response.json());
    },

    async deleteWebhookMessage(params) {
      const base = webhookBase(requireParam(params, 'webhookUrl', 'deleteWebhookMessage'), 'deleteWebhookMessage');
      const messageId = messageIdOf(requireParam(params, 'messageId', 'deleteWebhookMessage'));
      await discordFetch(`${base}/messages/${messageId}`, null, { method: 'DELETE' });
      return { deleted: true, messageId };
    },

    async sendMessage(params, task) {
      const auth = botAuth(params, 'sendMessage');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'sendMessage'));
      const body = messageBody(params, task, 'sendMessage', {
        message_reference: params?.replyTo
          ? { message_id: messageIdOf(params.replyTo), fail_if_not_exists: false }
          : undefined,
      });
      const response = await discordFetch(`${API_URL}/channels/${channelId}/messages`, auth, { method: 'POST', body });
      const sent = await response.json();
      return simplifyMessage(sent, sent.guild_id ?? (await guildFor(channelId, auth, params.channelId)));
    },

    // Only the bot's own messages can be edited.
    async editMessage(params) {
      const auth = botAuth(params, 'editMessage');
      const { channelId, messageId } = resolveMessage(params, 'editMessage');
      const body = editBody(params, 'editMessage');
      const response = await discordFetch(`${API_URL}/channels/${channelId}/messages/${messageId}`, auth, { method: 'PATCH', body });
      const edited = await response.json();
      return simplifyMessage(edited, edited.guild_id ?? (await guildFor(channelId, auth, params.messageId, params.channelId)));
    },

    async getMessage(params) {
      const auth = botAuth(params, 'getMessage');
      const { channelId, messageId } = resolveMessage(params, 'getMessage');
      const response = await discordFetch(`${API_URL}/channels/${channelId}/messages/${messageId}`, auth);
      const message = await response.json();
      return simplifyMessage(message, message.guild_id ?? (await guildFor(channelId, auth, params.messageId, params.channelId)));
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
      const guild = messages.length ? await guildFor(channelId, auth, params.channelId) : undefined;
      return messages.slice(0, max).map((m) => simplifyMessage(m, guild));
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
        .map((c) => simplifyChannel(c, guildId, categories))
        .filter((c) => !wanted || c.type === wanted)
        .sort((a, b) => a.position - b.position);
    },

    async getChannel(params) {
      const auth = botAuth(params, 'getChannel');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'getChannel'));
      const channel = await (await discordFetch(`${API_URL}/channels/${channelId}`, auth)).json();
      return simplifyChannel(channel);
    },

    async createChannel(params) {
      const auth = botAuth(params, 'createChannel');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'createChannel'));
      const name = String(requireParam(params, 'name', 'createChannel')).trim();
      const type = params?.type || 'text';
      if (!(type in CREATABLE_TYPES)) {
        throw new Error(`discord.createChannel: "type" must be one of ${Object.keys(CREATABLE_TYPES).join(', ')}`);
      }
      const body = {
        name,
        type: CREATABLE_TYPES[type],
        ...(params?.topic ? { topic: String(params.topic) } : {}),
        ...(params?.category && type !== 'category' ? { parent_id: await categoryIdOf(params.category, guildId, auth, 'createChannel') } : {}),
        ...(isTrue(params?.nsfw) ? { nsfw: true } : {}),
        ...(Number(params?.slowmodeSeconds) > 0 ? { rate_limit_per_user: Math.min(Number(params.slowmodeSeconds), 21600) } : {}),
      };
      const response = await needsManageChannels(
        discordFetch(`${API_URL}/guilds/${guildId}/channels`, auth, { method: 'POST', body: JSON.stringify(body), headers: reasonHeader(params) })
      );
      return simplifyChannel(await response.json(), guildId);
    },

    // Only the fields given change. nsfw is a choice (keep/yes/no) so an
    // untouched switch can't turn it off by accident.
    async updateChannel(params) {
      const auth = botAuth(params, 'updateChannel');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'updateChannel'));
      const given = (v) => v !== undefined && v !== null && v !== '';
      const body = {};
      if (given(params?.name)) body.name = String(params.name).trim();
      if (given(params?.topic)) body.topic = String(params.topic).trim().toLowerCase() === 'none' ? '' : String(params.topic);
      if (params?.nsfw === 'yes' || params?.nsfw === 'no') body.nsfw = params.nsfw === 'yes';
      if (given(params?.slowmodeSeconds)) body.rate_limit_per_user = Math.min(Math.max(Number(params.slowmodeSeconds) || 0, 0), 21600);
      if (given(params?.category)) {
        if (String(params.category).trim().toLowerCase() === 'none') {
          body.parent_id = null;
        } else {
          const current = await (await discordFetch(`${API_URL}/channels/${channelId}`, auth)).json();
          body.parent_id = await categoryIdOf(params.category, current.guild_id, auth, 'updateChannel');
        }
      }
      if (Object.keys(body).length === 0) {
        throw new Error('discord.updateChannel: nothing to change; pass a name, topic, category, nsfw or slowmodeSeconds');
      }
      const response = await needsManageChannels(
        discordFetch(`${API_URL}/channels/${channelId}`, auth, { method: 'PATCH', body: JSON.stringify(body), headers: reasonHeader(params) })
      );
      return simplifyChannel(await response.json());
    },

    // Permanent: Discord has no trash for channels.
    async deleteChannel(params) {
      const auth = botAuth(params, 'deleteChannel');
      const channelId = channelIdOf(requireParam(params, 'channelId', 'deleteChannel'));
      const response = await needsManageChannels(
        discordFetch(`${API_URL}/channels/${channelId}`, auth, { method: 'DELETE', headers: reasonHeader(params) })
      );
      const channel = await response.json();
      return { deleted: true, id: channel.id, name: channel.name };
    },

    // Needs "Server Members Intent" turned on for the bot. Pages of 1000,
    // ordered by user ID.
    async listMembers(params) {
      const auth = botAuth(params, 'listMembers');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'listMembers'));
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 10000);
      const roles = await (await discordFetch(`${API_URL}/guilds/${guildId}/roles`, auth)).json();
      const roleNames = Object.fromEntries(roles.map((r) => [r.id, r.name]));
      const members = [];
      let after;
      try {
        while (members.length < max) {
          const query = new URLSearchParams({ limit: String(Math.min(max - members.length, 1000)), ...(after ? { after } : {}) });
          const page = await (await discordFetch(`${API_URL}/guilds/${guildId}/members?${query}`, auth)).json();
          members.push(...page);
          if (page.length < 1000) break;
          after = page[page.length - 1].user.id;
        }
      } catch (error) {
        if (/API error: 403/.test(error.message)) {
          error.message += ' (turn on "Server Members Intent" on the Bot page of the Developer Portal)';
        }
        throw error;
      }
      return members.slice(0, max).map((m) => simplifyMember(m, roleNames));
    },

    async kickMember(params) {
      const auth = botAuth(params, 'kickMember');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'kickMember'));
      const userId = userIdOf(requireParam(params, 'user', 'kickMember'), 'kickMember');
      await moderate(
        discordFetch(`${API_URL}/guilds/${guildId}/members/${userId}`, auth, { method: 'DELETE', headers: reasonHeader(params) }),
        'the Kick Members permission'
      );
      return { kicked: true, serverId: guildId, userId };
    },

    // Works on people who aren't in the server too (keeps them from joining).
    async banMember(params) {
      const auth = botAuth(params, 'banMember');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'banMember'));
      const userId = userIdOf(requireParam(params, 'user', 'banMember'), 'banMember');
      const hours = Math.min(Math.max(Number(params?.deleteMessagesHours) || 0, 0), 168);
      await moderate(
        discordFetch(`${API_URL}/guilds/${guildId}/bans/${userId}`, auth, {
          method: 'PUT',
          body: JSON.stringify({ delete_message_seconds: Math.round(hours * 3600) }),
          headers: reasonHeader(params),
        }),
        'the Ban Members permission'
      );
      return { banned: true, serverId: guildId, userId, deletedMessagesHours: hours };
    },

    async unbanMember(params) {
      const auth = botAuth(params, 'unbanMember');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'unbanMember'));
      const userId = userIdOf(requireParam(params, 'user', 'unbanMember'), 'unbanMember');
      await moderate(
        discordFetch(`${API_URL}/guilds/${guildId}/bans/${userId}`, auth, { method: 'DELETE', headers: reasonHeader(params) }),
        'the Ban Members permission'
      );
      return { unbanned: true, serverId: guildId, userId };
    },

    // 0 minutes lifts a timeout. Discord allows up to 28 days.
    async timeoutMember(params) {
      const auth = botAuth(params, 'timeoutMember');
      const guildId = guildIdOf(requireParam(params, 'serverId', 'timeoutMember'));
      const userId = userIdOf(requireParam(params, 'user', 'timeoutMember'), 'timeoutMember');
      const minutes = Number(requireParam(params, 'minutes', 'timeoutMember'));
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 40320) {
        throw new Error('discord.timeoutMember: "minutes" must be 0 (lift the timeout) to 40320 (28 days)');
      }
      const until = minutes > 0 ? new Date(Date.now() + minutes * 60000).toISOString() : null;
      await moderate(
        discordFetch(`${API_URL}/guilds/${guildId}/members/${userId}`, auth, {
          method: 'PATCH',
          body: JSON.stringify({ communication_disabled_until: until }),
          headers: reasonHeader(params),
        }),
        'the Moderate Members permission'
      );
      return { serverId: guildId, userId, timedOutUntil: until };
    },

    async addRole(params) {
      return changeRole(params, 'addRole', 'PUT');
    },

    async removeRole(params) {
      return changeRole(params, 'removeRole', 'DELETE');
    },

    async addReaction(params) {
      const auth = botAuth(params, 'addReaction');
      const { channelId, messageId } = resolveMessage(params, 'addReaction');
      // Unicode emoji as is; custom emoji as name:id (from <:name:id>).
      const emoji = emojiOf(params, 'addReaction');
      await discordFetch(
        `${API_URL}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
        auth,
        { method: 'PUT' }
      );
      return { channelId, messageId, emoji };
    },

    // The people who reacted with one emoji, in pages of 100 (ordered by
    // user ID, not by when they reacted). Includes the bot if it reacted too.
    async getReactions(params) {
      const auth = botAuth(params, 'getReactions');
      const { channelId, messageId } = resolveMessage(params, 'getReactions');
      const emoji = emojiOf(params, 'getReactions');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 1000);
      const users = [];
      let after;
      while (users.length < max) {
        const query = new URLSearchParams({ limit: String(Math.min(max - users.length, 100)), ...(after ? { after } : {}) });
        const page = await (
          await discordFetch(`${API_URL}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}?${query}`, auth)
        ).json();
        users.push(...page);
        if (page.length < 100) break;
        after = page[page.length - 1].id;
      }
      return users.slice(0, max).map(simplifyUser);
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
    editWebhookMessage: [
      WEBHOOK_PARAM,
      { name: 'messageId', type: 'string', label: 'Message', description: 'ID or link of a message this webhook sent, e.g. {{ posted.id }}.', required: true },
      ...EDIT_PARAMS,
      { name: 'threadId', type: 'string', label: 'Thread', description: 'ID or link of the thread the message is in, if it is in one.' },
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
    editMessage: [BOT_TOKEN_PARAM, ...MESSAGE_PARAMS, ...EDIT_PARAMS],
    getMessage: [BOT_TOKEN_PARAM, ...MESSAGE_PARAMS],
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
      SERVER_PARAM,
      {
        name: 'type',
        type: 'string',
        label: 'Type',
        enum: ['all', 'text', 'voice', 'category', 'announcement', 'forum', 'stage', 'media'],
        default: 'all',
      },
    ],
    getChannel: [BOT_TOKEN_PARAM, CHANNEL_PARAM],
    createChannel: [
      BOT_TOKEN_PARAM,
      SERVER_PARAM,
      { name: 'name', type: 'string', label: 'Name', description: 'Discord lowercases text channel names and turns spaces into dashes.', required: true },
      { name: 'type', type: 'string', label: 'Type', enum: Object.keys(CREATABLE_TYPES), default: 'text' },
      { name: 'topic', type: 'string', label: 'Topic' },
      { name: 'category', type: 'string', label: 'Category', description: 'Category name or ID to put it under.' },
      { name: 'nsfw', type: 'boolean', label: 'Age-restricted', default: false },
      { name: 'slowmodeSeconds', type: 'number', label: 'Slowmode (seconds)', description: 'Seconds people wait between messages, 0 to 21600.', min: 0, max: 21600 },
      REASON_PARAM,
    ],
    updateChannel: [
      BOT_TOKEN_PARAM,
      CHANNEL_PARAM,
      { name: 'name', type: 'string', label: 'New name', description: 'Empty = keep.' },
      { name: 'topic', type: 'string', label: 'New topic', description: 'Empty = keep; "none" clears it.' },
      { name: 'category', type: 'string', label: 'Move to category', description: 'Category name or ID; "none" takes it out of its category. Empty = keep.' },
      { name: 'nsfw', type: 'string', label: 'Age-restricted', enum: ['keep', 'yes', 'no'], default: 'keep' },
      { name: 'slowmodeSeconds', type: 'number', label: 'Slowmode (seconds)', description: 'Empty = keep; 0 turns it off.', min: 0, max: 21600 },
      REASON_PARAM,
    ],
    deleteChannel: [BOT_TOKEN_PARAM, { ...CHANNEL_PARAM, description: "The channel's ID or link. Deleted for good, with its messages." }, REASON_PARAM],
    listMembers: [
      BOT_TOKEN_PARAM,
      SERVER_PARAM,
      { name: 'maxResults', type: 'number', label: 'Max members', default: 100, min: 1, max: 10000 },
    ],
    kickMember: [BOT_TOKEN_PARAM, SERVER_PARAM, USER_PARAM, REASON_PARAM],
    banMember: [
      BOT_TOKEN_PARAM,
      SERVER_PARAM,
      USER_PARAM,
      { name: 'deleteMessagesHours', type: 'number', label: 'Delete their messages from the last (hours)', description: '0 (default) to 168 (7 days).', default: 0, min: 0, max: 168 },
      REASON_PARAM,
    ],
    unbanMember: [BOT_TOKEN_PARAM, SERVER_PARAM, USER_PARAM, REASON_PARAM],
    timeoutMember: [
      BOT_TOKEN_PARAM,
      SERVER_PARAM,
      USER_PARAM,
      { name: 'minutes', type: 'number', label: 'Minutes', description: "How long they can't post, talk or react. 0 lifts a timeout; up to 40320 (28 days).", required: true, min: 0, max: 40320 },
      REASON_PARAM,
    ],
    addRole: [BOT_TOKEN_PARAM, SERVER_PARAM, USER_PARAM, ROLE_PARAM, REASON_PARAM],
    removeRole: [BOT_TOKEN_PARAM, SERVER_PARAM, USER_PARAM, ROLE_PARAM, REASON_PARAM],
    addReaction: [
      BOT_TOKEN_PARAM,
      ...MESSAGE_PARAMS,
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'A Unicode emoji (👍) or a custom one as name:id.', required: true },
    ],
    getReactions: [
      BOT_TOKEN_PARAM,
      ...MESSAGE_PARAMS,
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'A Unicode emoji (👍) or a custom one as name:id.', required: true },
      { name: 'maxResults', type: 'number', label: 'Max people', default: 100, min: 1, max: 1000 },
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
    editWebhookMessage: 'object',
    deleteWebhookMessage: 'object',
    sendMessage: 'object',
    editMessage: 'object',
    getMessage: 'object',
    getMessages: 'array',
    deleteMessage: 'object',
    listChannels: 'array',
    getChannel: 'object',
    createChannel: 'object',
    updateChannel: 'object',
    deleteChannel: 'object',
    listMembers: 'array',
    kickMember: 'object',
    banMember: 'object',
    unbanMember: 'object',
    timeoutMember: 'object',
    addRole: 'object',
    removeRole: 'object',
    addReaction: 'object',
    getReactions: 'array',
    createThread: 'object',
  },

  docs: {
    sendWebhookMessage: {
      description: 'Posts through a channel webhook: text, embeds and files, under any name and avatar. No bot needed. Returns id, channelId and link.',
      example:
        "- group: discord\n  name: sendWebhookMessage\n  params:\n    webhookUrl: '{{ _env.DISCORD_WEBHOOK_URL }}'\n    content: 'Build **passed**'\n    embeds: '[{\"title\": \"Release 1.2\", \"url\": \"https://example.com\", \"color\": 3066993}]'\n    username: Tipeline\n  destination: posted",
    },
    editWebhookMessage: {
      description: 'Changes the text or embeds of a message the webhook posted. Returns the updated message.',
      example:
        "- group: discord\n  name: editWebhookMessage\n  params:\n    webhookUrl: '{{ _env.DISCORD_WEBHOOK_URL }}'\n    messageId: '{{ posted.id }}'\n    content: 'Build **finished** in 4 min'",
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
    editMessage: {
      description: "Changes the text or embeds of one of the bot's own messages. Returns the updated message.",
      example:
        "- group: discord\n  name: editMessage\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    content: 'Backup **done**'",
    },
    getMessage: {
      description: 'Returns one message with id, content, author, date, attachments, reactions (emoji and count) and link.',
      example:
        "- group: discord\n  name: getMessage\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n  destination: message",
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
    getChannel: {
      description: "Returns one channel with id, name, type, categoryId, topic, slowmode and link.",
      example:
        "- group: discord\n  name: getChannel\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    channelId: '{{ _env.DISCORD_CHANNEL_ID }}'\n  destination: channel",
    },
    createChannel: {
      description: "Creates a channel (text, voice, category, announcement, stage, forum or media), optionally under a category. Returns id, name and link.",
      example:
        "- group: discord\n  name: createChannel\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    name: release-notes\n    topic: One post per release\n    category: Text Channels\n  destination: channel",
    },
    updateChannel: {
      description: "Renames a channel, or changes its topic, category, age restriction or slowmode; what's left empty stays as it is.",
      example:
        "- group: discord\n  name: updateChannel\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    channelId: '{{ channel.id }}'\n    topic: Archived\n    slowmodeSeconds: 60",
    },
    deleteChannel: {
      description: "Deletes a channel and its messages for good (Discord has no trash).",
      example:
        "- group: discord\n  name: deleteChannel\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    channelId: '{{ channel.id }}'\n    reason: No longer needed",
    },
    listMembers: {
      description: "Lists a server's members with id, username, display name, nickname, roles (id and name), join date and timeout. Needs Server Members Intent.",
      example:
        "- group: discord\n  name: listMembers\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    maxResults: 500\n  destination: members",
    },
    kickMember: {
      description: "Removes a member from the server; they can join again with an invite.",
      example:
        "- group: discord\n  name: kickMember\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '123456789012345678'\n    reason: Spam",
    },
    banMember: {
      description: "Bans someone from the server (also people not in it yet), optionally deleting their recent messages.",
      example:
        "- group: discord\n  name: banMember\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '123456789012345678'\n    deleteMessagesHours: 24\n    reason: Spam",
    },
    unbanMember: {
      description: "Lifts a ban, so the person can join again with an invite.",
      example:
        "- group: discord\n  name: unbanMember\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '123456789012345678'",
    },
    timeoutMember: {
      description: "Times a member out (they can't post, talk or react) for some minutes; 0 lifts it. Returns when it ends.",
      example:
        "- group: discord\n  name: timeoutMember\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '<@123456789012345678>'\n    minutes: 60\n    reason: Cool down",
    },
    addRole: {
      description: "Gives a member a role, by role name or ID.",
      example:
        "- group: discord\n  name: addRole\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '123456789012345678'\n    role: Verified",
    },
    removeRole: {
      description: "Takes a role away from a member, by role name or ID.",
      example:
        "- group: discord\n  name: removeRole\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    serverId: '{{ _env.DISCORD_SERVER_ID }}'\n    user: '123456789012345678'\n    role: Verified",
    },
    addReaction: {
      description: 'Reacts to a message with an emoji.',
      example:
        "- group: discord\n  name: addReaction\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    emoji: '✅'",
    },
    getReactions: {
      description: 'Lists the people who reacted to a message with one emoji: id, username, name and whether it is a bot.',
      example:
        "- group: discord\n  name: getReactions\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    emoji: '✅'\n  destination: voters",
    },
    createThread: {
      description: 'Starts a thread on a message or in a channel (a post, in forum channels), optionally with a first message. Returns id, name and link.',
      example:
        "- group: discord\n  name: createThread\n  params:\n    botToken: '{{ _env.DISCORD_BOT_TOKEN }}'\n    messageId: '{{ sent.link }}'\n    name: Discussion\n    content: Let's talk about it here.\n  destination: thread",
    },
  },
};
