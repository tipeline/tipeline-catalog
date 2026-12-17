/**
 * Drush plugin — runs Drush on a Drupal site (status, cache rebuild, database
 * updates, deploy, config, cron, modules, security updates, logs, login links,
 * database dumps) and moves files to and from the server, for backup and
 * deploy workflows.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder to
 * ~/.tipeline/plugins/drush. No npm dependencies.
 *
 * Where Drush runs: the plugin never opens an SSH connection or reads keys.
 *
 *   - On a server: open the connection with Core's ssh.connect, keep it in a
 *     `sshConnection` variable and pass it as `connection: '{= connection =}'`
 *     (with {= =}: it's a live object, not text). Close it with ssh.close.
 *
 *       - group: ssh
 *         name: connect
 *         params:
 *           config:
 *             host: '{{ _env.DRUSH_SSH_HOST }}'
 *             username: '{{ _env.DRUSH_SSH_USER }}'
 *             privateKeyPath: '{{ _env.DRUSH_SSH_KEY_PATH }}'
 *         destination: connection
 *
 *   - On this computer: leave `connection` empty. Drush runs as a process
 *     (no shell) in `projectDir`; set `drushPath` to e.g. 'ddev drush' for DDEV.
 *
 *   - Through a Drush site alias: leave `connection` empty and set
 *     `alias: '@prod'`; the local Drush then reaches the site itself.
 *
 * `projectDir` is the Composer project folder (the one holding vendor/), and
 * `drushPath` defaults to vendor/bin/drush inside it. Every argument is
 * quoted before it reaches the remote shell, so values from a workflow can't
 * add commands.
 *
 * Usage in a task YAML: see plugins/drush/examples/drush-demo.yml
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`drush.${actionName}: "${name}" param is required`);
  }
  return value;
}

function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

// A list as an array, a JSON array string, or one item per line.
// Commas are not separators here: a Drush argument can contain them.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // not JSON — read it as lines
    }
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// POSIX shell quoting: words made only of safe characters stay readable,
// anything else goes in single quotes ('it'\''s').
// "a/b///" → "a/b". A loop, not /\/+$/, which is slow on long runs of slashes.
function trimTrailingSlashes(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') end--;
  return text.slice(0, end);
}

function shellQuote(word) {
  const text = String(word);
  if (/^[A-Za-z0-9_\-.,:/=@%+]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

function resolveLocalPath(target, task) {
  if (path.isAbsolute(target)) return target;
  const taskFilePath = task?.getFilePath?.();
  const base = taskFilePath ? path.dirname(taskFilePath) : process.cwd();
  return path.resolve(base, target);
}

// The ssh.connect result (a NodeSSH instance), or undefined to run locally.
function connectionOf(params, actionName) {
  const connection = params?.connection;
  if (connection === undefined || connection === null || connection === '') return undefined;
  if (typeof connection?.execCommand !== 'function') {
    throw new Error(
      `drush.${actionName}: "connection" must be the live connection from ssh.connect, passed as '{= connection =}' (with {= =}, not {{ }}). Leave it empty to run Drush on this computer.`
    );
  }
  return connection;
}

/**
 * Runs Drush with `args` and returns { stdout, stderr, code, command }.
 * Throws "Drush error: …" on a non-zero exit, unless `okCodes` lists the code.
 */
async function drushRun(params, task, actionName, args, { okCodes = [0] } = {}) {
  const projectDir = params?.projectDir ? String(params.projectDir).trim() : '';
  const drushPath = String(params?.drushPath || (projectDir ? 'vendor/bin/drush' : 'drush')).trim();
  const alias = params?.alias ? String(params.alias).trim() : '';
  const uri = params?.uri ? String(params.uri).trim() : '';

  if (alias && !alias.startsWith('@')) {
    throw new Error(`drush.${actionName}: "alias" must start with @, e.g. @prod`);
  }

  return runProgram(params, task, actionName, drushPath, [
    ...(alias ? [alias] : []),
    ...args,
    ...(uri ? [`--uri=${uri}`] : []),
    '--no-ansi',
  ], { okCodes, errorName: 'Drush', pathParam: 'drushPath' });
}

/**
 * Runs Composer in `projectDir` (for composer audit), the same way Drush runs:
 * over the SSH connection or as a local process. A site alias can't reach
 * Composer, so `projectDir` is required.
 */
async function composerRun(params, task, actionName, args, { okCodes = [0] } = {}) {
  if (!params?.projectDir || !String(params.projectDir).trim()) {
    throw new Error(
      `drush.${actionName}: "projectDir" param is required; this runs Composer in the project folder, which a site alias can't reach`
    );
  }
  const composerPath = String(params?.composerPath || 'composer').trim();
  return runProgram(params, task, actionName, composerPath, [...args, '--no-interaction', '--no-ansi'], {
    okCodes,
    errorName: 'Composer',
    pathParam: 'composerPath',
  });
}

/**
 * Runs `programPath` (a command, maybe with leading words like "ddev drush")
 * with `args` in `projectDir`, over the SSH connection or as a local process
 * (no shell). Returns { stdout, stderr, code, command }; throws
 * "<errorName> error: …" on an exit code not in `okCodes`.
 */
