/**
 * Google Sheets plugin — read, find, append, update, upsert and delete rows
 * and columns in a Google Sheet, plus create spreadsheets and add or delete
 * tabs, via the Sheets API v4. (Deleting a whole spreadsheet is the
 * google-drive plugin's job: it moves the file to the trash.)
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/google-sheets. No npm dependencies — everything runs
 * on Node's built-in fetch.
 *
 * Auth: this plugin does not perform OAuth itself. Run the built-in `api`
 * group's `auth` action (type: oauth2) first with the
 * https://www.googleapis.com/auth/spreadsheets scope, then pass its
 * access_token into these actions as `accessToken`.
 *
 * Spreadsheets: every `spreadsheetId` param also takes the sheet's full URL
 * (https://docs.google.com/spreadsheets/d/<id>/edit...), so people can paste
 * what's in their address bar.
 *
 * Rows as objects: getRows/findRows read the first row of the range as
 * column names and return one object per row, keyed by those names, plus a
 * `_row` key holding the row's number in the sheet (pass it to updateRow or
 * deleteRows). appendRows/updateRow/updateMatchingRows/upsertRows take the
 * same kind of objects and put each value under the column with that name in
 * the sheet's first row.
 *
 * Usage in a task YAML: see plugins/google-sheets/examples/google-sheets-demo.yml
 */

const SHEETS_URL = 'https://sheets.googleapis.com/v4/spreadsheets';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`googlesheets.${actionName}: "${name}" param is required`);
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
      `googlesheets.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Accepts a bare spreadsheet ID or any docs.google.com/spreadsheets/d/<id>/... URL.
function spreadsheetIdOf(value) {
  const match = /\/spreadsheets\/d\/([\w-]+)/.exec(String(value));
  return match ? match[1] : String(value).trim();
}

async function sheetsFetch(url, accessToken, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    let message = body;
    try {
      message = JSON.parse(body).error?.message ?? body;
    } catch {
      // not JSON — keep the raw body
    }
    throw new Error(`Google Sheets API error: ${response.status} ${response.statusText} - ${message}`);
  }

  return response;
}

function quoteSheet(title) {
  return `'${String(title).replace(/'/g, "''")}'`;
}

const A1_ONLY = /^\$?[A-Za-z]{0,3}\$?\d*(:\$?[A-Za-z]{0,3}\$?\d*)?$/;

// "Sheet1", "My Sheet", "'My Sheet'!A1:D", "A1:D10" → a range the API takes.
// A bare tab name gets quoted so names with spaces or punctuation work.
function normalizeRange(range) {
  const value = String(range).trim();
  if (value.includes('!') || value.startsWith("'") || A1_ONLY.test(value)) return value;
  return quoteSheet(value);
}

// The tab part of a range ("'My Sheet'" from "'My Sheet'!A1:D"), or null when
// the range is a bare A1 reference, which the API applies to the first tab.
function sheetPartOf(range) {
  const value = normalizeRange(range);
  if (value.includes('!')) return value.slice(0, value.lastIndexOf('!'));
  return A1_ONLY.test(value) ? null : value;
}

// First row number a values response covers ("Sheet1!A3:D20" → 3).
function startRowOf(responseRange) {
  const a1 = String(responseRange ?? '').split('!').pop();
  const match = /^\$?[A-Za-z]*\$?(\d+)/.exec(a1);
  return match ? Number(match[1]) : 1;
}

