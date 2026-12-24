import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const site = { baseUrl: 'https://example.com/', auth: 'Basic dGVzdDp0ZXN0' };
const UUID = '5f3c1a2b-1111-4222-8333-444455556666';
const node = (bundle = 'article', id = UUID, nid = 42) => ({
  type: `node--${bundle}`,
  id,
  attributes: { title: 'Hello', drupal_internal__nid: nid },
});
const index = {
  json: {
    links: {
      self: { href: 'https://example.com/jsonapi' },
      'node--page': { href: 'https://example.com/jsonapi/node/page' },
      'node--article': { href: 'https://example.com/jsonapi/node/article' },
      'taxonomy_term--tags': { href: 'https://example.com/jsonapi/taxonomy_term/tags' },
    },
  },
};
const notFound = { status: 404, json: { errors: [{ title: 'Not Found', detail: 'The requested resource could not be found.' }] } };
let fetchMock;

afterEach(() => fetchMock?.restore());

test('createContent posts a JSON:API document with auth and content type', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: { data: node() } }));

  const result = await actions.createContent({
    ...site,
    contentType: 'article',
    attributes: '{"title": "Hello"}',
  });

  const [call] = fetchMock.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.url.href, 'https://example.com/jsonapi/node/article');
  assert.equal(call.headers.authorization, site.auth);
  assert.equal(call.headers['content-type'], 'application/vnd.api+json');
  assert.deepEqual(call.json(), { data: { type: 'node--article', attributes: { title: 'Hello' } } });
  assert.equal(result.id, UUID);
});

const tag = { type: 'taxonomy_term--tags', id: 'tag-1', attributes: { name: 'News' } };

test('getContent with UUID and content type makes one request', async () => {
  fetchMock = mockFetch(() => ({ json: { data: node(), included: [tag] } }));

  const result = await actions.getContent({ ...site, node: UUID, contentType: 'article', include: 'field_tags' });

  assert.equal(fetchMock.calls.length, 1);
  assert.equal(fetchMock.calls[0].url.pathname, `/jsonapi/node/article/${UUID}`);
  assert.equal(fetchMock.calls[0].url.searchParams.get('include'), 'field_tags');
  assert.equal(result.attributes.title, 'Hello');
  assert.deepEqual(result.included, [tag]);
});

test('getContent returns "included" when it found the node by node ID', async () => {
  fetchMock = mockFetch(() => ({ json: { data: [node()], included: [tag] } }));

  const result = await actions.getContent({ ...site, node: '42', contentType: 'article', include: 'field_tags' });

  assert.equal(fetchMock.calls.length, 1);
  assert.equal(fetchMock.calls[0].url.searchParams.get('include'), 'field_tags');
  assert.equal(result.id, UUID);
  assert.deepEqual(result.included, [tag]);
});

test('getContent adds "included" only when include is set', async () => {
  fetchMock = mockFetch(() => ({ json: { data: node() } }));

  const without = await actions.getContent({ ...site, node: UUID, contentType: 'article' });
  const withEmpty = await actions.getContent({ ...site, node: UUID, contentType: 'article', include: 'field_tags' });

  assert.equal('included' in without, false);
  assert.deepEqual(withEmpty.included, []);
});

test('getContent with a node ID filters by drupal_internal__nid', async () => {
  fetchMock = mockFetch(() => ({ json: { data: [node()] } }));

  const result = await actions.getContent({ ...site, node: '42', contentType: 'article' });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/jsonapi/node/article');
  assert.equal(call.url.searchParams.get('filter[drupal_internal__nid]'), '42');
  assert.equal(fetchMock.calls.length, 1);
  assert.equal(result.id, UUID);
});

test('getContent with a node ID and no content type tries each content type', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/jsonapi') return index;
    if (call.url.pathname === '/jsonapi/node/page') return { json: { data: [] } };
    return { json: { data: [node()] } };
  });

  const result = await actions.getContent({ ...site, node: 42 });

  assert.deepEqual(
    fetchMock.calls.map((c) => c.url.pathname),
    ['/jsonapi', '/jsonapi/node/page', '/jsonapi/node/article']
  );
  assert.equal(result.id, UUID);
});

test('getContent with a UUID and no content type skips the 404s', async () => {
  fetchMock = mockFetch((call) => {
    if (call.url.pathname === '/jsonapi') return index;
    if (call.url.pathname.startsWith('/jsonapi/node/page/')) return notFound;
    return { json: { data: node() } };
  });

  const result = await actions.getContent({ ...site, node: UUID });

  assert.equal(fetchMock.calls.at(-1).url.pathname, `/jsonapi/node/article/${UUID}`);
  assert.equal(result.id, UUID);
});

