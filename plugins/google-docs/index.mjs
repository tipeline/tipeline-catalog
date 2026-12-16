/**
 * Google Docs plugin — create documents from Markdown, HTML or text, fill in
 * templates, read and export documents, and edit them in place (append,
 * find and replace, images), via the Docs API v1 and Drive API v3.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/google-docs. No npm dependencies — everything runs
 * on Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) first with the
 * https://www.googleapis.com/auth/documents and
 * https://www.googleapis.com/auth/drive scopes, then pass its access_token
 * into these actions as `accessToken`. Drive is needed to create, copy and
 * export documents, and to open ones this app didn't create.
 *
 * Documents: every `documentId`/`templateId` param also takes the
 * document's URL (https://docs.google.com/document/d/<id>/edit), so people
 * can paste what's in their address bar.
 *
 * Content: createDocument and replaceContent take Markdown (headings, lists,
 * bold, links, tables), HTML or plain text, which Google converts into a
 * native Doc. appendText adds plain text at the end without touching what's
 * there. fillTemplate copies a document and replaces {{ placeholders }} in
 * the copy.
 *
 * Usage in a task YAML: see plugins/google-docs/examples/google-docs-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const DOCS_URL = 'https://docs.googleapis.com/v1/documents';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';

const CONTENT_TYPES = {
  markdown: 'text/markdown',
  html: 'text/html',
  text: 'text/plain',
};

const EXPORT_FORMATS = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  markdown: 'text/markdown',
  html: 'text/html',
  text: 'text/plain',
  epub: 'application/epub+zip',
  rtf: 'application/rtf',
};

const EXTENSIONS = { markdown: 'md', text: 'txt' };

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
    throw new Error(`googledocs.${actionName}: "${name}" param is required`);
  }
  return value;
}

function isTrue(value) {
  return value === true || value === 'true';
}

// values/requests are structural — a literal JSON object typed in the
// builder's textarea arrives as a string and needs parsing; a value resolved
// from a {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `googledocs.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Accepts a bare document ID or any docs.google.com/document/d/<id>/... URL.
function documentIdOf(value) {
  const match = /\/document\/d\/([\w-]+)/.exec(String(value));
  return match ? match[1] : String(value).trim();
}

function folderIdOf(value) {
  const match = /\/folders\/([\w-]+)/.exec(String(value)) ?? /[?&]id=([\w-]+)/.exec(String(value));
  return match ? match[1] : String(value).trim();
}

function documentUrl(documentId) {
  return `https://docs.google.com/document/d/${documentId}/edit`;
}

async function googleFetch(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(typeof init.body === 'string' && !init.headers?.['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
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
    const api = url.startsWith(DOCS_URL) ? 'Google Docs' : 'Google Drive';
    throw new Error(`${api} API error: ${response.status} ${response.statusText} - ${message}`);
  }

  return response;
}

async function batchUpdate(documentId, requests, accessToken) {
  const response = await googleFetch(`${DOCS_URL}/${documentId}:batchUpdate`, accessToken, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });
  return await response.json();
}

// Single multipart/related request: metadata + content together, so a failed
// upload never leaves an empty document behind.
function multipartBody(metadata, content, contentType) {
  const boundary = `tipeline-${crypto.randomUUID()}`;
  const body =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${contentType}; charset=UTF-8\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--`;
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

function formatOf(params, actionName) {
  const format = params?.format || 'markdown';
  if (!CONTENT_TYPES[format]) {
    throw new Error(`googledocs.${actionName}: "format" must be one of ${Object.keys(CONTENT_TYPES).join(', ')}`);
  }
  return format;
}

async function exportAs(documentId, format, accessToken) {
  const response = await googleFetch(
    `${DRIVE_FILES_URL}/${documentId}/export?mimeType=${encodeURIComponent(EXPORT_FORMATS[format])}`,
    accessToken
  );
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

// The index just before the body's final newline: where "the end" is for
// inserts. Every Docs body ends with a newline that can't be written past.
function endIndexOf(document) {
  const content = document.body?.content ?? [];
  return Math.max(1, (content.at(-1)?.endIndex ?? 2) - 1);
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'OAuth2 access token with the documents and drive scopes, e.g. {{ googleToken.access_token }}.',
  required: true,
};

const DOCUMENT_PARAM = {
  name: 'documentId',
  type: 'string',
  label: 'Document',
  description: "The document's URL or ID (the part after /d/ in its URL).",
  required: true,
};

const FORMAT_PARAM = {
  name: 'format',
  type: 'string',
  label: 'Format',
  description: 'How Content is written. markdown (default): headings, lists, bold, links, tables. html. text: plain text.',
  enum: ['markdown', 'html', 'text'],
  default: 'markdown',
};

export default {
  group: 'googledocs',
  name: 'Google Docs',
  description:
    'Creates Google Docs from Markdown or HTML, fills in templates, reads, exports and edits documents.',
  author: 'Tipeline',
  version: '1.0.2',
  image: 'image.png',

  actions: {
    async createDocument(params) {
      const accessToken = requireParam(params, 'accessToken', 'createDocument');
      const title = requireParam(params, 'title', 'createDocument');
      const format = formatOf(params, 'createDocument');
      const metadata = {
        name: title,
        mimeType: GOOGLE_DOC_MIME,
        ...(params?.folderId ? { parents: [folderIdOf(params.folderId)] } : {}),
      };
      const { body, contentType } = multipartBody(metadata, params?.content ?? '', CONTENT_TYPES[format]);

      const response = await googleFetch(
        `${DRIVE_UPLOAD_URL}?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink`,
        accessToken,
        { method: 'POST', headers: { 'Content-Type': contentType }, body }
      );
      const file = await response.json();
      return { id: file.id, title: file.name, url: file.webViewLink ?? documentUrl(file.id) };
    },

    async getDocument(params) {
      const accessToken = requireParam(params, 'accessToken', 'getDocument');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'getDocument'));
      const format = params?.format || 'text';

      if (format === 'json') {
        const response = await googleFetch(`${DOCS_URL}/${documentId}`, accessToken);
        return await response.json();
      }
      if (!['text', 'markdown', 'html'].includes(format)) {
        throw new Error('googledocs.getDocument: "format" must be text, markdown, html or json');
      }
      const [meta, content] = await Promise.all([
        googleFetch(`${DRIVE_FILES_URL}/${documentId}?supportsAllDrives=true&fields=name,modifiedTime`, accessToken).then((r) => r.json()),
        exportAs(documentId, format, accessToken).then((r) => r.text()),
      ]);
      // Drive's text export starts with a byte order mark.
      const clean = content.replace(/^﻿/, '');
      return {
        id: documentId,
        title: meta.name,
        url: documentUrl(documentId),
        modifiedTime: meta.modifiedTime,
        content: clean,
        wordCount: (clean.replace(/<[^>]*>/g, ' ').match(/\S+/g) ?? []).length,
      };
    },

    async replaceContent(params) {
      const accessToken = requireParam(params, 'accessToken', 'replaceContent');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'replaceContent'));
      const format = formatOf(params, 'replaceContent');

      await googleFetch(`${DRIVE_UPLOAD_URL}/${documentId}?uploadType=media&supportsAllDrives=true`, accessToken, {
        method: 'PATCH',
        headers: { 'Content-Type': `${CONTENT_TYPES[format]}; charset=UTF-8` },
        body: params?.content ?? '',
      });
      return { id: documentId, url: documentUrl(documentId), replaced: true };
    },

    async appendText(params) {
      const accessToken = requireParam(params, 'accessToken', 'appendText');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'appendText'));
      const text = String(requireParam(params, 'text', 'appendText'));
      const atStart = params?.position === 'start';
      const style = params?.style || 'NORMAL_TEXT';

      const document = await (await googleFetch(`${DOCS_URL}/${documentId}?fields=body.content(endIndex)`, accessToken)).json();
      const index = atStart ? 1 : endIndexOf(document);
      const empty = index === 1 && !atStart;
      // A new paragraph of its own: a newline before (at the end) or after
      // (at the start) keeps it from running into the existing text. An
      // empty document's only paragraph is simply filled.
      const inserted = empty ? text : atStart ? `${text}\n` : `\n${text}`;
      const start = atStart || empty ? index : index + 1;
      const requests = [{ insertText: { location: { index }, text: inserted } }];
      if (style !== 'NORMAL_TEXT') {
        requests.push({
          updateParagraphStyle: {
            range: { startIndex: start, endIndex: start + text.length },
            paragraphStyle: { namedStyleType: style },
            fields: 'namedStyleType',
          },
        });
      }
      await batchUpdate(documentId, requests, accessToken);
      return { id: documentId, url: documentUrl(documentId), inserted: text.length };
    },

    async replaceText(params) {
      const accessToken = requireParam(params, 'accessToken', 'replaceText');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'replaceText'));
      const find = requireParam(params, 'find', 'replaceText');

      const result = await batchUpdate(
        documentId,
        [
          {
            replaceAllText: {
              containsText: { text: String(find), matchCase: params?.matchCase !== false && params?.matchCase !== 'false' },
              replaceText: String(params?.replace ?? ''),
            },
          },
        ],
        accessToken
      );
      return { id: documentId, replaced: result.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0 };
    },

    // Copies the template, then replaces each {{ key }} in the copy with its
    // value — the template itself is never changed.
    async fillTemplate(params) {
      const accessToken = requireParam(params, 'accessToken', 'fillTemplate');
      const templateId = documentIdOf(requireParam(params, 'templateId', 'fillTemplate'));
      const values = parseJsonParam(requireParam(params, 'values', 'fillTemplate'), 'values', 'fillTemplate');
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw new Error('googledocs.fillTemplate: "values" must be an object, e.g. { "customer": "Ana" }');
      }

      const copy = await (
        await googleFetch(
          `${DRIVE_FILES_URL}/${templateId}/copy?supportsAllDrives=true&fields=id,name,webViewLink`,
          accessToken,
          {
            method: 'POST',
            body: JSON.stringify({
              ...(params?.title ? { name: params.title } : {}),
              ...(params?.folderId ? { parents: [folderIdOf(params.folderId)] } : {}),
            }),
          }
        )
      ).json();

      // Spaces inside the braces are optional: {{name}} and {{ name }} both match.
      const requests = Object.entries(values).flatMap(([key, value]) => {
        const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
        return [`{{${key}}}`, `{{ ${key} }}`].map((placeholder) => ({
          replaceAllText: { containsText: { text: placeholder, matchCase: true }, replaceText: text },
        }));
      });
      const result = requests.length ? await batchUpdate(copy.id, requests, accessToken) : { replies: [] };

      const replacements = {};
      Object.keys(values).forEach((key, i) => {
        replacements[key] =
          (result.replies?.[i * 2]?.replaceAllText?.occurrencesChanged ?? 0) +
          (result.replies?.[i * 2 + 1]?.replaceAllText?.occurrencesChanged ?? 0);
      });
      const missing = Object.entries(replacements)
        .filter(([, n]) => n === 0)
        .map(([key]) => key);
      return { id: copy.id, title: copy.name, url: copy.webViewLink ?? documentUrl(copy.id), replacements, missing };
    },

    async insertImage(params) {
      const accessToken = requireParam(params, 'accessToken', 'insertImage');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'insertImage'));
      const imageUrl = requireParam(params, 'imageUrl', 'insertImage');
      if (!/^https:\/\//.test(imageUrl)) {
        throw new Error('googledocs.insertImage: "imageUrl" must be a public https:// address Google can download');
      }

      const document = await (await googleFetch(`${DOCS_URL}/${documentId}?fields=body.content(endIndex)`, accessToken)).json();
      const index = params?.position === 'start' ? 1 : endIndexOf(document);
      const width = Number(params?.width) || 0;
      await batchUpdate(
        documentId,
        [
          {
            insertInlineImage: {
              location: { index },
              uri: imageUrl,
              ...(width ? { objectSize: { width: { magnitude: width, unit: 'PT' } } } : {}),
            },
          },
        ],
        accessToken
      );
      return { id: documentId, url: documentUrl(documentId), inserted: true };
    },

    async exportDocument(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'exportDocument');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'exportDocument'));
      const format = params?.format || 'pdf';
      if (!EXPORT_FORMATS[format]) {
        throw new Error(`googledocs.exportDocument: "format" must be one of ${Object.keys(EXPORT_FORMATS).join(', ')}`);
      }

      const buffer = Buffer.from(await (await exportAs(documentId, format, accessToken)).arrayBuffer());
      if (!params?.path) {
        return `data:${EXPORT_FORMATS[format]};base64,${buffer.toString('base64')}`;
      }

      let outputPath = resolvePath(params.path, task);
      if (fs.existsSync(outputPath) && fs.lstatSync(outputPath).isDirectory()) {
        const { name } = await (await googleFetch(`${DRIVE_FILES_URL}/${documentId}?supportsAllDrives=true&fields=name`, accessToken)).json();
        outputPath = path.join(outputPath, `${name.replace(/[\\/:*?"<>|]/g, '_')}.${EXTENSIONS[format] ?? format}`);
      }
      ensureFolderFor(outputPath);
      await fs.promises.writeFile(outputPath, buffer);
      return outputPath;
    },

    async batchUpdate(params) {
      const accessToken = requireParam(params, 'accessToken', 'batchUpdate');
      const documentId = documentIdOf(requireParam(params, 'documentId', 'batchUpdate'));
      const requests = parseJsonParam(requireParam(params, 'requests', 'batchUpdate'), 'requests', 'batchUpdate');
      return await batchUpdate(documentId, Array.isArray(requests) ? requests : [requests], accessToken);
    },
  },

  params: {
    createDocument: [
      ACCESS_TOKEN_PARAM,
      { name: 'title', type: 'string', label: 'Title', required: true },
      {
        name: 'content',
        type: 'string',
        component: 'textarea',
        label: 'Content',
        description: 'The document\'s text, in the chosen format. Empty = a blank document.',
      },
      FORMAT_PARAM,
      { name: 'folderId', type: 'string', label: 'Folder', description: 'Drive folder URL or ID. Empty = My Drive.' },
    ],
    getDocument: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      {
        name: 'format',
        type: 'string',
        label: 'Format',
        description: 'text (default), markdown or html give the content as a string; json gives the Docs API document structure.',
        enum: ['text', 'markdown', 'html', 'json'],
        default: 'text',
      },
    ],
    replaceContent: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      {
        name: 'content',
        type: 'string',
        component: 'textarea',
        label: 'Content',
        description: 'Replaces everything in the document. The link and sharing stay the same.',
        required: true,
      },
      FORMAT_PARAM,
    ],
    appendText: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      { name: 'text', type: 'string', component: 'textarea', label: 'Text', description: 'Plain text, added as a new paragraph.', required: true },
      { name: 'position', type: 'string', label: 'Where', enum: ['end', 'start'], default: 'end' },
      {
        name: 'style',
        type: 'string',
        label: 'Style',
        enum: ['NORMAL_TEXT', 'TITLE', 'SUBTITLE', 'HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4'],
        default: 'NORMAL_TEXT',
      },
    ],
    replaceText: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      { name: 'find', type: 'string', label: 'Find', required: true },
      { name: 'replace', type: 'string', label: 'Replace with', description: 'Empty = remove it.' },
      { name: 'matchCase', type: 'boolean', label: 'Match case', default: true },
    ],
    fillTemplate: [
      ACCESS_TOKEN_PARAM,
      {
        name: 'templateId',
        type: 'string',
        label: 'Template',
        description: 'URL or ID of a document with placeholders such as {{ customer }}. It is copied, never changed.',
        required: true,
      },
      {
        name: 'values',
        type: 'variable',
        component: 'textarea',
        label: 'Values',
        description: 'What goes in each placeholder, e.g. { "customer": "Ana", "total": "$1,200" }. Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      { name: 'title', type: 'string', label: 'New document title', description: 'Empty = "Copy of <template>".' },
      { name: 'folderId', type: 'string', label: 'Folder', description: 'Drive folder URL or ID. Empty = next to the template.' },
    ],
    insertImage: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      {
        name: 'imageUrl',
        type: 'string',
        label: 'Image URL',
        description: 'A public https:// PNG, JPEG or GIF under 50 MB. Google downloads it, so local files and private links don\'t work.',
        required: true,
      },
      { name: 'position', type: 'string', label: 'Where', enum: ['end', 'start'], default: 'end' },
      { name: 'width', type: 'number', label: 'Width (pt)', description: 'Empty = the image\'s own size. A page is about 468 pt wide.', min: 1, max: 2000 },
    ],
    exportDocument: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      {
        name: 'format',
        type: 'string',
        label: 'Format',
        enum: ['pdf', 'docx', 'odt', 'markdown', 'html', 'text', 'epub', 'rtf'],
        default: 'pdf',
      },
      {
        name: 'path', file: 'write',
        type: 'string',
        label: 'Save to',
        description:
          'A file path, or a folder to save it in under the document\'s title. Relative paths start at the workflow file. Empty = return it as a data: URI.',
      },
    ],
    batchUpdate: [
      ACCESS_TOKEN_PARAM,
      DOCUMENT_PARAM,
      {
        name: 'requests',
        type: 'variable',
        component: 'textarea',
        label: 'Requests',
        description:
          'Docs API requests, e.g. [{ "insertTable": { "rows": 2, "columns": 3, "endOfSegmentLocation": {} } }]. See https://developers.google.com/docs/api/reference/rest/v1/documents/request.',
        required: true,
      },
    ],
  },

  returns: {
    createDocument: 'object',
    getDocument: 'object',
    replaceContent: 'object',
    appendText: 'object',
    replaceText: 'object',
    fillTemplate: 'object',
    insertImage: 'object',
    exportDocument: 'string',
    batchUpdate: 'object',
  },

  docs: {
    createDocument: {
      description: 'Creates a Google Doc from Markdown, HTML or plain text and returns its id and url.',
      example:
        "- group: googledocs\n  name: createDocument\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    title: 'Weekly report'\n    content: \"# Weekly report\\n\\n- 12 orders\\n- **3** refunds\"\n  destination: doc",
    },
    getDocument: {
      description: "Reads a document's title and content as text, Markdown or HTML, with its word count.",
      example:
        "- group: googledocs\n  name: getDocument\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ document }}'\n    format: markdown\n  destination: doc",
    },
    replaceContent: {
      description: "Replaces a document's whole content. Its link and sharing stay the same.",
      example:
        "- group: googledocs\n  name: replaceContent\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    content: '# Updated'",
    },
    appendText: {
      description: 'Adds a paragraph of text at the end (or start) of a document, optionally as a heading.',
      example:
        "- group: googledocs\n  name: appendText\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    text: 'Added on {{ today }}'",
    },
    replaceText: {
      description: 'Replaces every occurrence of some text in a document and returns how many were replaced.',
      example:
        "- group: googledocs\n  name: replaceText\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    find: 'DRAFT'\n    replace: 'FINAL'\n  destination: changed",
    },
    fillTemplate: {
      description:
        'Copies a template document and fills its {{ placeholders }} with values. Returns the new document, how many times each placeholder was replaced, and the ones not found.',
      example:
        "- group: googledocs\n  name: fillTemplate\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    templateId: '{{ template }}'\n    title: 'Proposal for {{ customer }}'\n    values: '{= proposal =}'\n  destination: doc",
    },
    insertImage: {
      description: 'Inserts an image from a public https:// URL at the end (or start) of a document.',
      example:
        "- group: googledocs\n  name: insertImage\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    imageUrl: 'https://example.com/chart.png'\n    width: 400",
    },
    exportDocument: {
      description: 'Exports a document as PDF, Word, Markdown and more, to a file (returns its path) or as a data: URI.',
      example:
        "- group: googledocs\n  name: exportDocument\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    format: pdf\n    path: './exports'\n  destination: pdfPath",
    },
    batchUpdate: {
      description: 'Sends raw Docs API requests, for edits the other actions don\'t cover (tables, styles, page breaks).',
      example:
        "- group: googledocs\n  name: batchUpdate\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    documentId: '{{ doc.id }}'\n    requests: '[{\"insertPageBreak\": {\"endOfSegmentLocation\": {}}}]'\n  destination: result",
    },
  },
};
