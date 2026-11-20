import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRelease, releasedCatalog, releaseProblems, releaseKey } from '../scripts/release.mjs';

const write = (content) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  if (content !== undefined) fs.writeFileSync(path.join(root, 'hub-release.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return root;
};

const items = [
  { type: 'plugin', identifier: 'acme' },
  { type: 'plugin', identifier: 'other' },
  { type: 'task', identifier: 'flow' },
  { type: 'app', identifier: 'board' },
];

test('reading the release list fills in missing sections and rejects bad shapes', () => {
  assert.deepEqual(readRelease(write({ plugins: ['acme'] })), { plugins: ['acme'], workflows: [], apps: [] });
  assert.throws(() => readRelease(write()), /hub-release.json is missing/);
  assert.throws(() => readRelease(write('{ nope')), /not valid JSON/);
  assert.throws(() => readRelease(write({ tasks: [] })), /unknown key "tasks"/);
  assert.throws(() => readRelease(write({ plugins: 'acme' })), /"plugins" must be a list/);
});

test('only released items are published', () => {
  const catalog = { updatedAt: 'T', items: items.map((i) => ({ ...i, version: '1.0.0' })) };
  const released = releasedCatalog(catalog, { plugins: ['acme'], workflows: ['flow'], apps: [] });
  assert.deepEqual(released.items.map((i) => `${i.type} ${i.identifier}`), ['plugin acme', 'task flow']);
  assert.equal(released.updatedAt, 'T');
  // A plugin and a workflow can share an identifier; the section decides.
  assert.equal(releasedCatalog(catalog, { plugins: ['flow'], workflows: [], apps: [] }).items.length, 0);
});

test('release problems: unknown and duplicate entries, and unreleased dependencies', () => {
  const needs = new Map([
    [releaseKey('task', 'flow'), { plugins: ['acme'] }],
    [releaseKey('app', 'board'), { workflows: ['flow'] }],
  ]);
  assert.deepEqual(releaseProblems({ plugins: ['acme'], workflows: ['flow'], apps: ['board'] }, items, needs), []);
  assert.deepEqual(releaseProblems({ plugins: [], workflows: [], apps: [] }, items, needs), []);
  assert.deepEqual(releaseProblems({ plugins: ['acme', 'acme', 'nope'], workflows: [], apps: [] }, items, needs), [
    'plugins: "acme" is listed twice',
    'plugins: "nope" is not in plugins/',
  ]);
  assert.deepEqual(releaseProblems({ plugins: [], workflows: ['flow'], apps: ['board'] }, items, needs), [
    'workflows: "flow" needs the acme plugin, which isn\'t released; add it to "plugins"',
  ]);
  assert.deepEqual(releaseProblems({ plugins: ['acme'], workflows: [], apps: ['board'] }, items, needs), [
    'apps: "board" uses the flow workflow, which isn\'t released; add it to "workflows"',
  ]);
});