async function runProgram(params, task, actionName, programPath, args, { okCodes, errorName, pathParam }) {
  const connection = connectionOf(params, actionName);
  const projectDir = params?.projectDir ? String(params.projectDir).trim() : '';

  // "ddev drush" or "lando composer" are a program plus its first arguments.
  const program = programPath.split(/\s+/);
  const fullArgs = [...program.slice(1), ...args];
  const shown = [program[0], ...fullArgs].map(shellQuote).join(' ');

  let result;
  if (connection) {
    const cd = projectDir ? `cd ${shellQuote(projectDir)} && ` : '';
    const response = await connection.execCommand(`${cd}${shown}`);
    result = { stdout: response.stdout ?? '', stderr: response.stderr ?? '', code: response.code ?? 0 };
  } else {
    const cwd = projectDir ? resolveLocalPath(projectDir, task) : undefined;
    if (cwd && !fs.existsSync(cwd)) {
      throw new Error(`drush.${actionName}: "projectDir" ${cwd} doesn't exist on this computer`);
    }
    // A relative path like vendor/bin/drush is relative to the project.
    const bin =
      cwd && (program[0].includes('/') || program[0].includes('\\')) && !path.isAbsolute(program[0])
        ? path.join(cwd, program[0])
        : program[0];
    result = await new Promise((resolve, reject) => {
      execFile(bin, fullArgs, { cwd, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          // The program couldn't start at all (ENOENT, EACCES, …).
          reject(
            new Error(
              `drush.${actionName}: couldn't run "${bin}" (${error.code ?? error.message}). Check "${pathParam}" and "projectDir", or pass an SSH "connection".`
            )
          );
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), code: error ? error.code : 0 });
      });
    });
  }

  result.stdout = stripAnsi(result.stdout);
  result.stderr = stripAnsi(result.stderr);
  result.command = shown;

  // okCodes: a list, or a function for programs whose exit code carries data.
  const ok = typeof okCodes === 'function' ? okCodes(result.code) : okCodes.includes(result.code);
  if (!ok) {
    const message = (result.stderr.trim() || result.stdout.trim() || '(no output)').split('\n').slice(-15).join('\n');
    const error = new Error(`${errorName} error: ${shown} exited with code ${result.code} - ${message}`);
    error.code = result.code;
    throw error;
  }
  return result;
}

// Drush's own messages ([success] …) go to stderr; command output to stdout.
function outputOf(result) {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}

// Reads --format=json output. Drush prints nothing at all when there's
// nothing to list ("No differences", "No database updates required").
/**
 * Creates the folder `file` goes in, when it's missing. Core's file grants
 * ("files": "workflow") cover the file itself when its folder exists, and the
 * folder when it doesn't; Node then refuses even stat or a recursive mkdir on
 * an existing folder outside the grant. So "access denied" means it's there.
 */
// Tipeline grants a plugin the file a step names, not its folder: write access starts at
// the first folder that has to be created, and Node refuses mkdirSync (even recursive) on
// an existing folder outside the grant. So a refusal means the folder is already there.
function ensureFolderFor(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch (error) {
    if (error.code !== 'ERR_ACCESS_DENIED') throw error;
  }
}

function parseJson(result, actionName) {
  const text = result.stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `drush.${actionName}: couldn't read Drush's output as JSON (${result.command}): ${text.slice(0, 300)}`
    );
  }
}

// Drush lists come back as objects keyed by id; workflows want arrays.
function rowsOf(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : Object.values(value);
}

const DRUPAL_ADVISORIES_URL = 'https://packages.drupal.org/8/security-advisories';

// The packages in the project's composer.lock (what's deployed), as
// [{ name, version }]. Read over the SSH connection or from this computer.
async function lockedPackages(params, task, actionName) {
  const projectDir = params?.projectDir ? String(params.projectDir).trim() : '';
  if (!projectDir) {
    throw new Error(
      `drush.${actionName}: "projectDir" param is required; it reads composer.lock in the project folder, which a site alias can't reach`
    );
  }
  const connection = connectionOf(params, actionName);
  let text;
  if (connection) {
    const response = await connection.execCommand(`cat ${shellQuote(`${trimTrailingSlashes(projectDir)}/composer.lock`)}`);
    if (response.code !== 0) {
      throw new Error(`drush.${actionName}: couldn't read composer.lock in ${projectDir} - ${(response.stderr || response.stdout || '').trim()}`);
    }
    text = response.stdout;
  } else {
    const file = path.join(resolveLocalPath(projectDir, task), 'composer.lock');
    if (!fs.existsSync(file)) throw new Error(`drush.${actionName}: ${file} doesn't exist`);
    text = fs.readFileSync(file, 'utf8');
  }
  let lock;
  try {
    lock = JSON.parse(text);
  } catch {
    throw new Error(`drush.${actionName}: composer.lock in ${projectDir} isn't valid JSON`);
  }
  return [...(lock.packages ?? []), ...(lock['packages-dev'] ?? [])].map(({ name, version }) => ({ name, version }));
}

