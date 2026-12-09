/**
 * Airtable plugin — list, get, create, update (or upsert) and delete records,
 * and list bases and their tables, via the Airtable Web API v0.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/airtable. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a personal access token as `token`. Create one at
 * https://airtable.com/create/tokens with the scopes data.records:read,
 * data.records:write and schema.bases:read, and give it access to the bases
 * it should reach. Workflows read it from ~/.tipeline/.env as
 * {{ _env.AIRTABLE_TOKEN }}.
 *
 * Bases and tables: `base` takes the base ID (app...) or any Airtable link
 * into it — a link to a table or view (https://airtable.com/app.../tbl.../viw...)
 * also sets the table and view, so `table` can stay empty. `table` takes the
 * table's name or ID.
 *
 * Records as objects: records come out as { _id, _createdTime, <field>: value }
 * and go in the same way (fields by name; `_id` says which record to update).
 *
 * Limits: Airtable takes at most 10 records per write and 5 requests a second
 * per base, so writes are sent in batches of 10, paced.
 *
 * Usage in a task YAML: see plugins/airtable/examples/airtable-demo.yml
 */

const API_URL = 'https://api.airtable.com/v0';
const BATCH_SIZE = 10;
// 5 requests a second per base; stay a little under.
const PACE_MS = 220;

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`airtable.${actionName}: "${name}" param is required`);
  }
  return value;
}

// records are structural — a literal JSON array typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an array/object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `airtable.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (field names, record IDs) come as an array from a {= name =}
// reference, a JSON array typed in a textarea, or a comma/newline-separated string.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map((v) => (v && typeof v === 'object' ? (v._id ?? v.id) : v)).map(String).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return parseList(JSON.parse(text));
    } catch {
      // fall through to splitting
    }
  }
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isTrue(value) {
  return value === true || value === 'true';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function airtableFetch(url, token, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${String(token).trim()}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    // Airtable asks clients to wait 30 seconds after a 429; one retry.
    if (response.status === 429 && attempt === 0) {
      await sleep(30000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const error = JSON.parse(body).error;
        message = typeof error === 'string' ? error : [error?.type, error?.message].filter(Boolean).join(': ') || body;
      } catch {
        // not JSON — keep the raw body
      }
      throw new Error(`Airtable API error: ${response.status} ${response.statusText} - ${message}`);
    }
    return await response.json();
  }
}

// Base, table and view from a link (https://airtable.com/appX/tblY/viwZ/...)
// or the base ID plus the `table`/`view` params.
function locate(params, actionName, { needTable = true } = {}) {
  const baseValue = String(requireParam(params, 'base', actionName)).trim();
  const base = /\b(app[A-Za-z0-9]{14})\b/.exec(baseValue)?.[1];
  if (!base) throw new Error(`airtable.${actionName}: "base" must be a base ID (app...) or an Airtable link`);
  const table = params?.table ? String(params.table).trim() : /\b(tbl[A-Za-z0-9]{14})\b/.exec(baseValue)?.[1];
  if (needTable && !table) {
    throw new Error(`airtable.${actionName}: "table" param is required (a table name or ID), or pass a link to the table as "base"`);
  }
  const view = params?.view ? String(params.view).trim() : /\b(viw[A-Za-z0-9]{14})\b/.exec(baseValue)?.[1];
  return { base, table, view, url: table ? `${API_URL}/${base}/${encodeURIComponent(table)}` : null };
}

function flatten(record) {
  return { _id: record.id, _createdTime: record.createdTime, ...record.fields };
}

// { _id, Name: 'x' } or { id, fields: { Name: 'x' } } → { id, fields }.
// Keys starting with "_" are ours (or from a read) and aren't sent.
function toApiRecord(input, actionName) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`airtable.${actionName}: each record must be an object of field values`);
  }
  if (input.fields && typeof input.fields === 'object') return { id: input.id ?? input._id, fields: input.fields };
  const fields = Object.fromEntries(Object.entries(input).filter(([key]) => !key.startsWith('_') && key !== 'id'));
  return { id: input._id ?? input.id, fields };
}

