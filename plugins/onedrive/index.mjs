/**
 * OneDrive plugin — list, upload, download (or convert to PDF), organize,
 * share and delete files and folders in OneDrive, via Microsoft Graph v1.0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/onedrive. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) against login.microsoftonline.com
 * first, with the scopes Files.ReadWrite, User.Read and offline_access,
 * then pass its access_token into these actions as `accessToken`. Works with
 * personal OneDrive and OneDrive for work or school.
 *
 * Files and folders: every `item`/`folder` param takes a path in your
 * OneDrive ("/Documents/report.pdf"), an item id, or a sharing link
 * (https://1drv.ms/..., https://onedrive.live.com/..., or a SharePoint link).
 * An empty folder means the top of your OneDrive.
 *
 * Usage in a task YAML: see plugins/onedrive/examples/onedrive-demo.yml
 */

import fs from 'node:fs';
import path from 'node:path';

const GRAPH_URL = 'https://graph.microsoft.com/v1.0';
// Up to 4 MB goes in one request; bigger files use an upload session, sent
// in chunks that must be multiples of 320 KiB.
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;
const CHUNK_SIZE = 320 * 1024 * 32;
const ITEM_FIELDS = 'id,name,size,file,folder,createdDateTime,lastModifiedDateTime,webUrl,parentReference';

const MIME_TYPES = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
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
    throw new Error(`onedrive.${actionName}: "${name}" param is required`);
  }
  return value;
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
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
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
  return response.status === 204 ? null : await response.json();
}

// Relative paths resolve against the task's own directory (matching the
// built-in http.downloadFile convention), not the process cwd.
function resolvePath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

const encodePath = (p) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/');

// OneDrive ids look like "01ABCDEF..." (work) or "ABC123!105" (personal).
const looksLikeId = (text) => /^[A-Za-z0-9]+(![A-Za-z0-9]+)?$/.test(text) && /\d/.test(text) && text.length >= 10;

/**
 * The Graph base path of an item, to append "/children", "/content", etc.:
 * "/me/drive/root", "/me/drive/root:/a/b:" (by path), "/me/drive/items/<id>",
 * or "/drives/<drive>/items/<id>" (resolved from a sharing link).
 */
async function itemBase(value, accessToken) {
  const text = String(value ?? '').trim();
  if (!text || text === '/' || text === 'root') return '/me/drive/root';
  if (/^https?:\/\//i.test(text)) {
    const encoded = `u!${Buffer.from(text).toString('base64url')}`;
    const item = await graphJson(`/shares/${encoded}/driveItem?$select=id,parentReference`, accessToken);
    return `/drives/${item.parentReference.driveId}/items/${item.id}`;
  }
  if (!text.includes('/') && looksLikeId(text)) return `/me/drive/items/${encodeURIComponent(text)}`;
  return `/me/drive/root:/${encodePath(text)}:`;
}

// "<base>" + "/children" — path-based bases already end in ":".
const sub = (base, suffix) => `${base}${suffix}`;

function simplify(item) {
  return {
    id: item.id,
    name: item.name,
    folder: Boolean(item.folder),
    mimeType: item.file?.mimeType ?? (item.folder ? 'folder' : null),
    size: item.size ?? null,
    childCount: item.folder?.childCount ?? null,
    createdTime: item.createdDateTime,
    modifiedTime: item.lastModifiedDateTime,
    webUrl: item.webUrl,
    path: item.parentReference?.path ? `${item.parentReference.path.replace(/^\/drive\/root:?/, '') || ''}/${item.name}` : null,
    parentId: item.parentReference?.id ?? null,
    driveId: item.parentReference?.driveId ?? null,
  };
}

// { driveId, id } of a folder, for copy/move targets.
async function folderReference(value, accessToken) {
  const item = await graphJson(`${await itemBase(value, accessToken)}?$select=id,folder,root,parentReference`, accessToken);
  if (!item.folder && !item.root) throw new Error('that is a file, not a folder');
  return { driveId: item.parentReference?.driveId, id: item.id };
}

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'Microsoft OAuth2 access token with Files.ReadWrite, e.g. {{ microsoftToken.access_token }}.',
  required: true,
};

