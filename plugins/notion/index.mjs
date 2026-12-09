/**
 * Notion plugin — search, query databases, create and update pages with
 * plain values, read and write page content as Markdown, and trash pages,
 * via the Notion API (version 2026-03-11).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/notion. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes an internal integration token as `token`. Create
 * one at https://www.notion.so/profile/integrations (type Internal), with
 * the Read, Update and Insert content capabilities, and copy its secret
 * (ntn_...). Then share each page or database with it: open it in Notion,
 * ••• → Connections → add the integration. Workflows read the token from
 * ~/.tipeline/.env as {{ _env.NOTION_TOKEN }}.
 *
 * IDs: every page/database param takes the link from Notion's address bar
 * or "Copy link", or a bare ID. Databases hold one or more data sources (the
 * tables); a database link uses its first data source, or the one named in
 * `dataSource`. A data source ID works too.
 *
 * Plain values: properties go in and come out as plain values keyed by
 * property name — { "Name": "Ana", "Status": "Done", "Tags": ["a", "b"],
 * "Due": "2026-11-01", "Done": true, "Amount": 12 } — and the plugin turns
 * them into Notion's property format using the database's schema. A value
 * already in Notion's format ({ "select": { "name": "Done" } }) is sent as is.
 *
 * Content: Notion's Markdown endpoints read and write page content, so
 * headings, lists, to-dos, code, quotes and tables round-trip as Markdown.
 *
 * Usage in a task YAML: see plugins/notion/examples/notion-demo.yml
 */

const API_URL = 'https://api.notion.com/v1';
const NOTION_VERSION = '2026-03-11';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`notion.${actionName}: "${name}" param is required`);
  }
  return value;
}

// properties/filter/sorts are structural — a literal JSON object typed in the
// builder's textarea arrives as a string and needs parsing; a value resolved
// from a {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `notion.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

