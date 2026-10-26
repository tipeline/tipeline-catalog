import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'pat-test';
let fetchMock;

afterEach(() => fetchMock?.restore());

const contact = (id, props = {}) => ({ id, properties: { email: 'ana@x.test', firstname: 'Ana', ...props }, createdAt: 'c', updatedAt: 'u', archived: false });

const pipelines = {
  results: [
    { id: 'default', label: 'Sales Pipeline', stages: [{ id: 'appointmentscheduled', label: 'Appointment scheduled' }, { id: 'closedwon', label: 'Closed won' }] },
    { id: '777', label: 'Renewals', stages: [{ id: '888', label: 'Closed won' }] },
  ],
};

test('searchContacts posts to the versioned search path with filters and pages with after', async () => {
  let n = 0;
  fetchMock = mockFetch((call) => {
    n += 1;
    const limit = call.json().limit;
    return { json: { results: Array.from({ length: limit }, (_, i) => contact(String(n * 1000 + i))), paging: { next: { after: `a${n}` } } } };
  });

  const results = await actions.searchContacts({
    token,
    query: 'ana',
    filters: '{"lifecyclestage": "lead", "createdate": {"gte": "2026-01-01"}, "phone": {"has": true}}',
    maxResults: 250,
  });

  const [first, second] = fetchMock.calls;
  assert.equal(first.url.pathname, '/crm/objects/2026-09/contacts/search');
  assert.equal(first.headers.authorization, 'Bearer pat-test');
  const body = first.json();
  assert.equal(body.query, 'ana');
  assert.deepEqual(body.filterGroups, [
    {
      filters: [
        { propertyName: 'lifecyclestage', operator: 'EQ', value: 'lead' },
        { propertyName: 'createdate', operator: 'GTE', value: '2026-01-01' },
        { propertyName: 'phone', operator: 'HAS_PROPERTY' },
      ],
    },
  ]);
  assert.equal(body.limit, 200);
  assert.ok(body.properties.includes('email'));
  assert.equal(second.json().after, 'a1');
  assert.equal(second.json().limit, 50);
  assert.equal(results.length, 250);
  assert.equal(results[0].firstname, 'Ana');
});

test('createOrUpdateContact upserts by email', async () => {
  fetchMock = mockFetch(() => ({ json: { results: [{ ...contact('5'), new: true }] } }));
  const result = await actions.createOrUpdateContact({ token, email: 'ana@x.test', firstname: 'Ana', properties: { phone: 600, vip: true } });
  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/crm/objects/2026-09/contacts/batch/upsert');
  assert.deepEqual(call.json(), {
    inputs: [{ idProperty: 'email', id: 'ana@x.test', properties: { phone: '600', vip: 'true', firstname: 'Ana', email: 'ana@x.test' } }],
  });
  assert.equal(result.id, '5');
  assert.equal(result.new, true);
});

test('getContact by email uses idProperty, and returns null when missing', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname.endsWith('ana%40x.test') || call.url.pathname.endsWith('ana@x.test') ? { json: contact('5') } : { status: 404, json: { message: 'Not found' } }));
  const found = await actions.getContact({ token, contact: 'ana@x.test' });
  assert.equal(fetchMock.calls[0].url.searchParams.get('idProperty'), 'email');
  assert.equal(found.id, '5');
  assert.equal(await actions.getContact({ token, contact: 'https://app.hubspot.com/contacts/1/record/0-1/999' }), null);
  assert.match(fetchMock.calls[1].url.pathname, /contacts\/999$/);
});

test('createDeal resolves the stage label and links the contact by email', async () => {
  fetchMock = mockFetch((call) => {
    const p = call.url.pathname;
    if (p === '/crm/pipelines/2026-09/deals') return { json: pipelines };
    if (p === '/crm/objects/2026-09/deals' && call.method === 'POST') return { status: 201, json: { id: '42', properties: { dealname: 'Site' } } };
    if (p.startsWith('/crm/objects/2026-09/contacts/')) return { json: contact('5') };
    return { json: {} };
  });

  await actions.createDeal({ token, name: 'Site', stage: 'appointment SCHEDULED', amount: 5000, closeDate: '2026-12-01', contact: 'ana@x.test', company: '9' });

  const post = fetchMock.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.json().properties, {
    dealname: 'Site',
    amount: '5000',
    closedate: '2026-12-01T00:00:00.000Z',
    pipeline: 'default',
    dealstage: 'appointmentscheduled',
  });
  const puts = fetchMock.calls.filter((c) => c.method === 'PUT').map((c) => c.url.pathname);
  assert.deepEqual(puts, [
    '/crm/objects/2026-09/deals/42/associations/default/contacts/5',
    '/crm/objects/2026-09/deals/42/associations/default/companies/9',
  ]);
});

test('updateDealStage picks the pipeline when stage names repeat, and lists stages when unknown', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: pipelines } : { json: { id: '42', properties: {} } }));
  const result = await actions.updateDealStage({ token, deal: '42', stage: 'Closed won', pipeline: 'Renewals' });
  assert.deepEqual(fetchMock.calls[1].json(), { properties: { dealstage: '888', pipeline: '777' } });
  assert.equal(result.stageLabel, 'Closed won');
  await assert.rejects(
    actions.updateDealStage({ token, deal: '42', stage: 'Lost' }),
    /no deal stage "Lost" \(stages: Appointment scheduled, Closed won, Closed won\)/
  );
});

test('createNote stamps the time and links it', async () => {
  fetchMock = mockFetch((call) => (call.method === 'POST' ? { json: { id: 'n1', properties: { hs_note_body: 'Hi' } } } : { json: {} }));
  await actions.createNote({ token, body: 'Hi', deal: '42', timestamp: '2026-10-25T10:00:00Z' });
  assert.equal(fetchMock.calls[0].json().properties.hs_timestamp, '2026-10-25T10:00:00.000Z');
  assert.equal(fetchMock.calls[1].url.pathname, '/crm/objects/2026-09/notes/n1/associations/default/deals/42');
});

test('associate and archiveRecord accept plural types and emails', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: contact('5') } : { status: 204 }));
  const linked = await actions.associate({ token, fromType: 'contacts', fromId: 'ana@x.test', toType: 'companies', toId: '9' });
  assert.equal(linked.from.id, '5');
  assert.equal(fetchMock.calls.at(-1).url.pathname, '/crm/objects/2026-09/contacts/5/associations/default/companies/9');
  await actions.archiveRecord({ token, objectType: 'deal', id: '42' });
  assert.equal(fetchMock.calls.at(-1).method, 'DELETE');
  await assert.rejects(actions.archiveRecord({ token, objectType: 'lead', id: '1' }), /"lead" is not one of/);
});

test('errors carry HubSpot\'s message and missing scopes', async () => {
  fetchMock = mockFetch(() => ({
    status: 403,
    json: { message: 'This app hasn\'t been granted all required scopes', category: 'MISSING_SCOPES', errors: [{ context: { requiredGranularScopes: ['crm.objects.deals.write'] } }] },
  }));
  await assert.rejects(actions.createDeal({ token, name: 'x' }), /HubSpot API error: 403 .*required scopes \(needs: crm\.objects\.deals\.write\)/);
});
