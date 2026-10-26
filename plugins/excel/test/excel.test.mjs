import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin, { blankWorkbook } from '../index.mjs';

const { actions } = plugin;
const accessToken = 'ms-token';
const WB = '/me/drive/root:/Documents/Orders.xlsx:/workbook';
let fetchMock;

afterEach(() => fetchMock?.restore());

const path = (call) => decodeURIComponent(call.url.pathname).replace('/v1.0', '');

// Answers session calls, and whatever else `rest` handles.
function excelApi(rest) {
  return (call) => {
    if (path(call).endsWith('/createSession')) return { status: 201, json: { id: 'S1' } };
    if (path(call).endsWith('/closeSession')) return { status: 204 };
    return rest(call);
  };
}

test('getRows reads the used range of a sheet as objects with _row', async () => {
  fetchMock = mockFetch(() => ({
    json: { address: "'My Orders'!B3:D5", values: [['Name', 'Total', ''], ['Ana', 12, 'x'], ['Bo', 7, '']], text: [['Name', 'Total', ''], ['Ana', '$12.00', 'x'], ['Bo', '$7.00', '']] },
  }));

  const rows = await actions.getRows({ accessToken, workbook: '/Documents/Orders.xlsx', range: 'My Orders' });

  assert.equal(path(fetchMock.calls[0]), `${WB}/worksheets/My Orders/usedRange(valuesOnly=true)`);
  assert.equal(fetchMock.calls[0].headers.authorization, 'Bearer ms-token');
  assert.deepEqual(rows, [
    { _row: 4, Name: 'Ana', Total: '$12.00', column3: 'x' },
    { _row: 5, Name: 'Bo', Total: '$7.00', column3: '' },
  ]);
});

test('getRows with a range clips it to the used cells; raw gives numbers', async () => {
  fetchMock = mockFetch(() => ({ json: { address: 'Orders!A1:B2', values: [['Name', 'Total'], ['Ana', 12]], text: [['Name', 'Total'], ['Ana', '12']] } }));
  const rows = await actions.getRows({ accessToken, workbook: '/Documents/Orders.xlsx', range: 'Orders!A:B', valueRender: 'raw' });
  assert.equal(path(fetchMock.calls[0]), `${WB}/worksheets/Orders/range(address='A:B')/usedRange(valuesOnly=true)`);
  assert.equal(rows[0].Total, 12);
});

test('getRows without a range reads the first sheet by position', async () => {
  fetchMock = mockFetch((call) =>
    path(call).endsWith('/worksheets')
      ? { json: { value: [{ name: 'Second', position: 1 }, { name: 'First', position: 0 }] } }
      : { json: { address: 'First!A1:A1', values: [['Only']], text: [['Only']] } }
  );
  await actions.getRows({ accessToken, workbook: '/Documents/Orders.xlsx' });
  assert.match(path(fetchMock.calls[1]), /worksheets\/First\/usedRange/);
});

test('appendRows writes below the used range in a session, matching column names', async () => {
  fetchMock = mockFetch(
    excelApi((call) =>
      call.method === 'GET'
        ? { json: { address: 'Orders!A1:C3', rowCount: 3, values: [['Name', 'Total', 'Note'], ['Ana', 1, ''], ['Bo', 2, '']] } }
        : { json: { address: 'Orders!A4:C5' } }
    )
  );

  const result = await actions.appendRows({
    accessToken,
    workbook: '/Documents/Orders.xlsx',
    sheet: 'Orders',
    rows: JSON.stringify([{ Name: 'Cy', Total: 3 }, { Note: { a: 1 }, Name: 'Di', _row: 9 }]),
  });

  const write = fetchMock.calls.find((c) => c.method === 'PATCH');
  assert.equal(path(write), `${WB}/worksheets/Orders/range(address='A4:C5')`);
  assert.equal(write.headers['workbook-session-id'], 'S1');
  assert.deepEqual(write.json().values, [
    ['Cy', 3, null],
    ['Di', null, '{"a":1}'],
  ]);
  assert.ok(path(fetchMock.calls.at(-1)).endsWith('/closeSession'));
  assert.deepEqual(result, { updatedRange: 'Orders!A4:C5', updatedRows: 2, updatedCells: 6 });
});

