import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'test-token';
let fetchMock;

afterEach(() => fetchMock?.restore());

const b64url = (text) => Buffer.from(text, 'utf8').toString('base64url');
const decodeRaw = (call) => Buffer.from(call.json().raw, 'base64url').toString('utf8');

// Pulls the base64 body parts of a MIME message back out as text.
function decodedParts(mime) {
  return [...mime.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)(?:\r\n--|$)/g)].map((m) =>
    Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8')
  );
}

test('sendEmail builds a text + HTML message with an attachment', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'informe ñ.pdf');
  fs.writeFileSync(file, '%PDF-1.4 test');
  fetchMock = mockFetch(() => ({ json: { id: 'm1', threadId: 't1', labelIds: ['SENT'] } }));

  const result = await actions.sendEmail({
    accessToken: token,
    to: 'José Pérez <jose@example.com>, bo@example.com',
    cc: 'cy@example.com',
    subject: 'Reunión mañana',
    text: 'Hola',
    html: '<p>Hola</p>',
    attachments: file,
  });

  assert.deepEqual(result, { id: 'm1', threadId: 't1', labelIds: ['SENT'] });
  const call = fetchMock.calls[0];
  assert.equal(call.url.href, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  const mime = decodeRaw(call);
  assert.match(mime, /^To: =\?UTF-8\?B\?[^?]+\?= <jose@example\.com>, bo@example\.com\r\n/);
  assert.match(mime, /\r\nCc: cy@example\.com\r\n/);
  assert.match(mime, /\r\nSubject: =\?UTF-8\?B\?/);
  assert.equal(Buffer.from(/Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(mime)[1], 'base64').toString(), 'Reunión mañana');
  assert.match(mime, /multipart\/mixed/);
  assert.match(mime, /multipart\/alternative/);
  assert.match(mime, /Content-Disposition: attachment; filename\*=UTF-8''informe%20%C3%B1\.pdf/);
  assert.deepEqual(decodedParts(mime), ['Hola', '<p>Hola</p>', '%PDF-1.4 test']);
});

test('sendEmail needs a body and existing attachments', async () => {
  await assert.rejects(actions.sendEmail({ accessToken: token, to: 'a@b.c', subject: 's' }), /"text" or "html" is required/);
  await assert.rejects(
    actions.sendEmail({ accessToken: token, to: 'a@b.c', subject: 's', text: 'x', attachments: '/no/such/file.pdf' }),
    /attachment not found/
  );
});

test('replyToMessage replies in the thread with Re:, In-Reply-To and References', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/messages/m1')) {
      return {
        json: {
          id: 'm1',
          threadId: 't9',
          payload: {
            headers: [
              { name: 'Subject', value: 'Invoice 42' },
              { name: 'From', value: 'Ana <ana@example.com>' },
              { name: 'To', value: 'me@example.com, bo@example.com' },
              { name: 'Cc', value: 'cy@example.com' },
              { name: 'Message-ID', value: '<abc@mail>' },
              { name: 'References', value: '<root@mail>' },
            ],
          },
        },
      };
    }
    if (call.url.pathname.endsWith('/profile')) return { json: { emailAddress: 'me@example.com' } };
    return { json: { id: 'm2', threadId: 't9' } };
  });

  await actions.replyToMessage({ accessToken: token, messageId: 'm1', text: 'Thanks', replyAll: true });

  const send = fetchMock.calls.at(-1);
  assert.equal(send.json().threadId, 't9');
  const mime = decodeRaw(send);
  assert.match(mime, /^To: "Ana" <ana@example\.com>\r\n/);
  assert.match(mime, /\r\nCc: bo@example\.com, cy@example\.com\r\n/);
  assert.match(mime, /\r\nSubject: Re: Invoice 42\r\n/);
  assert.match(mime, /\r\nIn-Reply-To: <abc@mail>\r\n/);
  assert.match(mime, /\r\nReferences: <root@mail> <abc@mail>\r\n/);
});

test('searchMessages pages through results and summarizes each message', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/messages')) {
      return call.url.searchParams.get('pageToken')
        ? { json: { messages: [{ id: 'c' }] } }
        : { json: { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' } };
    }
    const id = call.url.pathname.split('/').pop();
    return {
      json: {
        id,
        threadId: `t-${id}`,
        snippet: `snippet ${id}`,
        labelIds: id === 'a' ? ['INBOX', 'UNREAD'] : ['INBOX'],
        internalDate: '1761400000000',
        payload: { headers: [{ name: 'From', value: 'Ana <ana@example.com>' }, { name: 'Subject', value: `Hi ${id}` }] },
      },
    };
  });

  const emails = await actions.searchMessages({ accessToken: token, query: 'is:unread', maxResults: 3 });

  assert.equal(fetchMock.calls[0].url.searchParams.get('q'), 'is:unread');
  assert.deepEqual(emails.map((e) => [e.id, e.subject, e.unread]), [
    ['a', 'Hi a', true],
    ['b', 'Hi b', false],
    ['c', 'Hi c', false],
  ]);
  assert.equal(emails[0].from, 'Ana <ana@example.com>');
  assert.equal(emails[0].date, new Date(1761400000000).toISOString());
});

