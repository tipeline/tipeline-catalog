import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHubData, listingProblems } from '../scripts/hub-data.mjs';
import { publishToHub } from '../scripts/publish-hub.mjs';
import { privateKeyFromSeed, publicKeyOf, keyIdOf, hasValidSignature, signItem } from '../scripts/signing.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-data-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('plugins/acme/index.mjs', `export default { group: 'acme', name: 'Acme', version: '1.0.0', actions: { ping() {}, pong() {} }, docs: { ping: { description: 'Pings.' } } };`);
  write('plugins/acme/image.png', Buffer.from([0x89, 0x50, 0, 0xff, 0xfe]));
  write('plugins/acme/test/a.test.mjs', 'not published');
  write('workflows/flow.yml', `version: 1.0.0
name: Flow
description: |
  First paragraph.

  ## More
tags: [one, two]
pipeline:
  variables:
    - { name: city, type: string, visibility: public, label: City, required: true }
    - { name: hidden, type: string }
    - { name: fromEnv, type: string, visibility: public, valueFromEnv: API_KEY }
    - { name: conn, type: browser, visibility: public }
    - { name: result, type: string, visibility: public, output: true }
  actions:
    - { group: acme, name: ping, source: plugin }
    - group: flow
      name: if
      params:
        statements:
          - actions:
              - { group: system, name: runApplication }
    - { group: api, name: auth, params: { authEndpoint: 'https://accounts.example.com/o', token: '{{ _env.CLIENT_ID }}', scopes: ['{{ _env.HOME }}'] } }
    - { group: file, name: write, disabled: true }
`);
  write('apps/board.yml', `version: 1.0.0
name: Board
workflows:
  list: { hub: flow }
`);
  write('listings/plugins/acme/listing.yml', `tags: [ping]
repo: https://example.com/acme
changelog:
  - { version: 1.0.0, date: 2026-11-01, notes: First release. }
screenshots:
  - { file: one.png, caption: The board }
`);
  write('listings/plugins/acme/one.png', 'png');
  return { root, write };
}

const packed = () => ({
  updatedAt: '2026-11-03T00:00:00Z',
  namespace: 'tipeline',
  items: [
    { type: 'plugin', identifier: 'acme', name: 'Acme', description: 'Short.', version: '1.0.0', updatedAt: 'T1', file: 'plugins/acme.zip', checksum: 'sha256:a', group: 'acme' },
    { type: 'task', identifier: 'flow', name: 'Flow', description: 'First paragraph.', version: '1.0.0', updatedAt: 'T1', file: 'workflows/flow.yml', checksum: 'sha256:b' },
    { type: 'app', identifier: 'board', name: 'Board', version: '1.0.0', updatedAt: 'T1', file: 'apps/board.yml', checksum: 'sha256:c' },
  ],
});

