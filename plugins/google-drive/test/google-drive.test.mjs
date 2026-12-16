import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, pluginDirOf, runUnderFileGrants, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'test-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

test('listFiles builds the Drive query from folder URL, name and type, and pages', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('pageToken')
      ? { json: { files: [{ id: 'f3', name: 'c', mimeType: 'text/plain' }] } }
      : {
          json: {
            nextPageToken: 'p2',
            files: [
              { id: 'f1', name: 'a', mimeType: 'application/pdf', size: '120' },
              { id: 'f2', name: 'b', mimeType: 'application/vnd.google-apps.folder' },
            ],
          },
        }
  );

  const files = await actions.listFiles({
    accessToken: token,
    folderId: 'https://drive.google.com/drive/folders/FOLDER_1?usp=sharing',
    nameContains: "Ana's",
    type: 'files',
    maxResults: 3,
  });

  const q = fetchMock.calls[0].url.searchParams.get('q');
  assert.equal(
    q,
    "'FOLDER_1' in parents and name contains 'Ana\\'s' and mimeType != 'application/vnd.google-apps.folder' and trashed = false"
  );
  assert.equal(fetchMock.calls[0].url.searchParams.get('includeItemsFromAllDrives'), 'true');
  assert.deepEqual(files.map((f) => [f.id, f.folder, f.size]), [
    ['f1', false, 120],
    ['f2', true, null],
    ['f3', false, null],
  ]);
});

test('uploadFile starts a resumable session, then sends the bytes', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'Budget.xlsx');
  fs.writeFileSync(file, Buffer.from([1, 2, 3, 4]));
  fetchMock = mockFetch((call) =>
    call.method === 'POST'
      ? { headers: { location: 'https://upload.example/session-1' } }
      : { json: { id: 'new', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet' } }
  );

  const result = await actions.uploadFile({ accessToken: token, path: file, folderId: 'F', convert: true });

  const [start, put] = fetchMock.calls;
  assert.equal(start.url.searchParams.get('uploadType'), 'resumable');
  assert.deepEqual(start.json(), { name: 'Budget', parents: ['F'], mimeType: 'application/vnd.google-apps.spreadsheet' });
  assert.equal(start.headers['x-upload-content-length'], '4');
  assert.equal(put.url.href, 'https://upload.example/session-1');
  assert.equal(put.method, 'PUT');
  assert.deepEqual([...put.body], [1, 2, 3, 4]);
  assert.equal(result.id, 'new');
});

test('uploadFile refuses to convert a file type Google cannot convert', async () => {
  const file = path.join(tempDir(), 'photo.png');
  fs.writeFileSync(file, 'x');
  await assert.rejects(actions.uploadFile({ accessToken: token, path: file, convert: true }), /can't be converted/);
});

test('downloadFile exports Google Docs in the chosen format into a folder', async () => {
  const folder = tempDir();
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/export')
      ? { body: 'DOCX BYTES' }
      : { json: { id: 'd1', name: 'Plan: Q4', mimeType: 'application/vnd.google-apps.document' } }
  );

  const saved = await actions.downloadFile({
    accessToken: token,
    fileId: 'https://docs.google.com/document/d/d1/edit',
    path: folder,
    format: 'docx',
  });

  assert.equal(saved, path.join(folder, 'Plan_ Q4.docx'));
  assert.equal(fs.readFileSync(saved, 'utf8'), 'DOCX BYTES');
  assert.equal(
    fetchMock.calls[1].url.searchParams.get('mimeType'),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );

  await assert.rejects(
    actions.downloadFile({ accessToken: token, fileId: 'd1', path: folder, format: 'xlsx' }),
    /exports as pdf, docx/
  );
});

test('downloadFile without a path returns a data: URI of the file', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('alt') === 'media'
      ? { body: 'hello' }
      : { json: { id: 'f', name: 'a.txt', mimeType: 'text/plain' } }
  );
  const uri = await actions.downloadFile({ accessToken: token, fileId: 'f' });
  assert.equal(uri, `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`);
});

test('moveFile swaps the current parents for the new folder', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { parents: ['old1', 'old2'] } } : { json: { id: 'f', name: 'a', parents: ['new'] } }
  );
  await actions.moveFile({ accessToken: token, fileId: 'f', folderId: 'new' });
  const patch = fetchMock.calls[1];
  assert.equal(patch.url.searchParams.get('addParents'), 'new');
  assert.equal(patch.url.searchParams.get('removeParents'), 'old1,old2');
});

test('shareFile with anyone-with-link sends no notification settings', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/permissions')
      ? { json: { id: 'anyoneWithLink', type: 'anyone', role: 'reader' } }
      : { json: { webViewLink: 'https://drive.google.com/file/d/f/view' } }
  );
  const shared = await actions.shareFile({ accessToken: token, fileId: 'f', anyoneWithLink: true });
  const post = fetchMock.calls[0];
  assert.equal(post.url.searchParams.get('sendNotificationEmail'), null);
  assert.deepEqual(post.json(), { type: 'anyone', role: 'reader' });
  assert.equal(shared.webViewLink, 'https://drive.google.com/file/d/f/view');

  await assert.rejects(actions.shareFile({ accessToken: token, fileId: 'f' }), /"email" is required/);
});

test('deleteFile trashes by default and deletes only when asked', async () => {
  fetchMock = mockFetch(() => ({ status: 204 }));
  assert.deepEqual(await actions.deleteFile({ accessToken: token, fileId: 'f' }), { id: 'f', trashed: true });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.deepEqual(await actions.deleteFile({ accessToken: token, fileId: 'f', permanent: true }), { id: 'f', deleted: true });
  assert.equal(fetchMock.calls[1].method, 'DELETE');
});

// Tipeline runs the plugin with access to the files a step names, not their folders.
// Saving must work run after run into a folder that exists, and into a new one.
test('downloadFile saves under Tipeline\'s file permissions, into an existing folder and a new one', () => {
  const dir = fs.realpathSync(tempDir());
  const save = (file) =>
    runUnderFileGrants({
      pluginDir: pluginDirOf(import.meta.url),
      action: 'downloadFile',
      params: { accessToken: 'ya29.test', fileId: 'd1', format: 'docx', path: file },
      files: [file],
      reply: (url) => (url.pathname.endsWith('/export') ? { body: 'DOCX BYTES' } : { json: { id: 'd1', name: 'Report', mimeType: 'application/vnd.google-apps.document' } }),
    });

  for (const file of [path.join(dir, 'report.docx'), path.join(dir, 'new', 'deeper', 'report.docx')]) {
    const saved = save(file);
    assert.equal(saved, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'DOCX BYTES');
  }
});
