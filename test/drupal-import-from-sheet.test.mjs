// Runs the script steps of workflows/drupal-import-from-sheet.yml in order,
// the way Core would, against a made-up JSON:API site: the HTTP steps are
// replaced by `fakeSite`, the loops by plain JavaScript loops.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = yaml.load(fs.readFileSync(path.join(root, 'workflows/drupal-import-from-sheet.yml'), 'utf8'));

// Every runScript step, by label, as an async function of its context.
const scripts = {};
(function collect(actions) {
  for (const action of actions ?? []) {
    if (action.group === 'script' && action.name === 'runScript') {
      const label = action.label;
      scripts[label] = async (context) => {
        const names = Object.keys(context);
        const run = new Function(...names, `return (async () => {\n${action.params.code}\n})();`);
        return run(...names.map((n) => structuredClone(context[n])));
      };
    }
    collect(action.params?.actions);
  }
})(workflow.pipeline.actions);

const SITE = 'https://example.com';
const UUIDS = {
  hotel1: '11111111-1111-4111-8111-111111111111',
  hotel2: '22222222-2222-4222-8222-222222222222',
  beach: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  pool: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  ana: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
};
const fieldConfig = (name, label, type, extra = {}) => ({
  type: 'field_config--field_config',
  attributes: { field_name: name, entity_type: 'node', bundle: 'hotel', label, field_type: type, required: false, settings: {}, ...extra },
});
const storage = (name, type, extra = {}) => ({
  type: 'field_storage_config--field_storage_config',
  attributes: { field_name: name, entity_type: 'node', type, cardinality: 1, settings: {}, ...extra },
});
const hotel = (uuid, nid, attrs, rels = {}) => ({
  type: 'node--hotel',
  id: uuid,
  attributes: { drupal_internal__nid: nid, title: 'x', status: true, ...attrs },
  relationships: rels,
});

