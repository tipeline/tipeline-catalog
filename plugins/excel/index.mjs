/**
 * Excel plugin — read, find, append and update rows in Excel workbooks
 * stored in OneDrive or SharePoint, plus create workbooks and add sheets,
 * via Microsoft Graph v1.0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/excel. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) against login.microsoftonline.com
 * first, with the scopes Files.ReadWrite, User.Read and offline_access,
 * then pass its access_token into these actions as `accessToken`.
 *
 * Workbooks: every `workbook` param takes a path in your OneDrive
 * ("/Documents/Orders.xlsx"), an item id, or a sharing link. Only .xlsx
 * files work (not .xls or .csv).
 *
 * Rows as objects: getRows/findRows read the first row of the sheet's data
 * as column names and return one object per row, keyed by those names, plus
 * a `_row` key holding the row's number in the sheet (pass it to updateRow).
 * appendRows/updateRow take the same kind of objects. This mirrors the
 * Google Sheets plugin, so workflows can switch between the two.
 *
 * Writes run in a workbook session (one per action), as Graph recommends.
 *
 * Usage in a task YAML: see plugins/excel/examples/excel-demo.yml
 */

import zlib from 'node:zlib';

const GRAPH_URL = 'https://graph.microsoft.com/v1.0';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`excel.${actionName}: "${name}" param is required`);
  }
  return value;
}

// rows/values are structural — a literal JSON array typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an array/object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `excel.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

