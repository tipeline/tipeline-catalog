import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'pat_test';
const BASE = 'appAAAAAAAAAAAAAA';
const TABLE = 'tblBBBBBBBBBBBBBB';
const VIEW = 'viwCCCCCCCCCCCCCC';
let fetchMock;

afterEach(() => fetchMock?.restore());

const rec = (n, fields = {}) => ({ id: `rec${String(n).padStart(14, '0')}`, createdTime: '2026-10-25T10:00:00.000Z', fields: { Name: `R${n}`, ...fields } });

test('listRecords takes a view link, builds the query and flattens records', async () => {
  fetchMock = mockFetch(() => ({ json: { records: [rec(1, { Amount: 5 })] } }));

  const records = await actions.listRecords({
    token,
    base: `https://airtable.com/${BASE}/${TABLE}/${VIEW}?blocks=hide`,
    formula: "{Status} = 'Done'",
    sort: 'Due desc, Name',
    fields: 'Name, Amount',
  });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, `/v0/${BASE}/${TABLE}`);
  assert.equal(call.headers.authorization, 'Bearer pat_test');
  const q = call.url.searchParams;
  assert.equal(q.get('filterByFormula'), "{Status} = 'Done'");
  assert.equal(q.get('view'), VIEW);
  assert.equal(q.get('sort[0][field]'), 'Due');
  assert.equal(q.get('sort[0][direction]'), 'desc');
  assert.equal(q.get('sort[1][direction]'), 'asc');
  assert.deepEqual(q.getAll('fields[]'), ['Name', 'Amount']);
  assert.deepEqual(records, [{ _id: 'rec00000000000001', _createdTime: '2026-10-25T10:00:00.000Z', Name: 'R1', Amount: 5 }]);
});

test('listRecords follows offset up to maxResults', async () => {
  let n = 0;
  fetchMock = mockFetch((call) => {
    n += 1;
    const size = Number(call.url.searchParams.get('pageSize'));
    return { json: { records: Array.from({ length: size }, (_, i) => rec(n * 100 + i)), offset: `o${n}` } };
  });
  const records = await actions.listRecords({ token, base: BASE, table: 'My Table', maxResults: 150 });
  assert.equal(records.length, 150);
  assert.equal(fetchMock.calls[0].url.pathname, `/v0/${BASE}/My%20Table`);
  assert.equal(fetchMock.calls[1].url.searchParams.get('offset'), 'o1');
  assert.equal(fetchMock.calls[1].url.searchParams.get('pageSize'), '50');
});

test('createRecords sends batches of 10 and drops _ keys', async () => {
  fetchMock = mockFetch((call) => ({ json: { records: call.json().records.map((r, i) => rec(i, r.fields)) } }));
  const input = Array.from({ length: 23 }, (_, i) => ({ Name: `N${i}`, _row: i }));

  const created = await actions.createRecords({ token, base: BASE, table: TABLE, records: JSON.stringify(input), typecast: 'true' });

  assert.equal(created.length, 23);
  assert.deepEqual(fetchMock.calls.map((c) => c.json().records.length), [10, 10, 3]);
  assert.deepEqual(fetchMock.calls[0].json().records[0], { fields: { Name: 'N0' } });
  assert.equal(fetchMock.calls[0].json().typecast, true);
});

test('updateRecords by _id uses PATCH; replace uses PUT', async () => {
  fetchMock = mockFetch((call) => ({ json: { records: call.json().records.map((r) => ({ ...rec(1), id: r.id })) } }));
  await actions.updateRecords({ token, base: BASE, table: TABLE, records: { _id: 'rec00000000000001', _createdTime: 'x', Status: 'Done' } });
  assert.equal(fetchMock.calls[0].method, 'PATCH');
  assert.deepEqual(fetchMock.calls[0].json().records, [{ id: 'rec00000000000001', fields: { Status: 'Done' } }]);
  await actions.updateRecords({ token, base: BASE, table: TABLE, records: [{ id: 'rec00000000000001', fields: { A: 1 } }], replace: true });
  assert.equal(fetchMock.calls[1].method, 'PUT');
});

