// Runs the script steps of workflows/drupal-ai-draft-content.yml the way Core
// would, with made-up Drush output, model replies and sheet rows. The PHP
// blocks themselves run against a real site; here only their settings and
// output are checked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = yaml.load(fs.readFileSync(path.join(root, 'workflows/drupal-ai-draft-content.yml'), 'utf8'));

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
  topic: 'Best time to visit Monteverde',
  keywords: 'monteverde weather, dry season',
  notes: 'Dry season is December to April.',
  spreadsheet: '',
  tab: 'Topics',
  contentType: 'article',
  fields: 'summary, Meta description, meta title, tags',
  tagsField: 'field_tags',
  words: 800,
  guidance: '',
  language: '',
  author: '',
  textField: 'body',
  textFormat: '',
  maxTopics: 3,
  save: true,
  aiProvider: 'anthropic',
  aiModel: '',
  siteUrl: 'https://example.com/',
  sshHost: 'example.com:2222',
  sshUser: 'deploy',
  sshKeyPath: '~/.ssh/id_ed25519',
  projectDir: '/var/www/site',
};
const siteFor = (over = {}, hasApiKey = 'yes', keyKind = '') =>
  scripts['Work out what to write']({ input: { ...INPUT, ...over }, env: { home: '/home/me' }, hasApiKey, keyKind });
