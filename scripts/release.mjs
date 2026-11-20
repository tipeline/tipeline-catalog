// The release list: which items go to the public hub (hub.tipeline.com).
//
// hub-release.json at the repo root lists identifiers by kind:
//
//   { "plugins": ["gmail"], "workflows": ["gmail-unread-emails"], "apps": [] }
//
// Every item stays in the repo on every branch; this list alone decides what
// `publish:hub` publishes. A full publish from main publishes the listed items
// and removes everything else from the hub. `publish:local` ignores the list,
// so unreleased items can still be tested in Tipeline. Releasing an item is a
// pull request to main that adds it here, after it was tested.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

export const RELEASE_FILE = 'hub-release.json';

/** Section in hub-release.json → hub item type. */
const SECTIONS = { plugins: 'plugin', workflows: 'task', apps: 'app' };
const SECTION_OF = Object.fromEntries(Object.entries(SECTIONS).map(([s, t]) => [t, s]));

const keyOf = (type, identifier) => `${type}:${identifier}`;

/** Reads hub-release.json. Throws when it's missing or isn't the expected shape. */
export function readRelease(root = ROOT) {
  const file = path.join(root, RELEASE_FILE);
  if (!fs.existsSync(file)) throw new Error(`${RELEASE_FILE} is missing: it lists what publish:hub publishes`);
  let release;
  try {
    release = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${RELEASE_FILE} is not valid JSON: ${err.message}`);
  }
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    throw new Error(`${RELEASE_FILE} must be an object with "plugins", "workflows" and "apps" lists`);
  }
  for (const key of Object.keys(release)) {
    if (!SECTIONS[key]) throw new Error(`${RELEASE_FILE}: unknown key "${key}" (use ${Object.keys(SECTIONS).join(', ')})`);
  }
  for (const section of Object.keys(SECTIONS)) {
    const list = release[section] ?? [];
    if (!Array.isArray(list) || list.some((id) => typeof id !== 'string')) {
      throw new Error(`${RELEASE_FILE}: "${section}" must be a list of identifiers`);
    }
    release[section] = list;
  }
  return release;
}

/** True when the item ({ type, identifier }) is on the release list. */
export function isReleased(release, { type, identifier }) {
  return (release[SECTION_OF[type]] ?? []).includes(identifier);
}

/** The packed catalog with only the released items. */
export function releasedCatalog(catalog, release) {
  return { ...catalog, items: catalog.items.filter((item) => isReleased(release, item)) };
}

/**
 * What's wrong with the release list. `items` are the repo's hub items
 * ({ type, identifier }); `needs` maps `type:identifier` to what the item needs
 * on the hub: { plugins: [identifier], workflows: [identifier] }.
 */
export function releaseProblems(release, items, needs = new Map()) {
  const problems = [];
  const known = new Set(items.map((i) => keyOf(i.type, i.identifier)));
  for (const [section, type] of Object.entries(SECTIONS)) {
    const seen = new Set();
    for (const identifier of release[section] ?? []) {
      if (seen.has(identifier)) problems.push(`${section}: "${identifier}" is listed twice`);
      seen.add(identifier);
      if (!known.has(keyOf(type, identifier))) problems.push(`${section}: "${identifier}" is not in ${section}/`);
    }
  }
  for (const [section, type] of Object.entries(SECTIONS)) {
    for (const identifier of new Set(release[section] ?? [])) {
      const need = needs.get(keyOf(type, identifier));
      for (const plugin of need?.plugins ?? []) {
        if (!isReleased(release, { type: 'plugin', identifier: plugin })) {
          problems.push(`${section}: "${identifier}" needs the ${plugin} plugin, which isn't released; add it to "plugins"`);
        }
      }
      for (const workflow of need?.workflows ?? []) {
        if (!isReleased(release, { type: 'task', identifier: workflow })) {
          problems.push(`${section}: "${identifier}" uses the ${workflow} workflow, which isn't released; add it to "workflows"`);
        }
      }
    }
  }
  return problems;
}

export { keyOf as releaseKey };
