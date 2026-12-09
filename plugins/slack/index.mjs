/**
 * Slack plugin — send, reply to, update and delete messages, upload files,
 * add reactions, list channels, read channel history and find people, via
 * the Slack Web API.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/slack. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a bot token (xoxb-...) as `botToken`. Create an
 * app at https://api.slack.com/apps, add these Bot Token Scopes under OAuth &
 * Permissions, install it to the workspace and copy the Bot User OAuth Token:
 *   chat:write, channels:read, groups:read, channels:history, groups:history,
 *   files:write, reactions:write, users:read, users:read.email
 * Workflows read it from ~/.tipeline/.env as {{ _env.SLACK_BOT_TOKEN }}.
 * The bot must be invited to a channel (/invite @yourbot) to post or read there.
 *
 * Channels and messages: `channel` takes an ID (C0123...), a name ("#general"
 * or "general"; looked up with conversations.list), or a channel link.
 * `ts` (a message's timestamp, Slack's message ID) also takes the message's
 * link (Copy link in Slack), which carries the channel too.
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
  let cursor;
  do {
    const page = await slackFetch(
      botToken,
      'conversations.list',
      { types: 'public_channel,private_channel', exclude_archived: true, limit: 1000, cursor },
      { httpMethod: 'GET' }
    );
    const found = page.channels.find((c) => c.name === name);
    if (found) return found.id;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);
  throw new Error(
    `slack.${actionName}: no channel named "${name}" that the bot can see — check the name, or invite the bot to the private channel`
  );
}

// Channel and ts from a message link, or from the two params.
async function resolveMessage(botToken, params, actionName) {
  const ts = requireParam(params, 'ts', actionName);
  const link = parseMessageLink(ts);
  if (link) return { channel: link.channel, ts: link.ts, threadTs: link.threadTs };
  if (!/^\d+\.\d+$/.test(String(ts).trim())) {
    throw new Error(`slack.${actionName}: "ts" must be a message timestamp like 1761400000.123456, or the message's link`);
  }
  if (!params?.channel) {
    throw new Error(`slack.${actionName}: "channel" param is required when "ts" is a timestamp rather than a message link`);
  }
  return { channel: await resolveChannel(botToken, params.channel, actionName), ts: String(ts).trim() };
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

export default {
  group: 'slack',
  name: 'Slack',
  description: 'Sends, replies to and updates Slack messages, uploads and deletes files, adds reactions, lists channels, reads history and finds people.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async sendMessage(params) {
      const botToken = requireParam(params, 'botToken', 'sendMessage');
      const channel = await resolveChannel(botToken, params?.channel, 'sendMessage');
      return await postMessage(botToken, channel, messageBody(params, 'sendMessage'));
    },

    async replyInThread(params) {
      const botToken = requireParam(params, 'botToken', 'replyInThread');
      const { channel, ts, threadTs } = await resolveMessage(botToken, params, 'replyInThread');
      // Replying to a reply goes into the same thread.
      return await postMessage(
        botToken,
        channel,
        messageBody(params, 'replyInThread'),
        threadTs ?? ts,
        isTrue(params?.alsoSendToChannel)
      );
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

    async listChannels(params) {
      const botToken = requireParam(params, 'botToken', 'listChannels');
      const max = Math.min(Math.max(Number(params?.maxResults) || 200, 1), 5000);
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
          channels.push({
            id: c.id,
            name: c.name,
            isPrivate: Boolean(c.is_private),
            isMember: Boolean(c.is_member),
            isArchived: Boolean(c.is_archived),
            memberCount: c.num_members ?? null,
            topic: c.topic?.value ?? '',
            purpose: c.purpose?.value ?? '',
            created: c.created ? new Date(c.created * 1000).toISOString() : null,
          });
        }
        cursor = page.response_metadata?.next_cursor;
      } while (cursor && channels.length < max);
      return channels.slice(0, max);
    },

    async getChannelHistory(params) {
      const botToken = requireParam(params, 'botToken', 'getChannelHistory');
      const channel = await resolveChannel(botToken, params?.channel, 'getChannelHistory');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 1000);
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

    async addReaction(params) {
      const botToken = requireParam(params, 'botToken', 'addReaction');
      const { channel, ts } = await resolveMessage(botToken, params, 'addReaction');
      const name = String(requireParam(params, 'emoji', 'addReaction')).trim().replace(/^:|:$/g, '');
      try {
        await slackFetch(botToken, 'reactions.add', { channel, timestamp: ts, name });
      } catch (err) {
        // Adding a reaction that's already there is not worth failing a run over.
        if (!/already_reacted/.test(err.message)) throw err;
      }
      return { channel, ts, emoji: name };
    },

    async findUserByEmail(params) {
      const botToken = requireParam(params, 'botToken', 'findUserByEmail');
      const email = String(requireParam(params, 'email', 'findUserByEmail')).trim();
      let data;
      try {
        data = await slackFetch(botToken, 'users.lookupByEmail', { email }, { httpMethod: 'GET' });
      } catch (err) {
        if (/users_not_found/.test(err.message) && !isTrue(params?.failIfMissing)) return null;
        throw err;
      }
      const u = data.user;
      return {
        id: u.id,
        name: u.name,
        realName: u.real_name ?? u.profile?.real_name ?? '',
        displayName: u.profile?.display_name ?? '',
        email: u.profile?.email ?? email,
        title: u.profile?.title ?? '',
        timezone: u.tz ?? null,
        isBot: Boolean(u.is_bot),
        isAdmin: Boolean(u.is_admin),
        image: u.profile?.image_192 ?? null,
      };
    },
  },

  params: {
    sendMessage: [BOT_TOKEN_PARAM, CHANNEL_PARAM, ...TEXT_PARAMS],
    replyInThread: [
      BOT_TOKEN_PARAM,
      { ...TS_PARAM, label: 'Reply to', description: "The link or ts of the message to reply to, e.g. {{ sent.ts }}." },
      MESSAGE_CHANNEL_PARAM,
      ...TEXT_PARAMS,
      { name: 'alsoSendToChannel', type: 'boolean', label: 'Also send to channel', default: false },
    ],
    updateMessage: [BOT_TOKEN_PARAM, TS_PARAM, MESSAGE_CHANNEL_PARAM, ...TEXT_PARAMS],
    deleteMessage: [BOT_TOKEN_PARAM, TS_PARAM, MESSAGE_CHANNEL_PARAM],
    listChannels: [
      BOT_TOKEN_PARAM,
      { name: 'types', type: 'string', label: 'Channels', enum: ['all', 'public', 'private'], default: 'all', description: 'Private channels are only listed when the bot is in them.' },
      { name: 'nameContains', type: 'string', label: 'Name contains' },
      { name: 'includeArchived', type: 'boolean', label: 'Include archived', default: false },
      { name: 'maxResults', type: 'number', label: 'Max channels', default: 200, min: 1, max: 5000 },
    ],
    getChannelHistory: [
      BOT_TOKEN_PARAM,
      { ...CHANNEL_PARAM, description: 'Channel ID, name or link. The bot must be in the channel.' },
      { name: 'after', type: 'date', component: 'datetime', label: 'After', description: 'Only messages after this time.' },
      { name: 'before', type: 'date', component: 'datetime', label: 'Before', description: 'Only messages before this time.' },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 100, min: 1, max: 1000 },
    ],
    uploadFile: [
      BOT_TOKEN_PARAM,
      { name: 'path', file: 'read', type: 'string', label: 'File', description: 'Path of the file to upload. Relative paths start at the workflow file.', required: true },
      { ...CHANNEL_PARAM, required: false, description: 'Channel to share it in (ID, name or link). Empty = upload without sharing.' },
      { name: 'threadTs', type: 'string', label: 'In thread', description: 'Link or ts of a message, to share the file as a reply to it.' },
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
      { name: 'emoji', type: 'string', label: 'Emoji', description: 'Emoji name, e.g. white_check_mark or :eyes:.', required: true },
    ],
    findUserByEmail: [
      BOT_TOKEN_PARAM,
      { name: 'email', type: 'string', label: 'Email', required: true },
      { name: 'failIfMissing', type: 'boolean', label: 'Fail if not found', description: 'Off (default): returns null when nobody has that email.', default: false },
    ],
  },

  returns: {
    sendMessage: 'object',
    replyInThread: 'object',
    updateMessage: 'object',
    deleteMessage: 'object',
    listChannels: 'array',
    getChannelHistory: 'array',
    uploadFile: 'object',
    deleteFile: 'object',
    addReaction: 'object',
    findUserByEmail: 'object',
  },

  docs: {
    sendMessage: {
      description: 'Posts a message (text and/or Block Kit blocks) to a channel or person. Returns ts, channel and link.',
      example:
        "- group: slack\n  name: sendMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#general'\n    text: '*Deploy finished* :rocket:'\n  destination: sent",
    },
    replyInThread: {
      description: 'Replies in the thread of a message, given its link or ts.',
      example:
        "- group: slack\n  name: replyInThread\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'\n    text: Details in the report.\n  destination: reply",
    },
    updateMessage: {
      description: "Changes the text or blocks of a message the bot sent.",
      example:
        "- group: slack\n  name: updateMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.ts }}'\n    channel: '{{ sent.channel }}'\n    text: '*Deploy finished* :white_check_mark:'",
    },
    deleteMessage: {
      description: 'Deletes a message the bot sent.',
      example:
        "- group: slack\n  name: deleteMessage\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    ts: '{{ sent.link }}'",
    },
    listChannels: {
      description: 'Lists channels with id, name, isPrivate, isMember, memberCount, topic and purpose.',
      example:
        "- group: slack\n  name: listChannels\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    types: public\n  destination: channels",
    },
    getChannelHistory: {
      description: 'Returns recent messages in a channel, newest first, with ts, date, user, text, thread info and link.',
      example:
        "- group: slack\n  name: getChannelHistory\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    channel: '#support'\n    maxResults: 50\n  destination: messages",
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
    findUserByEmail: {
      description: "Finds a workspace member by email: id (use it for <@id> mentions or as a DM channel), names, title, timezone. null if nobody matches.",
      example:
        "- group: slack\n  name: findUserByEmail\n  params:\n    botToken: '{{ _env.SLACK_BOT_TOKEN }}'\n    email: ana@example.com\n  destination: person",
    },
  },
};
