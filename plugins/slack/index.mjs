/**
 * Slack plugin — send, reply to, schedule, update and delete messages (also
 * "only visible to you" ones), read threads, upload files, add, remove and
 * read reactions, list, create, update, archive and join channels, manage
 * their members, and find people, via the Slack Web API.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/slack. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a bot token (xoxb-...) as `botToken`. Create an
 * app at https://api.slack.com/apps, add these Bot Token Scopes under OAuth &
 * Permissions, install it to the workspace and copy the Bot User OAuth Token:
 *   chat:write, channels:read, groups:read, channels:history, groups:history,
 *   files:write, reactions:read, reactions:write, users:read, users:read.email
 * and, only for the actions that need them:
 *   chat:write.customize (Post as / Icon on sendMessage and replyInThread),
 *   channels:manage + groups:write (createChannel, updateChannel,
 *   archiveChannel, inviteToChannel, removeFromChannel), channels:join
 *   (joinChannel).
 * Leave "Token Rotation" off: rotated tokens expire after 12 hours, and Slack
 * can't turn rotation off again for that app.
 * Workflows read it from ~/.tipeline/.env as {{ _env.SLACK_BOT_TOKEN }}.
 * The bot must be in a channel (/invite @yourbot, or joinChannel for public
 * ones) to post or read there.
 *
 * Channels and messages: `channel` takes an ID (C0123...), a name ("#general"
 * or "general"; looked up with conversations.list and remembered for 10
 * minutes), or a channel link. `ts` (a message's timestamp, Slack's message
 * ID) also takes the message's link (Copy link in Slack), which carries the
 * channel too. People: a member ID (U0123...), a <@U0123...> mention, or an
 * email address.
 *
 * Usage in a task YAML: see plugins/slack/examples/slack-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const API_URL = 'https://slack.com/api';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`slack.${actionName}: "${name}" param is required`);
  }
  return value;
}

// blocks are structural — a literal JSON array typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an array and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `slack.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

function isTrue(value) {
  return value === true || value === 'true';
}

// "a, b" / "a\nb" / ["a", "b"] / '["a","b"]' → ['a', 'b'].
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map((v) => String(v).trim()).filter(Boolean);
    } catch {
      // fall through to splitting
    }
  }
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function clampMax(value, fallback, cap) {
  return Math.min(Math.max(Number(value) || fallback, 1), cap);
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

// Calls a Web API method. Slack answers 200 with { ok: false, error } for most
// failures, so both the status and `ok` are checked. GET for read methods
// (query string), POST JSON for the rest. One retry when rate limited.
async function slackFetch(botToken, method, args = {}, { httpMethod = 'POST', form = false } = {}) {
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  for (let attempt = 0; ; attempt++) {
    let url = `${API_URL}/${method}`;
    const init = { method: httpMethod, headers: { Authorization: `Bearer ${String(botToken).trim()}` } };
    if (httpMethod === 'GET') {
      url += `?${new URLSearchParams(Object.entries(clean).map(([k, v]) => [k, String(v)]))}`;
    } else if (form) {
      init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = new URLSearchParams(Object.entries(clean).map(([k, v]) => [k, String(v)])).toString();
    } else {
      init.headers['Content-Type'] = 'application/json; charset=utf-8';
      init.body = JSON.stringify(clean);
    }
    const response = await fetch(url, init);
    const retryAfter = Number(response.headers.get('retry-after'));
    if (response.status === 429 && attempt === 0 && retryAfter <= 30) {
      await sleep(retryAfter * 1000);
      continue;
    }
    const body = await response.text();
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      data = { ok: false, error: body };
    }
    if (!response.ok || !data.ok) {
      const detail = data.needed ? ` (missing scope: ${data.needed})` : '';
      throw new Error(`Slack API error: ${response.status} ${response.statusText} - ${data.error}${detail}`);
    }
    return data;
  }
}

// Runs a Slack call and returns `fallback` instead of failing when Slack
// answers with one of `codes` (e.g. already_reacted): states that are already
// what the action wanted aren't worth failing a run over.
async function tolerate(promise, codes, fallback) {
  try {
    return await promise;
  } catch (err) {
    if (codes.some((code) => err.message.includes(` - ${code}`))) return fallback;
    throw err;
  }
}

// Small in-memory caches. Core keeps the plugin module loaded, so a name or a
// person looked up once is reused across steps and polls (an approval checks
// reactions every few seconds). Keyed by token so workspaces never mix.
const CACHE_TTL_MS = 10 * 60 * 1000;
const channelCache = new Map(); // `${token}|${name}` → { id, at }
const userCache = new Map(); // `${token}|${userId}` → { user, at }

function cacheGet(cache, key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(cache, key, value) {
  cache.set(key, { value, at: Date.now() });
}

// Runs fn over items with at most `limit` calls in flight.
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// "https://x.slack.com/archives/C0123/p1761400000123456" → { channel, ts }.
// Threaded links carry thread_ts too.
function parseMessageLink(value) {
  const match = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(String(value));
  if (!match) return null;
  const threadTs = /[?&]thread_ts=([\d.]+)/.exec(String(value))?.[1];
  return { channel: match[1], ts: `${match[2]}.${match[3]}`, threadTs };
}

function messageLink(channel, ts) {
  return channel && ts ? `https://slack.com/archives/${channel}/p${String(ts).replace('.', '')}` : null;
}

// Channel IDs start with C (public), G (private) or D (direct message).
async function resolveChannel(botToken, value, actionName) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`slack.${actionName}: "channel" param is required`);
  const fromLink = /\/(?:archives|client\/[A-Z0-9]+)\/([A-Z0-9]+)/.exec(text);
  if (fromLink) return fromLink[1];
  if (/^[CGD][A-Z0-9]{6,}$/.test(text)) return text;
  // A user ID: posting to it opens a DM with that person.
  if (/^[UW][A-Z0-9]{6,}$/.test(text)) return text;
  const name = text.replace(/^#/, '').toLowerCase();
  const key = `${botToken}|${name}`;
  const cached = cacheGet(channelCache, key);
  if (cached) return cached;
  let cursor;
  do {
    const page = await slackFetch(
      botToken,
      'conversations.list',
      { types: 'public_channel,private_channel', exclude_archived: true, limit: 1000, cursor },
      { httpMethod: 'GET' }
    );
    const found = page.channels.find((c) => c.name === name);
    if (found) {
      cacheSet(channelCache, key, found.id);
      return found.id;
    }
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  throw new Error(
    `slack.${actionName}: no channel named "${name}" that the bot can see — check the name, or invite the bot to the private channel`
  );
}

// Channel and ts from a message link, or from the two params.
async function resolveMessage(botToken, params, actionName, tsParam = 'ts') {
  const ts = requireParam(params, tsParam, actionName);
  const link = parseMessageLink(ts);
  if (link) return { channel: link.channel, ts: link.ts, threadTs: link.threadTs };
  if (!/^\d+\.\d+$/.test(String(ts).trim())) {
    throw new Error(`slack.${actionName}: "${tsParam}" must be a message timestamp like 1761400000.123456, or the message's link`);
  }
  if (!params?.channel) {
    throw new Error(`slack.${actionName}: "channel" param is required when "${tsParam}" is a timestamp rather than a message link`);
  }
  return { channel: await resolveChannel(botToken, params.channel, actionName), ts: String(ts).trim() };
}

// The thread a message belongs to, for actions that can post or schedule into
// one: a link or ts in `threadTs`. Returns the thread's parent ts.
async function resolveThread(botToken, params, channel, actionName) {
  if (!params?.threadTs) return undefined;
  const { ts, threadTs } = await resolveMessage(botToken, { ts: params.threadTs, channel }, actionName);
  return threadTs ?? ts;
}

// "U0123ABC", "<@U0123ABC>", "<@U0123ABC|ana>" or an email address → member ID.
async function resolveUser(botToken, value, actionName, paramName = 'user') {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`slack.${actionName}: "${paramName}" param is required`);
  const mention = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(text);
  if (mention) return mention[1];
  if (/^[UW][A-Z0-9]{6,}$/.test(text)) return text;
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) {
    const data = await tolerate(
      slackFetch(botToken, 'users.lookupByEmail', { email: text }, { httpMethod: 'GET' }),
      ['users_not_found'],
      null
    );
    if (!data) throw new Error(`slack.${actionName}: nobody in the workspace has the email "${text}"`);
    return data.user.id;
  }
  throw new Error(
    `slack.${actionName}: "${paramName}" must be a member ID (U0123...), a <@U0123...> mention or an email address, not "${text}"`
  );
}

// Slack timestamps are seconds since the epoch, as a string.
function toTs(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (/^\d+(\.\d+)?$/.test(String(value))) return String(value);
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) throw new Error(`"${value}" is not a date`);
  return (ms / 1000).toFixed(6);
}

function tsToIso(ts) {
  return ts ? new Date(Number(ts) * 1000).toISOString() : null;
}

// Emoji params take Slack's name (white_check_mark, :eyes:) or, for the
// common ones, the emoji itself.
const EMOJI_NAMES = {
  '✅': 'white_check_mark',
  '✔': 'heavy_check_mark',
  '❌': 'x',
  '✖': 'heavy_multiplication_x',
  '👍': '+1',
  '👎': '-1',
  '👀': 'eyes',
  '🎉': 'tada',
  '🚀': 'rocket',
  '🙏': 'pray',
  '❤': 'heart',
  '🔥': 'fire',
  '⏳': 'hourglass_flowing_sand',
};

function emojiName(value) {
  const text = String(value ?? '').trim().replace(/️/g, '');
  return EMOJI_NAMES[text] ?? text.replace(/^:|:$/g, '');
}

function simplifyMessage(message, channel) {
  return {
    ts: message.ts,
    channel,
    date: tsToIso(message.ts),
    user: message.user ?? message.bot_id ?? null,
    text: message.text ?? '',
    threadTs: message.thread_ts ?? null,
    replyCount: message.reply_count ?? 0,
    ...(message.files ? { files: message.files.map((f) => ({ id: f.id, name: f.name, url: f.url_private })) } : {}),
    ...(message.reactions ? { reactions: message.reactions.map((r) => ({ name: r.name, count: r.count })) } : {}),
    link: messageLink(channel, message.ts),
  };
}

function simplifyChannel(c) {
  return {
    id: c.id,
    name: c.name,
    isPrivate: Boolean(c.is_private),
    isMember: Boolean(c.is_member),
    isArchived: Boolean(c.is_archived),
    memberCount: c.num_members ?? null,
    topic: c.topic?.value ?? '',
    purpose: c.purpose?.value ?? '',
    created: c.created ? new Date(c.created * 1000).toISOString() : null,
    link: `https://slack.com/archives/${c.id}`,
  };
}

function simplifyUser(u) {
  return {
    id: u.id,
    name: u.name,
    realName: u.real_name ?? u.profile?.real_name ?? '',
    displayName: u.profile?.display_name ?? '',
    email: u.profile?.email ?? '',
    title: u.profile?.title ?? '',
    timezone: u.tz ?? null,
    isBot: Boolean(u.is_bot) || u.id === 'USLACKBOT',
    isAdmin: Boolean(u.is_admin),
    isDeleted: Boolean(u.deleted),
    image: u.profile?.image_192 ?? null,
  };
}

async function getUserCached(botToken, id) {
  const key = `${botToken}|${id}`;
  const cached = cacheGet(userCache, key);
  if (cached) return cached;
  const data = await slackFetch(botToken, 'users.info', { user: id }, { httpMethod: 'GET' });
  const user = simplifyUser(data.user);
  cacheSet(userCache, key, user);
  return user;
}

function messageBody(params, actionName) {
  const blocks = parseJsonParam(params?.blocks, 'blocks', actionName);
  if (blocks !== undefined && !Array.isArray(blocks)) {
    throw new Error(`slack.${actionName}: "blocks" must be a list of Block Kit blocks`);
  }
  if (!params?.text && !blocks) throw new Error(`slack.${actionName}: "text" or "blocks" is required`);
  return {
    // With blocks, text is the notification/fallback text.
    text: params?.text ? String(params.text) : undefined,
    blocks,
    ...(isTrue(params?.disableUnfurl) ? { unfurl_links: false, unfurl_media: false } : {}),
  };
}

// A different name and icon for one message (needs chat:write.customize).
function senderFields(params) {
  const icon = String(params?.icon ?? '').trim();
  return {
    username: params?.postAs ? String(params.postAs) : undefined,
    ...(icon ? (/^https?:\/\//.test(icon) ? { icon_url: icon } : { icon_emoji: `:${emojiName(icon)}:` }) : {}),
  };
}

async function postMessage(botToken, channel, body, threadTs, broadcast) {
  const data = await slackFetch(botToken, 'chat.postMessage', {
    channel,
    ...body,
    thread_ts: threadTs,
    ...(threadTs && broadcast ? { reply_broadcast: true } : {}),
  });
  return {
    ...simplifyMessage(data.message ?? {}, data.channel),
    ts: data.ts,
    channel: data.channel,
    link: messageLink(data.channel, data.ts),
  };
}

// Pages through a cursor-paginated method until `max` items are collected.
async function paginate(botToken, method, args, itemsKey, max, pageLimit = 200) {
  const items = [];
  let cursor;
  do {
    const page = await slackFetch(
      botToken,
      method,
      { ...args, limit: Math.min(max - items.length, pageLimit), cursor },
      { httpMethod: 'GET' }
    );
    items.push(...(page[itemsKey] ?? []));
    cursor = page.response_metadata?.next_cursor;
  } while (cursor && items.length < max);
  return items.slice(0, max);
}

const BOT_TOKEN_PARAM = {
  name: 'botToken',
  type: 'string',
  label: 'Bot Token',
  description: 'The xoxb-... Bot User OAuth Token, e.g. {{ _env.SLACK_BOT_TOKEN }}.',
  required: true,
};

const CHANNEL_PARAM = {
  name: 'channel',
  type: 'string',
  label: 'Channel',
  description: 'Channel ID (C0123...), name (#general), or link. A user ID (U0123...) sends a direct message.',
  required: true,
};

const CHANNEL_ONLY_PARAM = {
  ...CHANNEL_PARAM,
  description: 'Channel ID (C0123...), name (#general), or link.',
};

const MESSAGE_CHANNEL_PARAM = {
  ...CHANNEL_PARAM,
  required: false,
  description: 'Channel ID, name or link. Empty when "Message" is a message link.',
};

const TS_PARAM = {
  name: 'ts',
  type: 'string',
  label: 'Message',
  description: "The message's link (Copy link in Slack) or its ts, e.g. {{ sent.ts }}.",
  required: true,
};

const USER_PARAM = {
  name: 'user',
  type: 'string',
  label: 'Person',
  description: 'Member ID (U0123...), <@U0123...> mention, or email address.',
  required: true,
};

const THREAD_PARAM = {
  name: 'threadTs',
  type: 'string',
  label: 'In thread',
  description: 'Link or ts of a message, to post into its thread. Empty = in the channel.',
};

const TEXT_PARAMS = [
  {
    name: 'text',
    type: 'string',
    component: 'textarea',
    label: 'Text',
    description: 'Slack markdown: *bold*, _italic_, <https://x.com|link>, <@U0123> mentions. With blocks, the notification text.',
  },
  {
    name: 'blocks',
    type: 'variable',
    component: 'textarea',
    label: 'Blocks',
    description: 'Block Kit blocks as JSON (build them at https://app.slack.com/block-kit-builder), or a {= variable =}.',
  },
  { name: 'disableUnfurl', type: 'boolean', label: 'No link previews', default: false },
];

const SENDER_PARAMS = [
  {
    name: 'postAs',
    type: 'string',
    label: 'Post as',
    description: "A different name for this message instead of the bot's. Needs the chat:write.customize scope.",
  },
  {
    name: 'icon',
    type: 'string',
    label: 'Icon',
    description: 'An emoji (:robot_face:) or an image URL to show instead of the bot\'s icon. Needs chat:write.customize.',
  },
];

const MAX_USERS_PARAM = { name: 'maxResults', type: 'number', label: 'Max people', default: 100, min: 1, max: 1000 };

export default {
  group: 'slack',
  name: 'Slack',
  description:
    'Sends, schedules, replies to and updates Slack messages, reads threads, uploads files, works with reactions, manages channels and their members, and finds people.',
  author: 'Tipeline',
  version: '1.1.0',
  image: 'image.png',

  actions: {
    // ── Messages ────────────────────────────────────────────────────────────

    async sendMessage(params) {
      const botToken = requireParam(params, 'botToken', 'sendMessage');
      const channel = await resolveChannel(botToken, params?.channel, 'sendMessage');
      return await postMessage(botToken, channel, { ...messageBody(params, 'sendMessage'), ...senderFields(params) });
    },

    async replyInThread(params) {
      const botToken = requireParam(params, 'botToken', 'replyInThread');
      const { channel, ts, threadTs } = await resolveMessage(botToken, params, 'replyInThread');
      // Replying to a reply goes into the same thread.
      return await postMessage(
        botToken,
        channel,
        { ...messageBody(params, 'replyInThread'), ...senderFields(params) },
        threadTs ?? ts,
        isTrue(params?.alsoSendToChannel)
      );
    },

    // Only `user` sees it, marked "Only visible to you"; it isn't kept in the
    // channel's history, so it can't be read, edited or deleted afterwards.
    async sendEphemeral(params) {
      const botToken = requireParam(params, 'botToken', 'sendEphemeral');
      const channel = await resolveChannel(botToken, params?.channel, 'sendEphemeral');
      const user = await resolveUser(botToken, params?.user, 'sendEphemeral');
      const body = messageBody(params, 'sendEphemeral');
      const threadTs = await resolveThread(botToken, params, channel, 'sendEphemeral');
      const data = await slackFetch(botToken, 'chat.postEphemeral', { channel, user, ...body, thread_ts: threadTs });
      return { channel, user, ts: data.message_ts ?? null };
    },

    async scheduleMessage(params) {
      const botToken = requireParam(params, 'botToken', 'scheduleMessage');
      const channel = await resolveChannel(botToken, params?.channel, 'scheduleMessage');
      const when = requireParam(params, 'postAt', 'scheduleMessage');
      let postAt;
      try {
        postAt = Math.floor(Number(toTs(when)));
      } catch (err) {
        throw new Error(`slack.scheduleMessage: ${err.message}`);
      }
      if (postAt <= Date.now() / 1000) {
        throw new Error(`slack.scheduleMessage: "postAt" must be in the future (Slack allows up to 120 days ahead)`);
      }
      const body = messageBody(params, 'scheduleMessage');
      const threadTs = await resolveThread(botToken, params, channel, 'scheduleMessage');
      const data = await slackFetch(botToken, 'chat.scheduleMessage', { channel, post_at: postAt, ...body, thread_ts: threadTs });
      return { id: data.scheduled_message_id, channel: data.channel ?? channel, postAt: tsToIso(data.post_at ?? postAt) };
    },

    async listScheduledMessages(params) {
      const botToken = requireParam(params, 'botToken', 'listScheduledMessages');
      const channel = params?.channel ? await resolveChannel(botToken, params.channel, 'listScheduledMessages') : undefined;
      const max = clampMax(params?.maxResults, 100, 1000);
      const items = await paginate(botToken, 'chat.scheduledMessages.list', { channel }, 'scheduled_messages', max, 100);
      return items.map((m) => ({
        id: m.id,
        channel: m.channel_id,
        postAt: tsToIso(m.post_at),
        createdAt: tsToIso(m.date_created),
        text: m.text ?? '',
      }));
    },

    async deleteScheduledMessage(params) {
      const botToken = requireParam(params, 'botToken', 'deleteScheduledMessage');
      const id = String(requireParam(params, 'scheduledMessageId', 'deleteScheduledMessage')).trim();
      const channel = await resolveChannel(botToken, params?.channel, 'deleteScheduledMessage');
      await slackFetch(botToken, 'chat.deleteScheduledMessage', { channel, scheduled_message_id: id });
      return { deleted: true, id, channel };
    },

    async updateMessage(params) {
      const botToken = requireParam(params, 'botToken', 'updateMessage');
      const { channel, ts } = await resolveMessage(botToken, params, 'updateMessage');
      const data = await slackFetch(botToken, 'chat.update', { channel, ts, ...messageBody(params, 'updateMessage') });
      return { ts: data.ts, channel: data.channel, text: data.text ?? '', link: messageLink(data.channel, data.ts) };
    },

    async deleteMessage(params) {
      const botToken = requireParam(params, 'botToken', 'deleteMessage');
      const { channel, ts } = await resolveMessage(botToken, params, 'deleteMessage');
      await slackFetch(botToken, 'chat.delete', { channel, ts });
      return { deleted: true, channel, ts };
    },

    async getChannelHistory(params) {
      const botToken = requireParam(params, 'botToken', 'getChannelHistory');
      const channel = await resolveChannel(botToken, params?.channel, 'getChannelHistory');
      const max = clampMax(params?.maxResults, 100, 1000);
      let oldest;
      let latest;
      try {
        oldest = toTs(params?.after);
        latest = toTs(params?.before);
      } catch (err) {
        throw new Error(`slack.getChannelHistory: ${err.message}`);
      }
      const messages = [];
      let cursor;
      do {
        const page = await slackFetch(
          botToken,
          'conversations.history',
          { channel, oldest, latest, limit: Math.min(max - messages.length, 200), cursor },
          { httpMethod: 'GET' }
        );
        messages.push(...page.messages.map((m) => simplifyMessage(m, channel)));
        cursor = page.has_more ? page.response_metadata?.next_cursor : undefined;
      } while (cursor && messages.length < max);
      return messages.slice(0, max);
    },

    // conversations.replies returns the thread's first message on every page;
    // it's dropped from the replies and added once at the top when asked for.
    async getThreadReplies(params) {
      const botToken = requireParam(params, 'botToken', 'getThreadReplies');
      const { channel, ts, threadTs } = await resolveMessage(botToken, params, 'getThreadReplies');
      const root = threadTs ?? ts;
      const max = clampMax(params?.maxResults, 100, 1000);
      let oldest;
      try {
        oldest = toTs(params?.after);
      } catch (err) {
        throw new Error(`slack.getThreadReplies: ${err.message}`);
      }
      let parent = null;
      const replies = [];
      let cursor;
      do {
        const page = await slackFetch(
          botToken,
          'conversations.replies',
          { channel, ts: root, oldest, limit: 200, cursor },
          { httpMethod: 'GET' }
        );
        for (const m of page.messages ?? []) {
          if (m.ts === root) parent ??= m;
          else replies.push(m);
        }
        cursor = page.has_more ? page.response_metadata?.next_cursor : undefined;
      } while (cursor && replies.length < max);
      const list = replies.slice(0, max).map((m) => simplifyMessage(m, channel));
      return isTrue(params?.includeParent) && parent ? [simplifyMessage(parent, channel), ...list] : list;
    },

    // ── Files ───────────────────────────────────────────────────────────────

    // Uploads in three steps: ask for an upload URL, send the bytes there,
    // then complete the upload, which shares the file in the channel.
    async uploadFile(params, task) {
      const botToken = requireParam(params, 'botToken', 'uploadFile');
      const filePath = resolvePath(requireParam(params, 'path', 'uploadFile'), task);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`slack.uploadFile: file not found: ${filePath}`);
      }

      let channel;
      let threadTs;
      if (params?.threadTs) {
        ({ channel, ts: threadTs } = await resolveMessage(
          botToken,
          { ts: params.threadTs, channel: params.channel },
          'uploadFile'
        ));
      } else if (params?.channel) {
        channel = await resolveChannel(botToken, params.channel, 'uploadFile');
      }

      const data = await fs.promises.readFile(filePath);
      const filename = params?.filename || path.basename(filePath);
      const { upload_url: uploadUrl, file_id: fileId } = await slackFetch(
        botToken,
        'files.getUploadURLExternal',
        { filename, length: data.length },
        { form: true }
      );

      const uploaded = await fetch(uploadUrl, { method: 'POST', body: data });
      if (!uploaded.ok) {
        throw new Error(`Slack API error: ${uploaded.status} ${uploaded.statusText} - the file upload failed`);
      }

      const done = await slackFetch(botToken, 'files.completeUploadExternal', {
        files: [{ id: fileId, title: params?.title || filename }],
        channel_id: channel,
        thread_ts: threadTs,
        initial_comment: params?.comment,
      });
      const file = done.files?.[0] ?? { id: fileId };
      return { id: file.id, name: file.name ?? filename, title: file.title ?? params?.title ?? filename, permalink: file.permalink ?? null, channel: channel ?? null };
    },

    async deleteFile(params) {
      const botToken = requireParam(params, 'botToken', 'deleteFile');
      const fileId = String(requireParam(params, 'fileId', 'deleteFile')).trim();
      // A permalink ends in /F0123ABC/filename; take the ID from it.
      const id = /\/(F[A-Z0-9]+)(?:\/|$)/.exec(fileId)?.[1] ?? fileId;
      await slackFetch(botToken, 'files.delete', { file: id });
      return { deleted: true, id };
    },

    // ── Reactions ───────────────────────────────────────────────────────────

    async addReaction(params) {
      const botToken = requireParam(params, 'botToken', 'addReaction');
      const { channel, ts } = await resolveMessage(botToken, params, 'addReaction');
      const name = emojiName(requireParam(params, 'emoji', 'addReaction'));
      await tolerate(slackFetch(botToken, 'reactions.add', { channel, timestamp: ts, name }), ['already_reacted']);
      return { channel, ts, emoji: name };
    },

    async removeReaction(params) {
      const botToken = requireParam(params, 'botToken', 'removeReaction');
      const { channel, ts } = await resolveMessage(botToken, params, 'removeReaction');
      const name = emojiName(requireParam(params, 'emoji', 'removeReaction'));
      const removed = await tolerate(
        slackFetch(botToken, 'reactions.remove', { channel, timestamp: ts, name }).then(() => true),
        ['no_reaction'],
        false
      );
      return { channel, ts, emoji: name, removed };
    },

    // Who reacted with one emoji, as people (names cached for 10 minutes).
    // Skin tones count as the same emoji: +1::skin-tone-3 is +1.
    async getReactions(params) {
      const botToken = requireParam(params, 'botToken', 'getReactions');
      const { channel, ts } = await resolveMessage(botToken, params, 'getReactions');
      const wanted = emojiName(requireParam(params, 'emoji', 'getReactions'));
      let data;
      try {
        data = await slackFetch(botToken, 'reactions.get', { channel, timestamp: ts, full: true }, { httpMethod: 'GET' });
      } catch (err) {
        if (!err.message.includes(' - message_not_found')) throw err;
        throw new Error(`slack.getReactions: the message ${messageLink(channel, ts)} was not found; it was deleted, or the bot can't see that channel`);
      }
      const reactions = data.message?.reactions ?? data.file?.reactions ?? [];
      const ids = [
        ...new Set(reactions.filter((r) => r.name.split('::')[0] === wanted).flatMap((r) => r.users ?? [])),
      ];
      return await mapLimit(ids, 5, (id) => getUserCached(botToken, id));
    },

    // ── Channels ────────────────────────────────────────────────────────────

    async listChannels(params) {
      const botToken = requireParam(params, 'botToken', 'listChannels');
      const max = clampMax(params?.maxResults, 200, 5000);
      const types = { public: 'public_channel', private: 'private_channel', all: 'public_channel,private_channel' }[
        params?.types || 'all'
      ];
      const nameFilter = String(params?.nameContains ?? '').toLowerCase();
      const channels = [];
      let cursor;
      do {
        const page = await slackFetch(
          botToken,
          'conversations.list',
          { types, exclude_archived: !isTrue(params?.includeArchived), limit: 1000, cursor },
          { httpMethod: 'GET' }
        );
        for (const c of page.channels) {
          if (nameFilter && !c.name.toLowerCase().includes(nameFilter)) continue;
          channels.push(simplifyChannel(c));
        }
        cursor = page.response_metadata?.next_cursor;
      } while (cursor && channels.length < max);
      return channels.slice(0, max);
    },

    async getChannel(params) {
      const botToken = requireParam(params, 'botToken', 'getChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'getChannel');
      const data = await slackFetch(botToken, 'conversations.info', { channel, include_num_members: true }, { httpMethod: 'GET' });
      return simplifyChannel(data.channel);
    },

    // Slack channel names are lowercase letters, digits, - and _, up to 80
    // characters; "Release 2.0 Notes" becomes release-20-notes.
    async createChannel(params) {
      const botToken = requireParam(params, 'botToken', 'createChannel');
      const raw = String(requireParam(params, 'name', 'createChannel'));
      const name = raw
        .trim()
        .replace(/^#/, '')
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9_-]/g, '')
        .slice(0, 80);
      if (!name) throw new Error(`slack.createChannel: "${raw}" has no letters or digits to make a channel name from`);
      let data;
      try {
        data = await slackFetch(botToken, 'conversations.create', { name, is_private: isTrue(params?.isPrivate) });
      } catch (err) {
        if (err.message.includes(' - name_taken')) {
          throw new Error(`slack.createChannel: a channel named "${name}" already exists (archived channels count too)`);
        }
        throw err;
      }
      cacheSet(channelCache, `${botToken}|${name}`, data.channel.id);
      const channel = data.channel.id;
      if (params?.topic) await slackFetch(botToken, 'conversations.setTopic', { channel, topic: String(params.topic) });
      if (params?.purpose) await slackFetch(botToken, 'conversations.setPurpose', { channel, purpose: String(params.purpose) });
      return simplifyChannel({
        ...data.channel,
        ...(params?.topic ? { topic: { value: String(params.topic) } } : {}),
        ...(params?.purpose ? { purpose: { value: String(params.purpose) } } : {}),
      });
    },

    // Renames and/or sets the topic and purpose; empty fields stay as they
    // are. The bot must be in the channel.
    async updateChannel(params) {
      const botToken = requireParam(params, 'botToken', 'updateChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'updateChannel');
      if (!params?.name && !params?.topic && !params?.purpose) {
        throw new Error('slack.updateChannel: pass a new "name", "topic" or "purpose"');
      }
      if (params?.name) {
        const name = String(params.name).trim().replace(/^#/, '').toLowerCase().replace(/\s+/g, '-');
        await slackFetch(botToken, 'conversations.rename', { channel, name });
        for (const [key, hit] of channelCache) if (hit.value === channel) channelCache.delete(key);
        cacheSet(channelCache, `${botToken}|${name}`, channel);
      }
      if (params?.topic) await slackFetch(botToken, 'conversations.setTopic', { channel, topic: String(params.topic) });
      if (params?.purpose) await slackFetch(botToken, 'conversations.setPurpose', { channel, purpose: String(params.purpose) });
      const data = await slackFetch(botToken, 'conversations.info', { channel, include_num_members: true }, { httpMethod: 'GET' });
      return simplifyChannel(data.channel);
    },

    // Archived channels stay readable and searchable; Slack's API has no way
    // for a bot to delete a channel.
    async archiveChannel(params) {
      const botToken = requireParam(params, 'botToken', 'archiveChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'archiveChannel');
      await tolerate(slackFetch(botToken, 'conversations.archive', { channel }), ['already_archived']);
      for (const [key, hit] of channelCache) if (hit.value === channel) channelCache.delete(key);
      return { archived: true, channel };
    },

    // Public channels only; private ones need an /invite from a member.
    async joinChannel(params) {
      const botToken = requireParam(params, 'botToken', 'joinChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'joinChannel');
      const data = await slackFetch(botToken, 'conversations.join', { channel });
      return simplifyChannel({ ...data.channel, is_member: true });
    },

    async getChannelMembers(params) {
      const botToken = requireParam(params, 'botToken', 'getChannelMembers');
      const channel = await resolveChannel(botToken, params?.channel, 'getChannelMembers');
      const max = clampMax(params?.maxResults, 100, 1000);
      const ids = await paginate(botToken, 'conversations.members', { channel }, 'members', max);
      return await mapLimit(ids, 5, (id) => getUserCached(botToken, id));
    },

    // People already in the channel are skipped, not an error.
    async inviteToChannel(params) {
      const botToken = requireParam(params, 'botToken', 'inviteToChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'inviteToChannel');
      const people = parseList(requireParam(params, 'users', 'inviteToChannel'));
      if (!people.length) throw new Error('slack.inviteToChannel: "users" param is required');
      const ids = [...new Set(await Promise.all(people.map((p) => resolveUser(botToken, p, 'inviteToChannel', 'users'))))];
      await tolerate(
        slackFetch(botToken, 'conversations.invite', { channel, users: ids.join(','), ...(ids.length > 1 ? { force: true } : {}) }),
        ['already_in_channel']
      );
      return { channel, users: ids };
    },

    async removeFromChannel(params) {
      const botToken = requireParam(params, 'botToken', 'removeFromChannel');
      const channel = await resolveChannel(botToken, params?.channel, 'removeFromChannel');
      const user = await resolveUser(botToken, params?.user, 'removeFromChannel');
      const removed = await tolerate(
        slackFetch(botToken, 'conversations.kick', { channel, user }).then(() => true),
        ['not_in_channel'],
        false
      );
      return { channel, user, removed };
    },

    // ── People ──────────────────────────────────────────────────────────────

    async findUserByEmail(params) {
      const botToken = requireParam(params, 'botToken', 'findUserByEmail');
      const email = String(requireParam(params, 'email', 'findUserByEmail')).trim();
      let data;
      try {
        data = await slackFetch(botToken, 'users.lookupByEmail', { email }, { httpMethod: 'GET' });
      } catch (err) {
        if (!/users_not_found/.test(err.message)) throw err;
        if (!isTrue(params?.failIfMissing)) return null;
        throw new Error(`slack.findUserByEmail: nobody in the workspace has the email "${email}"`);
      }
      const user = simplifyUser(data.user);
      return { ...user, email: user.email || email };
    },

    async getUser(params) {
      const botToken = requireParam(params, 'botToken', 'getUser');
      const id = await resolveUser(botToken, params?.user, 'getUser');
      const data = await slackFetch(botToken, 'users.info', { user: id }, { httpMethod: 'GET' });
      return simplifyUser(data.user);
    },

    async listUsers(params) {
      const botToken = requireParam(params, 'botToken', 'listUsers');
      const max = clampMax(params?.maxResults, 200, 5000);
      const nameFilter = String(params?.nameContains ?? '').toLowerCase();
      const users = [];
      let cursor;
      do {
        const page = await slackFetch(botToken, 'users.list', { limit: 200, cursor }, { httpMethod: 'GET' });
        for (const member of page.members ?? []) {
          const u = simplifyUser(member);
          if (u.isBot && !isTrue(params?.includeBots)) continue;
          if (u.isDeleted && !isTrue(params?.includeDeleted)) continue;
          if (nameFilter && ![u.name, u.realName, u.displayName].some((n) => n.toLowerCase().includes(nameFilter))) continue;
          users.push(u);
        }
        cursor = page.response_metadata?.next_cursor;
      } while (cursor && users.length < max);
      return users.slice(0, max);
    },
  },

  params: {
    sendMessage: [BOT_TOKEN_PARAM, CHANNEL_PARAM, ...TEXT_PARAMS, ...SENDER_PARAMS],
    replyInThread: [
      BOT_TOKEN_PARAM,
      { ...TS_PARAM, label: 'Reply to', description: "The link or ts of the message to reply to, e.g. {{ sent.ts }}." },
      MESSAGE_CHANNEL_PARAM,
      ...TEXT_PARAMS,
      { name: 'alsoSendToChannel', type: 'boolean', label: 'Also send to channel', default: false },
      ...SENDER_PARAMS,
    ],
    sendEphemeral: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The person and the bot must both be in it.' },
      { ...USER_PARAM, label: 'Visible to', description: 'Who sees it: member ID (U0123...), <@U0123...> mention, or email.' },
      ...TEXT_PARAMS,
      THREAD_PARAM,
    ],
    scheduleMessage: [
      BOT_TOKEN_PARAM,
      CHANNEL_PARAM,
      { name: 'postAt', type: 'date', component: 'datetime', label: 'Send at', description: 'When to post it, up to 120 days ahead.', required: true },
      ...TEXT_PARAMS,
      THREAD_PARAM,
    ],
    listScheduledMessages: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, required: false, description: 'Only this channel (ID, name or link). Empty = every channel.' },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 100, min: 1, max: 1000 },
    ],
    deleteScheduledMessage: [
      BOT_TOKEN_PARAM,
      { name: 'scheduledMessageId', type: 'string', label: 'Scheduled message', description: 'Its id, e.g. {{ scheduled.id }}.', required: true },
      { ...CHANNEL_ONLY_PARAM, description: 'The channel it was scheduled in, e.g. {{ scheduled.channel }}.' },
    ],
    updateMessage: [BOT_TOKEN_PARAM, TS_PARAM, MESSAGE_CHANNEL_PARAM, ...TEXT_PARAMS],
    deleteMessage: [BOT_TOKEN_PARAM, TS_PARAM, MESSAGE_CHANNEL_PARAM],
    getChannelHistory: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The bot must be in the channel.' },
      { name: 'after', type: 'date', component: 'datetime', label: 'After', description: 'Only messages after this time.' },
      { name: 'before', type: 'date', component: 'datetime', label: 'Before', description: 'Only messages before this time.' },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 100, min: 1, max: 1000 },
    ],
    getThreadReplies: [
      BOT_TOKEN_PARAM,
      { ...TS_PARAM, label: 'Thread', description: 'Link or ts of the thread\'s first message, or of any reply in it, e.g. {{ sent.link }}.' },
      MESSAGE_CHANNEL_PARAM,
      { name: 'after', type: 'date', component: 'datetime', label: 'After', description: 'Only replies after this time.' },
      { name: 'includeParent', type: 'boolean', label: 'Include first message', description: 'Put the message that started the thread first in the list.', default: false },
      { name: 'maxResults', type: 'number', label: 'Max replies', default: 100, min: 1, max: 1000 },
    ],
    uploadFile: [
      BOT_TOKEN_PARAM,
      { name: 'path', file: 'read', type: 'string', label: 'File', description: 'Path of the file to upload. Relative paths start at the workflow file.', required: true },
      { ...CHANNEL_ONLY_PARAM, required: false, description: 'Channel to share it in (ID, name or link). Empty = upload without sharing.' },
      { ...THREAD_PARAM, description: 'Link or ts of a message, to share the file as a reply to it.' },
      { name: 'comment', type: 'string', component: 'textarea', label: 'Message', description: 'Text posted with the file.' },
      { name: 'title', type: 'string', label: 'Title' },
      { name: 'filename', type: 'string', label: 'File name', description: 'Name to give it in Slack. Empty = its own name.' },
    ],
    deleteFile: [
      BOT_TOKEN_PARAM,
      { name: 'fileId', type: 'string', label: 'File', description: 'The file ID (F0123...) or permalink, e.g. {{ file.id }}.', required: true },
    ],
    addReaction: [
      BOT_TOKEN_PARAM,
      TS_PARAM,
      MESSAGE_CHANNEL_PARAM,
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'Emoji name (white_check_mark, :eyes:) or a common emoji itself (✅).', required: true },
    ],
    removeReaction: [
      BOT_TOKEN_PARAM,
      TS_PARAM,
      MESSAGE_CHANNEL_PARAM,
      { name: 'emoji', type: 'string', label: 'Emoji', description: "The bot's reaction to remove: white_check_mark, :eyes: or ✅.", required: true },
    ],
    getReactions: [
      BOT_TOKEN_PARAM,
      TS_PARAM,
      MESSAGE_CHANNEL_PARAM,
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'Who reacted with this: white_check_mark, :eyes: or ✅.', required: true },
    ],
    listChannels: [
      BOT_TOKEN_PARAM,
      { name: 'types', type: 'string', label: 'Channels', enum: ['all', 'public', 'private'], default: 'all', description: 'Private channels are only listed when the bot is in them.' },
      { name: 'nameContains', type: 'string', label: 'Name contains' },
      { name: 'includeArchived', type: 'boolean', label: 'Include archived', default: false },
      { name: 'maxResults', type: 'number', label: 'Max channels', default: 200, min: 1, max: 5000 },
    ],
    getChannel: [BOT_TOKEN_PARAM, CHANNEL_ONLY_PARAM],
    createChannel: [
      BOT_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', description: 'Lowercase letters, digits, - and _, up to 80 characters; spaces become -.', required: true },
      { name: 'isPrivate', type: 'boolean', label: 'Private', default: false },
      { name: 'topic', type: 'string', label: 'Topic' },
      { name: 'purpose', type: 'string', label: 'Description', description: 'The channel\'s description (Slack calls it purpose).' },
    ],
    updateChannel: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The bot must be in it.' },
      { name: 'name', type: 'string', label: 'New name', description: 'Empty = keep the name.' },
      { name: 'topic', type: 'string', label: 'Topic', description: 'Empty = keep the topic.' },
      { name: 'purpose', type: 'string', label: 'Description', description: 'Empty = keep the description (purpose).' },
    ],
    archiveChannel: [BOT_TOKEN_PARAM, { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The bot must be in it.' }],
    joinChannel: [BOT_TOKEN_PARAM, { ...CHANNEL_ONLY_PARAM, description: 'A public channel: ID, name or link.' }],
    getChannelMembers: [BOT_TOKEN_PARAM, CHANNEL_ONLY_PARAM, MAX_USERS_PARAM],
    inviteToChannel: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The bot must be in it.' },
      { name: 'users', type: 'string', label: 'People', description: 'Member IDs, mentions or emails, separated by commas.', required: true },
    ],
    removeFromChannel: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_ONLY_PARAM, description: 'Channel ID, name or link. The bot must be in it.' },
      USER_PARAM,
    ],
    findUserByEmail: [
      BOT_TOKEN_PARAM,
      { name: 'email', type: 'string', label: 'Email', required: true },
      { name: 'failIfMissing', type: 'boolean', label: 'Fail if not found', description: 'Off (default): returns null when nobody has that email.', default: false },
    ],
    getUser: [BOT_TOKEN_PARAM, USER_PARAM],
    listUsers: [
      BOT_TOKEN_PARAM,
      { name: 'nameContains', type: 'string', label: 'Name contains', description: 'Matches the username, full name or display name.' },
      { name: 'includeBots', type: 'boolean', label: 'Include bots', default: false },
      { name: 'includeDeleted', type: 'boolean', label: 'Include deactivated', default: false },
      { name: 'maxResults', type: 'number', label: 'Max people', default: 200, min: 1, max: 5000 },
    ],
  },

  returns: {
    sendMessage: 'object',
    replyInThread: 'object',
    sendEphemeral: 'object',
    scheduleMessage: 'object',
    listScheduledMessages: 'array',
    deleteScheduledMessage: 'object',
    updateMessage: 'object',
    deleteMessage: 'object',
    getChannelHistory: 'array',
    getThreadReplies: 'array',
    uploadFile: 'object',
    deleteFile: 'object',
    addReaction: 'object',
    removeReaction: 'object',
    getReactions: 'array',
    listChannels: 'array',
    getChannel: 'object',
    createChannel: 'object',
    updateChannel: 'object',
    archiveChannel: 'object',
    joinChannel: 'object',
    getChannelMembers: 'array',
    inviteToChannel: 'object',
    removeFromChannel: 'object',
    findUserByEmail: 'object',
    getUser: 'object',
    listUsers: 'array',
  },

  docs: {
    sendMessage: {
      description:
        'Posts a message (text and/or Block Kit blocks) to a channel or person, optionally under another name and icon. Returns ts, channel and link.',
      example:
        "- group: slack\n  name: sendMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n    text: '*Deploy finished* :rocket:'\n  destination: sent",
    },
    replyInThread: {
      description: 'Replies in the thread of a message, given its link or ts.',
      example:
        "- group: slack\n  name: replyInThread\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n    text: Details in the report.\n  destination: reply",
    },
    sendEphemeral: {
      description:
        'Posts a message only one person in the channel sees ("Only visible to you"). It is not kept, so it can\'t be edited or deleted later.',
      example:
        "- group: slack\n  name: sendEphemeral\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#support'\n    user: ana@example.com\n    text: Your report is ready.",
    },
    scheduleMessage: {
      description: 'Schedules a message to post later (up to 120 days ahead). Returns its id, channel and postAt.',
      example:
        "- group: slack\n  name: scheduleMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n    postAt: '2026-12-24T09:00:00Z'\n    text: Happy holidays!\n  destination: scheduled",
    },
    listScheduledMessages: {
      description: 'Lists messages the bot has scheduled and not yet posted, with id, channel, postAt and text.',
      example:
        "- group: slack\n  name: listScheduledMessages\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n  destination: scheduled",
    },
    deleteScheduledMessage: {
      description: 'Cancels a scheduled message before it posts.',
      example:
        "- group: slack\n  name: deleteScheduledMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    scheduledMessageId: '{{ scheduled.id }}'\n    channel: '{{ scheduled.channel }}'",
    },
    updateMessage: {
      description: 'Changes the text or blocks of a message the bot sent.',
      example:
        "- group: slack\n  name: updateMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.ts }}'\n    channel: '{{ sent.channel }}'\n    text: '*Deploy finished* :white_check_mark:'",
    },
    deleteMessage: {
      description: 'Deletes a message the bot sent.',
      example:
        "- group: slack\n  name: deleteMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'",
    },
    getChannelHistory: {
      description: 'Returns recent messages in a channel, newest first, with ts, date, user, text, thread info, reactions and link.',
      example:
        "- group: slack\n  name: getChannelHistory\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#support'\n    maxResults: 50\n  destination: messages",
    },
    getThreadReplies: {
      description: "Returns the replies in a message's thread, oldest first, with ts, date, user, text and link.",
      example:
        "- group: slack\n  name: getThreadReplies\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n  destination: replies",
    },
    uploadFile: {
      description: 'Uploads a file and shares it in a channel or thread, with an optional message. Returns id and permalink.',
      example:
        "- group: slack\n  name: uploadFile\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    path: ./report.pdf\n    channel: '#reports'\n    comment: This week's report\n  destination: file",
    },
    deleteFile: {
      description: 'Deletes a file. Bots can delete the files they uploaded.',
      example:
        "- group: slack\n  name: deleteFile\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    fileId: '{{ file.id }}'",
    },
    addReaction: {
      description: 'Adds an emoji reaction to a message. Already reacted is not an error.',
      example:
        "- group: slack\n  name: addReaction\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n    emoji: white_check_mark",
    },
    removeReaction: {
      description: "Removes the bot's reaction from a message. removed is false when it wasn't there.",
      example:
        "- group: slack\n  name: removeReaction\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n    emoji: eyes",
    },
    getReactions: {
      description:
        'Lists the people who reacted to a message with an emoji (any skin tone): id, name, realName, email, isBot. Empty when nobody did.',
      example:
        "- group: slack\n  name: getReactions\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n    emoji: white_check_mark\n  destination: approvals",
    },
    listChannels: {
      description: 'Lists channels with id, name, isPrivate, isMember, memberCount, topic, purpose and link.',
      example:
        "- group: slack\n  name: listChannels\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    types: public\n  destination: channels",
    },
    getChannel: {
      description: 'Returns one channel: id, name, isPrivate, isMember, isArchived, memberCount, topic, purpose and link.',
      example:
        "- group: slack\n  name: getChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n  destination: info",
    },
    createChannel: {
      description: 'Creates a public or private channel, with an optional topic and description. The bot is its first member.',
      example:
        "- group: slack\n  name: createChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    name: incident-2026-12-12\n    topic: Checkout errors\n  destination: newChannel",
    },
    updateChannel: {
      description: "Renames a channel and/or sets its topic or description. Returns the updated channel.",
      example:
        "- group: slack\n  name: updateChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '{{ newChannel.id }}'\n    topic: 'Resolved :white_check_mark:'",
    },
    archiveChannel: {
      description: 'Archives a channel. Slack does not let bots delete channels; archived ones stay readable.',
      example:
        "- group: slack\n  name: archiveChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '{{ newChannel.id }}'",
    },
    joinChannel: {
      description: 'Adds the bot to a public channel, so it can post and read there without an /invite.',
      example:
        "- group: slack\n  name: joinChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#announcements'",
    },
    getChannelMembers: {
      description: 'Lists the people in a channel: id, name, realName, email, title, isBot.',
      example:
        "- group: slack\n  name: getChannelMembers\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n  destination: members",
    },
    inviteToChannel: {
      description: 'Adds people to a channel, by member ID, mention or email. People already in it are skipped.',
      example:
        "- group: slack\n  name: inviteToChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '{{ newChannel.id }}'\n    users: ana@example.com, U0123ABCD",
    },
    removeFromChannel: {
      description: "Removes a person from a channel. removed is false when they weren't in it.",
      example:
        "- group: slack\n  name: removeFromChannel\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '{{ newChannel.id }}'\n    user: ana@example.com",
    },
    findUserByEmail: {
      description:
        'Finds a workspace member by email: id (use it for <@id> mentions or as a DM channel), names, title, timezone. null if nobody matches.',
      example:
        "- group: slack\n  name: findUserByEmail\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    email: ana@example.com\n  destination: person",
    },
    getUser: {
      description: 'Returns one person by member ID, mention or email: names, email, title, timezone, isBot, image.',
      example:
        "- group: slack\n  name: getUser\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    user: '{{ messages.first.user }}'\n  destination: author",
    },
    listUsers: {
      description: 'Lists the workspace members (people only, unless bots or deactivated accounts are asked for).',
      example:
        "- group: slack\n  name: listUsers\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    nameContains: ana\n  destination: people",
    },
  },
};
