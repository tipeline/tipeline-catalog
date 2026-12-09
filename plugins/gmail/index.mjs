/**
 * Gmail plugin — send, reply, draft, search, read, label, and trash email,
 * read whole threads, manage drafts and labels, and save attachments, via the
 * Gmail API v1.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/gmail. No npm dependencies — messages are built as
 * plain MIME text and sent with Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) first with the
 * https://www.googleapis.com/auth/gmail.modify scope (read, send, label and
 * trash — not permanent delete), then pass its access_token into these
 * actions as `accessToken`.
 *
 * Search: searchMessages takes the same query you type in Gmail's search box
 * (is:unread from:ana@example.com newer_than:3d has:attachment ...), see
 * https://support.google.com/mail/answer/7190.
 *
 * Usage in a task YAML: see plugins/gmail/examples/gmail-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const GMAIL_URL = 'https://gmail.googleapis.com/gmail/v1/users/me';

// Gmail's own labels, which messages.modify takes by ID. Anything else is a
// user label and is looked up by name.
const SYSTEM_LABELS = ['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SPAM', 'TRASH', 'SENT', 'DRAFT'];

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ics': 'text/calendar',
};

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`gmail.${actionName}: "${name}" param is required`);
  }
  return value;
}

// Lists (attachments, labels) come as an array from a {= name =} reference,
// a JSON array typed in a textarea, or a comma/newline-separated string.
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

async function gmailFetch(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      message = JSON.parse(body).error?.message ?? body;
    } catch {
      // not JSON — keep the raw body
    }
    throw new Error(`Gmail API error: ${response.status} ${response.statusText} - ${message}`);
  }

  return response;
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

// ---------------------------------------------------------------------------
// Building messages
// ---------------------------------------------------------------------------

const ASCII = /^[\x20-\x7e]*$/;

function encodeWord(value) {
  return ASCII.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

// "José Pérez <jose@example.com>, ana@example.com" — only display names are
// encoded; the addresses themselves must stay readable to mail servers.
function encodeAddresses(value) {
  return parseList(value)
    .map((entry) => {
      const open = entry.lastIndexOf('<');
      const address = open > -1 && entry.endsWith('>') ? entry.slice(open + 1, -1).trim() : '';
      if (!address || address.includes('>')) return entry;
      const name = entry.slice(0, open).trim().replace(/^"|"$/g, '');
      return name ? `${ASCII.test(name) ? `"${name}"` : encodeWord(name)} <${address}>` : `<${address}>`;
    })
    .join(', ');
}

function base64Lines(buffer) {
  return buffer.toString('base64').replace(/.{76}/g, '$&\r\n');
}

function textPart(type, content) {
  return (
    `Content-Type: ${type}; charset=UTF-8\r\n` +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    base64Lines(Buffer.from(content, 'utf8'))
  );
}

function multipart(type, parts) {
  const boundary = `tipeline-${crypto.randomUUID()}`;
  return (
    `Content-Type: ${type}; boundary="${boundary}"\r\n\r\n` +
    parts.map((part) => `--${boundary}\r\n${part}\r\n`).join('') +
    `--${boundary}--`
  );
}

function attachmentPart(filePath) {
  const filename = path.basename(filePath);
  const type = MIME_TYPES[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
  const nameParam = ASCII.test(filename)
    ? `filename="${filename.replace(/"/g, '')}"`
    : `filename*=UTF-8''${encodeURIComponent(filename)}`;
  return (
    `Content-Type: ${type}; name="${encodeWord(filename)}"\r\n` +
    `Content-Disposition: attachment; ${nameParam}\r\n` +
    'Content-Transfer-Encoding: base64\r\n\r\n' +
    base64Lines(fs.readFileSync(filePath))
  );
}

function buildRawMessage({ from, to, cc, bcc, replyTo, subject, text, html, attachments = [], headers = {} }, task) {
  const headerLines = [
    from && `From: ${encodeAddresses(from)}`,
    to && `To: ${encodeAddresses(to)}`,
    cc && `Cc: ${encodeAddresses(cc)}`,
    // Gmail strips Bcc from the copy recipients get.
    bcc && `Bcc: ${encodeAddresses(bcc)}`,
    replyTo && `Reply-To: ${encodeAddresses(replyTo)}`,
    `Subject: ${encodeWord(subject ?? '')}`,
    ...Object.entries(headers)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}: ${v}`),
    'MIME-Version: 1.0',
  ].filter(Boolean);

  let body;
  if (text && html) {
    body = multipart('multipart/alternative', [textPart('text/plain', text), textPart('text/html', html)]);
  } else if (html) {
    body = textPart('text/html', html);
  } else {
    body = textPart('text/plain', text ?? '');
  }

  const files = attachments.map((file) => {
    const resolved = resolvePath(file, task);
    if (!fs.existsSync(resolved)) throw new Error(`attachment not found: ${resolved}`);
    return resolved;
  });
  if (files.length > 0) {
    body = multipart('multipart/mixed', [body, ...files.map(attachmentPart)]);
  }

  return Buffer.from(`${headerLines.join('\r\n')}\r\n${body}`, 'utf8').toString('base64url');
}

function messageParams(params, actionName) {
  const text = params?.text || undefined;
  const html = params?.html || undefined;
  if (!text && !html) throw new Error(`gmail.${actionName}: "text" or "html" is required`);
  return {
    to: params?.to,
    cc: params?.cc,
    bcc: params?.bcc,
    replyTo: params?.replyTo,
    subject: params?.subject,
    text,
    html,
    attachments: parseList(params?.attachments),
  };
}

// The From header, from the fromName / fromAddress params. Gmail only keeps
// a From address that is the account's own or a verified "Send mail as"
// alias (Settings > Accounts); anything else is replaced with the account's
// address. With only a name, the account's address is looked up.
async function fromValue(params, accessToken, actionName) {
  const name = String(params?.fromName ?? '').trim().replace(/[<>"]/g, '');
  let address = String(params?.fromAddress ?? '').trim();
  if (!name && !address) return undefined;
  if (address && !address.includes('@')) {
    throw new Error(`gmail.${actionName}: "fromAddress" must be an email address, e.g. "sales@example.com"`);
  }
  if (!address) address = (await (await gmailFetch(`${GMAIL_URL}/profile`, accessToken)).json()).emailAddress;
  return name ? `${name} <${address}>` : address;
}

// ---------------------------------------------------------------------------
// Reading messages
// ---------------------------------------------------------------------------

function header(headers, name) {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

function decodeBody(data) {
  return Buffer.from(data, 'base64url').toString('utf8');
}

function collectParts(part, out) {
  if (!part) return out;
  if (part.filename) {
    out.attachments.push({
      filename: part.filename,
      mimeType: part.mimeType,
      size: part.body?.size ?? 0,
      part,
    });
  } else if (part.mimeType === 'text/plain' && part.body?.data && out.text === '') {
    out.text = decodeBody(part.body.data);
  } else if (part.mimeType === 'text/html' && part.body?.data && out.html === '') {
    out.html = decodeBody(part.body.data);
  }
  for (const child of part.parts ?? []) collectParts(child, out);
  return out;
}

function summarize(message) {
  const headers = message.payload?.headers;
  const labelIds = message.labelIds ?? [];
  return {
    id: message.id,
    threadId: message.threadId,
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    subject: header(headers, 'Subject'),
    date: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : header(headers, 'Date'),
    snippet: message.snippet ?? '',
    labelIds,
    unread: labelIds.includes('UNREAD'),
  };
}

// A full message (format=full) as getMessage returns it: the summary plus
// both bodies and the attachments' names.
function readMessage(message) {
  const parts = collectParts(message.payload, { text: '', html: '', attachments: [] });
  return {
    ...summarize(message),
    text: parts.text,
    html: parts.html,
    attachments: parts.attachments.map(({ filename, mimeType, size }) => ({ filename, mimeType, size })),
  };
}

async function getFullMessage(messageId, accessToken) {
  const response = await gmailFetch(`${GMAIL_URL}/messages/${encodeURIComponent(messageId)}?format=full`, accessToken);
  return await response.json();
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function resolveLabelIds(names, accessToken) {
  if (names.length === 0) return [];
  const response = await gmailFetch(`${GMAIL_URL}/labels`, accessToken);
  const labels = (await response.json()).labels ?? [];
  return names.map((name) => {
    const upper = name.toUpperCase();
    if (SYSTEM_LABELS.includes(upper)) return upper;
    const found = labels.find((l) => l.id === name || l.name.toLowerCase() === name.toLowerCase());
    if (!found) {
      const userLabels = labels.filter((l) => l.type === 'user').map((l) => l.name);
      throw new Error(`no Gmail label named "${name}" (labels: ${userLabels.join(', ') || 'none'})`);
    }
    return found.id;
  });
}

async function modify(messageId, add, remove, accessToken) {
  const response = await gmailFetch(`${GMAIL_URL}/messages/${encodeURIComponent(messageId)}/modify`, accessToken, {
    method: 'POST',
    body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }),
  });
  const message = await response.json();
  return { id: message.id, labelIds: message.labelIds ?? [] };
}

function uniqueName(folder, filename, taken) {
  const safe = path.basename(filename).replace(/[\\/:*?"<>|]/g, '_') || 'attachment';
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let candidate = safe;
  for (let n = 2; taken.has(candidate) || fs.existsSync(path.join(folder, candidate)); n++) {
    candidate = `${stem} (${n})${ext}`;
  }
  taken.add(candidate);
  return candidate;
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'OAuth2 access token with the gmail.modify scope, e.g. {{ googleToken.access_token }}.',
  required: true,
};

const THREAD_ID_PARAM = {
  name: 'threadId',
  type: 'string',
  label: 'Thread ID',
  description: 'The threadId of a message from searchMessages, getMessage or sendEmail.',
  required: true,
};

const DRAFT_ID_PARAM = {
  name: 'draftId',
  type: 'string',
  label: 'Draft ID',
  description: 'The id of a draft from createDraft or listDrafts (not its messageId).',
  required: true,
};

const MESSAGE_ID_PARAM = {
  name: 'messageId',
  type: 'string',
  label: 'Message ID',
  description: 'The id of a message from searchMessages or getMessage.',
  required: true,
};

const COMPOSE_PARAMS = [
  { name: 'fromName', type: 'string', label: 'Sender name', description: 'The name people see, e.g. "Ana from Acme". Empty = your Gmail name.' },
  {
    name: 'fromAddress',
    type: 'string',
    label: 'From address',
    description: 'A "Send mail as" alias set up in Gmail settings. Empty = your own address.',
  },
  { name: 'cc', type: 'string', label: 'Cc', description: 'Comma-separated addresses.' },
  { name: 'bcc', type: 'string', label: 'Bcc', description: 'Comma-separated addresses.' },
  { name: 'text', type: 'string', component: 'textarea', label: 'Text', description: 'Plain-text body. Give text, html, or both.' },
  { name: 'html', type: 'html', label: 'HTML', description: 'HTML body. With text too, mail apps pick the one they show.' },
  {
    name: 'attachments', file: 'read',
    type: 'variable',
    component: 'textarea',
    label: 'Attachments',
    description:
      'File paths, one per line or as a JSON array, or a {= varName =} reference to a list. Relative paths start at the workflow file. Gmail allows 25 MB in total.',
  },
];

export default {
  group: 'gmail',
  name: 'Gmail',
  description:
    'Sends, replies to, searches, reads, labels and trashes Gmail messages, reads threads, manages drafts and labels, and saves attachments.',
  author: 'Tipeline',
  version: '1.1.3',
  image: 'image.png',

  actions: {
    async sendEmail(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'sendEmail');
      requireParam(params, 'to', 'sendEmail');
      const from = await fromValue(params, accessToken, 'sendEmail');
      const raw = buildRawMessage({ ...messageParams(params, 'sendEmail'), from }, task);

      const response = await gmailFetch(`${GMAIL_URL}/messages/send`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ raw }),
      });
      const sent = await response.json();
      return { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds ?? [] };
    },

    async createDraft(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'createDraft');
      const from = await fromValue(params, accessToken, 'createDraft');
      const raw = buildRawMessage({ ...messageParams(params, 'createDraft'), from }, task);

      const response = await gmailFetch(`${GMAIL_URL}/drafts`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ message: { raw } }),
      });
      const draft = await response.json();
      return { id: draft.id, messageId: draft.message?.id, threadId: draft.message?.threadId };
    },

    async listDrafts(params) {
      const accessToken = requireParam(params, 'accessToken', 'listDrafts');
      const max = Math.min(Math.max(Number(params?.maxResults) || 20, 1), 500);

      const ids = [];
      let pageToken;
      do {
        const query = new URLSearchParams({
          maxResults: String(Math.min(max - ids.length, 500)),
          ...(params?.query ? { q: params.query } : {}),
          ...(pageToken ? { pageToken } : {}),
        });
        const page = await (await gmailFetch(`${GMAIL_URL}/drafts?${query}`, accessToken)).json();
        ids.push(...(page.drafts ?? []).map((d) => d.id));
        pageToken = page.nextPageToken;
      } while (pageToken && ids.length < max);

      const metadata = ['To', 'Cc', 'Subject', 'Date'].map((h) => `metadataHeaders=${h}`).join('&');
      return await mapLimit(ids.slice(0, max), 10, async (id) => {
        const draft = await (await gmailFetch(`${GMAIL_URL}/drafts/${id}?format=metadata&${metadata}`, accessToken)).json();
        const { to, cc, subject, date, snippet, threadId } = summarize(draft.message ?? {});
        return { id: draft.id, messageId: draft.message?.id, threadId, to, cc, subject, date, snippet };
      });
    },

    async sendDraft(params) {
      const accessToken = requireParam(params, 'accessToken', 'sendDraft');
      const draftId = requireParam(params, 'draftId', 'sendDraft');
      const response = await gmailFetch(`${GMAIL_URL}/drafts/send`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ id: draftId }),
      });
      const sent = await response.json();
      return { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds ?? [] };
    },

    // Gmail has no trash for drafts: this removes the draft for good.
    async deleteDraft(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteDraft');
      const draftId = requireParam(params, 'draftId', 'deleteDraft');
      await gmailFetch(`${GMAIL_URL}/drafts/${encodeURIComponent(draftId)}`, accessToken, { method: 'DELETE' });
      return { id: draftId, deleted: true };
    },

    async replyToMessage(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'replyToMessage');
      const messageId = requireParam(params, 'messageId', 'replyToMessage');
      const body = { ...messageParams(params, 'replyToMessage'), from: await fromValue(params, accessToken, 'replyToMessage') };

      const query = ['Subject', 'From', 'To', 'Cc', 'Reply-To', 'Message-ID', 'References']
        .map((h) => `metadataHeaders=${h}`)
        .join('&');
      const original = await (
        await gmailFetch(`${GMAIL_URL}/messages/${encodeURIComponent(messageId)}?format=metadata&${query}`, accessToken)
      ).json();
      const headers = original.payload?.headers;
      const originalId = header(headers, 'Message-ID');
      const subject = header(headers, 'Subject');

      let to = header(headers, 'Reply-To') || header(headers, 'From');
      let cc = body.cc;
      if (isTrue(params?.replyAll)) {
        const me = (await (await gmailFetch(`${GMAIL_URL}/profile`, accessToken)).json()).emailAddress ?? '';
        const notMe = (entry) => !entry.toLowerCase().includes(me.toLowerCase());
        const others = [...parseList(header(headers, 'To')), ...parseList(header(headers, 'Cc'))].filter(notMe);
        cc = [...others, ...parseList(cc)].join(', ');
        // Replying to your own message goes to its recipients, not to you.
        if (!notMe(to)) to = parseList(header(headers, 'To')).join(', ');
      }

      const raw = buildRawMessage(
        {
          ...body,
          to,
          cc,
          subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
          headers: {
            'In-Reply-To': originalId,
            References: [header(headers, 'References'), originalId].filter(Boolean).join(' '),
          },
        },
        task
      );
      const response = await gmailFetch(`${GMAIL_URL}/messages/send`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ raw, threadId: original.threadId }),
      });
      const sent = await response.json();
      return { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds ?? [] };
    },

    async searchMessages(params) {
      const accessToken = requireParam(params, 'accessToken', 'searchMessages');
      const max = Math.min(Math.max(Number(params?.maxResults) || 20, 1), 500);

      const ids = [];
      let pageToken;
      do {
        const query = new URLSearchParams({
          maxResults: String(Math.min(max - ids.length, 500)),
          ...(params?.query ? { q: params.query } : {}),
          ...(isTrue(params?.includeSpamTrash) ? { includeSpamTrash: 'true' } : {}),
          ...(pageToken ? { pageToken } : {}),
        });
        const page = await (await gmailFetch(`${GMAIL_URL}/messages?${query}`, accessToken)).json();
        ids.push(...(page.messages ?? []).map((m) => m.id));
        pageToken = page.nextPageToken;
      } while (pageToken && ids.length < max);

      const metadata = ['From', 'To', 'Cc', 'Subject', 'Date'].map((h) => `metadataHeaders=${h}`).join('&');
      return await mapLimit(ids.slice(0, max), 10, async (id) => {
        const response = await gmailFetch(`${GMAIL_URL}/messages/${id}?format=metadata&${metadata}`, accessToken);
        return summarize(await response.json());
      });
    },

    async getMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'getMessage');
      const messageId = requireParam(params, 'messageId', 'getMessage');

      return readMessage(await getFullMessage(messageId, accessToken));
    },

    async getThread(params) {
      const accessToken = requireParam(params, 'accessToken', 'getThread');
      const threadId = requireParam(params, 'threadId', 'getThread');

      const thread = await (
        await gmailFetch(`${GMAIL_URL}/threads/${encodeURIComponent(threadId)}?format=full`, accessToken)
      ).json();
      const messages = (thread.messages ?? []).map(readMessage);
      return {
        id: thread.id,
        subject: messages[0]?.subject ?? '',
        messageCount: messages.length,
        unread: messages.some((m) => m.unread),
        messages,
      };
    },

    // Attachment IDs change every time a message is fetched, so this reads
    // the message and downloads its attachments in one go rather than taking
    // an attachment ID from an earlier step.
    async saveAttachments(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'saveAttachments');
      const messageId = requireParam(params, 'messageId', 'saveAttachments');
      const folder = resolvePath(requireParam(params, 'folder', 'saveAttachments'), task);
      const nameContains = String(params?.nameContains ?? '').toLowerCase();

      const message = await getFullMessage(messageId, accessToken);
      const { attachments } = collectParts(message.payload, { text: '', html: '', attachments: [] });
      const wanted = attachments.filter((a) => !nameContains || a.filename.toLowerCase().includes(nameContains));

      fs.mkdirSync(folder, { recursive: true });
      const taken = new Set();
      const saved = [];
      for (const attachment of wanted) {
        let data = attachment.part.body?.data;
        if (!data && attachment.part.body?.attachmentId) {
          const response = await gmailFetch(
            `${GMAIL_URL}/messages/${encodeURIComponent(messageId)}/attachments/${attachment.part.body.attachmentId}`,
            accessToken
          );
          data = (await response.json()).data;
        }
        if (!data) continue;
        const filePath = path.join(folder, uniqueName(folder, attachment.filename, taken));
        await fs.promises.writeFile(filePath, Buffer.from(data, 'base64url'));
        saved.push({ filename: attachment.filename, path: filePath, mimeType: attachment.mimeType, size: attachment.size });
      }
      return saved;
    },

    async modifyLabels(params) {
      const accessToken = requireParam(params, 'accessToken', 'modifyLabels');
      const messageId = requireParam(params, 'messageId', 'modifyLabels');
      const add = await resolveLabelIds(parseList(params?.add), accessToken);
      const remove = await resolveLabelIds(parseList(params?.remove), accessToken);
      if (add.length === 0 && remove.length === 0) {
        throw new Error('gmail.modifyLabels: at least one of "add" or "remove" is required');
      }
      return await modify(messageId, add, remove, accessToken);
    },

    async markAsRead(params) {
      const accessToken = requireParam(params, 'accessToken', 'markAsRead');
      const messageId = requireParam(params, 'messageId', 'markAsRead');
      return await modify(messageId, [], ['UNREAD'], accessToken);
    },

    async markAsUnread(params) {
      const accessToken = requireParam(params, 'accessToken', 'markAsUnread');
      const messageId = requireParam(params, 'messageId', 'markAsUnread');
      return await modify(messageId, ['UNREAD'], [], accessToken);
    },

    async trashMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'trashMessage');
      const messageId = requireParam(params, 'messageId', 'trashMessage');
      await gmailFetch(`${GMAIL_URL}/messages/${encodeURIComponent(messageId)}/trash`, accessToken, {
        method: 'POST',
      });
      return { id: messageId, trashed: true };
    },

    async untrashMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'untrashMessage');
      const messageId = requireParam(params, 'messageId', 'untrashMessage');
      const response = await gmailFetch(`${GMAIL_URL}/messages/${encodeURIComponent(messageId)}/untrash`, accessToken, {
        method: 'POST',
      });
      const message = await response.json();
      return { id: message.id ?? messageId, labelIds: message.labelIds ?? [] };
    },

    async listLabels(params) {
      const accessToken = requireParam(params, 'accessToken', 'listLabels');
      const response = await gmailFetch(`${GMAIL_URL}/labels`, accessToken);
      return ((await response.json()).labels ?? []).map(({ id, name, type }) => ({ id, name, type }));
    },

    // Returns the existing label when one with that name is already there,
    // so a workflow can run it every time to make sure its label exists.
    async createLabel(params) {
      const accessToken = requireParam(params, 'accessToken', 'createLabel');
      const name = String(requireParam(params, 'name', 'createLabel')).trim();

      const labels = (await (await gmailFetch(`${GMAIL_URL}/labels`, accessToken)).json()).labels ?? [];
      const existing = labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (existing) return { id: existing.id, name: existing.name, type: existing.type, created: false };

      const response = await gmailFetch(`${GMAIL_URL}/labels`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }),
      });
      const label = await response.json();
      return { id: label.id, name: label.name, type: label.type ?? 'user', created: true };
    },

    async getProfile(params) {
      const accessToken = requireParam(params, 'accessToken', 'getProfile');
      const profile = await (await gmailFetch(`${GMAIL_URL}/profile`, accessToken)).json();
      return {
        emailAddress: profile.emailAddress,
        messagesTotal: profile.messagesTotal,
        threadsTotal: profile.threadsTotal,
      };
    },
  },

  params: {
    sendEmail: [
      ACCESS_TOKEN_PARAM,
      { name: 'to', type: 'string', label: 'To', description: 'Comma-separated addresses, e.g. "Ana <ana@example.com>, bo@example.com".', required: true },
      { name: 'subject', type: 'string', label: 'Subject', required: true },
      ...COMPOSE_PARAMS,
      { name: 'replyTo', type: 'string', label: 'Reply-To', description: 'Where replies go, if not to you.' },
    ],
    createDraft: [
      ACCESS_TOKEN_PARAM,
      { name: 'to', type: 'string', label: 'To', description: 'Comma-separated addresses. Can be left empty on a draft.' },
      { name: 'subject', type: 'string', label: 'Subject' },
      ...COMPOSE_PARAMS,
    ],
    replyToMessage: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      {
        name: 'replyAll',
        type: 'boolean',
        label: 'Reply all',
        description: 'Also send to everyone else on the message (To and Cc), except you.',
        default: false,
      },
      ...COMPOSE_PARAMS,
    ],
    searchMessages: [
      ACCESS_TOKEN_PARAM,
      {
        name: 'query',
        type: 'string',
        label: 'Search',
        description: 'What you would type in Gmail\'s search box, e.g. "is:unread newer_than:3d -category:promotions". Empty = newest messages.',
      },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 20, min: 1, max: 500 },
      { name: 'includeSpamTrash', type: 'boolean', label: 'Include spam and trash', default: false },
    ],
    listDrafts: [
      ACCESS_TOKEN_PARAM,
      { name: 'query', type: 'string', label: 'Search', description: 'Gmail search words to narrow the drafts, e.g. "subject:proposal". Empty = all.' },
      { name: 'maxResults', type: 'number', label: 'Max drafts', default: 20, min: 1, max: 500 },
    ],
    sendDraft: [ACCESS_TOKEN_PARAM, DRAFT_ID_PARAM],
    deleteDraft: [ACCESS_TOKEN_PARAM, DRAFT_ID_PARAM],
    getMessage: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    getThread: [ACCESS_TOKEN_PARAM, THREAD_ID_PARAM],
    saveAttachments: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      {
        name: 'folder', file: 'write',
        type: 'string',
        label: 'Folder',
        description: 'Where to save them. Created if missing; relative paths start at the workflow file. Existing files are not overwritten: "invoice (2).pdf" is used instead.',
        required: true,
      },
      { name: 'nameContains', type: 'string', label: 'Name contains', description: 'Only attachments whose file name contains this, e.g. ".pdf".' },
    ],
    modifyLabels: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'add', type: 'string', label: 'Add labels', description: 'Comma-separated label names, e.g. "Invoices, STARRED".' },
      { name: 'remove', type: 'string', label: 'Remove labels', description: 'Comma-separated label names, e.g. "INBOX" to archive.' },
    ],
    markAsRead: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    markAsUnread: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    trashMessage: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    untrashMessage: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    listLabels: [ACCESS_TOKEN_PARAM],
    createLabel: [
      ACCESS_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', description: 'Use "/" to nest it, e.g. "Clients/Acme".', required: true },
    ],
    getProfile: [ACCESS_TOKEN_PARAM],
  },

  returns: {
    sendEmail: 'object',
    createDraft: 'object',
    listDrafts: 'array',
    sendDraft: 'object',
    deleteDraft: 'object',
    replyToMessage: 'object',
    searchMessages: 'array',
    getMessage: 'object',
    getThread: 'object',
    saveAttachments: 'array',
    modifyLabels: 'object',
    markAsRead: 'object',
    markAsUnread: 'object',
    trashMessage: 'object',
    untrashMessage: 'object',
    listLabels: 'array',
    createLabel: 'object',
    getProfile: 'object',
  },

  docs: {
    sendEmail: {
      description:
        'Sends an email with a text and/or HTML body and optional file attachments, optionally with a sender name or a "Send mail as" alias.',
      example:
        "- group: gmail\n  name: sendEmail\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    to: 'ana@example.com'\n    subject: 'Weekly report'\n    text: 'The report is attached.'\n    attachments: './report.pdf'\n  destination: sent",
    },
    createDraft: {
      description: 'Saves an email as a draft in Gmail, to review and send yourself.',
      example:
        "- group: gmail\n  name: createDraft\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    to: 'ana@example.com'\n    subject: 'Proposal'\n    html: '<p>Hi Ana,</p>'\n  destination: draft",
    },
    listDrafts: {
      description: 'Lists your drafts, newest first, with id, to, subject, date and snippet.',
      example:
        "- group: gmail\n  name: listDrafts\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    query: 'subject:proposal'\n  destination: drafts",
    },
    sendDraft: {
      description: 'Sends a saved draft as it is and removes it from Drafts.',
      example:
        "- group: gmail\n  name: sendDraft\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    draftId: '{{ draft.id }}'\n  destination: sent",
    },
    deleteDraft: {
      description: 'Deletes a draft for good (Gmail has no trash for drafts).',
      example:
        "- group: gmail\n  name: deleteDraft\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    draftId: '{{ drafts.first.id }}'",
    },
    replyToMessage: {
      description: 'Replies in the same thread, to the sender (or everyone with "Reply all").',
      example:
        "- group: gmail\n  name: replyToMessage\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    text: 'Thanks, got it.'\n  destination: reply",
    },
    searchMessages: {
      description:
        'Finds messages with a Gmail search query and returns id, from, to, subject, date, snippet and unread for each.',
      example:
        "- group: gmail\n  name: searchMessages\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    query: 'is:unread newer_than:3d'\n    maxResults: 20\n  destination: emails",
    },
    getMessage: {
      description: 'Reads one message: headers, text and HTML bodies, and the names of its attachments.',
      example:
        "- group: gmail\n  name: getMessage\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n  destination: email",
    },
    getThread: {
      description:
        'Reads a whole conversation: every message in order, each with headers, text and HTML bodies, and attachment names.',
      example:
        "- group: gmail\n  name: getThread\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    threadId: '{{ emails.first.threadId }}'\n  destination: thread",
    },
    saveAttachments: {
      description: "Saves a message's attachments to a folder and returns their paths.",
      example:
        "- group: gmail\n  name: saveAttachments\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    folder: './invoices'\n    nameContains: '.pdf'\n  destination: files",
    },
    modifyLabels: {
      description: 'Adds and removes labels on a message. Remove INBOX to archive it.',
      example:
        "- group: gmail\n  name: modifyLabels\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    add: 'Invoices'\n    remove: 'INBOX'",
    },
    markAsRead: {
      description: 'Marks a message as read.',
      example:
        "- group: gmail\n  name: markAsRead\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    markAsUnread: {
      description: 'Marks a message as unread.',
      example:
        "- group: gmail\n  name: markAsUnread\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    trashMessage: {
      description: 'Moves a message to the trash (Gmail empties it after 30 days).',
      example:
        "- group: gmail\n  name: trashMessage\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    untrashMessage: {
      description: 'Takes a message out of the trash.',
      example:
        "- group: gmail\n  name: untrashMessage\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    listLabels: {
      description: "Lists the account's labels, Gmail's own and yours.",
      example:
        "- group: gmail\n  name: listLabels\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n  destination: labels",
    },
    createLabel: {
      description: 'Creates a label, or returns the one that already has that name (created: false).',
      example:
        "- group: gmail\n  name: createLabel\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    name: 'Processed'\n  destination: label",
    },
    getProfile: {
      description: "Returns the signed-in account's email address and message counts.",
      example:
        "- group: gmail\n  name: getProfile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n  destination: profile",
    },
  },
};
