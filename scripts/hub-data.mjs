// What the hub's pages show about each item, worked out from the item itself
// and its optional listing. Uses Tipeline's own capability rules through
// @tipeline/schemas, so the hub and the app can't disagree.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, PLUGIN_EXCLUDES, readYaml, loadPlugin, loadSchemas } from './lib.mjs';

const LISTING_DIRS = { plugin: 'plugins', task: 'workflows', app: 'apps' };
const LISTING_KEYS = new Set(['tags', 'changelog', 'screenshots', 'repo', 'deprecated']);
const CAPABILITY_LABELS = {
  programs: 'Runs programs',
  remote: 'Servers & databases',
  'files.write': 'Changes or deletes files',
  addon: 'Runs add-on code',
  'network.send': 'Sends data online',
  'files.read': 'Reads files',
  script: 'Runs a script',
};
const MAX_SOURCE_BYTES = 512 * 1024;
// Markdown images: ![alt](file "optional title")
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(\s+"[^"]*")?\s*\)/g;

/** listings/<plugins|workflows|apps>/<id>/ holds what isn't part of the release file. */
export function listingDir(type, identifier, root = ROOT) {
  return path.join(root, 'listings', LISTING_DIRS[type], identifier);
}

/** What's wrong with an item's listing, as a list of messages. */
export function listingProblems(type, identifier, root = ROOT) {
  const dir = listingDir(type, identifier, root);
  const file = path.join(dir, 'listing.yml');
  const listing = fs.existsSync(file) ? readYaml(file) ?? {} : {};
  const problems = [];
  for (const key of Object.keys(listing)) {
    if (!LISTING_KEYS.has(key)) problems.push(`unknown field "${key}"`);
  }
  for (const entry of listing.changelog ?? []) {
    if (!/^\d+\.\d+\.\d+$/.test(String(entry?.version))) problems.push('every changelog entry needs a version like 1.2.0');
    if (!entry?.notes) problems.push(`changelog ${entry?.version} has no notes`);
  }
  for (const shot of listing.screenshots ?? []) {
    if (!shot?.file || !fs.existsSync(path.join(dir, shot.file))) problems.push(`screenshot file not found: ${shot?.file}`);
  }
  const guide = readGuide(dir);
  if (guide !== null) {
    if (!guide.trim()) problems.push('guide.md is empty');
    for (const file of guideImages(guide)) {
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(file)) problems.push(`guide.md: image ${file} must be a file in the listing folder, not a link`);
      else if (file !== path.basename(file)) problems.push(`guide.md: image ${file} must sit next to guide.md (no folders)`);
      else if (!fs.existsSync(path.join(dir, file))) problems.push(`guide.md: image file not found: ${file}`);
    }
  }
  return problems;
}

/** listings/…/<id>/guide.md, or null when the item has none. */
function readGuide(dir) {
  const file = path.join(dir, 'guide.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function guideImages(markdown) {
  return [...markdown.matchAll(MARKDOWN_IMAGE)].map((match) => decodeURI(match[2]));
}

/**
 * The guide for the hub page: the title from its leading "# Heading" (or "Guide"), the rest
 * as Markdown with each image pointing at where publish:hub copies it.
 */
function guideRecord(dir, imageBase) {
  const text = readGuide(dir);
  if (text === null || !text.trim()) return null;
  let markdown = text.replace(/^\uFEFF/, '').trim();
  let title = 'Guide';
  const heading = markdown.match(/^#\s+(.+?)\s*#*\s*(\n|$)/);
  if (heading) {
    title = heading[1];
    markdown = markdown.slice(heading[0].length).trim();
  }
  const images = [];
  markdown = markdown.replace(MARKDOWN_IMAGE, (whole, alt, file, imageTitle = '') => {
    const name = decodeURI(file);
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(name) || name !== path.basename(name)) return whole;
    const src = `${imageBase}/${name}`;
    if (!images.some((image) => image.file === name)) images.push({ file: name, src });
    return `![${alt}](/${encodeURI(src)}${imageTitle})`;
  });
  return { title, markdown, images };
}

function readListing(type, identifier, root) {
  const file = path.join(listingDir(type, identifier, root), 'listing.yml');
  return fs.existsSync(file) ? readYaml(file) ?? {} : {};
}

function sourceFile(name, bytes) {
  const size = bytes.length;
  if (size > MAX_SOURCE_BYTES) return { name, size, text: null };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { name, size, text: text.includes('\0') ? null : text };
  } catch {
    return { name, size, text: null };
  }
}