test('getContent accepts /node/42 links and JSON:API links', async () => {
  fetchMock = mockFetch((call) =>
    call.url.searchParams.has('filter[drupal_internal__nid]') ? { json: { data: [node()] } } : { json: { data: node() } }
  );

  await actions.getContent({ ...site, node: 'https://example.com/es/node/42/edit', contentType: 'article' });
  await actions.getContent({ ...site, node: '/node/42' , contentType: 'article' });
  await actions.getContent({ ...site, node: `https://example.com/jsonapi/node/article/${UUID}` });

  assert.equal(fetchMock.calls[0].url.searchParams.get('filter[drupal_internal__nid]'), '42');
  assert.equal(fetchMock.calls[1].url.searchParams.get('filter[drupal_internal__nid]'), '42');
  assert.equal(fetchMock.calls[2].url.pathname, `/jsonapi/node/article/${UUID}`);
  assert.equal(fetchMock.calls.length, 3);
});

const ALIAS_API = '/jsonapi/path_alias/path_alias';
const aliasRow = (path) => ({ json: { data: [{ type: 'path_alias--path_alias', attributes: { alias: '/blog/hello', path } }] } });

test('getContent resolves a path alias through the path_alias API', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === ALIAS_API ? aliasRow('/node/42') : { json: { data: [node()] } }));

  const result = await actions.getContent({ ...site, node: 'https://example.com/blog/hello/', contentType: 'article' });

  const [lookup, get] = fetchMock.calls;
  assert.equal(lookup.url.searchParams.get('filter[alias]'), '/blog/hello');
  assert.equal(lookup.headers.authorization, site.auth);
  assert.equal(get.url.searchParams.get('filter[drupal_internal__nid]'), '42');
  assert.equal(fetchMock.calls.length, 2);
  assert.equal(result.id, UUID);
});

test('alias lookups leave out the subfolder of baseUrl', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname.endsWith(ALIAS_API) ? aliasRow('/node/42') : { json: { data: [node()] } }));

  await actions.getContent({ baseUrl: 'https://example.com/drupal', auth: site.auth, node: '/blog/hello', contentType: 'article' });

  assert.equal(fetchMock.calls[0].url.pathname, `/drupal${ALIAS_API}`);
  assert.equal(fetchMock.calls[0].url.searchParams.get('filter[alias]'), '/blog/hello');
});

// When the alias API gives nothing (no "administer url aliases"), read the page.
for (const [label, html] of [
  ['shortlink', '<head><link rel="canonical" href="/blog/hello" /><link rel="shortlink" href="https://example.com/node/42" /></head>'],
  [
    'full-view article',
    '<body class="path-node"><article data-history-node-id="7" class="node node--view-mode-teaser"></article><article data-history-node-id="42" class="node node--type-hotel node--view-mode-full clearfix"></article></body>',
  ],
  ['body class', '<body class="layout-one-sidebar page-node-42 path-node node--type-hotel"><a href="/node/7">x</a></body>'],
]) {
  test(`getContent resolves a path alias from the page: ${label}`, async () => {
    fetchMock = mockFetch((call) => {
      if (call.url.pathname === ALIAS_API) return { json: { data: [] } };
      if (call.url.pathname === '/blog/hello') return { text: `<html>${html}</html>` };
      return { json: { data: [node()] } };
    });

    const result = await actions.getContent({ ...site, node: 'https://example.com/blog/hello', contentType: 'article' });

    assert.equal(fetchMock.calls[1].headers.authorization, site.auth);
    assert.equal(fetchMock.calls[2].url.searchParams.get('filter[drupal_internal__nid]'), '42');
    assert.equal(result.id, UUID);
  });
}

test('an alias with no node behind it says what was tried', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === ALIAS_API ? { status: 403, text: '' } : { text: '<html><body class="path-frontpage"></body></html>' }
  );

  await assert.rejects(
    actions.getContent({ ...site, node: 'https://example.com/about' }),
    /couldn't find the node behind https:\/\/example\.com\/about: the path_alias API gave nothing .*"administer url aliases"/
  );
});

test('getContent keeps the subfolder of baseUrl for relative paths', async () => {
  fetchMock = mockFetch(() => ({ json: { data: [node()] } }));

  await actions.getContent({ baseUrl: 'https://example.com/drupal', auth: site.auth, node: '/node/42', contentType: 'article' });

  assert.equal(fetchMock.calls[0].url.pathname, '/drupal/jsonapi/node/article');
});

test('getContent refuses URLs on another host and unreadable values', async () => {
  fetchMock = mockFetch(() => ({ json: {} }));

  await assert.rejects(
    actions.getContent({ ...site, node: 'https://evil.example.org/node/42' }),
    /not on the site in "baseUrl"/
  );
  await assert.rejects(actions.getContent({ ...site, node: 'my post' }), /must be a node ID/);
  await assert.rejects(actions.getContent({ ...site }), /drupal\.getContent: "node" param is required/);
  assert.equal(fetchMock.calls.length, 0);
});

test('a wrong content type names the real ones', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === '/jsonapi' ? index : { status: 404, text: '' }));

  await assert.rejects(
    actions.getContent({ ...site, node: '42', contentType: 'Article' }),
    /the site has no content type "Article"\. Use its machine name: page, article/
  );
});

test('a missing node says what was looked for', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === '/jsonapi' ? index : { json: { data: [] } }));

  await assert.rejects(
    actions.getContent({ ...site, node: '99' }),
    /no node with node ID 99 in any content type \(page, article\)/
  );
});