function recordList(value, actionName) {
  const parsed = parseJsonParam(value, 'records', actionName);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((r) => toApiRecord(r, actionName));
}

async function inBatches(items, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    if (i > 0) await sleep(PACE_MS);
    results.push(...(await fn(items.slice(i, i + BATCH_SIZE))));
  }
  return results;
}

// "Due desc, Name" → sort[0][field]=Due&sort[0][direction]=desc&...
function sortParams(value, query) {
  String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((part, i) => {
      const suffix = /\s(asc|desc)$/i.exec(part);
      query.set(`sort[${i}][field]`, suffix ? part.slice(0, suffix.index).trim() : part);
      query.set(`sort[${i}][direction]`, (suffix?.[1] ?? 'asc').toLowerCase());
    });
}

const TOKEN_PARAM = {
  name: 'token',
  type: 'string',
  label: 'Token',
  description: 'A personal access token, e.g. {{ _env.AIRTABLE_TOKEN }}.',
  required: true,
};

const BASE_PARAM = {
  name: 'base',
  type: 'string',
  label: 'Base',
  description: 'The base ID (app...) or a link to the base, table or view (copy it from the address bar).',
  required: true,
};

const TABLE_PARAM = {
  name: 'table',
  type: 'string',
  label: 'Table',
  description: "The table's name or ID. Empty when Base is a link to the table.",
};

const TYPECAST_PARAM = {
  name: 'typecast',
  type: 'boolean',
  label: 'Convert values',
  description: 'On: Airtable converts text to the field type and adds new select options. Off: values must already match.',
  default: false,
};

