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

// ---- 1.1.0: upsert, update by match, delete rows/columns/tabs, keep header

const TABS = { sheets: [{ properties: { sheetId: 0, title: 'Sheet1', gridProperties: { rowCount: 50 } } }, { properties: { sheetId: 77, title: 'My Orders', gridProperties: { rowCount: 120 } } }] };

test('upsertRows updates rows whose key matches and appends the rest', async () => {
  fetchMock = mockFetch((call) => {
    if (call.method === 'GET') {
      return {
        json: {
          range: "'Customers'!A1:C4",
          values: [['Email', 'Name', 'Total'], ['ana@x.com', 'Ana', '10'], ['bo@x.com', 'Bo', '5'], ['ana@x.com', 'Ana dup', '1']],
        },
      };
    }
    if (call.url.pathname.endsWith(':append')) return { json: { updates: { updatedRange: "'Customers'!A5:C6" } } };
    return { json: { totalUpdatedCells: 6 } };
  });

  const result = await actions.upsertRows({
    accessToken: token,
    spreadsheetId: 'id',
    sheet: 'Customers',
    keyColumn: 'Email',
    rows: JSON.stringify([
      { Email: ' ana@x.com ', Total: 12 },
      { Email: 'cy@x.com', Name: 'Cy' },
      { Email: 'di@x.com', Name: 'Di' },
      { Email: 'cy@x.com', Total: 3 },
    ]),
  });

  assert.deepEqual(result, {
    updated: 2,
    appended: 2,
    rows: [
      { key: 'ana@x.com', row: 2, action: 'updated' },
      { key: 'ana@x.com', row: 4, action: 'updated' },
      { key: 'cy@x.com', row: 5, action: 'appended' },
      { key: 'di@x.com', row: 6, action: 'appended' },
    ],
  });
  const [, update, append] = fetchMock.calls;
  assert.equal(update.url.pathname, '/v4/spreadsheets/id/values:batchUpdate');
  assert.deepEqual(update.json(), {
    valueInputOption: 'USER_ENTERED',
    data: [
      { range: "'Customers'!A2", values: [[null, null, 12]] },
      { range: "'Customers'!A4", values: [[null, null, 12]] },
    ],
  });
  // Duplicate keys in the input merge into one row, later values winning.
  assert.deepEqual(append.json().values, [['cy@x.com', 'Cy', 3], ['di@x.com', 'Di', null]]);
});

test('upsertRows checks the key column and that rows are objects', async () => {
  fetchMock = mockFetch(() => ({ json: { values: [['Email', 'Name']] } }));
  await assert.rejects(
    actions.upsertRows({ accessToken: token, spreadsheetId: 'id', sheet: 'S', keyColumn: 'Id', rows: [{ Id: 1 }] }),
    /no column named "Id" in the first row \(columns: Email, Name\)/
  );
  await assert.rejects(
    actions.upsertRows({ accessToken: token, spreadsheetId: 'id', sheet: 'S', keyColumn: 'Email', rows: [{ Name: 'x' }] }),
    /every row needs a value in "Email"/
  );
  await assert.rejects(
    actions.upsertRows({ accessToken: token, spreadsheetId: 'id', sheet: 'S', keyColumn: 'Email', rows: [['a', 'b']] }),
    /"rows" must be objects keyed by column name/
  );
});

test('upsertRows with only matches makes no append call', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET' ? { json: { range: 'S!A1:B2', values: [['Id', 'V'], ['1', 'a']] } } : { json: {} }
  );
  const result = await actions.upsertRows({ accessToken: token, spreadsheetId: 'id', sheet: 'S', keyColumn: 'Id', rows: { Id: 1, V: 'b' } });
  assert.equal(result.appended, 0);
  assert.equal(fetchMock.calls.length, 2);
});

test('updateMatchingRows updates every match in one request', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET'
      ? { json: { range: "'Orders'!A1:B4", values: [['Id', 'Status'], ['1', 'Unpaid'], ['2', 'Paid'], ['3', 'unpaid']] } }
      : { json: { totalUpdatedCells: 4 } }
  );
  const result = await actions.updateMatchingRows({
    accessToken: token,
    spreadsheetId: 'id',
    sheet: 'Orders',
    column: 'Status',
    value: 'UNPAID',
    values: '{"Status": "Sent"}',
  });
  assert.deepEqual(result, { matched: 2, rows: [2, 4], updatedCells: 4 });
  assert.deepEqual(
    fetchMock.calls[1].json().data.map((d) => d.range),
    ["'Orders'!A2", "'Orders'!A4"]
  );
  assert.deepEqual(fetchMock.calls[1].json().data[0].values, [[null, 'Sent']]);
});

