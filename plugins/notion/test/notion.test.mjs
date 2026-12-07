import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'ntn_test';
let fetchMock;

afterEach(() => fetchMock?.restore());

const DB_HEX = '1a2b3c4d5e6f40718293a4b5c6d7e8f9';
const DB_ID = '1a2b3c4d-5e6f-4071-8293-a4b5c6d7e8f9';
const DB_URL = `https://www.notion.so/acme/${DB_HEX}?v=00112233445566778899aabbccddeeff`;
const DS_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const schema = {
  object: 'data_source',
  id: DS_ID,
  properties: {
    Name: { type: 'title' },
    Status: { type: 'status' },
    Tags: { type: 'multi_select' },
    Due: { type: 'date' },
    Done: { type: 'checkbox' },
    Amount: { type: 'number' },
    Notes: { type: 'rich_text' },
  },
};

const notionPage = {
  object: 'page',
  id: 'p1',
  url: 'https://www.notion.so/Call-Ana-p1',
  created_time: '2026-10-25T10:00:00.000Z',
  last_edited_time: '2026-10-25T11:00:00.000Z',
  in_trash: false,
  properties: {
    Name: { type: 'title', title: [{ plain_text: 'Call ' }, { plain_text: 'Ana' }] },
    Status: { type: 'status', status: { name: 'Done' } },
    Tags: { type: 'multi_select', multi_select: [{ name: 'a' }, { name: 'b' }] },
    Due: { type: 'date', date: { start: '2026-11-01', end: null } },
    Done: { type: 'checkbox', checkbox: true },
    Amount: { type: 'number', number: 12 },
    Owner: { type: 'people', people: [{ id: 'u1', name: 'Bo' }] },
    Total: { type: 'formula', formula: { type: 'number', number: 24 } },
    Ref: { type: 'unique_id', unique_id: { prefix: 'T', number: 7 } },
  },
};

// Answers a database lookup, its data source schema, and whatever else `rest` handles.
function notionApi(rest) {
  return (call) => {
    if (call.url.pathname === `/v1/databases/${DB_ID}`) return { json: { object: 'database', data_sources: [{ id: DS_ID, name: 'Tasks' }] } };
    if (call.url.pathname === `/v1/data_sources/${DS_ID}`) return { json: schema };
    return rest(call);
  };
}

test('queryDatabase finds the data source from a database link and flattens properties', async () => {
  fetchMock = mockFetch(notionApi(() => ({ json: { results: [notionPage], has_more: false } })));

  const rows = await actions.queryDatabase({ token, database: DB_URL, filter: '{"Status": "Done", "Tags": "a"}', sorts: 'Due desc, Name' });

  const query = fetchMock.calls[2];
  assert.equal(query.headers['notion-version'], '2026-03-11');
  assert.equal(query.url.pathname, `/v1/data_sources/${DS_ID}/query`);
  assert.deepEqual(query.json(), {
    filter: { and: [{ property: 'Status', status: { equals: 'Done' } }, { property: 'Tags', multi_select: { contains: 'a' } }] },
    sorts: [
      { property: 'Due', direction: 'descending' },
      { property: 'Name', direction: 'ascending' },
    ],
    page_size: 100,
  });
  assert.deepEqual(rows[0].properties, {
    Name: 'Call Ana',
    Status: 'Done',
    Tags: ['a', 'b'],
    Due: '2026-11-01',
    Done: true,
    Amount: 12,
    Owner: ['Bo'],
    Total: 24,
    Ref: 'T-7',
  });
  assert.equal(rows[0].title, 'Call Ana');
});

test('queryDatabase passes a Notion filter through and pages with the cursor', async () => {
  let n = 0;
  fetchMock = mockFetch(
    notionApi(() => {
      n += 1;
      return { json: { results: [{ ...notionPage, id: `p${n}` }], has_more: n < 3, next_cursor: `c${n}` } };
    })
  );
  const filter = { property: 'Due', date: { before: '2026-11-01' } };
  const rows = await actions.queryDatabase({ token, database: DB_ID, filter, maxResults: 2 });
  assert.equal(rows.length, 2);
  assert.deepEqual(fetchMock.calls[2].json().filter, filter);
  assert.equal(fetchMock.calls[3].json().start_cursor, 'c1');
});

test('a data source ID works where a database is expected', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname.startsWith('/v1/databases/')) return { status: 404, json: { message: 'Could not find database' } };
    if (call.url.pathname === `/v1/data_sources/${DS_ID}`) return { json: schema };
    return { json: { results: [], has_more: false } };
  });
  await actions.queryDatabase({ token, database: DS_ID });
  assert.equal(fetchMock.calls[2].url.pathname, `/v1/data_sources/${DS_ID}/query`);
});

test('createPage in a database converts plain values by type and sends Markdown', async () => {
  fetchMock = mockFetch(notionApi(() => ({ json: notionPage })));

  await actions.createPage({
    token,
    parent: DB_URL,
    title: 'Call Ana',
    properties: { Status: 'Not started', Tags: 'a, b', Due: '2026-11-01', Done: 'false', Amount: '12', Notes: 'x' },
    content: '# Plan\n- [ ] Quote',
    icon: '📞',
  });

  const body = fetchMock.calls[2].json();
  assert.deepEqual(body.parent, { type: 'data_source_id', data_source_id: DS_ID });
  assert.deepEqual(body.properties, {
    Status: { status: { name: 'Not started' } },
    Tags: { multi_select: [{ name: 'a' }, { name: 'b' }] },
    Due: { date: { start: '2026-11-01' } },
    Done: { checkbox: false },
    Amount: { number: 12 },
    Notes: { rich_text: [{ type: 'text', text: { content: 'x' } }] },
    Name: { title: [{ type: 'text', text: { content: 'Call Ana' } }] },
  });
  assert.equal(body.markdown, '# Plan\n- [ ] Quote');
  assert.deepEqual(body.icon, { type: 'emoji', emoji: '📞' });
});

