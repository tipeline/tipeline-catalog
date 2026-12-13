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
  await assert.rejects(actions.findUserByEmail({ botToken, email: 'no@x.test', failIfMissing: true }), /nobody in the workspace has the email "no@x.test"/);
});

test('an unknown channel name says what to check', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true, channels: [], response_metadata: {} } }));
  await assert.rejects(actions.sendMessage({ botToken, channel: 'nope', text: 'x' }), /no channel named "nope"/);
});

// ── 1.1.0 ──────────────────────────────────────────────────────────────────

const ok = (extra = {}) => ({ json: { ok: true, ...extra } });

test('sendMessage posts under another name and icon (emoji or URL)', async () => {
  fetchMock = mockFetch(() => ok({ channel: 'C1234567', ts: '1.000001', message: {} }));
  await actions.sendMessage({ botToken, channel: 'C1234567', text: 'Hi', postAs: 'Backups', icon: ':floppy_disk:' });
  assert.equal(fetchMock.calls[0].json().username, 'Backups');
  assert.equal(fetchMock.calls[0].json().icon_emoji, ':floppy_disk:');
  await actions.sendMessage({ botToken, channel: 'C1234567', text: 'Hi', icon: 'https://x.test/a.png' });
  assert.equal(fetchMock.calls[1].json().icon_url, 'https://x.test/a.png');
  assert.equal(fetchMock.calls[1].json().username, undefined);
});

test('the channel name lookup is cached between calls', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.list'
      ? ok({ channels: [{ id: 'C777', name: 'cached-room' }], response_metadata: {} })
      : ok({ channel: 'C777', ts: '1.000001', message: {} })
  );
  await actions.sendMessage({ botToken, channel: '#cached-room', text: 'a' });
  await actions.sendMessage({ botToken, channel: 'cached-room', text: 'b' });
  assert.deepEqual(fetchMock.calls.map(method), ['conversations.list', 'chat.postMessage', 'chat.postMessage']);
});

test('sendEphemeral resolves a person by email and posts into a thread', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'users.lookupByEmail' ? ok({ user: { id: 'U999' } }) : ok({ message_ts: '5.000005' })
  );
  const result = await actions.sendEphemeral({
    botToken,
    channel: 'C1234567',
    user: 'ana@x.test',
    text: 'Only you',
    threadTs: 'https://acme.slack.com/archives/C1234567/p1761400000123456',
  });
  const post = fetchMock.calls[1];
  assert.equal(method(post), 'chat.postEphemeral');
  assert.deepEqual(post.json(), { channel: 'C1234567', user: 'U999', text: 'Only you', thread_ts: '1761400000.123456' });
  assert.deepEqual(result, { channel: 'C1234567', user: 'U999', ts: '5.000005' });
});

test('people params take mentions and refuse what they cannot use', async () => {
  fetchMock = mockFetch(() => ok({ message_ts: '1.1' }));
  await actions.sendEphemeral({ botToken, channel: 'C1234567', user: '<@U0123ABC|ana>', text: 'x' });
  assert.equal(fetchMock.calls[0].json().user, 'U0123ABC');
  await assert.rejects(
    actions.sendEphemeral({ botToken, channel: 'C1234567', user: 'ana', text: 'x' }),
    /"user" must be a member ID/
  );
});

test('scheduleMessage sends post_at in whole seconds and refuses the past', async () => {
  fetchMock = mockFetch(() => ok({ scheduled_message_id: 'Q1', channel: 'C1234567', post_at: 1893456000 }));
  const result = await actions.scheduleMessage({ botToken, channel: 'C1234567', postAt: '2030-01-01T00:00:00Z', text: 'Later' });
  assert.equal(fetchMock.calls[0].json().post_at, 1893456000);
  assert.deepEqual(result, { id: 'Q1', channel: 'C1234567', postAt: '2030-01-01T00:00:00.000Z' });
  await assert.rejects(
    actions.scheduleMessage({ botToken, channel: 'C1234567', postAt: '2020-01-01T00:00:00Z', text: 'x' }),
    /"postAt" must be in the future/
  );
});

