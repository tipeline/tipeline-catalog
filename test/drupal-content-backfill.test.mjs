// Runs the script steps of workflows/drupal-content-backfill.yml the way Core
// would, with made-up Drush output, model replies and sheet rows. The PHP
// blocks themselves were run against a real site; here only their settings
// and output are checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = yaml.load(fs.readFileSync(path.join(root, 'workflows/drupal-content-backfill.yml'), 'utf8'));

// Every runScript step, by label, as a function of its context.
const scripts = {};
(function collect(actions) {
  for (const action of actions ?? []) {
    if (action.group === 'script' && action.name === 'runScript') {
      scripts[action.label] = (context) => {
        const names = Object.keys(context);
        return new Function(...names, action.params.code)(...names.map((n) => structuredClone(context[n])));
      };
    }
    collect(action.params?.actions);
  }
})(workflow.pipeline.actions);

const INPUT = {
  siteUrl: 'https://example.com/',
  sshHost: 'example.com:2222',
  sshUser: 'deploy',
  sshKeyPath: '~/.ssh/id_ed25519',
  projectDir: '/var/www/site',
  mode: 'review',
  fields: 'summary, Meta description, meta title, tags',
  contentTypes: 'article, Basic page',
  tagsField: 'field_tags',
  language: '',
  fixLength: 'true',
  includeUnpublished: false,
  maxPages: 20,
  cooldownDays: 30,
  aiProvider: 'anthropic',
  aiModel: '',
  approvalTimeout: '7d',
};
const siteFor = (over = {}, hasKey = { anthropic: 'yes' }) =>
  scripts['Work out which site']({ input: { ...INPUT, ...over }, env: { home: '/home/me' }, hasKey });
