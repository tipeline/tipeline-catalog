// Shared helpers for the catalog scripts: where things are, and how to read them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The tipeline monorepo next to this one — used for @tipeline/schemas, so the
// checks here run the same validation Core does. Override with TIPELINE_REPO.
export const TIPELINE_REPO = path.resolve(process.env.TIPELINE_REPO ?? path.join(ROOT, '..', 'tipeline'));

// Copied into plugin zips; everything else in a plugin folder stays here.
export const PLUGIN_EXCLUDES = new Set(['examples', 'test', 'node_modules', '.DS_Store']);

function subdirs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(dir, e.name))
    .sort();
}

function ymlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.ya?ml$/.test(e.name))
    .map((e) => path.join(dir, e.name))
    .sort();
}

export function identifierOf(file) {
  return path.basename(file).replace(/\.ya?ml$/, '');
}

export function pluginDirs() {
  return subdirs(path.join(ROOT, 'plugins'));
}

/** Hub workflows and apps: what gets published. */
export function hubYamlItems() {
  return [
    ...ymlFiles(path.join(ROOT, 'workflows')).map((file) => ({ type: 'task', file })),
    ...ymlFiles(path.join(ROOT, 'apps')).map((file) => ({ type: 'app', file })),
  ];
}

/** Each plugin's examples/: test workflows, not published. */
export function exampleYamlItems() {
  return pluginDirs().flatMap((dir) => ymlFiles(path.join(dir, 'examples')).map((file) => ({ type: 'example', file })));
}

export function readYaml(file) {
  return yaml.load(fs.readFileSync(file, 'utf8'));
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export async function loadPlugin(dir) {
  const entry = ['index.mjs', 'index.js'].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));
  if (!entry) throw new Error('no index.mjs or index.js');
  // Query string so repeated loads in one process pick up edits.
  const mod = await import(`${pathToFileURL(entry).href}?t=${Date.now()}`);
  return { entry, definition: mod.default ?? mod };
}

/** Tipeline's shared helpers (plugin permissions among them), or null when they aren't built. */
export async function loadUtils() {
  const entry = path.join(TIPELINE_REPO, 'packages', 'utils', 'dist', 'index.js');
  if (!fs.existsSync(entry)) return null;
  return await import(pathToFileURL(entry).href);
}

export async function loadSchemas() {
  const entry = path.join(TIPELINE_REPO, 'packages', 'schemas', 'dist', 'index.js');
  if (!fs.existsSync(entry)) return null;
  return await import(pathToFileURL(entry).href);
}

/** The first paragraph of a description: what lists and the assistant show. */
export function firstParagraph(text) {
  return String(text ?? '')
    .trim()
    .split(/\n\s*\n/)[0]
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

/** An optional image next to an item: plugins/<id>/image.png, workflows/<id>.png, apps/<id>.png. */
export function imageFor(type, idOrDir) {
  const candidates =
    type === 'plugin'
      ? ['image.png', 'image.jpg', 'image.webp'].map((n) => path.join(idOrDir, n))
      : ['.png', '.jpg', '.webp'].map((ext) => idOrDir.replace(/\.ya?ml$/, ext));
  return candidates.find((f) => fs.existsSync(f)) ?? null;
}
