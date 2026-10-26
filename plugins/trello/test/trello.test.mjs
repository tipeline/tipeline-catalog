import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const auth = { apiKey: 'key1', token: 'tok1' };
let fetchMock;

afterEach(() => fetchMock?.restore());

const LIST_ID = 'a'.repeat(24);
const LABEL_ID = 'b'.repeat(24);
const MEMBER_ID = 'c'.repeat(24);
const card = { id: 'd'.repeat(24), name: 'Call', idList: LIST_ID, idBoard: 'B1', labels: [{ name: 'urgent', color: 'red' }], url: 'https://trello.com/c/Xy12/1-call' };

test('auth goes in the Authorization header, not the URL', async () => {
  fetchMock = mockFetch(() => ({ json: [] }));
  await actions.listBoards(auth);
  const [call] = fetchMock.calls;
  assert.equal(call.headers.authorization, 'OAuth oauth_consumer_key="key1", oauth_token="tok1"');
  assert.equal(call.url.searchParams.get('key'), null);
  assert.equal(call.url.searchParams.get('filter'), 'open');
});

test('createCard finds the list by name on a board link, and labels and members by name', async () => {
  fetchMock = mockFetch((call) => {
    const p = call.url.pathname;
    if (p === '/1/boards/AbC123/lists') return { json: [{ id: LIST_ID, name: 'To Do' }] };
    if (p === `/1/lists/${LIST_ID}`) return { json: { idBoard: 'B1' } };
    if (p === '/1/boards/B1/labels') return { json: [{ id: LABEL_ID, name: 'Urgent', color: 'red' }, { id: 'e'.repeat(24), name: '', color: 'green' }] };
    if (p === '/1/boards/B1/members') return { json: [{ id: MEMBER_ID, username: 'ana', fullName: 'Ana B' }] };
    return { json: card };
  });

  const result = await actions.createCard({
    ...auth,
    board: 'https://trello.com/b/AbC123/my-board',
    list: 'to do',
    name: 'Call',
    labels: 'urgent, green',
    members: '@ana',
    due: '2026-11-01T10:00:00Z',
  });

  const post = fetchMock.calls.at(-1);
  assert.equal(post.method, 'POST');
  assert.deepEqual(post.json(), {
    idList: LIST_ID,
    name: 'Call',
    due: '2026-11-01T10:00:00.000Z',
    idLabels: `${LABEL_ID},${'e'.repeat(24)}`,
    idMembers: MEMBER_ID,
  });
  assert.deepEqual(result.labels, ['urgent']);
});

test('an unknown list name lists the real ones', async () => {
  fetchMock = mockFetch(() => ({ json: [{ id: LIST_ID, name: 'To Do' }, { id: 'f'.repeat(24), name: 'Done' }] }));
  await assert.rejects(actions.createCard({ ...auth, board: 'B1', list: 'Doing', name: 'x' }), /no list named "Doing" on the board \(lists: To Do, Done\)/);
  await assert.rejects(actions.createCard({ ...auth, list: 'Doing', name: 'x' }), /"board" is required to find the list named "Doing"/);
});

test('updateCard handles three-way switches and refuses an empty update', async () => {
  fetchMock = mockFetch(() => ({ json: card }));
  await actions.updateCard({ ...auth, card: 'https://trello.com/c/Xy12/1-call', dueComplete: 'yes', archived: 'unchanged', clearDue: true });
  const [call] = fetchMock.calls;
  assert.equal(call.method, 'PUT');
  assert.equal(call.url.pathname, '/1/cards/Xy12');
  assert.deepEqual(call.json(), { dueComplete: true, due: null });
  await assert.rejects(actions.updateCard({ ...auth, card: 'Xy12', dueComplete: 'unchanged' }), /nothing to change/);
});

test('moveCard looks up the card\'s board to find the list by name', async () => {
  fetchMock = mockFetch((call) => {
    if (call.method === 'GET' && call.url.pathname === '/1/cards/Xy12') return { json: { idBoard: 'B1' } };
    if (call.url.pathname === '/1/boards/B1/lists') return { json: [{ id: LIST_ID, name: 'Done' }] };
    return { json: card };
  });
  await actions.moveCard({ ...auth, card: 'Xy12', list: 'Done' });
  assert.deepEqual(fetchMock.calls.at(-1).json(), { idList: LIST_ID, pos: 'top' });
});

test('addChecklist adds items one per line, [x] checked', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/checklists')
      ? { json: { id: 'CL1', name: 'Launch' } }
      : { json: { id: 'I', name: call.url.searchParams.get('name'), state: call.url.searchParams.get('checked') === 'true' ? 'complete' : 'incomplete' } }
  );
  const result = await actions.addChecklist({ ...auth, card: 'Xy12', name: 'Launch', items: 'Write post, with a comma\n[x] Book room' });
  assert.deepEqual(result.items.map((i) => [i.name, i.done]), [
    ['Write post, with a comma', false],
    ['Book room', true],
  ]);
});

test('deleteCard archives unless permanent', async () => {
  fetchMock = mockFetch(() => ({ json: {} }));
  const archived = await actions.deleteCard({ ...auth, card: 'Xy12' });
  assert.equal(fetchMock.calls[0].method, 'PUT');
  assert.deepEqual(fetchMock.calls[0].json(), { closed: true });
  assert.equal(archived.archived, true);
  await actions.deleteCard({ ...auth, card: 'Xy12', permanent: 'true' });
  assert.equal(fetchMock.calls[1].method, 'DELETE');
});

test('Trello\'s plain-text errors come through', async () => {
  fetchMock = mockFetch(() => ({ status: 401, text: 'invalid token' }));
  await assert.rejects(actions.listBoards(auth), /Trello API error: 401 .*invalid token/);
  await assert.rejects(actions.listBoards({ apiKey: 'k' }), /trello\.listBoards: "token" param is required/);
});
