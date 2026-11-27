import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFeatured, featuredPositions, featuredProblems } from '../scripts/featured.mjs';

const write = (content) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'featured-'));
  if (content !== undefined) fs.writeFileSync(path.join(root, 'hub-featured.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return root;
};

test('reading the featured list: kinds become hub types, no file means none, bad shapes are refused', () => {
  assert.deepEqual(readFeatured(write(['plugins/gmail', 'workflows/flow', 'apps/board'])), [
    { type: 'plugin', identifier: 'gmail', entry: 'plugins/gmail' },
    { type: 'task', identifier: 'flow', entry: 'workflows/flow' },
    { type: 'app', identifier: 'board', entry: 'apps/board' },
  ]);
  assert.deepEqual(readFeatured(write()), []);
  assert.throws(() => readFeatured(write('{ nope')), /not valid JSON/);
  assert.throws(() => readFeatured(write({ plugins: ['gmail'] })), /must be a list/);
  assert.throws(() => readFeatured(write(['gmail'])), /isn't <kind>\/<identifier>/);
  assert.throws(() => readFeatured(write(['tasks/flow'])), /isn't <kind>\/<identifier>/);
  assert.throws(() => readFeatured(write(['plugins/a/b'])), /isn't <kind>\/<identifier>/);
});

test('positions follow the list, from 1, and a repeat keeps its first place', () => {
  const positions = featuredPositions(readFeatured(write(['plugins/gmail', 'plugins/drive', 'plugins/gmail', 'workflows/drive'])));
  assert.deepEqual([...positions], [['plugin:gmail', 1], ['plugin:drive', 2], ['task:drive', 4]]);
});

test('featured problems: unknown items and repeats', () => {
  const items = [{ type: 'plugin', identifier: 'gmail' }, { type: 'task', identifier: 'flow' }];
  const featured = readFeatured(write(['plugins/gmail', 'plugins/flow', 'workflows/flow', 'plugins/gmail']));
  assert.deepEqual(featuredProblems(featured, items), ['"plugins/flow": no item with this identifier', '"plugins/gmail" is listed twice']);
  assert.deepEqual(featuredProblems([], items), []);
});