test('a workflow lists public inputs and outputs, what it needs and what it can do', async () => {
  const { root } = fixture();
  const flow = (await buildHubData(packed(), root)).find((r) => r.identifier === 'flow');
  assert.deepEqual(flow.inputs.map((v) => v.name), ['city']);
  assert.deepEqual(flow.outputs.map((v) => v.name), ['result']);
  assert.deepEqual(flow.requires, [{ group: 'acme', identifier: 'acme' }]);
  assert.deepEqual(flow.capabilities.map((c) => c.key), ['programs', 'addon', 'network.send']);
  assert.equal(flow.capabilities.find((c) => c.key === 'programs').review, true);
  assert.deepEqual(flow.credentials, [
    { type: 'oauth2', label: 'accounts.example.com' },
    { type: 'env', label: 'CLIENT_ID' },
    { type: 'env', label: 'API_KEY' },
  ]);
  assert.match(flow.description, /## More/);
  assert.equal(flow.summary, 'First paragraph.');
  assert.deepEqual(flow.tags, ['one', 'two']);
});

test('a plugin lists its actions and only the files its zip has, binaries without text', async () => {
  const { root } = fixture();
  const acme = (await buildHubData(packed(), root)).find((r) => r.identifier === 'acme');
  assert.deepEqual(acme.actions, [{ name: 'ping', description: 'Pings.' }, { name: 'pong', description: '' }]);
  assert.deepEqual(acme.source.map((f) => f.name), ['index.mjs', 'image.png']);
  assert.equal(acme.source.find((f) => f.name === 'image.png').text, null);
  assert.deepEqual(acme.capabilities.map((c) => c.key), ['addon']);
  assert.equal(acme.changelog[0].date, '2026-11-01');
  assert.equal(acme.repo, 'https://example.com/acme');
});

test('an app takes on what its hub workflows do and need', async () => {
  const { root } = fixture();
  const board = (await buildHubData(packed(), root)).find((r) => r.identifier === 'board');
  assert.deepEqual(board.uses, ['flow']);
  assert.deepEqual(board.capabilities.map((c) => c.key), ['programs', 'addon', 'network.send']);
  assert.deepEqual(board.requires, [{ group: 'acme', identifier: 'acme' }]);
  assert.ok(board.credentials.some((c) => c.label === 'accounts.example.com'));
});

test('listing problems name bad fields, changelog entries and missing screenshots', () => {
  const { root, write } = fixture();
  assert.deepEqual(listingProblems('plugin', 'acme', root), []);
  write('listings/workflows/flow/listing.yml', `oops: 1
changelog:
  - { version: latest }
screenshots:
  - { file: gone.png }
`);
  const problems = listingProblems('task', 'flow', root);
  assert.equal(problems.length, 4);
  assert.match(problems.join('\n'), /unknown field "oops"/);
  assert.match(problems.join('\n'), /gone\.png/);
});

test('a guide gets its title from the heading and image links to where publish:hub puts them', async () => {
  const { root, write } = fixture();
  write('listings/plugins/acme/guide.md', `# Set up Acme

Turn on the API.

![The settings page](settings.png "Settings")
![Logo](https://example.com/logo.png)
`);
  write('listings/plugins/acme/settings.png', 'png');
  const acme = (await buildHubData(packed(), root)).find((r) => r.identifier === 'acme');
  assert.equal(acme.guide.title, 'Set up Acme');
  assert.match(acme.guide.markdown, /^Turn on the API\./);
  assert.match(acme.guide.markdown, /!\[The settings page\]\(\/images\/screenshots\/plugin-acme\/settings\.png "Settings"\)/);
  assert.deepEqual(acme.guide.images, [{ file: 'settings.png', src: 'images/screenshots/plugin-acme/settings.png' }]);
  assert.equal((await buildHubData(packed(), root)).find((r) => r.identifier === 'flow').guide, null);

  const problems = listingProblems('plugin', 'acme', root);
  assert.deepEqual(problems, ['guide.md: image https://example.com/logo.png must be a file in the listing folder, not a link']);
});

test('a guide works without listing.yml and reports missing or nested images', () => {
  const { root, write } = fixture();
  write('listings/workflows/flow/guide.md', 'No heading.\n\n![a](gone.png)\n![b](shots/b.png)\n');
  const problems = listingProblems('task', 'flow', root);
  assert.deepEqual(problems, [
    'guide.md: image file not found: gone.png',
    'guide.md: image shots/b.png must sit next to guide.md (no folders)',
  ]);
});

test('publishing copies guide images next to the screenshots', async () => {
  const { root, dist, hubDir } = publishFixture();
  fs.writeFileSync(path.join(root, 'listings/plugins/acme/guide.md'), '# Setup\n\n![Step](step.png)\n');
  fs.writeFileSync(path.join(root, 'listings/plugins/acme/step.png'), 'png');
  await publishToHub({ catalog: packed(), records: await buildHubData(packed(), root), dist, hubDir, root });
  assert.ok(fs.existsSync(path.join(hubDir, 'public/images/screenshots/plugin-acme/step.png')));
  const page = JSON.parse(fs.readFileSync(path.join(hubDir, 'generated/items/plugin-acme.json'), 'utf8'));
  assert.equal(page.guide.title, 'Setup');
});

function publishFixture() {
  const { root } = fixture();
  const dist = path.join(root, 'dist');
  const hubDir = path.join(root, 'hub');
  for (const file of ['plugins/acme.zip', 'workflows/flow.yml', 'apps/board.yml']) {
    fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
    fs.writeFileSync(path.join(dist, file), `new ${file}`);
  }
  return { root, dist, hubDir };
}

test('publishing adds items, then only a version bump replaces a file', async () => {
  const { root, dist, hubDir } = publishFixture();
  const run = async (catalog, opts = {}) => publishToHub({ catalog, records: await buildHubData(catalog, root), dist, hubDir, root, ...opts });

  const first = await run(packed());
  assert.equal(first.added.length, 3);
  assert.equal(first.noNotes.length, 2); // acme has notes; flow and board don't
  const shot = path.join(hubDir, 'public/images/screenshots/plugin-acme/one.png');
  assert.ok(fs.existsSync(shot));
  const hubFile = path.join(hubDir, 'public/hub.json');
  const firstHub = JSON.parse(fs.readFileSync(hubFile, 'utf8'));

  const same = await run({ ...packed(), updatedAt: 'later' });
  assert.equal(same.refreshed.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(hubFile, 'utf8')).updatedAt, firstHub.updatedAt);

  const changed = packed();
  changed.items[1].checksum = 'sha256:different';
  fs.writeFileSync(path.join(dist, 'workflows/flow.yml'), 'edited without a bump');
  const notBumped = await run(changed);
  assert.deepEqual(notBumped.notBumped, ['task flow 1.0.0']);
  assert.equal(fs.readFileSync(path.join(hubDir, 'public/workflows/flow.yml'), 'utf8'), 'new workflows/flow.yml');

  const bumped = packed();
  bumped.updatedAt = '2026-12-01T00:00:00Z';
  bumped.items[1] = { ...bumped.items[1], version: '1.1.0', checksum: 'sha256:different', updatedAt: 'T0' };
  const updated = await run(bumped);
  assert.deepEqual(updated.updated, ['task flow 1.0.0 → 1.1.0']);
  assert.equal(fs.readFileSync(path.join(hubDir, 'public/workflows/flow.yml'), 'utf8'), 'edited without a bump');
  const page = JSON.parse(fs.readFileSync(path.join(hubDir, 'generated/items/task-flow.json'), 'utf8'));
  assert.equal(page.version, '1.1.0');
  // A bump is stamped with the publish, not the (possibly older) packed stamp.
  assert.equal(page.updatedAt, '2026-12-01T00:00:00Z');
});

