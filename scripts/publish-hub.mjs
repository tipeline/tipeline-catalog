// Publishes the catalog to a Drupal hub (the tipeline-hub site, e.g.
// hub.tipeline.com) through its publish API. Packs the repo like
// publish:local, asks the hub which versions it already has, and uploads
// the new ones. Everything arrives as a draft: review and publish it in
// Drupal (Content), and only then does it show in the hub's hub.json.
//
//   npm run publish:hub                          → $TIPELINE_HUB_URL
//   npm run publish:hub -- google-sheets gmail   → only these items
//   node scripts/publish-hub.mjs [--hub <url>] [--notes "<markdown>"] [--dry-run] [<identifier>…]
//
// Settings, from the environment or tipeline-catalog/.env (gitignored):
//   TIPELINE_HUB_URL   the hub site, e.g. https://dev.tipeline-hub.drt.localhost
//   TIPELINE_HUB_KEY   a publisher key: drush tipeline-hub:publish-key <user name>
//   TIPELINE_HUB_CA    optional: a CA certificate (PEM file) to trust, for a
//                      local site with its own certificate authority
//
// Items are matched on their identifier (folder or file name) and owned by
// the key's account. Like publish:local, only a version bump is uploaded; a
// changed item with the same version is reported. --notes sets the changelog
// notes of every release this run uploads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { ROOT, readYaml } from './lib.mjs';
import { pack } from './pack.mjs';

// Values after these flags aren't identifiers.
const VALUE_FLAGS = new Set(['--hub', '--notes']);

const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : undefined;
};
const only = argv.filter((a, i) => !a.startsWith('--') && !VALUE_FLAGS.has(argv[i - 1]));
const dryRun = argv.includes('--dry-run');
const notes = arg('--notes') ?? '';

const env = { ...readEnvFile(path.join(ROOT, '.env')), ...process.env };
const hubUrl = (arg('--hub') ?? env.TIPELINE_HUB_URL ?? '').replace(/\/+$/, '');
const key = env.TIPELINE_HUB_KEY ?? '';
if (!hubUrl || !key) {
  console.error(
    'Set TIPELINE_HUB_URL and TIPELINE_HUB_KEY (in tipeline-catalog/.env or the environment).\n' +
      'Make a key on the hub with: drush tipeline-hub:publish-key <your user name>',
  );
  process.exit(1);
}
const caFile = env.TIPELINE_HUB_CA?.replace(/^~(?=$|\/)/, os.homedir());
if (caFile && !fs.existsSync(caFile)) {
  console.error(
    `TIPELINE_HUB_CA points to ${caFile}, which doesn't exist.\n` +
      'For the local site, save Caddy\'s CA there:\n' +
      `  docker exec dresktop-caddy cat /data/caddy/pki/authorities/local/root.crt > ${caFile}`,
  );
  process.exit(1);
}
const ca = caFile ? [...tls.rootCertificates, fs.readFileSync(caFile, 'utf8')] : undefined;

