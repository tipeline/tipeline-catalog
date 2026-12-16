import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, pluginDirOf, runUnderFileGrants, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const accessToken = 'ms-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

const item = (extra = {}) => ({
  id: 'ABC123!105',
  name: 'report.pdf',
  size: 5,
  file: { mimeType: 'application/pdf' },
  webUrl: 'https://onedrive.live.com/x',
  parentReference: { driveId: 'D1', id: 'P1', path: '/drive/root:/Documents' },
  ...extra,
});

const task = (dir) => ({ getFilePath: () => path.join(dir, 'flow.yml') });

test('paths, ids and sharing links each address the item the right way', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.startsWith('/v1.0/shares/') ? { json: { id: 'S1', parentReference: { driveId: 'D9' } } } : { json: item() }
  );
  await actions.getFile({ accessToken, item: '/Documents/My report.pdf' });
  await actions.getFile({ accessToken, item: 'ABC123!105' });
  await actions.getFile({ accessToken, item: 'https://1drv.ms/b/s!Abc' });
  const paths = fetchMock.calls.map((c) => decodeURIComponent(c.url.pathname));
  assert.equal(paths[0], '/v1.0/me/drive/root:/Documents/My report.pdf:');
  assert.equal(paths[1], '/v1.0/me/drive/items/ABC123!105');
  assert.equal(paths[2], `/v1.0/shares/u!${Buffer.from('https://1drv.ms/b/s!Abc').toString('base64url')}/driveItem`);
  assert.equal(paths[3], '/v1.0/drives/D9/items/S1');
});

test('uploadFile puts small files in one request under the folder, renaming on conflict', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'report.pdf'), 'hello');
  fetchMock = mockFetch(() => ({ status: 201, json: item() }));

  const result = await actions.uploadFile({ accessToken, path: 'report.pdf', folder: '/Documents/Reports' }, task(dir));

  const [call] = fetchMock.calls;
  assert.equal(call.method, 'PUT');
  assert.equal(decodeURIComponent(call.url.pathname), '/v1.0/me/drive/root:/Documents/Reports/report.pdf:/content');
  assert.equal(call.url.searchParams.get('@microsoft.graph.conflictBehavior'), 'rename');
  assert.equal(call.headers['content-type'], 'application/pdf');
  assert.equal(String(call.body), 'hello');
  assert.equal(result.path, '/Documents/report.pdf');
});

test('uploadFile into a folder id addresses the child by name', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  fetchMock = mockFetch(() => ({ json: item() }));
  await actions.uploadFile({ accessToken, path: 'a.txt', folder: 'FOLDER0001!7', name: 'b c.txt', ifExists: 'replace' }, task(dir));
  assert.equal(decodeURIComponent(fetchMock.calls[0].url.pathname), '/v1.0/me/drive/items/FOLDER0001!7:/b c.txt:/content');
});

test('uploadFile sends big files in chunks to the session URL without the token', async () => {
  const dir = tempDir();
  const size = 4 * 1024 * 1024 + 10 * 1024 * 1024 + 7;
  fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(size));
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/createUploadSession')) return { json: { uploadUrl: 'https://up.example/session' } };
    const end = Number(/-(\d+)\//.exec(call.headers['content-range'])[1]);
    return end + 1 === size ? { status: 201, json: item({ name: 'big.bin' }) } : { status: 202, json: {} };
  });

  const result = await actions.uploadFile({ accessToken, path: 'big.bin' }, task(dir));

  const chunks = fetchMock.calls.slice(1);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].headers.authorization, undefined);
  assert.equal(chunks[0].headers['content-range'], `bytes 0-${10 * 1024 * 1024 - 1}/${size}`);
  assert.equal(chunks[1].headers['content-range'], `bytes ${10 * 1024 * 1024}-${size - 1}/${size}`);
  assert.equal(result.name, 'big.bin');
});

test('downloadFile converts to PDF and saves into a folder under the right name', async () => {
  const dir = tempDir();
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/content') ? { body: Buffer.from('%PDF') } : { json: item({ name: 'Quote.docx', file: { mimeType: 'x' } }) }
  );
  const saved = await actions.downloadFile({ accessToken, item: '/Quote.docx', format: 'pdf', path: '.' }, task(dir));
  assert.equal(fetchMock.calls[1].url.searchParams.get('format'), 'pdf');
  assert.equal(saved, path.join(dir, 'Quote.pdf'));
  assert.equal(fs.readFileSync(saved, 'utf8'), '%PDF');
});

