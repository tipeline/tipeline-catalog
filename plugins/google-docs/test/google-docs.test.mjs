import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, pluginDirOf, runUnderFileGrants, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'test-token';
const DOC_URL = 'https://docs.google.com/document/d/doc_123-X/edit?tab=t.0';
let fetchMock;

afterEach(() => fetchMock?.restore());

test('createDocument uploads Markdown as a Google Doc in one request', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 'new', name: 'Report', webViewLink: 'https://docs.google.com/document/d/new/edit' } }));

  const doc = await actions.createDocument({
    accessToken: token,
    title: 'Report',
    content: '# Hello\n\n- one',
    folderId: 'https://drive.google.com/drive/folders/FOLDER9',
  });

  assert.deepEqual(doc, { id: 'new', title: 'Report', url: 'https://docs.google.com/document/d/new/edit' });
  const [call] = fetchMock.calls;
  assert.equal(call.url.searchParams.get('uploadType'), 'multipart');
  assert.match(call.headers['content-type'], /^multipart\/related; boundary=/);
  assert.match(call.body, /"mimeType":"application\/vnd.google-apps.document"/);
  assert.match(call.body, /"parents":\["FOLDER9"\]/);
  assert.match(call.body, /Content-Type: text\/markdown; charset=UTF-8\r\n\r\n# Hello\n\n- one\r\n/);
});

test('createDocument refuses an unknown format', async () => {
  await assert.rejects(actions.createDocument({ accessToken: token, title: 'x', format: 'rtf' }), /"format" must be one of/);
});

test('getDocument exports the content, strips the BOM and counts words', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/export')
      ? { text: '﻿# Plan\n\nShip it soon.' }
      : { json: { name: 'Plan', modifiedTime: '2026-10-25T10:00:00Z' } }
  );

  const doc = await actions.getDocument({ accessToken: token, documentId: DOC_URL, format: 'markdown' });

  assert.equal(doc.id, 'doc_123-X');
  assert.equal(doc.content, '# Plan\n\nShip it soon.');
  assert.equal(doc.wordCount, 5);
  const exportCall = fetchMock.calls.find((c) => c.url.pathname.endsWith('/export'));
  assert.equal(exportCall.url.searchParams.get('mimeType'), 'text/markdown');
});

test('appendText adds a new paragraph before the final newline and styles it', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { body: { content: [{ endIndex: 1 }, { endIndex: 20 }] } } } : { json: { replies: [] } }
  );

  await actions.appendText({ accessToken: token, documentId: 'd', text: 'Next steps', style: 'HEADING_2' });

  const { requests } = fetchMock.calls[1].json();
  assert.deepEqual(requests[0], { insertText: { location: { index: 19 }, text: '\nNext steps' } });
  assert.deepEqual(requests[1].updateParagraphStyle.range, { startIndex: 20, endIndex: 30 });
  assert.equal(requests[1].updateParagraphStyle.paragraphStyle.namedStyleType, 'HEADING_2');
});

test('appendText fills an empty document without a blank first line', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { body: { content: [{ endIndex: 1 }, { endIndex: 2 }] } } } : { json: { replies: [] } }
  );
  await actions.appendText({ accessToken: token, documentId: 'd', text: 'First' });
  assert.deepEqual(fetchMock.calls[1].json().requests, [{ insertText: { location: { index: 1 }, text: 'First' } }]);
});

test('replaceText returns how many were replaced', async () => {
  fetchMock = mockFetch(() => ({ json: { replies: [{ replaceAllText: { occurrencesChanged: 3 } }] } }));
  const result = await actions.replaceText({ accessToken: token, documentId: 'd', find: 'DRAFT', replace: 'FINAL' });
  assert.equal(result.replaced, 3);
  assert.deepEqual(fetchMock.calls[0].json().requests[0].replaceAllText, {
    containsText: { text: 'DRAFT', matchCase: true },
    replaceText: 'FINAL',
  });
});

test('fillTemplate copies the template, fills both placeholder spellings and reports missing ones', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/copy')) return { json: { id: 'copy1', name: 'Proposal for Ana', webViewLink: 'https://docs.google.com/document/d/copy1/edit' } };
    return {
      json: {
        replies: [
          { replaceAllText: { occurrencesChanged: 1 } },
          { replaceAllText: { occurrencesChanged: 2 } },
          { replaceAllText: {} },
          { replaceAllText: {} },
        ],
      },
    };
  });

  const result = await actions.fillTemplate({
    accessToken: token,
    templateId: DOC_URL,
    title: 'Proposal for Ana',
    values: '{"customer": "Ana", "total": 1200}',
  });

  assert.equal(fetchMock.calls[0].url.pathname, '/drive/v3/files/doc_123-X/copy');
  assert.deepEqual(fetchMock.calls[0].json(), { name: 'Proposal for Ana' });
  assert.equal(fetchMock.calls[1].url.pathname, '/v1/documents/copy1:batchUpdate');
  const texts = fetchMock.calls[1].json().requests.map((r) => [r.replaceAllText.containsText.text, r.replaceAllText.replaceText]);
  assert.deepEqual(texts, [
    ['{{customer}}', 'Ana'],
    ['{{ customer }}', 'Ana'],
    ['{{total}}', '1200'],
    ['{{ total }}', '1200'],
  ]);
  assert.deepEqual(result.replacements, { customer: 3, total: 0 });
  assert.deepEqual(result.missing, ['total']);
});

test('fillTemplate needs values as an object', async () => {
  await assert.rejects(actions.fillTemplate({ accessToken: token, templateId: 'd', values: '[1]' }), /must be an object/);
});

test('insertImage only takes public https URLs', async () => {
  await assert.rejects(actions.insertImage({ accessToken: token, documentId: 'd', imageUrl: 'file:///tmp/a.png' }), /public https/);
});

test('exportDocument saves into a folder under the document title', async () => {
  const folder = tempDir();
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/export') ? { body: 'PDF BYTES' } : { json: { name: 'Q4 / Plan' } }
  );

  const saved = await actions.exportDocument({ accessToken: token, documentId: 'd', path: folder });

  assert.equal(saved, path.join(folder, 'Q4 _ Plan.pdf'));
  assert.equal(fs.readFileSync(saved, 'utf8'), 'PDF BYTES');
});

test('API errors name the API and carry Google\'s message', async () => {
  fetchMock = mockFetch(() => ({ status: 404, json: { error: { message: 'Requested entity was not found.' } } }));
  await assert.rejects(actions.replaceText({ accessToken: token, documentId: 'd', find: 'x' }), /Google Docs API error: 404 .*not found/);
});

// Tipeline runs the plugin with access to the files a step names, not their folders.
// Saving must work run after run into a folder that exists, and into a new one.
test('exportDocument saves under Tipeline\'s file permissions, into an existing folder and a new one', () => {
  const dir = fs.realpathSync(tempDir());
  const save = (file) =>
    runUnderFileGrants({
      pluginDir: pluginDirOf(import.meta.url),
      action: 'exportDocument',
      params: { accessToken: 'ya29.test', documentId: 'd', path: file },
      files: [file],
      reply: (url) => (url.pathname.endsWith('/export') ? { body: 'PDF BYTES' } : { json: { name: 'Plan' } }),
    });

  for (const file of [path.join(dir, 'plan.pdf'), path.join(dir, 'new', 'deeper', 'plan.pdf')]) {
    const saved = save(file);
    assert.equal(saved, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'PDF BYTES');
  }
});