function cellValue(value) {
  if (value === undefined) return null;
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function firstSheetTitle(spreadsheetId, accessToken) {
  const response = await sheetsFetch(
    `${SHEETS_URL}/${spreadsheetId}?fields=sheets.properties.title`,
    accessToken
  );
  const title = (await response.json()).sheets?.[0]?.properties?.title;
  if (!title) throw new Error('Google Sheets API error: the spreadsheet has no tabs');
  return title;
}

async function readValues(spreadsheetId, range, accessToken, valueRender = 'FORMATTED_VALUE') {
  const query = new URLSearchParams({
    valueRenderOption: valueRender,
    dateTimeRenderOption: 'FORMATTED_STRING',
  });
  const response = await sheetsFetch(
    `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}?${query}`,
    accessToken
  );
  return await response.json();
}

function headerNames(headerRow) {
  return (headerRow ?? []).map((name, i) => String(name ?? '').trim() || `column${i + 1}`);
}

function rowsToObjects(valueRange) {
  const values = valueRange.values ?? [];
  if (values.length === 0) return [];
  const headers = headerNames(values[0]);
  const startRow = startRowOf(valueRange.range);
  return values.slice(1).map((row, i) => {
    const record = { _row: startRow + i + 1 };
    headers.forEach((header, col) => {
      record[header] = row[col] ?? '';
    });
    return record;
  });
}

async function readHeaders(spreadsheetId, sheetPart, accessToken) {
  const range = sheetPart ? `${sheetPart}!1:1` : '1:1';
  const valueRange = await readValues(spreadsheetId, range, accessToken);
  const headers = headerNames(valueRange.values?.[0]);
  if (headers.length === 0) {
    throw new Error(
      'the sheet has no column names in its first row — add them, or pass rows as arrays instead of objects'
    );
  }
  return headers;
}

// Objects become arrays in the sheet's column order. Keys starting with "_"
// (such as _row from getRows) are skipped; any other unknown key is an error,
// so a misspelt column name doesn't silently drop its value.
function objectToRow(record, headers, actionName) {
  const unknown = Object.keys(record).filter((key) => !key.startsWith('_') && !headers.includes(key));
  if (unknown.length > 0) {
    throw new Error(
      `googlesheets.${actionName}: no column named ${unknown.map((k) => `"${k}"`).join(', ')} in the sheet's first row (columns: ${headers.join(', ')})`
    );
  }
  return headers.map((header) => (header in record ? cellValue(record[header]) : null));
}

function toRows(input, headers, actionName) {
  // A list of rows holds arrays or objects; anything else (one object, or one
  // array of plain values) is a single row.
  const isRowList = Array.isArray(input) && input.some((v) => v !== null && typeof v === 'object');
  const list = isRowList ? input : [input];
  return list.map((row) =>
    Array.isArray(row) ? row.map(cellValue) : objectToRow(row, headers, actionName)
  );
}

function needsHeaders(input) {
  const list = Array.isArray(input) ? input : [input];
  return list.some((row) => row !== null && typeof row === 'object' && !Array.isArray(row));
}

function isTrue(value) {
  return value === true || value === 'true';
}

// Lists arrive as arrays, JSON strings ("[5, 8]") or comma/newline text ("5, 8").
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [value];
  const text = value.trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text);
    } catch {
      // not JSON — split it as text below
    }
  }
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// "Orders", "'My Sheet'", "'My Sheet'!A1:D" → the tab's title ("My Sheet").
function tabTitleOf(value) {
  let title = String(value).trim();
  if (title.includes('!')) title = title.slice(0, title.lastIndexOf('!'));
  if (title.length >= 2 && title.startsWith("'") && title.endsWith("'")) {
    title = title.slice(1, -1).replace(/''/g, "'");
  }
  return title;
}

// A tab's properties (sheetId, title, gridProperties), found by title or by
// its numeric id (the gid in the URL). An empty `sheet` means the first tab.
async function findSheet(spreadsheetId, sheet, accessToken, actionName) {
  const response = await sheetsFetch(`${SHEETS_URL}/${spreadsheetId}?fields=sheets.properties`, accessToken);
  const tabs = ((await response.json()).sheets ?? []).map((s) => s.properties);
  if (tabs.length === 0) throw new Error('Google Sheets API error: the spreadsheet has no tabs');
  if (sheet === undefined || sheet === null || sheet === '') return tabs[0];

  const title = tabTitleOf(sheet);
  const found =
    tabs.find((tab) => tab.title === title) ??
    (/^\d+$/.test(title) ? tabs.find((tab) => String(tab.sheetId) === title) : undefined);
  if (!found) {
    throw new Error(
      `googlesheets.${actionName}: no tab named "${title}" (tabs: ${tabs.map((t) => t.title).join(', ')})`
    );
  }
  return found;
}

async function batchUpdate(spreadsheetId, requests, accessToken) {
  const response = await sheetsFetch(`${SHEETS_URL}/${spreadsheetId}:batchUpdate`, accessToken, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });
  return await response.json();
}

// Writes several rows in one request. Each entry is { row, values }; null
// values are skipped by the API, so those cells keep what they had.
async function writeRows(spreadsheetId, sheetPart, entries, valueInput, accessToken) {
  const response = await sheetsFetch(`${SHEETS_URL}/${spreadsheetId}/values:batchUpdate`, accessToken, {
    method: 'POST',
    body: JSON.stringify({
      valueInputOption: valueInput || 'USER_ENTERED',
      data: entries.map(({ row, values }) => ({ range: `${sheetPart}!A${row}`, values: [values] })),
    }),
  });
  return await response.json();
}

// The tab to work on as a quoted range part; the first tab when empty.
async function sheetPartFor(params, spreadsheetId, accessToken) {
  return params?.sheet
    ? sheetPartOf(params.sheet)
    : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));
}