test('publishing never moves an item to an older version', async () => {
  const { root, dist, hubDir } = publishFixture();
  const run = async (catalog) => publishToHub({ catalog, records: await buildHubData(catalog, root), dist, hubDir, root });
  const newer = packed();
  newer.items[1].version = '2.0.0';
  await run(newer);
  const hubFile = path.join(hubDir, 'public/hub.json');
  const hub = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  hub.items.push({ type: 'task', identifier: 'gone', version: '1.0.0', checksum: 'sha256:z' });
  fs.writeFileSync(hubFile, JSON.stringify(hub));

  const report = await run(packed());
  assert.deepEqual(report.older, ['task flow 1.0.0 (the hub has 2.0.0)']);
  const after = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  assert.equal(after.items.find((i) => i.identifier === 'flow').version, '2.0.0');
});

test('a full publish removes items no longer here; publishing some items leaves them', async () => {
  const { root, dist, hubDir } = publishFixture();
  const run = async (opts = {}) => publishToHub({ catalog: packed(), records: await buildHubData(packed(), root), dist, hubDir, root, ...opts });
  await run();
  const hubFile = path.join(hubDir, 'public/hub.json');
  const hub = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  hub.items.push({ type: 'task', identifier: 'gone', version: '1.0.0', checksum: 'sha256:z', file: 'workflows/gone.yml', image: 'images/gone.png' });
  fs.writeFileSync(hubFile, JSON.stringify(hub));
  const files = ['public/workflows/gone.yml', 'public/images/gone.png', 'public/images/screenshots/task-gone/one.png', 'generated/items/task-gone.json'].map((f) => path.join(hubDir, f));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
  }
  const inHub = () => JSON.parse(fs.readFileSync(hubFile, 'utf8')).items.some((i) => i.identifier === 'gone');

  assert.deepEqual((await run({ only: ['flow'] })).onlyOnHub, ['task gone 1.0.0']);
  assert.ok(inHub() && files.every((f) => fs.existsSync(f)));

  assert.deepEqual((await run({ dryRun: true })).removed, ['task gone 1.0.0']);
  assert.ok(inHub() && files.every((f) => fs.existsSync(f)));

  assert.deepEqual((await run()).removed, ['task gone 1.0.0']);
  assert.ok(!inHub() && !files.some((f) => fs.existsSync(f)));
});

