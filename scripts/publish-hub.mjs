// Publishes the catalog into the tipeline-hub site's folder: the files Tipeline
// downloads (public/) and the data its pages are built from (generated/).
// Nothing goes live here: review the changes in tipeline-hub, then commit and
// merge them there, and Cloudflare deploys the site.
//
//   npm run publish:hub                          → ../tipeline-hub
//   npm run publish:hub -- gmail sheets-rows     → only these items
//   node scripts/publish-hub.mjs [--hub <dir>] [--dry-run] [<identifier>…]
//
// Only a version bump replaces an item's file. A changed item with the same
// version, or an older one, is reported and the hub keeps what it has: Core
// doesn't offer the first as an update and refuses the second.
//
// A full publish removes items that are no longer in this repo, with their
// files and page data, so it only runs from main. Publishing only some items
// leaves them and lists them, and works from any branch, like a dry run.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ROOT, readJson } from './lib.mjs';
import { pack } from './pack.mjs';
import { buildHubData, listingDir } from './hub-data.mjs';

const compareVersions = (a, b) => {
  const parts = (v) => String(v).split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

const itemKey = (item) => `${item.type}-${item.identifier}`;

/**
 * Merges packed items into the hub folder and reports what happened. `dist` is
 * the packed folder and `records` the page data from buildHubData.
 */
export function publishToHub({ catalog, records, dist, hubDir, only = [], dryRun = false, root = ROOT }) {
  const hubFile = path.join(hubDir, 'public', 'hub.json');
  const hub = fs.existsSync(hubFile) ? readJson(hubFile) : { items: [] };
  const hubItems = [...(hub.items ?? [])];
  const report = { added: [], updated: [], refreshed: [], notBumped: [], older: [], noNotes: [], removed: [] };

  const copy = (from, to) => {
    if (dryRun) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  };
  const remove = (target) => {
    if (!dryRun) fs.rmSync(target, { recursive: true, force: true });
  };

  for (const item of catalog.items) {
    if (only.length && !only.includes(item.identifier)) continue;
    const index = hubItems.findIndex((i) => i.type === item.type && i.identifier === item.identifier);
    const current = index > -1 ? hubItems[index] : null;
    const label = `${item.type} ${item.identifier} ${item.version}`;
    const order = current ? compareVersions(item.version, current.version) : 1;

    if (order < 0) {
      report.older.push(`${label} (the hub has ${current.version})`);
      continue;
    }
    if (order === 0 && current.checksum !== item.checksum) {
      report.notBumped.push(`${label}`);
      continue;
    }

    const record = records.find((r) => r.type === item.type && r.identifier === item.identifier);
    const next = order === 0 ? { ...item, updatedAt: current.updatedAt ?? item.updatedAt } : item;
    record.updatedAt = next.updatedAt;
    if (index > -1) hubItems[index] = next;
    else hubItems.push(next);

    if (!current) report.added.push(label);
    else if (order > 0) report.updated.push(`${item.type} ${item.identifier} ${current.version} → ${item.version}`);
    else report.refreshed.push(label);
    if (order > 0 && !record.changelog.some((entry) => entry.version === item.version)) report.noNotes.push(label);

    copy(path.join(dist, item.file), path.join(hubDir, 'public', item.file));
    if (current?.file && current.file !== item.file) remove(path.join(hubDir, 'public', current.file));
    if (item.image) copy(path.join(dist, item.image), path.join(hubDir, 'public', item.image));
    for (const shot of record.screenshots) {
      copy(path.join(listingDir(item.type, item.identifier, root), shot.file), path.join(hubDir, 'public', shot.src));
    }
    if (!dryRun) {
      const out = path.join(hubDir, 'generated', 'items', `${itemKey(item)}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
    }
  }

  const known = new Set(catalog.items.map(itemKey));
  const gone = hubItems.filter((i) => !known.has(itemKey(i)));
  const onlyOnHub = only.length ? gone.map((i) => `${i.type} ${i.identifier} ${i.version}`) : [];
  if (!only.length) {
    for (const item of gone) {
      report.removed.push(`${item.type} ${item.identifier} ${item.version}`);
      for (const file of [item.file, item.image].filter(Boolean)) remove(path.join(hubDir, 'public', file));
      remove(path.join(hubDir, 'public', 'images', 'screenshots', itemKey(item)));
      remove(path.join(hubDir, 'generated', 'items', `${itemKey(item)}.json`));
      hubItems.splice(hubItems.indexOf(item), 1);
    }
  }
  const changed = report.added.length + report.updated.length + report.removed.length > 0;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(hubFile), { recursive: true });
    const updatedAt = changed || !hub.updatedAt ? catalog.updatedAt : hub.updatedAt;
    fs.writeFileSync(hubFile, `${JSON.stringify({ ...hub, updatedAt, items: hubItems }, null, 2)}\n`);
  }
  return { ...report, onlyOnHub };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const hubFlag = argv.indexOf('--hub');
  const hubDir = path.resolve(hubFlag > -1 ? argv[hubFlag + 1] : (process.env.TIPELINE_HUB_DIR ?? path.join(ROOT, '..', 'tipeline-hub')));
  const dryRun = argv.includes('--dry-run');
  const only = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--hub');
  const dist = path.join(ROOT, 'dist', 'hub');

  if (!only.length && !dryRun) {
    const branch = spawnSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim();
    if (branch !== 'main') {
      console.error(`A full publish removes items this branch doesn't have, so it only runs from main (this is ${branch || 'not a branch'}). Switch to main, or name the items: npm run publish:hub -- <id>`);
      process.exit(1);
    }
  }
  if (!fs.existsSync(path.join(hubDir, 'astro.config.mjs'))) {
    console.error(`${hubDir} isn't the tipeline-hub site. Use --hub <dir> or TIPELINE_HUB_DIR.`);
    process.exit(1);
  }
  try {
    const catalog = await pack(dist);
    const unknown = only.filter((id) => !catalog.items.some((i) => i.identifier === id));
    if (unknown.length) throw new Error(`Not in this repo: ${unknown.join(', ')}`);
    const records = await buildHubData(catalog);
    const report = publishToHub({ catalog, records, dist, hubDir, only, dryRun });
    const section = (title, lines) => lines.length && console.log(`${title}\n${lines.map((l) => `  ${l}`).join('\n')}`);
    section('Added', report.added);
    section('Updated', report.updated);
    section('Same version, page details refreshed', report.refreshed);
    section('Changed but same version — the hub keeps the old file; bump their version', report.notBumped);
    section('Older than the hub — skipped', report.older);
    section('New version without changelog notes — add them in listings/', report.noNotes);
    section('Removed — no longer in this repo', report.removed);
    section('On the hub but not in this repo — left alone; a full publish removes them', report.onlyOnHub);
    console.log(dryRun ? `\nDry run: nothing written to ${hubDir}` : `\nWritten to ${hubDir}. Review it there, then commit and merge to go live.`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
