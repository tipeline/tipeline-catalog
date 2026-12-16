/**
 * Telegram plugin — send messages, photos, videos, audio, GIFs, stickers,
 * albums and locations; edit, pin and delete them; read what people sent the
 * bot, answer its button presses and download their files; and look up or
 * manage groups, via the Telegram Bot API.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/telegram. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes the bot's token as `botToken`. Create a bot by
 * talking to @BotFather in Telegram (/newbot) and copy the token it gives you
 * (123456789:AA...). Workflows read it from ~/.tipeline/.env as
 * {{ _env.TELEGRAM_BOT_TOKEN }}.
 *
 * Chats: a bot can only message a person after that person has sent it a
 * message (or pressed Start). getUpdates shows those messages with their
 * chatId. Groups and channels take their numeric ID (-100...) or, for public
 * ones, "@channelname"; the bot must be a member (an admin, for channels).
 *
 * Files: the send actions take a URL (Telegram downloads it), a file path
 * (relative to the workflow file), a data: URI, or the file_id of a file
 * Telegram already has. getFile downloads files people sent the bot (up to
 * 20 MB, a Bot API limit).
 *
 * Buttons: a "data" button press arrives in getUpdates as a callback_query;
 * answer it with answerCallback, or Telegram keeps a spinner on the button.
 *
 * Groups: the chat actions (admins, members, title, description, leave) need
 * a group or channel the bot is in; changing info needs the bot to be an
 * admin with that right.
 *
 * getUpdates: Telegram keeps returning an update until a later call passes an
 * offset past it. With "Mark as read" on (the default), the action does that
 * for you, so the next run only sees new messages. It doesn't work while the
 * bot has a webhook set.
 *
 * Usage in a task YAML: see plugins/telegram/examples/telegram-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const API_URL = 'https://api.telegram.org';

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.tgs': 'application/x-tgsticker',
};

// What sendMediaGroup sends an item as when it doesn't say: by extension,
// and photo for a file_id or URL without one.
const PHOTO_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];
const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.gif'];
const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.ogg'];

// Tipeline grants a plugin the file a step names, not its folder: write access starts at
// the first folder that has to be created, and Node refuses mkdirSync (even recursive) on
// an existing folder outside the grant. So a refusal means the folder is already there.
function ensureFolderFor(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    if (error.code !== 'ERR_ACCESS_DENIED') throw error;
  }
}

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`telegram.${actionName}: "${name}" param is required`);
  }
  return value;
}

// buttons are structural — a literal JSON array typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an array and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `telegram.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

function isTrue(value) {
  return value === true || value === 'true';
}

// People paste the token with or without the "bot" prefix of the API path.
function tokenOf(value) {
  return String(value).trim().replace(/^bot/, '');
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

// Calls a Bot API method. `payload` is sent as JSON, or as multipart form
// data when it holds a file to upload ({ blob, filename }).
async function telegramFetch(botToken, method, payload = {}) {
  const hasFile = Object.values(payload).some((v) => v && typeof v === 'object' && v.blob);
  let init;
  if (hasFile) {
    const form = new FormData();
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) continue;
      if (value && typeof value === 'object' && value.blob) form.append(key, value.blob, value.filename);
      else form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
    init = { method: 'POST', body: form };
  } else {
    init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
  }

  const response = await fetch(`${API_URL}/bot${tokenOf(botToken)}/${method}`, init);
  const body = await response.text();
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    data = { ok: false, description: body };
  }
  if (!response.ok || !data.ok) {
    // A wrong token gives 404 Not Found with no hint; say what it means.
    const message = response.status === 404 ? `${data.description} (check the bot token)` : data.description;
    throw new Error(`Telegram Bot API error: ${response.status} ${response.statusText} - ${message}`);
  }
  return data.result;
}

// A URL or file_id is passed as a string; a path or data: URI is uploaded.
function fileInput(value, task, actionName, name) {
  const text = String(value).trim();
  if (/^https?:\/\//i.test(text)) return text;
  const dataUri = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(text);
  if (dataUri) {
    const mimeType = dataUri[1] || 'application/octet-stream';
    const buffer = dataUri[2] ? Buffer.from(dataUri[3], 'base64') : Buffer.from(decodeURIComponent(dataUri[3]));
    const ext = Object.keys(MIME_TYPES).find((e) => MIME_TYPES[e] === mimeType) ?? '';
    return { blob: new Blob([buffer], { type: mimeType }), filename: `${name}${ext}` };
  }
  const filePath = resolvePath(text, task);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const mimeType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
    return { blob: new Blob([fs.readFileSync(filePath)], { type: mimeType }), filename: path.basename(filePath) };
  }
  // Looks like a path but isn't there: say so, instead of letting Telegram
  // reject it as an unknown file_id.
  if (/[\\/]|\.\w{2,4}$/.test(text)) {
    throw new Error(`telegram.${actionName}: file not found: ${filePath}`);
  }
  return text;
}

// [[{ text, url }], [{ text, data }]] → Telegram's inline keyboard. A flat
// list of buttons is one row. `data` (or callbackData) is what getUpdates
// reports when someone presses the button.
function inlineKeyboard(value, actionName) {
  const buttons = parseJsonParam(value, 'buttons', actionName);
  if (buttons === undefined) return undefined;
  if (!Array.isArray(buttons)) {
    throw new Error(`telegram.${actionName}: "buttons" must be a list of buttons, or a list of rows of buttons`);
  }
  const rows = buttons.every(Array.isArray) ? buttons : [buttons];
  return {
    inline_keyboard: rows.map((row) =>
      row.map((button) => {
        if (!button?.text) throw new Error(`telegram.${actionName}: every button needs a "text"`);
        if (button.url) return { text: String(button.text), url: String(button.url) };
        const data = button.data ?? button.callbackData ?? button.callback_data ?? button.text;
        return { text: String(button.text), callback_data: String(data) };
      })
    ),
  };
}

function parseModeOf(value) {
  return value && value !== 'none' ? value : undefined;
}

function chatLink(chat, messageId) {
  return chat?.username ? `https://t.me/${chat.username}/${messageId}` : null;
}

function simplifyMessage(message) {
  if (!message || typeof message !== 'object') return message;
  return {
    messageId: message.message_id,
    chatId: message.chat?.id,
    chatTitle: message.chat?.title ?? [message.chat?.first_name, message.chat?.last_name].filter(Boolean).join(' '),
    date: message.date ? new Date(message.date * 1000).toISOString() : null,
    text: message.text ?? message.caption ?? '',
    from: message.from
      ? {
          id: message.from.id,
          username: message.from.username ?? null,
          name: [message.from.first_name, message.from.last_name].filter(Boolean).join(' '),
          isBot: Boolean(message.from.is_bot),
        }
      : null,
    ...(message.photo ? { photoFileId: message.photo[message.photo.length - 1]?.file_id } : {}),
    ...(message.document ? { documentFileId: message.document.file_id, fileName: message.document.file_name } : {}),
    ...(message.video ? { videoFileId: message.video.file_id } : {}),
    ...(message.audio ? { audioFileId: message.audio.file_id } : {}),
    ...(message.voice ? { voiceFileId: message.voice.file_id } : {}),
    ...(message.animation ? { animationFileId: message.animation.file_id } : {}),
    ...(message.sticker ? { stickerFileId: message.sticker.file_id } : {}),
    ...(message.location ? { location: { latitude: message.location.latitude, longitude: message.location.longitude } } : {}),
    ...(message.media_group_id ? { mediaGroupId: message.media_group_id } : {}),
    // The "pinned a message" notice a pin adds to the chat; bots get it as a
    // message update too, even for their own pins.
    ...(message.pinned_message ? { pinnedMessageId: message.pinned_message.message_id } : {}),
    link: chatLink(message.chat, message.message_id),
  };
}

// The common update types, flattened; anything else keeps its raw payload.
function simplifyUpdate(update) {
  const type = Object.keys(update).find((k) => k !== 'update_id') ?? 'unknown';
  const payload = update[type];
  if (type === 'callback_query') {
    return {
      updateId: update.update_id,
      type,
      callbackId: payload.id,
      data: payload.data ?? '',
      ...simplifyMessage(payload.message),
      from: simplifyMessage({ from: payload.from }).from,
    };
  }
  if (/message|channel_post/.test(type) && payload?.message_id) {
    return { updateId: update.update_id, type, ...simplifyMessage(payload) };
  }
  return { updateId: update.update_id, type, raw: payload };
}

function messageOptions(params, actionName) {
  return {
    parse_mode: parseModeOf(params?.parseMode),
    reply_markup: inlineKeyboard(params?.buttons, actionName),
    ...(isTrue(params?.silent) ? { disable_notification: true } : {}),
    ...(params?.replyTo ? { reply_parameters: { message_id: Number(params.replyTo), allow_sending_without_reply: true } } : {}),
    ...(params?.threadId ? { message_thread_id: Number(params.threadId) } : {}),
  };
}

// sendPhoto, sendVideo, sendAudio, sendAnimation and sendSticker differ only
// in the method, the field the file goes in, and a few extra fields.
async function sendFile(params, task, { action, method, field, extra = {}, caption = true }) {
  const botToken = requireParam(params, 'botToken', action);
  const chatId = requireParam(params, 'chatId', action);
  const file = fileInput(requireParam(params, field, action), task, action, field);

  const message = await telegramFetch(botToken, method, {
    chat_id: chatId,
    [field]: file,
    ...(caption && params?.caption ? { caption: String(params.caption) } : {}),
    ...extra,
    ...messageOptions(params, action),
  });
  return simplifyMessage(message);
}

// A list of media for sendMediaGroup: an array, a JSON string, or one file per
// line (or comma). Items are a file (URL, path, data: URI, file_id) or
// { media, type, caption }.
function parseMediaList(value, actionName) {
  let items = value;
  if (typeof value === 'string') {
    items = value.trim().startsWith('[')
      ? parseJsonParam(value, 'media', actionName)
      : value.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(items)) {
    throw new Error(`telegram.${actionName}: "media" must be a list of files, or of { "media": ..., "type": ... } items`);
  }
  return items.map((item) => {
    const entry = typeof item === 'object' && item !== null ? item : { media: item };
    const media = entry.media ?? entry.file ?? entry.url ?? entry.path;
    if (!media) throw new Error(`telegram.${actionName}: every media item needs a file ("media")`);
    return { ...entry, media: String(media) };
  });
}

function mediaTypeOf(media) {
  const dataUri = /^data:(image|video|audio)\//.exec(media);
  if (dataUri) return dataUri[1] === 'image' ? 'photo' : dataUri[1];
  if (media.startsWith('data:')) return 'document';
  const ext = path.extname(String(media).split(/[?#]/)[0]).toLowerCase();
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video';
  if (AUDIO_EXTENSIONS.includes(ext)) return 'audio';
  if (ext && !PHOTO_EXTENSIONS.includes(ext)) return 'document';
  return 'photo';
}

function simplifyMember(member) {
  const user = simplifyMessage({ from: member.user }).from;
  return {
    ...user,
    status: member.status,
    isAdmin: member.status === 'creator' || member.status === 'administrator',
    isMember: ['creator', 'administrator', 'member'].includes(member.status) || member.is_member === true,
    ...(member.custom_title ? { customTitle: member.custom_title } : {}),
  };
}

const BOT_TOKEN_PARAM = {
  name: 'botToken',
  type: 'string',
  label: 'Bot Token',
  description: 'The token @BotFather gave you, e.g. {{ _env.TELEGRAM_BOT_TOKEN }}.',
  required: true,
};

const CHAT_PARAM = {
  name: 'chatId',
  type: 'string',
  label: 'Chat',
  description: 'Chat ID (from getUpdates; groups and channels start with -100) or @channelname for a public channel.',
  required: true,
};

const MESSAGE_ID_PARAM = {
  name: 'messageId',
  type: 'number',
  label: 'Message ID',
  description: 'The messageId a send action returned, e.g. {{ sent.messageId }}.',
  required: true,
};

const PARSE_MODE_PARAM = {
  name: 'parseMode',
  type: 'string',
  label: 'Formatting',
  description:
    'none (default) sends the text as is. HTML takes <b>, <i>, <a href>, <code>. MarkdownV2 takes *bold*, _italic_, [link](url), but characters like . - ! must be escaped with \\.',
  enum: ['none', 'HTML', 'MarkdownV2', 'Markdown'],
  default: 'none',
};

const BUTTONS_PARAM = {
  name: 'buttons',
  type: 'variable',
  component: 'textarea',
  label: 'Buttons',
  description:
    'Buttons under the message: [{ "text": "Open", "url": "https://..." }, { "text": "Approve", "data": "approve" }] is one row; a list of lists is several rows. Pressing a "data" button shows up in getUpdates.',
};

const CAPTION_PARAM = { name: 'caption', type: 'string', component: 'textarea', label: 'Caption', description: 'Up to 1024 characters.' };

// A file to send: a URL, a Telegram file_id, a data: URI or a file path (marked as a file to
// read, so Tipeline opens just that file for the step).
function fileParam(name, label, description) {
  return { name, type: 'string', label, description, required: true, file: 'read' };
}

const SEND_OPTION_PARAMS = [
  { name: 'silent', type: 'boolean', label: 'Silent', description: 'Deliver without a notification sound.', default: false },
  { name: 'replyTo', type: 'number', label: 'Reply to message', description: 'A message ID in the same chat to reply to.' },
  { name: 'threadId', type: 'number', label: 'Topic', description: 'Topic (thread) ID in a forum group.' },
];

export default {
  group: 'telegram',
  name: 'Telegram',
  description:
    'Sends Telegram messages, photos, videos, audio, GIFs, stickers, albums and locations from a bot; edits, pins and deletes them; reads what people send it, answers button presses, downloads files, and manages groups.',
  author: 'Tipeline',
  version: '1.1.2',
  image: 'image.png',

  actions: {
    async getMe(params) {
      const botToken = requireParam(params, 'botToken', 'getMe');
      const me = await telegramFetch(botToken, 'getMe');
      return { id: me.id, username: me.username, name: me.first_name, link: `https://t.me/${me.username}` };
    },

    async sendMessage(params) {
      const botToken = requireParam(params, 'botToken', 'sendMessage');
      const chatId = requireParam(params, 'chatId', 'sendMessage');
      const text = requireParam(params, 'text', 'sendMessage');

      const message = await telegramFetch(botToken, 'sendMessage', {
        chat_id: chatId,
        text: String(text),
        ...messageOptions(params, 'sendMessage'),
        ...(isTrue(params?.disablePreview) ? { link_preview_options: { is_disabled: true } } : {}),
      });
      return simplifyMessage(message);
    },

    async sendPhoto(params, task) {
      const botToken = requireParam(params, 'botToken', 'sendPhoto');
      const chatId = requireParam(params, 'chatId', 'sendPhoto');
      const photo = fileInput(requireParam(params, 'photo', 'sendPhoto'), task, 'sendPhoto', 'photo');

      const message = await telegramFetch(botToken, 'sendPhoto', {
        chat_id: chatId,
        photo,
        ...(params?.caption ? { caption: String(params.caption) } : {}),
        ...messageOptions(params, 'sendPhoto'),
      });
      return simplifyMessage(message);
    },

    async sendDocument(params, task) {
      const botToken = requireParam(params, 'botToken', 'sendDocument');
      const chatId = requireParam(params, 'chatId', 'sendDocument');
      const document = fileInput(requireParam(params, 'document', 'sendDocument'), task, 'sendDocument', 'document');
      if (params?.filename && typeof document === 'object') document.filename = String(params.filename);

      const message = await telegramFetch(botToken, 'sendDocument', {
        chat_id: chatId,
        document,
        ...(params?.caption ? { caption: String(params.caption) } : {}),
        ...messageOptions(params, 'sendDocument'),
      });
      return simplifyMessage(message);
    },

    // Edits the text of a text message, or the caption of a photo/document.
    async editMessage(params) {
      const botToken = requireParam(params, 'botToken', 'editMessage');
      const chatId = requireParam(params, 'chatId', 'editMessage');
      const messageId = Number(requireParam(params, 'messageId', 'editMessage'));
      const text = requireParam(params, 'text', 'editMessage');
      const caption = isTrue(params?.caption);

      const result = await telegramFetch(botToken, caption ? 'editMessageCaption' : 'editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        [caption ? 'caption' : 'text']: String(text),
        parse_mode: parseModeOf(params?.parseMode),
        reply_markup: inlineKeyboard(params?.buttons, 'editMessage'),
      });
      return simplifyMessage(result);
    },

    async deleteMessage(params) {
      const botToken = requireParam(params, 'botToken', 'deleteMessage');
      const chatId = requireParam(params, 'chatId', 'deleteMessage');
      const messageId = Number(requireParam(params, 'messageId', 'deleteMessage'));
      await telegramFetch(botToken, 'deleteMessage', { chat_id: chatId, message_id: messageId });
      return { deleted: true, chatId, messageId };
    },

    async getUpdates(params) {
      const botToken = requireParam(params, 'botToken', 'getUpdates');
      const limit = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 100);
      const wait = Math.min(Math.max(Number(params?.wait) || 0, 0), 50);
      const markAsRead = params?.markAsRead === undefined || isTrue(params.markAsRead);

      const updates = await telegramFetch(botToken, 'getUpdates', {
        limit,
        timeout: wait,
        ...(params?.offset ? { offset: Number(params.offset) } : {}),
      });
      const nextOffset = updates.length ? updates[updates.length - 1].update_id + 1 : Number(params?.offset) || null;
      // Passing an offset past the last update is what tells Telegram those
      // updates were received; limit 1 + timeout 0 keeps this call cheap.
      if (markAsRead && updates.length) {
        await telegramFetch(botToken, 'getUpdates', { offset: nextOffset, limit: 1, timeout: 0 });
      }
      return { updates: updates.map(simplifyUpdate), count: updates.length, nextOffset };
    },

    async sendVideo(params, task) {
      return sendFile(params, task, {
        action: 'sendVideo',
        method: 'sendVideo',
        field: 'video',
        extra: { supports_streaming: true },
      });
    },

    async sendAudio(params, task) {
      return sendFile(params, task, {
        action: 'sendAudio',
        method: 'sendAudio',
        field: 'audio',
        extra: {
          ...(params?.title ? { title: String(params.title) } : {}),
          ...(params?.performer ? { performer: String(params.performer) } : {}),
        },
      });
    },

    // GIFs, and H.264 videos without sound, that play on a loop.
    async sendAnimation(params, task) {
      return sendFile(params, task, { action: 'sendAnimation', method: 'sendAnimation', field: 'animation' });
    },

    async sendSticker(params, task) {
      return sendFile(params, task, { action: 'sendSticker', method: 'sendSticker', field: 'sticker', caption: false });
    },

    // An album of 2-10 photos and videos (or documents, or audio files: those
    // can't be mixed with other types). Files to upload go as multipart
    // fields referenced by attach://<field>.
    async sendMediaGroup(params, task) {
      const botToken = requireParam(params, 'botToken', 'sendMediaGroup');
      const chatId = requireParam(params, 'chatId', 'sendMediaGroup');
      const items = parseMediaList(requireParam(params, 'media', 'sendMediaGroup'), 'sendMediaGroup');
      if (items.length < 2 || items.length > 10) {
        throw new Error(`telegram.sendMediaGroup: "media" needs 2 to 10 files, got ${items.length}`);
      }

      const uploads = {};
      const media = items.map((item, index) => {
        const file = fileInput(item.media, task, 'sendMediaGroup', `file${index}`);
        if (typeof file === 'object') uploads[`file${index}`] = file;
        const caption = item.caption ?? (index === 0 ? params?.caption : undefined);
        return {
          type: item.type ?? mediaTypeOf(item.media),
          media: typeof file === 'object' ? `attach://file${index}` : file,
          ...(caption ? { caption: String(caption), parse_mode: parseModeOf(params?.parseMode) } : {}),
        };
      });

      const { parse_mode, reply_markup, ...options } = messageOptions(params, 'sendMediaGroup');
      const messages = await telegramFetch(botToken, 'sendMediaGroup', { chat_id: chatId, media, ...options, ...uploads });
      return messages.map(simplifyMessage);
    },

    async sendLocation(params) {
      const botToken = requireParam(params, 'botToken', 'sendLocation');
      const chatId = requireParam(params, 'chatId', 'sendLocation');
      const latitude = Number(requireParam(params, 'latitude', 'sendLocation'));
      const longitude = Number(requireParam(params, 'longitude', 'sendLocation'));
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new Error('telegram.sendLocation: "latitude" and "longitude" must be numbers, e.g. 9.9281 and -84.0907');
      }

      const message = await telegramFetch(botToken, 'sendLocation', {
        chat_id: chatId,
        latitude,
        longitude,
        ...messageOptions(params, 'sendLocation'),
      });
      return simplifyMessage(message);
    },

    // Shows "typing…" (or "sending photo…", etc.) for up to 5 seconds, or
    // until the bot sends its next message.
    async sendChatAction(params) {
      const botToken = requireParam(params, 'botToken', 'sendChatAction');
      const chatId = requireParam(params, 'chatId', 'sendChatAction');
      const action = params?.action || 'typing';
      await telegramFetch(botToken, 'sendChatAction', {
        chat_id: chatId,
        action,
        ...(params?.threadId ? { message_thread_id: Number(params.threadId) } : {}),
      });
      return { sent: true, chatId, action };
    },

    async pinMessage(params) {
      const botToken = requireParam(params, 'botToken', 'pinMessage');
      const chatId = requireParam(params, 'chatId', 'pinMessage');
      const messageId = Number(requireParam(params, 'messageId', 'pinMessage'));
      await telegramFetch(botToken, 'pinChatMessage', {
        chat_id: chatId,
        message_id: messageId,
        ...(isTrue(params?.silent) ? { disable_notification: true } : {}),
      });
      return { pinned: true, chatId, messageId };
    },

    // One message, the most recent pin (no messageId), or every pin (all).
    async unpinMessage(params) {
      const botToken = requireParam(params, 'botToken', 'unpinMessage');
      const chatId = requireParam(params, 'chatId', 'unpinMessage');
      if (isTrue(params?.all)) {
        await telegramFetch(botToken, 'unpinAllChatMessages', { chat_id: chatId });
        return { unpinned: true, chatId, messageId: null, all: true };
      }
      const messageId = params?.messageId ? Number(params.messageId) : undefined;
      await telegramFetch(botToken, 'unpinChatMessage', { chat_id: chatId, message_id: messageId });
      return { unpinned: true, chatId, messageId: messageId ?? null, all: false };
    },

    // Answers a button press (a callback_query update from getUpdates). Until
    // it's answered, Telegram shows a loading spinner on the button.
    async answerCallback(params) {
      const botToken = requireParam(params, 'botToken', 'answerCallback');
      const callbackId = requireParam(params, 'callbackId', 'answerCallback');
      await telegramFetch(botToken, 'answerCallbackQuery', {
        callback_query_id: String(callbackId),
        ...(params?.text ? { text: String(params.text) } : {}),
        ...(isTrue(params?.showAlert) ? { show_alert: true } : {}),
        ...(params?.url ? { url: String(params.url) } : {}),
        ...(params?.cacheTime ? { cache_time: Number(params.cacheTime) } : {}),
      });
      return { answered: true, callbackId: String(callbackId) };
    },

    // Downloads a file someone sent the bot (a *FileId from getUpdates).
    // The download URL contains the bot token, so it's never returned.
    async getFile(params, task) {
      const botToken = requireParam(params, 'botToken', 'getFile');
      const fileId = String(requireParam(params, 'fileId', 'getFile')).trim();

      const info = await telegramFetch(botToken, 'getFile', { file_id: fileId });
      if (!info.file_path) {
        throw new Error('telegram.getFile: Telegram gave no download path; bots can only download files up to 20 MB');
      }
      const response = await fetch(`${API_URL}/file/bot${tokenOf(botToken)}/${info.file_path}`);
      if (!response.ok) {
        throw new Error(`Telegram Bot API error: ${response.status} ${response.statusText} - could not download ${info.file_path}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const name = path.basename(info.file_path);
      const mimeType = MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
      const result = { fileId, name, size: info.file_size ?? buffer.length, mimeType };

      if (!params?.path) {
        return { ...result, dataUri: `data:${mimeType};base64,${buffer.toString('base64')}` };
      }
      let target = resolvePath(String(params.path), task);
      if (String(params.path).endsWith('/') || (fs.existsSync(target) && fs.statSync(target).isDirectory())) {
        target = path.join(target, name);
      }
      if (fs.existsSync(target) && !isTrue(params?.overwrite)) {
        throw new Error(`telegram.getFile: ${target} already exists; pick another path or turn on "Overwrite"`);
      }
      ensureFolderFor(target);
      fs.writeFileSync(target, buffer);
      return { ...result, path: target };
    },

    async getChat(params) {
      const botToken = requireParam(params, 'botToken', 'getChat');
      const chatId = requireParam(params, 'chatId', 'getChat');
      const chat = await telegramFetch(botToken, 'getChat', { chat_id: chatId });
      let memberCount = null;
      if (chat.type !== 'private') {
        // Not every chat lets the bot count members; the rest is still useful.
        memberCount = await telegramFetch(botToken, 'getChatMemberCount', { chat_id: chatId }).catch(() => null);
      }
      return {
        id: chat.id,
        type: chat.type,
        title: chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(' '),
        username: chat.username ?? null,
        description: chat.description ?? chat.bio ?? '',
        inviteLink: chat.invite_link ?? null,
        link: chat.username ? `https://t.me/${chat.username}` : null,
        memberCount,
      };
    },

    async getChatAdmins(params) {
      const botToken = requireParam(params, 'botToken', 'getChatAdmins');
      const chatId = requireParam(params, 'chatId', 'getChatAdmins');
      const admins = await telegramFetch(botToken, 'getChatAdministrators', { chat_id: chatId });
      return admins.map(simplifyMember);
    },

    async getChatMember(params) {
      const botToken = requireParam(params, 'botToken', 'getChatMember');
      const chatId = requireParam(params, 'chatId', 'getChatMember');
      const userId = Number(requireParam(params, 'userId', 'getChatMember'));
      const member = await telegramFetch(botToken, 'getChatMember', { chat_id: chatId, user_id: userId });
      return simplifyMember(member);
    },

    // Groups and channels only; the bot needs the admin right to change info.
    async setChatTitle(params) {
      const botToken = requireParam(params, 'botToken', 'setChatTitle');
      const chatId = requireParam(params, 'chatId', 'setChatTitle');
      const title = String(requireParam(params, 'title', 'setChatTitle'));
      await telegramFetch(botToken, 'setChatTitle', { chat_id: chatId, title });
      return { updated: true, chatId, title };
    },

    // An empty description clears it.
    async setChatDescription(params) {
      const botToken = requireParam(params, 'botToken', 'setChatDescription');
      const chatId = requireParam(params, 'chatId', 'setChatDescription');
      const description = params?.description ? String(params.description) : '';
      await telegramFetch(botToken, 'setChatDescription', { chat_id: chatId, description });
      return { updated: true, chatId, description };
    },

    // The bot leaves the group or channel; someone has to add it again.
    async leaveChat(params) {
      const botToken = requireParam(params, 'botToken', 'leaveChat');
      const chatId = requireParam(params, 'chatId', 'leaveChat');
      await telegramFetch(botToken, 'leaveChat', { chat_id: chatId });
      return { left: true, chatId };
    },
  },

  params: {
    getMe: [BOT_TOKEN_PARAM],
    sendMessage: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      { name: 'text', type: 'string', component: 'textarea', label: 'Text', description: 'Up to 4096 characters.', required: true },
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      { name: 'disablePreview', type: 'boolean', label: 'No link preview', default: false },
      ...SEND_OPTION_PARAMS,
    ],
    sendPhoto: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      {
        name: 'photo', file: 'read',
        type: 'string',
        label: 'Photo',
        description: 'An image URL, a file path (relative to the workflow file), a data: URI, or a Telegram file_id. Up to 10 MB.',
        required: true,
      },
      { name: 'caption', type: 'string', component: 'textarea', label: 'Caption', description: 'Up to 1024 characters.' },
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendDocument: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      {
        name: 'document', file: 'read',
        type: 'string',
        label: 'File',
        description: 'A file URL, a file path (relative to the workflow file), a data: URI, or a Telegram file_id. Up to 50 MB.',
        required: true,
      },
      { name: 'filename', type: 'string', label: 'File name', description: 'Name to show for an uploaded file. Empty = its own name.' },
      { name: 'caption', type: 'string', component: 'textarea', label: 'Caption', description: 'Up to 1024 characters.' },
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    editMessage: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'text', type: 'string', component: 'textarea', label: 'New text', required: true },
      { name: 'caption', type: 'boolean', label: 'Is a caption', description: 'On when the message is a photo or document: edits its caption.', default: false },
      PARSE_MODE_PARAM,
      { ...BUTTONS_PARAM, description: `${BUTTONS_PARAM.description} Empty = remove the buttons.` },
    ],
    deleteMessage: [BOT_TOKEN_PARAM, CHAT_PARAM, MESSAGE_ID_PARAM],
    getUpdates: [
      BOT_TOKEN_PARAM,
      { name: 'maxResults', type: 'number', label: 'Max updates', default: 100, min: 1, max: 100 },
      {
        name: 'wait',
        type: 'number',
        label: 'Wait (seconds)',
        description: 'How long to wait for a new update when there is none yet. 0 = return right away.',
        default: 0,
        min: 0,
        max: 50,
      },
      {
        name: 'markAsRead',
        type: 'boolean',
        label: 'Mark as read',
        description: "On (default): these updates won't be returned again. Off: the next call returns them again.",
        default: true,
      },
      { name: 'offset', type: 'number', label: 'Offset', description: 'Start at this update ID (a nextOffset from an earlier call). Empty = the oldest unread.' },
    ],
    sendVideo: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      fileParam('video', 'Video', 'An MP4 video: a URL, a file path (relative to the workflow file), a data: URI, or a Telegram file_id. Up to 50 MB.'),
      CAPTION_PARAM,
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendAudio: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      fileParam('audio', 'Audio', 'An MP3 or M4A file: a URL, a file path (relative to the workflow file), a data: URI, or a Telegram file_id. Up to 50 MB. Shown in the music player.'),
      { name: 'title', type: 'string', label: 'Track title' },
      { name: 'performer', type: 'string', label: 'Performer' },
      CAPTION_PARAM,
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendAnimation: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      fileParam('animation', 'GIF or silent video', 'A GIF or an MP4 without sound: a URL, a file path (relative to the workflow file), a data: URI, or a Telegram file_id. Plays on a loop.'),
      CAPTION_PARAM,
      PARSE_MODE_PARAM,
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendSticker: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      fileParam('sticker', 'Sticker', 'A sticker file_id, or a .webp image (512 px on its longest side), .tgs or .webm sticker as a URL, path or data: URI.'),
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendMediaGroup: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      {
        name: 'media', file: 'read',
        type: 'variable',
        component: 'textarea',
        label: 'Files',
        description:
          '2 to 10 files, one per line, or a list: ["./a.jpg", "https://.../b.mp4"] or [{ "media": "./a.jpg", "caption": "First" }]. Photos and videos can be mixed; documents and audio files only with their own kind. "type" (photo, video, document, audio) is guessed from the extension.',
        required: true,
      },
      { ...CAPTION_PARAM, description: 'Shown under the album (it goes on the first file). Up to 1024 characters.' },
      PARSE_MODE_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendLocation: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      { name: 'latitude', type: 'number', label: 'Latitude', min: -90, max: 90, precision: 6, required: true },
      { name: 'longitude', type: 'number', label: 'Longitude', min: -180, max: 180, precision: 6, required: true },
      BUTTONS_PARAM,
      ...SEND_OPTION_PARAMS,
    ],
    sendChatAction: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      {
        name: 'action',
        type: 'string',
        label: 'Status',
        description: 'What the chat shows for up to 5 seconds, e.g. "typing…" while a workflow prepares a reply.',
        enum: [
          'typing',
          'upload_photo',
          'upload_video',
          'record_video',
          'upload_voice',
          'record_voice',
          'upload_document',
          'choose_sticker',
          'find_location',
          'upload_video_note',
          'record_video_note',
        ],
        default: 'typing',
      },
      SEND_OPTION_PARAMS[2],
    ],
    pinMessage: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'silent', type: 'boolean', label: 'Silent', description: "Don't notify the chat's members about the pin.", default: false },
    ],
    unpinMessage: [
      BOT_TOKEN_PARAM,
      CHAT_PARAM,
      { ...MESSAGE_ID_PARAM, required: false, description: 'The message to unpin. Empty = the most recent pin.' },
      { name: 'all', type: 'boolean', label: 'Unpin all', description: 'Unpins every pinned message in the chat.', default: false },
    ],
    answerCallback: [
      BOT_TOKEN_PARAM,
      {
        name: 'callbackId',
        type: 'string',
        label: 'Button press ID',
        description: 'The callbackId of a callback_query update from getUpdates, e.g. {{ press.callbackId }}.',
        required: true,
      },
      { name: 'text', type: 'string', label: 'Notice', description: 'A short notice to show the person who pressed (up to 200 characters). Empty = just stop the spinner.' },
      { name: 'showAlert', type: 'boolean', label: 'As a pop-up', description: 'Show the notice as a pop-up they have to close, instead of a toast at the top.', default: false },
      { name: 'url', type: 'string', label: 'Open URL', description: "A t.me link that opens your bot with a parameter, or a game's URL." },
      { name: 'cacheTime', type: 'number', label: 'Cache (seconds)', description: 'How long Telegram may reuse this answer for the same button.', min: 0 },
    ],
    getFile: [
      BOT_TOKEN_PARAM,
      {
        name: 'fileId',
        type: 'string',
        label: 'File ID',
        description: 'A photoFileId, documentFileId, videoFileId, audioFileId or voiceFileId from getUpdates (or a send action). Up to 20 MB.',
        required: true,
      },
      {
        name: 'path', file: 'write',
        type: 'string',
        label: 'Save to',
        description: 'A file or folder path (relative to the workflow file). Empty = return the file as a data: URI.',
      },
      { name: 'overwrite', type: 'boolean', label: 'Overwrite', description: 'Replace the file at "Save to" if it exists.', default: false },
    ],
    getChat: [BOT_TOKEN_PARAM, CHAT_PARAM],
    getChatAdmins: [BOT_TOKEN_PARAM, { ...CHAT_PARAM, description: 'A group or channel ID (-100...) or @channelname.' }],
    getChatMember: [
      BOT_TOKEN_PARAM,
      { ...CHAT_PARAM, description: 'A group or channel ID (-100...) or @channelname.' },
      { name: 'userId', type: 'number', label: 'User ID', description: 'The person\'s numeric ID, e.g. {{ update.from.id }}.', required: true },
    ],
    setChatTitle: [
      BOT_TOKEN_PARAM,
      { ...CHAT_PARAM, description: 'A group or channel ID (-100...) or @channelname. The bot must be an admin allowed to change info.' },
      { name: 'title', type: 'string', label: 'Title', description: '1 to 128 characters.', required: true },
    ],
    setChatDescription: [
      BOT_TOKEN_PARAM,
      { ...CHAT_PARAM, description: 'A group or channel ID (-100...) or @channelname. The bot must be an admin allowed to change info.' },
      { name: 'description', type: 'string', component: 'textarea', label: 'Description', description: 'Up to 255 characters. Empty = remove the description.' },
    ],
    leaveChat: [BOT_TOKEN_PARAM, { ...CHAT_PARAM, description: 'A group or channel ID (-100...) or @channelname.' }],
  },

  returns: {
    getMe: 'object',
    sendMessage: 'object',
    sendPhoto: 'object',
    sendDocument: 'object',
    editMessage: 'object',
    deleteMessage: 'object',
    getUpdates: 'object',
    sendVideo: 'object',
    sendAudio: 'object',
    sendAnimation: 'object',
    sendSticker: 'object',
    sendMediaGroup: 'array',
    sendLocation: 'object',
    sendChatAction: 'object',
    pinMessage: 'object',
    unpinMessage: 'object',
    answerCallback: 'object',
    getFile: 'object',
    getChat: 'object',
    getChatAdmins: 'array',
    getChatMember: 'object',
    setChatTitle: 'object',
    setChatDescription: 'object',
    leaveChat: 'object',
  },

  docs: {
    getMe: {
      description: "Returns the bot's id, username and t.me link. Handy to check the token works.",
      example:
        "- group: telegram\n  name: getMe\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n  destination: bot",
    },
    sendMessage: {
      description: 'Sends a text message, optionally formatted (HTML/MarkdownV2) and with buttons. Returns messageId, chatId, date, text.',
      example:
        "- group: telegram\n  name: sendMessage\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    text: '<b>Build passed</b> in 3 minutes'\n    parseMode: HTML\n    buttons: '[{\"text\": \"Open\", \"url\": \"https://tipeline.com\"}]'\n  destination: sent",
    },
    sendPhoto: {
      description: 'Sends a photo from a URL, a file, a data: URI or a file_id, with an optional caption.',
      example:
        "- group: telegram\n  name: sendPhoto\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    photo: ./chart.png\n    caption: Sales this week\n  destination: sent",
    },
    sendDocument: {
      description: 'Sends any file as a document, from a URL, a file, a data: URI or a file_id.',
      example:
        "- group: telegram\n  name: sendDocument\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    document: ./report.pdf\n    caption: Monthly report\n  destination: sent",
    },
    editMessage: {
      description: "Changes a message's text (or a photo's caption with \"Is a caption\" on) and its buttons.",
      example:
        "- group: telegram\n  name: editMessage\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    messageId: '{{ sent.messageId }}'\n    text: Approved ✓",
    },
    deleteMessage: {
      description: 'Deletes a message. Bots can delete their own messages, and others in groups where they are admins (within 48 hours).',
      example:
        "- group: telegram\n  name: deleteMessage\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    messageId: '{{ sent.messageId }}'",
    },
    getUpdates: {
      description:
        'Returns new messages and button presses sent to the bot, as { updates, count, nextOffset }. Each update has type, chatId, text, from, date (and data for buttons). Marks them read by default.',
      example:
        "- group: telegram\n  name: getUpdates\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    maxResults: 50\n  destination: inbox",
    },
    sendVideo: {
      description: 'Sends an MP4 video from a URL, a file, a data: URI or a file_id, with an optional caption.',
      example:
        "- group: telegram\n  name: sendVideo\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    video: ./demo.mp4\n    caption: How it works\n  destination: sent",
    },
    sendAudio: {
      description: "Sends an audio file to Telegram's music player, with title and performer.",
      example:
        "- group: telegram\n  name: sendAudio\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    audio: ./episode.mp3\n    title: Episode 12\n    performer: Tipeline\n  destination: sent",
    },
    sendAnimation: {
      description: 'Sends a GIF (or a silent MP4) that plays on a loop.',
      example:
        "- group: telegram\n  name: sendAnimation\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    animation: 'https://media.giphy.com/media/xT9IgG50Fb7Mi0prBC/giphy.gif'\n  destination: sent",
    },
    sendSticker: {
      description: 'Sends a sticker by file_id, or a .webp/.tgs/.webm sticker file.',
      example:
        "- group: telegram\n  name: sendSticker\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    sticker: ./thumbs-up.webp\n  destination: sent",
    },
    sendMediaGroup: {
      description: 'Sends 2-10 photos and videos (or documents, or audio files) as one album. Returns one message per file.',
      example:
        "- group: telegram\n  name: sendMediaGroup\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    media: |\n      ./before.jpg\n      ./after.jpg\n    caption: Before and after\n  destination: album",
    },
    sendLocation: {
      description: 'Sends a point on the map.',
      example:
        "- group: telegram\n  name: sendLocation\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    latitude: 9.9281\n    longitude: -84.0907\n  destination: sent",
    },
    sendChatAction: {
      description: 'Shows "typing…" (or "sending photo…", etc.) in the chat for up to 5 seconds, while a workflow prepares a reply.',
      example:
        "- group: telegram\n  name: sendChatAction\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    action: typing",
    },
    pinMessage: {
      description: 'Pins a message. In groups and channels the bot must be an admin allowed to pin.',
      example:
        "- group: telegram\n  name: pinMessage\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    messageId: '{{ sent.messageId }}'\n    silent: true",
    },
    unpinMessage: {
      description: 'Unpins a message, the most recent pin (no messageId), or every pin (Unpin all).',
      example:
        "- group: telegram\n  name: unpinMessage\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n    messageId: '{{ sent.messageId }}'",
    },
    answerCallback: {
      description: 'Answers a button press from getUpdates: stops the loading spinner on the button and can show a notice or pop-up.',
      example:
        "- group: telegram\n  name: answerCallback\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    callbackId: '{{ press.callbackId }}'\n    text: Approved",
    },
    getFile: {
      description: 'Downloads a file someone sent the bot (a *FileId from getUpdates) to a path, or returns it as a data: URI. Returns name, size, mimeType and path or dataUri.',
      example:
        "- group: telegram\n  name: getFile\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    fileId: '{{ update.documentFileId }}'\n    path: ./inbox/\n  destination: file",
    },
    getChat: {
      description: "Returns a chat's id, type, title, username, description, invite link and (for groups and channels) member count.",
      example:
        "- group: telegram\n  name: getChat\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_CHAT_ID }}'\n  destination: chat",
    },
    getChatAdmins: {
      description: "Lists a group's or channel's admins, with id, username, name, status and custom title.",
      example:
        "- group: telegram\n  name: getChatAdmins\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_GROUP_ID }}'\n  destination: admins",
    },
    getChatMember: {
      description: "Returns one person's status in a group or channel (creator, administrator, member, restricted, left, kicked), with isAdmin and isMember.",
      example:
        "- group: telegram\n  name: getChatMember\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_GROUP_ID }}'\n    userId: '{{ update.from.id }}'\n  destination: member",
    },
    setChatTitle: {
      description: "Renames a group or channel. The bot must be an admin allowed to change the group's info.",
      example:
        "- group: telegram\n  name: setChatTitle\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_GROUP_ID }}'\n    title: Weekly report",
    },
    setChatDescription: {
      description: "Changes (or, empty, removes) a group's or channel's description.",
      example:
        "- group: telegram\n  name: setChatDescription\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_GROUP_ID }}'\n    description: Reports from Tipeline every Monday",
    },
    leaveChat: {
      description: 'Makes the bot leave a group or channel. Someone has to add it again to undo this.',
      example:
        "- group: telegram\n  name: leaveChat\n  params:\n    botToken: '{{ _env.TELEGRAM_BOT_TOKEN }}'\n    chatId: '{{ _env.TELEGRAM_GROUP_ID }}'",
    },
  },
};