test('listScheduledMessages and deleteScheduledMessage', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'chat.scheduledMessages.list'
      ? ok({ scheduled_messages: [{ id: 'Q1', channel_id: 'C1234567', post_at: 1893456000, date_created: 1893450000, text: 'Later' }], response_metadata: {} })
      : ok()
  );
  const list = await actions.listScheduledMessages({ botToken });
  assert.deepEqual(list[0], { id: 'Q1', channel: 'C1234567', postAt: '2030-01-01T00:00:00.000Z', createdAt: new Date(1893450000000).toISOString(), text: 'Later' });
  await actions.deleteScheduledMessage({ botToken, scheduledMessageId: 'Q1', channel: 'C1234567' });
  assert.deepEqual(fetchMock.calls[1].json(), { channel: 'C1234567', scheduled_message_id: 'Q1' });
});

test('getThreadReplies drops the repeated first message, unless asked for once', async () => {
  let page = 0;
  fetchMock = mockFetch(() => {
    page += 1;
    return ok({
      messages: [
        { ts: '1.000001', text: 'parent', reply_count: 3 },
        { ts: `1.00000${page + 1}`, text: `r${page}`, thread_ts: '1.000001' },
      ],
      has_more: page < 2,
      response_metadata: { next_cursor: page < 2 ? 'c1' : '' },
    });
  });
  const replies = await actions.getThreadReplies({ botToken, ts: '1.000001', channel: 'C1234567' });
  assert.deepEqual(replies.map((m) => m.text), ['r1', 'r2']);
  assert.equal(fetchMock.calls[0].url.searchParams.get('ts'), '1.000001');
  assert.equal(fetchMock.calls[1].url.searchParams.get('cursor'), 'c1');

  page = 1;
  const all = await actions.getThreadReplies({
    botToken,
    ts: 'https://acme.slack.com/archives/C1234567/p1000000002000001?thread_ts=1.000001&cid=C1234567',
    includeParent: 'true',
  });
  assert.equal(fetchMock.calls[2].url.searchParams.get('ts'), '1.000001');
  assert.deepEqual(all.map((m) => m.text), ['parent', 'r2']);
});

test('getReactions merges skin tones, returns people, and caches them', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'reactions.get'
      ? ok({
          message: {
            reactions: [
              { name: 'white_check_mark', users: ['U1', 'UBOT'], count: 2 },
              { name: '+1::skin-tone-3', users: ['U2'], count: 1 },
              { name: '+1', users: ['U1'], count: 1 },
            ],
          },
        })
      : ok({ user: { id: call.url.searchParams.get('user'), name: 'n', is_bot: call.url.searchParams.get('user') === 'UBOT' } })
  );
  const checks = await actions.getReactions({ botToken, ts: '1.000001', channel: 'C1234567', emoji: '✅' });
  assert.equal(fetchMock.calls[0].url.searchParams.get('full'), 'true');
  assert.deepEqual(checks.map((u) => [u.id, u.isBot]), [['U1', false], ['UBOT', true]]);

  const thumbs = await actions.getReactions({ botToken, ts: '1.000001', channel: 'C1234567', emoji: ':+1:' });
  assert.deepEqual(thumbs.map((u) => u.id), ['U2', 'U1']);
  // U1 came from the cache: only U2 was looked up the second time.
  assert.deepEqual(fetchMock.calls.slice(3).map((c) => c.url.searchParams.get('user') ?? method(c)), ['reactions.get', 'U2']);

  assert.deepEqual(await actions.getReactions({ botToken, ts: '1.000001', channel: 'C1234567', emoji: 'tada' }), []);
});

test('removeReaction reports removed: false when the reaction was not there', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'no_reaction' } }));
  const result = await actions.removeReaction({ botToken, ts: '1.000001', channel: 'C1234567', emoji: '👀' });
  assert.deepEqual(result, { channel: 'C1234567', ts: '1.000001', emoji: 'eyes', removed: false });
});

test('createChannel cleans the name, sets topic and purpose, and explains name_taken', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.create' ? ok({ channel: { id: 'C555', name: 'release-20-notes', is_private: true, is_member: true } }) : ok()
  );
  const ch = await actions.createChannel({ botToken, name: '#Release 2.0 Notes!', isPrivate: true, topic: 'T', purpose: 'P' });
  assert.deepEqual(fetchMock.calls[0].json(), { name: 'release-20-notes', is_private: true });
  assert.deepEqual(fetchMock.calls.map(method), ['conversations.create', 'conversations.setTopic', 'conversations.setPurpose']);
  assert.equal(ch.topic, 'T');
  assert.equal(ch.purpose, 'P');
  assert.equal(ch.isPrivate, true);

  fetchMock.restore();
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'name_taken' } }));
  await assert.rejects(actions.createChannel({ botToken, name: 'general' }), /a channel named "general" already exists/);
});