// The site: a JSON:API index, field settings over two pages, two hotels, two terms, a user.
function fakeSite({ fieldSettings = true } = {}) {
  const nodes = [
    hotel(UUIDS.hotel1, 10, {
      title: 'Casa Azul', field_sku: 'H-1', field_price: '120.00',
      body: { value: '<p>Old text</p>', format: 'full_html' }, field_opened: '2020-05-01',
    }, { field_amenities: { data: [{ type: 'taxonomy_term--amenities', id: UUIDS.beach }] } }),
    hotel(UUIDS.hotel2, 11, {
      title: 'Villa Sol', field_sku: 'H-2', field_price: '90.00',
      body: { value: '<p>Sunny</p>', format: 'full_html' }, field_opened: '2021-01-01',
    }, { field_amenities: { data: [] } }),
  ];
  const terms = [
    { type: 'taxonomy_term--amenities', id: UUIDS.beach, attributes: { name: 'Beach', drupal_internal__tid: 1 } },
    { type: 'taxonomy_term--amenities', id: UUIDS.pool, attributes: { name: 'Pool', drupal_internal__tid: 2 } },
  ];
  const users = [{ type: 'user--user', id: UUIDS.ana, attributes: { name: 'ana', drupal_internal__uid: 5 } }];
  const calls = [];
  const filterValues = (p) => [...p.matchAll(/value\]\[\d+\]=([^&]*)/g)].map((m) => decodeURIComponent(m[1]));
  const filterPath = (p) => p.match(/condition\]\[path\]=([^&]*)/)?.[1];

  return {
    calls,
    get(p) {
      calls.push(p);
      if (p === '/jsonapi') {
        return {
          links: {
            self: { href: `${SITE}/jsonapi` },
            'node--hotel': { href: `${SITE}/jsonapi/node/hotel` },
            'node--national_park': { href: `${SITE}/jsonapi/node/national_park` },
            'taxonomy_term--amenities': { href: `${SITE}/jsonapi/taxonomy_term/amenities` },
            'user--user': { href: `${SITE}/jsonapi/user/user` },
          },
          meta: { links: { me: { meta: { id: UUIDS.ana } } } },
        };
      }
      if (p.startsWith('/jsonapi/field_config/')) {
        if (!fieldSettings) return { error: 'Drupal API error: 403 Forbidden - no', status: 403 };
        const all = [
          fieldConfig('body', 'Description', 'text_with_summary'),
          fieldConfig('field_sku', 'SKU', 'string'),
          fieldConfig('field_price', 'Price', 'decimal'),
          fieldConfig('field_opened', 'Opened', 'datetime'),
          fieldConfig('field_pets', 'Pets allowed', 'boolean'),
          fieldConfig('field_stars', 'Stars', 'list_integer'),
          fieldConfig('field_website', 'Website', 'link'),
          fieldConfig('field_photo', 'Photo', 'image'),
          fieldConfig('field_amenities', 'Amenities', 'entity_reference', {
            settings: { handler: 'default:taxonomy_term', handler_settings: { target_bundles: { amenities: 'amenities' }, auto_create: true } },
          }),
          { attributes: { field_name: 'field_tags', entity_type: 'node', bundle: 'article', field_type: 'entity_reference' } },
        ];
        // Two pages, with links.next as a full URL.
        return p.includes('offset')
          ? { data: all.slice(5) }
          : { data: all.slice(0, 5), links: { next: { href: `${SITE}/jsonapi/field_config/field_config?page%5Boffset%5D=50&page%5Blimit%5D=50` } } };
      }
      if (p.startsWith('/jsonapi/field_storage_config/')) {
        if (!fieldSettings) return { error: 'Drupal API error: 403 Forbidden - no', status: 403 };
        return {
          data: [
            storage('body', 'text_with_summary'),
            storage('field_sku', 'string'),
            storage('field_price', 'decimal'),
            storage('field_opened', 'datetime', { settings: { datetime_type: 'date' } }),
            storage('field_pets', 'boolean'),
            storage('field_stars', 'list_integer', { settings: { allowed_values: [{ value: 3, label: 'Three' }, { value: 5, label: 'Five' }] } }),
            storage('field_website', 'link'),
            storage('field_photo', 'image', { settings: { target_type: 'file' } }),
            storage('field_amenities', 'entity_reference', { cardinality: -1, settings: { target_type: 'taxonomy_term' } }),
          ],
        };
      }
      if (p.startsWith('/jsonapi/node/hotel?page[limit]=1')) return { data: [nodes[0]] };
      if (p.startsWith('/jsonapi/node/hotel?')) {
        const values = filterValues(p);
        const field = filterPath(p);
        const pick = (n) => field === 'drupal_internal__nid' ? values.includes(String(n.attributes.drupal_internal__nid)) : values.includes(n.attributes[field]);
        return { data: nodes.filter(pick) };
      }
      if (p.startsWith('/jsonapi/taxonomy_term/amenities?')) {
        const values = filterValues(p).map((v) => v.toLowerCase());
        return { data: terms.filter((t) => values.includes(t.attributes.name.toLowerCase()) || values.includes(String(t.attributes.drupal_internal__tid))) };
      }
      if (p.startsWith('/jsonapi/user/user?')) {
        const values = filterValues(p);
        return { data: users.filter((u) => values.includes(u.attributes.name)) };
      }
      return { error: `Drupal API error: 404 Not Found - (GET ${SITE}${p})`, status: 404 };
    },
  };
}

// The "Keep the page" loop, with the fake site in place of drupal.apiCall.
async function readAll(site, paging) {
  let p = paging;
  for (let guard = 0; p.path && guard < 100; guard++) {
    p = await scripts['Keep the page']({ paging: p, page: site.get(p.path), site: SITE });
  }
  return p;
}

const HEADER = ['Name', 'SKU', 'Price', 'Description', 'Opened', 'Amenities', 'Notes', 'Node link'];

// One whole run, up to the write-back values.
async function run({ grid, rawGrid = grid, site = fakeSite(), inputs = {}, saveResult } = {}) {
  const opts = {
    contentType: 'Hotel', fieldMap: '', keyColumn: 'SKU', linkColumn: 'Node link', statusColumn: 'Import status',
    textFormat: '', createNew: true, updateExisting: true, clearEmpty: false, dryRun: false, ...inputs,
  };
  const checked = await scripts['Check the site and content type']({ index: site.get('/jsonapi'), site: SITE, contentType: opts.contentType });
  const schema = await readAll(site, checked.paging);
  const matched = await scripts['Match columns to fields']({
    schema, bundle: checked.site.bundle, bundles: checked.site.bundles, grid, rawGrid,
    fieldMap: opts.fieldMap, keyColumn: opts.keyColumn, linkColumn: opts.linkColumn, statusColumn: opts.statusColumn, textFormat: opts.textFormat,
  });
  const lookups = await readAll(site, matched.paging);
  const plan = await scripts['Plan each row']({
    matched, lookups, site: SITE, createNew: opts.createNew, updateExisting: opts.updateExisting, clearEmpty: opts.clearEmpty,
  });

  let final = {};
  const done = [];
  const created = {};
  if (!opts.dryRun) {
    let nextTid = 100;
    for (const term of plan.newTerms) created[term.id] = { id: `new-term-${nextTid++}` };
    final = await scripts['Fill in the new terms']({ plan, created });
    let nextNid = 50;
    for (const op of final.ops) {
      const saved = saveResult?.(op) ?? { attributes: { drupal_internal__nid: op.nid ?? nextNid++ } };
      done.push(...(await scripts['Note the result']({ done: [], op, saved })));
    }
  }
  const result = await scripts['Sum up']({
    plan, final, done, matched, grid, site: SITE, dryRun: opts.dryRun, title: 'Hotels', tabTitle: 'Sheet 1',
    linkColumn: opts.linkColumn, statusColumn: opts.statusColumn,
  });
  return { checked, matched, plan, final, result, site };
}

