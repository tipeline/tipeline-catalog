/**
 * HubSpot plugin — search, create, update and read contacts and companies,
 * create deals and move them through stages, add notes, and link records,
 * via the HubSpot CRM API (date version 2026-09).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/hubspot. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a private app access token as `token` (no OAuth).
 * In HubSpot: Settings → Integrations → Private Apps (or Development → Legacy
 * apps → Private app) → Create, with the scopes crm.objects.contacts.read/
 * write, crm.objects.companies.read/write, crm.objects.deals.read/write and
 * crm.schemas.deals.read. Copy the access token (pat-...). Workflows read it
 * from ~/.tipeline/.env as {{ _env.HUBSPOT_TOKEN }}.
 *
 * Properties: records come out and go in as plain properties by their
 * internal name (firstname, lastname, email, phone, company, dealname,
 * amount, dealstage, closedate...). Settings → Properties shows each one's
 * internal name.
 *
 * Records: contacts take an ID or an email; companies and deals an ID. A
 * record's link from HubSpot (…/record/0-1/12345) works as an ID too.
 *
 * Usage in a task YAML: see plugins/hubspot/examples/hubspot-demo.yml
 */

const API_URL = 'https://api.hubapi.com';
const VERSION = '2026-09';

const OBJECT_TYPES = { contact: 'contacts', company: 'companies', deal: 'deals', note: 'notes', ticket: 'tickets' };

const DEFAULT_PROPERTIES = {
  contacts: ['email', 'firstname', 'lastname', 'phone', 'company', 'jobtitle', 'lifecyclestage', 'createdate', 'lastmodifieddate'],
  companies: ['name', 'domain', 'industry', 'city', 'country', 'phone', 'numberofemployees', 'createdate', 'hs_lastmodifieddate'],
  deals: ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate', 'createdate', 'hs_lastmodifieddate'],
};

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`hubspot.${actionName}: "${name}" param is required`);
  }
  return value;
}

// properties/filters are structural — a literal JSON object typed in the
// builder's textarea arrives as a string and needs parsing; a value resolved
// from a {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `hubspot.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (property names) come as an array from a {= name =} reference, a
// JSON array typed in a textarea, or a comma/newline-separated string.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map(String).filter(Boolean);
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

// One retry when rate limited (private apps get about 10 requests a second;
// search allows 5).
async function hubspotFetch(path, token, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${String(token).trim()}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (response.status === 429 && attempt === 0) {
      await sleep(Math.min(Number(response.headers.get('retry-after')) || 1, 10) * 1000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try {
        const data = JSON.parse(body);
        message = data.message ?? body;
        if (data.category === 'MISSING_SCOPES' && data.errors?.[0]?.context?.requiredGranularScopes) {
          message += ` (needs: ${data.errors[0].context.requiredGranularScopes.join(', ')})`;
        }
      } catch {
        // not JSON — keep the raw body
      }
      const error = new Error(`HubSpot API error: ${response.status} ${response.statusText} - ${message}`);
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : await response.json();
  }
}

const objectsPath = (type) => `/crm/objects/${VERSION}/${type}`;

// "12345" or a record link ".../record/0-1/12345".
function recordIdOf(value) {
  const text = String(value).trim();
  return /\/record\/[\d-]+\/(\d+)/.exec(text)?.[1] ?? text;
}

function objectTypeOf(value, actionName) {
  const key = String(value ?? '').trim().toLowerCase().replace(/s$/, '').replace(/ie$/, 'y');
  const type = OBJECT_TYPES[key];
  if (!type) throw new Error(`hubspot.${actionName}: "${value}" is not one of contact, company, deal, note, ticket`);
  return type;
}

function simplify(record) {
  return {
    id: record.id,
    ...record.properties,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archived: Boolean(record.archived),
  };
}

// Plain { name: value } → strings HubSpot accepts (dates as ms or ISO, booleans as "true").
function propertiesOf(values) {
  return Object.fromEntries(
    Object.entries(values ?? {})
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)])
  );
}

