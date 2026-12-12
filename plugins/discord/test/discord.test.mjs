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

test('editMessage PATCHes only what is given and never pings by default', async () => {
  fetchMock = mockFetch(() => ({ json: message('9', { content: 'New' }) }));
  const result = await actions.editMessage({ botToken, messageId: 'https://discord.com/channels/33/22/9', content: 'New' });
  const [call] = fetchMock.calls;
  assert.equal(call.method, 'PATCH');
  assert.equal(call.url.pathname, '/api/v10/channels/22/messages/9');
  assert.deepEqual(call.json(), { content: 'New', allowed_mentions: { parse: [] } });
  assert.equal(result.link, 'https://discord.com/channels/33/22/9');
});

test('editMessage with "[]" embeds removes them; nothing to change is refused', async () => {
  fetchMock = mockFetch(() => ({ json: message('9') }));
  await actions.editMessage({ botToken, messageId: '9', channelId: '22', embeds: '[]' });
  assert.deepEqual(fetchMock.calls[0].json(), { embeds: [], allowed_mentions: { parse: [] } });
  await assert.rejects(
    actions.editMessage({ botToken, messageId: '9', channelId: '22' }),
    /discord\.editMessage: "content" or "embeds" is required/
  );
});

test('editWebhookMessage PATCHes the webhook message, in a thread when given', async () => {
  fetchMock = mockFetch(() => ({ json: message('9', { webhook_id: '111' }) }));
  await actions.editWebhookMessage({ webhookUrl, messageId: '9', content: 'Done', threadId: 'https://discord.com/channels/33/77' });
  const [call] = fetchMock.calls;
  assert.equal(call.method, 'PATCH');
  assert.equal(call.url.pathname, '/api/v10/webhooks/111/tok-EN_1/messages/9');
  assert.equal(call.url.searchParams.get('thread_id'), '77');
  assert.equal(call.headers.authorization, undefined);
});

test('getMessage reads one message from a link', async () => {
  fetchMock = mockFetch(() => ({ json: message('9', { reactions: [{ emoji: { name: '✅' }, count: 2 }] }) }));
  const result = await actions.getMessage({ botToken, messageId: 'https://discord.com/channels/33/22/9' });
  assert.equal(fetchMock.calls[0].url.pathname, '/api/v10/channels/22/messages/9');
  assert.deepEqual(result.reactions, [{ emoji: '✅', count: 2 }]);
  assert.equal(result.author.name, 'Ana');
});

test('getReactions pages with after= and simplifies the users', async () => {
  fetchMock = mockFetch((call) => {
    const after = Number(call.url.searchParams.get('after') ?? 0);
    const limit = Number(call.url.searchParams.get('limit'));
    const count = after >= 100 ? 20 : limit;
    return { json: Array.from({ length: count }, (_, i) => ({ id: String(after + i + 1), username: `u${after + i + 1}`, bot: after + i === 0 })) };
  });
  const users = await actions.getReactions({ botToken, messageId: 'https://discord.com/channels/33/22/9', emoji: '<:party:123>', maxResults: 500 });
  assert.equal(users.length, 120);
  assert.match(fetchMock.calls[0].url.pathname, /\/channels\/22\/messages\/9\/reactions\/party%3A123$/);
  assert.equal(fetchMock.calls[1].url.searchParams.get('after'), '100');
  assert.deepEqual(users[0], { id: '1', username: 'u1', name: 'u1', bot: true });
});

test('links get the server from a channel lookup when only IDs were passed, once per channel', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { id: '5150', type: 0, guild_id: '33' } } : { json: message('10', { channel_id: '5150' }) }
  );
  const first = await actions.sendMessage({ botToken, channelId: '5150', content: 'Hi' });
  const second = await actions.sendMessage({ botToken, channelId: '5150', content: 'Again' });
  assert.equal(first.link, 'https://discord.com/channels/33/5150/10');
  assert.equal(second.link, 'https://discord.com/channels/33/5150/10');
  assert.deepEqual(fetchMock.calls.map((c) => c.method), ['POST', 'GET', 'POST']);
  assert.equal(fetchMock.calls[1].url.pathname, '/api/v10/channels/5150');
});

test('createChannel finds the category by name and sends the type number and audit reason', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET'
      ? { json: [{ id: '1', name: 'Text Channels', type: 4 }, { id: '3', name: 'general', type: 0 }] }
      : { json: { id: '50', name: 'release-notes', type: 0, parent_id: '1', guild_id: '33' } }
  );
  const channel = await actions.createChannel({ botToken, serverId: '33', name: 'release-notes', category: 'text channels', slowmodeSeconds: 30, reason: 'New release' });
  const post = fetchMock.calls[1];
  assert.equal(post.url.pathname, '/api/v10/guilds/33/channels');
  assert.deepEqual(post.json(), { name: 'release-notes', type: 0, parent_id: '1', rate_limit_per_user: 30 });
  assert.equal(post.headers['x-audit-log-reason'], 'New%20release');
  assert.equal(channel.link, 'https://discord.com/channels/33/50');
  await assert.rejects(actions.createChannel({ botToken, serverId: '33', name: 'x', category: 'Nope' }), /no category named "Nope"\. Categories: Text Channels/);
});

test('updateChannel sends only what changed; "keep" leaves nsfw alone; nothing to change is refused', async () => {
  fetchMock = mockFetch(() => ({ json: { id: '50', name: 'x', type: 0, guild_id: '33' } }));
  await actions.updateChannel({ botToken, channelId: '50', topic: 'none', nsfw: 'keep', slowmodeSeconds: 0 });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.deepEqual(fetchMock.calls[0].json(), { topic: '', rate_limit_per_user: 0 });
  await actions.updateChannel({ botToken, channelId: '50', nsfw: 'no', category: 'none' });
  assert.deepEqual(fetchMock.calls[1].json(), { nsfw: false, parent_id: null });
  await assert.rejects(actions.updateChannel({ botToken, channelId: '50', nsfw: 'keep' }), /nothing to change/);
});