const fullMessage = {
  id: 'm1',
  threadId: 't1',
  labelIds: ['INBOX'],
  payload: {
    mimeType: 'multipart/mixed',
    headers: [{ name: 'Subject', value: 'Files' }],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: b64url('plain body') } },
          { mimeType: 'text/html', body: { data: b64url('<b>html body</b>') } },
        ],
      },
      { mimeType: 'application/pdf', filename: 'invoice.pdf', body: { attachmentId: 'att-1', size: 3 } },
      { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64url('inline note'), size: 11 } },
    ],
  },
};

test('getMessage returns bodies and attachment names, not attached text as the body', async () => {
  fetchMock = mockFetch(() => ({ json: fullMessage }));
  const email = await actions.getMessage({ accessToken: token, messageId: 'm1' });
  assert.equal(email.text, 'plain body');
  assert.equal(email.html, '<b>html body</b>');
  assert.deepEqual(email.attachments, [
    { filename: 'invoice.pdf', mimeType: 'application/pdf', size: 3 },
    { filename: 'notes.txt', mimeType: 'text/plain', size: 11 },
  ]);
});

test('saveAttachments downloads by fresh attachment id and never overwrites', async () => {
  const folder = tempDir();
  fs.writeFileSync(path.join(folder, 'invoice.pdf'), 'already here');
  fetchMock = mockFetch((call) =>
    call.url.pathname.includes('/attachments/')
      ? { json: { data: Buffer.from('PDF').toString('base64url') } }
      : { json: fullMessage }
  );

  const saved = await actions.saveAttachments({ accessToken: token, messageId: 'm1', folder });

  assert.deepEqual(saved.map((s) => path.basename(s.path)), ['invoice (2).pdf', 'notes.txt']);
  assert.equal(fs.readFileSync(path.join(folder, 'invoice (2).pdf'), 'utf8'), 'PDF');
  assert.equal(fs.readFileSync(path.join(folder, 'notes.txt'), 'utf8'), 'inline note');
  assert.equal(fs.readFileSync(path.join(folder, 'invoice.pdf'), 'utf8'), 'already here');
  assert.ok(fetchMock.calls.some((c) => c.url.pathname.endsWith('/attachments/att-1')));
});

test('modifyLabels resolves label names, keeps system labels, and rejects unknown ones', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/labels')
      ? { json: { labels: [{ id: 'Label_7', name: 'Invoices', type: 'user' }, { id: 'INBOX', name: 'INBOX', type: 'system' }] } }
      : { json: { id: 'm1', labelIds: ['Label_7'] } }
  );

  await actions.modifyLabels({ accessToken: token, messageId: 'm1', add: 'invoices, starred', remove: 'INBOX' });
  const modify = fetchMock.calls.at(-1);
  assert.deepEqual(modify.json(), { addLabelIds: ['Label_7', 'STARRED'], removeLabelIds: ['INBOX'] });

  await assert.rejects(
    actions.modifyLabels({ accessToken: token, messageId: 'm1', add: 'Receipts' }),
    /no Gmail label named "Receipts" \(labels: Invoices\)/
  );
});

test('sendEmail sets From from fromName, looking up your address when no alias is given', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/profile') ? { json: { emailAddress: 'me@example.com' } } : { json: { id: 'm1' } }
  );
  await actions.sendEmail({ accessToken: token, to: 'a@example.com', subject: 's', text: 'x', fromName: 'Ana from Acme' });
  assert.match(decodeRaw(fetchMock.calls.at(-1)), /^From: "Ana from Acme" <me@example\.com>\r\n/);

  fetchMock.restore();
  fetchMock = mockFetch(() => ({ json: { id: 'm2' } }));
  await actions.createDraft({ accessToken: token, text: 'x', fromName: 'Señora Pérez', fromAddress: 'sales@example.com' });
  assert.equal(fetchMock.calls.length, 1, 'no profile lookup when fromAddress is given');
  const raw = Buffer.from(fetchMock.calls[0].json().message.raw, 'base64url').toString('utf8');
  assert.match(raw, /^From: =\?UTF-8\?B\?[^?]+\?= <sales@example\.com>\r\n/);

  await assert.rejects(
    actions.sendEmail({ accessToken: token, to: 'a@b.c', subject: 's', text: 'x', fromAddress: 'sales' }),
    /"fromAddress" must be an email address/
  );
});