test('matches columns to fields by label, reads both pages of field settings', async () => {
  const { checked, matched } = await run({ grid: [HEADER] });
  assert.equal(checked.site.bundle, 'hotel');
  assert.deepEqual(
    matched.mapping.map((m) => `${m.column}=${m.field}`),
    ['Name=title', 'SKU=field_sku', 'Price=field_price', 'Description=body', 'Opened=field_opened', 'Amenities=field_amenities']
  );
  assert.deepEqual(matched.notImported, ['Notes']);
  assert.equal(matched.key.path, 'field_sku');
  assert.equal(matched.linkCol, 7);
  assert.equal(matched.statusCol, -1);
});

test('updates only what changed, creates new rows, leaves the same ones alone', async () => {
  const grid = [
    HEADER,
    ['Casa Azul', 'H-1', '135', 'New text\n\nSecond paragraph', '2020-05-01', 'Beach, Pool', '', ''],
    ['Villa Sol', 'H-2', '90', '<p>Sunny</p>', '2021-01-01', '', '', ''],
    ['Nuevo Hotel', 'H-3', '1,200.50', 'Fresh', '2026-12-31', 'Spa', 'ignored', ''],
    ['', '', '', '', '', '', '', ''],
  ];
  const rawGrid = grid.map((r) => [...r]);
  rawGrid[3][2] = 1200.5;
  rawGrid[3][4] = 46387; // 2026-12-31 as a sheet date
  const { plan, final, result } = await run({ grid, rawGrid });

  const [azul, sol, nuevo] = plan.plan;
  assert.equal(azul.action, 'update');
  assert.deepEqual(azul.changes, ['Price', 'Description', 'Amenities']);
  const update = plan.ops.find((o) => o.row === 2);
  assert.equal(update.uuid, UUIDS.hotel1);
  assert.deepEqual(update.attributes, {
    field_price: '135',
    body: { value: '<p>New text</p>\n<p>Second paragraph</p>', format: 'full_html' },
  });
  assert.deepEqual(update.relationships.field_amenities.data.map((r) => r.id), [UUIDS.beach, UUIDS.pool]);

  assert.equal(sol.action, 'unchanged');

  assert.equal(nuevo.action, 'create');
  assert.deepEqual(plan.newTerms.map((t) => [t.vocab, t.name, t.path]), [['amenities', 'Spa', '/jsonapi/taxonomy_term/amenities']]);
  const create = final.ops.find((o) => o.row === 4);
  assert.equal(create.attributes.field_price, '1200.5');
  assert.equal(create.attributes.field_opened, '2026-12-31');
  assert.equal(create.attributes.body.format, 'full_html');
  assert.deepEqual(create.relationships.field_amenities.data, [{ type: 'taxonomy_term--amenities', id: 'new-term-100' }]);

  assert.deepEqual(result.counts, { rows: 4, created: 1, updated: 1, unchanged: 1, skipped: 0, errors: 0, blank: 1 });
  assert.equal(result.linkRange, "'Sheet 1'!H1:H5");
  assert.deepEqual(result.linkValues, [[null], [`${SITE}/node/10`], [`${SITE}/node/11`], [`${SITE}/node/50`], [null]]);
  assert.equal(result.statusRange, "'Sheet 1'!I1:I5");
  assert.equal(result.statusValues[0][0], 'Import status');
  assert.match(result.statusValues[1][0], /^Updated \(Price, Description, Amenities\) · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(result.statusValues[2][0], /^Unchanged · /);
  assert.match(result.statusValues[3][0], /^Created · /);
  assert.equal(result.statusValues[4][0], null);
  assert.match(result.summary, /created 1, updated 1, 1 unchanged, 0 skipped, 0 with errors, 1 blank/);
  assert.match(result.summary, /Left out:\*\* Notes/);
});

test('every save gets attributes and relationships as objects, never null', async () => {
  // The save steps pass them as {= op.relationships =}; Core can't render a null there and hands
  // the plugin the template text instead ("relationships" must be valid JSON).
  const grid = [
    HEADER,
    ['Villa Sol', 'H-2', '95', '<p>Sunny</p>', '2021-01-01', '', '', ''],
    ['Plain Hotel', 'H-4', '80', 'Plain', '', '', '', ''],
  ];
  const { final } = await run({ grid, rawGrid: grid.map((r) => [...r]) });
  const update = final.ops.find((o) => o.action === 'update');
  assert.deepEqual(update.attributes, { field_price: '95' });
  assert.deepEqual(update.relationships, {});
  for (const op of final.ops) {
    assert.equal(typeof op.attributes, 'object');
    assert.notEqual(op.attributes, null);
    assert.equal(typeof op.relationships, 'object');
    assert.notEqual(op.relationships, null);
  }
});

test('a dry run plans the same but saves nothing and writes nothing back', async () => {
  const grid = [HEADER, ['Nuevo', 'H-9', '10', '', '', 'Spa', '', '']];
  const { result } = await run({ grid, inputs: { dryRun: true } });
  assert.equal(result.rows[0].action, 'create');
  assert.equal(result.writeLinks, false);
  assert.equal(result.writeStatus, false);
  assert.match(result.summary, /^\*\*Dry run\*\*, nothing was changed\. .*would create 1, would update 0/);
  assert.match(result.summary, /New terms it would create: Spa \(amenities\)/);
});

test('a link from an earlier run wins over the key', async () => {
  const grid = [HEADER, ['Villa Sol renamed', 'H-1', '90', '', '', '', '', `${SITE}/node/11`]];
  const { plan, site } = await run({ grid });
  assert.equal(plan.ops[0].uuid, UUIDS.hotel2);
  assert.deepEqual(plan.ops[0].attributes, { title: 'Villa Sol renamed', field_sku: 'H-1' });
  assert.ok(!site.calls.some((c) => c.includes('field_sku')), 'no key lookup for rows with a link');
});

test('rows with problems get an error each, and the others still go through', async () => {
  const grid = [
    HEADER,
    ['A', 'H-5', 'cheap', '', 'someday', '', '', ''],
    ['B', 'H-6', '10', '', '', '', '', `${SITE}/node/999`],
    ['', 'H-7', '10', '', '', '', '', ''],
    ['D', 'H-8', '10', '', '', '', '', ''],
    ['E', 'H-8', '11', '', '', '', '', ''],
  ];
  const { result } = await run({ grid });
  const byRow = Object.fromEntries(result.rows.map((r) => [r.row, r]));
  assert.equal(byRow[2].action, 'error');
  assert.match(byRow[2].message, /Price: "cheap" isn't a number; Opened: "someday" isn't a date/);
  assert.match(byRow[3].message, /node 999 from the link column isn't a hotel node any more/);
  assert.equal(byRow[4].message, 'the title is empty');
  assert.equal(byRow[5].action, 'create');
  assert.equal(byRow[6].message, 'same SKU as row 5');
  assert.match(result.summary, /\*\*Errors\*\*\n- Row 2 \(H-5\): Price/);
});

test('a refused save becomes that row\'s error, with a hint for read-only JSON:API', async () => {
  const grid = [HEADER, ['New one', 'H-10', '10', '', '', '', '', '']];
  const { result } = await run({
    grid,
    saveResult: () => ({ error: 'Drupal API error: 405 Method Not Allowed - nope (POST x)', status: 405 }),
  });
  assert.equal(result.rows[0].action, 'error');
  assert.match(result.rows[0].message, /405 Method Not Allowed.*allow create, read, update and delete at admin\/config\/services\/jsonapi/);
  assert.equal(result.linkValues[1][0], null);
  assert.match(result.statusValues[1][0], /^Error: Drupal API error: 405/);
});

test('"Columns to fields" maps by machine name or label, and checks what it names', async () => {
  const grid = [['Nombre', 'Código', 'Mascotas', 'Estrellas', 'Web', 'Autor'], ['Uno', 'X1', 'sí', 'Five', 'Site | https://uno.example', 'ana']];
  const { matched, plan } = await run({
    grid,
    inputs: { fieldMap: 'Nombre = title\nCódigo = SKU, Mascotas = field_pets, Estrellas = Stars, Web = field_website, Autor = Authored by', keyColumn: 'Código' },
  });
  assert.deepEqual(matched.mapping.map((m) => m.field), ['title', 'field_sku', 'field_pets', 'field_stars', 'field_website', 'uid']);
  const op = plan.ops[0];
  assert.deepEqual(op.attributes, {
    title: 'Uno', field_sku: 'X1', field_pets: true, field_stars: 5, field_website: { uri: 'https://uno.example', title: 'Site' },
  });
  assert.deepEqual(op.relationships.uid.data, { type: 'user--user', id: UUIDS.ana });

  await assert.rejects(run({ grid, inputs: { fieldMap: 'Nombre = field_nope', keyColumn: '' } }), /no field "field_nope".*SKU \(field_sku\)/);
  await assert.rejects(run({ grid, inputs: { fieldMap: 'Falta = title', keyColumn: '' } }), /names the column "Falta", which isn't in the first row/);
  await assert.rejects(run({ grid: [['Foto'], ['x']], inputs: { fieldMap: 'Foto = Photo', keyColumn: '' } }), /an image field, which this workflow can't import/);
  await assert.rejects(run({ grid, inputs: { fieldMap: 'Nombre = title', keyColumn: 'Código' } }), /"Key column" is "Código", which doesn't go to any field/);
});

test('a Node ID key updates by node ID and is never saved as a field', async () => {
  const grid = [['Node ID', 'Name'], ['10', 'Casa Azul 2'], ['77', 'Nope']];
  const { plan, result } = await run({ grid, inputs: { keyColumn: 'Node ID' } });
  assert.deepEqual(plan.ops[0].attributes, { title: 'Casa Azul 2' });
  assert.equal(plan.ops[0].uuid, UUIDS.hotel1);
  assert.equal(result.rows[1].message, "there's no hotel node 77");
});

test('with "Update existing nodes" off and "Empty cells clear the field" on', async () => {
  const grid = [HEADER, ['Casa Azul', 'H-1', '120', '', '', '', '', '']];
  const skipped = await run({ grid, inputs: { updateExisting: false } });
  assert.equal(skipped.result.rows[0].action, 'skip');

  const cleared = await run({ grid, inputs: { clearEmpty: true } });
  assert.deepEqual(cleared.plan.ops[0].attributes, { body: null, field_opened: null });
  assert.deepEqual(cleared.plan.ops[0].relationships, { field_amenities: { data: [] } });
});

test('without field settings, types are guessed from an existing node', async () => {
  const grid = [['Title', 'field_price', 'field_opened'], ['Guess', '5', '2026-01-02']];
  const { matched, plan } = await run({ grid, site: fakeSite({ fieldSettings: false }), inputs: { keyColumn: '' } });
  assert.match(matched.notes[0], /Couldn't read the field settings \(Drupal API error: 403/);
  assert.equal(plan.ops[0].attributes.field_opened, '2026-01-02');
  assert.equal(plan.ops[0].attributes.field_price, '5');
});

test('the site check explains a missing JSON:API, a refused or anonymous sign-in, and a wrong content type', async () => {
  const check = (index, contentType = 'hotel') => scripts['Check the site and content type']({ index, site: SITE, contentType });
  await assert.rejects(check({ error: 'x', status: 404 }), /no JSON:API at https:\/\/example\.com\/jsonapi: turn on the core JSON:API module/);
  await assert.rejects(check({ error: 'x', status: 0 }), /Couldn't reach https:\/\/example\.com: x/);
  await assert.rejects(check({ links: { 'node--hotel': {} }, meta: {} }), /didn't sign in DRUPAL_USER: turn on the HTTP Basic Authentication module/);
  await assert.rejects(check(fakeSite().get('/jsonapi'), 'Hotels'), /has no content type "Hotels".*hotel, national_park/);
  assert.equal((await check(fakeSite().get('/jsonapi'), 'National Park')).site.bundle, 'national_park');
});

test('the two "Keep the page" steps are the same code', () => {
  const codes = [];
  (function collect(actions) {
    for (const a of actions ?? []) {
      if (a.label === 'Keep the page') codes.push(a.params.code);
      collect(a.params?.actions);
    }
  })(workflow.pipeline.actions);
  assert.equal(codes.length, 2);
  assert.equal(codes[0], codes[1]);
});
