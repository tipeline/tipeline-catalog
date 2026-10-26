import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const botToken = 'bot-token';
const webhookUrl = 'https://discordapp.com/api/webhooks/111/tok-EN_1';
let fetchMock;

afterEach(() => fetchMock?.restore());

const message = (id, extra = {}) => ({
  id,
  channel_id: '22',
  content: `m${id}`,
  timestamp: '2026-10-25T10:00:00.000000+00:00',
  author: { id: '5', username: 'ana', global_name: 'Ana' },
  ...extra,
});

test('sendWebhookMessage posts JSON with wait=true, no pings, and the display name', async () => {
  fetchMock = mockFetch(() => ({ json: message('9', { webhook_id: '111' }) }));

  const result = await actions.sendWebhookMessage({
    webhookUrl,
    content: 'Hi @everyone',
    embeds: '{"title": "Build"}',
    username: 'Tipeline',
  });

  const [call] = fetchMock.calls;
  assert.equal(call.url.origin + call.url.pathname, 'https://discord.com/api/v10/webhooks/111/tok-EN_1');
  assert.equal(call.url.searchParams.get('wait'), 'true');
  assert.equal(call.headers.authorization, undefined);
  assert.deepEqual(call.json(), {
    content: 'Hi @everyone',
    embeds: [{ title: 'Build' }],
    allowed_mentions: { parse: [] },
    username: 'Tipeline',
  });
  assert.equal(result.id, '9');
  assert.equal(result.link, 'https://discord.com/channels/@me/22/9');
});

test('a wrong webhook URL is refused before any request', async () => {
  await assert.rejects(
    actions.sendWebhookMessage({ webhookUrl: 'https://example.com/hook', content: 'x' }),
    /discord\.sendWebhookMessage: "webhookUrl" must be a webhook URL/
  );
});

test('sendMessage attaches files as multipart with payload_json and a reply reference', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'A');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'B');
  fetchMock = mockFetch(() => ({ json: message('10') }));

  const result = await actions.sendMessage(
    {
      botToken,
      channelId: 'https://discord.com/channels/33/22',
      content: 'Files',
      files: 'a.txt, b.txt',
      replyTo: 'https://discord.com/channels/33/22/8',
    },
    { getFilePath: () => path.join(dir, 'flow.yml') }
  );

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/api/v10/channels/22/messages');
  assert.equal(call.headers.authorization, 'Bot bot-token');
  const form = call.body;
  const payload = JSON.parse(form.get('payload_json'));
  assert.deepEqual(payload.attachments, [{ id: 0, filename: 'a.txt' }, { id: 1, filename: 'b.txt' }]);
  assert.deepEqual(payload.message_reference, { message_id: '8', fail_if_not_exists: false });
  assert.equal(await form.get('files[1]').text(), 'B');
  assert.equal(result.link, 'https://discord.com/channels/33/22/10');
});

test('sendMessage needs something to send', async () => {
  await assert.rejects(actions.sendMessage({ botToken, channelId: '22' }), /"content", "embeds" or "files" is required/);
});

test('getMessages pages backwards with before= until maxResults', async () => {
  fetchMock = mockFetch((call) => {
    const before = call.url.searchParams.get('before');
    const start = before ? Number(before) - 1 : 300;
    return { json: Array.from({ length: Number(call.url.searchParams.get('limit')) }, (_, i) => message(String(start - i))) };
  });

  const messages = await actions.getMessages({ botToken, channelId: '22', maxResults: 150 });

  assert.equal(messages.length, 150);
  assert.equal(fetchMock.calls[0].url.searchParams.get('limit'), '100');
  assert.equal(fetchMock.calls[1].url.searchParams.get('before'), '201');
  assert.equal(fetchMock.calls[1].url.searchParams.get('limit'), '50');
  assert.equal(messages[0].author.name, 'Ana');
});

test('addReaction encodes Unicode emoji and turns <:name:id> into name:id', async () => {
  fetchMock = mockFetch(() => ({ status: 204 }));
  await actions.addReaction({ botToken, messageId: 'https://discord.com/channels/33/22/9', emoji: '👍' });
  await actions.addReaction({ botToken, messageId: '9', channelId: '22', emoji: '<:party:123>' });
  assert.equal(fetchMock.calls[0].method, 'PUT');
  assert.equal(fetchMock.calls[0].url.pathname, `/api/v10/channels/22/messages/9/reactions/${encodeURIComponent('👍')}/@me`);
  assert.match(fetchMock.calls[1].url.pathname, /reactions\/party%3A123\/@me$/);
});

test('a message ID without a channel is refused', async () => {
  await assert.rejects(actions.deleteMessage({ botToken, messageId: '9' }), /"channelId" param is required when "messageId" is an ID/);
});

test('listChannels names types and categories, sorted by position', async () => {
  fetchMock = mockFetch(() => ({
    json: [
      { id: '3', name: 'general', type: 0, parent_id: '1', position: 2 },
      { id: '1', name: 'Text', type: 4, position: 0 },
      { id: '4', name: 'ideas', type: 15, parent_id: '1', position: 1 },
    ],
  }));
  const all = await actions.listChannels({ botToken, serverId: '33' });
  assert.deepEqual(all.map((c) => [c.name, c.type, c.category]), [
    ['Text', 'category', null],
    ['ideas', 'forum', 'Text'],
    ['general', 'text', 'Text'],
  ]);
  const text = await actions.listChannels({ botToken, serverId: '33', type: 'text' });
  assert.equal(text.length, 1);
});

test('createThread from a message posts the first message inside it', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/threads') ? { json: { id: '77', name: 'Talk', parent_id: '22', guild_id: '33' } } : { json: message('78') }
  );
  const thread = await actions.createThread({ botToken, messageId: 'https://discord.com/channels/33/22/9', name: 'Talk', content: 'Hi' });
  assert.equal(fetchMock.calls[0].url.pathname, '/api/v10/channels/22/messages/9/threads');
  assert.deepEqual(fetchMock.calls[0].json(), { name: 'Talk', auto_archive_duration: 1440 });
  assert.equal(fetchMock.calls[1].url.pathname, '/api/v10/channels/77/messages');
  assert.equal(thread.link, 'https://discord.com/channels/33/77');
});

test('API errors include Discord\'s message and field errors; 429 is retried once', async () => {
  let calls = 0;
  fetchMock = mockFetch(() => {
    calls += 1;
    return calls === 1
      ? { status: 429, json: { retry_after: 0.01 } }
      : { status: 400, json: { message: 'Invalid Form Body', errors: { content: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH' }] } } } };
  });
  await assert.rejects(actions.sendMessage({ botToken, channelId: '22', content: 'x' }), /Discord API error: 400 .*Invalid Form Body .*BASE_TYPE_MAX_LENGTH/);
  assert.equal(calls, 2);
});