function isTrue(value) {
  return value === true || value === 'true';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One retry when rate limited (Notion allows about 3 requests a second).
async function notionFetch(path, token, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${String(token).trim()}`,
        'Notion-Version': NOTION_VERSION,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    const retryAfter = Number(response.headers.get('retry-after'));
    if (response.status === 429 && attempt === 0 && retryAfter <= 30) {
      await sleep(retryAfter * 1000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        message = JSON.parse(body).message ?? body;
      } catch {
        // not JSON — keep the raw body
      }
      const error = new Error(`Notion API error: ${response.status} ${response.statusText} - ${message}`);
      error.status = response.status;
      throw error;
    }
    return await response.json();
  }
}

// The last 32-hex-digit ID in a Notion link (the path, not ?v= or #block),
// or a bare ID with or without dashes, as a dashed UUID.
function idOf(value, name, actionName) {
  const text = String(value ?? '').trim();
  const pathPart = text.split(/[?#]/)[0];
  const matches = pathPart.replace(/-/g, '').match(/[0-9a-f]{32}/gi);
  if (!matches) throw new Error(`notion.${actionName}: "${name}" must be a Notion link or ID, got "${text}"`);
  const hex = matches[matches.length - 1].toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function plainText(richText) {
  return (richText ?? []).map((t) => t.plain_text ?? t.text?.content ?? '').join('');
}

function richText(value) {
  // Notion limits each text object to 2000 characters.
  const text = String(value ?? '');
  const chunks = text.match(/[\s\S]{1,2000}/g) ?? [];
  return chunks.map((content) => ({ type: 'text', text: { content } }));
}

function asList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// A Notion property value → a plain value.
function plainValue(prop) {
  if (!prop) return null;
  const v = prop[prop.type];
  switch (prop.type) {
    case 'title':
    case 'rich_text':
      return plainText(v);
    case 'select':
    case 'status':
      return v?.name ?? null;
    case 'multi_select':
      return (v ?? []).map((o) => o.name);
    case 'date':
      return v ? (v.end ? { start: v.start, end: v.end } : v.start) : null;
    case 'people':
      return (v ?? []).map((p) => p.name ?? p.id);
    case 'relation':
      return (v ?? []).map((r) => r.id);
    case 'files':
      return (v ?? []).map((f) => f.file?.url ?? f.external?.url);
    case 'formula':
      return v?.[v.type] ?? null;
    case 'rollup':
      if (v?.type === 'array') return v.array.map(plainValue);
      return v?.[v?.type] ?? null;
    case 'created_by':
    case 'last_edited_by':
      return v?.name ?? v?.id ?? null;
    case 'unique_id':
      return v ? `${v.prefix ? `${v.prefix}-` : ''}${v.number}` : null;
    case 'verification':
      return v?.state ?? null;
    default:
      return v ?? null;
  }
}

function plainProperties(properties) {
  return Object.fromEntries(Object.entries(properties ?? {}).map(([name, prop]) => [name, plainValue(prop)]));
}

function titleOf(properties) {
  const titleProp = Object.values(properties ?? {}).find((p) => p.type === 'title');
  return titleProp ? plainText(titleProp.title) : '';
}

// A plain value → a Notion property value, by the property's type.
function notionValue(type, value, name, actionName) {
  // Already in Notion's format: pass through.
  if (value && typeof value === 'object' && !Array.isArray(value) && type in value) return value;
  const empty = value === null || value === '';
  switch (type) {
    case 'title':
      return { title: richText(value) };
    case 'rich_text':
      return { rich_text: richText(value) };
    case 'number': {
      if (empty) return { number: null };
      const number = Number(value);
      if (Number.isNaN(number)) throw new Error(`notion.${actionName}: "${name}" is a number property, got "${value}"`);
      return { number };
    }
    case 'select':
      return { select: empty ? null : { name: String(value) } };
    case 'status':
      return { status: empty ? null : { name: String(value) } };
    case 'multi_select':
      return { multi_select: asList(value).map((n) => ({ name: String(n) })) };
    case 'date':
      if (empty) return { date: null };
      if (typeof value === 'object') return { date: { start: value.start, ...(value.end ? { end: value.end } : {}) } };
      return { date: { start: String(value) } };
    case 'checkbox':
      return { checkbox: value === true || value === 'true' || value === 1 || value === 'yes' };
    case 'url':
    case 'email':
    case 'phone_number':
      return { [type]: empty ? null : String(value) };
    case 'people':
      return { people: asList(value).map((id) => ({ id: String(id) })) };
    case 'relation':
      return { relation: asList(value).map((id) => ({ id: idOf(id, name, actionName) })) };
    case 'files':
      return { files: asList(value).map((url) => ({ name: String(url).split('/').pop().slice(0, 100) || 'file', external: { url: String(url) } })) };
    default:
      throw new Error(`notion.${actionName}: "${name}" is a ${type} property, which can't be set from a plain value`);
  }
}

// `types` maps property name → type (from the data source schema or the page).
function toNotionProperties(values, types, actionName) {
  const unknown = Object.keys(values).filter((name) => !(name in types));
  if (unknown.length) {
    throw new Error(
      `notion.${actionName}: no property named ${unknown.map((n) => `"${n}"`).join(', ')} (properties: ${Object.keys(types).join(', ')})`
    );
  }
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, notionValue(types[name], value, name, actionName)]));
}

function typesOf(properties) {
  return Object.fromEntries(Object.entries(properties ?? {}).map(([name, p]) => [name, p.type]));
}

// A database or data source link/ID → the data source (id + schema). A
// database with several data sources needs `dataSource` (its name) or uses
// the first.
async function resolveDataSource(token, value, dataSourceName, actionName) {
  const id = idOf(value, 'database', actionName);
  let dataSourceId = id;
  try {
    const database = await notionFetch(`/databases/${id}`, token);
    const sources = database.data_sources ?? [];
    const wanted = dataSourceName ? sources.find((s) => s.name === dataSourceName) : sources[0];
    if (!wanted) {
      throw new Error(
        `notion.${actionName}: ${dataSourceName ? `no data source named "${dataSourceName}"` : 'the database has no data sources'} (data sources: ${sources.map((s) => s.name).join(', ')})`
      );
    }
    dataSourceId = wanted.id;
  } catch (err) {
    // Not a database: it may be a data source ID itself.
    if (err.status !== 404 && err.status !== 400) throw err;
  }
  try {
    return await notionFetch(`/data_sources/${dataSourceId}`, token);
  } catch (err) {
    if (err.status === 404 || err.status === 400) {
      throw new Error(
        `notion.${actionName}: database not found — check the link, and share the database with your integration (••• → Connections)`
      );
    }
    throw err;
  }
}