test('createPage refuses an unknown property, naming the real ones', async () => {
  fetchMock = mockFetch(notionApi(() => ({ json: notionPage })));
  await assert.rejects(
    actions.createPage({ token, parent: DB_ID, properties: { Stauts: 'x' } }),
    /no property named "Stauts" \(properties: Name, Status, Tags/
  );
});

test('createPage under a page uses page_id and only a title', async () => {
  const PAGE_HEX = 'ffffffffffff4fffbfffffffffffffff';
  fetchMock = mockFetch((call) => {
    if (call.method === 'GET') return { status: 400, json: { message: 'is a page, not a database' } };
    return { json: notionPage };
  });
  await actions.createPage({ token, parent: `https://www.notion.so/My-notes-${PAGE_HEX}`, title: 'Sub', content: 'Hi' });
  const body = fetchMock.calls.at(-1).json();
  assert.deepEqual(body.parent, { type: 'page_id', page_id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
  assert.deepEqual(body.properties, { title: { title: [{ type: 'text', text: { content: 'Sub' } }] } });
});

test('updatePage uses the page\'s own property types', async () => {
  fetchMock = mockFetch(() => ({ json: notionPage }));
  await actions.updatePage({ token, page: DB_ID, properties: '{"Status": "Done", "Done": true}' });
  const [get, patch] = fetchMock.calls;
  assert.equal(get.method, 'GET');
  assert.equal(patch.method, 'PATCH');
  assert.deepEqual(patch.json(), { properties: { Status: { status: { name: 'Done' } }, Done: { checkbox: true } } });
});

test('getPageContent reads the Markdown endpoint; text strips marks', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/markdown')
      ? { json: { object: 'page_markdown', markdown: '# Plan\n- [ ] **Quote** [link](https://x)', truncated: false } }
      : { json: notionPage }
  );
  const md = await actions.getPageContent({ token, page: DB_ID });
  assert.equal(md.content, '# Plan\n- [ ] **Quote** [link](https://x)');
  assert.equal(md.properties.Status, 'Done');
  const text = await actions.getPageContent({ token, page: DB_ID, format: 'text' });
  assert.equal(text.content, 'Plan\n- Quote link');
});

test('appendContent inserts at the end, start, or replaces', async () => {
  fetchMock = mockFetch(() => ({ json: { markdown: 'all' } }));
  await actions.appendContent({ token, page: DB_ID, content: 'More' });
  await actions.appendContent({ token, page: DB_ID, content: 'New', mode: 'replace' });
  assert.equal(fetchMock.calls[0].url.pathname, `/v1/pages/${DB_ID}/markdown`);
  assert.deepEqual(fetchMock.calls[0].json(), { type: 'insert_content', insert_content: { content: 'More', position: { type: 'end' } } });
  assert.deepEqual(fetchMock.calls[1].json(), { type: 'replace_content', replace_content: { new_str: 'New' } });
});

test('archivePage sets in_trash, and restore clears it', async () => {
  fetchMock = mockFetch(() => ({ json: { ...notionPage, in_trash: true } }));
  await actions.archivePage({ token, page: DB_ID });
  await actions.archivePage({ token, page: DB_ID, restore: 'true' });
  assert.deepEqual(fetchMock.calls[0].json(), { in_trash: true });
  assert.deepEqual(fetchMock.calls[1].json(), { in_trash: false });
});

test('search maps data sources to "database" and filters by type', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      results: [{ object: 'data_source', id: DS_ID, title: [{ plain_text: 'Tasks' }], parent: { database_id: DB_ID }, last_edited_time: 't' }],
      has_more: false,
    },
  }));
  const found = await actions.search({ token, query: 'Tasks', type: 'database' });
  assert.deepEqual(fetchMock.calls[0].json().filter, { property: 'object', value: 'data_source' });
  assert.deepEqual(found[0], { id: DS_ID, type: 'database', title: 'Tasks', url: null, databaseId: DB_ID, lastEditedTime: 't' });
});

test('a database the integration cannot see says to share it', async () => {
  fetchMock = mockFetch(() => ({ status: 404, json: { message: 'Could not find' } }));
  await assert.rejects(actions.queryDatabase({ token, database: DB_ID }), /share the database with your integration/);
  await assert.rejects(actions.queryDatabase({ token, database: 'not a link' }), /"database" must be a Notion link or ID/);
});

test('sorts read multi-word names and long directions', async () => {
  fetchMock = mockFetch(notionApi(() => ({ json: { results: [], has_more: false } })));
  await actions.queryDatabase({ token, database: DB_URL, sorts: 'Due Date descending, Name ascending, Done' });
  assert.deepEqual(fetchMock.calls[2].json().sorts, [
    { property: 'Due Date', direction: 'descending' },
    { property: 'Name', direction: 'ascending' },
    { property: 'Done', direction: 'ascending' },
  ]);
});

test('getPageContent as text leaves no tags, even nested ones', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/markdown')
      ? { json: { object: 'page_markdown', markdown: 'A <scr<b></b>ipt>x', truncated: false } }
      : { json: notionPage }
  );
  const text = await actions.getPageContent({ token, page: DB_ID, format: 'text' });
  assert.equal(text.content, 'A x');
});