export default {
  group: 'airtable',
  name: 'Airtable',
  description: 'Lists, finds, creates, updates (or upserts) and deletes Airtable records, and lists bases and their tables.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async listBases(params) {
      const token = requireParam(params, 'token', 'listBases');
      const bases = [];
      let offset;
      do {
        const page = await airtableFetch(`${API_URL}/meta/bases${offset ? `?offset=${encodeURIComponent(offset)}` : ''}`, token);
        bases.push(...page.bases);
        offset = page.offset;
      } while (offset);
      return bases.map((b) => ({ id: b.id, name: b.name, permissionLevel: b.permissionLevel, url: `https://airtable.com/${b.id}` }));
    },

    async getBaseSchema(params) {
      const token = requireParam(params, 'token', 'getBaseSchema');
      const { base } = locate(params, 'getBaseSchema', { needTable: false });
      const { tables } = await airtableFetch(`${API_URL}/meta/bases/${base}/tables`, token);
      return tables.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description ?? '',
        primaryField: t.fields.find((f) => f.id === t.primaryFieldId)?.name ?? null,
        fields: t.fields.map((f) => ({
          id: f.id,
          name: f.name,
          type: f.type,
          ...(f.options?.choices ? { choices: f.options.choices.map((c) => c.name) } : {}),
        })),
        views: (t.views ?? []).map((v) => ({ id: v.id, name: v.name, type: v.type })),
      }));
    },

    async listRecords(params) {
      const token = requireParam(params, 'token', 'listRecords');
      const { url, view } = locate(params, 'listRecords');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 100000);
      const fields = parseList(params?.fields);

      const records = [];
      let offset;
      do {
        const query = new URLSearchParams({ pageSize: String(Math.min(max - records.length, 100)) });
        if (params?.formula) query.set('filterByFormula', String(params.formula));
        if (view) query.set('view', view);
        if (params?.sort) sortParams(params.sort, query);
        fields.forEach((f) => query.append('fields[]', f));
        if (offset) query.set('offset', offset);
        if (records.length) await sleep(PACE_MS);
        const page = await airtableFetch(`${url}?${query}`, token);
        records.push(...page.records);
        offset = page.offset;
      } while (offset && records.length < max);
      return records.slice(0, max).map(flatten);
    },

    async getRecord(params) {
      const token = requireParam(params, 'token', 'getRecord');
      const { url } = locate(params, 'getRecord');
      const recordId = String(requireParam(params, 'recordId', 'getRecord')).trim();
      // A record link ends in /rec...
      const id = /\b(rec[A-Za-z0-9]{14})\b/.exec(recordId)?.[1] ?? recordId;
      return flatten(await airtableFetch(`${url}/${id}`, token));
    },

    async createRecords(params) {
      const token = requireParam(params, 'token', 'createRecords');
      const { url } = locate(params, 'createRecords');
      const records = recordList(requireParam(params, 'records', 'createRecords'), 'createRecords');
      const created = await inBatches(records, async (batch) => {
        const result = await airtableFetch(url, token, {
          method: 'POST',
          body: JSON.stringify({ records: batch.map(({ fields }) => ({ fields })), typecast: isTrue(params?.typecast) }),
        });
        return result.records;
      });
      return created.map(flatten);
    },

    // Updates records by _id, or with "Match on" set, upserts: records whose
    // match fields equal an existing record's update it, the rest are created.
    async updateRecords(params) {
      const token = requireParam(params, 'token', 'updateRecords');
      const { url } = locate(params, 'updateRecords');
      const records = recordList(requireParam(params, 'records', 'updateRecords'), 'updateRecords');
      const mergeOn = parseList(params?.matchOn);
      if (!mergeOn.length) {
        const missing = records.findIndex((r) => !r.id);
        if (missing >= 0) {
          throw new Error(`airtable.updateRecords: record ${missing + 1} has no _id — pass each record's _id, or set "Match on" to upsert by field`);
        }
      }
      const method = isTrue(params?.replace) ? 'PUT' : 'PATCH';

      let createdIds = [];
      const updated = await inBatches(records, async (batch) => {
        const result = await airtableFetch(url, token, {
          method,
          body: JSON.stringify({
            records: batch.map(({ id, fields }) => (mergeOn.length ? { fields } : { id, fields })),
            typecast: isTrue(params?.typecast),
            ...(mergeOn.length ? { performUpsert: { fieldsToMergeOn: mergeOn } } : {}),
          }),
        });
        createdIds = createdIds.concat(result.createdRecords ?? []);
        return result.records;
      });
      return updated.map((r) => ({ ...flatten(r), ...(mergeOn.length ? { _created: createdIds.includes(r.id) } : {}) }));
    },

    async deleteRecords(params) {
      const token = requireParam(params, 'token', 'deleteRecords');
      const { url } = locate(params, 'deleteRecords');
      const ids = parseList(requireParam(params, 'recordIds', 'deleteRecords')).map(
        (v) => /\b(rec[A-Za-z0-9]{14})\b/.exec(v)?.[1] ?? v
      );
      const deleted = await inBatches(ids, async (batch) => {
        const query = new URLSearchParams();
        batch.forEach((id) => query.append('records[]', id));
        return (await airtableFetch(`${url}?${query}`, token, { method: 'DELETE' })).records;
      });
      return { deleted: deleted.filter((r) => r.deleted).length, ids: deleted.map((r) => r.id) };
    },
  },

  params: {
    listBases: [TOKEN_PARAM],
    getBaseSchema: [TOKEN_PARAM, BASE_PARAM],
    listRecords: [
      TOKEN_PARAM,
      BASE_PARAM,
      TABLE_PARAM,
      {
        name: 'formula',
        type: 'string',
        label: 'Filter formula',
        description: "Only records where this Airtable formula is true, e.g. {Status} = 'Done' or AND({Amount} > 100, NOT({Paid})).",
      },
      { name: 'view', type: 'string', label: 'View', description: 'A view name or ID: uses its filters and order.' },
      { name: 'sort', type: 'string', label: 'Sort by', description: 'Field names with asc/desc, e.g. "Due desc, Name".' },
      { name: 'fields', type: 'variable', component: 'textarea', label: 'Only fields', description: 'Field names to return, comma-separated or a list. Empty = all.' },
      { name: 'maxResults', type: 'number', label: 'Max records', default: 100, min: 1, max: 100000 },
    ],
    getRecord: [
      TOKEN_PARAM,
      BASE_PARAM,
      TABLE_PARAM,
      { name: 'recordId', type: 'string', label: 'Record', description: 'The record ID (rec...) or its link, e.g. {{ record._id }}.', required: true },
    ],
    createRecords: [
      TOKEN_PARAM,
      BASE_PARAM,
      TABLE_PARAM,
      {
        name: 'records',
        type: 'variable',
        component: 'textarea',
        label: 'Records',
        description: 'One object, or a list, of field values by name, e.g. [{ "Name": "Ana", "Amount": 12 }]. Type JSON, or a {= variable =}.',
        required: true,
      },
      TYPECAST_PARAM,
    ],
    updateRecords: [
      TOKEN_PARAM,
      BASE_PARAM,
      TABLE_PARAM,
      {
        name: 'records',
        type: 'variable',
        component: 'textarea',
        label: 'Records',
        description: 'Records with an _id and the fields to change, e.g. [{ "_id": "rec...", "Status": "Done" }]. With "Match on", no _id is needed.',
        required: true,
      },
      {
        name: 'matchOn',
        type: 'string',
        label: 'Match on (upsert)',
        description: 'Field names, comma-separated, e.g. "Email". Records matching an existing one on these fields update it; the rest are created.',
      },
      { name: 'replace', type: 'boolean', label: 'Clear other fields', description: 'On: fields not given are emptied. Off: they keep their values.', default: false },
      TYPECAST_PARAM,
    ],
    deleteRecords: [
      TOKEN_PARAM,
      BASE_PARAM,
      TABLE_PARAM,
      {
        name: 'recordIds',
        type: 'variable',
        component: 'textarea',
        label: 'Records',
        description: 'Record IDs (rec...), comma-separated or a list; records from listRecords also work.',
        required: true,
      },
    ],
  },

  returns: {
    listBases: 'array',
    getBaseSchema: 'array',
    listRecords: 'array',
    getRecord: 'object',
    createRecords: 'array',
    updateRecords: 'array',
    deleteRecords: 'object',
  },

  docs: {
    listBases: {
      description: 'Lists the bases the token can reach, with id, name and permission level.',
      example: "- group: airtable\n  name: listBases\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n  destination: bases",
    },
    getBaseSchema: {
      description: "Lists a base's tables with their fields (name, type, select choices) and views.",
      example:
        "- group: airtable\n  name: getBaseSchema\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n  destination: tables",
    },
    listRecords: {
      description: 'Returns records as objects keyed by field name, plus _id and _createdTime. Filter with a formula or a view.',
      example:
        "- group: airtable\n  name: listRecords\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n    table: Orders\n    formula: \"{Status} = 'Unpaid'\"\n    sort: Due asc\n  destination: unpaid",
    },
    getRecord: {
      description: 'Returns one record as an object keyed by field name, plus _id and _createdTime.',
      example:
        "- group: airtable\n  name: getRecord\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n    table: Orders\n    recordId: '{{ unpaid.first._id }}'\n  destination: order",
    },
    createRecords: {
      description: 'Creates one or more records (any number; sent 10 at a time). Returns them with their _id.',
      example:
        "- group: airtable\n  name: createRecords\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n    table: Orders\n    records: '[{\"Name\": \"Ana\", \"Amount\": 120}]'\n  destination: created",
    },
    updateRecords: {
      description: 'Updates records by _id, or upserts by matching fields ("Match on"). Returns the records; with upsert, _created says which were new.',
      example:
        "- group: airtable\n  name: updateRecords\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n    table: Contacts\n    records: '{= contacts =}'\n    matchOn: Email\n    typecast: true\n  destination: saved",
    },
    deleteRecords: {
      description: 'Deletes records by ID (sent 10 at a time). Returns how many were deleted.',
      example:
        "- group: airtable\n  name: deleteRecords\n  params:\n    token: '{{ _env.AIRTABLE_TOKEN }}'\n    base: '{{ _env.AIRTABLE_BASE }}'\n    table: Orders\n    recordIds: '{= created =}'",
    },
  },
};
