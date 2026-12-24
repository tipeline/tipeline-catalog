// Code that two hub workflows carry in full, because a hub workflow can't call
// another one. Each copy must stay the same as the original.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// The String.raw block `const <name> = String.raw\`...\`;` of a workflow, without its indentation.
function rawBlock(file, name) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const match = new RegExp(`^( *)const ${name} = String\\.raw\`\\n([\\s\\S]*?)\\n *\`;$`, 'm').exec(text);
  assert.ok(match, `${file} has no "const ${name} = String.raw\`…\`;" block`);
  const indent = match[1].length;
  return match[2]
    .split('\n')
    .map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length)))
    .join('\n');
}

test('drupal-check-all-sites checks links with the same PHP as drupal-broken-links', () => {
  assert.equal(
    rawBlock('workflows/drupal-check-all-sites.yml', 'CHECK_PHP'),
    rawBlock('workflows/drupal-broken-links.yml', 'CHECK_PHP'),
    'Copy the CHECK_PHP block of workflows/drupal-broken-links.yml into workflows/drupal-check-all-sites.yml ("Work out the sites").'
  );
});