// drupal.org's advisories for the given drupal/* packages, as
// { package: [advisory, …] }. Asked in batches to keep URLs short.
async function drupalAdvisories(names) {
  const advisories = {};
  for (let i = 0; i < names.length; i += 40) {
    const query = names.slice(i, i + 40).map((name) => `packages[]=${encodeURIComponent(name)}`).join('&');
    const response = await fetch(`${DRUPAL_ADVISORIES_URL}?${query}`, { headers: { Accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`drupal.org advisories API error: ${response.status} ${response.statusText} - ${(await response.text()).slice(0, 300)}`);
    }
    const found = (await response.json()).advisories;
    // An empty result comes back as [] rather than {}, and a package's list
    // may be an object keyed by index (a sparse PHP array).
    if (found && !Array.isArray(found)) {
      for (const [name, list] of Object.entries(found)) {
        advisories[name] = Array.isArray(list) ? list : Object.values(list ?? {});
      }
    }
  }
  return advisories;
}

// Composer-style versions: "10.4.1", "v7.4.8", "2.0.0-beta28", "1.0.0-rc1".
// Returns null for branches ("dev-2.x", "2.0.x-dev"), which can't be compared.
const STABILITY = { dev: 0, alpha: 1, a: 1, beta: 2, b: 2, rc: 3, stable: 4, patch: 5, pl: 5, p: 5 };
function parseVersion(text) {
  const match = /^v?(\d+(?:\.\d+){0,3})(?:[-.]?(dev|alpha|a|beta|b|rc|patch|pl|p)\.?(\d*))?$/i.exec(String(text ?? '').trim());
  if (!match) return null;
  const numbers = match[1].split('.').map(Number);
  while (numbers.length < 4) numbers.push(0);
  const stability = STABILITY[(match[2] ?? 'stable').toLowerCase()];
  return {
    numbers,
    stability,
    stabilityNumber: Number(match[3] || 0),
    given: match[1].split('.').length,
    explicit: Boolean(match[2]),
  };
}

function compareVersions(a, b) {
  for (let i = 0; i < 4; i++) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  }
  return a.stability - b.stability || a.stabilityNumber - b.stabilityNumber;
}

// One term like ">=10.4.0", "< 11.1.9", "11.0.*", "^2.1", "~1.2" or "3.0.0".
function matchesTerm(version, term) {
  const wildcard = /^v?(\d+(?:\.\d+)*)\.(?:\*|x)$/i.exec(term);
  if (wildcard) {
    const prefix = wildcard[1].split('.').map(Number);
    return prefix.every((n, i) => version.numbers[i] === n);
  }
  if (term === '*') return true;
  const match = /^(<=|>=|<|>|==|=|!=|\^|~)?(.+)$/.exec(term);
  const target = parseVersion(match[2]);
  if (!target) return true; // unreadable: count it as affected rather than hide it
  const cmp = compareVersions(version, target);
  // As in Composer, a bare ">=6.3.0" or "<6.3.2" means from or before
  // 6.3.0-dev: 6.3.0-beta7 is ">=6.3.0" (so affected by ">=6.3.0 <6.3.2"),
  // and 6.3.2-beta1 isn't "<6.3.2". ^ and ~ start at -dev too.
  const fromDev = target.explicit ? cmp : compareVersions(version, { ...target, stability: 0, stabilityNumber: 0 });
  switch (match[1]) {
    case '<': return fromDev < 0;
    case '<=': return cmp <= 0;
    case '>': return cmp > 0;
    case '>=': return fromDev >= 0;
    case '!=': return cmp !== 0;
    case '^': {
      // ^1.2.3 → <2.0.0; ^0.3 → <0.4.0
      const upper = target.numbers[0] > 0 ? [target.numbers[0] + 1, 0, 0, 0] : [0, target.numbers[1] + 1, 0, 0];
      return fromDev >= 0 && compareVersions(version, { numbers: upper, stability: 0, stabilityNumber: 0 }) < 0;
    }
    case '~': {
      // ~1.2 → <2.0; ~1.2.3 → <1.3.0
      const keep = Math.max(target.given - 1, 1);
      const upper = target.numbers.map((n, i) => (i < keep - 1 ? n : i === keep - 1 ? n + 1 : 0));
      return fromDev >= 0 && compareVersions(version, { numbers: upper, stability: 0, stabilityNumber: 0 }) < 0;
    }
    default: return cmp === 0;
  }
}

// A Composer constraint: "||" (or "|") between alternatives, spaces or
// commas between terms that must all hold.
function satisfies(version, constraint) {
  return String(constraint)
    .split(/\s*\|\|?\s*/)
    .some((alternative) => {
      const terms = alternative.replace(/(<=|>=|<|>|==|=|!=)\s+/g, '$1').split(/[\s,]+/).filter(Boolean);
      return terms.length > 0 && terms.every((term) => matchesTerm(version, term));
    });
}

// "Webform - Moderately critical - Access bypass - SA-…" → "Moderately critical"
function drupalRisk(title) {
  return /\b(Highly critical|Moderately critical|Less critical|Not critical|Critical)\b/i.exec(String(title ?? ''))?.[1];
}

const SEVERITIES = ['Emergency', 'Alert', 'Critical', 'Error', 'Warning', 'Notice', 'Info', 'Debug'];

const CONNECTION_PARAM = {
  name: 'connection',
  type: 'variable',
  label: 'SSH Connection',
  description:
    "The connection from ssh.connect, as '{= connection =}'. Leave empty to run Drush on this computer (or through a site alias).",
};