const SHEET = { title: 'Topics', exists: true, range: "'Topics'" };
const INFO = { id: 'sheet1', url: 'https://docs.google.com/spreadsheets/d/sheet1/edit' };
// The settings the PHP gets, read back from its first line.
const cfgOf = (phpArgs) => {
  const m = phpArgs[0].match(/^\$cfg = json_decode\('(.*)', TRUE\);\n/);
  return JSON.parse(m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\'));
};
const runOf = (out) => ({ stdout: `Some warning\nTIPELINE_JSON=${JSON.stringify(out)}\n` });

// What the site check prints: articles with everything, pages without Metatag or tags.
const SITE_INFO = {
  siteName: 'Example',
  lang: { id: 'en', name: 'English' },
  author: { uid: 1, name: 'admin' },
  format: 'basic_html',
  types: { article: 'Article', page: 'Basic page', event: 'Event' },
  bundles: { article: 'article', 'Basic page': 'page', event: 'event', recipe: null },
  info: {
    article: { label: 'Article', problem: '', summary: true, metatag: 'field_meta_tags', tags: { vocabs: ['tags'], max: 3 }, titleSuffix: ' | Example', state: '' },
    page: { label: 'Basic page', problem: '', summary: true, metatag: '', tags: null, titleSuffix: '', state: 'draft' },
    event: { label: 'Event', problem: 'the content type Event has no formatted long text field "body" ("Text field")', summary: false, metatag: '', tags: null, titleSuffix: '', state: '' },
  },
  terms: { tags: ['Cloud forest', 'Hiking', 'Weather'] },
  notes: ['No Metatag field, so no meta titles or descriptions: Basic page.'],
};

const PLAN = {
  title: 'When to visit Monteverde',
  intro: ['why timing matters'],
  sections: [
    { heading: 'Dry season', points: ['December to April'] },
    { heading: 'Green season', points: ['rain in the afternoons'] },
    { heading: 'What to pack', points: ['layers'] },
  ],
  summary: '"Monteverde has a dry season from December to April and a green season the rest of the year; here is how to pick the right months for your trip."',
  metaTitle: 'When to visit Monteverde | Example',
  metaDescription: 'Meta description: When to visit Monteverde: the dry season runs December to April, the green season brings afternoon rain and fewer visitors.',
  tags: ['weather', 'Hiking', 'Volcanoes'],
  confidence: 0.8,
};

test('works out the site, the topic and the model', () => {
  const site = siteFor();
  assert.equal(site.url, 'https://example.com');
  assert.equal(site.host, 'example.com');
  assert.equal(site.sshPort, 2222);
  assert.equal(site.sshKeyPath, '/home/me/.ssh/id_ed25519');
  assert.deepEqual(site.fields, ['summary', 'metaDescription', 'metaTitle', 'tags']);
  assert.equal(site.useSheet, false);
  assert.equal(site.save, true);
  assert.equal(site.model, 'claude-sonnet-5-5');
  assert.equal(siteFor({ aiProvider: 'OpenAI' }).model, 'gpt-4o');
  assert.equal(siteFor({ topic: '', spreadsheet: 'abc' }).useSheet, true);
  assert.equal(siteFor({ save: 'false' }).save, false);
  assert.deepEqual(siteFor({ fields: '' }).fields, []);
});

test('refuses inputs it cannot use, saying what to do', () => {
  assert.throws(() => siteFor({ topic: '', spreadsheet: '' }), /Type a "Topic", or give a "Topics sheet"/);
  assert.throws(() => siteFor({ fields: 'summary, intro' }), /"Also write" has "intro"/);
  assert.throws(() => siteFor({ tagsField: '' }), /Tags need "Tags field"/);
  assert.throws(() => siteFor({ words: 5000 }), /between 300 and 3000/);
  assert.throws(() => siteFor({ maxTopics: 50 }), /between 1 and 20/);
  assert.throws(() => siteFor({ textFormat: 'Basic HTML' }), /"Text format" is a machine name/);
  assert.throws(() => siteFor({ contentType: '' }), /Say which "Content type"/);
  assert.throws(() => siteFor({}, ''), /Set "AI API key": the API key for anthropic/);
});

test('a typed-in topic is the only one, with the site check settings', () => {
  const site = siteFor();
  const queue = scripts['Pick the topics']({ site, grid: [], sheet: {} });
  assert.equal(queue.any, true);
  assert.deepEqual(queue.topics, [{ key: 't1', row: 0, topic: INPUT.topic, keywords: INPUT.keywords, notes: INPUT.notes, bundle: 'article' }]);
  assert.equal(queue.headerWrite, null);
  const cfg = cfgOf(queue.phpArgs);
  assert.deepEqual(cfg.bundles, ['article']);
  assert.equal(cfg.textField, 'body');
  assert.ok(queue.phpArgs[0].includes('TIPELINE_JSON='));
});

test('sheet rows to write: a topic, no Status (or ready), this site or none, up to the cap', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1', maxTopics: 2 });
  const grid = [
    ['Topic', 'Keywords', 'Content type', 'Site', 'Status'],
    ['Monteverde weather', 'rain', '', '', ''],
    ['', 'no topic', '', '', ''],
    ['Done already', '', '', '', 'drafted'],
    ['Other site', '', '', 'other.org', ''],
    ['Arenal hikes', '', 'Basic page', 'https://Example.com/', 'Ready'],
    ['Third', '', '', '', ''],
  ];
  const queue = scripts['Pick the topics']({ site, grid, sheet: SHEET });
  assert.deepEqual(queue.topics.map((t) => [t.key, t.row, t.topic, t.bundle]), [
    ['r2', 2, 'Monteverde weather', 'article'],
    ['r6', 6, 'Arenal hikes', 'Basic page'],
  ]);
  assert.equal(queue.more, 1);
  assert.deepEqual(cfgOf(queue.phpArgs).bundles, ['article', 'Basic page']);
  // The columns it fills in go after the last one.
  assert.deepEqual(queue.headerWrite, { range: "'Topics'!F1:K1", values: [['Title', 'Page', 'Edit', 'Words', 'Message', 'Updated']] });
  assert.equal(queue.cols.Status, 4);
  assert.equal(queue.cols.Updated, 10);
});

test('"Save to the site" off adds no columns to a filled tab, since no row is written', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1', save: false });
  const queue = scripts['Pick the topics']({ site, grid: [['Topic', 'Keywords'], ['Monteverde weather', 'rain']], sheet: SHEET });
  assert.equal(queue.topics.length, 1);
  assert.equal(queue.headerWrite, null);
});