test('no JSON:API at the base URL is explained', async () => {
  fetchMock = mockFetch(() => ({ status: 404, text: '' }));

  await assert.rejects(actions.getContent({ ...site, node: '42' }), /no JSON:API at https:\/\/example\.com\/jsonapi/);
});

test('API errors carry the status, provider message, method and URL', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === '/jsonapi' ? index : { status: 403, json: { errors: [{ title: 'Forbidden', detail: 'No access.' }] } }
  );

  await assert.rejects(
    actions.getContent({ ...site, node: UUID, contentType: 'article' }),
    (error) => {
      assert.equal(
        error.message,
        `Drupal API error: 403 Forbidden - No access. (GET https://example.com/jsonapi/node/article/${UUID})`
      );
      return true;
    }
  );

  fetchMock.restore();
  fetchMock = mockFetch(() => ({ status: 500, text: '' }));
  await assert.rejects(actions.apiCall({ ...site, path: '/x' }), /500 Internal Server Error - \(empty response\) \(GET https:\/\/example\.com\/x\)/);
});

test('updateContent resolves a node ID and PATCHes by UUID', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'PATCH' ? { json: { data: node() } } : { json: { data: [node()] } }
  );

  await actions.updateContent({ ...site, node: '42', contentType: 'article', attributes: { title: 'New' } });

  const patch = fetchMock.calls[1];
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.url.pathname, `/jsonapi/node/article/${UUID}`);
  assert.deepEqual(patch.json(), { data: { type: 'node--article', id: UUID, attributes: { title: 'New' } } });
});

test('updateContent needs attributes or relationships', async () => {
  await assert.rejects(
    actions.updateContent({ ...site, node: UUID, contentType: 'article' }),
    /at least one of "attributes" or "relationships" is required/
  );
});

test('deleteContent finds the content type and returns what it deleted', async () => {
  fetchMock = mockFetch((call) => {
    if (call.method === 'DELETE') return { status: 204 };
    if (call.url.pathname === '/jsonapi') return index;
    if (call.url.pathname.startsWith('/jsonapi/node/page/')) return notFound;
    return { json: { data: node() } };
  });

  const result = await actions.deleteContent({ ...site, node: UUID });

  assert.equal(fetchMock.calls.at(-1).method, 'DELETE');
  assert.equal(fetchMock.calls.at(-1).url.pathname, `/jsonapi/node/article/${UUID}`);
  assert.deepEqual(result, { uuid: UUID, contentType: 'article', deleted: true });
});

test('apiCall sends the method, headers and an object body as JSON', async () => {
  fetchMock = mockFetch(() => ({ json: { ok: true }, headers: { 'content-type': 'application/vnd.api+json' } }));

  const result = await actions.apiCall({
    ...site,
    method: 'POST',
    path: '/jsonapi/node/article',
    headers: '{"X-Test": "1"}',
    body: { data: {} },
  });

  const [call] = fetchMock.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['x-test'], '1');
  assert.equal(call.body, '{"data":{}}');
  assert.deepEqual(result, { ok: true });
  await assert.rejects(actions.apiCall({ ...site, path: '/x', body: 'x' }), /cannot carry a body/);
});

test('returnErrors returns what Drupal refused instead of failing', async () => {
  fetchMock = mockFetch(() => ({
    status: 422,
    json: { errors: [{ title: 'Unprocessable Content', detail: 'title: This value should not be null.' }] },
  }));

  const result = await actions.createContent({
    ...site,
    contentType: 'article',
    attributes: { body: { value: 'x' } },
    returnErrors: 'true',
  });

  assert.equal(result.status, 422);
  assert.match(result.error, /^Drupal API error: 422 [A-Za-z ]+ - title: This value should not be null\. \(POST /);
});

test('returnErrors covers a missing node and a site that does not answer', async () => {
  fetchMock = mockFetch(() => ({ json: { data: [] } }));
  const missing = await actions.updateContent({
    ...site,
    node: '42',
    contentType: 'article',
    attributes: { title: 'x' },
    returnErrors: true,
  });
  assert.equal(missing.status, 404);
  assert.match(missing.error, /no node with node ID 42 in content type "article"/);

  fetchMock.restore();
  fetchMock = mockFetch(() => {
    throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND example.com') });
  });
  const down = await actions.apiCall({ ...site, path: '/jsonapi', returnErrors: true });
  assert.deepEqual(down, {
    status: 0,
    error: 'Drupal API error: no answer from the site - getaddrinfo ENOTFOUND example.com (GET https://example.com/jsonapi)',
  });
  await assert.rejects(actions.apiCall({ ...site, path: '/jsonapi' }), /no answer from the site/);
});

test('returnErrors still fails on wrong params', async () => {
  await assert.rejects(
    actions.updateContent({ ...site, node: 'not a node', contentType: 'article', attributes: {}, returnErrors: true }),
    /"node" must be a node ID/
  );
  await assert.rejects(actions.createContent({ ...site, returnErrors: true }), /"contentType" param is required/);
});