let catalog;
try {
  catalog = await pack(path.join(ROOT, 'dist', 'hub'));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const unknown = only.filter((id) => !catalog.items.some((item) => item.identifier === id));
if (unknown.length) {
  console.error(`Not in this repo: ${unknown.join(', ')}`);
  process.exit(1);
}
const items = only.length ? catalog.items.filter((item) => only.includes(item.identifier)) : catalog.items;

const listed = await api('GET', '/api/publish/items');
if (listed.status !== 200) fail(listed);
const remoteOf = (item) => listed.data.items.find((r) => r.type === item.type && r.identifier === item.identifier);

const report = { added: [], updated: [], unchanged: [], notBumped: [], older: [], failed: [] };
const uploads = [];
for (const item of items) {
  const remote = remoteOf(item);
  const label = `${item.type} ${item.identifier} ${item.version}`;
  const same = remote?.releases.find((r) => r.version === item.version);
  const highest = remote?.releases.at(-1)?.version;
  if (!remote || !remote.releases.length) {
    report.added.push(label);
    uploads.push(item);
  } else if (same) {
    (same.checksum === item.checksum ? report.unchanged : report.notBumped).push(`${label} (${same.state})`);
  } else if (compareVersions(item.version, highest) < 0) {
    report.older.push(`${label} (the hub has ${highest})`);
  } else {
    report.updated.push(`${item.type} ${item.identifier} ${highest} → ${item.version}`);
    uploads.push(item);
  }
}

// Plugins first, then workflows, then apps (pack's order): an app's release
// links the hub workflows it uses, so they must be on the hub before it.
const done = [];
if (!dryRun) {
  for (const item of uploads) {
    const response = await api('POST', '/api/publish', { form: formFor(item) });
    if (response.status === 200 || response.status === 201) {
      const { item: hubItem, release } = response.data;
      done.push(`${item.type} ${item.identifier} ${release.version}: release ${release.state}` +
        `${hubItem.new ? ', new item (draft)' : hubItem.changed ? ', item changes saved as a draft' : ''}\n    ${onHub(release.editUrl)}`);
    } else {
      report.failed.push(`${item.type} ${item.identifier} ${item.version}: ${errorText(response)}`);
    }
  }
}

const section = (title, lines) => lines.length && console.log(`${title}\n${lines.map((l) => `  ${l}`).join('\n')}`);
section(dryRun ? 'Would add' : 'Added', report.added);
section(dryRun ? 'Would update' : 'Updated', report.updated);
section('Unchanged', report.unchanged);
section('Changed but same version — the hub keeps the old file; bump their version', report.notBumped);
section('Older than the hub — skipped', report.older);
section('Uploaded', done);
section('Failed', report.failed);
console.log(dryRun
  ? `\nDry run: nothing sent to ${hubUrl}`
  : `\nPublished to ${hubUrl}${done.length ? ` as drafts. Review and publish them at ${hubUrl}/admin/content` : ''}`);
if (report.failed.length) process.exit(1);

/** The multipart body for one item: its metadata, release file and image. */
function formFor(item) {
  const dist = path.join(ROOT, 'dist', 'hub');
  // The catalog keeps only the first paragraph; the hub shows the whole
  // description (Markdown) on the item page, plus the workflow's tags.
  const doc = item.type === 'plugin' ? {} : readYaml(path.join(dist, item.file));
  const form = new FormData();
  form.set('item', JSON.stringify({
    type: item.type,
    identifier: item.identifier,
    name: item.name,
    version: item.version,
    description: (doc.description ?? item.description ?? '').trim(),
    group: item.group,
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    notes,
  }));
  form.set('file', new Blob([fs.readFileSync(path.join(dist, item.file))]), path.basename(item.file));
  if (item.image) {
    form.set('image', new Blob([fs.readFileSync(path.join(dist, item.image))]), path.basename(item.image));
  }
  return form;
}

/**
 * Calls the hub. Uses node:https rather than fetch so it can trust
 * TIPELINE_HUB_CA and reach *.localhost sites (Node's resolver doesn't map
 * them to 127.0.0.1 the way browsers and curl do).
 */
async function api(method, apiPath, { form } = {}) {
  const url = new URL(hubUrl + apiPath);
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  let body;
  if (form) {
    // Let the platform build the multipart body and its boundary.
    const encoded = new Request('http://multipart.invalid', { method: 'POST', body: form });
    body = Buffer.from(await encoded.arrayBuffer());
    headers['Content-Type'] = encoded.headers.get('content-type');
    headers['Content-Length'] = body.length;
  }
  const client = url.protocol === 'https:' ? https : http;
  try {
    return await new Promise((resolve, reject) => {
      const request = client.request(url, { method, headers, ca, lookup }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = undefined;
          }
          resolve({ status: response.statusCode, data, text });
        });
      });
      request.on('error', reject);
      request.end(body);
    });
  } catch (err) {
    const hint = /certificate|self.signed|UNABLE_TO/i.test(`${err.code} ${err.message}`)
      ? ' (set TIPELINE_HUB_CA to the site\'s CA certificate)'
      : '';
    console.error(`Can't reach ${url.origin}: ${err.message}${hint}`);
    process.exit(1);
  }
}

/**
 * A link from the hub, on TIPELINE_HUB_URL's origin: behind a proxy, Drupal
 * may build links with the wrong scheme or host.
 */
function onHub(link) {
  const url = new URL(link, hubUrl);
  return new URL(url.pathname + url.search, hubUrl).href;
}

function lookup(hostname, options, callback) {
  if (hostname !== 'localhost' && !hostname.endsWith('.localhost')) return dns.lookup(hostname, options, callback);
  return options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4);
}

function errorText(response) {
  if (response.data?.error) {
    return [response.data.error, ...(response.data.errors ?? [])].join('\n      ');
  }
  if (response.status === 403) return '403 Forbidden — check TIPELINE_HUB_KEY and that the account has the Publisher role';
  if (response.status === 404) return '404 Not Found — is the tipeline_hub_publish module enabled on the hub?';
  return `${response.status} ${response.text.slice(0, 300)}`;
}

function fail(response) {
  console.error(`The hub answered ${errorText(response)}`);
  process.exit(1);
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** KEY=value lines; # comments and surrounding quotes allowed. */
function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const values = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#')) values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}
