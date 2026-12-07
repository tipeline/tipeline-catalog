import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const accessToken = 'ms-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

const graphMessage = (id, extra = {}) => ({
  id,
  conversationId: 'conv',
  subject: 'Hello',
  from: { emailAddress: { name: 'Ana', address: 'ana@x.test' } },
  toRecipients: [{ emailAddress: { name: 'me@x.test', address: 'me@x.test' } }],
  receivedDateTime: '2026-10-25T10:00:00Z',
  bodyPreview: 'Hi there',
  isRead: false,
  webLink: 'https://outlook.live.com/owa/?ItemID=abc',
  ...extra,
});

test('sendEmail posts sendMail with recipients, HTML body and a file attachment', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'report.pdf'), 'PDF');
  fetchMock = mockFetch(() => ({ status: 202 }));

  const result = await actions.sendEmail(
    { accessToken, to: 'Ana B <ana@x.test>, bo@x.test', subject: 'Report', html: '<p>Hi</p>', attachments: 'report.pdf', importance: 'high' },
    { getFilePath: () => path.join(dir, 'flow.yml') }
  );

  const [call] = fetchMock.calls;
  assert.equal(call.url.href, 'https://graph.microsoft.com/v1.0/me/sendMail');
  assert.equal(call.headers.authorization, 'Bearer ms-token');
  const { message, saveToSentItems } = call.json();
  assert.equal(saveToSentItems, true);
  assert.deepEqual(message.toRecipients, [
    { emailAddress: { name: 'Ana B', address: 'ana@x.test' } },
    { emailAddress: { address: 'bo@x.test' } },
  ]);
  assert.deepEqual(message.body, { contentType: 'HTML', content: '<p>Hi</p>' });
  assert.equal(message.importance, 'high');
  assert.equal(message.attachments[0].name, 'report.pdf');
  assert.equal(message.attachments[0].contentType, 'application/pdf');
  assert.equal(Buffer.from(message.attachments[0].contentBytes, 'base64').toString(), 'PDF');
  assert.equal(result.to, 'Ana B <ana@x.test>, bo@x.test');
});

test('searchMessages with filters puts receivedDateTime first and pages with nextLink', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('$skip')
      ? { json: { value: [graphMessage('m3')] } }
      : { json: { value: [graphMessage('m1'), graphMessage('m2')], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=2' } }
  );

  const results = await actions.searchMessages({ accessToken, folder: 'Inbox', unreadOnly: 'true', from: "o'neil@x.test", after: '2026-10-01T00:00:00Z', maxResults: 3 });

  const q = fetchMock.calls[0].url.searchParams;
  assert.equal(fetchMock.calls[0].url.pathname, '/v1.0/me/mailFolders/inbox/messages');
  assert.equal(q.get('$filter'), "receivedDateTime ge 2026-10-01T00:00:00.000Z and isRead eq false and from/emailAddress/address eq 'o''neil@x.test'");
  assert.equal(q.get('$orderby'), 'receivedDateTime desc');
  assert.equal(results.length, 3);
  assert.deepEqual(results[0], {
    id: 'm1',
    conversationId: 'conv',
    from: 'Ana <ana@x.test>',
    to: 'me@x.test',
    cc: '',
    subject: 'Hello',
    date: '2026-10-25T10:00:00Z',
    snippet: 'Hi there',
    unread: true,
    hasAttachments: false,
    categories: [],
    flagged: false,
    link: 'https://outlook.live.com/owa/?ItemID=abc',
  });
});

test('searchMessages with text uses $search and no ordering', async () => {
  fetchMock = mockFetch(() => ({ json: { value: [] } }));
  await actions.searchMessages({ accessToken, query: 'from:ana "q3"' });
  const q = fetchMock.calls[0].url.searchParams;
  assert.equal(q.get('$search'), '"from:ana \\"q3\\""');
  assert.equal(q.get('$orderby'), null);
});

test('a folder by display name is looked up, including subfolders', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/v1.0/me/mailFolders') return { json: { value: [{ id: 'F1', displayName: 'Inbox', childFolderCount: 1 }] } };
    if (call.url.pathname.endsWith('/childFolders')) return { json: { value: [{ id: 'F2', displayName: 'Invoices', childFolderCount: 0 }] } };
    return { json: graphMessage('new-id') };
  });
  const moved = await actions.moveMessage({ accessToken, messageId: 'https://outlook.live.com/mail/0/inbox/id?ItemID=AAk%2Fx%3D', folder: 'invoices' });
  const move = fetchMock.calls.at(-1);
  assert.equal(move.url.pathname, `/v1.0/me/messages/${encodeURIComponent('AAk/x=')}/move`);
  assert.deepEqual(move.json(), { destinationId: 'F2' });
  assert.equal(moved.id, 'new-id');
  await assert.rejects(actions.moveMessage({ accessToken, messageId: 'x', folder: 'Nope' }), /no mail folder named "Nope" \(folders: Inbox, Invoices\)/);
});

