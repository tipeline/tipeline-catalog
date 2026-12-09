// Checks every plugin, workflow and app in the catalog without running them.
//
//   npm run check            static checks (no Tipeline needed)
//   npm run check -- --cli   also asks the running Core to validate each YAML
//                            (`tipeline workflow validate`), for core steps
//   npm run check -- --strict  warnings fail the run too (CI uses this, so a
//                            missing @tipeline/schemas build can't pass quietly)
//
// Plugins: the folder loads the way Core's PluginLoader loads it, the export
// has what the builder needs, versions agree, and each action's params build
// into the same Zod schema Core enforces.
//
// Workflows/apps/examples: required fields, steps use a core action or a
// catalog plugin action, plugin step params pass that action's schema, and
// apps only use workflows that are on the hub.
//
// Release list: hub-release.json names items that exist, and a released
// workflow or app doesn't need a plugin or workflow that isn't released.
// Featured list: hub-featured.json names items that exist, each once.
// Signing keys: hub-keys.json lists public keys whose ids match.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';
import {
  ROOT,
  TIPELINE_REPO,
  pluginDirs,
  hubYamlItems,
  exampleYamlItems,
  identifierOf,
  readYaml,
  readJson,
  loadPlugin,
  loadSchemas,
  loadUtils,
  imageFor,
} from './lib.mjs';
import { listingProblems } from './hub-data.mjs';
import { readRelease, releaseProblems, releaseKey } from './release.mjs';
import { readFeatured, featuredProblems } from './featured.mjs';
import { readHubKeys } from './signing.mjs';

const entryOf = (dir) => ['index.mjs', 'index.js'].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f));

/**
 * A plugin's manifest (package.json "tipeline": group, name, permissions): Core lists a
 * plugin from it without running its code, and shows its permissions before install
 * (tipeline apps/docs/internals/plugin-permissions.md). It must match the code: the group
 * and name it exports, files declared when it imports node:fs, programs when it imports
 * node:child_process, and every API host it has a constant for.
 */