function isTrue(value) {
  return value === true || value === 'true';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function graphFetch(url, accessToken, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url.startsWith('http') ? url : `${GRAPH_URL}${url}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (response.status === 429 && attempt === 0) {
      await sleep(Math.min(Number(response.headers.get('retry-after')) || 2, 30) * 1000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const error = JSON.parse(body).error;
        message = [error?.code, error?.message].filter(Boolean).join(': ') || body;
      } catch {
        // not JSON — keep the raw body
      }
      throw new Error(`Microsoft Graph API error: ${response.status} ${response.statusText} - ${message}`);
    }
    return response.status === 204 ? null : await response.json();
  }
}

const encodePath = (p) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
const looksLikeId = (text) => /^[A-Za-z0-9]+(![A-Za-z0-9]+)?$/.test(text) && /\d/.test(text) && text.length >= 10;

// The workbook's drive item: a path, an id, or a sharing link (resolved).
async function itemBase(value, accessToken) {
  const text = String(value ?? '').trim();
  if (/^https?:\/\//i.test(text)) {
    const encoded = `u!${Buffer.from(text).toString('base64url')}`;
    const item = await graphFetch(`/shares/${encoded}/driveItem?$select=id,parentReference`, accessToken);
    return `/drives/${item.parentReference.driveId}/items/${item.id}`;
  }
  if (!text.includes('/') && looksLikeId(text)) return `/me/drive/items/${encodeURIComponent(text)}`;
  return `/me/drive/root:/${encodePath(text)}:`;
}

async function workbookOf(params, accessToken, actionName) {
  return `${await itemBase(requireParam(params, 'workbook', actionName), accessToken)}/workbook`;
}

// Runs `fn(headers)` inside a persisted workbook session, closing it after.
async function withSession(workbook, accessToken, fn) {
  const { id } = await graphFetch(`${workbook}/createSession`, accessToken, { method: 'POST', body: JSON.stringify({ persistChanges: true }) });
  const headers = { 'workbook-session-id': id };
  try {
    return await fn(headers);
  } finally {
    await graphFetch(`${workbook}/closeSession`, accessToken, { method: 'POST', headers, body: '{}' }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// A1 helpers
// ---------------------------------------------------------------------------

function columnNumber(letters) {
  return [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
}

function columnLetters(number) {
  let letters = '';
  for (let n = number; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

// "'My Sheet'!B2:D5" → { sheet: 'My Sheet', startCol: 2, startRow: 2 }
function parseAddress(address) {
  const text = String(address ?? '');
  const bang = text.lastIndexOf('!');
  const sheet = bang >= 0 ? text.slice(0, bang).replace(/^'|'$/g, '').replace(/''/g, "'") : null;
  const cells = bang >= 0 ? text.slice(bang + 1) : text;
  const match = /^\$?([A-Za-z]+)\$?(\d+)/.exec(cells);
  return { sheet, cells, startCol: match ? columnNumber(match[1]) : 1, startRow: match ? Number(match[2]) : 1 };
}

const sheetPath = (workbook, sheet) => `${workbook}/worksheets/${encodeURIComponent(String(sheet))}`;

// "Orders", "Orders!A1:D20" or "A1:D20" (with a separate sheet) → { sheet, cells }.
function splitRange(range, sheetParam) {
  const text = String(range ?? '').trim();
  if (text.includes('!')) {
    const { sheet, cells } = parseAddress(text);
    return { sheet, cells };
  }
  // Cells have a row number ("B2", "A1:F") or are whole columns ("A:F");
  // anything else is a sheet name.
  if (/^\$?[A-Za-z]{1,3}\$?\d+(:\$?[A-Za-z]{1,3}\$?\d*)?$|^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}$/.test(text)) {
    return { sheet: sheetParam || null, cells: text };
  }
  return { sheet: text || sheetParam || null, cells: null };
}

async function firstSheetName(workbook, accessToken) {
  const { value } = await graphFetch(`${workbook}/worksheets?$select=name,position`, accessToken);
  const first = value.sort((a, b) => a.position - b.position)[0];
  if (!first) throw new Error('Microsoft Graph API error: the workbook has no sheets');
  return first.name;
}

// Reads a sheet's used cells, or a range clipped to them.
async function readRange(workbook, accessToken, sheet, cells) {
  const base = sheetPath(workbook, sheet);
  const url = cells
    ? `${base}/range(address='${encodeURIComponent(cells)}')/usedRange(valuesOnly=true)`
    : `${base}/usedRange(valuesOnly=true)`;
  try {
    return await graphFetch(`${url}?$select=address,values,text,formulas,rowCount,columnCount`, accessToken);
  } catch (err) {
    // An empty range has no used range.
    if (/ItemNotFound|404/.test(err.message) && cells) return { address: `${sheet}!${cells}`, values: [], text: [], formulas: [] };
    throw err;
  }
}

function headerNames(headerRow) {
  return (headerRow ?? []).map((name, i) => String(name ?? '').trim() || `column${i + 1}`);
}

function grid(range, render) {
  if (render === 'raw') return range.values ?? [];
  if (render === 'formulas') return range.formulas ?? [];
  return range.text ?? range.values ?? [];
}

function rowsToObjects(range, render) {
  const values = grid(range, render);
  if (!values.length) return [];
  const headers = headerNames(values[0]);
  const { startRow } = parseAddress(range.address);
  return values.slice(1).map((row, i) => {
    const record = { _row: startRow + i + 1 };
    headers.forEach((header, col) => {
      record[header] = row[col] ?? '';
    });
    return record;
  });
}

function cellValue(value) {
  if (value === undefined) return null;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

// Objects become arrays in the sheet's column order. Keys starting with "_"
// (such as _row from getRows) are skipped; any other unknown key is an error.
function objectToRow(record, headers, actionName) {
  const unknown = Object.keys(record).filter((key) => !key.startsWith('_') && !headers.includes(key));
  if (unknown.length) {
    throw new Error(
      `excel.${actionName}: no column named ${unknown.map((k) => `"${k}"`).join(', ')} in the sheet's first row (columns: ${headers.join(', ')})`
    );
  }
  return headers.map((header) => (header in record ? cellValue(record[header]) : null));
}

function toRows(input, headers, actionName) {
  const isRowList = Array.isArray(input) && input.some((v) => v !== null && typeof v === 'object');
  const list = isRowList ? input : [input];
  return list.map((row) => (Array.isArray(row) ? row.map(cellValue) : objectToRow(row, headers, actionName)));
}

const needsHeaders = (input) => (Array.isArray(input) ? input : [input]).some((row) => row !== null && typeof row === 'object' && !Array.isArray(row));

// Rows of different lengths are padded, since Graph wants a rectangle.
function rectangle(rows) {
  const width = Math.max(1, ...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill(null)]);
}

// ---------------------------------------------------------------------------
// A blank .xlsx, built in memory (an uncompressed zip of the minimum parts).
// ---------------------------------------------------------------------------

function crc32(buffer) {
  return zlib.crc32 ? zlib.crc32(buffer) >>> 0 : crc32Fallback(buffer);
}