function simplifyPage(page) {
  return {
    id: page.id,
    title: titleOf(page.properties),
    url: page.url,
    createdTime: page.created_time,
    lastEditedTime: page.last_edited_time,
    inTrash: Boolean(page.in_trash ?? page.archived),
    properties: plainProperties(page.properties),
  };
}

// Simple filter { "Status": "Done", "Done": true } → a Notion filter, by type.
function simpleFilter(where, types, actionName) {
  const conditions = Object.entries(where).map(([name, value]) => {
    const type = types[name];
    if (!type) {
      throw new Error(`notion.${actionName}: no property named "${name}" to filter on (properties: ${Object.keys(types).join(', ')})`);
    }
    switch (type) {
      case 'title':
      case 'rich_text':
      case 'url':
      case 'email':
      case 'phone_number':
      case 'select':
      case 'status':
        return { property: name, [type]: { equals: String(value) } };
      case 'number':
        return { property: name, number: { equals: Number(value) } };
      case 'checkbox':
        return { property: name, checkbox: { equals: value === true || value === 'true' } };
      case 'date':
        return { property: name, date: { equals: String(value) } };
      case 'multi_select':
      case 'people':
      case 'relation':
        return { property: name, [type]: { contains: String(value) } };
      default:
        throw new Error(`notion.${actionName}: can't filter "${name}" (${type}) with a plain value; pass a Notion filter object`);
    }
  });
  return conditions.length === 1 ? conditions[0] : { and: conditions };
}

const isNotionFilter = (f) => ['property', 'and', 'or', 'timestamp'].some((key) => key in f);

// Removes tags until none are left: a single pass turns "<scr<b></b>ipt>" into "<script>".
function stripTags(text) {
  let result = text;
  let previous;
  do {
    previous = result;
    result = result.replace(/<[^<>]*>/g, '');
  } while (result !== previous);
  return result;
}

// "Due desc, Name" or [{ property, direction }] → Notion sorts.
function parseSorts(value, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && !value.trim().startsWith('[')) {
    return value.split(',').map((part) => {
      const text = part.trim();
      const suffix = /\s(asc|desc|ascending|descending)$/i.exec(text);
      const direction = /^desc/i.test(suffix?.[1] ?? '') ? 'descending' : 'ascending';
      const property = suffix ? text.slice(0, suffix.index).trim() : text;
      return ['created_time', 'last_edited_time'].includes(property) ? { timestamp: property, direction } : { property, direction };
    });
  }
  return parseJsonParam(value, 'sorts', actionName);
}

function iconOf(value) {
  if (!value) return undefined;
  return /^https?:\/\//.test(value) ? { type: 'external', external: { url: String(value) } } : { type: 'emoji', emoji: String(value) };
}

const TOKEN_PARAM = {
  name: 'token',
  type: 'string',
  label: 'Token',
  description: 'The integration secret, e.g. {{ _env.NOTION_TOKEN }}.',
  required: true,
};

const PAGE_PARAM = {
  name: 'page',
  type: 'string',
  label: 'Page',
  description: "The page's link or ID, e.g. {{ page.url }}.",
  required: true,
};

const DATABASE_PARAM = {
  name: 'database',
  type: 'string',
  label: 'Database',
  description: "The database's link (from the address bar or Copy link) or ID. It must be shared with the integration.",
  required: true,
};

const DATA_SOURCE_PARAM = {
  name: 'dataSource',
  type: 'string',
  label: 'Data source',
  description: 'Only for databases with several data sources: the name of the one to use. Empty = the first.',
};

const PROPERTIES_DESCRIPTION =
  'Plain values by property name, e.g. { "Status": "Done", "Tags": ["a", "b"], "Due": "2026-11-01", "Done": true }. Type JSON, or a {= variable =}.';

