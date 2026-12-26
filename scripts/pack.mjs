// Builds the hub from this repo into a folder laid out the way Tipeline's
// hubs expect (the same layout a local_folder hub uses):
//
//   <out>/hub.json             the catalog
//   <out>/plugins/<id>.zip     plugin folder, flat (no enclosing folder)
//   <out>/workflows/<id>.yml   workflows
//   <out>/apps/<id>.yml        apps
//   <out>/images/<id>.<ext>    optional images
//
//   npm run pack                 → dist/hub
//   npm run pack -- --out <dir>
//
// Identifiers are folder/file names. Items on hub-featured.json get `featured`
// with their position there (see scripts/featured.mjs). Each item gets a sha256 checksum, which
// Core verifies before installing. updatedAt is kept from the previous pack
// while an item's version is unchanged, so it means "this version came out".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  ROOT,
  pluginDirs,
  hubYamlItems,
  identifierOf,
  readYaml,
  readJson,
  loadPlugin,
  loadUtils,
  imageFor,
  PLUGIN_EXCLUDES,
} from './lib.mjs';
import { readFeatured, featuredPositions } from './featured.mjs';

/** The plugin namespace the official hub declares in hub.json. */
export const HUB_NAMESPACE = 'tipeline';

/** A plugin's declared permissions from its package.json, normalized like Core reads them. */
function declaredPermissions(dir) {
  const raw = readJson(path.join(dir, 'package.json'))?.tipeline?.permissions;
  if (raw === undefined) return undefined;
  const network = raw.network === 'any' || raw.network === 'workflow' ? raw.network : [...new Set((raw.network ?? []).map((h) => String(h).trim().toLowerCase()))].sort();
  return { network, files: raw.files ?? false, programs: raw.programs ?? false };
}

export async function pack(outDir) {
  const check = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check.mjs')], { encoding: 'utf8' });
  if (check.status !== 0) {
    throw new Error(`npm run check fails — fix it before packing:\n${check.stdout}${check.stderr}`);
  }

  const previous = fs.existsSync(path.join(outDir, 'hub.json')) ? readJson(path.join(outDir, 'hub.json')).items ?? [] : [];
  const previousOf = (type, identifier) => previous.find((i) => i.type === type && i.identifier === identifier);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  fs.rmSync(outDir, { recursive: true, force: true });
  for (const sub of ['plugins', 'workflows', 'apps', 'images']) fs.mkdirSync(path.join(outDir, sub), { recursive: true });

  const sha256 = (file) => `sha256:${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
  const copyImage = (source, identifier, type) => {
    if (!source) return undefined;
    const published = `images/${type === 'task' ? '' : `${type}-`}${identifier}${path.extname(source)}`;
    fs.copyFileSync(source, path.join(outDir, published));
    return published;
  };
  const stamp = (type, identifier, version) => {
    const before = previousOf(type, identifier);
    return before && before.version === version && before.updatedAt ? before.updatedAt : now;
  };

  // Descriptions are Markdown; lists and the assistant get the first paragraph as plain text,
  // made the way Desktop makes it (@tipeline/utils descriptionSummary).
  const utils = await loadUtils();
  if (!utils?.descriptionSummary) {
    throw new Error('@tipeline/utils is not built: run npm run build in the tipeline repo, or set TIPELINE_REPO.');
  }

  const featured = featuredPositions(readFeatured());
  const items = [];

  for (const dir of pluginDirs()) {
    const identifier = path.basename(dir);
    const { definition } = await loadPlugin(dir);
    const file = `plugins/${identifier}.zip`;
    const zipPath = path.join(outDir, file);
    const entries = fs.readdirSync(dir).filter((name) => !PLUGIN_EXCLUDES.has(name)).sort();
    // -X: no extra file attributes; -r: plugin subfolders (lib/, assets/) keep their paths.
    const zip = spawnSync('zip', ['-q', '-X', '-r', zipPath, ...entries], { cwd: dir, encoding: 'utf8' });
    if (zip.status !== 0) throw new Error(`zip failed for ${identifier}: ${zip.stderr}`);

    items.push({
      type: 'plugin',
      identifier,
      name: definition.name,
      description: definition.description,
      author: definition.author,
      version: definition.version,
      updatedAt: stamp('plugin', identifier, definition.version),
      file,
      checksum: sha256(zipPath),
      image: copyImage(imageFor('plugin', dir), identifier, 'plugin'),
      group: definition.group,
      // What it declares it needs, as its package.json says (check validated it). Core shows
      // it before download and refuses a package that declares otherwise.
      permissions: declaredPermissions(dir),
      featured: featured.get(`plugin:${identifier}`),
    });
  }

  for (const { type, file: source } of hubYamlItems()) {
    const identifier = identifierOf(source);
    const doc = readYaml(source);
    const file = `${type === 'task' ? 'workflows' : 'apps'}/${identifier}.yml`;
    fs.copyFileSync(source, path.join(outDir, file));
    items.push({
      type,
      identifier,
      name: doc.name,
      description: utils.descriptionSummary(doc.description),
      author: doc.author,
      version: doc.version,
      updatedAt: stamp(type, identifier, doc.version),
      file,
      checksum: sha256(path.join(outDir, file)),
      image: copyImage(imageFor(type, source), identifier, type),
      featured: featured.get(`${type}:${identifier}`),
    });
  }

  // Tipeline installs this hub's plugins as `tipeline/<group>` (Core reserves the name for
  // hub.tipeline.com; see tipeline's docs/internals/plugin-namespaces.md).
  const catalog = {
    updatedAt: now,
    namespace: HUB_NAMESPACE,
    items: items.map((item) => Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined))),
  };
  fs.writeFileSync(path.join(outDir, 'hub.json'), `${JSON.stringify(catalog, null, 2)}\n`);
  return catalog;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const flag = process.argv.indexOf('--out');
  const outDir = path.resolve(flag > -1 ? process.argv[flag + 1] : path.join(ROOT, 'dist', 'hub'));
  try {
    const catalog = await pack(outDir);
    for (const item of catalog.items) console.log(`${item.type.padEnd(6)} ${item.identifier.padEnd(24)} ${item.version}`);
    console.log(`\n${catalog.items.length} items → ${outDir}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