test('downloadFile without a path returns a data: URI', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname.endsWith('/content') ? { body: Buffer.from('hi') } : { json: item({ file: { mimeType: 'text/plain' } }) }));
  assert.equal(await actions.downloadFile({ accessToken, item: '/a.txt' }), 'data:text/plain;base64,aGk=');
});

test('copyFile waits on the monitor URL and returns the copy', async () => {
  let polls = 0;
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/copy')) return { status: 202, headers: { location: 'https://monitor.example/op' } };
    if (call.url.hostname === 'monitor.example') {
      polls += 1;
      return { json: polls < 2 ? { status: 'inProgress' } : { status: 'completed', resourceId: 'NEW1' } };
    }
    return { json: item({ id: call.url.pathname.includes('NEW1') ? 'NEW1' : 'ABC123!105' }) };
  });
  const copy = await actions.copyFile({ accessToken, item: 'ABC123!105', name: 'copy.pdf' });
  const post = fetchMock.calls.find((c) => c.url.pathname.endsWith('/copy'));
  assert.deepEqual(post.json(), { parentReference: { driveId: 'D1', id: 'P1' }, name: 'copy.pdf' });
  assert.equal(fetchMock.calls.find((c) => c.url.hostname === 'monitor.example').headers.authorization, undefined);
  assert.equal(copy.id, 'NEW1');
});

test('deleteFile uses the recycle bin unless permanent', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: item() } : { status: 204 }));
  const trashed = await actions.deleteFile({ accessToken, item: 'ABC123!105' });
  assert.equal(fetchMock.calls[1].method, 'DELETE');
  assert.equal(trashed.trashed, true);
  await actions.deleteFile({ accessToken, item: 'ABC123!105', permanent: true });
  assert.match(fetchMock.calls[3].url.pathname, /\/permanentDelete$/);
});

test('shareFile makes an anyone link, or invites people without email by default', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/createLink') ? { json: { id: 'perm1', link: { webUrl: 'https://1drv.ms/x' } } } : { json: { value: [{ link: { webUrl: 'https://1drv.ms/y' } }] } }
  );
  const link = await actions.shareFile({ accessToken, item: 'ABC123!105', access: 'edit' });
  assert.deepEqual(fetchMock.calls[0].json(), { type: 'edit', scope: 'anonymous' });
  assert.equal(link.link, 'https://1drv.ms/x');
  await actions.shareFile({ accessToken, item: 'ABC123!105', email: 'ana@x.test, bo@x.test' });
  assert.deepEqual(fetchMock.calls[1].json(), {
    recipients: [{ email: 'ana@x.test' }, { email: 'bo@x.test' }],
    roles: ['read'],
    requireSignIn: true,
    sendInvitation: false,
  });
});

test('listFiles searches, filters type and pages', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('$skiptoken')
      ? { json: { value: [item({ id: 'F3', name: 'Sub', folder: { childCount: 2 }, file: undefined })] } }
      : { json: { value: [item(), item({ id: 'F2', name: 'notes.txt' })], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/x?$skiptoken=2' } }
  );
  const files = await actions.listFiles({ accessToken, search: "q3 'report'", type: 'files' });
  assert.match(decodeURIComponent(fetchMock.calls[0].url.pathname), /search\(q='q3 ''report'''\)/);
  assert.deepEqual(files.map((f) => f.name), ['report.pdf', 'notes.txt']);
});

// Tipeline runs the plugin with access to the files a step names, not their folders.
// Saving must work run after run into a folder that exists, and into a new one.
test('downloadFile saves under Tipeline\'s file permissions, into an existing folder and a new one', () => {
  const dir = fs.realpathSync(tempDir());
  const save = (file) =>
    runUnderFileGrants({
      pluginDir: pluginDirOf(import.meta.url),
      action: 'downloadFile',
      params: { accessToken: 'EwB.test', item: '/Quote.docx', path: file },
      files: [file],
      reply: (url) => (url.pathname.endsWith('/content') ? { body: 'DOCX BYTES' } : { json: { id: 'I1', name: 'Quote.docx', file: { mimeType: 'text/plain' } } }),
    });

  for (const file of [path.join(dir, 'quote.docx'), path.join(dir, 'new', 'deeper', 'quote.docx')]) {
    const saved = save(file);
    assert.equal(saved, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'DOCX BYTES');
  }
});
