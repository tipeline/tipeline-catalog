/**
 * Google Drive plugin — list, upload, download, organize, share, and trash
 * files and folders via the Drive API v3.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/google-drive. No npm dependencies — everything runs
 * on Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) first, then pass its access_token
 * into these actions as `accessToken`. Scope:
 *   - https://www.googleapis.com/auth/drive — every file in the account.
 *   - https://www.googleapis.com/auth/drive.file — only files this app
 *     created or was given; listFiles won't see anything else.
 *
 * IDs: every `fileId`/`folderId` param also takes the file's or folder's URL
 * (.../file/d/<id>/..., .../folders/<id>, ...?id=<id>), so people can paste
 * what's in their address bar. Shared drives are included everywhere.
 *
 * Usage in a task YAML: see plugins/google-drive/examples/google-drive-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,size,createdTime,modifiedTime,webViewLink,parents,trashed';

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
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
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
};

// Uploading with convert: true turns these into Google's own formats.
const CONVERT_TO = {
  '.doc': 'application/vnd.google-apps.document',
  '.docx': 'application/vnd.google-apps.document',
  '.odt': 'application/vnd.google-apps.document',
  '.txt': 'application/vnd.google-apps.document',
  '.html': 'application/vnd.google-apps.document',
  '.md': 'application/vnd.google-apps.document',
  '.xls': 'application/vnd.google-apps.spreadsheet',
  '.xlsx': 'application/vnd.google-apps.spreadsheet',
  '.ods': 'application/vnd.google-apps.spreadsheet',
  '.csv': 'application/vnd.google-apps.spreadsheet',
  '.tsv': 'application/vnd.google-apps.spreadsheet',
  '.ppt': 'application/vnd.google-apps.presentation',
  '.pptx': 'application/vnd.google-apps.presentation',
};

// Google Docs/Sheets/Slides/Drawings have no file to download; they are
// exported. Each type's first format is its default.
const EXPORT_FORMATS = {
  'application/vnd.google-apps.document': ['pdf', 'docx', 'odt', 'txt', 'html', 'md', 'epub'],
  'application/vnd.google-apps.spreadsheet': ['xlsx', 'pdf', 'csv', 'ods', 'tsv'],
  'application/vnd.google-apps.presentation': ['pdf', 'pptx', 'odp', 'txt'],
  'application/vnd.google-apps.drawing': ['png', 'pdf', 'jpg', 'svg'],
};

const EXPORT_MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  txt: 'text/plain',
  html: 'text/html',
  md: 'text/markdown',
  epub: 'application/epub+zip',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  tsv: 'text/tab-separated-values',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  svg: 'image/svg+xml',
};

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
    throw new Error(`googledrive.${actionName}: "${name}" param is required`);
  }
  return value;
}

function isTrue(value) {
  return value === true || value === 'true';
}

// Accepts a bare ID or a Drive/Docs URL for the file or folder.
function idOf(value) {
  const text = String(value).trim();
  const match =
    /\/(?:file\/d|document\/d|spreadsheets\/d|presentation\/d|drawings\/d|folders)\/([\w-]+)/.exec(text) ??
    /[?&]id=([\w-]+)/.exec(text);
  return match ? match[1] : text;
}

// Drive query strings quote values with single quotes.
function quote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

async function driveFetch(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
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
    throw new Error(`Google Drive API error: ${response.status} ${response.statusText} - ${message}`);
  }

  return response;
}

function fileUrl(fileId, query = {}) {
  const search = new URLSearchParams({ supportsAllDrives: 'true', ...query });
  return `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?${search}`;
}

async function getMetadata(fileId, accessToken, fields = FILE_FIELDS) {
  return await (await driveFetch(fileUrl(fileId, { fields }), accessToken)).json();
}

function simplify(file) {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    folder: file.mimeType === FOLDER_MIME,
    size: file.size === undefined ? null : Number(file.size),
    createdTime: file.createdTime,
    modifiedTime: file.modifiedTime,
    webViewLink: file.webViewLink,
    parents: file.parents ?? [],
    ...(file.trashed ? { trashed: true } : {}),
  };
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'OAuth2 access token with a Drive scope, e.g. {{ googleToken.access_token }}.',
  required: true,
};

const FILE_PARAM = {
  name: 'fileId',
  type: 'string',
  label: 'File',
  description: "The file's URL or ID.",
  required: true,
};

export default {
  group: 'googledrive',
  name: 'Google Drive',
  description: 'Lists, uploads, downloads, moves, copies, shares and trashes Google Drive files and folders.',
  author: 'Tipeline',
  version: '1.0.2',
  image: 'image.png',

  actions: {
    async listFiles(params) {
      const accessToken = requireParam(params, 'accessToken', 'listFiles');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 1000);

      const conditions = [];
      if (params?.folderId) conditions.push(`${quote(idOf(params.folderId))} in parents`);
      if (params?.nameContains) conditions.push(`name contains ${quote(params.nameContains)}`);
      if (params?.type === 'folders') conditions.push(`mimeType = '${FOLDER_MIME}'`);
      if (params?.type === 'files') conditions.push(`mimeType != '${FOLDER_MIME}'`);
      if (!isTrue(params?.includeTrashed)) conditions.push('trashed = false');
      if (params?.query) conditions.push(`(${params.query})`);

      const files = [];
      let pageToken;
      do {
        const search = new URLSearchParams({
          q: conditions.join(' and '),
          fields: `nextPageToken,files(${FILE_FIELDS})`,
          pageSize: String(Math.min(max - files.length, 1000)),
          orderBy: params?.orderBy || 'modifiedTime desc',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          ...(pageToken ? { pageToken } : {}),
        });
        const page = await (await driveFetch(`${DRIVE_FILES_URL}?${search}`, accessToken)).json();
        files.push(...(page.files ?? []).map(simplify));
        pageToken = page.nextPageToken;
      } while (pageToken && files.length < max);

      return files.slice(0, max);
    },

    async getFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'getFile');
      const fileId = idOf(requireParam(params, 'fileId', 'getFile'));
      const file = await getMetadata(
        fileId,
        accessToken,
        `${FILE_FIELDS},description,webContentLink,owners(displayName,emailAddress)`
      );
      return {
        ...simplify(file),
        description: file.description ?? '',
        downloadLink: file.webContentLink,
        owners: (file.owners ?? []).map((o) => ({ name: o.displayName, email: o.emailAddress })),
      };
    },

    // Resumable upload — two requests (start, then send the bytes), but no
    // size limit beyond what fits in memory, unlike the 5 MB multipart form.
    async uploadFile(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'uploadFile');
      const filePath = resolvePath(requireParam(params, 'path', 'uploadFile'), task);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`googledrive.uploadFile: file not found: ${filePath}`);
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const convert = isTrue(params?.convert);
      if (convert && !CONVERT_TO[ext]) {
        throw new Error(`googledrive.uploadFile: ${ext || 'files without an extension'} can't be converted to a Google format`);
      }
      const data = await fs.promises.readFile(filePath);

      const metadata = {
        name: params?.name || (convert ? path.basename(filePath, ext) : path.basename(filePath)),
        ...(params?.folderId ? { parents: [idOf(params.folderId)] } : {}),
        ...(convert ? { mimeType: CONVERT_TO[ext] } : {}),
      };
      const start = await driveFetch(
        `${DRIVE_UPLOAD_URL}?uploadType=resumable&supportsAllDrives=true&fields=${FILE_FIELDS}`,
        accessToken,
        {
          method: 'POST',
          headers: { 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(data.length) },
          body: JSON.stringify(metadata),
        }
      );
      const sessionUrl = start.headers.get('location');
      if (!sessionUrl) throw new Error('Google Drive API error: no upload session URL returned');

      const uploaded = await driveFetch(sessionUrl, accessToken, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: data,
      });
      return simplify(await uploaded.json());
    },

    async downloadFile(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'downloadFile');
      const fileId = idOf(requireParam(params, 'fileId', 'downloadFile'));
      const file = await getMetadata(fileId, accessToken, 'id,name,mimeType');

      let response;
      let filename = file.name;
      let mimeType = file.mimeType;
      if (file.mimeType === FOLDER_MIME) {
        throw new Error('googledrive.downloadFile: that ID is a folder — use listFiles to see what is in it');
      } else if (file.mimeType.startsWith('application/vnd.google-apps.')) {
        const formats = EXPORT_FORMATS[file.mimeType];
        if (!formats) throw new Error(`googledrive.downloadFile: ${file.mimeType} files can't be downloaded`);
        const format = params?.format || formats[0];
        if (!formats.includes(format)) {
          throw new Error(`googledrive.downloadFile: this file exports as ${formats.join(', ')}, not ${format}`);
        }
        mimeType = EXPORT_MIME[format];
        filename = `${file.name}.${format}`;
        response = await driveFetch(
          `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(mimeType)}`,
          accessToken
        );
      } else {
        response = await driveFetch(fileUrl(fileId, { alt: 'media' }), accessToken);
      }
      const buffer = Buffer.from(await response.arrayBuffer());

      if (!params?.path) {
        return `data:${mimeType};base64,${buffer.toString('base64')}`;
      }
      let outputPath = resolvePath(params.path, task);
      if (fs.existsSync(outputPath) && fs.lstatSync(outputPath).isDirectory()) {
        outputPath = path.join(outputPath, filename.replace(/[\\/:*?"<>|]/g, '_'));
      }
      ensureFolderFor(outputPath);
      await fs.promises.writeFile(outputPath, buffer);
      return outputPath;
    },

    async createFolder(params) {
      const accessToken = requireParam(params, 'accessToken', 'createFolder');
      const name = requireParam(params, 'name', 'createFolder');

      const response = await driveFetch(
        `${DRIVE_FILES_URL}?supportsAllDrives=true&fields=${FILE_FIELDS}`,
        accessToken,
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            mimeType: FOLDER_MIME,
            ...(params?.parentId ? { parents: [idOf(params.parentId)] } : {}),
          }),
        }
      );
      return simplify(await response.json());
    },

    async moveFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'moveFile');
      const fileId = idOf(requireParam(params, 'fileId', 'moveFile'));
      const folderId = idOf(requireParam(params, 'folderId', 'moveFile'));

      const { parents = [] } = await getMetadata(fileId, accessToken, 'parents');
      const response = await driveFetch(
        fileUrl(fileId, { addParents: folderId, removeParents: parents.join(','), fields: FILE_FIELDS }),
        accessToken,
        { method: 'PATCH', body: '{}' }
      );
      return simplify(await response.json());
    },

    async copyFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'copyFile');
      const fileId = idOf(requireParam(params, 'fileId', 'copyFile'));

      const response = await driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/copy?supportsAllDrives=true&fields=${FILE_FIELDS}`,
        accessToken,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(params?.name ? { name: params.name } : {}),
            ...(params?.folderId ? { parents: [idOf(params.folderId)] } : {}),
          }),
        }
      );
      return simplify(await response.json());
    },

    async renameFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'renameFile');
      const fileId = idOf(requireParam(params, 'fileId', 'renameFile'));
      const name = requireParam(params, 'name', 'renameFile');

      const response = await driveFetch(fileUrl(fileId, { fields: FILE_FIELDS }), accessToken, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      return simplify(await response.json());
    },

    async deleteFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteFile');
      const fileId = idOf(requireParam(params, 'fileId', 'deleteFile'));

      if (isTrue(params?.permanent)) {
        await driveFetch(fileUrl(fileId), accessToken, { method: 'DELETE' });
        return { id: fileId, deleted: true };
      }
      await driveFetch(fileUrl(fileId, { fields: 'id' }), accessToken, {
        method: 'PATCH',
        body: JSON.stringify({ trashed: true }),
      });
      return { id: fileId, trashed: true };
    },

    async shareFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'shareFile');
      const fileId = idOf(requireParam(params, 'fileId', 'shareFile'));
      const role = params?.role || 'reader';
      const anyone = isTrue(params?.anyoneWithLink);
      const email = params?.email;
      if (!anyone && !email) {
        throw new Error('googledrive.shareFile: "email" is required unless "anyoneWithLink" is on');
      }

      const query = { fields: 'id,type,role,emailAddress' };
      if (!anyone) {
        query.sendNotificationEmail = String(params?.notify !== false && params?.notify !== 'false');
        if (params?.message) query.emailMessage = params.message;
      }
      const response = await driveFetch(
        `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/permissions?${new URLSearchParams({ supportsAllDrives: 'true', ...query })}`,
        accessToken,
        {
          method: 'POST',
          body: JSON.stringify(anyone ? { type: 'anyone', role } : { type: 'user', role, emailAddress: email }),
        }
      );
      const permission = await response.json();
      const { webViewLink } = await getMetadata(fileId, accessToken, 'webViewLink');
      return { permissionId: permission.id, type: permission.type, role: permission.role, email: permission.emailAddress, webViewLink };
    },
  },

  params: {
    listFiles: [
      ACCESS_TOKEN_PARAM,
      {
        name: 'folderId',
        type: 'string',
        label: 'Folder',
        description: "A folder's URL or ID: only what is directly in it. Empty = anywhere in Drive.",
      },
      { name: 'nameContains', type: 'string', label: 'Name contains' },
      { name: 'type', type: 'string', label: 'Type', enum: ['all', 'files', 'folders'], default: 'all' },
      {
        name: 'query',
        type: 'string',
        label: 'Query',
        description:
          "Extra Drive search terms, e.g. \"modifiedTime > '2026-10-01T00:00:00'\" or \"mimeType = 'application/pdf'\". See https://developers.google.com/drive/api/guides/search-files.",
      },
      {
        name: 'orderBy',
        type: 'string',
        label: 'Order',
        enum: ['modifiedTime desc', 'modifiedTime', 'name', 'name desc', 'createdTime desc', 'createdTime'],
        default: 'modifiedTime desc',
      },
      { name: 'maxResults', type: 'number', label: 'Max files', default: 100, min: 1, max: 1000 },
      { name: 'includeTrashed', type: 'boolean', label: 'Include trash', default: false },
    ],
    getFile: [ACCESS_TOKEN_PARAM, FILE_PARAM],
    uploadFile: [
      ACCESS_TOKEN_PARAM,
      {
        name: 'path', file: 'read',
        type: 'string',
        label: 'Local file',
        description: 'Path of the file to upload. Relative paths start at the workflow file.',
        required: true,
      },
      { name: 'folderId', type: 'string', label: 'Folder', description: "Folder URL or ID. Empty = My Drive." },
      { name: 'name', type: 'string', label: 'Name in Drive', description: "Empty = the local file's name." },
      {
        name: 'convert',
        type: 'boolean',
        label: 'Convert to Google format',
        description: 'Turn Word/text/HTML into a Google Doc, Excel/CSV into a Sheet, PowerPoint into Slides.',
        default: false,
      },
    ],
    downloadFile: [
      ACCESS_TOKEN_PARAM,
      FILE_PARAM,
      {
        name: 'path', file: 'write',
        type: 'string',
        label: 'Save to',
        description:
          "A file path, or a folder to save it in under its Drive name. Relative paths start at the workflow file. Empty = return it as a data: URI.",
      },
      {
        name: 'format',
        type: 'string',
        label: 'Export format',
        description:
          'Only for Google Docs/Sheets/Slides/Drawings. Docs: pdf (default), docx, odt, txt, html, md, epub. Sheets: xlsx (default), pdf, csv (first tab), ods, tsv. Slides: pdf (default), pptx, odp, txt. Drawings: png (default), pdf, jpg, svg.',
      },
    ],
    createFolder: [
      ACCESS_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', required: true },
      { name: 'parentId', type: 'string', label: 'Inside folder', description: 'Folder URL or ID. Empty = My Drive.' },
    ],
    moveFile: [
      ACCESS_TOKEN_PARAM,
      FILE_PARAM,
      { name: 'folderId', type: 'string', label: 'To folder', description: 'Folder URL or ID.', required: true },
    ],
    copyFile: [
      ACCESS_TOKEN_PARAM,
      FILE_PARAM,
      { name: 'name', type: 'string', label: 'Name', description: 'Empty = "Copy of <name>".' },
      { name: 'folderId', type: 'string', label: 'To folder', description: 'Folder URL or ID. Empty = same folder.' },
    ],
    renameFile: [ACCESS_TOKEN_PARAM, FILE_PARAM, { name: 'name', type: 'string', label: 'New name', required: true }],
    deleteFile: [
      ACCESS_TOKEN_PARAM,
      FILE_PARAM,
      {
        name: 'permanent',
        type: 'boolean',
        label: 'Delete permanently',
        description: 'Off (default): move to the trash, where it can be restored for 30 days. On: delete now, for good.',
        default: false,
      },
    ],
    shareFile: [
      ACCESS_TOKEN_PARAM,
      FILE_PARAM,
      { name: 'email', type: 'string', label: 'Email', description: 'Who to share with.' },
      { name: 'role', type: 'string', label: 'Access', enum: ['reader', 'commenter', 'writer'], default: 'reader' },
      {
        name: 'anyoneWithLink',
        type: 'boolean',
        label: 'Anyone with the link',
        description: 'Instead of one person, let anyone with the link open it.',
        default: false,
      },
      { name: 'notify', type: 'boolean', label: 'Send email', description: 'Email the person a link.', default: true },
      { name: 'message', type: 'string', label: 'Message', description: 'Added to the email.' },
    ],
  },

  returns: {
    listFiles: 'array',
    getFile: 'object',
    uploadFile: 'object',
    downloadFile: 'string',
    createFolder: 'object',
    moveFile: 'object',
    copyFile: 'object',
    renameFile: 'object',
    deleteFile: 'object',
    shareFile: 'object',
  },

  docs: {
    listFiles: {
      description:
        'Lists files and folders, newest first: in one folder, by name, or with a Drive search query. Returns id, name, mimeType, folder, size, times and webViewLink.',
      example:
        "- group: googledrive\n  name: listFiles\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    folderId: '{{ folder }}'\n    type: files\n  destination: files",
    },
    getFile: {
      description: "Returns one file's details, including owners and a download link.",
      example:
        "- group: googledrive\n  name: getFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ files.first.id }}'\n  destination: file",
    },
    uploadFile: {
      description: 'Uploads a local file, optionally into a folder and converted to a Google Doc, Sheet or Slides.',
      example:
        "- group: googledrive\n  name: uploadFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    path: './report.pdf'\n    folderId: '{{ folder }}'\n  destination: uploaded",
    },
    downloadFile: {
      description:
        'Downloads a file to disk (returns its path), or as a data: URI. Google Docs, Sheets and Slides are exported, as PDF/XLSX by default.',
      example:
        "- group: googledrive\n  name: downloadFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ files.first.id }}'\n    path: './downloads'\n  destination: savedPath",
    },
    createFolder: {
      description: 'Creates a folder, optionally inside another one.',
      example:
        "- group: googledrive\n  name: createFolder\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    name: 'Invoices 2026'\n  destination: folder",
    },
    moveFile: {
      description: 'Moves a file or folder into another folder.',
      example:
        "- group: googledrive\n  name: moveFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ uploaded.id }}'\n    folderId: '{{ folder.id }}'",
    },
    copyFile: {
      description: 'Copies a file, optionally with a new name or into another folder.',
      example:
        "- group: googledrive\n  name: copyFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ template }}'\n    name: 'Proposal for {{ customer }}'\n  destination: copy",
    },
    renameFile: {
      description: 'Renames a file or folder.',
      example:
        "- group: googledrive\n  name: renameFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ copy.id }}'\n    name: 'Final proposal'",
    },
    deleteFile: {
      description: 'Moves a file or folder to the trash, or deletes it for good with "permanent".',
      example:
        "- group: googledrive\n  name: deleteFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ copy.id }}'",
    },
    shareFile: {
      description: 'Shares a file with someone, or with anyone who has the link, and returns its link.',
      example:
        "- group: googledrive\n  name: shareFile\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    fileId: '{{ uploaded.id }}'\n    email: 'ana@example.com'\n    role: commenter\n  destination: shared",
    },
  },
};