function checkManifest(where, pkg, definition, code) {
  const manifest = pkg.tipeline;
  if (!manifest || typeof manifest !== 'object') {
    error(where, 'package.json needs a "tipeline" block: { "group", "name", "permissions" } (Tipeline Hub requires it)');
    return;
  }
  if (manifest.group !== definition.group) error(where, `package.json "tipeline.group" is "${manifest.group}", the code exports "${definition.group}"`);
  if (manifest.name !== (definition.name ?? definition.group)) {
    error(where, `package.json "tipeline.name" is "${manifest.name}", the code exports "${definition.name}"`);
  }
  if (!utils?.parsePluginPermissions) {
    warn(where, `can't check its permissions: build ${path.join(TIPELINE_REPO, 'packages', 'utils')} (npm run build) or set TIPELINE_REPO`);
    return;
  }
  let permissions;
  try {
    permissions = utils.parsePluginPermissions(manifest.permissions);
  } catch (err) {
    error(where, `package.json "tipeline.permissions": ${err.message}`);
    return;
  }
  const imports = (mod) => code.includes(`'node:${mod}'`) || code.includes(`"node:${mod}"`);
  if (imports('fs') && !permissions.files) error(where, 'imports node:fs but declares no "files" permission');
  if (!imports('fs') && permissions.files) warn(where, `declares "files": "${permissions.files}" but doesn't import node:fs`);
  if (imports('child_process') && !permissions.programs) error(where, 'imports node:child_process but doesn\'t declare "programs": true');
  if (!imports('child_process') && permissions.programs) warn(where, 'declares "programs": true but doesn\'t import node:child_process');
  // File params (file: "read" | "write"): what a plugin declaring files: "workflow" gets opened
  // for a step, so one that declares it has to mark them (tipeline plugin-permissions.md).
  const marks = Object.entries(definition.params ?? {}).flatMap(([action, defs]) =>
    (Array.isArray(defs) ? defs : []).filter((d) => d?.file !== undefined).map((d) => ({ action, ...d }))
  );
  for (const mark of marks) {
    if (mark.file !== 'read' && mark.file !== 'write') error(where, `${mark.action}.${mark.name}: "file" must be "read" or "write"`);
  }
  if (permissions.files === 'workflow' && !marks.length) {
    error(where, 'declares "files": "workflow" but marks no param as a file (file: "read" | "write"), so it could open none');
  }
  if (marks.length && !permissions.files) error(where, 'marks params as files but declares no "files" permission');
  if (Array.isArray(permissions.network)) {
    for (const [, host] of code.matchAll(/const\s+[A-Z][A-Z0-9_]*\s*=\s*['`]https?:\/\/([^/'`:]+)/g)) {
      if (!permissions.network.some((pattern) => utils.hostMatches(pattern, host.toLowerCase()))) {
        error(where, `connects to ${host} (a URL constant in its code) but doesn't declare it in "tipeline.permissions.network"`);
      }
    }
  }
}

const PARAM_TYPES = ['string', 'number', 'boolean', 'date', 'html', 'variable'];
const RETURN_TYPES = ['any', 'string', 'number', 'boolean', 'object', 'array', 'date'];

const errors = [];
const warnings = [];
const rel = (file) => path.relative(ROOT, file);
const error = (where, message) => errors.push(`${where}: ${message}`);
const warn = (where, message) => warnings.push(`${where}: ${message}`);

const schemas = await loadSchemas();
// Plugin permissions are read with Tipeline's own rules (packages/utils), so the catalog and
// Core never disagree on what a declaration means.
const utils = await loadUtils();
if (!schemas) {
  warn('setup', `@tipeline/schemas not built at ${TIPELINE_REPO}/packages/schemas/dist — schema checks skipped (run npm run build there, or set TIPELINE_REPO)`);
}
const coreActions = schemas?.getGroupActionsMap?.() ?? null;

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

/** group → { actions: Set, schemas: { action: ZodType } } */
const pluginGroups = new Map();

for (const dir of pluginDirs()) {
  const where = rel(dir);
  const pkgFile = path.join(dir, 'package.json');
  // Hub installs run `npm install` after unpacking, which fails without one.
  if (!fs.existsSync(pkgFile)) {
    error(where, 'missing package.json (hub installs run npm install in the plugin folder)');
    continue;
  }
  const pkg = readJson(pkgFile);
  if (pkg.type !== 'module') error(where, 'package.json needs "type": "module"');
  if (!pkg.version) error(where, 'package.json needs a "version"');
  // Core installs packages with `npm ci`, which needs the lockfile, and refuses a plugin
  // with packages but no lockfile (so nobody gets versions that were never tested).
  const packages = ['dependencies', 'optionalDependencies'].flatMap((key) => Object.keys(pkg[key] ?? {}));
  if (packages.length && !['package-lock.json', 'npm-shrinkwrap.json'].some((f) => fs.existsSync(path.join(dir, f)))) {
    error(where, `lists npm packages (${packages.join(', ')}) but has no package-lock.json; run npm install in the plugin folder. Tipeline won't install it without one`);
  }
  if (pkg.scripts && ['preinstall', 'install', 'postinstall', 'prepare'].some((s) => pkg.scripts[s])) {
    warn(where, 'package.json has install scripts; Tipeline never runs them');
  }

  let definition;
  try {
    ({ definition } = await loadPlugin(dir));
  } catch (err) {
    error(where, `does not load: ${err.message}`);
    continue;
  }

  if (!definition.group || typeof definition.actions !== 'object') {
    error(where, 'must export { group, actions } — Core skips it otherwise');
    continue;
  }
  const { group } = definition;
  if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(group)) error(where, `group "${group}" should be letters and digits only`);
  if (coreActions?.[group]) error(where, `group "${group}" is a core group — Core won't load it`);
  if (pluginGroups.has(group)) error(where, `group "${group}" is also used by ${pluginGroups.get(group).where}`);

  for (const key of ['name', 'description', 'author', 'version']) {
    if (!definition[key]) error(where, `export is missing "${key}" (shown on the Plugins page and the hub)`);
  }
  if (definition.version && pkg.version && definition.version !== pkg.version) {
    error(where, `version ${definition.version} in index.mjs but ${pkg.version} in package.json`);
  }
  checkManifest(where, pkg, definition, fs.readFileSync(entryOf(dir), 'utf8'));
  if (definition.image && !/^https?:\/\//.test(definition.image) && !fs.existsSync(path.join(dir, definition.image))) {
    error(where, `image "${definition.image}" not found in the plugin folder`);
  }
  // Core (AssetService, the local hub) only takes these; an SVG would show nothing.
  const image = definition.image ?? imageFor('plugin', dir);
  if (image && !/^https?:\/\//.test(image) && !/\.(png|jpe?g|webp)$/i.test(image)) {
    error(where, `image "${path.basename(image)}" must be PNG, JPEG or WebP`);
  }
  if (image && !definition.image) {
    warn(where, `has ${path.basename(image)} but no image: '${path.basename(image)}' in index.mjs, so the Plugins page shows no icon`);
  }

  const actionNames = Object.keys(definition.actions);
  const actionSchemas = {};
  for (const name of actionNames) {
    const at = `${where} ${group}.${name}`;
    if (typeof definition.actions[name] !== 'function') error(at, 'action is not a function');
    if (!definition.params?.[name]) warn(at, 'no params — the builder shows no form and nothing is validated');
    if (!definition.docs?.[name]?.description) warn(at, 'no docs description');
    if (!definition.returns?.[name]) warn(at, 'no returns type (treated as any)');
    else if (!RETURN_TYPES.includes(definition.returns[name])) error(at, `returns "${definition.returns[name]}" is not one of ${RETURN_TYPES.join(', ')}`);

    const defs = definition.params?.[name] ?? [];
    const seen = new Set();
    for (const def of defs) {
      if (!def.name) error(at, 'a param has no name');
      if (seen.has(def.name)) error(at, `param "${def.name}" is listed twice`);
      seen.add(def.name);
      if (!PARAM_TYPES.includes(def.type)) error(at, `param "${def.name}" has type "${def.type}" (one of ${PARAM_TYPES.join(', ')})`);
      if (def.enum && def.default !== undefined && !def.enum.includes(def.default)) {
        error(at, `param "${def.name}" default "${def.default}" is not in its enum`);
      }
      if (def.enum && def.type !== 'string') error(at, `param "${def.name}": enum only works on string params`);
    }
    if (schemas && definition.params?.[name]) {
      try {
        actionSchemas[name] = schemas.buildPluginSchema(defs, definition.rules?.[name]);
      } catch (err) {
        error(at, `params don't build into a schema: ${err.message}`);
      }
    }

    // The docs example is what people copy from the builder, so it must pass too.
    const example = definition.docs?.[name]?.example;
    if (example) {
      let steps;
      try {
        steps = [yaml.load(example)].flat();
      } catch (err) {
        error(at, `docs example is not valid YAML: ${err.message}`);
        steps = [];
      }
      const step = steps.find((s) => s?.group === group && s?.name === name);
      if (!step) error(at, `docs example has no "${group}.${name}" step`);
      const result = step && actionSchemas[name]?.safeParse(step.params ?? {});
      if (result && !result.success) {
        for (const issue of result.error.issues) error(at, `docs example ${issue.path.join('.')}: ${issue.message}`);
      }
    }
  }
  for (const section of ['params', 'docs', 'returns']) {
    for (const name of Object.keys(definition[section] ?? {})) {
      if (!actionNames.includes(name)) error(where, `${section}.${name} has no matching action`);
    }
  }
  for (const name of definition.cacheable ?? []) {
    if (!actionNames.includes(name)) error(where, `cacheable lists "${name}", which is not an action`);
  }

  pluginGroups.set(group, {
    where,
    identifier: path.basename(dir),
    actions: new Set(actionNames),
    schemas: actionSchemas,
    returns: definition.returns ?? {},
  });
}

