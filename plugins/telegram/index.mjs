/**
 * Telegram plugin — send, edit and delete messages, photos and documents, and
 * read what people sent to the bot, via the Telegram Bot API.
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
 * Files: sendPhoto/sendDocument take a URL (Telegram downloads it), a file
 * path (relative to the workflow file), a data: URI, or the file_id of a file
 * Telegram already has.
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
};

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

const SEND_OPTION_PARAMS = [
  { name: 'silent', type: 'boolean', label: 'Silent', description: 'Deliver without a notification sound.', default: false },
  { name: 'replyTo', type: 'number', label: 'Reply to message', description: 'A message ID in the same chat to reply to.' },
  { name: 'threadId', type: 'number', label: 'Topic', description: 'Topic (thread) ID in a forum group.' },
];

export default {
  group: 'telegram',
  name: 'Telegram',
  description: 'Sends, edits and deletes Telegram messages, photos and documents from a bot, and reads what people send it.',
  author: 'Tipeline',
  version: '1.0.0',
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
        name: 'photo',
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
        name: 'document',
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
  },

  returns: {
    getMe: 'object',
    sendMessage: 'object',
    sendPhoto: 'object',
    sendDocument: 'object',
    editMessage: 'object',
    deleteMessage: 'object',
    getUpdates: 'object',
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
  },
};