const ITEM_PARAM = {
  name: 'item',
  type: 'string',
  label: 'File',
  description: 'A path ("/Documents/report.pdf"), an item id, or a sharing link, e.g. {{ uploaded.id }}.',
  required: true,
};

const FOLDER_PARAM = {
  name: 'folder',
  type: 'string',
  label: 'Folder',
  description: 'A folder path ("/Documents/Reports"), id or sharing link. Empty = the top of your OneDrive.',
};

const CONFLICT_PARAM = {
  name: 'ifExists',
  type: 'string',
  label: 'If the name is taken',
  description: 'rename (default) keeps both, adding a number; replace overwrites the existing file; fail stops with an error.',
  enum: ['rename', 'replace', 'fail'],
  default: 'rename',
};

export default {
  group: 'onedrive',
  name: 'OneDrive',
  description: 'Lists, uploads, downloads (or converts to PDF), moves, copies, renames, shares and deletes OneDrive files and folders.',
  author: 'Tipeline',
  version: '1.0.2',
  image: 'image.png',

  actions: {
    // A folder's contents, or with "Search" set, matches anywhere in OneDrive.
    async listFiles(params) {
      const accessToken = requireParam(params, 'accessToken', 'listFiles');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 5000);
      const query = new URLSearchParams({ $select: ITEM_FIELDS, $top: String(Math.min(max, 200)) });
      let url;
      if (params?.search) {
        url = `/me/drive/root/search(q='${encodeURIComponent(String(params.search).replace(/'/g, "''"))}')?${query}`;
      } else {
        query.set('$orderby', params?.orderBy === 'name' ? 'name' : 'lastModifiedDateTime desc');
        url = `${sub(await itemBase(params?.folder, accessToken), '/children')}?${query}`;
      }

      const items = [];
      while (url && items.length < max) {
        const page = await graphJson(url, accessToken);
        items.push(...page.value);
        url = page['@odata.nextLink'];
      }
      const nameFilter = String(params?.nameContains ?? '').toLowerCase();
      return items
        .map(simplify)
        .filter((i) => params?.type !== 'files' || !i.folder)
        .filter((i) => params?.type !== 'folders' || i.folder)
        .filter((i) => !nameFilter || i.name.toLowerCase().includes(nameFilter))
        .slice(0, max);
    },

    async getFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'getFile');
      const item = await graphJson(`${await itemBase(requireParam(params, 'item', 'getFile'), accessToken)}?$select=${ITEM_FIELDS},createdBy,lastModifiedBy,description`, accessToken);
      return {
        ...simplify(item),
        description: item.description ?? '',
        createdBy: item.createdBy?.user?.displayName ?? null,
        modifiedBy: item.lastModifiedBy?.user?.displayName ?? null,
      };
    },

    async uploadFile(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'uploadFile');
      const filePath = resolvePath(requireParam(params, 'path', 'uploadFile'), task);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`onedrive.uploadFile: file not found: ${filePath}`);
      }
      const name = params?.name || path.basename(filePath);
      const conflict = params?.ifExists || 'rename';
      const parent = await itemBase(params?.folder, accessToken);
      // "<parent>:/<name>:" addresses the new file under the parent, whether
      // the parent was given by path ("root:/a:") or by id ("items/<id>").
      const target = parent.endsWith(':') ? `${parent.slice(0, -1)}/${encodeURIComponent(name)}:` : `${parent}:/${encodeURIComponent(name)}:`;
      const data = await fs.promises.readFile(filePath);

      if (data.length <= SIMPLE_UPLOAD_LIMIT) {
        const item = await graphJson(`${target}/content?@microsoft.graph.conflictBehavior=${conflict}`, accessToken, {
          method: 'PUT',
          headers: { 'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream' },
          body: data,
        });
        return simplify(item);
      }

      const { uploadUrl } = await graphJson(`${target}/createUploadSession`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': conflict } }),
      });
      let item;
      for (let start = 0; start < data.length; start += CHUNK_SIZE) {
        const chunk = data.subarray(start, Math.min(start + CHUNK_SIZE, data.length));
        // The upload URL is pre-authorized; sending the token there fails.
        const response = await graphFetch(uploadUrl, null, {
          method: 'PUT',
          headers: { 'Content-Range': `bytes ${start}-${start + chunk.length - 1}/${data.length}` },
          body: chunk,
        });
        if (response.status === 200 || response.status === 201) item = await response.json();
      }
      return simplify(item);
    },

    async downloadFile(params, task) {
      const accessToken = requireParam(params, 'accessToken', 'downloadFile');
      const base = await itemBase(requireParam(params, 'item', 'downloadFile'), accessToken);
      const meta = await graphJson(`${base}?$select=id,name,file,folder`, accessToken);
      if (meta.folder) throw new Error('onedrive.downloadFile: that is a folder — use listFiles to see what is in it');

      const asPdf = params?.format === 'pdf';
      const response = await graphFetch(`${base}/content${asPdf ? '?format=pdf' : ''}`, accessToken);
      const buffer = Buffer.from(await response.arrayBuffer());
      const filename = asPdf ? `${meta.name.replace(/\.[^.]+$/, '')}.pdf` : meta.name;
      const mimeType = asPdf ? 'application/pdf' : (meta.file?.mimeType ?? 'application/octet-stream');

      if (!params?.path) return `data:${mimeType};base64,${buffer.toString('base64')}`;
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
      const parent = await itemBase(params?.parent, accessToken);
      const item = await graphJson(sub(parent, '/children'), accessToken, {
        method: 'POST',
        body: JSON.stringify({ name: String(name), folder: {}, '@microsoft.graph.conflictBehavior': params?.ifExists === 'fail' ? 'fail' : 'rename' }),
      });
      return simplify(item);
    },

    async moveFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'moveFile');
      const base = await itemBase(requireParam(params, 'item', 'moveFile'), accessToken);
      let parentReference;
      try {
        parentReference = await folderReference(requireParam(params, 'folder', 'moveFile'), accessToken);
      } catch (err) {
        throw new Error(`onedrive.moveFile: "folder": ${err.message}`);
      }
      const item = await graphJson(base, accessToken, {
        method: 'PATCH',
        body: JSON.stringify({ parentReference: { id: parentReference.id }, ...(params?.name ? { name: String(params.name) } : {}) }),
      });
      return simplify(item);
    },

    // Graph copies in the background; this waits for it (up to a minute).
    async copyFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'copyFile');
      const base = await itemBase(requireParam(params, 'item', 'copyFile'), accessToken);
      const parentReference = params?.folder
        ? await folderReference(params.folder, accessToken)
        : (await graphJson(`${base}?$select=parentReference`, accessToken)).parentReference;
      const response = await graphFetch(`${base}/copy?@microsoft.graph.conflictBehavior=rename`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ parentReference: { driveId: parentReference.driveId, id: parentReference.id }, ...(params?.name ? { name: String(params.name) } : {}) }),
      });
      const monitor = response.headers.get('location');
      for (let i = 0; monitor && i < 60; i++) {
        const status = await graphJson(monitor, null);
        if (status.status === 'completed' && status.resourceId) {
          return simplify(await graphJson(`/drives/${parentReference.driveId}/items/${status.resourceId}?$select=${ITEM_FIELDS}`, accessToken));
        }
        if (status.status === 'failed') throw new Error(`Microsoft Graph API error: the copy failed - ${status.error?.message ?? 'unknown error'}`);
        await sleep(1000);
      }
      throw new Error('onedrive.copyFile: the copy is still running after a minute; it will finish in the background');
    },

    async renameFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'renameFile');
      const base = await itemBase(requireParam(params, 'item', 'renameFile'), accessToken);
      const name = requireParam(params, 'name', 'renameFile');
      return simplify(await graphJson(base, accessToken, { method: 'PATCH', body: JSON.stringify({ name: String(name) }) }));
    },

    // To the recycle bin by default; permanently only when asked (work or
    // school accounts; personal OneDrive always uses the recycle bin).
    async deleteFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteFile');
      const base = await itemBase(requireParam(params, 'item', 'deleteFile'), accessToken);
      const { id, name } = await graphJson(`${base}?$select=id,name`, accessToken);
      if (isTrue(params?.permanent)) {
        await graphFetch(`${base}/permanentDelete`, accessToken, { method: 'POST' });
        return { id, name, deleted: true };
      }
      await graphFetch(base, accessToken, { method: 'DELETE' });
      return { id, name, trashed: true };
    },

    // A sharing link (anyone, or people in your organization), or an
    // invitation for specific people.
    async shareFile(params) {
      const accessToken = requireParam(params, 'accessToken', 'shareFile');
      const base = await itemBase(requireParam(params, 'item', 'shareFile'), accessToken);
      const access = params?.access === 'edit' ? 'edit' : 'view';
      const emails = String(params?.email ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      if (emails.length) {
        const result = await graphJson(`${base}/invite`, accessToken, {
          method: 'POST',
          body: JSON.stringify({
            recipients: emails.map((email) => ({ email })),
            roles: [access === 'edit' ? 'write' : 'read'],
            requireSignIn: true,
            sendInvitation: isTrue(params?.notify),
            ...(params?.message ? { message: String(params.message) } : {}),
          }),
        });
        const link = result.value?.[0]?.link?.webUrl ?? (await graphJson(`${base}?$select=webUrl`, accessToken)).webUrl;
        return { shared: true, with: emails, access, link };
      }
      const scope = params?.linkScope === 'organization' ? 'organization' : 'anonymous';
      const permission = await graphJson(`${base}/createLink`, accessToken, { method: 'POST', body: JSON.stringify({ type: access, scope }) });
      return { shared: true, with: scope === 'anonymous' ? 'anyone with the link' : 'your organization', access, link: permission.link?.webUrl, permissionId: permission.id };
    },
  },

  params: {
    listFiles: [
      ACCESS_TOKEN_PARAM,
      FOLDER_PARAM,
      { name: 'search', type: 'string', label: 'Search', description: 'Find files anywhere in OneDrive by name or content. Overrides Folder.' },
      { name: 'nameContains', type: 'string', label: 'Name contains' },
      { name: 'type', type: 'string', label: 'Type', enum: ['all', 'files', 'folders'], default: 'all' },
      { name: 'orderBy', type: 'string', label: 'Order', enum: ['modified', 'name'], default: 'modified' },
      { name: 'maxResults', type: 'number', label: 'Max items', default: 100, min: 1, max: 5000 },
    ],
    getFile: [ACCESS_TOKEN_PARAM, ITEM_PARAM],
    uploadFile: [
      ACCESS_TOKEN_PARAM,
      { name: 'path', file: 'read', type: 'string', label: 'File', description: 'The local file to upload. Relative paths start at the workflow file.', required: true },
      { ...FOLDER_PARAM, description: 'The OneDrive folder to put it in (path, id or link). Missing folders in a path are created. Empty = the top.' },
      { name: 'name', type: 'string', label: 'Name', description: 'Name in OneDrive. Empty = its own name.' },
      CONFLICT_PARAM,
    ],
    downloadFile: [
      ACCESS_TOKEN_PARAM,
      ITEM_PARAM,
      {
        name: 'path', file: 'write',
        type: 'string',
        label: 'Save to',
        description: 'A file path, or a folder to save it in under its own name. Relative paths start at the workflow file. Empty = return it as a data: URI.',
      },
      { name: 'format', type: 'string', label: 'Format', description: 'pdf converts Word, Excel, PowerPoint and other documents to PDF.', enum: ['original', 'pdf'], default: 'original' },
    ],
    createFolder: [
      ACCESS_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', required: true },
      { ...FOLDER_PARAM, name: 'parent', label: 'In folder' },
      { ...CONFLICT_PARAM, enum: ['rename', 'fail'], description: 'rename (default) adds a number; fail stops with an error.' },
    ],
    moveFile: [
      ACCESS_TOKEN_PARAM,
      ITEM_PARAM,
      { ...FOLDER_PARAM, label: 'To folder', required: true },
      { name: 'name', type: 'string', label: 'New name', description: 'Empty = keep its name.' },
    ],
    copyFile: [
      ACCESS_TOKEN_PARAM,
      ITEM_PARAM,
      { ...FOLDER_PARAM, label: 'To folder', description: 'Empty = the same folder.' },
      { name: 'name', type: 'string', label: 'Name of the copy', description: 'Empty = same name (a number is added if taken).' },
    ],
    renameFile: [ACCESS_TOKEN_PARAM, ITEM_PARAM, { name: 'name', type: 'string', label: 'New name', required: true }],
    deleteFile: [
      ACCESS_TOKEN_PARAM,
      ITEM_PARAM,
      { name: 'permanent', type: 'boolean', label: 'Delete permanently', description: 'Off (default): to the recycle bin. On: gone for good (work or school accounts).', default: false },
    ],
    shareFile: [
      ACCESS_TOKEN_PARAM,
      ITEM_PARAM,
      { name: 'email', type: 'string', label: 'People', description: 'Comma-separated emails to give access. Empty = make a link instead.' },
      { name: 'access', type: 'string', label: 'Access', enum: ['view', 'edit'], default: 'view' },
      { name: 'linkScope', type: 'string', label: 'Link works for', description: 'For links: anyone, or only your organization (work or school).', enum: ['anyone', 'organization'], default: 'anyone' },
      { name: 'notify', type: 'boolean', label: 'Email them', description: 'For people: send an invitation email.', default: false },
      { name: 'message', type: 'string', label: 'Message', description: 'Text for the invitation email.' },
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
      description: 'Lists what is in a folder (newest first), or searches all of OneDrive. Returns id, name, folder, size, dates, webUrl and path.',
      example:
        "- group: onedrive\n  name: listFiles\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    folder: /Documents/Invoices\n    type: files\n  destination: files",
    },
    getFile: {
      description: "Returns a file's or folder's details, including who created and last changed it.",
      example:
        "- group: onedrive\n  name: getFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: /Documents/report.pdf\n  destination: file",
    },
    uploadFile: {
      description: 'Uploads a local file of any size into a folder; by default keeps both when the name is taken.',
      example:
        "- group: onedrive\n  name: uploadFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    path: ./report.pdf\n    folder: /Documents/Reports\n  destination: uploaded",
    },
    downloadFile: {
      description: 'Downloads a file to disk (returns its path) or as a data: URI, optionally converted to PDF.',
      example:
        "- group: onedrive\n  name: downloadFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: /Documents/Quote.docx\n    format: pdf\n    path: ./downloads\n  destination: savedPath",
    },
    createFolder: {
      description: 'Creates a folder. Returns its id, path and webUrl.',
      example:
        "- group: onedrive\n  name: createFolder\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    name: Reports 2026\n    parent: /Documents\n  destination: folder",
    },
    moveFile: {
      description: 'Moves a file or folder into another folder, optionally renaming it.',
      example:
        "- group: onedrive\n  name: moveFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: '{{ uploaded.id }}'\n    folder: /Documents/Archive",
    },
    copyFile: {
      description: 'Copies a file or folder (into the same or another folder) and returns the copy.',
      example:
        "- group: onedrive\n  name: copyFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: /Templates/Quote.docx\n    folder: /Documents/Quotes\n    name: Quote for Ana.docx\n  destination: copy",
    },
    renameFile: {
      description: 'Renames a file or folder.',
      example:
        "- group: onedrive\n  name: renameFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: '{{ uploaded.id }}'\n    name: final.pdf",
    },
    deleteFile: {
      description: 'Moves a file or folder to the recycle bin, or deletes it permanently.',
      example:
        "- group: onedrive\n  name: deleteFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: '{{ uploaded.id }}'",
    },
    shareFile: {
      description: 'Makes a view or edit link (anyone or your organization), or gives specific people access, optionally emailing them.',
      example:
        "- group: onedrive\n  name: shareFile\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    item: '{{ uploaded.id }}'\n    access: view\n  destination: shared",
    },
  },
};