// ---------------------------------------------------------------------------
// Workflows, apps and examples
// ---------------------------------------------------------------------------

// Steps can sit inside other steps (if/loop blocks), so walk everything.
function collectSteps(node, out = []) {
  if (Array.isArray(node)) {
    node.forEach((child) => collectSteps(child, out));
  } else if (node && typeof node === 'object') {
    if (typeof node.group === 'string' && typeof node.name === 'string') out.push(node);
    Object.values(node).forEach((child) => collectSteps(child, out));
  }
  return out;
}

/** An action's declared return type, the way Core's declaredReturnType works it out. */
function returnTypeOf(step) {
  const plugin = pluginGroups.get(String(step.group).replace(/^tipeline\//, ''));
  if (plugin) return plugin.returns[step.name];
  try {
    return schemas?.getValidation(step.group, step.name, 'runtime')?.returns;
  } catch {
    return undefined;
  }
}

/** Every variable declared anywhere in a pipeline (top level and inside blocks). */
function collectVariables(node, out = []) {
  if (Array.isArray(node)) {
    node.forEach((child) => collectVariables(child, out));
  } else if (node && typeof node === 'object') {
    if (Array.isArray(node.variables)) {
      for (const v of node.variables) if (v && typeof v.name === 'string') out.push(v);
    }
    Object.entries(node).forEach(([key, child]) => key !== 'variables' && collectVariables(child, out));
  }
  return out;
}

/** Checks a workflow's steps; returns the identifiers of the catalog plugins it uses. */
function checkSteps(where, doc) {
  const used = new Set();
  // Declared variable types, for the destination check Core makes before each step
  // (pipeline/Block.ts assertDestinationType): a step fails if its destination's
  // type isn't the action's declared return type.
  const variableTypes = new Map();
  for (const variable of collectVariables(doc.pipeline ?? {})) variableTypes.set(variable.name, variable.type);
  for (const step of collectSteps(doc.pipeline?.actions ?? [])) {
    const at = `${where} ${step.group}.${step.name}`;
    const destination = step.destination;
    if (typeof destination === 'string' && destination && !destination.startsWith('_global.')) {
      const expected = returnTypeOf(step);
      const found = variableTypes.get(destination);
      if (expected && expected !== 'any' && found && found !== expected) {
        error(at, `destination "${destination}" must be declared with type "${expected}" (found "${found}")`);
      }
    }
    // A step may name a plugin by its key: `tipeline/gmail` is this catalog's gmail. Another
    // namespace is another hub's plugin, which this catalog can't check or publish.
    const [namespace, plainGroup] = step.group.includes('/') ? step.group.split('/', 2) : [null, step.group];
    if (namespace && namespace !== 'tipeline') {
      error(at, `"${step.group}" names another hub's plugin; hub workflows here use this catalog's plugins ("${plainGroup}" or "tipeline/${plainGroup}")`);
      continue;
    }
    const plugin = pluginGroups.get(plainGroup);
    if (plugin) {
      used.add(plugin.identifier);
      if (!plugin.actions.has(step.name)) {
        error(at, `the ${plainGroup} plugin has no "${step.name}" action`);
        continue;
      }
      const result = plugin.schemas[step.name]?.safeParse(step.params ?? {});
      if (result && !result.success) {
        for (const issue of result.error.issues) {
          error(at, `${issue.path.join('.') || 'params'}: ${issue.message}`);
        }
      }
    } else if (coreActions) {
      if (!coreActions[step.group]) warn(at, `"${step.group}" is not a core group or a catalog plugin`);
      else if (!coreActions[step.group].includes(step.name)) error(at, `core group "${step.group}" has no "${step.name}" action`);
    }
  }
  return [...used];
}

const hubTaskIds = new Set(hubYamlItems().filter((i) => i.type === 'task').map((i) => identifierOf(i.file)));
const seenIds = new Map();
/** releaseKey(type, id) → { plugins, workflows } a hub item needs, for the release check. */
const needs = new Map();

for (const item of [...hubYamlItems(), ...exampleYamlItems()]) {
  const where = rel(item.file);
  let doc;
  try {
    doc = readYaml(item.file);
  } catch (err) {
    error(where, `YAML does not parse: ${err.message}`);
    continue;
  }

  if (item.type !== 'example') {
    const key = `${item.type}:${identifierOf(item.file)}`;
    if (seenIds.has(key)) error(where, `identifier "${identifierOf(item.file)}" is also used by ${seenIds.get(key)}`);
    seenIds.set(key, where);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(identifierOf(item.file))) {
      error(where, 'file name is the hub identifier — use lowercase-with-dashes');
    }
  }

  for (const key of ['name', 'description', 'version', 'author']) {
    if (!doc?.[key]) error(where, `missing "${key}"`);
  }

  if (item.type === 'app') {
    needs.set(releaseKey('app', identifierOf(item.file)), {
      workflows: Object.values(doc.workflows ?? {}).map((ref) => ref?.hub).filter((id) => typeof id === 'string'),
    });
    for (const [alias, ref] of Object.entries(doc.workflows ?? {})) {
      if (ref && typeof ref === 'object' && typeof ref.hub === 'string') {
        if (!hubTaskIds.has(ref.hub)) error(where, `workflow "${alias}" uses hub workflow "${ref.hub}", which is not in workflows/`);
      } else {
        error(where, `workflow "${alias}" must be { hub: <identifier> } — paths and installed identifiers don't exist on other machines`);
      }
    }
    continue;
  }

  if (!doc?.pipeline?.actions?.length) error(where, 'pipeline.actions is empty');
  if (schemas?.taskSchema) {
    const result = schemas.taskSchema.safeParse(doc);
    if (!result.success) {
      for (const issue of result.error.issues.slice(0, 5)) {
        error(where, `${issue.path.join('.') || 'workflow'}: ${issue.message}`);
      }
    }
  }
  const plugins = checkSteps(where, doc);
  if (item.type === 'task') needs.set(releaseKey('task', identifierOf(item.file)), { plugins });
}

// ---------------------------------------------------------------------------
// Hub listings
// ---------------------------------------------------------------------------

const listed = [
  ...pluginDirs().map((dir) => ['plugin', path.basename(dir)]),
  ...hubYamlItems().map(({ type, file }) => [type, identifierOf(file)]),
];
for (const [type, identifier] of listed) {
  for (const problem of listingProblems(type, identifier)) error(`listing ${identifier}`, problem);
}
for (const [folder, type] of [['plugins', 'plugin'], ['workflows', 'task'], ['apps', 'app']]) {
  const dir = path.join(ROOT, 'listings', folder);
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!name.startsWith('.') && !listed.some(([t, id]) => t === type && id === name)) {
      error(`listings/${folder}/${name}`, 'no item with this identifier');
    }
  }
}