test('updateMatchingRows with no match writes nothing', async () => {
  fetchMock = mockFetch(() => ({ json: { values: [['Id'], ['1']] } }));
  const result = await actions.updateMatchingRows({ accessToken: token, spreadsheetId: 'id', sheet: 'S', column: 'Id', value: '9', values: { Id: 1 } });
  assert.deepEqual(result, { matched: 0, rows: [], updatedCells: 0 });
  assert.equal(fetchMock.calls.length, 1);
});

test('deleteRows takes numbers, ranges and rows, and deletes from the bottom up', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: TABS } : { json: {} }));
  const result = await actions.deleteRows({
    accessToken: token,
    spreadsheetId: SHEET_URL,
    sheet: "'My Orders'",
    rows: [{ _row: 5 }, '9-10', 6, 12, 5],
  });
  assert.deepEqual(result, { sheet: 'My Orders', deleted: 5, rows: [5, 6, 9, 10, 12] });
  const { requests } = fetchMock.calls[1].json();
  assert.equal(fetchMock.calls[1].url.pathname, '/v4/spreadsheets/abc123_XYZ-9:batchUpdate');
  assert.deepEqual(
    requests.map((r) => r.deleteDimension.range),
    [
      { sheetId: 77, dimension: 'ROWS', startIndex: 11, endIndex: 12 },
      { sheetId: 77, dimension: 'ROWS', startIndex: 8, endIndex: 10 },
      { sheetId: 77, dimension: 'ROWS', startIndex: 4, endIndex: 6 },
    ]
  );
});

test('deleteRows accepts a comma list and rejects what is not a row number', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: TABS } : { json: {} }));
  const result = await actions.deleteRows({ accessToken: token, spreadsheetId: 'id', rows: '3, 4' });
  assert.equal(result.sheet, 'Sheet1');
  assert.deepEqual(result.rows, [3, 4]);
  await assert.rejects(
    actions.deleteRows({ accessToken: token, spreadsheetId: 'id', rows: 'abc' }),
    /"abc" is not a row number/
  );
  await assert.rejects(
    actions.deleteRows({ accessToken: token, spreadsheetId: 'id', sheet: 'Nope', rows: 2 }),
    /no tab named "Nope" \(tabs: Sheet1, My Orders\)/
  );
});

test('deleteColumns takes names and letters; a name wins over letters', async () => {
  fetchMock = mockFetch((call) => {
    if (call.method === 'POST') return { json: {} };
    if (call.url.pathname.includes('/values/')) return { json: { values: [['Name', 'ID', 'Notes', 'x', 'y']] } };
    return { json: TABS };
  });
  const result = await actions.deleteColumns({ accessToken: token, spreadsheetId: 'id', sheet: 'My Orders', columns: 'ID, D:E, Notes' });
  assert.deepEqual(result, {
    sheet: 'My Orders',
    deleted: 4,
    columns: [
      { letter: 'B', name: 'ID' },
      { letter: 'C', name: 'Notes' },
      { letter: 'D', name: 'x' },
      { letter: 'E', name: 'y' },
    ],
  });
  assert.equal(decodeURIComponent(fetchMock.calls[1].url.pathname), "/v4/spreadsheets/id/values/'My Orders'!1:1");
  assert.deepEqual(fetchMock.calls[2].json().requests[0].deleteDimension.range, {
    sheetId: 77,
    dimension: 'COLUMNS',
    startIndex: 1,
    endIndex: 5,
  });
  await assert.rejects(
    actions.deleteColumns({ accessToken: token, spreadsheetId: 'id', columns: 'Total Due' }),
    /no column named "Total Due"/
  );
});

test('clearRange with keepHeader clears from row 2 of the tab', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: TABS } : { json: { clearedRange: "'My Orders'!A2:Z120" } }));
  const result = await actions.clearRange({ accessToken: token, spreadsheetId: 'id', range: 'My Orders', keepHeader: 'true' });
  assert.equal(result.clearedRange, "'My Orders'!A2:Z120");
  assert.match(decodeURIComponent(fetchMock.calls[1].url.pathname), /values\/'My Orders'!2:120:clear$/);
  await assert.rejects(
    actions.clearRange({ accessToken: token, spreadsheetId: 'id', range: 'Orders!A1:C', keepHeader: true }),
    /start it at row 2 instead/
  );
});

test('deleteSheet finds the tab by name or id, and requires one', async () => {
  fetchMock = mockFetch((call) => (call.method === 'GET' ? { json: TABS } : { json: {} }));
  assert.deepEqual(await actions.deleteSheet({ accessToken: token, spreadsheetId: 'id', sheet: '77' }), {
    id: 77,
    title: 'My Orders',
    deleted: true,
  });
  assert.deepEqual(fetchMock.calls[1].json(), { requests: [{ deleteSheet: { sheetId: 77 } }] });
  await assert.rejects(actions.deleteSheet({ accessToken: token, spreadsheetId: 'id' }), /"sheet" param is required/);
});