test('updateRecords needs _id unless upserting; upsert marks created records', async () => {
  await assert.rejects(
    actions.updateRecords({ token, base: BASE, table: TABLE, records: [{ Status: 'x' }] }),
    /record 1 has no _id/
  );
  fetchMock = mockFetch(() => ({
    json: { records: [rec(1), rec(2)], createdRecords: ['rec00000000000002'], updatedRecords: ['rec00000000000001'] },
  }));
  const result = await actions.updateRecords({
    token,
    base: BASE,
    table: TABLE,
    records: [{ Email: 'a@x', Name: 'A' }, { Email: 'b@x', Name: 'B' }],
    matchOn: 'Email',
  });
  assert.deepEqual(fetchMock.calls[0].json().performUpsert, { fieldsToMergeOn: ['Email'] });
  assert.deepEqual(fetchMock.calls[0].json().records[0], { fields: { Email: 'a@x', Name: 'A' } });
  assert.deepEqual(result.map((r) => r._created), [false, true]);
});

test('deleteRecords takes records or IDs and sends records[] in batches', async () => {
  fetchMock = mockFetch((call) => ({ json: { records: call.url.searchParams.getAll('records[]').map((id) => ({ id, deleted: true })) } }));
  const records = Array.from({ length: 12 }, (_, i) => ({ _id: `rec${String(i).padStart(14, '0')}` }));
  const result = await actions.deleteRecords({ token, base: BASE, table: TABLE, recordIds: records });
  assert.equal(result.deleted, 12);
  assert.equal(fetchMock.calls.length, 2);
  assert.equal(fetchMock.calls[0].method, 'DELETE');
  assert.equal(fetchMock.calls[0].url.searchParams.getAll('records[]').length, 10);
});

test('getBaseSchema simplifies tables, fields and choices', async () => {
  fetchMock = mockFetch(() => ({
    json: {
      tables: [
        {
          id: TABLE,
          name: 'Orders',
          primaryFieldId: 'fld1',
          fields: [
            { id: 'fld1', name: 'Name', type: 'singleLineText' },
            { id: 'fld2', name: 'Status', type: 'singleSelect', options: { choices: [{ name: 'Paid' }, { name: 'Unpaid' }] } },
          ],
          views: [{ id: VIEW, name: 'Grid', type: 'grid' }],
        },
      ],
    },
  }));
  const [table] = await actions.getBaseSchema({ token, base: `https://airtable.com/${BASE}` });
  assert.equal(fetchMock.calls[0].url.pathname, `/v0/meta/bases/${BASE}/tables`);
  assert.equal(table.primaryField, 'Name');
  assert.deepEqual(table.fields[1], { id: 'fld2', name: 'Status', type: 'singleSelect', choices: ['Paid', 'Unpaid'] });
});

test('param and API errors say what to do', async () => {
  await assert.rejects(actions.listRecords({ token, base: BASE }), /"table" param is required/);
  await assert.rejects(actions.listRecords({ token, base: 'nope', table: 'x' }), /"base" must be a base ID/);
  fetchMock = mockFetch(() => ({ status: 422, json: { error: { type: 'INVALID_FILTER_BY_FORMULA', message: 'The formula is invalid' } } }));
  await assert.rejects(
    actions.listRecords({ token, base: BASE, table: TABLE, formula: '{' }),
    /Airtable API error: 422 .*INVALID_FILTER_BY_FORMULA: The formula is invalid/
  );
});

test('sort reads multi-word field names', async () => {
  fetchMock = mockFetch(() => ({ json: { records: [] } }));
  await actions.listRecords({ token, base: BASE, table: TABLE, sort: 'Due Date desc, Full Name' });
  const q = fetchMock.calls[0].url.searchParams;
  assert.equal(q.get('sort[0][field]'), 'Due Date');
  assert.equal(q.get('sort[0][direction]'), 'desc');
  assert.equal(q.get('sort[1][field]'), 'Full Name');
  assert.equal(q.get('sort[1][direction]'), 'asc');
});