// ---------------------------------------------------------------------------
// Release list (hub-release.json)
// ---------------------------------------------------------------------------

try {
  const release = readRelease();
  const items = [
    ...pluginDirs().map((dir) => ({ type: 'plugin', identifier: path.basename(dir) })),
    ...hubYamlItems().map(({ type, file }) => ({ type, identifier: identifierOf(file) })),
  ];
  for (const problem of releaseProblems(release, items, needs)) error('hub-release.json', problem);
} catch (err) {
  error('hub-release.json', err.message);
}

// ---------------------------------------------------------------------------
// Signing keys (hub-keys.json)
// ---------------------------------------------------------------------------

try {
  readHubKeys();
} catch (err) {
  error('hub-keys.json', err.message);
}

// ---------------------------------------------------------------------------
// Featured list (hub-featured.json)
// ---------------------------------------------------------------------------

try {
  const items = [
    ...pluginDirs().map((dir) => ({ type: 'plugin', identifier: path.basename(dir) })),
    ...hubYamlItems().map(({ type, file }) => ({ type, identifier: identifierOf(file) })),
  ];
  for (const problem of featuredProblems(readFeatured(), items)) error('hub-featured.json', problem);
} catch (err) {
  error('hub-featured.json', err.message);
}

// ---------------------------------------------------------------------------
// Optional: Core's own validation
// ---------------------------------------------------------------------------

if (process.argv.includes('--cli')) {
  for (const item of [...hubYamlItems(), ...exampleYamlItems()].filter((i) => i.type !== 'app')) {
    const run = spawnSync('tipeline', ['workflow', 'validate', item.file], { encoding: 'utf8' });
    if (run.error) {
      error('cli', `could not run tipeline: ${run.error.message}`);
      break;
    }
    if (run.status !== 0) error(rel(item.file), `tipeline workflow validate failed:\n${(run.stdout + run.stderr).trim()}`);
  }
}

// ---------------------------------------------------------------------------

for (const line of warnings) console.log(`  warn   ${line}`);
for (const line of errors) console.log(`  error  ${line}`);
const plugins = pluginGroups.size;
const yamls = hubYamlItems().length + exampleYamlItems().length;
console.log(`\n${plugins} plugins, ${yamls} workflows/apps/examples: ${errors.length} errors, ${warnings.length} warnings`);
const strict = process.argv.includes('--strict');
process.exit(errors.length || (strict && warnings.length) ? 1 : 0);
