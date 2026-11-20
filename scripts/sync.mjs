// Copies plugins into ~/.tipeline/plugins/<folder> so the local Core loads them.
//
//   npm run sync                  every plugin
//   npm run sync -- gmail drupal  only these
//
// Core doesn't follow symlinks in its plugins folder, so this copies. Files
// are overwritten in place (examples/ and test/ stay here); anything else in
// the target folder, like node_modules, is kept. Plugins with npm
// dependencies get `npm install` when their package.json changed.
//
// Then open Plugins in the desktop app (or restart Core) to load them. A
// plugin Core hasn't seen before starts turned off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pluginDirs, PLUGIN_EXCLUDES } from './lib.mjs';

const PLUGINS_DIR = path.join(os.homedir(), '.tipeline', 'plugins');
const only = process.argv.slice(2);

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (PLUGIN_EXCLUDES.has(entry.name)) continue;
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

const dirs = pluginDirs().filter((dir) => only.length === 0 || only.includes(path.basename(dir)));
const unknown = only.filter((name) => !dirs.some((dir) => path.basename(dir) === name));
if (unknown.length) {
  console.error(`No plugin folder named ${unknown.join(', ')} in plugins/`);
  process.exit(1);
}

for (const dir of dirs) {
  const name = path.basename(dir);
  const target = path.join(PLUGINS_DIR, name);
  const before = fs.existsSync(path.join(target, 'package.json'))
    ? fs.readFileSync(path.join(target, 'package.json'), 'utf8')
    : null;

  copyTree(dir, target);

  const pkg = fs.readFileSync(path.join(target, 'package.json'), 'utf8');
  const hasDeps = Object.keys(JSON.parse(pkg).dependencies ?? {}).length > 0;
  let note = '';
  if (hasDeps && (pkg !== before || !fs.existsSync(path.join(target, 'node_modules')))) {
    const install = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: target, stdio: 'inherit' });
    note = install.status === 0 ? ' (npm install done)' : ' (npm install FAILED — run it in that folder)';
  }
  console.log(`${name} → ${target}${note}`);
}

console.log('\nOpen Plugins in Tipeline (or restart Core) to load them. New plugins start turned off.');