test('appendRows into an empty sheet starts at A1 and needs arrays', async () => {
  fetchMock = mockFetch(excelApi((call) => (call.method === 'GET' ? { json: { address: 'Sheet1!A1', rowCount: 1, values: [['']] } } : { json: { address: 'Sheet1!A1:B1' } })));
  await actions.appendRows({ accessToken, workbook: '/Documents/Orders.xlsx', sheet: 'Sheet1', rows: [['Name', 'Total']] });
  assert.match(path(fetchMock.calls.find((c) => c.method === 'PATCH')), /range\(address='A1:B1'\)$/);

  fetchMock.restore();
  fetchMock = mockFetch(excelApi(() => ({ json: { address: 'Sheet1!A1', rowCount: 1, values: [['']] } })));
  await assert.rejects(
    actions.appendRows({ accessToken, workbook: '/Documents/Orders.xlsx', sheet: 'Sheet1', rows: { Name: 'x' } }),
    /no column names in its first row/
  );
  // The session is closed even when the action fails.
  assert.ok(path(fetchMock.calls.at(-1)).endsWith('/closeSession'));
});

test('updateRow sends null for columns left out; RAW keeps text as text', async () => {
  fetchMock = mockFetch(excelApi((call) => (call.method === 'GET' ? { json: { address: 'Orders!A1:C9', values: [['Name', 'Status', 'Paid on']] } } : { json: { address: 'Orders!A7:C7' } })));
  const result = await actions.updateRow({ accessToken, workbook: 'ABC123!105', sheet: 'Orders', row: '7', values: { Status: '=1+1' }, valueInput: 'RAW' });
  const write = fetchMock.calls.find((c) => c.method === 'PATCH');
  assert.equal(path(write), "/me/drive/items/ABC123!105/workbook/worksheets/Orders/range(address='A7:C7')");
  assert.deepEqual(write.json().values, [[null, "'=1+1", null]]);
  assert.equal(result.updatedCells, 1);
});

test('updateRange refuses objects; clearRange clears contents only', async () => {
  await assert.rejects(actions.updateRange({ accessToken, workbook: '/x.xlsx', range: 'S!A1', values: { a: 1 } }), /use updateRow/);
  fetchMock = mockFetch(excelApi(() => ({ status: 204 })));
  const result = await actions.clearRange({ accessToken, workbook: '/Documents/Orders.xlsx', range: 'Orders!A2:F500' });
  const clear = fetchMock.calls.find((c) => path(c).endsWith('/clear'));
  assert.deepEqual(clear.json(), { applyTo: 'Contents' });
  assert.equal(result.clearedRange, 'Orders!A2:F500');
});

test('findRows matches equals case-insensitively, and contains', async () => {
  fetchMock = mockFetch(() => ({ json: { address: 'S!A1:B4', text: [['Name', 'Status'], ['Ana', 'Unpaid'], ['Bo', 'paid'], ['Cy', 'UNPAID']] } }));
  const equals = await actions.findRows({ accessToken, workbook: '/x.xlsx', range: 'S', column: 'Status', value: 'unpaid' });
  assert.deepEqual(equals.map((r) => r.Name), ['Ana', 'Cy']);
  const contains = await actions.findRows({ accessToken, workbook: '/x.xlsx', range: 'S', column: 'Status', value: 'paid', match: 'contains' });
  assert.equal(contains.length, 3);
});

test('createWorkbook uploads a valid blank .xlsx with the named sheets', async () => {
  fetchMock = mockFetch(() => ({ status: 201, json: { id: 'NEW1', name: 'Orders 2026.xlsx', webUrl: 'https://x' } }));
  const result = await actions.createWorkbook({ accessToken, name: 'Orders 2026', folder: '/Documents', sheets: 'Orders, Customers' });
  const [call] = fetchMock.calls;
  assert.equal(path(call), '/me/drive/root:/Documents/Orders 2026.xlsx:/content');
  const body = Buffer.from(call.body);
  assert.equal(body.readUInt32LE(0), 0x04034b50);
  assert.match(body.toString('latin1'), /<sheet name="Orders" sheetId="1"[^>]*\/><sheet name="Customers"/);
  assert.deepEqual(result.sheets, ['Orders', 'Customers']);
});

test('blankWorkbook escapes sheet names', () => {
  assert.match(blankWorkbook(['A & B']).toString('utf8'), /name="A &amp; B"/);
});
