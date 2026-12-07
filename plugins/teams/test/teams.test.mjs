import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const accessToken = 'ms-token';
const TEAM = '11111111-2222-3333-4444-555555555555';
const CHANNEL = '19:abc123@thread.tacv2';
let fetchMock;

afterEach(() => fetchMock?.restore());

const path = (call) => decodeURIComponent(call.url.pathname).replace('/v1.0', '');
const posted = { id: '1761400000000', createdDateTime: '2026-10-25T10:00:00Z', webUrl: 'https://teams/x', body: { content: 'Hi<br>there' }, from: { user: { displayName: 'Me' } } };

test('sendChannelMessage finds the team and channel by name and escapes text', async () => {
  fetchMock = mockFetch((call) => {
    if (path(call) === '/me/joinedTeams') return { json: { value: [{ id: TEAM, displayName: 'Marketing' }] } };
    if (path(call) === `/teams/${TEAM}/channels`) return { json: { value: [{ id: CHANNEL, displayName: 'General' }] } };
    return { status: 201, json: posted };
  });

  const result = await actions.sendChannelMessage({ accessToken, team: 'marketing', channel: '#general', text: 'Sales <up>\n& rising', subject: 'Numbers', importance: 'high' });

  const post = fetchMock.calls.at(-1);
  assert.equal(path(post), `/teams/${TEAM}/channels/${CHANNEL}/messages`);
  assert.equal(post.headers.authorization, 'Bearer ms-token');
  assert.deepEqual(post.json(), {
    body: { contentType: 'html', content: 'Sales &lt;up&gt;<br>&amp; rising' },
    subject: 'Numbers',
    importance: 'high',
  });
  assert.equal(result.text, 'Hi\nthere');
  assert.equal(result.teamId, TEAM);
});

test('a channel link carries the team, so no lookups are needed', async () => {
  fetchMock = mockFetch(() => ({ json: posted }));
  const link = `https://teams.microsoft.com/l/channel/${encodeURIComponent(CHANNEL)}/General?groupId=${TEAM}&tenantId=t`;
  await actions.sendChannelMessage({ accessToken, channel: link, html: '<b>Hi</b>' });
  assert.equal(fetchMock.calls.length, 1);
  assert.equal(path(fetchMock.calls[0]), `/teams/${TEAM}/channels/${CHANNEL}/messages`);
  assert.deepEqual(fetchMock.calls[0].json().body, { contentType: 'html', content: '<b>Hi</b>' });
});

test('replyToChannelMessage from a reply link goes to the parent thread', async () => {
  fetchMock = mockFetch(() => ({ json: posted }));
  const link = `https://teams.microsoft.com/l/message/${encodeURIComponent(CHANNEL)}/222?tenantId=t&groupId=${TEAM}&parentMessageId=111&teamName=M`;
  await actions.replyToChannelMessage({ accessToken, message: link, text: 'Re' });
  assert.equal(path(fetchMock.calls[0]), `/teams/${TEAM}/channels/${CHANNEL}/messages/111/replies`);
});

test('sendChatMessage to an email opens a 1:1 chat first', async () => {
  fetchMock = mockFetch((call) => {
    if (path(call) === '/me') return { json: { id: 'ME' } };
    if (path(call) === '/chats') return { status: 201, json: { id: '19:chat@unq.gbl.spaces' } };
    return { status: 201, json: { ...posted, chatId: '19:chat@unq.gbl.spaces' } };
  });
  const result = await actions.sendChatMessage({ accessToken, to: 'ana@contoso.com', text: 'Hi' });
  const create = fetchMock.calls[1].json();
  assert.equal(create.chatType, 'oneOnOne');
  assert.deepEqual(create.members.map((m) => m['user@odata.bind']), [
    "https://graph.microsoft.com/v1.0/users('ME')",
    "https://graph.microsoft.com/v1.0/users('ana%40contoso.com')",
  ]);
  assert.equal(path(fetchMock.calls[2]), '/chats/19:chat@unq.gbl.spaces/messages');
  assert.equal(result.chatId, '19:chat@unq.gbl.spaces');
});

test('unknown team and channel names list the real ones', async () => {
  fetchMock = mockFetch((call) =>
    path(call) === '/me/joinedTeams' ? { json: { value: [{ id: TEAM, displayName: 'Marketing' }] } } : { json: { value: [{ id: CHANNEL, displayName: 'General' }] } }
  );
  await assert.rejects(actions.listChannels({ accessToken, team: 'Sales' }), /not in a team named "Sales" \(teams: Marketing\)/);
  await assert.rejects(actions.sendChannelMessage({ accessToken, team: TEAM, channel: 'Random', text: 'x' }), /no channel named "Random" in the team \(channels: General\)/);
});

test('listChats pages and simplifies members', async () => {
  fetchMock = mockFetch(() => ({ json: { value: [{ id: 'c1', chatType: 'oneOnOne', members: [{ displayName: 'Ana', email: 'ana@x' }] }] } }));
  const chats = await actions.listChats({ accessToken });
  assert.equal(fetchMock.calls[0].url.searchParams.get('$expand'), 'members');
  assert.deepEqual(chats[0].members, [{ name: 'Ana', email: 'ana@x' }]);
});

test('sending needs text or HTML', async () => {
  fetchMock = mockFetch(() => ({ json: posted }));
  await assert.rejects(actions.sendChatMessage({ accessToken, to: '19:x@thread.v2' }), /teams\.sendChatMessage: "text" param is required/);
});

test('message text has no tags left, even nested ones', async () => {
  fetchMock = mockFetch(() => ({ json: { ...posted, body: { content: '<p>Hi <scr<b></b>ipt>x</scr<b></b>ipt></p>' } } }));
  const link = `https://teams.microsoft.com/l/channel/${encodeURIComponent(CHANNEL)}/General?groupId=${TEAM}&tenantId=t`;
  const result = await actions.sendChannelMessage({ accessToken, channel: link, text: 'Hi' });
  assert.equal(result.text, 'Hi x');
});
