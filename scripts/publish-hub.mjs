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
// Only items on the release list (hub-release.json, see scripts/release.mjs)
// are published. A full publish removes everything else from the hub, with its
// files and page data, so it only runs from main. Publishing only some items
// leaves the rest and lists them, and works from any branch; naming an item
// that isn't on the release list is refused.
//
// Every item it leaves on the hub is signed with the release key (scripts/signing.mjs),
// which asks for its passphrase: Core refuses unsigned items from hub.tipeline.com. Only
// files this checkout builds byte for byte are signed, so a file someone slipped into
// tipeline-hub never gets a signature. A dry run needs no key.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ROOT, readJson } from './lib.mjs';
import { pack } from './pack.mjs';
import { buildHubData, listingDir } from './hub-data.mjs';
import { readRelease, releasedCatalog } from './release.mjs';
import { hasValidSignature, loadSigningKey, readHubKeys, signItem } from './signing.mjs';

const compareVersions = (a, b) => {
  const parts = (v) => String(v).split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

const itemKey = (item) => `${item.type}-${item.identifier}`;

/**
 * Merges packed items into the hub folder and reports what happened. `dist` is
 * the packed folder and `records` the page data from buildHubData. `privateKey` signs
 * the items (none in a dry run); `keys` are the public keys a kept signature may be by.
 */
export function publishToHub({ catalog, records, dist, hubDir, only = [], dryRun = false, root = ROOT, privateKey = null, keys = {} }) {
  const hubFile = path.join(hubDir, 'public', 'hub.json');
  const hub = fs.existsSync(hubFile) ? readJson(hubFile) : { items: [] };
  const hubItems = [...(hub.items ?? [])];
  const report = { added: [], updated: [], refreshed: [], notBumped: [], older: [], noNotes: [], removed: [], signed: [], unsigned: [] };

  const copy = (from, to) => {
    if (dryRun) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  };
  const remove = (target) => {
    if (!dryRun) fs.rmSync(target, { recursive: true, force: true });
  };

  // An item's page data, and the screenshots and guide images it shows.
  const writePage = (record, item) => {
    for (const image of [...record.screenshots, ...(record.guide?.images ?? [])]) {
      copy(path.join(listingDir(item.type, item.identifier, root), image.file), path.join(hubDir, 'public', image.src));
    }
    if (!dryRun) {
      const out = path.join(hubDir, 'generated', 'items', `${itemKey(item)}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`);
    }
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
    const record = records.find((r) => r.type === item.type && r.identifier === item.identifier);
    if (order === 0 && current.checksum !== item.checksum) {
      // The released file stays (a new one needs a new version, and its signature covers the
      // old file), but the page is refreshed like any other: a guide or listing edit doesn't
      // need a release. The difference is often only file dates inside the zip.
      report.notBumped.push(`${label}`);
      writePage({ ...record, checksum: current.checksum, updatedAt: current.updatedAt ?? record.updatedAt }, item);
      continue;
    }

    // updatedAt means "this version reached the hub". The packed stamp can be
    // older: pack keeps it from the first local pack of that version, which may
    // be weeks before the release (it then sorted below "New and updated").
    const updatedAt = order === 0 ? (current.updatedAt ?? item.updatedAt) : (catalog.updatedAt ?? item.updatedAt);
    const next = { ...item, updatedAt };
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
    writePage(record, item);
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
  // Sign what this checkout built byte for byte (Ed25519 is deterministic, so re-signing an
  // unchanged item gives the same signature). Anything else keeps a valid signature it
  // already has, or is reported: Core will refuse it.
  for (const [index, item] of hubItems.entries()) {
    const built = catalog.items.find((i) => i.type === item.type && i.identifier === item.identifier);
    const label = `${item.type} ${item.identifier} ${item.version}`;
    if (built && built.version === item.version && built.checksum === item.checksum) {
      if (privateKey) hubItems[index] = { ...item, signature: signItem(privateKey, item) };
      report.signed.push(label);
    } else if (!hasValidSignature(item, keys)) {
      report.unsigned.push(label);
    }
  }

  const changed = report.added.length + report.updated.length + report.removed.length > 0;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(hubFile), { recursive: true });
    const updatedAt = changed || !hub.updatedAt ? catalog.updatedAt : hub.updatedAt;
    fs.writeFileSync(hubFile, `${JSON.stringify({ ...hub, namespace: catalog.namespace, updatedAt, items: hubItems }, null, 2)}\n`);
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
  const keys = readHubKeys();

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
    // Ask for the passphrase first, so a wrong one stops before anything is built.
    const { privateKey } = dryRun ? { privateKey: null } : await loadSigningKey({ keys });
    const release = readRelease();
    const packed = await pack(dist);
    const unknown = only.filter((id) => !packed.items.some((i) => i.identifier === id));
    if (unknown.length) throw new Error(`Not in this repo: ${unknown.join(', ')}`);
    const catalog = releasedCatalog(packed, release);
    const unreleased = only.filter((id) => !catalog.items.some((i) => i.identifier === id));
    if (unreleased.length) {
      throw new Error(`Not on the release list: ${unreleased.join(', ')}. Add them to hub-release.json (on main, after testing them) to publish them.`);
    }
    const records = await buildHubData(catalog);
    const report = publishToHub({ catalog, records, dist, hubDir, only, dryRun, privateKey, keys });
    const section = (title, lines) => lines.length && console.log(`${title}\n${lines.map((l) => `  ${l}`).join('\n')}`);
    section('Added', report.added);
    section('Updated', report.updated);
    section('Same version, page details refreshed', report.refreshed);
    section('Changed but same version — the hub keeps the old file (page refreshed); bump their version for a new file', report.notBumped);
    section('Older than the hub — skipped', report.older);
    section('New version without changelog notes — add them in listings/', report.noNotes);
    section('Removed — not in this repo or not in hub-release.json', report.removed);
    section(dryRun ? 'Would be signed' : 'Signed', report.signed);
    section('NOT SIGNED — Tipeline refuses these; bump their version and publish them again', report.unsigned);
    section('On the hub but not released here — left alone; a full publish removes them', report.onlyOnHub);
    const held = packed.items.length - catalog.items.length;
    if (held) console.log(`${held} item(s) in this repo aren't in hub-release.json and weren't published.`);
    console.log(dryRun ? `\nDry run: nothing written to ${hubDir}` : `\nWritten to ${hubDir}. Review it there, then commit and merge to go live.`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