/** The files of a plugin's zip, entry point first. */
function pluginSource(dir) {
  const files = [];
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.DS_Store' || (!prefix && PLUGIN_EXCLUDES.has(entry.name))) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full, `${prefix}${entry.name}/`);
      else files.push(sourceFile(`${prefix}${entry.name}`, fs.readFileSync(full)));
    }
  };
  walk(dir, '');
  const isEntry = (name) => /^index\.m?js$/.test(name);
  return files.sort((a, b) => Number(isEntry(b.name)) - Number(isEntry(a.name)));
}

/** Calls back for every step in a parsed workflow, however deeply nested. */
function eachStep(node, callback) {
  if (Array.isArray(node)) return node.forEach((child) => eachStep(child, callback));
  if (!node || typeof node !== 'object') return;
  if (typeof node.group === 'string' && typeof node.name === 'string') callback(node);
  Object.values(node).forEach((child) => eachStep(child, callback));
}

function hostOf(value) {
  try {
    const host = new URL(String(value)).hostname;
    return host.includes('{') ? '' : host;
  } catch {
    return '';
  }
}

const SYSTEM_ENV = new Set(['HOME', 'USERPROFILE', 'USER', 'USERNAME', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA']);

/** Sign-ins and environment values a run needs. */
function credentialsOf(doc, variables) {
  const found = new Map();
  eachStep(doc.pipeline?.actions ?? doc.workflows ?? [], (step) => {
    const action = `${step.group}.${step.name}`;
    const type =
      action === 'api.auth' ? String(step.params?.type ?? 'oauth2')
      : action === 'api.basicAuth' ? 'basic'
      : action === 'ssh.connect' ? 'ssh'
      : null;
    if (!type) return;
    const label = hostOf(step.params?.authEndpoint);
    found.set(`${type}:${label}`, { type, label });
  });
  // Values every system already has (the Drupal backup workflows read HOME to find
  // the home folder) aren't something the user sets, so they aren't listed.
  const addEnv = (name) => {
    if (!SYSTEM_ENV.has(name)) found.set(`env:${name}`, { type: 'env', label: name });
  };
  const walkValues = (value) => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\b_env\.([A-Za-z_][A-Za-z0-9_]*)/g)) addEnv(match[1]);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(walkValues);
    }
  };
  walkValues(doc);
  for (const variable of variables) {
    for (const key of ['valueFromEnv', 'valueFromEnvFile']) {
      if (typeof variable[key] === 'string' && variable[key]) addEnv(variable[key]);
    }
  }
  return [...found.values()];
}

function variableRow(variable) {
  return {
    name: String(variable.name),
    type: String(variable.type ?? 'string'),
    label: String(variable.label ?? ''),
    description: String(variable.description ?? '').trim(),
    required: Boolean(variable.required),
  };
}

function formatCapabilities(result, schemas) {
  return result.capabilities.map(({ capability }) => ({
    key: capability,
    label: CAPABILITY_LABELS[capability] ?? capability,
    review: schemas.REVIEW_CAPABILITIES.includes(capability),
  }));
}

/**
 * Page data for every item in `catalog` (the result of pack). `root` is the
 * catalog repo; tests pass their own.
 */
