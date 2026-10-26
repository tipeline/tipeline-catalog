import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const botToken = 'xoxb-test';
let fetchMock;

afterEach(() => fetchMock?.restore());

const method = (call) => call.url.pathname.replace('/api/', '');

test('sendMessage resolves a channel name and posts JSON with blocks', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.list'
      ? { json: { ok: true, channels: [{ id: 'C111', name: 'general' }], response_metadata: { next_cursor: '' } } }
      : { json: { ok: true, channel: 'C111', ts: '1761400000.123456', message: { ts: '1761400000.123456', text: 'Hi', user: 'U1' } } }
  );

  const result = await actions.sendMessage({
    botToken,
    channel: '#General',
    text: 'Hi',
    blocks: '[{"type": "section", "text": {"type": "mrkdwn", "text": "*Hi*"}}]',
    disableUnfurl: true,
  });

  const [list, post] = fetchMock.calls;
  assert.equal(list.method, 'GET');
  assert.equal(list.url.searchParams.get('types'), 'public_channel,private_channel');
  assert.equal(post.headers.authorization, 'Bearer xoxb-test');
  assert.deepEqual(post.json(), {
    channel: 'C111',
    text: 'Hi',
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*Hi*' } }],
    unfurl_links: false,
    unfurl_media: false,
  });
  assert.equal(result.ts, '1761400000.123456');
  assert.equal(result.link, 'https://slack.com/archives/C111/p1761400000123456');
  assert.equal(result.date, '2025-10-25T13:46:40.123Z');
});

test('Slack errors with ok: false fail, naming a missing scope', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'missing_scope', needed: 'chat:write' } }));
  await assert.rejects(
    actions.sendMessage({ botToken, channel: 'C1234567', text: 'x' }),
    /Slack API error: 200 .*missing_scope \(missing scope: chat:write\)/
  );
});

test('replyInThread takes a message link, and a reply link uses its thread', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, channel: 'C222', ts: '2.000002', message: {} } }));

  await actions.replyInThread({ botToken, ts: 'https://acme.slack.com/archives/C222/p1761400000123456', text: 'Re' });
  assert.deepEqual(fetchMock.calls[0].json(), { channel: 'C222', text: 'Re', thread_ts: '1761400000.123456' });

  await actions.replyInThread({
    botToken,
    ts: 'https://acme.slack.com/archives/C222/p1761400999000001?thread_ts=1761400000.123456&cid=C222',
    text: 'Re',
    alsoSendToChannel: 'true',
  });
  assert.equal(fetchMock.calls[1].json().thread_ts, '1761400000.123456');
  assert.equal(fetchMock.calls[1].json().reply_broadcast, true);
});

test('a ts without a channel is refused with a clear message', async () => {
  await assert.rejects(
    actions.updateMessage({ botToken, ts: '1761400000.123456', text: 'x' }),
    /slack\.updateMessage: "channel" param is required when "ts" is a timestamp/
  );
});

test('getChannelHistory pages with the cursor up to maxResults and turns dates into ts', async () => {
  let page = 0;
  fetchMock = mockFetch(() => {
    page += 1;
    return {
      json: {
        ok: true,
        messages: [{ ts: `${page}.000001`, text: `m${page}`, user: 'U1', thread_ts: `${page}.000001`, reply_count: 2 }],
        has_more: true,
        response_metadata: { next_cursor: `c${page}` },
      },
    };
  });

  const messages = await actions.getChannelHistory({
    botToken,
    channel: 'C1234567',
    maxResults: 2,
    after: '2026-10-25T00:00:00Z',
  });

  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, 'm2');
  assert.equal(messages[0].replyCount, 2);
  assert.equal(fetchMock.calls[0].url.searchParams.get('oldest'), String(Date.parse('2026-10-25T00:00:00Z') / 1000) + '.000000');
  assert.equal(fetchMock.calls[1].url.searchParams.get('cursor'), 'c1');
});

test('uploadFile gets an upload URL (form-encoded), sends the bytes, completes in the channel', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'report.txt'), 'hello');
  fetchMock = mockFetch((call) => {
    if (call.url.hostname === 'files.slack.com') return { text: 'OK - 5' };
    if (method(call) === 'files.getUploadURLExternal') {
      return { json: { ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' } };
    }
    return { json: { ok: true, files: [{ id: 'F1', name: 'report.txt', title: 'Report', permalink: 'https://x/F1' }] } };
  });

  const result = await actions.uploadFile(
    { botToken, path: 'report.txt', channel: 'C1234567', comment: 'Here', title: 'Report' },
    { getFilePath: () => path.join(dir, 'flow.yml') }
  );

  const [start, upload, complete] = fetchMock.calls;
  assert.equal(start.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(new URLSearchParams(start.body).get('length'), '5');
  assert.equal(String(upload.body), 'hello');
  assert.deepEqual(complete.json(), {
    files: [{ id: 'F1', title: 'Report' }],
    channel_id: 'C1234567',
    initial_comment: 'Here',
  });
  assert.equal(result.permalink, 'https://x/F1');
});

test('addReaction strips colons and ignores already_reacted', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'already_reacted' } }));
  const result = await actions.addReaction({ botToken, ts: '1.000001', channel: 'C1234567', emoji: ':eyes:' });
  assert.equal(result.emoji, 'eyes');
  assert.deepEqual(fetchMock.calls[0].json(), { channel: 'C1234567', timestamp: '1.000001', name: 'eyes' });
});

test('findUserByEmail returns a simple user, or null when nobody matches', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.get('email') === 'ana@x.test'
      ? { json: { ok: true, user: { id: 'U1', name: 'ana', real_name: 'Ana B', tz: 'Europe/Madrid', profile: { email: 'ana@x.test' } } } }
      : { json: { ok: false, error: 'users_not_found' } }
  );
  const ana = await actions.findUserByEmail({ botToken, email: 'ana@x.test' });
  assert.equal(ana.id, 'U1');
  assert.equal(ana.realName, 'Ana B');
  assert.equal(await actions.findUserByEmail({ botToken, email: 'no@x.test' }), null);
  await assert.rejects(actions.findUserByEmail({ botToken, email: 'no@x.test', failIfMissing: true }), /users_not_found/);
});

test('an unknown channel name says what to check', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, channels: [], response_metadata: {} } }));
  await assert.rejects(actions.sendMessage({ botToken, channel: 'nope', text: 'x' }), /no channel named "nope"/);
});