export default {
  group: 'notion',
  name: 'Notion',
  description: 'Searches Notion, queries databases, creates and updates pages with plain values, reads and writes page content as Markdown, and trashes pages.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async search(params) {
      const token = requireParam(params, 'token', 'search');
      const max = Math.min(Math.max(Number(params?.maxResults) || 20, 1), 1000);
      const type = params?.type && params.type !== 'all' ? params.type : null;

      const results = [];
      let cursor;
      do {
        const page = await notionFetch('/search', token, {
          method: 'POST',
          body: JSON.stringify({
            ...(params?.query ? { query: String(params.query) } : {}),
            ...(type ? { filter: { property: 'object', value: type === 'database' ? 'data_source' : 'page' } } : {}),
            sort: { timestamp: 'last_edited_time', direction: 'descending' },
            page_size: Math.min(max - results.length, 100),
            ...(cursor ? { start_cursor: cursor } : {}),
          }),
        });
        results.push(...page.results);
        cursor = page.has_more ? page.next_cursor : null;
      } while (cursor && results.length < max);

      return results.slice(0, max).map((item) => ({
        id: item.id,
        type: item.object === 'data_source' ? 'database' : item.object,
        title: item.object === 'page' ? titleOf(item.properties) : plainText(item.title),
        url: item.url ?? null,
        // A data source's database is what people open in Notion.
        databaseId: item.object === 'data_source' ? (item.parent?.database_id ?? null) : null,
        lastEditedTime: item.last_edited_time,
      }));
    },

    async queryDatabase(params) {
      const token = requireParam(params, 'token', 'queryDatabase');
      const source = await resolveDataSource(token, requireParam(params, 'database', 'queryDatabase'), params?.dataSource, 'queryDatabase');
      const max = Math.min(Math.max(Number(params?.maxResults) || 100, 1), 10000);
      const filterParam = parseJsonParam(params?.filter, 'filter', 'queryDatabase');
      const filter =
        filterParam && Object.keys(filterParam).length
          ? isNotionFilter(filterParam)
            ? filterParam
            : simpleFilter(filterParam, typesOf(source.properties), 'queryDatabase')
          : undefined;
      const sorts = parseSorts(params?.sorts, 'queryDatabase');

      const pages = [];
      let cursor;
      do {
        const result = await notionFetch(`/data_sources/${source.id}/query`, token, {
          method: 'POST',
          body: JSON.stringify({
            ...(filter ? { filter } : {}),
            ...(sorts ? { sorts } : {}),
            page_size: Math.min(max - pages.length, 100),
            ...(cursor ? { start_cursor: cursor } : {}),
          }),
        });
        pages.push(...result.results);
        cursor = result.has_more ? result.next_cursor : null;
      } while (cursor && pages.length < max);
      return pages.slice(0, max).map(simplifyPage);
    },

    // Into a database (properties by name) or under a page (title only).
    async createPage(params) {
      const token = requireParam(params, 'token', 'createPage');
      const parentValue = requireParam(params, 'parent', 'createPage');
      const values = parseJsonParam(params?.properties, 'properties', 'createPage') ?? {};
      const markdown = params?.content ? String(params.content) : undefined;

      let parent;
      let properties = {};
      let source = null;
      try {
        source = await resolveDataSource(token, parentValue, params?.dataSource, 'createPage');
      } catch (err) {
        if (!/database not found/.test(err.message)) throw err;
      }
      if (source) {
        const types = typesOf(source.properties);
        properties = toNotionProperties(values, types, 'createPage');
        if (params?.title) {
          const titleName = Object.keys(types).find((n) => types[n] === 'title');
          properties[titleName] = { title: richText(params.title) };
        }
        parent = { type: 'data_source_id', data_source_id: source.id };
      } else {
        if (Object.keys(values).length) {
          throw new Error('notion.createPage: pages under a page only have a title; "properties" needs a database as parent');
        }
        parent = { type: 'page_id', page_id: idOf(parentValue, 'parent', 'createPage') };
        if (params?.title) properties = { title: { title: richText(params.title) } };
      }
      if (!params?.title && !markdown && !Object.keys(properties).length) {
        throw new Error('notion.createPage: pass a "title", "properties" or "content"');
      }

      const page = await notionFetch('/pages', token, {
        method: 'POST',
        body: JSON.stringify({
          parent,
          ...(Object.keys(properties).length ? { properties } : {}),
          ...(params?.icon ? { icon: iconOf(params.icon) } : {}),
          ...(markdown ? { markdown } : {}),
        }),
      });
      return simplifyPage(page);
    },

    async updatePage(params) {
      const token = requireParam(params, 'token', 'updatePage');
      const pageId = idOf(requireParam(params, 'page', 'updatePage'), 'page', 'updatePage');
      const values = parseJsonParam(params?.properties, 'properties', 'updatePage') ?? {};
      if (!Object.keys(values).length && !params?.title && !params?.icon) {
        throw new Error('notion.updatePage: nothing to change — pass "properties", "title" or "icon"');
      }

      // The page carries its own property types, so no schema lookup is needed.
      const current = await notionFetch(`/pages/${pageId}`, token);
      const types = typesOf(current.properties);
      const properties = toNotionProperties(values, types, 'updatePage');
      if (params?.title) {
        const titleName = Object.keys(types).find((n) => types[n] === 'title');
        properties[titleName] = { title: richText(params.title) };
      }
      const page = await notionFetch(`/pages/${pageId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({
          ...(Object.keys(properties).length ? { properties } : {}),
          ...(params?.icon ? { icon: iconOf(params.icon) } : {}),
        }),
      });
      return simplifyPage(page);
    },

    async getPageContent(params) {
      const token = requireParam(params, 'token', 'getPageContent');
      const pageId = idOf(requireParam(params, 'page', 'getPageContent'), 'page', 'getPageContent');
      const [page, content] = await Promise.all([
        notionFetch(`/pages/${pageId}`, token),
        notionFetch(`/pages/${pageId}/markdown`, token),
      ]);
      let markdown = content.markdown ?? '';
      // Plain text: drop Markdown marks and Notion's extra tags.
      if (params?.format === 'text') {
        markdown = stripTags(markdown)
          .replace(/^#{1,6}\s+/gm, '')
          .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '- ')
          .replace(/\*\*|__|~~|`/g, '')
          .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
      }
      return {
        ...simplifyPage(page),
        content: markdown,
        truncated: Boolean(content.truncated),
      };
    },

    async appendContent(params) {
      const token = requireParam(params, 'token', 'appendContent');
      const pageId = idOf(requireParam(params, 'page', 'appendContent'), 'page', 'appendContent');
      const content = String(requireParam(params, 'content', 'appendContent'));
      const mode = params?.mode || 'end';
      const body =
        mode === 'replace'
          ? { type: 'replace_content', replace_content: { new_str: content } }
          : { type: 'insert_content', insert_content: { content, position: { type: mode === 'start' ? 'start' : 'end' } } };
      const result = await notionFetch(`/pages/${pageId}/markdown`, token, { method: 'PATCH', body: JSON.stringify(body) });
      return { id: pageId, content: result.markdown ?? '' };
    },

    async archivePage(params) {
      const token = requireParam(params, 'token', 'archivePage');
      const pageId = idOf(requireParam(params, 'page', 'archivePage'), 'page', 'archivePage');
      const restore = isTrue(params?.restore);
      const page = await notionFetch(`/pages/${pageId}`, token, { method: 'PATCH', body: JSON.stringify({ in_trash: !restore }) });
      return { id: page.id, title: titleOf(page.properties), inTrash: Boolean(page.in_trash), url: page.url };
    },
  },

  params: {
    search: [
      TOKEN_PARAM,
      { name: 'query', type: 'string', label: 'Search for', description: 'Words in the title. Empty = everything shared with the integration.' },
      { name: 'type', type: 'string', label: 'Type', enum: ['all', 'page', 'database'], default: 'all' },
      { name: 'maxResults', type: 'number', label: 'Max results', default: 20, min: 1, max: 1000 },
    ],
    queryDatabase: [
      TOKEN_PARAM,
      DATABASE_PARAM,
      {
        name: 'filter',
        type: 'variable',
        component: 'textarea',
        label: 'Filter',
        description:
          'Plain values that must match, e.g. { "Status": "Done", "Tags": "urgent" }, or a Notion filter object ({ "property": "Due", "date": { "before": "2026-11-01" } }). Empty = all rows.',
      },
      {
        name: 'sorts',
        type: 'string',
        label: 'Sort by',
        description: 'Property names with asc/desc, e.g. "Due desc, Name". created_time and last_edited_time also work.',
      },
      { name: 'maxResults', type: 'number', label: 'Max rows', default: 100, min: 1, max: 10000 },
      DATA_SOURCE_PARAM,
    ],
    createPage: [
      TOKEN_PARAM,
      {
        name: 'parent',
        type: 'string',
        label: 'In',
        description: 'A database (to add a row) or a page (to add a sub-page): its link or ID.',
        required: true,
      },
      { name: 'title', type: 'string', label: 'Title' },
      { name: 'properties', type: 'variable', component: 'textarea', label: 'Properties', description: `Database rows only. ${PROPERTIES_DESCRIPTION}` },
      { name: 'content', type: 'string', component: 'textarea', label: 'Content', description: 'The page body in Markdown.' },
      { name: 'icon', type: 'string', label: 'Icon', description: 'An emoji (📝) or an image URL.' },
      DATA_SOURCE_PARAM,
    ],
    updatePage: [
      TOKEN_PARAM,
      PAGE_PARAM,
      { name: 'properties', type: 'variable', component: 'textarea', label: 'Properties', description: `${PROPERTIES_DESCRIPTION} Properties left out keep their values.` },
      { name: 'title', type: 'string', label: 'Title', description: 'Empty = unchanged.' },
      { name: 'icon', type: 'string', label: 'Icon', description: 'An emoji or an image URL. Empty = unchanged.' },
    ],
    getPageContent: [
      TOKEN_PARAM,
      PAGE_PARAM,
      { name: 'format', type: 'string', label: 'Content as', enum: ['markdown', 'text'], default: 'markdown' },
    ],
    appendContent: [
      TOKEN_PARAM,
      PAGE_PARAM,
      { name: 'content', type: 'string', component: 'textarea', label: 'Content', description: 'Markdown to add.', required: true },
      {
        name: 'mode',
        type: 'string',
        label: 'Where',
        description: 'end (default) adds below, start adds at the top, replace swaps the whole page body.',
        enum: ['end', 'start', 'replace'],
        default: 'end',
      },
    ],
    archivePage: [
      TOKEN_PARAM,
      PAGE_PARAM,
      { name: 'restore', type: 'boolean', label: 'Restore instead', description: 'On: takes the page back out of the trash.', default: false },
    ],
  },

  returns: {
    search: 'array',
    queryDatabase: 'array',
    createPage: 'object',
    updatePage: 'object',
    getPageContent: 'object',
    appendContent: 'object',
    archivePage: 'object',
  },

  docs: {
    search: {
      description: 'Finds pages and databases shared with the integration by title, most recently edited first. Returns id, type, title and url.',
      example:
        "- group: notion\n  name: search\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    query: Roadmap\n    type: page\n  destination: found",
    },
    queryDatabase: {
      description: "Returns a database's rows as pages: id, title, url, dates, and properties as plain values by name. Filter with plain values or a Notion filter.",
      example:
        "- group: notion\n  name: queryDatabase\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    database: '{{ _env.NOTION_DATABASE }}'\n    filter: '{\"Status\": \"In progress\"}'\n    sorts: Due asc\n  destination: tasks",
    },
    createPage: {
      description: 'Adds a row to a database (properties as plain values) or a sub-page to a page, with Markdown content. Returns the page.',
      example:
        "- group: notion\n  name: createPage\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    parent: '{{ _env.NOTION_DATABASE }}'\n    title: Call Ana\n    properties: '{\"Status\": \"Not started\", \"Due\": \"2026-11-01\"}'\n    content: '- [ ] Prepare the quote'\n  destination: page",
    },
    updatePage: {
      description: "Changes a page's properties (plain values), title or icon. Properties left out keep their values.",
      example:
        "- group: notion\n  name: updatePage\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    page: '{{ page.url }}'\n    properties: '{\"Status\": \"Done\"}'",
    },
    getPageContent: {
      description: "Returns a page's title, properties and body as Markdown (or plain text).",
      example:
        "- group: notion\n  name: getPageContent\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    page: '{{ page.url }}'\n  destination: doc",
    },
    appendContent: {
      description: 'Adds Markdown to the end or start of a page, or replaces its body.',
      example:
        "- group: notion\n  name: appendContent\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    page: '{{ page.url }}'\n    content: '## Update\\nShipped on time.'",
    },
    archivePage: {
      description: 'Moves a page (or database row) to the trash, or restores it.',
      example:
        "- group: notion\n  name: archivePage\n  params:\n    token: '{{ _env.NOTION_TOKEN }}'\n    page: '{{ page.url }}'",
    },
  },
};
