// The featured list: which hub items Tipeline promotes, and in what order.
//
// hub-featured.json at the repo root is one ordered list, kind/identifier like the
// repo's folders:
//
//   ["plugins/gmail", "plugins/google-drive", "workflows/gmail-unread-emails"]
//
// `pack` writes each listed item's position into hub.json as `featured: 1, 2, …`.
// Tipeline's Home shows the featured items first, in that order, under "Suggested from
// the Hub" (four of them), and the Hub browser labels them Featured. An item that isn't
// released simply isn't on the public hub; the rest keep their order.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './lib.mjs';

export const FEATURED_FILE = 'hub-featured.json';

/** Folder name in an entry → hub item type. */
const KINDS = { plugins: 'plugin', workflows: 'task', apps: 'app' };

/** Reads hub-featured.json as [{ type, identifier, entry }]. No file means nothing is featured. */
export function readFeatured(root = ROOT) {
  const file = path.join(root, FEATURED_FILE);
  if (!fs.existsSync(file)) return [];
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${FEATURED_FILE} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(list)) throw new Error(`${FEATURED_FILE} must be a list like ["plugins/gmail"]`);
  return list.map((entry) => {
    const [kind, identifier, ...rest] = typeof entry === 'string' ? entry.split('/') : [];
    if (!KINDS[kind] || !identifier || rest.length) {
      throw new Error(
        `${FEATURED_FILE}: "${entry}" isn't <kind>/<identifier> with kind ${Object.keys(KINDS).join(', ')}`
      );
    }
    return { type: KINDS[kind], identifier, entry };
  });
}

/** type:identifier → position (1 first) for pack. */
export function featuredPositions(featured) {
  const positions = new Map();
  featured.forEach(({ type, identifier }, index) => {
    const key = `${type}:${identifier}`;
    if (!positions.has(key)) positions.set(key, index + 1);
  });
  return positions;
}

/** What's wrong with the list: entries that name no item, and repeats. `items` = [{ type, identifier }]. */
export function featuredProblems(featured, items) {
  const known = new Set(items.map((i) => `${i.type}:${i.identifier}`));
  const seen = new Set();
  const problems = [];
  for (const { type, identifier, entry } of featured) {
    const key = `${type}:${identifier}`;
    if (!known.has(key)) problems.push(`"${entry}": no item with this identifier`);
    else if (seen.has(key)) problems.push(`"${entry}" is listed twice`);
    seen.add(key);
  }
  return problems;
}