function crc32Fallback(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function blankWorkbook(sheetNames) {
  const names = sheetNames.length ? sheetNames : ['Sheet1'];
  const files = {
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
      '</Types>',
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      names.map((n, i) => `<sheet name="${xmlEscape(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
      '</Relationships>',
  };
  names.forEach((_, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>';
  });
  return zip(files);
}

// ---------------------------------------------------------------------------

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'Microsoft OAuth2 access token with Files.ReadWrite, e.g. {{ microsoftToken.access_token }}.',
  required: true,
};

const WORKBOOK_PARAM = {
  name: 'workbook',
  type: 'string',
  label: 'Workbook',
  description: 'The .xlsx file: a OneDrive path ("/Documents/Orders.xlsx"), an item id, or a sharing link.',
  required: true,
};

const VALUE_INPUT_PARAM = {
  name: 'valueInput',
  type: 'string',
  label: 'Value Input',
  description:
    'USER_ENTERED (default) reads values the way typing them would: "=SUM(A1:A3)" becomes a formula, "2026-10-25" a date. RAW stores text as text.',
  enum: ['USER_ENTERED', 'RAW'],
  default: 'USER_ENTERED',
};

// RAW: prefix strings with ' so Excel keeps them as text.
function inputValues(rows, mode) {
  if (mode !== 'RAW') return rows;
  return rows.map((row) => row.map((v) => (typeof v === 'string' && v !== '' ? `'${v}` : v)));
}

async function writeRange(workbook, accessToken, sheet, startCol, startRow, rows, mode, headers = {}) {
  const values = inputValues(rectangle(rows), mode);
  const endCol = startCol + values[0].length - 1;
  const address = `${columnLetters(startCol)}${startRow}:${columnLetters(endCol)}${startRow + values.length - 1}`;
  const result = await graphFetch(`${sheetPath(workbook, sheet)}/range(address='${address}')`, accessToken, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ values }),
  });
  return { updatedRange: result.address, updatedRows: values.length, updatedCells: values.length * values[0].length };
}