// { "lifecyclestage": "lead", "city": "Madrid" } → equality filters, ANDed.
// An operator object { "amount": { "gt": 1000 } } works too.
function filterGroups(filters) {
  if (!filters || !Object.keys(filters).length) return undefined;
  if (Array.isArray(filters)) return filters; // already HubSpot filterGroups
  const OPS = { eq: 'EQ', neq: 'NEQ', gt: 'GT', gte: 'GTE', lt: 'LT', lte: 'LTE', contains: 'CONTAINS_TOKEN', has: 'HAS_PROPERTY', missing: 'NOT_HAS_PROPERTY', in: 'IN' };
  const list = Object.entries(filters).flatMap(([propertyName, value]) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.entries(value).map(([op, v]) => {
        const operator = OPS[op.toLowerCase()] ?? op.toUpperCase();
        if (operator === 'IN') return { propertyName, operator, values: parseList(v) };
        if (operator.endsWith('HAS_PROPERTY')) return { propertyName, operator };
        return { propertyName, operator, value: String(v) };
      });
    }
    return [{ propertyName, operator: 'EQ', value: String(value) }];
  });
  return [{ filters: list }];
}

async function searchObjects(type, token, params, actionName) {
  const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 10000);
  const properties = parseList(params?.properties);
  const groups = filterGroups(parseJsonParam(params?.filters, 'filters', actionName));
  const results = [];
  let after;
  do {
    const page = await hubspotFetch(`${objectsPath(type)}/search`, token, {
      method: 'POST',
      body: JSON.stringify({
        ...(params?.query ? { query: String(params.query) } : {}),
        ...(groups ? { filterGroups: groups } : {}),
        properties: properties.length ? properties : DEFAULT_PROPERTIES[type],
        sorts: [{ propertyName: type === 'contacts' ? 'lastmodifieddate' : 'hs_lastmodifieddate', direction: 'DESCENDING' }],
        limit: Math.min(max - results.length, 200),
        ...(after ? { after } : {}),
      }),
    });
    results.push(...page.results);
    after = page.paging?.next?.after;
  } while (after && results.length < max);
  return results.slice(0, max).map(simplify);
}

// Links two records with HubSpot's default association type.
async function associate(token, fromType, fromId, toType, toId) {
  await hubspotFetch(`${objectsPath(fromType)}/${fromId}/associations/default/${toType}/${toId}`, token, { method: 'PUT' });
}

// A contact ID, or an email → its ID.
async function contactIdOf(token, value, actionName) {
  const text = recordIdOf(value);
  if (!text.includes('@')) return text;
  try {
    return (await hubspotFetch(`${objectsPath('contacts')}/${encodeURIComponent(text)}?idProperty=email`, token)).id;
  } catch (err) {
    if (err.status === 404) throw new Error(`hubspot.${actionName}: no contact with email ${text}`);
    throw err;
  }
}

// A stage ID ("closedwon") or label ("Closed Won") → { pipeline, stage }.
async function resolveStage(token, stageValue, pipelineValue, actionName) {
  const { results: pipelines } = await hubspotFetch(`/crm/pipelines/${VERSION}/deals`, token);
  const wantedPipeline = pipelineValue ? String(pipelineValue).toLowerCase() : null;
  const candidates = wantedPipeline
    ? pipelines.filter((p) => p.id.toLowerCase() === wantedPipeline || p.label.toLowerCase() === wantedPipeline)
    : pipelines;
  if (wantedPipeline && !candidates.length) {
    throw new Error(`hubspot.${actionName}: no deal pipeline "${pipelineValue}" (pipelines: ${pipelines.map((p) => p.label).join(', ')})`);
  }
  const wanted = String(stageValue).toLowerCase();
  for (const pipeline of candidates) {
    const stage = pipeline.stages.find((s) => s.id.toLowerCase() === wanted || s.label.toLowerCase() === wanted);
    if (stage) return { pipeline: pipeline.id, stage: stage.id, stageLabel: stage.label };
  }
  const stages = candidates.flatMap((p) => p.stages.map((s) => s.label));
  throw new Error(`hubspot.${actionName}: no deal stage "${stageValue}" (stages: ${stages.join(', ')})`);
}

const TOKEN_PARAM = {
  name: 'token',
  type: 'string',
  label: 'Token',
  description: 'A private app access token, e.g. {{ _env.HUBSPOT_TOKEN }}.',
  required: true,
};