const SHEET = { title: 'Content backfill', exists: true, range: "'Content backfill'" };
const HEADER = ['Site', 'Node', 'Language', 'Content type', 'Title', 'Page', 'Edit', 'Field', 'Current', 'Proposed', 'Confidence', 'Status', 'Message', 'Updated'];
const row = (over) => HEADER.map((h) => over[h] ?? '');
const stampDaysAgo = (days) => {
  const d = new Date(Date.now() - days * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
// The settings the PHP gets, read back from its first line.
const cfgOf = (phpArgs) => {
  const m = phpArgs[0].match(/^\$cfg = json_decode\('(.*)', TRUE\);\n/);
  return JSON.parse(m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\'));
};

test('works out the site, the fields and the model', () => {
  const site = siteFor();
  assert.equal(site.url, 'https://example.com');
  assert.equal(site.host, 'example.com');
  assert.equal(site.sshPort, 2222);
  assert.equal(site.sshKeyPath, '/home/me/.ssh/id_ed25519');
  assert.deepEqual(site.fields, ['summary', 'metaDescription', 'metaTitle', 'tags']);
  assert.deepEqual(site.bundles, ['article', 'Basic page']);
  assert.equal(site.fixLength, true);
  assert.equal(site.model, 'claude-haiku-5-5');
  assert.equal(site.draft, true);
  assert.equal(siteFor({ aiProvider: 'OpenAI' }, { openai: 'yes' }).model, 'gpt-4o-mini');
  assert.equal(siteFor({ aiModel: 'claude-sonnet-5-5' }).model, 'claude-sonnet-5-5');
});

test('refuses inputs it cannot use, saying what to do', () => {
  assert.throws(() => siteFor({ mode: 'publish' }), /"Mode" is review, draft or apply/);
  assert.throws(() => siteFor({ fields: 'summary, keywords' }), /"What to fill" has "keywords"/);
  assert.throws(() => siteFor({ tagsField: '' }), /Tags need "Tags field"/);
  assert.throws(() => siteFor({ maxPages: 500 }), /between 1 and 200/);
  assert.throws(() => siteFor({ approvalTimeout: 'a week' }), /"Time to review" is a duration/);
  assert.throws(() => siteFor({}, {}), /Set ANTHROPIC_API_KEY in ~\/.tipeline\/.env/);
  // Apply mode drafts nothing, so it needs no key and no fields.
  const apply = siteFor({ mode: 'apply', fields: '' }, {});
  assert.equal(apply.draft, false);
});

test('the queue keeps waiting and recently decided rows out of new drafts', () => {
  const site = siteFor();
  const grid = [
    HEADER,
    row({ Site: 'example.com', Node: '1', Language: 'en', Field: 'Summary', Status: 'pending' }),
    row({ Site: 'example.com', Node: '2', Language: 'en', Field: 'Meta description', Status: 'approved' }),
    row({ Site: 'example.com', Node: '3', Language: 'en', Field: 'Tags', Status: 'applied', Updated: stampDaysAgo(2) }),
    row({ Site: 'example.com', Node: '4', Language: 'en', Field: 'Summary', Status: 'rejected', Updated: stampDaysAgo(90) }),
    row({ Site: 'example.com', Node: '5', Language: 'en', Field: 'Summary', Status: 'error' }),
    row({ Site: 'other.org', Node: '6', Language: 'en', Field: 'Summary', Status: 'pending' }),
  ];
  const queue = scripts['Check the queue']({ grid, site, sheet: SHEET });
  assert.equal(queue.empty, false);
  assert.deepEqual(queue.waiting, { pending: 1, approved: 1 });
  const cfg = cfgOf(queue.phpArgs);
  assert.deepEqual(cfg.skip, { '1:en:summary': true, '2:en:metaDescription': true, '3:en:tags': true });
  assert.deepEqual(cfg.bundles, ['article', 'Basic page']);
  assert.equal(cfg.max, 20);
  assert.ok(queue.phpArgs[0].includes('TIPELINE_JSON='));
});

test('an empty tab gets the columns; a tab missing one is refused', () => {
  const site = siteFor();
  const queue = scripts['Check the queue']({ grid: [], site, sheet: SHEET });
  assert.equal(queue.empty, true);
  assert.equal(queue.cols.Updated, 13);
  assert.throws(
    () => scripts['Check the queue']({ grid: [['Site', 'Node']], site, sheet: SHEET }),
    /has no "Language" column/
  );
});

test('quotes in sheet values reach the PHP settings intact', () => {
  const site = siteFor({ contentTypes: "Editor's pick, back\\slash" });
  const cfg = cfgOf(scripts['Check the queue']({ grid: [], site, sheet: SHEET }).phpArgs);
  assert.deepEqual(cfg.bundles, ["Editor's pick", 'back\\slash']);
});

// What the read step prints for three articles and a page.
const candidate = (nid, bundle, needs, extra = {}) => ({
  id: `${nid}:en`, nid, lang: 'en', langName: 'English', bundle, bundleLabel: bundle === 'page' ? 'Basic page' : 'Article',
  title: `Page ${nid}`, page: `https://example.com/node/${nid}`, edit: `https://example.com/node/${nid}/edit`,
  needs, current: Object.fromEntries(Object.keys(needs).map((f) => [f, needs[f] === 'empty' ? '' : 'old value'])),
  titleSuffix: '', vocabs: [], maxTags: 0, text: `Text of page ${nid}.`, ...extra,
});
const READ = {
  siteName: 'Example',
  candidates: [
    candidate(1, 'article', { summary: 'empty', tags: 'empty' }, { vocabs: ['tags'], maxTags: 3 }),
    candidate(2, 'page', { metaTitle: 'too long' }, { titleSuffix: ' | Example' }),
    ...[3, 4, 5, 6, 7].map((n) => candidate(n, 'article', { summary: 'empty' })),
  ],
  terms: { tags: ['Beaches', 'Food', 'Hiking'] },
  notes: ['A note.'],
  more: 4,
  scanned: 50,
  noText: 1,
};
const runOf = (out) => ({ stdout: `Some warning\nTIPELINE_JSON=${JSON.stringify(out)}\n` });

test('requests group pages by content type, five at a time, with the field rules', () => {
  const site = siteFor();
  const drafting = scripts['Make the requests']({ run: runOf(READ), site });
  assert.deepEqual(drafting.batches.map((b) => b.ids), [['1:en', '3:en', '4:en', '5:en', '6:en'], ['7:en'], ['2:en']]);
  const first = JSON.parse(drafting.batches[0].prompt.slice(drafting.batches[0].prompt.indexOf('{')));
  assert.deepEqual(first.items[0].allowedTags, ['Beaches', 'Food', 'Hiking']);
  assert.equal(first.items[0].fields.summary, 'missing');
  const page = JSON.parse(drafting.batches[2].prompt.slice(drafting.batches[2].prompt.indexOf('{'))).items[0];
  assert.equal(page.titleRoom, 50);
  assert.equal(page.fields.metaTitle, 'too long, now: "old value"');
  assert.match(drafting.system, /"summary".*120–300 characters/);
  assert.match(drafting.system, /"tags".*allowedTags/);
  assert.equal(drafting.more, 4);
});

test('a failed read ends the run with the reason', () => {
  const site = siteFor();
  assert.throws(() => scripts['Make the requests']({ run: { stdout: 'ssh: connect refused' }, site }), /Couldn't read the content of example.com.*connect refused/);
  assert.throws(
    () => scripts['Make the requests']({ run: runOf({ error: 'RuntimeException: the site has no content type "x".' }), site }),
    /Reading example.com failed: the site has no content type "x"/
  );
});

test('drafts are cleaned, held to their lengths and laid out below the last row', () => {
  const site = siteFor();
  const drafting = scripts['Make the requests']({ run: runOf(READ), site });
  const replies = [
    {
      ids: drafting.batches[0].ids,
      reply: '```json\n' + JSON.stringify({
        items: [
          { id: '1:en', summary: '"Summary: **Beaches** and food on the coast, with a long walk along the sand to the old harbour and its fish market."', tags: ['beaches', 'Snorkelling', 'Food'], confidence: 0.9 },
          { id: '3:en', summary: 'Short one.', confidence: 0.3 },
          { id: '4:en', summary: 'A sentence that ends here. ' + 'and then goes on and on '.repeat(20), confidence: 0.8 },
          { id: '5:en', confidence: 0.8 },
        ],
      }) + '\n```',
    },
    { ids: drafting.batches[1].ids, reply: '' },
    { ids: drafting.batches[2].ids, reply: JSON.stringify({ items: [{ id: '2:en', metaTitle: 'Our page about things to do | Example', confidence: 0.7 }] }) },
  ];
  const queue = { empty: false, rows: 8, cols: Object.fromEntries(HEADER.map((h, i) => [h, i])), waiting: { pending: 0, approved: 0 } };
  const checked = scripts['Check the drafts']({ replies, drafting, queue, sheet: SHEET, site });
  const by = (nid, field) => checked.drafts.find((d) => d.nid === nid && d.field === field);

  assert.equal(by(1, 'Summary').proposed, 'Beaches and food on the coast, with a long walk along the sand to the old harbour and its fish market.');
  assert.equal(by(1, 'Tags').proposed, 'Beaches, Food');
  assert.match(by(1, 'Tags').message, /left out terms the vocabulary doesn't have: Snorkelling/);
  assert.match(by(3, 'Summary').message, /short: 10 characters; low confidence/);
  assert.equal(by(4, 'Summary').proposed.length <= 300, true);
  assert.match(by(4, 'Summary').message, /cut from \d+ to \d+ characters/);
  assert.equal(by(2, 'Meta title').proposed, 'Our page about things to do | Example');

  const why = Object.fromEntries(checked.failed.map((f) => [`${f.nid}${f.field ? ' ' + f.field : ''}`, f.why]));
  assert.equal(why['5 Summary'], 'the reply had no value');
  assert.match(why['7'], /no reply/);

  // Eight rows in the sheet: the drafts start at row 9.
  assert.equal(checked.range, "'Content backfill'!A9:N13");
  assert.equal(checked.values.length, 5);
  assert.deepEqual(checked.values.map((r) => r[11]), ['pending', 'pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(checked.drafts.map((d) => d.row), [9, 10, 11, 12, 13]);
  assert.equal(checked.values[0][0], 'example.com');
});

test('the header comes first on an empty tab', () => {
  const site = siteFor({ fields: 'summary', tagsField: '' });
  const drafting = scripts['Make the requests']({ run: runOf({ ...READ, candidates: [candidate(9, 'article', { summary: 'empty' })] }), site });
  const queue = { empty: true, rows: 0, cols: Object.fromEntries(HEADER.map((h, i) => [h, i])), waiting: { pending: 0, approved: 0 } };
  const replies = [{ ids: ['9:en'], reply: JSON.stringify({ items: [{ id: '9:en', summary: 'x'.repeat(150), confidence: 1 }] }) }];
  const checked = scripts['Check the drafts']({ replies, drafting, queue, sheet: SHEET, site });
  assert.equal(checked.range, "'Content backfill'!A1:N2");
  assert.deepEqual(checked.values[0], HEADER);
  assert.equal(checked.drafts[0].row, 2);
});

test('review mode asks only when there is something to decide', () => {
  const info = { url: 'https://docs.google.com/spreadsheets/d/abc/edit' };
  const site = siteFor();
  const none = { waiting: { pending: 0, approved: 0 } };
  assert.equal(scripts['Decide whether to ask']({ checked: { drafts: [] }, queue: none, site, info, sheet: SHEET }).ask, false);
  const go = scripts['Decide whether to ask']({ checked: { drafts: [{}, {}] }, queue: { waiting: { pending: 0, approved: 1 } }, site, info, sheet: SHEET });
  assert.equal(go.ask, true);
  assert.match(go.details, /^2 new drafts and 1 row already approved in the tab "Content backfill"/);
  assert.equal(scripts['Decide whether to ask']({ checked: { drafts: [{}] }, queue: none, site: siteFor({ mode: 'draft' }), info, sheet: SHEET }).ask, false);
  assert.equal(scripts['Decide whether to ask']({ checked: {}, queue: none, site: siteFor({ mode: 'apply' }), info, sheet: SHEET }).apply, true);
});

test('only this site\'s approved rows are applied, with the reviewer\'s edits', () => {
  const site = siteFor();
  const grid = [
    HEADER,
    row({ Site: 'example.com', Node: '1', Language: 'en', Title: 'One', Field: 'Summary', Current: '', Proposed: 'Edited by the reviewer.', Status: 'Approved' }),
    row({ Site: 'example.com', Node: '2', Language: 'en', Field: 'Summary', Proposed: 'x', Status: 'pending' }),
    row({ Site: 'other.org', Node: '3', Language: 'en', Field: 'Summary', Proposed: 'x', Status: 'approved' }),
    row({ Site: 'example.com', Node: '4', Language: 'en', Field: 'Summary', Proposed: '', Status: 'approved' }),
    row({ Site: 'example.com', Node: '5', Language: 'en', Field: 'Keywords', Proposed: 'x', Status: 'approved' }),
  ];
  const picked = scripts['Pick the approved rows']({ grid, site, sheet: SHEET });
  assert.deepEqual(picked.items.map((x) => [x.row, x.nid, x.key, x.proposed]), [[2, 1, 'summary', 'Edited by the reviewer.']]);
  assert.deepEqual(picked.invalid.map((x) => [x.row, x.message]), [[5, 'Proposed is empty'], [6, 'the row\'s Node or Field isn\'t one this workflow wrote']]);
  const cfg = cfgOf(picked.phpArgs);
  assert.deepEqual(cfg.items, [{ row: 2, nid: 1, lang: 'en', field: 'summary', current: '', proposed: 'Edited by the reviewer.' }]);
  assert.equal(cfg.tagsField, 'field_tags');
});

test('results go back to the approved rows only, and a failed write fails the run', () => {
  const site = siteFor();
  const info = { url: 'https://docs.google.com/spreadsheets/d/abc/edit' };
  const grid = [HEADER, row({}), row({}), row({}), row({})];
  const picked = {
    any: true,
    invalid: [{ row: 3, nid: 0, title: '', field: 'Keywords', status: 'error', message: 'bad row' }],
    items: [{ row: 2, nid: 1, title: 'One', field: 'Summary' }, { row: 5, nid: 4, title: 'Four', field: 'Tags' }],
  };
  const applyRun = runOf({ results: [{ row: 2, status: 'applied', message: '' }, { row: 5, status: 'error', message: 'changed on the site since the draft' }] });
  const result = scripts['Sum up']({ site, info, sheet: SHEET, grid, drafting: null, checked: null, go: { ask: true }, decision: { approved: true }, picked, applyRun });
  assert.deepEqual(result.counts, { pages: 0, drafts: 0, failed: 0, more: 0, applied: 1, errors: 2 });
  assert.equal(result.write, true);
  const status = result.writes.find((w) => w.range.includes('!L'));
  assert.equal(status.range, "'Content backfill'!L2:L5");
  assert.deepEqual(status.values, [['applied'], ['error'], [null], ['error']]);
  assert.match(result.summary, /Applied 1 row, 2 rows not/);
  assert.equal(result.failedApply, false);

  const broken = scripts['Sum up']({ site, info, sheet: SHEET, grid, drafting: null, checked: null, go: { ask: true }, decision: { approved: true }, picked, applyRun: { stdout: 'PHP Fatal error' } });
  assert.equal(broken.failedApply, true);
  assert.match(broken.summary, /Couldn't write to example.com/);
});

test('a rejected or timed-out review applies nothing and says so', () => {
  const site = siteFor();
  const info = { url: 'https://docs.google.com/spreadsheets/d/abc/edit' };
  const drafting = { pages: [{}], more: 0, notes: [], scanned: 5 };
  const checked = { drafts: [{ row: 2, nid: 1, title: 'One', field: 'Summary', current: '', proposed: 'p', confidence: 0.9, page: '' }], failed: [] };
  const result = scripts['Sum up']({ site, info, sheet: SHEET, grid: [], drafting, checked, go: { ask: true }, decision: { approved: false, decidedBy: 'timeout' }, picked: null, applyRun: null });
  assert.equal(result.write, false);
  assert.match(result.summary, /1 draft for 1 page added/);
  assert.match(result.summary, /Not approved in time, so nothing was applied/);
});
