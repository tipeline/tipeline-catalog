/**
 * Outlook plugin — send, draft, reply to, search, read, file, flag and trash
 * Outlook / Microsoft 365 email, and save attachments, via Microsoft Graph v1.0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/outlook. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) against login.microsoftonline.com
 * first, with the scopes Mail.ReadWrite, Mail.Send, User.Read and
 * offline_access, then pass its access_token into these actions as
 * `accessToken`. Works with personal (outlook.com) and work/school accounts.
 *
 * Messages: every `messageId` param takes an id from searchMessages or
 * getMessage, or a message link from Outlook on the web (…?ItemID=…).
 * Folders take a well-known name (inbox, archive, drafts, sentitems,
 * deleteditems, junkemail), a folder's display name, or its id.
 *
 * Usage in a task YAML: see plugins/outlook/examples/outlook-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const GRAPH_URL = 'https://graph.microsoft.com/v1.0';
// Attachments sent inline in the request; larger ones need an upload session.
const MAX_INLINE_ATTACHMENT = 3 * 1024 * 1024;
const WELL_KNOWN_FOLDERS = ['inbox', 'archive', 'drafts', 'sentitems', 'deleteditems', 'junkemail', 'outbox'];
const MESSAGE_FIELDS =
  'id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments,webLink,categories,flag,parentFolderId';

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`outlook.${actionName}: "${name}" param is required`);
  }
  return value;
}

// Lists (addresses, attachments, categories) come as an array from a
// {= name =} reference, a JSON array typed in a textarea, or a
// comma/newline-separated string.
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(url, accessToken, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url.startsWith('http') ? url : `${GRAPH_URL}${url}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    // Graph throttles with 429 and says how long to wait.
    if (response.status === 429 && attempt === 0) {
      await sleep(Math.min(Number(response.headers.get('retry-after')) || 2, 30) * 1000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const error = JSON.parse(body).error;
        message = [error?.code, error?.message].filter(Boolean).join(': ') || body;
      } catch {
        // not JSON — keep the raw body
      }
      throw new Error(`Microsoft Graph API error: ${response.status} ${response.statusText} - ${message}`);
    }
    return response;
  }
}

async function graphJson(url, accessToken, init) {
  const response = await graphFetch(url, accessToken, init);
  return response.status === 202 || response.status === 204 ? null : await response.json();
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

// An id, or an Outlook on the web link carrying ItemID=…
function messageIdOf(value) {
  const text = String(value).trim();
  const match = /[?&]ItemID=([^&]+)/i.exec(text);
  return match ? decodeURIComponent(match[1]) : text;
}

const messagePath = (id) => `/me/messages/${encodeURIComponent(messageIdOf(id))}`;

// "Ana <ana@x.com>" or "ana@x.com" → a Graph recipient.
function recipients(value) {
  return parseList(value).map((entry) => {
    const text = entry.trim();
    const open = text.lastIndexOf('<');
    const address = open > -1 && text.endsWith('>') ? text.slice(open + 1, -1).trim() : '';
    if (!address || address.includes('>')) return { emailAddress: { address: text } };
    const name = text.slice(0, open).trim().replace(/^"|"$/g, '').trim();
    return { emailAddress: { name: name || undefined, address } };
  });
}

function addressOf(recipient) {
  const e = recipient?.emailAddress;
  if (!e) return '';
  return e.name && e.name !== e.address ? `${e.name} <${e.address}>` : (e.address ?? '');
}

function attachmentsOf(list, task, actionName) {
  return parseList(list).map((file) => {
    const filePath = resolvePath(file, task);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`outlook.${actionName}: attachment not found: ${filePath}`);
    }
    const data = fs.readFileSync(filePath);
    if (data.length > MAX_INLINE_ATTACHMENT) {
      throw new Error(`outlook.${actionName}: ${path.basename(filePath)} is over 3 MB; share it from OneDrive and send the link instead`);
    }
    return {
      '@odata.type': '#microsoft.graph.fileAttachment',
      name: path.basename(filePath),
      contentType: MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      contentBytes: data.toString('base64'),
    };
  });
}

// The Graph message for send/draft, from the plain params.
function messageBody(params, task, actionName) {
  const html = params?.html ? String(params.html) : null;
  return {
    ...(params?.subject !== undefined ? { subject: String(params.subject ?? '') } : {}),
    body: { contentType: html ? 'HTML' : 'Text', content: html ?? String(params?.text ?? '') },
    toRecipients: recipients(params?.to),
    ...(params?.cc ? { ccRecipients: recipients(params.cc) } : {}),
    ...(params?.bcc ? { bccRecipients: recipients(params.bcc) } : {}),
    ...(params?.replyTo ? { replyTo: recipients(params.replyTo) } : {}),
    ...(params?.importance && params.importance !== 'normal' ? { importance: params.importance } : {}),
    attachments: attachmentsOf(params?.attachments, task, actionName),
  };
}

function summarize(m) {
  return {
    id: m.id,
    conversationId: m.conversationId,
    from: addressOf(m.from),
    to: (m.toRecipients ?? []).map(addressOf).join(', '),
    cc: (m.ccRecipients ?? []).map(addressOf).join(', '),
    subject: m.subject ?? '',
    date: m.receivedDateTime ?? null,
    snippet: m.bodyPreview ?? '',
    unread: m.isRead === false,
    hasAttachments: Boolean(m.hasAttachments),
    categories: m.categories ?? [],
    flagged: m.flag?.flagStatus === 'flagged',
    link: m.webLink ?? null,
  };
}

// Folder display names → ids (well-known names pass through).
async function folderIdOf(value, accessToken, actionName) {
  const text = String(value).trim();
  if (WELL_KNOWN_FOLDERS.includes(text.toLowerCase().replace(/\s+/g, ''))) return text.toLowerCase().replace(/\s+/g, '');
  if (text.length > 60 && !/\s/.test(text)) return text; // looks like an id
  const folders = await listAllFolders(accessToken);
  const found = folders.find((f) => f.displayName.toLowerCase() === text.toLowerCase());
  if (!found) {
    throw new Error(`outlook.${actionName}: no mail folder named "${text}" (folders: ${folders.map((f) => f.displayName).join(', ')})`);
  }
  return found.id;
}

// Top-level folders and their children, one level down.
async function listAllFolders(accessToken) {
  const top = (await graphJson('/me/mailFolders?$top=100&includeHiddenFolders=false', accessToken)).value;
  const children = await Promise.all(
    top.filter((f) => f.childFolderCount > 0).map(async (f) => (await graphJson(`/me/mailFolders/${f.id}/childFolders?$top=100`, accessToken)).value)
  );
  return [...top, ...children.flat()];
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
  description: 'Microsoft OAuth2 access token with Mail.ReadWrite and Mail.Send, e.g. {{ microsoftToken.access_token }}.',
  required: true,
};

const MESSAGE_ID_PARAM = {
  name: 'messageId',
  type: 'string',
  label: 'Message ID',
  description: 'The id of a message from searchMessages or getMessage, or its Outlook web link.',
  required: true,
};

const COMPOSE_PARAMS = [
  { name: 'cc', type: 'string', label: 'Cc', description: 'Comma-separated addresses.' },
  { name: 'bcc', type: 'string', label: 'Bcc', description: 'Comma-separated addresses.' },
  { name: 'text', type: 'string', component: 'textarea', label: 'Text', description: 'Plain text body. Ignored when HTML is set.' },
  { name: 'html', type: 'html', label: 'HTML', description: 'HTML body.' },
  {
    name: 'attachments', file: 'read',
    type: 'variable',
    component: 'textarea',
    label: 'Attachments',
    description: 'File paths (up to 3 MB each), comma-separated or a list. Relative paths start at the workflow file.',
  },
  { name: 'importance', type: 'string', label: 'Importance', enum: ['normal', 'high', 'low'], default: 'normal' },
];

export default {
  group: 'outlook',
  name: 'Outlook',
  description: 'Sends, drafts, replies to, searches, reads, files, flags and trashes Outlook email, and saves attachments.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async sendEmail(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'sendEmail');
      requireParam(params, 'to', 'sendEmail');
      requireParam(params, 'subject', 'sendEmail');
      const message = messageBody(params, task, 'sendEmail');
      // sendMail answers 202 with no body; nothing to return but what was sent.
      await graphJson('/me/sendMail', accessToken, { method: 'POST', body: JSON.stringify({ message, saveToSentItems: true }) });
      return { sent: true, to: message.toRecipients.map(addressOf).join(', '), subject: message.subject };
    },

    async createDraft(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'createDraft');
      const draft = await graphJson('/me/messages', accessToken, {
        method: 'POST',
        body: JSON.stringify(messageBody({ subject: '', ...params }, task, 'createDraft')),
      });
      return summarize(draft);
    },

    // Builds the reply as a draft (so it quotes the original and keeps the
    // thread), puts the text above the quote, adds attachments, and sends it.
    async replyToMessage(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'replyToMessage');
      const original = messagePath(requireParam(params, 'messageId', 'replyToMessage'));
      const attachments = attachmentsOf(params?.attachments, task, 'replyToMessage');
      const draft = await graphJson(`${original}/${isTrue(params?.replyAll) ? 'createReplyAll' : 'createReply'}`, accessToken, { method: 'POST' });

      const own = params?.html ? String(params.html) : String(params?.text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>');
      const quoted = draft.body?.contentType === 'html' ? draft.body.content : `<pre>${draft.body?.content ?? ''}</pre>`;
      await graphJson(`/me/messages/${encodeURIComponent(draft.id)}`, accessToken, {
        method: 'PATCH',
        body: JSON.stringify({
          body: { contentType: 'HTML', content: `<div>${own}</div><br>${quoted}` },
          ...(params?.cc ? { ccRecipients: [...(draft.ccRecipients ?? []), ...recipients(params.cc)] } : {}),
          ...(params?.bcc ? { bccRecipients: recipients(params.bcc) } : {}),
        }),
      });
      for (const attachment of attachments) {
        await graphJson(`/me/messages/${encodeURIComponent(draft.id)}/attachments`, accessToken, { method: 'POST', body: JSON.stringify(attachment) });
      }
      await graphJson(`/me/messages/${encodeURIComponent(draft.id)}/send`, accessToken, { method: 'POST' });
      return { sent: true, to: (draft.toRecipients ?? []).map(addressOf).join(', '), subject: draft.subject, conversationId: draft.conversationId };
    },

    // Free text uses Outlook search (KQL: from:ana subject:invoice), which
    // sorts by relevance; filters alone are sorted newest first.
    async searchMessages(params) {
      const accessToken = requireParam(params, 'accessToken', 'searchMessages');
      const max = Math.min(Math.max(Number(params?.maxResults) || 20, 1), 1000);
      const base = params?.folder && params.folder !== 'all'
        ? `/me/mailFolders/${encodeURIComponent(await folderIdOf(params.folder, accessToken, 'searchMessages'))}/messages`
        : '/me/messages';

      const query = new URLSearchParams({ $select: MESSAGE_FIELDS, $top: String(Math.min(max, 100)) });
      if (params?.query) {
        query.set('$search', `"${String(params.query).replace(/[\\"]/g, '\\$&')}"`);
      } else {
        // Graph wants the $orderby property first in $filter.
        const after = params?.after ? new Date(params.after).toISOString() : '1900-01-01T00:00:00Z';
        const filters = [`receivedDateTime ge ${after}`];
        if (params?.before) filters.push(`receivedDateTime lt ${new Date(params.before).toISOString()}`);
        if (isTrue(params?.unreadOnly)) filters.push('isRead eq false');
        if (params?.from) filters.push(`from/emailAddress/address eq '${String(params.from).replace(/'/g, "''")}'`);
        if (isTrue(params?.withAttachments)) filters.push('hasAttachments eq true');
        query.set('$filter', filters.join(' and '));
        query.set('$orderby', 'receivedDateTime desc');
      }

      const messages = [];
      let url = `${base}?${query}`;
      while (url && messages.length < max) {
        const page = await graphJson(url, accessToken);
        messages.push(...page.value);
        url = page['@odata.nextLink'];
      }
      return messages.slice(0, max).map(summarize);
    },

    async getMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'getMessage');
      const url = `${messagePath(requireParam(params, 'messageId', 'getMessage'))}?$select=${MESSAGE_FIELDS},body`;
      // Graph converts the body to text when asked, so fetch both forms.
      const [html, text, attachments] = await Promise.all([
        graphJson(url, accessToken),
        graphJson(url, accessToken, { headers: { Prefer: 'outlook.body-content-type="text"' } }),
        graphJson(`${messagePath(params.messageId)}/attachments?$select=id,name,contentType,size,isInline`, accessToken),
      ]);
      return {
        ...summarize(html),
        text: text.body?.content ?? '',
        html: html.body?.contentType === 'html' ? html.body.content : '',
        attachments: attachments.value.map((a) => ({ id: a.id, name: a.name, mimeType: a.contentType, size: a.size, inline: Boolean(a.isInline) })),
      };
    },

    async saveAttachments(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'saveAttachments');
      const id = requireParam(params, 'messageId', 'saveAttachments');
      const folder = resolvePath(requireParam(params, 'folder', 'saveAttachments'), task);
      const nameFilter = String(params?.nameContains ?? '').toLowerCase();
      const { value } = await graphJson(`${messagePath(id)}/attachments`, accessToken);

      fs.mkdirSync(folder, { recursive: true });
      const taken = new Set();
      const saved = [];
      for (const attachment of value) {
        // Only files: item attachments (attached emails) and links have no bytes.
        if (attachment['@odata.type'] !== '#microsoft.graph.fileAttachment' || attachment.isInline) continue;
        if (nameFilter && !attachment.name.toLowerCase().includes(nameFilter)) continue;
        const filePath = path.join(folder, uniqueName(folder, attachment.name, taken));
        await fs.promises.writeFile(filePath, Buffer.from(attachment.contentBytes, 'base64'));
        saved.push({ name: attachment.name, path: filePath, size: attachment.size, mimeType: attachment.contentType });
      }
      return saved;
    },

    async moveMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'moveMessage');
      const id = requireParam(params, 'messageId', 'moveMessage');
      const destinationId = await folderIdOf(requireParam(params, 'folder', 'moveMessage'), accessToken, 'moveMessage');
      // Moving gives the message a new id.
      const moved = await graphJson(`${messagePath(id)}/move`, accessToken, { method: 'POST', body: JSON.stringify({ destinationId }) });
      return summarize(moved);
    },

    async setCategories(params) {
      const accessToken = requireParam(params, 'accessToken', 'setCategories');
      const id = requireParam(params, 'messageId', 'setCategories');
      const add = parseList(params?.add);
      const remove = parseList(params?.remove).map((c) => c.toLowerCase());
      const current = (await graphJson(`${messagePath(id)}?$select=categories`, accessToken)).categories ?? [];
      const categories = [...new Set([...current.filter((c) => !remove.includes(c.toLowerCase())), ...add])];
      const flag = params?.flag === 'yes' ? { flag: { flagStatus: 'flagged' } } : params?.flag === 'no' ? { flag: { flagStatus: 'notFlagged' } } : {};
      const updated = await graphJson(messagePath(id), accessToken, { method: 'PATCH', body: JSON.stringify({ categories, ...flag }) });
      return summarize(updated);
    },

    async markAsRead(params) {
      const accessToken = requireParam(params, 'accessToken', 'markAsRead');
      const id = requireParam(params, 'messageId', 'markAsRead');
      return summarize(await graphJson(messagePath(id), accessToken, { method: 'PATCH', body: JSON.stringify({ isRead: true }) }));
    },

    async markAsUnread(params) {
      const accessToken = requireParam(params, 'accessToken', 'markAsUnread');
      const id = requireParam(params, 'messageId', 'markAsUnread');
      return summarize(await graphJson(messagePath(id), accessToken, { method: 'PATCH', body: JSON.stringify({ isRead: false }) }));
    },

    // To Deleted Items, where Outlook keeps it until the folder is emptied.
    async trashMessage(params) {
      const accessToken = requireParam(params, 'accessToken', 'trashMessage');
      const id = requireParam(params, 'messageId', 'trashMessage');
      const moved = await graphJson(`${messagePath(id)}/move`, accessToken, { method: 'POST', body: JSON.stringify({ destinationId: 'deleteditems' }) });
      return { trashed: true, id: moved.id, subject: moved.subject ?? '' };
    },

    async listFolders(params) {
      const accessToken = requireParam(params, 'accessToken', 'listFolders');
      return (await listAllFolders(accessToken)).map((f) => ({
        id: f.id,
        name: f.displayName,
        parentId: f.parentFolderId,
        unread: f.unreadItemCount,
        total: f.totalItemCount,
      }));
    },

    async getProfile(params) {
      const accessToken = requireParam(params, 'accessToken', 'getProfile');
      const me = await graphJson('/me?$select=id,displayName,mail,userPrincipalName', accessToken);
      return { id: me.id, name: me.displayName, email: me.mail ?? me.userPrincipalName };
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
      { name: 'replyAll', type: 'boolean', label: 'Reply all', default: false },
      ...COMPOSE_PARAMS.filter((p) => p.name !== 'importance'),
    ],
    searchMessages: [
      ACCESS_TOKEN_PARAM,
      { name: 'query', type: 'string', label: 'Search', description: 'Outlook search, e.g. "invoice", "from:ana subject:report". Overrides the filters below and sorts by relevance.' },
      { name: 'folder', type: 'string', label: 'Folder', description: 'inbox, archive, sentitems... or a folder name. Empty = all folders.' },
      { name: 'unreadOnly', type: 'boolean', label: 'Unread only', default: false },
      { name: 'from', type: 'string', label: 'From', description: 'Exact sender address.' },
      { name: 'withAttachments', type: 'boolean', label: 'With attachments', default: false },
      { name: 'after', type: 'date', component: 'datetime', label: 'Received after' },
      { name: 'before', type: 'date', component: 'datetime', label: 'Received before' },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 20, min: 1, max: 1000 },
    ],
    getMessage: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    saveAttachments: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'folder', file: 'write', type: 'string', label: 'Folder', description: 'Where to save them. Relative paths start at the workflow file. Existing files are never overwritten.', required: true },
      { name: 'nameContains', type: 'string', label: 'Name contains', description: 'Only attachments whose name contains this, e.g. ".pdf".' },
    ],
    moveMessage: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'folder', type: 'string', label: 'To folder', description: 'inbox, archive, junkemail... or a folder name.', required: true },
    ],
    setCategories: [
      ACCESS_TOKEN_PARAM,
      MESSAGE_ID_PARAM,
      { name: 'add', type: 'string', label: 'Add categories', description: 'Comma-separated, e.g. "Invoices, Red category".' },
      { name: 'remove', type: 'string', label: 'Remove categories', description: 'Comma-separated.' },
      { name: 'flag', type: 'string', label: 'Flag', enum: ['unchanged', 'yes', 'no'], default: 'unchanged' },
    ],
    markAsRead: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    markAsUnread: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    trashMessage: [ACCESS_TOKEN_PARAM, MESSAGE_ID_PARAM],
    listFolders: [ACCESS_TOKEN_PARAM],
    getProfile: [ACCESS_TOKEN_PARAM],
  },

  returns: {
    sendEmail: 'object',
    createDraft: 'object',
    replyToMessage: 'object',
    searchMessages: 'array',
    getMessage: 'object',
    saveAttachments: 'array',
    moveMessage: 'object',
    setCategories: 'object',
    markAsRead: 'object',
    markAsUnread: 'object',
    trashMessage: 'object',
    listFolders: 'array',
    getProfile: 'object',
  },

  docs: {
    sendEmail: {
      description: 'Sends an email with text or HTML, cc/bcc and attachments. It is saved in Sent Items.',
      example:
        "- group: outlook\n  name: sendEmail\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    to: ana@example.com\n    subject: Weekly report\n    text: The report is attached.\n    attachments: ./report.pdf\n  destination: sent",
    },
    createDraft: {
      description: 'Saves an email in Drafts without sending it. Returns its id and link.',
      example:
        "- group: outlook\n  name: createDraft\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    to: ana@example.com\n    subject: Proposal\n    html: '<p>Hi Ana,</p>'\n  destination: draft",
    },
    replyToMessage: {
      description: 'Replies (or replies all) to a message in its thread, above the quoted original, with optional attachments.',
      example:
        "- group: outlook\n  name: replyToMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    text: Thanks, received.",
    },
    searchMessages: {
      description: 'Finds messages by Outlook search text or by folder/unread/sender/date filters. Returns id, from, to, subject, date, snippet, unread and link.',
      example:
        "- group: outlook\n  name: searchMessages\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    folder: inbox\n    unreadOnly: true\n    maxResults: 20\n  destination: emails",
    },
    getMessage: {
      description: 'Returns one message with its text and HTML body and a list of its attachments.',
      example:
        "- group: outlook\n  name: getMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n  destination: email",
    },
    saveAttachments: {
      description: "Saves a message's file attachments into a folder, never overwriting. Returns name, path and size of each.",
      example:
        "- group: outlook\n  name: saveAttachments\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    folder: ./attachments\n    nameContains: .pdf\n  destination: saved",
    },
    moveMessage: {
      description: 'Moves a message to another folder (archive, a folder by name...). Returns it with its new id.',
      example:
        "- group: outlook\n  name: moveMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    folder: archive",
    },
    setCategories: {
      description: 'Adds or removes categories on a message, and flags or unflags it.',
      example:
        "- group: outlook\n  name: setCategories\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'\n    add: Invoices\n    flag: 'yes'",
    },
    markAsRead: {
      description: 'Marks a message as read.',
      example:
        "- group: outlook\n  name: markAsRead\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    markAsUnread: {
      description: 'Marks a message as unread.',
      example:
        "- group: outlook\n  name: markAsUnread\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    trashMessage: {
      description: 'Moves a message to Deleted Items.',
      example:
        "- group: outlook\n  name: trashMessage\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    messageId: '{{ emails.first.id }}'",
    },
    listFolders: {
      description: 'Lists mail folders (and their subfolders) with id, name, unread and total counts.',
      example:
        "- group: outlook\n  name: listFolders\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n  destination: folders",
    },
    getProfile: {
      description: 'Returns the signed-in account: id, name and email.',
      example:
        "- group: outlook\n  name: getProfile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n  destination: me",
    },
  },
};