test('replyToMessage drafts the reply, puts the text above the quote, attaches, and sends', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/createReplyAll')) {
      return { json: { id: 'D1', subject: 'RE: Hello', toRecipients: [{ emailAddress: { address: 'ana@x.test' } }], body: { contentType: 'html', content: '<p>original</p>' } } };
    }
    return { status: call.method === 'PATCH' ? 200 : 202, json: {} };
  });

  const result = await actions.replyToMessage(
    { accessToken, messageId: 'M1', replyAll: true, text: 'Thanks <3\nBye', attachments: 'a.txt' },
    { getFilePath: () => path.join(dir, 'flow.yml') }
  );

  const steps = fetchMock.calls.map((c) => `${c.method} ${c.url.pathname.replace('/v1.0/me/messages/', '')}`);
  assert.deepEqual(steps, ['POST M1/createReplyAll', 'PATCH D1', 'POST D1/attachments', 'POST D1/send']);
  assert.equal(fetchMock.calls[1].json().body.content, '<div>Thanks &lt;3<br>Bye</div><br><p>original</p>');
  assert.equal(result.to, 'ana@x.test');
});

test('getMessage returns text and HTML bodies and the attachment list', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/attachments')) return { json: { value: [{ id: 'A1', name: 'x.pdf', contentType: 'application/pdf', size: 10 }] } };
    return call.headers.prefer
      ? { json: graphMessage('M1', { body: { contentType: 'text', content: 'Hi' } }) }
      : { json: graphMessage('M1', { body: { contentType: 'html', content: '<p>Hi</p>' } }) };
  });
  const message = await actions.getMessage({ accessToken, messageId: 'M1' });
  assert.equal(message.text, 'Hi');
  assert.equal(message.html, '<p>Hi</p>');
  assert.equal(message.attachments[0].name, 'x.pdf');
});

test('saveAttachments writes file attachments without overwriting', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'x.pdf'), 'old');
  fetchMock = mockFetch(() => ({
    json: {
      value: [
        { '@odata.type': '#microsoft.graph.fileAttachment', name: 'x.pdf', contentBytes: Buffer.from('new').toString('base64'), size: 3 },
        { '@odata.type': '#microsoft.graph.itemAttachment', name: 'forwarded' },
      ],
    },
  }));
  const saved = await actions.saveAttachments({ accessToken, messageId: 'M1', folder: dir });
  assert.equal(saved.length, 1);
  assert.equal(path.basename(saved[0].path), 'x (2).pdf');
  assert.equal(fs.readFileSync(path.join(dir, 'x.pdf'), 'utf8'), 'old');
});

test('setCategories merges with the current ones and flags', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: { categories: ['Red', 'Old'] } } : { json: graphMessage('M1') }));
  await actions.setCategories({ accessToken, messageId: 'M1', add: 'Invoices', remove: 'old', flag: 'yes' });
  assert.deepEqual(fetchMock.calls[1].json(), { categories: ['Red', 'Invoices'], flag: { flagStatus: 'flagged' } });
});

test('trashMessage moves to deleteditems; Graph errors carry code and message', async () => {
  fetchMock = mockFetch(() => ({ json: graphMessage('T1') }));
  await actions.trashMessage({ accessToken, messageId: 'M1' });
  assert.deepEqual(fetchMock.calls[0].json(), { destinationId: 'deleteditems' });
  fetchMock.restore();
  fetchMock = mockFetch(() => ({ status: 403, json: { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } } }));
  await assert.rejects(actions.getProfile({ accessToken }), /Microsoft Graph API error: 403 .*ErrorAccessDenied: Access is denied\./);
});

test('searchMessages escapes backslashes as well as quotes', async () => {
  fetchMock = mockFetch(() => ({ json: { value: [] } }));
  await actions.searchMessages({ accessToken, query: 'C:\\temp "x"' });
  assert.equal(fetchMock.calls[0].url.searchParams.get('$search'), '"C:\\\\temp \\"x\\""');
});

test('recipients take quoted names and a name with angle brackets', async () => {
  fetchMock = mockFetch(() => ({ status: 202 }));
  await actions.sendEmail({ accessToken, to: '"Ana B" <ana@x.test>, Bo <x> <bo@x.test>', subject: 'S', text: 'T' });
  assert.deepEqual(fetchMock.calls[0].json().message.toRecipients, [
    { emailAddress: { name: 'Ana B', address: 'ana@x.test' } },
    { emailAddress: { name: 'Bo <x>', address: 'bo@x.test' } },
  ]);
});