test('an item whose file path changed loses the old file', async () => {
  const { root, dist, hubDir } = publishFixture();
  const run = async () => publishToHub({ catalog: packed(), records: await buildHubData(packed(), root), dist, hubDir, root });
  await run();
  const hubFile = path.join(hubDir, 'public/hub.json');
  const hub = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  hub.items.find((i) => i.identifier === 'flow').file = 'tasks/flow.yml';
  fs.writeFileSync(hubFile, JSON.stringify(hub));
  const old = path.join(hubDir, 'public/tasks/flow.yml');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'x');

  await run();
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(path.join(hubDir, 'public/workflows/flow.yml')));
  assert.equal(JSON.parse(fs.readFileSync(hubFile, 'utf8')).items.find((i) => i.identifier === 'flow').file, 'workflows/flow.yml');
});

test('the published hub.json declares the tipeline plugin namespace', async () => {
  const { root, dist, hubDir } = publishFixture();
  await publishToHub({ catalog: packed(), records: await buildHubData(packed(), root), dist, hubDir, root });
  assert.equal(JSON.parse(fs.readFileSync(path.join(hubDir, 'public/hub.json'), 'utf8')).namespace, 'tipeline');
});

test('a dry run writes nothing', async () => {
  const { root, dist, hubDir } = publishFixture();
  const report = publishToHub({ catalog: packed(), records: await buildHubData(packed(), root), dist, hubDir, root, dryRun: true });
  assert.equal(report.added.length, 3);
  assert.equal(fs.existsSync(hubDir), false);
});

test('publishing signs what this checkout built, keeps valid signatures and reports the rest', async () => {
  const { root, dist, hubDir } = publishFixture();
  const privateKey = privateKeyFromSeed(Buffer.alloc(32, 7));
  const keys = { [keyIdOf(publicKeyOf(privateKey))]: publicKeyOf(privateKey) };
  const hubFile = path.join(hubDir, 'public/hub.json');
  const read = () => JSON.parse(fs.readFileSync(hubFile, 'utf8')).items;
  const run = async (catalog, opts = {}) =>
    publishToHub({ catalog, records: await buildHubData(catalog, root), dist, hubDir, root, privateKey, keys, ...opts });

  const first = await run(packed());
  assert.equal(first.signed.length, 3);
  assert.deepEqual(first.unsigned, []);
  assert.ok(read().every((item) => hasValidSignature(item, keys)));

  // Same version, different bytes: the hub keeps its signed file.
  const changed = packed();
  changed.items[1].checksum = 'sha256:different';
  const kept = await run(changed);
  assert.deepEqual(kept.unsigned, []);
  assert.ok(hasValidSignature(read().find((i) => i.identifier === 'flow'), keys));

  // Something slipped into the hub, unsigned or with a bad signature, never gets signed.
  const items = read();
  items.push({ type: 'task', identifier: 'sneaky', version: '1.0.0', checksum: 'sha256:z', file: 'workflows/sneaky.yml' });
  const flow = items.find((i) => i.identifier === 'flow');
  flow.checksum = 'sha256:swapped';
  fs.writeFileSync(hubFile, JSON.stringify({ items }));
  const report = await run(packed(), { only: ['acme'] });
  assert.deepEqual(report.unsigned.sort(), ['task flow 1.0.0', 'task sneaky 1.0.0']);
  assert.equal(read().find((i) => i.identifier === 'sneaky').signature, undefined);

  // A dry run signs nothing and needs no key, but says what it would sign.
  const before = fs.readFileSync(hubFile, 'utf8');
  const dry = await run(packed(), { dryRun: true, privateKey: null });
  assert.deepEqual(dry.signed.sort(), ['app board 1.0.0', 'plugin acme 1.0.0']);
  assert.equal(fs.readFileSync(hubFile, 'utf8'), before);
});

test('a signature from one item is not valid on another', () => {
  const privateKey = privateKeyFromSeed(Buffer.alloc(32, 7));
  const keys = { [keyIdOf(publicKeyOf(privateKey))]: publicKeyOf(privateKey) };
  const a = { type: 'plugin', identifier: 'a', version: '1.0.0', checksum: 'sha256:aa' };
  assert.equal(hasValidSignature({ ...a, identifier: 'b', signature: signItem(privateKey, a) }, keys), false);
});