test('updateChannel needs something to change, and returns the channel afterwards', async () => {
  await assert.rejects(actions.updateChannel({ botToken, channel: 'C1234567' }), /pass a new "name", "topic" or "purpose"/);
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.info' ? ok({ channel: { id: 'C1234567', name: 'renamed', topic: { value: 'New' } } }) : ok()
  );
  const ch = await actions.updateChannel({ botToken, channel: 'C1234567', name: 'Renamed', topic: 'New' });
  assert.deepEqual(fetchMock.calls.map(method), ['conversations.rename', 'conversations.setTopic', 'conversations.info']);
  assert.equal(fetchMock.calls[0].json().name, 'renamed');
  assert.equal(ch.name, 'renamed');
});

test('archiveChannel ignores already_archived; joinChannel returns the channel', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.archive' ? { json: { ok: false, error: 'already_archived' } } : ok({ channel: { id: 'C1234567', name: 'x' } })
  );
  assert.deepEqual(await actions.archiveChannel({ botToken, channel: 'C1234567' }), { archived: true, channel: 'C1234567' });
  const joined = await actions.joinChannel({ botToken, channel: 'C1234567' });
  assert.equal(joined.isMember, true);
});

test('getChannelMembers pages the IDs and returns people', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'conversations.members'
      ? ok({ members: ['UA1', 'UA2'], response_metadata: {} })
      : ok({ user: { id: call.url.searchParams.get('user'), name: 'p', real_name: 'Person', profile: { email: 'p@x.test' } } })
  );
  const members = await actions.getChannelMembers({ botToken, channel: 'C1234567' });
  assert.deepEqual(members.map((m) => m.id), ['UA1', 'UA2']);
  assert.equal(members[0].email, 'p@x.test');
});

test('inviteToChannel takes a list of emails and IDs and ignores already_in_channel', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'users.lookupByEmail' ? ok({ user: { id: 'U111' } }) : { json: { ok: false, error: 'already_in_channel' } }
  );
  const result = await actions.inviteToChannel({ botToken, channel: 'C1234567', users: 'ana@x.test, U2222222\nU2222222' });
  assert.deepEqual(result.users, ['U111', 'U2222222']);
  assert.deepEqual(fetchMock.calls.at(-1).json(), { channel: 'C1234567', users: 'U111,U2222222', force: true });
});

test('removeFromChannel reports removed: false when they were not in it', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'not_in_channel' } }));
  const result = await actions.removeFromChannel({ botToken, channel: 'C1234567', user: 'U2222222' });
  assert.equal(result.removed, false);
});

test('getUser and listUsers return simple people; listUsers skips bots and deactivated', async () => {
  fetchMock = mockFetch((call) =>
    method(call) === 'users.info'
      ? ok({ user: { id: 'U1', name: 'ana', real_name: 'Ana B', tz: 'Europe/Madrid', profile: { email: 'ana@x.test', display_name: 'ana' } } })
      : ok({
          members: [
            { id: 'U1', name: 'ana', real_name: 'Ana B', profile: {} },
            { id: 'B1', name: 'bot', is_bot: true, profile: {} },
            { id: 'U2', name: 'old', deleted: true, profile: {} },
            { id: 'USLACKBOT', name: 'slackbot', profile: {} },
            { id: 'U3', name: 'bo', real_name: 'Bo C', profile: {} },
          ],
          response_metadata: {},
        })
  );
  const ana = await actions.getUser({ botToken, user: '<@U1>' });
  assert.equal(ana.realName, 'Ana B');
  assert.equal(ana.email, 'ana@x.test');
  const people = await actions.listUsers({ botToken });
  assert.deepEqual(people.map((u) => u.id), ['U1', 'U3']);
  const filtered = await actions.listUsers({ botToken, nameContains: 'ana', includeBots: true });
  assert.deepEqual(filtered.map((u) => u.id), ['U1']);
});

test('getReactions says when the message is gone', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: false, error: 'message_not_found' } }));
  await assert.rejects(
    actions.getReactions({ botToken, ts: '1.000001', channel: 'C1234567', emoji: 'x' }),
    /the message https:\/\/slack.com\/archives\/C1234567\/p1000001 was not found; it was deleted/
  );
});