// Keeps the rows whose `column` equals (or contains) `value`, the way
// findRows and updateMatchingRows both match.
function filterRows(rows, params, actionName) {
  const column = requireParam(params, 'column', actionName);
  const match = params?.match || 'equals';
  const caseSensitive = isTrue(params?.caseSensitive);
  const fold = (v) => (caseSensitive ? String(v ?? '') : String(v ?? '').toLowerCase());
  const wanted = fold(params?.value ?? '');

  if (rows.length > 0 && !(column in rows[0])) {
    const columns = Object.keys(rows[0]).filter((k) => k !== '_row');
    throw new Error(
      `googlesheets.${actionName}: no column named "${column}" in the first row (columns: ${columns.join(', ')})`
    );
  }
  return rows.filter((row) =>
    match === 'contains' ? fold(row[column]).includes(wanted) : fold(row[column]) === wanted
  );
}

// Row numbers from 5, "5", "8-10", "5, 8", or rows from getRows/findRows
// (their _row).
function rowNumbersOf(value, actionName) {
  const numbers = [];
  for (const item of parseList(value)) {
    const raw = item !== null && typeof item === 'object' ? item._row : item;
    const range = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(raw));
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])].sort((a, b) => a - b);
      for (let n = from; n <= to; n++) numbers.push(n);
      continue;
    }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(
        `googlesheets.${actionName}: "${raw}" is not a row number — pass numbers like 5, ranges like 8-10, or rows from getRows/findRows`
      );
    }
    numbers.push(n);
  }
  return numbers;
}

// Sorted, de-duplicated positions grouped into runs, last run first, so
// deleting one run doesn't shift the positions of the ones still to delete.
function runsFromEnd(positions) {
  const runs = [];
  for (const n of [...new Set(positions)].sort((a, b) => b - a)) {
    const last = runs.at(-1);
    if (last && last.start === n + 1) last.start = n;
    else runs.push({ start: n, end: n });
  }
  return runs;
}