test('deleteChannel and getChannel take links', async () => {
  fetchMock = mockFetch(() => ({ json: { id: '50', name: 'old', type: 0, guild_id: '33', rate_limit_per_user: 5 } }));
  const got = await actions.getChannel({ botToken, channelId: 'https://discord.com/channels/33/50' });
  const deleted = await actions.deleteChannel({ botToken, channelId: 'https://discord.com/channels/33/50' });
  assert.equal(got.slowmodeSeconds, 5);
  assert.equal(got.link, 'https://discord.com/channels/33/50');
  assert.equal(fetchMock.calls[1].method, 'DELETE');
  assert.deepEqual(deleted, { deleted: true, id: '50', name: 'old' });
});

test('listMembers names roles, pages by 1000 and explains a missing intent', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.endsWith('/roles')) return { json: [{ id: '9', name: 'Admin' }] };
    const after = Number(call.url.searchParams.get('after') ?? 0);
    const count = after ? 5 : 1000;
    return { json: Array.from({ length: count }, (_, i) => ({ user: { id: String(after + i + 1), username: `u${after + i + 1}` }, roles: ['9'], nick: i === 0 ? 'Boss' : null, joined_at: '2026-01-01T00:00:00Z' })) };
  });
  const members = await actions.listMembers({ botToken, serverId: '33', maxResults: 2000 });
  assert.equal(members.length, 1005);
  assert.equal(fetchMock.calls[2].url.searchParams.get('after'), '1000');
  assert.deepEqual(members[0].roles, [{ id: '9', name: 'Admin' }]);
  assert.equal(members[0].name, 'Boss');
  fetchMock.restore();

  fetchMock = mockFetch((call) => (call.url.pathname.endsWith('/roles') ? { json: [] } : { status: 403, json: { message: 'Missing Access' } }));
  await assert.rejects(actions.listMembers({ botToken, serverId: '33' }), /Server Members Intent/);
});

test('ban, kick, unban and timeout hit the right endpoints and take mentions', async () => {
  fetchMock = mockFetch(() => ({ status: 204 }));
  await actions.banMember({ botToken, serverId: '33', user: '<@!77>', deleteMessagesHours: 2, reason: 'Spam' });
  await actions.kickMember({ botToken, serverId: '33', user: '77' });
  await actions.unbanMember({ botToken, serverId: '33', user: '77' });
  const timeout = await actions.timeoutMember({ botToken, serverId: '33', user: '77', minutes: 10 });
  await actions.timeoutMember({ botToken, serverId: '33', user: '77', minutes: 0 });
  const [ban, kick, unban, to, lift] = fetchMock.calls;
  assert.deepEqual([ban.method, ban.url.pathname], ['PUT', '/api/v10/guilds/33/bans/77']);
  assert.deepEqual(ban.json(), { delete_message_seconds: 7200 });
  assert.deepEqual([kick.method, kick.url.pathname], ['DELETE', '/api/v10/guilds/33/members/77']);
  assert.deepEqual([unban.method, unban.url.pathname], ['DELETE', '/api/v10/guilds/33/bans/77']);
  assert.equal(to.method, 'PATCH');
  assert.ok(Math.abs(new Date(to.json().communication_disabled_until) - Date.now() - 600000) < 5000);
  assert.equal(timeout.timedOutUntil, to.json().communication_disabled_until);
  assert.deepEqual(lift.json(), { communication_disabled_until: null });
  await assert.rejects(actions.kickMember({ botToken, serverId: '33', user: 'ana' }), /"user" must be a user ID/);
  await assert.rejects(actions.timeoutMember({ botToken, serverId: '33', user: '77', minutes: 50000 }), /0 \(lift the timeout\) to 40320/);
});

test('moderation 403s say what permission and role order are needed', async () => {
  fetchMock = mockFetch(() => ({ status: 403, json: { message: 'Missing Permissions' } }));
  await assert.rejects(actions.kickMember({ botToken, serverId: '33', user: '77' }), /Missing Permissions \(the bot needs the Kick Members permission, and its highest role must be above/);
});

test('addRole and removeRole find the role by name', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: [{ id: '1', name: '@everyone' }, { id: '9', name: 'Verified' }] } : { status: 204 }));
  const added = await actions.addRole({ botToken, serverId: '33', user: '77', role: '@verified' });
  const removed = await actions.removeRole({ botToken, serverId: '33', user: '77', role: '<@&9>' });
  assert.deepEqual([fetchMock.calls[1].method, fetchMock.calls[1].url.pathname], ['PUT', '/api/v10/guilds/33/members/77/roles/9']);
  assert.deepEqual([fetchMock.calls[2].method, fetchMock.calls[2].url.pathname], ['DELETE', '/api/v10/guilds/33/members/77/roles/9']);
  assert.equal(added.added, true);
  assert.equal(removed.removed, true);
  await assert.rejects(actions.addRole({ botToken, serverId: '33', user: '77', role: 'Mods' }), /no role named "Mods"\. Roles: Verified/);
});

test('channel 403s say Manage Channels is needed', async () => {
  fetchMock = mockFetch(() => ({ status: 403, json: { message: 'Missing Permissions' } }));
  await assert.rejects(actions.createChannel({ botToken, serverId: '33', name: 'x' }), /Missing Permissions \(the bot needs the Manage Channels permission/);
  await assert.rejects(actions.deleteChannel({ botToken, channelId: '50' }), /Manage Channels/);
});