test('an empty tab gets every column and nothing is written; no Topic column is refused', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1' });
  const queue = scripts['Pick the topics']({ site, grid: [], sheet: SHEET });
  assert.equal(queue.any, false);
  assert.equal(queue.emptyTab, true);
  assert.equal(queue.headerWrite.range, "'Topics'!A1:L1");
  assert.equal(queue.headerWrite.values[0][0], 'Topic');
  assert.throws(() => scripts['Pick the topics']({ site, grid: [['Subject', 'Keywords']], sheet: SHEET }), /has no "Topic" column/);
});

test('notes with quotes and backslashes reach the PHP settings intact', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1' });
  const grid = [['Topic', 'Content type'], ["Editor's pick", 'back\\slash']];
  assert.deepEqual(cfgOf(scripts['Pick the topics']({ site, grid, sheet: SHEET }).phpArgs).bundles, ['back\\slash']);
});

const queueFor = (site, topics) => ({ topics, any: true, cols: {}, more: 0, emptyTab: false });

test('plans: one request per topic, extra fields only where the content type has them', () => {
  const site = siteFor();
  const queue = queueFor(site, [
    { key: 'r2', row: 2, topic: 'Monteverde', keywords: 'weather', notes: '', bundle: 'article' },
    { key: 'r3', row: 3, topic: 'Arenal', keywords: '', notes: '', bundle: 'Basic page' },
    { key: 'r4', row: 4, topic: 'Recipes', keywords: '', notes: '', bundle: 'recipe' },
    { key: 'r5', row: 5, topic: 'Concert', keywords: '', notes: '', bundle: 'event' },
  ]);
  const planning = scripts['Plan the pages']({ run: runOf(SITE_INFO), site, queue });
  assert.equal(planning.jobs.length, 2);
  const [article, page] = planning.pages;
  assert.deepEqual(article.extra, ['summary', 'metaDescription', 'metaTitle', 'tags']);
  assert.deepEqual(page.extra, ['summary']);
  assert.equal(page.state, 'draft');
  const request = JSON.parse(planning.jobs[0].prompt.replace(/^[^{]*/, ''));
  assert.match(planning.system, /no two sections \(or the intro and a section\) cover the same thing/);
  assert.equal(request.titleRoom, 60 - ' | Example'.length);
  assert.deepEqual(request.allowedTags, ['Cloud forest', 'Hiking', 'Weather']);
  assert.match(request.length, /about 800 words: a short introduction and 4 sections/);
  assert.match(planning.system, /Write in English/);
  assert.deepEqual(planning.failed.map((f) => [f.row, f.why.slice(0, 40)]), [
    [4, 'the site has no content type "recipe". C'],
    [5, 'the content type Event has no formatted '],
  ]);
});

test('a failed site check ends the run with the reason', () => {
  const site = siteFor();
  const queue = queueFor(site, [{ key: 't1', row: 0, topic: 'x', bundle: 'article' }]);
  assert.throws(() => scripts['Plan the pages']({ run: {}, site, queue }), /Couldn't read example.com/);
  assert.throws(
    () => scripts['Plan the pages']({ run: runOf({ error: 'RuntimeException: the site has no user named or with the email "bob" ("Author")' }), site, queue }),
    /Checking example.com failed: the site has no user named or with the email "bob"/
  );
});

const planned = (site) => {
  const queue = queueFor(site, [
    { key: 'r2', row: 2, topic: 'Monteverde', keywords: 'weather', notes: '', bundle: 'article' },
    { key: 'r3', row: 3, topic: 'Arenal', keywords: '', notes: '', bundle: 'Basic page' },
  ]);
  return { queue, planning: scripts['Plan the pages']({ run: runOf(SITE_INFO), site, queue }) };
};

test('sections: the introduction first, then one request per section with its text', () => {
  const site = siteFor();
  const { planning } = planned(site);
  const outlines = [
    { key: 'r2', reply: 'Here is the plan:\n```json\n' + JSON.stringify(PLAN) + '\n```' },
    { key: 'r3', reply: 'Sorry, I can\'t.' },
  ];
  const writing = scripts['Plan the sections']({ planning, outlines, site });
  assert.equal(writing.pages.length, 1);
  assert.equal(writing.pages[0].title, 'When to visit Monteverde');
  // Round one: only the introduction.
  assert.deepEqual(writing.jobs.map((j) => [j.key, j.part]), [['r2', 0]]);
  assert.equal(JSON.parse(writing.jobs[0].prompt.replace(/^[^{]*/, '')).dontRepeat, 'the details of the sections');
  assert.deepEqual(writing.waiting.map((j) => j.part), [1, 2, 3]);
  // Round two: each section gets the introduction as written, as text.
  const parts = [{ key: 'r2', part: 0, reply: '<p>Monteverde is a <strong>cloud forest</strong> town.</p>\n<p>It rains a lot.</p>' }];
  const { jobs } = scripts['Give the sections the introduction']({ writing, parts });
  assert.deepEqual(jobs.map((j) => [j.key, j.part]), [['r2', 1], ['r2', 2], ['r2', 3]]);
  const last = JSON.parse(jobs[2].prompt.replace(/^[^{]*/, ''));
  assert.equal(last.introduction, 'Monteverde is a cloud forest town. It rains a lot.');
  assert.match(last.write, /section 3 of 3: "What to pack" \(the last section\)/);
  assert.deepEqual(last.plan.sections, ['Dry season', 'Green season', 'What to pack']);
  assert.equal(last.dontRepeat, 'what the introduction and the other sections cover');
  assert.ok(jobs[2].maxTokens > 0);
  // A failed introduction leaves the sections with the plan only.
  const without = scripts['Give the sections the introduction']({ writing, parts: [{ key: 'r2', part: 0, reply: '' }] });
  assert.equal(JSON.parse(without.jobs[0].prompt.replace(/^[^{]*/, '')).introduction, undefined);
  assert.equal(writing.failed.length, 1);
  assert.match(writing.failed[0].why, /the plan wasn't the JSON asked for/);
  // The rules that came out of the first real runs.
  assert.match(writing.system, /\[FACT NEEDED: what is needed\] in place of a fact only when you don't know it, or when it may have changed/);
  assert.match(writing.system, /no notes to the editor/);
  assert.match(writing.system, /never build a sentence around a marker/);
  assert.match(writing.system, /Never write about the page itself or its readers/);
  assert.match(writing.system, /A section gets the introduction's text: never repeat what it says/);
  assert.match(planning.system, /The first section is never a general overview/);
});

const assembleFor = (site, partReplies, reviews = [], plan = PLAN) => {
  const { queue, planning } = planned(site);
  const writing = scripts['Plan the sections']({ planning, outlines: [{ key: 'r2', reply: JSON.stringify(plan) }, { key: 'r3', reply: '' }], site });
  const assembled = scripts['Put the pages together']({ writing, partReplies, planning, site });
  const ready = scripts['Add the checks']({ assembled, reviews, planning, site });
  return { queue, planning, writing, assembled, ready };
};

test('pages are put together as clean HTML, with the extra fields held to their rules', () => {
  const site = siteFor();
  const { assembled, ready } = assembleFor(site, [
    { key: 'r2', part: 0, reply: '<p class="lead">Monteverde is <b>cloudy</b> often.</p><script>alert(1)</script>' },
    { key: 'r2', part: 1, reply: '```html\n<h2>Dry season</h2><p>From December to April. <a href="https://x.test">Book</a> now.</p><img src="x.png">\n```' },
    { key: 'r2', part: 2, reply: 'Rain falls in the **afternoons**.\n\n- Bring a jacket\n- Start early\n\n## Crowds\n\nFewer visitors, entry costs [FACT NEEDED: park entry fee].' },
    { key: 'r2', part: 3, reply: '' },
  ]);
  assert.equal(assembled.pages.length, 1);
  const p = assembled.pages[0];
  assert.equal(p.body, [
    '<p>Monteverde is <strong>cloudy</strong> often.</p>',
    '<h2>Dry season</h2>',
    '<p>From December to April. Book now.</p>',
    '<h2>Green season</h2>',
    '<p>Rain falls in the <strong>afternoons</strong>.</p>',
    '<ul>',
    '<li>Bring a jacket</li>',
    '<li>Start early</li>',
    '</ul>',
    '<h3>Crowds</h3>',
    '<p>Fewer visitors, entry costs [FACT NEEDED: park entry fee].</p>',
    '<h2>What to pack</h2>',
    '<p>[SECTION NOT WRITTEN: the model\'s request failed. Write it, or run the topic again.]</p>',
  ].join('\n'));
  // Blank lines from the model don't survive.
  assert.ok(!p.body.includes('\n\n'));
  assert.equal(p.factsNeeded, 1);
  assert.match(p.message, /^1 \[FACT NEEDED\] to fill in; "What to pack" wasn't written/);
  assert.match(p.message, /left out tags the vocabulary doesn't have: Volcanoes/);
  assert.deepEqual(p.tags, ['Weather', 'Hiking']);
  assert.equal(p.metaTitle, 'When to visit Monteverde | Example');
  assert.ok(p.metaDescription.startsWith('When to visit Monteverde: the dry season'));
  assert.ok(p.metaDescription.length <= 160);
  assert.ok(!p.summary.startsWith('"'));
  // The fact check is off here: no requests, and the page goes on to be saved as it is.
  assert.deepEqual(assembled.reviewJobs, []);
  const saved = ready.pages[0];
  assert.deepEqual(saved.checks, []);
  const cfg = cfgOf(saved.phpArgs);
  assert.equal(cfg.page.bundle, 'article');
  assert.equal(cfg.page.title, 'When to visit Monteverde');
  assert.equal(cfg.uid, 1);
  assert.equal(cfg.format, 'basic_html');
  assert.equal(cfg.page.body, p.body);
  assert.equal(cfg.page.checks, '');
  assert.ok(saved.phpArgs[0].includes('setUnpublished'));
  // The topic whose plan failed is carried on as failed.
  assert.equal(assembled.failed.length, 1);
  assert.equal(assembled.failed[0].row, 3);
});

test('a page with no part written is failed, not saved', () => {
  const { assembled } = assembleFor(siteFor(), []);
  assert.equal(assembled.any, false);
  assert.match(assembled.failed.find((f) => f.row === 2).why, /no part was written/);
});

const written = [
  { key: 'r2', part: 0, reply: '<p>Intro text here.</p>' },
  { key: 'r2', part: 1, reply: '<p>Dry season text.</p>' },
  { key: 'r2', part: 2, reply: '<p>Green season text.</p>' },
  { key: 'r2', part: 3, reply: '<p>Packing text.</p>' },
];

test('the sum-up reports saved drafts and errors, and writes them back to their rows', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1' });
  const { queue, planning, writing, ready } = assembleFor(site, written);
  queue.cols = { Topic: 0, Status: 4, Title: 5, Page: 6, Edit: 7, Words: 8, Message: 9, Updated: 10 };
  const created = [{ key: 'r2', stdout: runOf({ nid: 42, page: 'https://example.com/node/42', edit: 'https://example.com/node/42/edit', notes: [] }).stdout }];
  const result = scripts['Sum up']({ site, info: INFO, sheet: SHEET, queue, planning, writing, ready, created });
  assert.deepEqual(result.pages.map((p) => [p.row, p.status, p.nid]), [[2, 'drafted', 42], [3, 'error', null]]);
  assert.equal(result.counts.saved, 1);
  assert.equal(result.counts.failed, 1);
  assert.equal(result.failedSave, false);
  assert.match(result.summary, /1 draft page saved unpublished\*\* from 2 topics/);
  assert.match(result.summary, /\[When to visit Monteverde\]\(https:\/\/example.com\/node\/42\/edit\)/);
  const status = result.writes.find((w) => w.range.startsWith("'Topics'!E"));
  assert.deepEqual(status, { range: "'Topics'!E2:E3", values: [['drafted'], ['error']] });
  assert.equal(result.writes.length, 7);
});

test('nothing saved fails the run; "Save to the site" off writes nothing back', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1' });
  const { queue, planning, writing, ready } = assembleFor(site, written);
  queue.cols = { Topic: 0, Status: 1 };
  const failed = scripts['Sum up']({ site, info: INFO, sheet: SHEET, queue, planning, writing, ready, created: [{ key: 'r2', stdout: runOf({ error: 'Drupal\\Core\\Entity\\EntityStorageException: SQL error' }).stdout }] });
  assert.equal(failed.failedSave, true);
  assert.match(failed.pages[0].message, /Drupal didn't save it: SQL error/);

  const dry = siteFor({ topic: '', spreadsheet: 'sheet1', save: false });
  const preview = scripts['Sum up']({ site: dry, info: INFO, sheet: SHEET, queue, planning, writing, ready, created: [] });
  assert.equal(preview.pages[0].status, 'written');
  assert.ok(preview.pages[0].body.includes('<h2>Dry season</h2>'));
  assert.deepEqual(preview.writes, []);
  assert.equal(preview.failedSave, false);
  assert.match(preview.summary, /1 page written, not saved/);
});

test('an empty tab says to fill it in', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1' });
  const queue = scripts['Pick the topics']({ site, grid: [], sheet: SHEET });
  const result = scripts['Sum up']({ site, info: INFO, sheet: SHEET, queue, planning: {}, writing: {}, ready: {}, created: [] });
  assert.match(result.summary, /was empty, so it got its columns/);
  assert.deepEqual(result.pages, []);
});

test('a key for another service is refused before any request', () => {
  assert.throws(() => siteFor({}, 'yes', 'other'), /isn't an Anthropic key .* deepseek or openai/);
  assert.throws(() => siteFor({ aiProvider: 'deepseek' }, 'yes', 'anthropic'), /is an Anthropic key \(sk-ant-…\), not a DeepSeek one/);
  assert.equal(siteFor({ aiProvider: 'deepseek' }, 'yes', 'other').model, 'deepseek-chat');
  assert.equal(siteFor({}, 'yes', 'anthropic').provider, 'anthropic');
  // Keys of another shape (a proxy, a vault) aren't judged.
  assert.equal(siteFor({}, 'yes', '').provider, 'anthropic');
});

test('no reply to any plan request stops the run with the likely causes', () => {
  const site = siteFor({ aiProvider: 'deepseek' }, 'yes', 'other');
  const { planning } = planned(site);
  assert.throws(
    () => scripts['Plan the sections']({ planning, outlines: [{ key: 'r2', reply: '' }, { key: 'r3', reply: '' }], site }),
    /deepseek \(model deepseek-chat\) didn't answer any request\. Check that "AI provider"/
  );
});

test('"Check the facts": one request per page, its claims in the message, the output and the revision log', () => {
  const site = siteFor({ topic: '', spreadsheet: 'sheet1', review: true });
  const reviewReply = 'Sure:\n```json\n' + JSON.stringify({ checks: [
    { quote: 'leading scorer in the Champions League', why: 'Cristiano Ronaldo holds that record' },
    { quote: 'twice from the spot', why: 'contradicts the Argentina section: one penalty, one in extra time' },
    { quote: '', why: '' },
  ] }) + '\n```';
  const { queue, planning, writing, assembled, ready } = assembleFor(site, written, [{ key: 'r2', reply: reviewReply }]);
  assert.equal(assembled.reviewJobs.length, 1);
  assert.match(assembled.reviewJobs[0].prompt, /^Check this page\.\n\nTitle: When to visit Monteverde\n\nIntro text here\.\n\n## Dry season\n/);
  assert.match(assembled.reviewSystem, /contradict another part of the page/);
  const p = ready.pages[0];
  assert.equal(p.checks.length, 2);
  assert.equal(p.reviewed, true);
  assert.match(cfgOf(p.phpArgs).page.checks, /^"leading scorer in the Champions League": Cristiano Ronaldo holds that record; "twice from the spot"/);
  assert.match(p.phpArgs[0], /\. Check: /);

  queue.cols = { Topic: 0, Status: 1, Message: 2 };
  const created = [{ key: 'r2', stdout: runOf({ nid: 7, page: 'https://example.com/node/7', edit: 'https://example.com/node/7/edit', notes: [] }).stdout }];
  const result = scripts['Sum up']({ site, info: INFO, sheet: SHEET, queue, planning, writing, ready, created });
  assert.equal(result.counts.checks, 2);
  assert.equal(result.pages[0].checks.length, 2);
  assert.match(result.summary, /found 2 claims to look at first/);
  assert.match(result.summary, /\n  - Check "twice from the spot": contradicts the Argentina section/);
  const message = result.writes.find((w) => w.range.startsWith("'Topics'!C"));
  // One thing per line: the count first, the page's notes, then each claim.
  const lines = message.values[0][0].split('\n');
  assert.equal(lines[0], 'Check 2 claims (below)');
  assert.ok(!message.values[0][0].includes('; '));
  assert.deepEqual(lines.slice(-3), [
    '',
    '• "leading scorer in the Champions League" — Cristiano Ronaldo holds that record',
    lines.at(-1),
  ]);
  assert.match(lines.at(-1), /^• "twice from the spot" — contradicts the Argentina section/);
});

test('a failed fact check is said, and the page is still saved', () => {
  const site = siteFor({ review: true });
  const { ready } = assembleFor(site, written, [{ key: 'r2', reply: '' }]);
  assert.deepEqual(ready.pages[0].checks, []);
  assert.match(ready.pages[0].message, /facts not checked/);
  assert.equal(ready.any, true);
});

test('an introduction that talks about the page is flagged', () => {
  const site = siteFor();
  const parts = written.map((x) => (x.part === 0 ? { ...x, reply: '<p>Monteverde is green.</p><p>What follows traces the seasons.</p>' } : x));
  const { assembled } = assembleFor(site, parts);
  assert.match(assembled.pages[0].message, /the introduction talks about the page \("What follows"\): rewrite that sentence/);
  const { assembled: fine } = assembleFor(site, written);
  assert.doesNotMatch(fine.pages[0].message, /talks about the page/);
});

test('a long meta title is cut between words, never on "and"; summaries lose sentences about the page', () => {
  const site = siteFor();
  const plan = {
    ...PLAN,
    metaTitle: 'Arenal Volcano: Hot Springs, Hiking Trails and Visiting Tips',
    summary: 'Monteverde has a dry season from December to April and a green season with afternoon rain. This page walks through the main arguments.',
    metaDescription: 'This guide explains it. Monteverde weather by month: the dry season runs December to April, the green season brings rain and fewer visitors.',
  };
  const { assembled } = assembleFor(site, written, [], plan);
  const p = assembled.pages[0];
  assert.equal(p.metaTitle, 'Arenal Volcano: Hot Springs, Hiking Trails | Example');
  assert.match(p.message, /meta title shortened to fit with "\| Example" \(50 characters\)/);
  assert.equal(p.summary, 'Monteverde has a dry season from December to April and a green season with afternoon rain.');
  assert.ok(p.metaDescription.startsWith('Monteverde weather by month'));
});