// 0 → "A", 25 → "Z", 26 → "AA".
function columnLetter(index) {
  let n = index + 1;
  let letters = '';
  while (n > 0) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

// "A" → 0, "AA" → 26.
function columnIndexOf(letters) {
  let n = 0;
  for (const c of letters.toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n - 1;
}

const VALUE_INPUT_PARAM = {
  name: 'valueInput',
  type: 'string',
  label: 'Value Input',
  description:
    'USER_ENTERED (default) reads values the way typing them would: "=SUM(A1:A3)" becomes a formula, "2026-10-25" a date. RAW stores them exactly as given.',
  enum: ['USER_ENTERED', 'RAW'],
  default: 'USER_ENTERED',
};

const ACCESS_TOKEN_PARAM = {
  name: 'accessToken',
  type: 'string',
  label: 'Access Token',
  description: 'OAuth2 access token with the spreadsheets scope, e.g. {{ googleToken.access_token }}.',
  required: true,
};

const SPREADSHEET_PARAM = {
  name: 'spreadsheetId',
  type: 'string',
  label: 'Spreadsheet',
  description: "The spreadsheet's URL or ID (the part after /d/ in its URL).",
  required: true,
};

const TAB_PARAM = { name: 'sheet', type: 'string', label: 'Tab', description: 'Tab name. Empty = the first tab.' };

const MATCH_PARAM = {
  name: 'match',
  type: 'string',
  label: 'Match',
  enum: ['equals', 'contains'],
  default: 'equals',
};

const CASE_SENSITIVE_PARAM = { name: 'caseSensitive', type: 'boolean', label: 'Case sensitive', default: false };

export default {
  group: 'googlesheets',
  name: 'Google Sheets',
  description:
    'Reads, finds, appends, updates, upserts and deletes rows in Google Sheets, and creates spreadsheets and adds or deletes tabs.',
  author: 'Tipeline',
  version: '1.1.0',
  image: 'image.png',

  actions: {
    async createSpreadsheet(params) {
      const accessToken = requireParam(params, 'accessToken', 'createSpreadsheet');
      const title = requireParam(params, 'title', 'createSpreadsheet');
      const sheetNames = String(params?.sheets ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const response = await sheetsFetch(SHEETS_URL, accessToken, {
        method: 'POST',
        body: JSON.stringify({
          properties: { title },
          ...(sheetNames.length ? { sheets: sheetNames.map((t) => ({ properties: { title: t } })) } : {}),
        }),
      });
      const created = await response.json();
      return {
        id: created.spreadsheetId,
        title: created.properties?.title,
        url: created.spreadsheetUrl,
        sheets: (created.sheets ?? []).map((s) => s.properties?.title),
      };
    },

    async getSpreadsheet(params) {
      const accessToken = requireParam(params, 'accessToken', 'getSpreadsheet');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'getSpreadsheet'));

      const response = await sheetsFetch(
        `${SHEETS_URL}/${spreadsheetId}?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets.properties`,
        accessToken
      );
      const sheet = await response.json();
      return {
        id: sheet.spreadsheetId,
        title: sheet.properties?.title,
        url: sheet.spreadsheetUrl,
        sheets: (sheet.sheets ?? []).map(({ properties: p }) => ({
          id: p.sheetId,
          title: p.title,
          index: p.index,
          rowCount: p.gridProperties?.rowCount,
          columnCount: p.gridProperties?.columnCount,
        })),
      };
    },

    async getRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'getRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'getRows'));
      const range = params?.range
        ? normalizeRange(params.range)
        : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));
      const headerRow = params?.headerRow !== false && params?.headerRow !== 'false';

      const valueRange = await readValues(
        spreadsheetId,
        range,
        accessToken,
        params?.valueRender || 'FORMATTED_VALUE'
      );
      return headerRow ? rowsToObjects(valueRange) : (valueRange.values ?? []);
    },

    async findRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'findRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'findRows'));
      requireParam(params, 'column', 'findRows');
      const range = params?.range
        ? normalizeRange(params.range)
        : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));

      const rows = rowsToObjects(await readValues(spreadsheetId, range, accessToken));
      return filterRows(rows, params, 'findRows');
    },

    async appendRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'appendRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'appendRows'));
      const rows = parseJsonParam(requireParam(params, 'rows', 'appendRows'), 'rows', 'appendRows');
      const range = params?.range
        ? normalizeRange(params.range)
        : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));

      const headers = needsHeaders(rows)
        ? await readHeaders(spreadsheetId, sheetPartOf(range), accessToken)
        : [];
      const values = toRows(rows, headers, 'appendRows');

      const query = new URLSearchParams({
        valueInputOption: params?.valueInput || 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
      });
      const response = await sheetsFetch(
        `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}:append?${query}`,
        accessToken,
        { method: 'POST', body: JSON.stringify({ values }) }
      );
      const { updates } = await response.json();
      return {
        updatedRange: updates?.updatedRange,
        updatedRows: updates?.updatedRows ?? 0,
        updatedCells: updates?.updatedCells ?? 0,
      };
    },

    async updateRange(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateRange');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'updateRange'));
      const range = normalizeRange(requireParam(params, 'range', 'updateRange'));
      const input = parseJsonParam(requireParam(params, 'values', 'updateRange'), 'values', 'updateRange');
      if (needsHeaders(input)) {
        throw new Error(
          'googlesheets.updateRange: "values" must be rows as arrays, e.g. [["a", 1], ["b", 2]] — use updateRow to update by column name'
        );
      }
      const values = toRows(input, [], 'updateRange');

      const response = await sheetsFetch(
        `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=${params?.valueInput || 'USER_ENTERED'}`,
        accessToken,
        { method: 'PUT', body: JSON.stringify({ values }) }
      );
      const result = await response.json();
      return {
        updatedRange: result.updatedRange,
        updatedRows: result.updatedRows ?? 0,
        updatedCells: result.updatedCells ?? 0,
      };
    },

    async updateRow(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateRow');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'updateRow'));
      const row = Number(requireParam(params, 'row', 'updateRow'));
      if (!Number.isInteger(row) || row < 1) {
        throw new Error(`googlesheets.updateRow: "row" must be a row number (1 or more), got ${params.row}`);
      }
      const input = parseJsonParam(requireParam(params, 'values', 'updateRow'), 'values', 'updateRow');
      const sheetPart = await sheetPartFor(params, spreadsheetId, accessToken);

      const headers = needsHeaders(input) ? await readHeaders(spreadsheetId, sheetPart, accessToken) : [];
      // Columns an object leaves out are sent as null, which the API skips —
      // their cells keep what they had.
      const [values] = toRows(input, headers, 'updateRow');
      const range = `${sheetPart}!A${row}`;

      const response = await sheetsFetch(
        `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=${params?.valueInput || 'USER_ENTERED'}`,
        accessToken,
        { method: 'PUT', body: JSON.stringify({ values: [values] }) }
      );
      const result = await response.json();
      return { row, updatedRange: result.updatedRange, updatedCells: result.updatedCells ?? 0 };
    },

    async updateMatchingRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'updateMatchingRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'updateMatchingRows'));
      requireParam(params, 'column', 'updateMatchingRows');
      const input = parseJsonParam(
        requireParam(params, 'values', 'updateMatchingRows'),
        'values',
        'updateMatchingRows'
      );
      const sheetPart = await sheetPartFor(params, spreadsheetId, accessToken);

      const existing = await readValues(spreadsheetId, sheetPart, accessToken);
      const matches = filterRows(rowsToObjects(existing), params, 'updateMatchingRows');
      if (matches.length === 0) return { matched: 0, rows: [], updatedCells: 0 };

      const headers = headerNames(existing.values?.[0]);
      const [values] = toRows(input, headers, 'updateMatchingRows');
      const entries = matches.map(({ _row }) => ({ row: _row, values }));
      const result = await writeRows(spreadsheetId, sheetPart, entries, params?.valueInput, accessToken);
      return {
        matched: matches.length,
        rows: matches.map(({ _row }) => _row),
        updatedCells: result.totalUpdatedCells ?? 0,
      };
    },

    async upsertRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'upsertRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'upsertRows'));
      const keyColumn = requireParam(params, 'keyColumn', 'upsertRows');
      const input = parseJsonParam(requireParam(params, 'rows', 'upsertRows'), 'rows', 'upsertRows');
      const list = Array.isArray(input) ? input : [input];
      if (list.some((row) => row === null || typeof row !== 'object' || Array.isArray(row))) {
        throw new Error(
          'googlesheets.upsertRows: "rows" must be objects keyed by column name, e.g. [{ "Email": "ana@example.com", "Total": 12 }]; the key column says which row each one updates'
        );
      }
      const sheetPart = await sheetPartFor(params, spreadsheetId, accessToken);

      const existing = await readValues(spreadsheetId, sheetPart, accessToken);
      const headers = headerNames(existing.values?.[0]);
      if (headers.length === 0) {
        throw new Error('googlesheets.upsertRows: the sheet has no column names in its first row — add them first');
      }
      if (!headers.includes(keyColumn)) {
        throw new Error(
          `googlesheets.upsertRows: no column named "${keyColumn}" in the first row (columns: ${headers.join(', ')})`
        );
      }

      // Keys compare as trimmed text, so 12 matches a cell showing "12".
      const keyOf = (value) => String(value ?? '').trim();
      const sheetRowsByKey = new Map();
      for (const record of rowsToObjects(existing)) {
        const key = keyOf(record[keyColumn]);
        if (!key) continue;
        if (!sheetRowsByKey.has(key)) sheetRowsByKey.set(key, []);
        sheetRowsByKey.get(key).push(record._row);
      }

      // The same key twice in the input becomes one row: later values win.
      const inputByKey = new Map();
      for (const record of list) {
        const key = keyOf(record[keyColumn]);
        if (!key) {
          throw new Error(`googlesheets.upsertRows: every row needs a value in "${keyColumn}", the key column`);
        }
        inputByKey.set(key, { ...inputByKey.get(key), ...record });
      }

      const keyIndex = headers.indexOf(keyColumn);
      const updates = [];
      const appends = [];
      for (const [key, record] of inputByKey) {
        const values = objectToRow(record, headers, 'upsertRows');
        const rows = sheetRowsByKey.get(key);
        if (rows) {
          // The key cell already matches; leave it as it is (null = untouched).
          const changed = values.map((v, i) => (i === keyIndex ? null : v));
          rows.forEach((row) => updates.push({ key, row, values: changed }));
        } else {
          appends.push({ key, values });
        }
      }

      if (updates.length > 0) {
        await writeRows(spreadsheetId, sheetPart, updates, params?.valueInput, accessToken);
      }
      let firstAppendedRow = null;
      if (appends.length > 0) {
        const query = new URLSearchParams({
          valueInputOption: params?.valueInput || 'USER_ENTERED',
          insertDataOption: 'INSERT_ROWS',
        });
        const response = await sheetsFetch(
          `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(sheetPart)}:append?${query}`,
          accessToken,
          { method: 'POST', body: JSON.stringify({ values: appends.map((a) => a.values) }) }
        );
        const updatedRange = (await response.json()).updates?.updatedRange;
        firstAppendedRow = updatedRange ? startRowOf(updatedRange) : null;
      }

      return {
        updated: updates.length,
        appended: appends.length,
        rows: [
          ...updates.map(({ key, row }) => ({ key, row, action: 'updated' })),
          ...appends.map(({ key }, i) => ({
            key,
            row: firstAppendedRow === null ? null : firstAppendedRow + i,
            action: 'appended',
          })),
        ],
      };
    },

    async deleteRows(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteRows');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'deleteRows'));
      const rows = rowNumbersOf(requireParam(params, 'rows', 'deleteRows'), 'deleteRows');
      if (rows.length === 0) return { deleted: 0, rows: [] };
      const tab = await findSheet(spreadsheetId, params?.sheet, accessToken, 'deleteRows');

      // Rows go last first, so the numbers people got from findRows stay right.
      const runs = runsFromEnd(rows);
      await batchUpdate(
        spreadsheetId,
        runs.map(({ start, end }) => ({
          deleteDimension: {
            range: { sheetId: tab.sheetId, dimension: 'ROWS', startIndex: start - 1, endIndex: end },
          },
        })),
        accessToken
      );
      const deleted = [...new Set(rows)].sort((a, b) => a - b);
      return { sheet: tab.title, deleted: deleted.length, rows: deleted };
    },

    async deleteColumns(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteColumns');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'deleteColumns'));
      const wanted = parseList(requireParam(params, 'columns', 'deleteColumns')).map((c) => String(c).trim());
      const tab = await findSheet(spreadsheetId, params?.sheet, accessToken, 'deleteColumns');
      const headerRange = await readValues(spreadsheetId, `${quoteSheet(tab.title)}!1:1`, accessToken);
      const headers = (headerRange.values?.[0] ?? []).map((name) => String(name ?? '').trim());

      // A column name from row 1 wins over a letter, so a column called "ID"
      // is that column, not column ID.
      const indexes = [];
      for (const column of wanted) {
        const byName = headers.indexOf(column);
        const letters = /^([A-Za-z]{1,3})(?::([A-Za-z]{1,3}))?$/.exec(column);
        if (byName !== -1) {
          indexes.push(byName);
        } else if (letters) {
          const [from, to] = [columnIndexOf(letters[1]), columnIndexOf(letters[2] ?? letters[1])].sort(
            (a, b) => a - b
          );
          for (let i = from; i <= to; i++) indexes.push(i);
        } else {
          throw new Error(
            `googlesheets.deleteColumns: no column named "${column}" in the first row (columns: ${headers.filter(Boolean).join(', ')}); pass a column name or letters like "C" or "C:E"`
          );
        }
      }
      if (indexes.length === 0) return { sheet: tab.title, deleted: 0, columns: [] };

      const runs = runsFromEnd(indexes.map((i) => i + 1));
      await batchUpdate(
        spreadsheetId,
        runs.map(({ start, end }) => ({
          deleteDimension: {
            range: { sheetId: tab.sheetId, dimension: 'COLUMNS', startIndex: start - 1, endIndex: end },
          },
        })),
        accessToken
      );
      const deleted = [...new Set(indexes)].sort((a, b) => a - b);
      return {
        sheet: tab.title,
        deleted: deleted.length,
        columns: deleted.map((i) => ({ letter: columnLetter(i), name: headers[i] ?? '' })),
      };
    },

    async clearRange(params) {
      const accessToken = requireParam(params, 'accessToken', 'clearRange');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'clearRange'));
      let range = normalizeRange(requireParam(params, 'range', 'clearRange'));

      if (isTrue(params?.keepHeader)) {
        if (range.includes('!') || A1_ONLY.test(range)) {
          throw new Error(
            'googlesheets.clearRange: "Keep first row" works with a tab name such as "Orders"; for a range, start it at row 2 instead, e.g. "Orders!A2:F"'
          );
        }
        const tab = await findSheet(spreadsheetId, range, accessToken, 'clearRange');
        const rowCount = tab.gridProperties?.rowCount ?? 1;
        if (rowCount < 2) return { clearedRange: null };
        range = `${quoteSheet(tab.title)}!2:${rowCount}`;
      }

      const response = await sheetsFetch(
        `${SHEETS_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}:clear`,
        accessToken,
        { method: 'POST', body: '{}' }
      );
      return { clearedRange: (await response.json()).clearedRange };
    },

    async addSheet(params) {
      const accessToken = requireParam(params, 'accessToken', 'addSheet');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'addSheet'));
      const title = requireParam(params, 'title', 'addSheet');

      const response = await sheetsFetch(`${SHEETS_URL}/${spreadsheetId}:batchUpdate`, accessToken, {
        method: 'POST',
        body: JSON.stringify({ requests: [{ addSheet: { properties: { title } } }] }),
      });
      const properties = (await response.json()).replies?.[0]?.addSheet?.properties ?? {};
      return { id: properties.sheetId, title: properties.title, index: properties.index };
    },

    async deleteSheet(params) {
      const accessToken = requireParam(params, 'accessToken', 'deleteSheet');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'deleteSheet'));
      // Required, not "first tab when empty": deleting must name its target.
      const sheet = requireParam(params, 'sheet', 'deleteSheet');
      const tab = await findSheet(spreadsheetId, sheet, accessToken, 'deleteSheet');

      await batchUpdate(spreadsheetId, [{ deleteSheet: { sheetId: tab.sheetId } }], accessToken);
      return { id: tab.sheetId, title: tab.title, deleted: true };
    },
  },

  params: {
    createSpreadsheet: [
      ACCESS_TOKEN_PARAM,
      { name: 'title', type: 'string', label: 'Title', required: true },
      {
        name: 'sheets',
        type: 'string',
        label: 'Tabs',
        description: 'Comma-separated tab names, e.g. "Orders, Customers". Empty = one tab called Sheet1.',
      },
    ],
    getSpreadsheet: [ACCESS_TOKEN_PARAM, SPREADSHEET_PARAM],
    getRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Range',
        description: 'A tab name ("Orders") or a range ("Orders!A1:F"). Empty = the whole first tab.',
      },
      {
        name: 'headerRow',
        type: 'boolean',
        label: 'First row has column names',
        description: 'On: one object per row, keyed by column name, plus _row. Off: rows as arrays.',
        default: true,
      },
      {
        name: 'valueRender',
        type: 'string',
        label: 'Values',
        description:
          'FORMATTED_VALUE (default) gives values as shown in the sheet, e.g. "$1,200.00". UNFORMATTED_VALUE gives numbers as numbers. FORMULA gives formulas.',
        enum: ['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA'],
        default: 'FORMATTED_VALUE',
      },
    ],
    findRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Range',
        description: 'A tab name or range whose first row has the column names. Empty = the first tab.',
      },
      { name: 'column', type: 'string', label: 'Column', description: 'Column name from the first row.', required: true },
      { name: 'value', type: 'string', label: 'Value', description: 'The value to look for.' },
      MATCH_PARAM,
      CASE_SENSITIVE_PARAM,
    ],
    appendRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Tab',
        description: 'The tab to add rows to, e.g. "Orders". Empty = the first tab. Rows go after the last row with data.',
      },
      {
        name: 'rows',
        type: 'variable',
        component: 'textarea',
        label: 'Rows',
        description:
          'Objects keyed by column name ([{ "Name": "Ana", "Total": 12 }]) or arrays in column order ([["Ana", 12]]). One object or array adds one row. Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    updateRange: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Range',
        description: 'Where to write, e.g. "Orders!B2" or "Orders!A2:C3". Values fill to the right and down from its top-left cell.',
        required: true,
      },
      {
        name: 'values',
        type: 'variable',
        component: 'textarea',
        label: 'Values',
        description: 'Rows as arrays, e.g. [["Paid", "2026-10-25"]]. Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    updateRow: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      TAB_PARAM,
      {
        name: 'row',
        type: 'number',
        label: 'Row number',
        description: 'The row to update, e.g. the _row of a row from getRows or findRows.',
        min: 1,
        required: true,
      },
      {
        name: 'values',
        type: 'variable',
        component: 'textarea',
        label: 'Values',
        description:
          'An object keyed by column name ({ "Status": "Paid" }) — columns left out keep their values — or an array in column order starting at column A.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    updateMatchingRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      TAB_PARAM,
      { name: 'column', type: 'string', label: 'Column', description: 'Column name from the first row to match on.', required: true },
      { name: 'value', type: 'string', label: 'Value', description: 'Rows whose column has this value get updated.' },
      MATCH_PARAM,
      CASE_SENSITIVE_PARAM,
      {
        name: 'values',
        type: 'variable',
        component: 'textarea',
        label: 'Values',
        description:
          'An object keyed by column name ({ "Status": "Paid" }); columns left out keep their values. Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    upsertRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      TAB_PARAM,
      {
        name: 'keyColumn',
        type: 'string',
        label: 'Key column',
        description:
          'Column name that identifies a row, e.g. "Email". Rows with the same value are updated; new values are added at the end.',
        required: true,
      },
      {
        name: 'rows',
        type: 'variable',
        component: 'textarea',
        label: 'Rows',
        description:
          'Objects keyed by column name, each with a value in the key column: [{ "Email": "ana@example.com", "Total": 12 }]. Columns left out keep their values. Type literal JSON, or a {= varName =} reference.',
        required: true,
      },
      VALUE_INPUT_PARAM,
    ],
    deleteRows: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      TAB_PARAM,
      {
        name: 'rows',
        type: 'variable',
        label: 'Rows',
        description:
          'Row numbers to delete: 5, "5, 8, 10-12", or rows from getRows/findRows (their _row is used), e.g. {= unpaid =}. The rows below move up.',
        required: true,
      },
    ],
    deleteColumns: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      TAB_PARAM,
      {
        name: 'columns',
        type: 'variable',
        label: 'Columns',
        description:
          'Column names from the first row or letters, comma-separated: "Notes, F, H:J". A name wins over letters. The columns to the right move left.',
        required: true,
      },
    ],
    clearRange: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Range',
        description:
          'What to empty: a tab name ("Orders") or a range ("Orders!A2:F"). Formatting stays, and no rows are removed.',
        required: true,
      },
      {
        name: 'keepHeader',
        type: 'boolean',
        label: 'Keep first row',
        description: 'With a tab name: empty everything except the column names in row 1.',
        default: false,
      },
    ],
    addSheet: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      { name: 'title', type: 'string', label: 'Tab name', required: true },
    ],
    deleteSheet: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'sheet',
        type: 'string',
        label: 'Tab',
        description: "The tab to delete, by name or by its id (the gid in the URL). This can't be undone.",
        required: true,
      },
    ],
  },

  returns: {
    createSpreadsheet: 'object',
    getSpreadsheet: 'object',
    getRows: 'array',
    findRows: 'array',
    appendRows: 'object',
    updateRange: 'object',
    updateRow: 'object',
    updateMatchingRows: 'object',
    upsertRows: 'object',
    deleteRows: 'object',
    deleteColumns: 'object',
    clearRange: 'object',
    addSheet: 'object',
    deleteSheet: 'object',
  },

  docs: {
    createSpreadsheet: {
      description: 'Creates a spreadsheet and returns its id, url and tab names.',
      example:
        "- group: googlesheets\n  name: createSpreadsheet\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    title: 'Orders 2026'\n    sheets: 'Orders, Customers'\n  destination: sheet",
    },
    getSpreadsheet: {
      description: "Returns a spreadsheet's title, url and tabs (with their sizes).",
      example:
        "- group: googlesheets\n  name: getSpreadsheet\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n  destination: info",
    },
    getRows: {
      description:
        'Reads rows from a tab or range. With "First row has column names" on, returns one object per row keyed by column name, plus _row (its row number).',
      example:
        "- group: googlesheets\n  name: getRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: Orders\n  destination: rows",
    },
    findRows: {
      description: 'Returns the rows whose column equals (or contains) a value, as objects with _row.',
      example:
        "- group: googlesheets\n  name: findRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: Orders\n    column: Status\n    value: Unpaid\n  destination: unpaid",
    },
    appendRows: {
      description:
        "Adds rows after the last row with data. Objects are matched to the sheet's column names; arrays go in column order.",
      example:
        "- group: googlesheets\n  name: appendRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: Orders\n    rows: '{= newOrders =}'\n  destination: appended",
    },
    updateRange: {
      description: 'Writes rows of values into a range, starting at its top-left cell.',
      example:
        "- group: googlesheets\n  name: updateRange\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: 'Orders!E2'\n    values: '[[\"Paid\"]]'",
    },
    updateRow: {
      description:
        'Updates one row by its number. Pass an object to change only the columns you name; the rest keep their values.',
      example:
        "- group: googlesheets\n  name: updateRow\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Orders\n    row: '{{ unpaid.first._row }}'\n    values: '{\"Status\": \"Paid\"}'",
    },
    updateMatchingRows: {
      description:
        'Updates every row whose column equals (or contains) a value. Returns how many matched and their row numbers; no match updates nothing.',
      example:
        "- group: googlesheets\n  name: updateMatchingRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Orders\n    column: 'Order Id'\n    value: '{{ order.id }}'\n    values: '{\"Status\": \"Shipped\"}'\n  destination: shipped",
    },
    upsertRows: {
      description:
        'Updates the rows whose key column matches, and adds the rest at the end ("append or update"). Returns counts and, per row, its key, row number and whether it was updated or appended.',
      example:
        "- group: googlesheets\n  name: upsertRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Customers\n    keyColumn: Email\n    rows: '{= customers =}'\n  destination: synced",
    },
    deleteRows: {
      description:
        'Deletes rows by number (or the rows getRows/findRows returned); the rows below move up.',
      example:
        "- group: googlesheets\n  name: deleteRows\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Orders\n    rows: '{= cancelled =}'\n  destination: removed",
    },
    deleteColumns: {
      description: 'Deletes columns by name (from the first row) or letter; the columns to the right move left.',
      example:
        "- group: googlesheets\n  name: deleteColumns\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Orders\n    columns: 'Notes, H:J'\n  destination: removed",
    },
    clearRange: {
      description:
        'Empties the cells in a range or a whole tab (optionally keeping the first row). Formatting and the cells around it stay.',
      example:
        "- group: googlesheets\n  name: clearRange\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: Orders\n    keepHeader: true",
    },
    addSheet: {
      description: 'Adds a tab to a spreadsheet.',
      example:
        "- group: googlesheets\n  name: addSheet\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    title: 'November'\n  destination: tab",
    },
    deleteSheet: {
      description: "Deletes a tab and everything on it, by name or id. It can't be undone.",
      example:
        "- group: googlesheets\n  name: deleteSheet\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    sheet: Scratch\n  destination: deleted",
    },
  },
};
