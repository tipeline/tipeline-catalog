/**
 * Google Sheets plugin — read, find, append, and update rows in a Google
 * Sheet, plus create spreadsheets and add tabs, via the Sheets API v4.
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
 * `_row` key holding the row's number in the sheet (pass it to updateRow).
 * appendRows/updateRow take the same kind of objects and put each value
 * under the column with that name in the sheet's first row.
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

export default {
  group: 'googlesheets',
  name: 'Google Sheets',
  description:
    'Reads, finds, appends, and updates rows in Google Sheets, and creates spreadsheets and tabs.',
  author: 'Tipeline',
  version: '1.0.0',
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
      const column = requireParam(params, 'column', 'findRows');
      const range = params?.range
        ? normalizeRange(params.range)
        : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));
      const match = params?.match || 'equals';
      const caseSensitive = params?.caseSensitive === true || params?.caseSensitive === 'true';
      const fold = (v) => (caseSensitive ? String(v ?? '') : String(v ?? '').toLowerCase());
      const wanted = fold(params?.value ?? '');

      const rows = rowsToObjects(await readValues(spreadsheetId, range, accessToken));
      if (rows.length > 0 && !(column in rows[0])) {
        const columns = Object.keys(rows[0]).filter((k) => k !== '_row');
        throw new Error(
          `googlesheets.findRows: no column named "${column}" in the first row (columns: ${columns.join(', ')})`
        );
      }
      return rows.filter((row) =>
        match === 'contains' ? fold(row[column]).includes(wanted) : fold(row[column]) === wanted
      );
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
      const sheetPart = params?.sheet
        ? sheetPartOf(params.sheet)
        : quoteSheet(await firstSheetTitle(spreadsheetId, accessToken));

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

    async clearRange(params) {
      const accessToken = requireParam(params, 'accessToken', 'clearRange');
      const spreadsheetId = spreadsheetIdOf(requireParam(params, 'spreadsheetId', 'clearRange'));
      const range = normalizeRange(requireParam(params, 'range', 'clearRange'));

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
      {
        name: 'match',
        type: 'string',
        label: 'Match',
        enum: ['equals', 'contains'],
        default: 'equals',
      },
      { name: 'caseSensitive', type: 'boolean', label: 'Case sensitive', default: false },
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
      { name: 'sheet', type: 'string', label: 'Tab', description: 'Tab name. Empty = the first tab.' },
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
    clearRange: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      {
        name: 'range',
        type: 'string',
        label: 'Range',
        description: 'What to empty, e.g. "Orders!A2:F" (keeps the column names in row 1). Formatting stays.',
        required: true,
      },
    ],
    addSheet: [
      ACCESS_TOKEN_PARAM,
      SPREADSHEET_PARAM,
      { name: 'title', type: 'string', label: 'Tab name', required: true },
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
    clearRange: 'object',
    addSheet: 'object',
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
    clearRange: {
      description: 'Empties the cells in a range. Formatting and the cells around it stay.',
      example:
        "- group: googlesheets\n  name: clearRange\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    range: 'Orders!A2:F'",
    },
    addSheet: {
      description: 'Adds a tab to a spreadsheet.',
      example:
        "- group: googlesheets\n  name: addSheet\n  params:\n    accessToken: '{{ googleToken.access_token }}'\n    spreadsheetId: '{{ spreadsheet }}'\n    title: 'November'\n  destination: tab",
    },
  },
};