const SITE_PARAMS = [
  CONNECTION_PARAM,
  {
    name: 'projectDir', file: 'read',
    type: 'string',
    label: 'Project Folder',
    description:
      "The Drupal Composer project folder (the one with vendor/), e.g. '/var/www/mysite'. On this computer, a relative path is relative to the workflow file.",
  },
  {
    name: 'drushPath',
    type: 'string',
    label: 'Drush Command',
    description:
      "How to call Drush. Default: 'vendor/bin/drush' when a project folder is set, else 'drush'. For DDEV: 'ddev drush'; Lando: 'lando drush'.",
  },
  {
    name: 'alias',
    type: 'string',
    label: 'Site Alias',
    description: "Optional Drush site alias, e.g. '@prod'.",
  },
  {
    name: 'uri',
    type: 'string',
    label: 'Site URI',
    description:
      "Optional --uri, e.g. 'https://example.com'. Needed for correct login links, and to pick a site in a multisite.",
  },
];

const REMOTE_PATH_PARAM = {
  name: 'remotePath',
  type: 'string',
  label: 'Remote Path',
  description: "Path on the server, e.g. '/home/deploy/backups/site.sql.gz'. Relative paths are relative to the SSH user's home folder.",
  required: true,
};

const site = "    connection: '{= connection =}'\n    projectDir: '{{ _env.DRUSH_PROJECT_DIR }}'\n";