const SEARCH_PARAMS = [
  { name: 'query', type: 'string', label: 'Search for', description: 'Words to find in the default text properties (name, email, domain, phone...).' },
  {
    name: 'filters',
    type: 'variable',
    component: 'textarea',
    label: 'Filters',
    description: 'Properties that must match, e.g. { "lifecyclestage": "lead", "createdate": { "gte": "2026-01-01" } }. Operators: eq, neq, gt, gte, lt, lte, contains, has, missing, in.',
  },
  { name: 'properties', type: 'string', label: 'Properties', description: 'Property names to return, comma-separated. Empty = the common ones.' },
  { name: 'maxResults', type: 'number', label: 'Max results', default: 50, min: 1, max: 10000 },
];

const PROPERTIES_PARAM = {
  name: 'properties',
  type: 'variable',
  component: 'textarea',
  label: 'Properties',
  description: 'Property values by internal name, e.g. { "firstname": "Ana", "phone": "+34 600 000 000" }.',
};

export default {
  group: 'hubspot',
  name: 'HubSpot',
  description: 'Searches, creates, updates and reads HubSpot contacts and companies, creates deals and moves them through stages, adds notes, and links records.',
  author: 'Tipeline',
  version: '1.0.0',
  image: 'image.png',

  actions: {
    async searchContacts(params) {
      const token = requireParam(params, 'token', 'searchContacts');
      return await searchObjects('contacts', token, params, 'searchContacts');
    },

    async getContact(params) {
      const token = requireParam(params, 'token', 'getContact');
      const value = recordIdOf(requireParam(params, 'contact', 'getContact'));
      const properties = parseList(params?.properties);
      const query = new URLSearchParams({ properties: (properties.length ? properties : DEFAULT_PROPERTIES.contacts).join(',') });
      if (value.includes('@')) query.set('idProperty', 'email');
      try {
        return simplify(await hubspotFetch(`${objectsPath('contacts')}/${encodeURIComponent(value)}?${query}`, token));
      } catch (err) {
        if (err.status === 404 && !isTrue(params?.failIfMissing)) return null;
        throw err;
      }
    },

    // Upsert by email: creates the contact or updates the one with that email.
    async createOrUpdateContact(params) {
      const token = requireParam(params, 'token', 'createOrUpdateContact');
      const email = String(requireParam(params, 'email', 'createOrUpdateContact')).trim();
      const properties = propertiesOf({
        ...(parseJsonParam(params?.properties, 'properties', 'createOrUpdateContact') ?? {}),
        ...(params?.firstname ? { firstname: params.firstname } : {}),
        ...(params?.lastname ? { lastname: params.lastname } : {}),
        email,
      });
      const result = await hubspotFetch(`${objectsPath('contacts')}/batch/upsert`, token, {
        method: 'POST',
        body: JSON.stringify({ inputs: [{ idProperty: 'email', id: email, properties }] }),
      });
      const record = result.results?.[0];
      if (!record) throw new Error(`HubSpot API error: the upsert returned no contact${result.errors?.length ? ` - ${result.errors[0].message}` : ''}`);
      return { ...simplify(record), new: Boolean(record.new) };
    },

    async searchCompanies(params) {
      const token = requireParam(params, 'token', 'searchCompanies');
      return await searchObjects('companies', token, params, 'searchCompanies');
    },

    async createCompany(params) {
      const token = requireParam(params, 'token', 'createCompany');
      const name = requireParam(params, 'name', 'createCompany');
      const properties = propertiesOf({
        ...(parseJsonParam(params?.properties, 'properties', 'createCompany') ?? {}),
        name,
        ...(params?.domain ? { domain: String(params.domain).replace(/^https?:\/\//, '').replace(/\/.*$/, '') } : {}),
      });
      return simplify(await hubspotFetch(objectsPath('companies'), token, { method: 'POST', body: JSON.stringify({ properties }) }));
    },

    async createDeal(params) {
      const token = requireParam(params, 'token', 'createDeal');
      const name = requireParam(params, 'name', 'createDeal');
      const stage = params?.stage ? await resolveStage(token, params.stage, params?.pipeline, 'createDeal') : null;
      const properties = propertiesOf({
        ...(parseJsonParam(params?.properties, 'properties', 'createDeal') ?? {}),
        dealname: name,
        ...(params?.amount !== undefined && params?.amount !== '' ? { amount: params.amount } : {}),
        ...(params?.closeDate ? { closedate: new Date(params.closeDate).toISOString() } : {}),
        ...(stage ? { pipeline: stage.pipeline, dealstage: stage.stage } : {}),
      });
      const deal = await hubspotFetch(objectsPath('deals'), token, { method: 'POST', body: JSON.stringify({ properties }) });
      if (params?.contact) await associate(token, 'deals', deal.id, 'contacts', await contactIdOf(token, params.contact, 'createDeal'));
      if (params?.company) await associate(token, 'deals', deal.id, 'companies', recordIdOf(params.company));
      return simplify(deal);
    },

    async updateDealStage(params) {
      const token = requireParam(params, 'token', 'updateDealStage');
      const dealId = recordIdOf(requireParam(params, 'deal', 'updateDealStage'));
      const stage = await resolveStage(token, requireParam(params, 'stage', 'updateDealStage'), params?.pipeline, 'updateDealStage');
      const deal = await hubspotFetch(`${objectsPath('deals')}/${dealId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({ properties: { dealstage: stage.stage, pipeline: stage.pipeline } }),
      });
      return { ...simplify(deal), stageLabel: stage.stageLabel };
    },

    // Updates any record's properties: contact, company or deal.
    async updateRecord(params) {
      const token = requireParam(params, 'token', 'updateRecord');
      const type = objectTypeOf(requireParam(params, 'objectType', 'updateRecord'), 'updateRecord');
      const value = requireParam(params, 'id', 'updateRecord');
      const id = type === 'contacts' ? await contactIdOf(token, value, 'updateRecord') : recordIdOf(value);
      const properties = propertiesOf(parseJsonParam(requireParam(params, 'properties', 'updateRecord'), 'properties', 'updateRecord'));
      return simplify(await hubspotFetch(`${objectsPath(type)}/${id}`, token, { method: 'PATCH', body: JSON.stringify({ properties }) }));
    },

    async createNote(params) {
      const token = requireParam(params, 'token', 'createNote');
      const body = requireParam(params, 'body', 'createNote');
      const note = await hubspotFetch(objectsPath('notes'), token, {
        method: 'POST',
        body: JSON.stringify({
          properties: {
            hs_note_body: String(body),
            hs_timestamp: params?.timestamp ? new Date(params.timestamp).toISOString() : new Date().toISOString(),
          },
        }),
      });
      if (params?.contact) await associate(token, 'notes', note.id, 'contacts', await contactIdOf(token, params.contact, 'createNote'));
      if (params?.company) await associate(token, 'notes', note.id, 'companies', recordIdOf(params.company));
      if (params?.deal) await associate(token, 'notes', note.id, 'deals', recordIdOf(params.deal));
      return { id: note.id, body: note.properties?.hs_note_body ?? String(body), timestamp: note.properties?.hs_timestamp, createdAt: note.createdAt };
    },

    async associate(params) {
      const token = requireParam(params, 'token', 'associate');
      const fromType = objectTypeOf(requireParam(params, 'fromType', 'associate'), 'associate');
      const toType = objectTypeOf(requireParam(params, 'toType', 'associate'), 'associate');
      const idFor = (type, value) => (type === 'contacts' ? contactIdOf(token, value, 'associate') : recordIdOf(value));
      const fromId = await idFor(fromType, requireParam(params, 'fromId', 'associate'));
      const toId = await idFor(toType, requireParam(params, 'toId', 'associate'));
      await associate(token, fromType, fromId, toType, toId);
      return { associated: true, from: { type: fromType, id: fromId }, to: { type: toType, id: toId } };
    },

    // Moves a record to HubSpot's recycling bin (restorable for 90 days).
    async archiveRecord(params) {
      const token = requireParam(params, 'token', 'archiveRecord');
      const type = objectTypeOf(requireParam(params, 'objectType', 'archiveRecord'), 'archiveRecord');
      const value = requireParam(params, 'id', 'archiveRecord');
      const id = type === 'contacts' ? await contactIdOf(token, value, 'archiveRecord') : recordIdOf(value);
      await hubspotFetch(`${objectsPath(type)}/${id}`, token, { method: 'DELETE' });
      return { archived: true, objectType: type, id };
    },
  },

  params: {
    searchContacts: [TOKEN_PARAM, ...SEARCH_PARAMS],
    getContact: [
      TOKEN_PARAM,
      { name: 'contact', type: 'string', label: 'Contact', description: 'Contact ID, email or link.', required: true },
      { name: 'properties', type: 'string', label: 'Properties', description: 'Property names to return, comma-separated. Empty = the common ones.' },
      { name: 'failIfMissing', type: 'boolean', label: 'Fail if not found', description: 'Off (default): returns null.', default: false },
    ],
    createOrUpdateContact: [
      TOKEN_PARAM,
      { name: 'email', type: 'string', label: 'Email', description: 'Finds the contact by email; creates it if there is none.', required: true },
      { name: 'firstname', type: 'string', label: 'First name' },
      { name: 'lastname', type: 'string', label: 'Last name' },
      PROPERTIES_PARAM,
    ],
    searchCompanies: [TOKEN_PARAM, ...SEARCH_PARAMS],
    createCompany: [
      TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Name', required: true },
      { name: 'domain', type: 'string', label: 'Website domain', description: 'e.g. acme.com. HubSpot fills in details from it.' },
      { ...PROPERTIES_PARAM, description: 'More properties, e.g. { "industry": "COMPUTER_SOFTWARE", "city": "Madrid" }.' },
    ],
    createDeal: [
      TOKEN_PARAM,
      { name: 'name', type: 'string', label: 'Deal name', required: true },
      { name: 'stage', type: 'string', label: 'Stage', description: 'Stage label or ID, e.g. "Appointment scheduled". Empty = HubSpot\'s default.' },
      { name: 'pipeline', type: 'string', label: 'Pipeline', description: 'Pipeline label or ID. Empty = whichever has the stage.' },
      { name: 'amount', type: 'number', label: 'Amount' },
      { name: 'closeDate', type: 'date', component: 'datetime', label: 'Close date' },
      { name: 'contact', type: 'string', label: 'Contact', description: 'Contact ID or email to link the deal to.' },
      { name: 'company', type: 'string', label: 'Company', description: 'Company ID to link the deal to.' },
      { ...PROPERTIES_PARAM, description: 'More deal properties by internal name.' },
    ],
    updateDealStage: [
      TOKEN_PARAM,
      { name: 'deal', type: 'string', label: 'Deal', description: 'Deal ID or link, e.g. {{ deal.id }}.', required: true },
      { name: 'stage', type: 'string', label: 'Stage', description: 'Stage label or ID, e.g. "Closed won".', required: true },
      { name: 'pipeline', type: 'string', label: 'Pipeline', description: 'Pipeline label or ID, when stage names repeat across pipelines.' },
    ],
    updateRecord: [
      TOKEN_PARAM,
      { name: 'objectType', type: 'string', label: 'Type', enum: ['contact', 'company', 'deal'], default: 'contact', required: true },
      { name: 'id', type: 'string', label: 'Record', description: 'Record ID or link (contacts: also an email).', required: true },
      { ...PROPERTIES_PARAM, required: true },
    ],
    createNote: [
      TOKEN_PARAM,
      { name: 'body', type: 'string', component: 'textarea', label: 'Note', description: 'Text or simple HTML.', required: true },
      { name: 'contact', type: 'string', label: 'Contact', description: 'Contact ID or email to attach it to.' },
      { name: 'company', type: 'string', label: 'Company', description: 'Company ID to attach it to.' },
      { name: 'deal', type: 'string', label: 'Deal', description: 'Deal ID to attach it to.' },
      { name: 'timestamp', type: 'date', component: 'datetime', label: 'Date', description: 'When it happened. Empty = now.' },
    ],
    associate: [
      TOKEN_PARAM,
      { name: 'fromType', type: 'string', label: 'From type', enum: ['contact', 'company', 'deal', 'note', 'ticket'], default: 'contact', required: true },
      { name: 'fromId', type: 'string', label: 'From record', description: 'Record ID (contacts: also an email).', required: true },
      { name: 'toType', type: 'string', label: 'To type', enum: ['contact', 'company', 'deal', 'note', 'ticket'], default: 'company', required: true },
      { name: 'toId', type: 'string', label: 'To record', description: 'Record ID (contacts: also an email).', required: true },
    ],
    archiveRecord: [
      TOKEN_PARAM,
      { name: 'objectType', type: 'string', label: 'Type', enum: ['contact', 'company', 'deal', 'note', 'ticket'], default: 'contact', required: true },
      { name: 'id', type: 'string', label: 'Record', description: 'Record ID or link (contacts: also an email).', required: true },
    ],
  },

  returns: {
    searchContacts: 'array',
    getContact: 'object',
    createOrUpdateContact: 'object',
    searchCompanies: 'array',
    createCompany: 'object',
    createDeal: 'object',
    updateDealStage: 'object',
    updateRecord: 'object',
    createNote: 'object',
    associate: 'object',
    archiveRecord: 'object',
  },

  docs: {
    searchContacts: {
      description: 'Finds contacts by text and/or property filters, most recently changed first. Returns id plus properties (email, firstname, lastname...).',
      example:
        "- group: hubspot\n  name: searchContacts\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    filters: '{\"lifecyclestage\": \"lead\"}'\n    maxResults: 100\n  destination: leads",
    },
    getContact: {
      description: 'Returns one contact by ID or email, or null if there is none.',
      example:
        "- group: hubspot\n  name: getContact\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    contact: ana@example.com\n  destination: contact",
    },
    createOrUpdateContact: {
      description: 'Creates a contact, or updates the one with that email. Returns it with new: true when it was created.',
      example:
        "- group: hubspot\n  name: createOrUpdateContact\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    email: ana@example.com\n    firstname: Ana\n    properties: '{\"phone\": \"+34 600 000 000\"}'\n  destination: contact",
    },
    searchCompanies: {
      description: 'Finds companies by text and/or property filters. Returns id plus properties (name, domain, industry...).',
      example:
        "- group: hubspot\n  name: searchCompanies\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    query: acme\n  destination: companies",
    },
    createCompany: {
      description: 'Creates a company. Returns it with its id.',
      example:
        "- group: hubspot\n  name: createCompany\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    name: Acme\n    domain: acme.com\n  destination: company",
    },
    createDeal: {
      description: 'Creates a deal in a stage (by label), with amount and close date, linked to a contact and/or company.',
      example:
        "- group: hubspot\n  name: createDeal\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    name: Acme website\n    stage: Appointment scheduled\n    amount: 5000\n    contact: ana@example.com\n  destination: deal",
    },
    updateDealStage: {
      description: 'Moves a deal to another stage, by the stage\'s label or ID.',
      example:
        "- group: hubspot\n  name: updateDealStage\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    deal: '{{ deal.id }}'\n    stage: Closed won",
    },
    updateRecord: {
      description: "Changes a contact's, company's or deal's properties.",
      example:
        "- group: hubspot\n  name: updateRecord\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    objectType: contact\n    id: ana@example.com\n    properties: '{\"lifecyclestage\": \"customer\"}'",
    },
    createNote: {
      description: 'Adds a note to the timeline of a contact, company and/or deal.',
      example:
        "- group: hubspot\n  name: createNote\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    body: Called, wants a quote by Friday.\n    contact: ana@example.com\n  destination: note",
    },
    associate: {
      description: 'Links two records, e.g. a contact to a company, with HubSpot\'s default association.',
      example:
        "- group: hubspot\n  name: associate\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    fromType: contact\n    fromId: ana@example.com\n    toType: company\n    toId: '{{ company.id }}'",
    },
    archiveRecord: {
      description: "Moves a record to HubSpot's recycling bin, where it can be restored for 90 days.",
      example:
        "- group: hubspot\n  name: archiveRecord\n  params:\n    token: '{{ _env.HUBSPOT_TOKEN }}'\n    objectType: deal\n    id: '{{ deal.id }}'",
    },
  },
};