export async function buildHubData(catalog, root = ROOT) {
  const schemas = await loadSchemas();
  if (!schemas?.workflowCapabilities) {
    throw new Error('@tipeline/schemas is not built: run npm run build in the tipeline repo, or set TIPELINE_REPO.');
  }
  const builtIn = new Set(Object.keys(schemas.CAPABILITY_RULES));
  const nonEditable = new Set(schemas.NON_EDITABLE_FIELD_TYPES);
  const pluginIdByGroup = new Map(
    catalog.items.filter((i) => i.type === 'plugin').map((i) => [i.group, i.identifier]),
  );

  const yamlPath = (item) => {
    const base = path.join(root, LISTING_DIRS[item.type], item.identifier);
    return fs.existsSync(`${base}.yml`) ? `${base}.yml` : `${base}.yaml`;
  };
  const taskDoc = (identifier) => {
    const item = catalog.items.find((i) => i.type === 'task' && i.identifier === identifier);
    return item ? readYaml(yamlPath(item)) : null;
  };
  const loadWorkflow = async (identifier) => taskDoc(identifier);

  const records = [];
  for (const item of catalog.items) {
    const listing = readListing(item.type, item.identifier, root);
    const imageBase = `images/screenshots/${item.type}-${item.identifier}`;
    const record = {
      type: item.type,
      identifier: item.identifier,
      name: item.name,
      summary: item.description ?? '',
      description: item.description ?? '',
      author: item.author ?? '',
      version: item.version,
      updatedAt: item.updatedAt,
      file: item.file,
      checksum: item.checksum,
      image: item.image ?? null,
      group: item.group ?? null,
      tags: [],
      inputs: [],
      outputs: [],
      requires: [],
      uses: [],
      credentials: [],
      capabilities: [],
      unknownWorkflows: [],
      actions: [],
      source: [],
      changelog: (listing.changelog ?? []).map((entry) => ({
        version: String(entry.version),
        date: entry.date ? String(entry.date instanceof Date ? entry.date.toISOString().slice(0, 10) : entry.date) : null,
        notes: String(entry.notes),
      })),
      screenshots: (listing.screenshots ?? []).map((shot) => ({
        file: shot.file,
        caption: shot.caption ?? '',
        src: `${imageBase}/${path.basename(shot.file)}`,
      })),
      guide: guideRecord(listingDir(item.type, item.identifier, root), imageBase),
      repo: listing.repo ?? null,
      deprecated: listing.deprecated ?? null,
    };

    if (item.type === 'plugin') {
      const dir = path.join(root, 'plugins', item.identifier);
      const { definition } = await loadPlugin(dir);
      record.tags = listing.tags ?? [];
      record.capabilities = formatCapabilities({ capabilities: [{ capability: 'addon' }] }, schemas);
      record.actions = Object.keys(definition.actions ?? {}).map((name) => ({
        name,
        description: definition.docs?.[name]?.description ?? '',
      }));
      record.source = pluginSource(dir);
      // What it declares it needs (package.json "tipeline.permissions"): null when nothing is declared.
      record.permissions = item.permissions ?? null;
    } else {
      const source = yamlPath(item);
      const doc = readYaml(source);
      record.description = String(doc.description ?? item.description ?? '').trim();
      record.tags = [...new Set([...(Array.isArray(doc.tags) ? doc.tags : []), ...(listing.tags ?? [])])];
      record.source = [sourceFile(`${item.identifier}.yml`, fs.readFileSync(source))];

      const variables = (item.type === 'task' ? doc.pipeline?.variables : doc.variables) ?? [];
      if (item.type === 'task') {
        for (const variable of variables) {
          if (!variable?.name || (variable.visibility ?? 'private') !== 'public' || variable.secret) continue;
          if (variable.output) record.outputs.push(variableRow(variable));
          else if (!nonEditable.has(variable.type) && !variable.valueFromEnv && !variable.valueFromEnvFile && !variable.valueFromGlobal) {
            record.inputs.push(variableRow(variable));
          }
        }
      }

      // An app does what the hub workflows it uses do.
      if (item.type === 'app') {
        record.uses = [...new Set(Object.values(doc.workflows ?? {}).map((w) => w?.hub).filter((id) => typeof id === 'string'))];
      }
      const sources = item.type === 'task' ? [doc] : record.uses.map(taskDoc).filter(Boolean);
      const found = new Set();
      const unknown = new Set();
      for (const workflow of sources) {
        const result = await schemas.workflowCapabilities(workflow, loadWorkflow);
        result.capabilities.forEach(({ capability }) => found.add(capability));
        result.unknownWorkflows.forEach((name) => unknown.add(name));
      }
      record.capabilities = formatCapabilities(
        { capabilities: schemas.CAPABILITIES.filter((c) => found.has(c)).map((capability) => ({ capability })) },
        schemas,
      );
      record.unknownWorkflows = [...unknown];

      const groups = new Set();
      for (const workflow of sources) {
        eachStep(workflow.pipeline?.actions ?? [], (step) => {
          if (step.source === 'plugin' || !builtIn.has(step.group)) groups.add(step.group);
        });
      }
      record.requires = [...groups].sort().map((group) => ({ group, identifier: pluginIdByGroup.get(group) ?? null }));
      record.credentials = credentialsOf(doc, variables);
      for (const workflow of item.type === 'app' ? sources : []) {
        for (const credential of credentialsOf(workflow, workflow.pipeline?.variables ?? [])) {
          if (!record.credentials.some((c) => c.type === credential.type && c.label === credential.label)) {
            record.credentials.push(credential);
          }
        }
      }
    }
    records.push(record);
  }
  return records;
}