export default {
  group: 'drush',
  name: 'Drush',
  description:
    'Runs Drush on a Drupal site over SSH or locally: status, cache rebuild, updates, deploy, config, cron, modules, security updates, logs, login links, database dumps and file transfer.',
  author: 'Tipeline',
  version: '1.0.6',
  image: 'image.png',

  actions: {
    async status(params, task) {
      const result = await drushRun(params, task, 'status', ['core:status', '--format=json']);
      const status = parseJson(result, 'status') ?? {};
      // core:status includes the database password; a workflow never needs it,
      // and a step's result is kept in the run history, so it's left out.
      if (status && typeof status === 'object') delete status['db-password'];
      return status;
    },

    async cacheRebuild(params, task) {
      const result = await drushRun(params, task, 'cacheRebuild', ['cache:rebuild']);
      return { ok: true, output: outputOf(result) };
    },

    async updateDb(params, task) {
      // List the pending updates first, so the workflow learns what ran.
      const pendingResult = await drushRun(params, task, 'updateDb', ['updatedb:status', '--format=json']);
      const pending = rowsOf(parseJson(pendingResult, 'updateDb')).map((row) => ({
        module: row.module,
        updateId: String(row.update_id ?? ''),
        type: row.type,
        description: row.description,
      }));
      if (!pending.length) return { applied: [], output: 'No database updates required.' };
      const result = await drushRun(params, task, 'updateDb', ['updatedb', '--yes']);
      return { applied: pending, output: outputOf(result) };
    },

    async deploy(params, task) {
      // drush deploy = updatedb, config:import, cache:rebuild, deploy hooks.
      const result = await drushRun(params, task, 'deploy', ['deploy', '--yes']);
      return { ok: true, output: outputOf(result) };
    },

    async configStatus(params, task) {
      const result = await drushRun(params, task, 'configStatus', ['config:status', '--format=json']);
      return rowsOf(parseJson(result, 'configStatus')).map(({ name, state }) => ({ name, state }));
    },

    async configImport(params, task) {
      const args = ['config:import', '--yes'];
      if (isTrue(params?.partial)) args.push('--partial');
      const result = await drushRun(params, task, 'configImport', args);
      return { ok: true, output: outputOf(result) };
    },

    async configExport(params, task) {
      const result = await drushRun(params, task, 'configExport', ['config:export', '--yes']);
      return { ok: true, output: outputOf(result) };
    },

    async cronRun(params, task) {
      const result = await drushRun(params, task, 'cronRun', ['core:cron']);
      return { ok: true, output: outputOf(result) };
    },

    async maintenanceMode(params, task) {
      // YAML reads a bare on/off as true/false.
      const raw = params?.mode;
      const mode = raw === true ? 'on' : raw === false ? 'off' : String(raw || 'status');
      if (!['on', 'off', 'status'].includes(mode)) {
        throw new Error('drush.maintenanceMode: "mode" must be on, off or status');
      }
      // state:set/get works on every Drush version (maint:set only from 13).
      if (mode !== 'status') {
        await drushRun(params, task, 'maintenanceMode', [
          'state:set',
          'system.maintenance_mode',
          mode === 'on' ? '1' : '0',
          '--input-format=integer',
        ]);
      }
      const result = await drushRun(params, task, 'maintenanceMode', [
        'state:get',
        'system.maintenance_mode',
        '--format=json',
      ]);
      // Drush 13.7 wraps the value in an object ({"system.maintenance_mode": 1});
      // older versions print it bare.
      let value = parseJson(result, 'maintenanceMode');
      if (value && typeof value === 'object' && 'system.maintenance_mode' in value) value = value['system.maintenance_mode'];
      return { maintenanceMode: value === 1 || value === '1' || value === true };
    },

    async listModules(params, task) {
      const status = String(params?.status || 'enabled');
      const type = String(params?.type || 'module');
      const args = ['pm:list', '--format=json', `--type=${type}`];
      if (status !== 'all') args.push(`--status=${status}`);
      if (isTrue(params?.noCore)) args.push('--no-core');
      const result = await drushRun(params, task, 'listModules', args);
      return rowsOf(parseJson(result, 'listModules')).map((row) => ({
        name: row.name,
        // display_name looks like "Block (block)"; keep just the label.
        label: String(row.display_name ?? '').replace(/\s*\([^)]*\)\s*$/, ''),
        package: row.package,
        type: row.type,
        status: String(row.status ?? '').toLowerCase(),
        version: row.version ?? null,
        path: row.path,
      }));
    },

    async securityCheck(params, task) {
      const scope = String(params?.scope || 'drupal');
      if (!['drupal', 'all'].includes(scope)) {
        throw new Error('drush.securityCheck: "scope" must be drupal or all');
      }

      // Drupal core and contrib: drupal.org's advisories, matched against
      // composer.lock here. Drush 13 dropped pm:security, and composer audit
      // doesn't always pick up drupal.org's advisories, so ask drupal.org.
      const packages = await lockedPackages(params, task, 'securityCheck');
      const drupalPackages = packages.filter(({ name }) => name?.startsWith('drupal/'));
      const advisories = await drupalAdvisories(drupalPackages.map(({ name }) => name));
      const updates = [];
      const unchecked = [];
      for (const { name, version } of drupalPackages) {
        const parsed = parseVersion(version);
        if (!parsed) {
          if (advisories[name]?.length) unchecked.push({ name, version });
          continue;
        }
        for (const advisory of advisories[name] ?? []) {
          if (!satisfies(parsed, advisory.affectedVersions)) continue;
          const risk = drupalRisk(advisory.title);
          updates.push({
            name,
            project: name.slice('drupal/'.length),
            version,
            title: advisory.title,
            ...(risk ? { severity: risk } : {}),
            affectedVersions: advisory.affectedVersions,
            ...(advisory.cve ? { cve: advisory.cve } : {}),
            link: advisory.link,
            advisoryId: advisory.advisoryId,
            ...(advisory.reportedAt ? { reportedAt: advisory.reportedAt } : {}),
          });
        }
      }

      // scope: all adds composer audit's findings for the PHP libraries
      // (Symfony, Guzzle, Twig, …). Its exit code says what it found: 1–3
      // since Composer 2.8, the number of advisories before (2.7 exits 23
      // for 23), so any code goes and the JSON report decides.
      if (scope === 'all') {
        const result = await composerRun(params, task, 'securityCheck', ['audit', '--format=json', '--locked'], {
          okCodes: () => true,
        });
        const report = parseJson(result, 'securityCheck');
        if (!report || typeof report !== 'object' || !('advisories' in report)) {
          const message = (result.stderr.trim() || result.stdout.trim() || '(no output)').split('\n').slice(-15).join('\n');
          throw new Error(`Composer error: ${result.command} exited with code ${result.code} - ${message}`);
        }
        const versions = Object.fromEntries(packages.map(({ name, version }) => [name, version]));
        // Composer also reports drupal.org's advisories, under Packagist ids:
        // skip those already listed (same id, link or CVE for the package).
        const keys = (update) => [
          update.advisoryId,
          update.link && `${update.name} ${update.link}`,
          update.cve && `${update.name} ${update.cve}`,
        ].filter(Boolean);
        const seen = new Set(updates.flatMap(keys));
        // Each package's advisories are a list, or an object keyed by index
        // when Composer filtered some out (PHP's json_encode of a sparse array).
        const reported = Object.values(report.advisories ?? {}).flatMap((list) =>
          Array.isArray(list) ? list : Object.values(list ?? {})
        );
        for (const advisory of reported) {
          const candidate = { name: advisory.packageName, advisoryId: advisory.advisoryId, link: advisory.link, cve: advisory.cve };
          if (keys(candidate).some((key) => seen.has(key))) continue;
          for (const key of keys(candidate)) seen.add(key);
          updates.push({
            name: advisory.packageName,
            ...(versions[advisory.packageName] ? { version: versions[advisory.packageName] } : {}),
            title: advisory.title,
            ...(advisory.severity ? { severity: advisory.severity } : {}),
            affectedVersions: advisory.affectedVersions,
            ...(advisory.cve ? { cve: advisory.cve } : {}),
            link: advisory.link,
            advisoryId: advisory.advisoryId,
          });
        }
      }

      // One line per package, for messages and reports.
      const byPackage = new Map();
      for (const update of updates) {
        const entry = byPackage.get(update.name) ?? { name: update.name, version: update.version, advisories: 0 };
        entry.advisories += 1;
        byPackage.set(update.name, entry);
      }
      return {
        secure: updates.length === 0,
        packages: [...byPackage.values()],
        updates,
        ...(unchecked.length ? { unchecked } : {}),
      };
    },

    async watchdogShow(params, task) {
      const count = Math.min(Math.max(Number(params?.count) || 50, 1), 1000);
      const args = ['watchdog:show', '--format=json', `--count=${count}`];
      if (params?.severity) {
        if (!SEVERITIES.includes(params.severity)) {
          throw new Error(`drush.watchdogShow: "severity" must be one of ${SEVERITIES.join(', ')}`);
        }
        // --severity-min includes everything at least this bad.
        args.push(`--severity-min=${params.severity}`);
      }
      if (params?.type) args.push(`--type=${params.type}`);
      if (params?.search) args.push(`--filter=${params.search}`);
      const result = await drushRun(params, task, 'watchdogShow', args);
      return rowsOf(parseJson(result, 'watchdogShow')).map((row) => ({
        id: String(row.wid ?? ''),
        date: row.date,
        type: row.type,
        severity: row.severity,
        message: row.message,
        ...(row.username !== undefined ? { username: row.username } : {}),
      }));
    },

    async userLogin(params, task) {
      const args = ['user:login', '--no-browser'];
      if (params?.name) args.push(`--name=${params.name}`);
      else if (params?.uid) args.push(`--uid=${params.uid}`);
      if (params?.redirect) args.push(String(params.redirect));
      const result = await drushRun(params, task, 'userLogin', args);
      const url = result.stdout.trim().split('\n').pop()?.trim() ?? '';
      if (!/^https?:\/\//.test(url)) {
        throw new Error(
          `drush.userLogin: Drush gave "${url}" instead of a link. Set "uri" to the site's address, e.g. https://example.com`
        );
      }
      return url;
    },

    async sqlDump(params, task) {
      // A relative file is relative to the project folder (Drush itself would
      // read it relative to the Drupal web root, which surprises people).
      let file = params?.resultFile ? String(params.resultFile).trim() : 'auto';
      const remote = Boolean(connectionOf(params, 'sqlDump'));
      if (file !== 'auto' && params?.projectDir) {
        const isAbs = remote ? file.startsWith('/') : path.isAbsolute(file);
        if (!isAbs) {
          file = remote
            ? path.posix.join(String(params.projectDir), file)
            : path.join(resolveLocalPath(String(params.projectDir), task), file);
        }
      }
      const gzip = params?.gzip === undefined || params?.gzip === '' ? true : isTrue(params.gzip);
      const args = ['sql:dump', `--result-file=${file}`];
      if (gzip) args.push('--gzip');
      // Cache, session and log tables: keep their structure, skip their rows.
      if (params?.skipCacheTables === undefined || params?.skipCacheTables === '' || isTrue(params.skipCacheTables)) {
        args.push('--structure-tables-list=cache,cache_*,sessions,watchdog');
      }
      const result = await drushRun(params, task, 'sqlDump', args);
      const output = outputOf(result);
      // "Database dump saved to /path/to/file.sql.gz"
      let savedTo = output.match(/saved to\s+(\S+)/i)?.[1]?.replace(/[.,;]+$/, '');
      if (!savedTo && file !== 'auto') savedTo = gzip && !file.endsWith('.gz') ? `${file}.gz` : file;
      if (!savedTo) {
        throw new Error(`drush.sqlDump: the dump ran but Drush didn't say where it saved it: ${output}`);
      }
      return { path: savedTo, gzip, output };
    },

    async run(params, task) {
      const command = String(requireParam(params, 'command', 'run')).trim();
      if (/\s/.test(command)) {
        throw new Error(
          'drush.run: "command" is just the command name (e.g. pm:list); put its arguments and options in "args", one per line'
        );
      }
      const args = [command, ...parseList(params?.args)];
      const json = isTrue(params?.json);
      if (json && !args.some((arg) => arg.startsWith('--format'))) args.push('--format=json');
      if (isTrue(params?.yes)) args.push('--yes');
      const result = await drushRun(params, task, 'run', args);
      return json
        ? (parseJson(result, 'run') ?? null)
        : { stdout: result.stdout.trim(), stderr: result.stderr.trim(), code: result.code };
    },

    async download(params, task) {
      const connection = connectionOf(params, 'download');
      if (!connection) {
        throw new Error('drush.download: needs an SSH "connection" from ssh.connect; on this computer, use the file actions instead');
      }
      const remotePath = String(requireParam(params, 'remotePath', 'download'));
      const overwrite = isTrue(params?.overwrite);

      let localPath;
      if (params?.localPath) {
        localPath = resolveLocalPath(String(params.localPath), task);
        // A folder means "keep the server's file name".
        if (fs.existsSync(localPath) && fs.statSync(localPath).isDirectory()) {
          localPath = path.join(localPath, path.posix.basename(remotePath));
        }
        if (fs.existsSync(localPath) && !overwrite) {
          throw new Error(`drush.download: ${localPath} already exists. Pick another "localPath" or turn on "overwrite".`);
        }
        ensureFolderFor(localPath);
      }

      const target = localPath ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tipeline-drush-')), 'file');
      await connection.getFile(target, remotePath);
      const size = fs.statSync(target).size;

      if (isTrue(params?.deleteRemote)) {
        const response = await connection.execCommand(`rm -f -- ${shellQuote(remotePath)}`);
        if (response.code) {
          throw new Error(`drush.download: downloaded, but couldn't delete ${remotePath} on the server: ${response.stderr}`);
        }
      }

      if (localPath) return { path: localPath, remotePath, size };
      // No local path: hand the file back as a data: URI.
      const data = fs.readFileSync(target);
      fs.rmSync(path.dirname(target), { recursive: true, force: true });
      return `data:application/octet-stream;base64,${data.toString('base64')}`;
    },

    async upload(params, task) {
      const connection = connectionOf(params, 'upload');
      if (!connection) {
        throw new Error('drush.upload: needs an SSH "connection" from ssh.connect');
      }
      const localPath = resolveLocalPath(String(requireParam(params, 'localPath', 'upload')), task);
      const remotePath = String(requireParam(params, 'remotePath', 'upload'));
      if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) {
        throw new Error(`drush.upload: ${localPath} isn't a file on this computer`);
      }
      if (!isTrue(params?.overwrite)) {
        const check = await connection.execCommand(`test -e ${shellQuote(remotePath)}`);
        if (check.code === 0) {
          throw new Error(`drush.upload: ${remotePath} already exists on the server. Pick another "remotePath" or turn on "overwrite".`);
        }
      }
      await connection.putFile(localPath, remotePath);
      return { path: localPath, remotePath, size: fs.statSync(localPath).size };
    },
  },

  params: {
    status: SITE_PARAMS,
    cacheRebuild: SITE_PARAMS,
    updateDb: SITE_PARAMS,
    deploy: SITE_PARAMS,
    configStatus: SITE_PARAMS,
    configImport: [
      ...SITE_PARAMS,
      {
        name: 'partial',
        type: 'boolean',
        label: 'Partial',
        description: "Only add and change config; don't delete config that's missing from the files.",
      },
    ],
    configExport: SITE_PARAMS,
    cronRun: SITE_PARAMS,
    maintenanceMode: [
      ...SITE_PARAMS,
      {
        name: 'mode',
        type: 'string',
        label: 'Mode',
        enum: ['status', 'on', 'off'],
        default: 'status',
        description: 'Turn maintenance mode on or off, or just read it.',
      },
    ],
    listModules: [
      ...SITE_PARAMS,
      { name: 'status', type: 'string', label: 'Status', enum: ['enabled', 'disabled', 'all'], default: 'enabled' },
      { name: 'type', type: 'string', label: 'Type', enum: ['module', 'theme'], default: 'module' },
      { name: 'noCore', type: 'boolean', label: 'Leave Out Core', description: "Leave out Drupal core's own modules." },
    ],
    securityCheck: [
      ...SITE_PARAMS,
      {
        name: 'scope',
        type: 'string',
        label: 'Check',
        enum: ['drupal', 'all'],
        default: 'drupal',
        description:
          "drupal: Drupal core, modules and themes, from drupal.org's security advisories. all: also the PHP libraries (Symfony, Guzzle, Twig…), with composer audit.",
      },
      {
        name: 'composerPath',
        type: 'string',
        label: 'Composer Command',
        description: "Only for Check: all. How to call Composer in the project folder. Default: 'composer'. For DDEV: 'ddev composer'; Lando: 'lando composer'.",
      },
    ],
    watchdogShow: [
      ...SITE_PARAMS,
      { name: 'count', type: 'number', label: 'Count', default: 50, min: 1, max: 1000, description: 'How many entries, newest first.' },
      {
        name: 'severity',
        type: 'string',
        label: 'Minimum Severity',
        enum: SEVERITIES,
        description: 'Only entries at least this bad, e.g. Error gives Error, Critical, Alert and Emergency.',
      },
      { name: 'type', type: 'string', label: 'Type', description: "Only this message type, e.g. 'php' or 'cron'." },
      { name: 'search', type: 'string', label: 'Search', description: 'Only messages containing this text.' },
    ],
    userLogin: [
      ...SITE_PARAMS,
      { name: 'name', type: 'string', label: 'User Name', description: 'Account to log in as. Default: user 1.' },
      { name: 'uid', type: 'number', label: 'User ID', description: 'Account ID, used when no name is given.' },
      { name: 'redirect', type: 'string', label: 'Go To', description: "Path to open after logging in, e.g. 'admin/reports/status'." },
    ],
    sqlDump: [
      ...SITE_PARAMS,
      {
        name: 'resultFile',
        type: 'string',
        label: 'Dump File',
        description:
          "Where the dump goes on the site's machine, e.g. '../backups/site.sql' (relative to the project folder). Empty or 'auto': Drush picks a file under ~/drush-backups. With gzip, .gz is added.",
      },
      { name: 'gzip', type: 'boolean', label: 'Gzip', default: true },
      {
        name: 'skipCacheTables',
        type: 'boolean',
        label: 'Skip Cache Data',
        default: true,
        description: 'Dump the cache, sessions and watchdog tables without their rows. Much smaller; nothing of value is lost.',
      },
    ],
    run: [
      ...SITE_PARAMS,
      { name: 'command', type: 'string', label: 'Command', description: "The Drush command, e.g. 'pm:list' or 'sql:query'.", required: true },
      {
        name: 'args',
        type: 'variable',
        component: 'textarea',
        label: 'Arguments',
        description: "Arguments and options, one per line (or a list), e.g. '--type=module'. Each is quoted as one argument.",
      },
      { name: 'json', type: 'boolean', label: 'JSON Output', description: 'Add --format=json and return the parsed result.' },
      { name: 'yes', type: 'boolean', label: 'Answer Yes', description: 'Add --yes, for commands that ask for confirmation.' },
    ],
    download: [
      { ...CONNECTION_PARAM, required: true, description: "The connection from ssh.connect, as '{= connection =}'." },
      REMOTE_PATH_PARAM,
      {
        name: 'localPath', file: 'write',
        type: 'string',
        label: 'Save To',
        description:
          'File or folder on this computer; relative paths are relative to the workflow file. Empty: the file comes back as a data: URI (fine for small files only).',
      },
      { name: 'overwrite', type: 'boolean', label: 'Overwrite', description: 'Replace a local file with the same name.' },
      { name: 'deleteRemote', type: 'boolean', label: 'Delete From Server', description: 'Delete the file on the server once it has downloaded.' },
    ],
    upload: [
      { ...CONNECTION_PARAM, required: true, description: "The connection from ssh.connect, as '{= connection =}'." },
      { name: 'localPath', file: 'read', type: 'string', label: 'File', description: 'File on this computer; relative paths are relative to the workflow file.', required: true },
      REMOTE_PATH_PARAM,
      { name: 'overwrite', type: 'boolean', label: 'Overwrite', description: 'Replace a file with the same name on the server.' },
    ],
  },

  returns: {
    status: 'object',
    cacheRebuild: 'object',
    updateDb: 'object',
    deploy: 'object',
    configStatus: 'array',
    configImport: 'object',
    configExport: 'object',
    cronRun: 'object',
    maintenanceMode: 'object',
    listModules: 'array',
    securityCheck: 'object',
    watchdogShow: 'array',
    userLogin: 'string',
    sqlDump: 'object',
    run: 'any',
    download: 'any',
    upload: 'object',
  },

  docs: {
    status: {
      description:
        "Returns Drush's core:status as an object: drupal-version, php-version, db-status, bootstrap, site path, and so on. The database password is left out.",
      example: `- group: drush\n  name: status\n  params:\n${site}  destination: siteStatus`,
    },
    cacheRebuild: {
      description: 'Rebuilds all caches (drush cache:rebuild).',
      example: `- group: drush\n  name: cacheRebuild\n  params:\n${site}`,
    },
    updateDb: {
      description:
        'Runs pending database updates (drush updatedb) and returns the ones it ran in "applied", with module, update id and description. Does nothing when none are pending.',
      example: `- group: drush\n  name: updateDb\n  params:\n${site}  destination: updates`,
    },
    deploy: {
      description:
        'Runs drush deploy after new code is in place: database updates, config import, cache rebuild and deploy hooks, in that order.',
      example: `- group: drush\n  name: deploy\n  params:\n${site}`,
    },
    configStatus: {
      description:
        'Lists config that differs between the site and the exported config files, as { name, state } (Different, Only in DB, Only in sync dir). Empty when they match.',
      example: `- group: drush\n  name: configStatus\n  params:\n${site}  destination: configChanges`,
    },
    configImport: {
      description:
        'Imports the exported config files into the site (drush config:import), replacing the active config. With "partial", config missing from the files is kept.',
      example: `- group: drush\n  name: configImport\n  params:\n${site}`,
    },
    configExport: {
      description: "Exports the site's active config to the config files (drush config:export), overwriting them.",
      example: `- group: drush\n  name: configExport\n  params:\n${site}`,
    },
    cronRun: {
      description: "Runs the site's cron (drush core:cron).",
      example: `- group: drush\n  name: cronRun\n  params:\n${site}`,
    },
    maintenanceMode: {
      description:
        'Turns maintenance mode on or off, or reads it, and returns { maintenanceMode: true|false }. Visitors see the maintenance page while it is on; admins can still log in.',
      example: `- group: drush\n  name: maintenanceMode\n  params:\n${site}    mode: 'on'\n  destination: maintenance`,
    },
    listModules: {
      description: 'Lists modules or themes with name, label, package, status and version (drush pm:list).',
      example: `- group: drush\n  name: listModules\n  params:\n${site}    status: enabled\n    noCore: true\n  destination: modules`,
    },
    securityCheck: {
      description:
        'Checks Drupal core, modules and themes in composer.lock against drupal.org security advisories (SA-CORE, SA-CONTRIB) and returns { secure, packages: [{ name, version, advisories }], updates: [{ name, project, version, title, severity, affectedVersions, cve, link }] }. Set scope: all to add PHP library advisories from composer audit. Needs "projectDir" (a site alias is not enough).',
      example: `- group: drush\n  name: securityCheck\n  params:\n${site}  destination: security`,
    },
    watchdogShow: {
      description:
        'Returns recent log entries (drush watchdog:show), newest first, with id, date, type, severity and message. Filter by minimum severity, type or text.',
      example: `- group: drush\n  name: watchdogShow\n  params:\n${site}    severity: Error\n    count: 20\n  destination: errors`,
    },
    userLogin: {
      description:
        'Returns a one-time login link (drush user:login). Anyone with the link can log in as that user, so send it only to the person who needs it. Set "uri" for a correct address.',
      example: `- group: drush\n  name: userLogin\n  params:\n${site}    uri: 'https://example.com'\n    name: admin\n  destination: loginLink`,
    },
    sqlDump: {
      description:
        "Dumps the database to a file on the site's machine (drush sql:dump, gzipped, cache data left out) and returns { path }. Fetch it with download.",
      example: `- group: drush\n  name: sqlDump\n  params:\n${site}    resultFile: '../backups/site.sql'\n  destination: dump`,
    },
    run: {
      description:
        'Runs any Drush command with its arguments, one per line (each quoted, so values from a workflow are safe). Returns { stdout, stderr, code }, or the parsed result with "json".',
      example: `- group: drush\n  name: run\n  params:\n${site}    command: 'sql:query'\n    args:\n      - 'SELECT COUNT(*) FROM users'\n  destination: result`,
    },
    download: {
      description:
        'Downloads a file from the server over the SSH connection (e.g. a dump from sqlDump), optionally deleting it there afterwards. Never overwrites a local file unless "overwrite" is on.',
      example:
        "- group: drush\n  name: download\n  params:\n    connection: '{= connection =}'\n    remotePath: '{{ dump.path }}'\n    localPath: backups/\n    deleteRemote: true\n  destination: backupFile",
    },
    upload: {
      description: "Uploads a file to the server over the SSH connection. Never overwrites a file there unless \"overwrite\" is on.",
      example:
        "- group: drush\n  name: upload\n  params:\n    connection: '{= connection =}'\n    localPath: backups/site.sql.gz\n    remotePath: '/home/deploy/site.sql.gz'",
    },
  },
};