test('sendEmail leaves From out when no sender params are given', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 'm1' } }));
  await actions.sendEmail({ accessToken: token, to: 'a@example.com', subject: 's', text: 'x' });
  assert.doesNotMatch(decodeRaw(fetchMock.calls[0]), /^From:/m);
});

test('getThread returns every message with bodies, in order', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      id: 't1',
      messages: [
        { ...fullMessage, id: 'm1', labelIds: ['INBOX'] },
        { id: 'm2', threadId: 't1', labelIds: ['UNREAD'], payload: { mimeType: 'text/plain', body: { data: b64url('second') }, headers: [] } },
      ],
    },
  }));
  const thread = await actions.getThread({ accessToken: token, threadId: 't1' });
  assert.equal(fetchMock.calls[0].url.pathname, '/gmail/v1/users/me/threads/t1');
  assert.equal(fetchMock.calls[0].url.searchParams.get('format'), 'full');
  assert.equal(thread.subject, 'Files');
  assert.equal(thread.messageCount, 2);
  assert.equal(thread.unread, true);
  assert.deepEqual(thread.messages.map((m) => [m.id, m.text]), [['m1', 'plain body'], ['m2', 'second']]);
  assert.equal(thread.messages[0].attachments.length, 2);
});

test('listDrafts pages, passes the query, and summarizes each draft', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/drafts')) {
      return call.url.searchParams.get('pageToken')
        ? { json: { drafts: [{ id: 'd2' }] } }
        : { json: { drafts: [{ id: 'd1' }], nextPageToken: 'p2' } };
    }
    const id = call.url.pathname.split('/').pop();
    return {
      json: {
        id,
        message: { id: `m-${id}`, threadId: `t-${id}`, snippet: 'hi', payload: { headers: [{ name: 'Subject', value: `Draft ${id}` }, { name: 'To', value: 'ana@example.com' }] } },
      },
    };
  });
  const drafts = await actions.listDrafts({ accessToken: token, query: 'subject:proposal', maxResults: 5 });
  assert.equal(fetchMock.calls[0].url.searchParams.get('q'), 'subject:proposal');
  assert.deepEqual(drafts.map((d) => [d.id, d.messageId, d.subject, d.to]), [
    ['d1', 'm-d1', 'Draft d1', 'ana@example.com'],
    ['d2', 'm-d2', 'Draft d2', 'ana@example.com'],
  ]);
});

test('sendDraft and deleteDraft call the drafts endpoints', async () => {
  fetchMock = mockFetch((call) => (call.method === 'DELETE' ? { status: 204 } : { json: { id: 'm9', threadId: 't9', labelIds: ['SENT'] } }));
  assert.deepEqual(await actions.sendDraft({ accessToken: token, draftId: 'd1' }), { id: 'm9', threadId: 't9', labelIds: ['SENT'] });
  assert.equal(fetchMock.calls[0].url.pathname, '/gmail/v1/users/me/drafts/send');
  assert.deepEqual(fetchMock.calls[0].json(), { id: 'd1' });

  assert.deepEqual(await actions.deleteDraft({ accessToken: token, draftId: 'd1' }), { id: 'd1', deleted: true });
  assert.equal(fetchMock.calls[1].method, 'DELETE');
  assert.equal(fetchMock.calls[1].url.pathname, '/gmail/v1/users/me/drafts/d1');

  await assert.rejects(actions.sendDraft({ accessToken: token }), /gmail\.sendDraft: "draftId" param is required/);
});

test('untrashMessage posts to untrash', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 'm1', labelIds: ['INBOX'] } }));
  assert.deepEqual(await actions.untrashMessage({ accessToken: token, messageId: 'm1' }), { id: 'm1', labelIds: ['INBOX'] });
  assert.equal(fetchMock.calls[0].method, 'POST');
  assert.equal(fetchMock.calls[0].url.pathname, '/gmail/v1/users/me/messages/m1/untrash');
});

test('createLabel creates a missing label and returns an existing one as is', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'POST'
      ? { json: { id: 'Label_9', name: 'Clients/Acme', type: 'user' } }
      : { json: { labels: [{ id: 'Label_7', name: 'Processed', type: 'user' }] } }
  );

  assert.deepEqual(await actions.createLabel({ accessToken: token, name: 'processed' }), {
    id: 'Label_7',
    name: 'Processed',
    type: 'user',
    created: false,
  });
  assert.equal(fetchMock.calls.length, 1);

  const created = await actions.createLabel({ accessToken: token, name: ' Clients/Acme ' });
  assert.deepEqual(created, { id: 'Label_9', name: 'Clients/Acme', type: 'user', created: true });
  assert.deepEqual(fetchMock.calls.at(-1).json(), { name: 'Clients/Acme', labelListVisibility: 'labelShow', messageListVisibility: 'show' });
});
