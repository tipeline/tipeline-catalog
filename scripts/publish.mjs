// Publishes the catalog into a local_folder hub: packs it, then merges the
// items into <hub>/hub.json and copies their files over. Items already in the
// hub that this repo doesn't have are left alone.
//
//   npm run publish:local                       → ~/Tipeline/hub
//   node scripts/publish.mjs --hub <dir> [--dry-run]
//
// Tipeline offers an update only when an item's version goes up, so a changed
// item with the same version is reported: bump its version and publish again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, readJson } from './lib.mjs';
import { pack } from './pack.mjs';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const hubArg = arg('--hub');
if (!hubArg) {
  console.error('Usage: node scripts/publish.mjs --hub <hub folder> [--dry-run]');
  process.exit(1);
}
const hubDir = path.resolve(hubArg.replace(/^~(?=$|\/)/, os.homedir()));
const dryRun = process.argv.includes('--dry-run');
const hubFile = path.join(hubDir, 'hub.json');

let catalog;
try {
  catalog = await pack(path.join(ROOT, 'dist', 'hub'));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const hub = fs.existsSync(hubFile) ? readJson(hubFile) : { items: [] };
const items = [...(hub.items ?? [])];
const report = { added: [], updated: [], unchanged: [], notBumped: [] };

for (const item of catalog.items) {
  const index = items.findIndex((i) => i.type === item.type && i.identifier === item.identifier);
  const current = index > -1 ? items[index] : null;
  const label = `${item.type} ${item.identifier} ${item.version}`;
  let next = item;

  if (!current) {
    report.added.push(label);
  } else if (current.version !== item.version) {
    report.updated.push(`${item.type} ${item.identifier} ${current.version} → ${item.version}`);
  } else if (current.checksum === item.checksum) {
    report.unchanged.push(label);
    next = { ...item, updatedAt: current.updatedAt ?? item.updatedAt };
  } else {
    report.notBumped.push(label);
    next = { ...item, updatedAt: current.updatedAt ?? item.updatedAt };
  }
  // Keep the hub's own image when this repo has none for the item.
  if (!next.image && current?.image) next = { ...next, image: current.image };

  if (index > -1) items[index] = next;
  else items.push(next);

  if (!dryRun) {
    for (const file of [item.file, item.image].filter(Boolean)) {
      fs.mkdirSync(path.dirname(path.join(hubDir, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'dist', 'hub', file), path.join(hubDir, file));
    }
  }
}

if (!dryRun) {
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(hubFile, `${JSON.stringify({ ...hub, updatedAt: catalog.updatedAt, items }, null, 2)}\n`);
}

const section = (title, lines) => lines.length && console.log(`${title}\n${lines.map((l) => `  ${l}`).join('\n')}`);
section('Added', report.added);
section('Updated', report.updated);
section('Unchanged', report.unchanged);
section('Changed but same version — Tipeline won\'t offer these as updates; bump their version', report.notBumped);
console.log(`\n${dryRun ? 'Dry run: nothing written to' : 'Published to'} ${hubDir}`);
