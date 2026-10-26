import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const token = 'test-token';
const SHEET_URL = 'https://docs.google.com/spreadsheets/d/abc123_XYZ-9/edit#gid=0';
let fetchMock;

afterEach(() => fetchMock?.restore());

test('getRows turns rows into objects keyed by the first row, with _row', async () => {
  fetchMock = mockFetch(() => ({
    json: { range: "'My Sheet'!A1:C3", values: [['Name', 'Total', ''], ['Ana', '12'], ['Bo', '7', 'x']] },
  }));

  const rows = await actions.getRows({ accessToken: token, spreadsheetId: SHEET_URL, range: 'My Sheet' });

  assert.deepEqual(rows, [
    { _row: 2, Name: 'Ana', Total: '12', column3: '' },
    { _row: 3, Name: 'Bo', Total: '7', column3: 'x' },
  ]);
  const [call] = fetchMock.calls;
  assert.equal(call.headers.authorization, 'Bearer test-token');
  assert.equal(
    decodeURIComponent(call.url.pathname),
    "/v4/spreadsheets/abc123_XYZ-9/values/'My Sheet'"
  );
});

test('getRows starts _row at the range start row', async () => {
  fetchMock = mockFetch(() => ({ json: { range: 'Orders!B5:C7', values: [['Id', 'Status'], ['1', 'Paid']] } }));
  const rows = await actions.getRows({ accessToken: token, spreadsheetId: 'id', range: 'Orders!B5:C' });
  assert.equal(rows[0]._row, 6);
});

test('getRows without a range reads the first tab', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname.endsWith('/id')
      ? { json: { sheets: [{ properties: { title: 'First' } }] } }
      : { json: { range: 'First!A1:A1', values: [['Only']] } }
  );
  await actions.getRows({ accessToken: token, spreadsheetId: 'id' });
  assert.equal(decodeURIComponent(fetchMock.calls[1].url.pathname), "/v4/spreadsheets/id/values/'First'");
});

test('appendRows maps objects onto the header row and leaves missing columns empty', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET'
      ? { json: { values: [['Name', 'Total', 'Note']] } }
      : { json: { updates: { updatedRange: 'Orders!A4:C5', updatedRows: 2, updatedCells: 6 } } }
  );

  const result = await actions.appendRows({
    accessToken: token,
    spreadsheetId: 'id',
    range: 'Orders',
    rows: JSON.stringify([{ Name: 'Ana', Total: 12 }, { Note: { a: 1 }, Name: 'Bo', _row: 9 }]),
  });

  assert.deepEqual(result, { updatedRange: 'Orders!A4:C5', updatedRows: 2, updatedCells: 6 });
  const [headerCall, appendCall] = fetchMock.calls;
  assert.equal(decodeURIComponent(headerCall.url.pathname), "/v4/spreadsheets/id/values/'Orders'!1:1");
  assert.equal(appendCall.method, 'POST');
  assert.match(decodeURIComponent(appendCall.url.pathname), /values\/'Orders':append$/);
  assert.equal(appendCall.url.searchParams.get('valueInputOption'), 'USER_ENTERED');
  assert.deepEqual(appendCall.json().values, [
    ['Ana', 12, null],
    ['Bo', null, '{"a":1}'],
  ]);
});

test('appendRows with arrays skips the header lookup; one array is one row', async () => {
  fetchMock = mockFetch(() => ({ json: { updates: { updatedRows: 1 } } }));
  await actions.appendRows({ accessToken: token, spreadsheetId: 'id', range: 'Orders', rows: ['Ana', 12] });
  assert.equal(fetchMock.calls.length, 1);
  assert.deepEqual(fetchMock.calls[0].json().values, [['Ana', 12]]);
});

test('appendRows refuses a column the sheet does not have', async () => {
  fetchMock = mockFetch(() => ({ json: { values: [['Name', 'Total']] } }));
  await assert.rejects(
    actions.appendRows({ accessToken: token, spreadsheetId: 'id', range: 'Orders', rows: { Nmae: 'Ana' } }),
    /no column named "Nmae".*columns: Name, Total/
  );
});

test('updateRow writes one row at column A, sending null for columns left out', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET'
      ? { json: { values: [['Name', 'Status', 'Paid on']] } }
      : { json: { updatedRange: 'Orders!A7:C7', updatedCells: 1 } }
  );

  const result = await actions.updateRow({
    accessToken: token,
    spreadsheetId: 'id',
    sheet: 'Orders',
    row: '7',
    values: { Status: 'Paid' },
  });

  assert.equal(result.row, 7);
  const put = fetchMock.calls[1];
  assert.equal(put.method, 'PUT');
  assert.equal(decodeURIComponent(put.url.pathname), "/v4/spreadsheets/id/values/'Orders'!A7");
  assert.deepEqual(put.json().values, [[null, 'Paid', null]]);
});

test('findRows matches equals case-insensitively by default, and contains', async () => {
  const sheet = { range: 'S!A1:B4', values: [['Name', 'Status'], ['Ana', 'Unpaid'], ['Bo', 'paid'], ['Cy', 'UNPAID']] };
  fetchMock = mockFetch(() => ({ json: sheet }));

  const equals = await actions.findRows({ accessToken: token, spreadsheetId: 'id', range: 'S', column: 'Status', value: 'unpaid' });
  assert.deepEqual(equals.map((r) => r.Name), ['Ana', 'Cy']);

  const contains = await actions.findRows({ accessToken: token, spreadsheetId: 'id', range: 'S', column: 'Status', value: 'paid', match: 'contains' });
  assert.equal(contains.length, 3);

  await assert.rejects(
    actions.findRows({ accessToken: token, spreadsheetId: 'id', range: 'S', column: 'State', value: 'x' }),
    /no column named "State"/
  );
});

test('API errors carry Google\'s message', async () => {
  fetchMock = mockFetch(() => ({ status: 403, json: { error: { message: 'The caller does not have permission' } } }));
  await assert.rejects(
    actions.getSpreadsheet({ accessToken: token, spreadsheetId: 'id' }),
    /Google Sheets API error: 403 .*The caller does not have permission/
  );
});

test('updateRange refuses objects', async () => {
  await assert.rejects(
    actions.updateRange({ accessToken: token, spreadsheetId: 'id', range: 'S!A1', values: { a: 1 } }),
    /use updateRow/
  );
});