export default {
  group: 'excel',
  name: 'Excel',
  description: 'Reads, finds, appends and updates rows in Excel workbooks in OneDrive or SharePoint, and creates workbooks and sheets.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async createWorkbook(params) {
      const accessToken = requireParam(params, 'accessToken', 'createWorkbook');
      let name = String(requireParam(params, 'name', 'createWorkbook')).trim();
      if (!/\.xlsx$/i.test(name)) name += '.xlsx';
      const sheets = String(params?.sheets ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const folder = String(params?.folder ?? '').trim();
      let target;
      if (!folder || folder === '/') target = `/me/drive/root:/${encodeURIComponent(name)}:`;
      else if (!folder.includes('/') && looksLikeId(folder)) target = `/me/drive/items/${encodeURIComponent(folder)}:/${encodeURIComponent(name)}:`;
      else target = `/me/drive/root:/${encodePath(folder)}/${encodeURIComponent(name)}:`;

      const item = await graphFetch(`${target}/content?@microsoft.graph.conflictBehavior=${params?.ifExists === 'fail' ? 'fail' : 'rename'}`, accessToken, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: blankWorkbook(sheets),
      });
      return { id: item.id, name: item.name, url: item.webUrl, sheets: sheets.length ? sheets : ['Sheet1'] };
    },

    async getWorkbook(params) {
      const accessToken = requireParam(params, 'accessToken', 'getWorkbook');
      const base = await itemBase(requireParam(params, 'workbook', 'getWorkbook'), accessToken);
      const [item, sheets, tables] = await Promise.all([
        graphFetch(`${base}?$select=id,name,webUrl,lastModifiedDateTime`, accessToken),
        graphFetch(`${base}/workbook/worksheets?$select=id,name,position,visibility`, accessToken),
        graphFetch(`${base}/workbook/tables?$select=id,name,showHeaders`, accessToken),
      ]);
      return {
        id: item.id,
        name: item.name,
        url: item.webUrl,
        modifiedTime: item.lastModifiedDateTime,
        sheets: sheets.value.sort((a, b) => a.position - b.position).map((s) => ({ id: s.id, name: s.name, position: s.position, visible: s.visibility === 'Visible' })),
        tables: tables.value.map((t) => ({ id: t.id, name: t.name })),
      };
    },

    async getRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'getRows');
      const workbook = await workbookOf(params, accessToken, 'getRows');
      const { sheet, cells } = splitRange(params?.range);
      const range = await readRange(workbook, accessToken, sheet ?? (await firstSheetName(workbook, accessToken)), cells);
      const headerRow = params?.headerRow !== false && params?.headerRow !== 'false';
      const render = params?.valueRender || 'formatted';
      return headerRow ? rowsToObjects(range, render) : grid(range, render);
    },

    async findRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'findRows');
      const workbook = await workbookOf(params, accessToken, 'findRows');
      const column = requireParam(params, 'column', 'findRows');
      const { sheet, cells } = splitRange(params?.range);
      const range = await readRange(workbook, accessToken, sheet ?? (await firstSheetName(workbook, accessToken)), cells);
      const match = params?.match || 'equals';
      const caseSensitive = isTrue(params?.caseSensitive);
      const fold = (v) => (caseSensitive ? String(v ?? '') : String(v ?? '').toLowerCase());
      const wanted = fold(params?.value ?? '');

      const rows = rowsToObjects(range, 'formatted');
      if (rows.length && !(column in rows[0])) {
        const columns = Object.keys(rows[0]).filter((k) => k !== '_row');
        throw new Error(`excel.findRows: no column named "${column}" in the first row (columns: ${columns.join(', ')})`);
      }
      return rows.filter((row) => (match === 'contains' ? fold(row[column]).includes(wanted) : fold(row[column]) === wanted));
    },

    // Adds rows below the last row with data, lined up with its columns.
    async appendRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'appendRows');
      const workbook = await workbookOf(params, accessToken, 'appendRows');
      const input = parseJsonParam(requireParam(params, 'rows', 'appendRows'), 'rows', 'appendRows');
      const sheet = params?.sheet || (await firstSheetName(workbook, accessToken));

      return await withSession(workbook, accessToken, async (headers) => {
        const used = await graphFetch(`${sheetPath(workbook, sheet)}/usedRange(valuesOnly=true)?$select=address,values,rowCount`, accessToken, { headers });
        const empty = !used.values?.length || (used.rowCount === 1 && used.values[0].every((v) => v === ''));
        const { startCol, startRow } = parseAddress(used.address);
        const names = empty ? [] : headerNames(used.values[0]);
        if (needsHeaders(input) && !names.length) {
          throw new Error('excel.appendRows: the sheet has no column names in its first row — add them, or pass rows as arrays instead of objects');
        }
        const rows = toRows(input, names, 'appendRows');
        const nextRow = empty ? startRow : startRow + used.values.length;
        return await writeRange(workbook, accessToken, sheet, empty ? 1 : startCol, nextRow, rows, params?.valueInput, headers);
      });
    },

    async updateRange(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateRange');
      const workbook = await workbookOf(params, accessToken, 'updateRange');
      const { sheet, cells } = splitRange(requireParam(params, 'range', 'updateRange'), params?.sheet);
      if (!cells) throw new Error('excel.updateRange: "range" must say where to write, e.g. "Orders!B2" or "A2:C3"');
      const input = parseJsonParam(requireParam(params, 'values', 'updateRange'), 'values', 'updateRange');
      if (needsHeaders(input)) {
        throw new Error('excel.updateRange: "values" must be rows as arrays, e.g. [["a", 1], ["b", 2]] — use updateRow to update by column name');
      }
      const { startCol, startRow } = parseAddress(cells);
      const sheetName = sheet ?? (await firstSheetName(workbook, accessToken));
      return await withSession(workbook, accessToken, (headers) =>
        writeRange(workbook, accessToken, sheetName, startCol, startRow, toRows(input, [], 'updateRange'), params?.valueInput, headers)
      );
    },

    async updateRow(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateRow');
      const workbook = await workbookOf(params, accessToken, 'updateRow');
      const row = Number(requireParam(params, 'row', 'updateRow'));
      if (!Number.isInteger(row) || row < 1) throw new Error(`excel.updateRow: "row" must be a row number (1 or more), got ${params.row}`);
      const input = parseJsonParam(requireParam(params, 'values', 'updateRow'), 'values', 'updateRow');
      const sheet = params?.sheet || (await firstSheetName(workbook, accessToken));

      return await withSession(workbook, accessToken, async (headers) => {
        let startCol = 1;
        let names = [];
        if (needsHeaders(input)) {
          const used = await graphFetch(`${sheetPath(workbook, sheet)}/usedRange(valuesOnly=true)?$select=address,values`, accessToken, { headers });
          names = headerNames(used.values?.[0]);
          startCol = parseAddress(used.address).startCol;
        }
        // Columns an object leaves out are sent as null, which Graph skips.
        const [values] = toRows(input, names, 'updateRow');
        const result = await writeRange(workbook, accessToken, sheet, startCol, row, [values], params?.valueInput, headers);
        return { row, updatedRange: result.updatedRange, updatedCells: values.filter((v) => v !== null).length };
      });
    },

    async clearRange(params) {
      const accessToken = requireParam(params, 'accessToken', 'clearRange');
      const workbook = await workbookOf(params, accessToken, 'clearRange');
      const { sheet, cells } = splitRange(requireParam(params, 'range', 'clearRange'), params?.sheet);
      if (!cells) throw new Error('excel.clearRange: "range" must be cells, e.g. "Orders!A2:F100"');
      const sheetName = sheet ?? (await firstSheetName(workbook, accessToken));
      await withSession(workbook, accessToken, (headers) =>
        graphFetch(`${sheetPath(workbook, sheetName)}/range(address='${encodeURIComponent(cells)}')/clear`, accessToken, {
          method: 'POST',
          headers,
          body: JSON.stringify({ applyTo: 'Contents' }),
        })
      );
      return { clearedRange: `${sheetName}!${cells}` };
    },

    async addSheet(params) {
      const accessToken = requireParam(params, 'accessToken', 'addSheet');
      const workbook = await workbookOf(params, accessToken, 'addSheet');
      const name = requireParam(params, 'name', 'addSheet');
      const sheet = await withSession(workbook, accessToken, (headers) =>
        graphFetch(`${workbook}/worksheets/add`, accessToken, { method: 'POST', headers, body: JSON.stringify({ name: String(name) }) })
      );
      return { id: sheet.id, name: sheet.name, position: sheet.position };
    },
  },

  params: {
    createWorkbook: [
      ACCESS_TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', description: 'File name; .xlsx is added if missing.', required: true },
      { name: 'folder', type: 'string', label: 'Folder', description: 'OneDrive folder path or id. Empty = the top of your OneDrive.' },
      { name: 'sheets', type: 'string', label: 'Sheets', description: 'Comma-separated sheet names, e.g. "Orders, Customers". Empty = one called Sheet1.' },
      { name: 'ifExists', type: 'string', label: 'If the name is taken', enum: ['rename', 'fail'], default: 'rename' },
    ],
    getWorkbook: [ACCESS_TOKEN_PARAM, WORKBOOK_PARAM],
    getRows: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'range', type: 'string', label: 'Range', description: 'A sheet name ("Orders") or a range ("Orders!A1:F200", "Orders!A:F"). Empty = all of the first sheet.' },
      { name: 'headerRow', type: 'boolean', label: 'First row has column names', description: 'On: one object per row, keyed by column name, plus _row. Off: rows as arrays.', default: true },
      {
        name: 'valueRender',
        type: 'string',
        label: 'Values',
        description: 'formatted (default) as shown in Excel, e.g. "$1,200.00"; raw gives numbers as numbers; formulas gives formulas.',
        enum: ['formatted', 'raw', 'formulas'],
        default: 'formatted',
      },
    ],
    findRows: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'range', type: 'string', label: 'Range', description: 'A sheet name or range whose first row has the column names. Empty = the first sheet.' },
      { name: 'column', type: 'string', label: 'Column', description: 'Column name from the first row.', required: true },
      { name: 'value', type: 'string', label: 'Value', description: 'The value to look for.' },
      { name: 'match', type: 'string', label: 'Match', enum: ['equals', 'contains'], default: 'equals' },
      { name: 'caseSensitive', type: 'boolean', label: 'Case sensitive', default: false },
    ],
    appendRows: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'sheet', type: 'string', label: 'Sheet', description: 'Sheet to add rows to. Empty = the first sheet. Rows go below the last row with data.' },
      {
        name: 'rows',
        type: 'variable',
        component: 'textarea',
        label: 'Rows',
        description: 'Objects keyed by column name ([{ "Name": "Ana", "Total": 12 }]) or arrays in column order ([["Ana", 12]]). Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    updateRange: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'range', type: 'string', label: 'Range', description: 'Where to write, e.g. "Orders!B2". Values fill right and down from its top-left cell.', required: true },
      { name: 'sheet', type: 'string', label: 'Sheet', description: 'When Range has no sheet name. Empty = the first sheet.' },
      { name: 'values', type: 'variable', component: 'textarea', label: 'Values', description: 'Rows as arrays, e.g. [["Paid", "2026-10-25"]].', required: true },
      VALUE_INPUT_PARAM,
    ],
    updateRow: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'sheet', type: 'string', label: 'Sheet', description: 'Sheet name. Empty = the first sheet.' },
      { name: 'row', type: 'number', label: 'Row number', description: 'The row to update, e.g. the _row of a row from getRows or findRows.', min: 1, required: true },
      {
        name: 'values',
        type: 'variable',
        component: 'textarea',
        label: 'Values',
        description: 'An object keyed by column name ({ "Status": "Paid" }) — columns left out keep their values — or an array in column order starting at column A.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    clearRange: [
      ACCESS_TOKEN_PARAM,
      WORKBOOK_PARAM,
      { name: 'range', type: 'string', label: 'Range', description: 'What to empty, e.g. "Orders!A2:F500". Formatting stays.', required: true },
      { name: 'sheet', type: 'string', label: 'Sheet', description: 'When Range has no sheet name. Empty = the first sheet.' },
    ],
    addSheet: [ACCESS_TOKEN_PARAM, WORKBOOK_PARAM, { name: 'name', type: 'string', label: 'Sheet name', required: true }],
  },

  returns: {
    createWorkbook: 'object',
    getWorkbook: 'object',
    getRows: 'array',
    findRows: 'array',
    appendRows: 'object',
    updateRange: 'object',
    updateRow: 'object',
    clearRange: 'object',
    addSheet: 'object',
  },

  docs: {
    createWorkbook: {
      description: 'Creates an empty .xlsx workbook in OneDrive with the sheets you name. Returns its id, name and url.',
      example:
        "- group: excel\n  name: createWorkbook\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    name: Orders 2026\n    folder: /Documents\n    sheets: 'Orders, Customers'\n  destination: workbook",
    },
    getWorkbook: {
      description: "Returns a workbook's name, url, sheets and tables.",
      example:
        "- group: excel\n  name: getWorkbook\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n  destination: info",
    },
    getRows: {
      description: 'Reads rows from a sheet or range. With "First row has column names" on, returns one object per row keyed by column name, plus _row.',
      example:
        "- group: excel\n  name: getRows\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    range: Orders\n  destination: rows",
    },
    findRows: {
      description: 'Returns the rows whose column equals (or contains) a value, as objects with _row.',
      example:
        "- group: excel\n  name: findRows\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    range: Orders\n    column: Status\n    value: Unpaid\n  destination: unpaid",
    },
    appendRows: {
      description: "Adds rows below the last row with data. Objects are matched to the sheet's column names; arrays go in column order.",
      example:
        "- group: excel\n  name: appendRows\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    sheet: Orders\n    rows: '{= newOrders =}'\n  destination: appended",
    },
    updateRange: {
      description: 'Writes rows of values into a range, starting at its top-left cell.',
      example:
        "- group: excel\n  name: updateRange\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    range: 'Orders!E2'\n    values: '[[\"Paid\"]]'",
    },
    updateRow: {
      description: 'Updates one row by its number. Pass an object to change only the columns you name; the rest keep their values.',
      example:
        "- group: excel\n  name: updateRow\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    sheet: Orders\n    row: '{{ unpaid.first._row }}'\n    values: '{\"Status\": \"Paid\"}'",
    },
    clearRange: {
      description: 'Empties the cells in a range. Formatting and the cells around it stay.',
      example:
        "- group: excel\n  name: clearRange\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    range: 'Orders!A2:F500'",
    },
    addSheet: {
      description: 'Adds a sheet to a workbook.',
      example:
        "- group: excel\n  name: addSheet\n  params:\n    accessToken: '{{ microsoftToken.access_token }}'\n    workbook: /Documents/Orders.xlsx\n    name: November\n  destination: sheet",
    },
  },
};
