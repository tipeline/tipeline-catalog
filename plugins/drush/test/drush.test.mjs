import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mockFetch, tempDir } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;

// A stand-in for the NodeSSH object ssh.connect returns. reply(command)
// gives { stdout, stderr, code } for each command.
function fakeConnection(reply = () => ({})) {
  const commands = [];
  const files = { got: [], put: [] };
  return {
    commands,
    files,
    async execCommand(command) {
      commands.push(command);
      const r = (await reply(command)) ?? {};
      return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.code ?? 0 };
    },
    async getFile(local, remote) {
      files.got.push({ local, remote });
      fs.writeFileSync(local, 'dump-bytes');
    },
    async putFile(local, remote) {
      files.put.push({ local, remote });
    },
  };
}

const remote = (connection, extra = {}) => ({ connection, projectDir: '/var/www/my site', ...extra });

test('commands run in the project folder with vendor/bin/drush, quoted', async () => {
  const connection = fakeConnection(() => ({ stdout: '{"drupal-version":"11.1.0","db-status":"Connected"}' }));
  const result = await actions.status(remote(connection));
  assert.equal(connection.commands[0], "cd '/var/www/my site' && vendor/bin/drush core:status --format=json --no-ansi");
  assert.equal(result['drupal-version'], '11.1.0');
});

test('status leaves out the database password', async () => {
  const connection = fakeConnection(() => ({ stdout: '{"drupal-version":"11.1.0","db-username":"drupal","db-password":"s3cret"}' }));
  const result = await actions.status(remote(connection));
  assert.equal(result['db-username'], 'drupal');
  assert.equal('db-password' in result, false);
});

test('alias, uri and a custom drush command go in the right places', async () => {
  const connection = fakeConnection();
  await actions.cacheRebuild({ connection, alias: '@prod', uri: 'https://example.com', drushPath: 'ddev drush' });
  assert.equal(connection.commands[0], 'ddev drush @prod cache:rebuild --uri=https://example.com --no-ansi');
});

test('run quotes every argument so workflow values cannot add commands', async () => {
  const connection = fakeConnection(() => ({ stdout: '3' }));
  const result = await actions.run(remote(connection, { command: 'sql:query', args: "SELECT 1; rm -rf /\nit's" }));
  assert.equal(
    connection.commands[0],
    "cd '/var/www/my site' && vendor/bin/drush sql:query 'SELECT 1; rm -rf /' 'it'\\''s' --no-ansi"
  );
  assert.deepEqual(result, { stdout: '3', stderr: '', code: 0 });
});

test('run takes a list, adds --format=json and --yes, and rejects a command with spaces', async () => {
  const connection = fakeConnection(() => ({ stdout: '[{"a":1}]' }));
  const result = await actions.run(remote(connection, { command: 'pm:list', args: ['--type=module'], json: 'true', yes: true }));
  assert.match(connection.commands[0], /pm:list --type=module --format=json --yes --no-ansi$/);
  assert.deepEqual(result, [{ a: 1 }]);
  await assert.rejects(actions.run(remote(connection, { command: 'pm:list --type=module' })), /just the command name/);
});

test('a non-zero exit throws with the command and stderr', async () => {
  const connection = fakeConnection(() => ({ code: 1, stderr: '[error] Drupal bootstrap failed.' }));
  await assert.rejects(
    actions.cacheRebuild(remote(connection)),
    /^Error: Drush error: vendor\/bin\/drush cache:rebuild --no-ansi exited with code 1 - \[error\] Drupal bootstrap failed\.$/
  );
});

test('a connection passed as text explains how to pass it', async () => {
  await assert.rejects(actions.status({ connection: '[object Object]' }), /'\{= connection =\}'/);
});

test('updateDb lists pending updates, runs them, and skips when there are none', async () => {
  const pending = { system_update_11100: { module: 'system', update_id: 11100, type: 'hook_update_n', description: 'Fix x' } };
  const connection = fakeConnection((cmd) => (cmd.includes('updatedb:status') ? { stdout: JSON.stringify(pending) } : { stderr: '[success] Finished.' }));
  const result = await actions.updateDb(remote(connection));
  assert.equal(connection.commands.length, 2);
  assert.match(connection.commands[1], /updatedb --yes/);
  assert.deepEqual(result.applied, [{ module: 'system', updateId: '11100', type: 'hook_update_n', description: 'Fix x' }]);

  const none = fakeConnection(() => ({ stderr: '[success] No pending updates.' }));
  const empty = await actions.updateDb(remote(none));
  assert.equal(none.commands.length, 1);
  assert.deepEqual(empty.applied, []);
});

test('configStatus and listModules turn keyed objects into arrays', async () => {
  const connection = fakeConnection((cmd) =>
    cmd.includes('config:status')
      ? { stdout: '{"system.site":{"name":"system.site","state":"Different"}}' }
      : { stdout: '{"block":{"package":"Core","display_name":"Block (block)","name":"block","type":"module","path":"core/modules/block","status":"Enabled","version":"11.1.0"}}' }
  );
  assert.deepEqual(await actions.configStatus(remote(connection)), [{ name: 'system.site', state: 'Different' }]);
  const modules = await actions.listModules(remote(connection, { noCore: true }));
  assert.match(connection.commands[1], /pm:list --format=json --type=module --status=enabled --no-core/);
  assert.deepEqual(modules[0], {
    name: 'block', label: 'Block', package: 'Core', type: 'module', status: 'enabled', version: '11.1.0', path: 'core/modules/block',
  });
  const empty = fakeConnection(() => ({ stderr: '[notice] No differences between DB and sync directory.' }));
  assert.deepEqual(await actions.configStatus(remote(empty)), []);
});

test('maintenanceMode sets the state and reads it back; bare YAML on/off works', async () => {
  const connection = fakeConnection((cmd) => (cmd.includes('state:get') ? { stdout: '1' } : {}));
  const result = await actions.maintenanceMode(remote(connection, { mode: true }));
  assert.match(connection.commands[0], /state:set system.maintenance_mode 1 --input-format=integer/);
  assert.deepEqual(result, { maintenanceMode: true });
  await assert.rejects(actions.maintenanceMode(remote(connection, { mode: 'maybe' })), /on, off or status/);
});

test('maintenanceMode reads the object Drush 13.7 prints', async () => {
  const on = fakeConnection((cmd) => (cmd.includes('state:get') ? { stdout: '{\n    "system.maintenance_mode": 1\n}' } : {}));
  assert.deepEqual(await actions.maintenanceMode(remote(on, { mode: 'on' })), { maintenanceMode: true });
  const off = fakeConnection((cmd) => (cmd.includes('state:get') ? { stdout: '{"system.maintenance_mode": 0}' } : {}));
  assert.deepEqual(await actions.maintenanceMode(remote(off, { mode: 'status' })), { maintenanceMode: false });
  const unset = fakeConnection((cmd) => (cmd.includes('state:get') ? { stdout: '{"system.maintenance_mode": null}' } : {}));
  assert.deepEqual(await actions.maintenanceMode(remote(unset, { mode: 'status' })), { maintenanceMode: false });
});

const LOCK = JSON.stringify({
  packages: [
    { name: 'drupal/core', version: '11.3.5' },
    { name: 'drupal/leaflet', version: '10.4.4' },
    { name: 'drupal/webform', version: '6.3.0-beta7' },
    { name: 'drupal/simple_sitemap', version: '4.2.3' },
    { name: 'drupal/views_bootstrap', version: '5.x-dev' },
    { name: 'symfony/yaml', version: 'v7.4.8' },
  ],
  'packages-dev': [{ name: 'drupal/devel', version: '5.5.0' }],
});

const advisory = (packageName, affectedVersions, id, risk = 'Moderately critical') => ({
  advisoryId: id,
  packageName,
  title: `${packageName.slice(7)} - ${risk} - Cross site scripting - ${id}`,
  link: `https://www.drupal.org/${id.toLowerCase()}`,
  cve: null,
  affectedVersions,
  reportedAt: '2026-10-07 16:28:49',
});

const DRUPAL_ADVISORIES = {
  'drupal/core': [
    advisory('drupal/core', '>= 8.0.0 <8.9.19 || >= 9.1.0 <9.1.13 || >=9.2.0 <9.2.6', 'SA-CORE-2021-001'),
    advisory('drupal/core', '<10.5.12 || >=10.6.0 <10.6.11 || >=11.2.0 <11.2.14 || >=11.3.0 <11.3.12 || 11.0.* || 11.1.*', 'SA-CORE-2026-009', 'Critical'),
  ],
  'drupal/leaflet': [advisory('drupal/leaflet', '<10.4.13', 'SA-CONTRIB-2026-204')],
  'drupal/webform': [advisory('drupal/webform', '<6.2.12 || >=6.3.0 <6.3.1', 'SA-CONTRIB-2026-175')],
  'drupal/simple_sitemap': [advisory('drupal/simple_sitemap', '< 4.2.2', 'SA-CONTRIB-2023-001')],
  'drupal/views_bootstrap': [advisory('drupal/views_bootstrap', '<5.5.0', 'SA-CONTRIB-2024-001')],
};

test('securityCheck matches composer.lock against drupal.org advisories', async (t) => {
  const fetchMock = mockFetch(() => ({ json: { advisories: DRUPAL_ADVISORIES } }));
  t.after(() => fetchMock.restore());
  const connection = fakeConnection(() => ({ stdout: LOCK }));
  const result = await actions.securityCheck(remote(connection));

  assert.deepEqual(connection.commands, ["cat '/var/www/my site/composer.lock'"]);
  const url = fetchMock.calls[0].url;
  assert.equal(url.origin + url.pathname, 'https://packages.drupal.org/8/security-advisories');
  assert.deepEqual(url.searchParams.getAll('packages[]'), [
    'drupal/core', 'drupal/leaflet', 'drupal/webform', 'drupal/simple_sitemap', 'drupal/views_bootstrap', 'drupal/devel',
  ]);

  assert.equal(result.secure, false);
  assert.deepEqual(result.packages, [
    { name: 'drupal/core', version: '11.3.5', advisories: 1 },
    { name: 'drupal/leaflet', version: '10.4.4', advisories: 1 },
    // 6.3.0-beta7 is ">=6.3.0" the way Composer reads it (from 6.3.0-dev on).
    { name: 'drupal/webform', version: '6.3.0-beta7', advisories: 1 },
  ]);
  assert.deepEqual(result.updates[0], {
    name: 'drupal/core',
    project: 'core',
    version: '11.3.5',
    title: 'core - Critical - Cross site scripting - SA-CORE-2026-009',
    severity: 'Critical',
    affectedVersions: '<10.5.12 || >=10.6.0 <10.6.11 || >=11.2.0 <11.2.14 || >=11.3.0 <11.3.12 || 11.0.* || 11.1.*',
    link: 'https://www.drupal.org/sa-core-2026-009',
    advisoryId: 'SA-CORE-2026-009',
    reportedAt: '2026-10-07 16:28:49',
  });
  assert.equal(result.updates[1].severity, 'Moderately critical');
  // A dev branch can't be compared, so it's listed rather than guessed.
  assert.deepEqual(result.unchecked, [{ name: 'drupal/views_bootstrap', version: '5.x-dev' }]);
});

test('securityCheck reads constraints the way Composer does around pre-releases', async (t) => {
  const lock = JSON.stringify({
    packages: [
      { name: 'drupal/a', version: '6.3.2-beta1' }, // "<6.3.2" = before 6.3.2-dev: not affected
      { name: 'drupal/b', version: '2.0.0-rc1' }, // "^2.0" starts at 2.0.0-dev: affected
      { name: 'drupal/c', version: '1.5.0-beta2' }, // "<=1.5.0" is plain: affected
      { name: 'drupal/d', version: '3.1.0-alpha1' }, // ">=3.1.0-beta1" is explicit: not affected
    ],
  });
  const fetchMock = mockFetch(() => ({
    json: {
      advisories: {
        'drupal/a': [advisory('drupal/a', '<6.3.2', 'SA-CONTRIB-2026-001')],
        'drupal/b': [advisory('drupal/b', '^2.0', 'SA-CONTRIB-2026-002')],
        'drupal/c': [advisory('drupal/c', '<=1.5.0', 'SA-CONTRIB-2026-003')],
        'drupal/d': [advisory('drupal/d', '>=3.1.0-beta1 <3.1.2', 'SA-CONTRIB-2026-004')],
      },
    },
  }));
  t.after(() => fetchMock.restore());
  const result = await actions.securityCheck(remote(fakeConnection(() => ({ stdout: lock }))));
  assert.deepEqual(result.packages.map((p) => p.name), ['drupal/b', 'drupal/c']);
});

test('securityCheck: composer audit\'s copies of drupal.org advisories are left out', async (t) => {
  const original = DRUPAL_ADVISORIES['drupal/leaflet'][0];
  const audit = {
    advisories: {
      'drupal/leaflet': [
        // Same advisory under Packagist's id: same link.
        { ...original, advisoryId: 'PKSA-aaaa-bbbb-cccc' },
        // Same CVE, other link.
        { ...original, advisoryId: 'PKSA-dddd-eeee-ffff', link: 'https://example.com/x', cve: 'CVE-2026-9' },
      ],
    },
  };
  // drupal.org's copy knows the CVE, so the second one is a duplicate too.
  const fetchMock = mockFetch(() => ({ json: { advisories: { 'drupal/leaflet': [{ ...original, cve: 'CVE-2026-9' }] } } }));
  t.after(() => fetchMock.restore());
  const connection = fakeConnection((cmd) => (cmd.startsWith('cat ') ? { stdout: LOCK } : { code: 1, stdout: JSON.stringify(audit) }));
  const result = await actions.securityCheck(remote(connection, { scope: 'all' }));
  assert.deepEqual(result.updates.map((u) => u.advisoryId), ['SA-CONTRIB-2026-204']);
});

test('securityCheck: clean site reads a local lock, scope all adds composer audit, needs projectDir', async (t) => {
  const fetchMock = mockFetch(() => ({ json: { advisories: [] } }));
  t.after(() => fetchMock.restore());
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'composer.lock'), LOCK);
  assert.deepEqual(await actions.securityCheck({ projectDir: dir }), { secure: true, packages: [], updates: [] });

  const audit = {
    advisories: {
      'symfony/yaml': [
        { advisoryId: 'PKSA-1', packageName: 'symfony/yaml', title: 'YAML ReDoS', affectedVersions: '<7.4.12', severity: 'low', cve: 'CVE-2026-1', link: 'https://symfony.com/cve-2026-1' },
      ],
    },
    abandoned: [],
  };
  const connection = fakeConnection((cmd) => (cmd.startsWith('cat ') ? { stdout: LOCK } : { code: 1, stdout: JSON.stringify(audit) }));
  const result = await actions.securityCheck(remote(connection, { scope: 'all', composerPath: 'ddev composer' }));
  assert.equal(connection.commands[1], "cd '/var/www/my site' && ddev composer audit --format=json --locked --no-interaction --no-ansi");
  assert.deepEqual(result.updates, [
    { name: 'symfony/yaml', version: 'v7.4.8', title: 'YAML ReDoS', severity: 'low', affectedVersions: '<7.4.12', cve: 'CVE-2026-1', link: 'https://symfony.com/cve-2026-1', advisoryId: 'PKSA-1' },
  ]);

  // Composer 2.7 exits with the number of advisories, and may key a package's
  // list by index ({"1": {…}}); both still count.
  const sparse = { advisories: { 'symfony/yaml': { 1: audit.advisories['symfony/yaml'][0] } } };
  const old = fakeConnection((cmd) => (cmd.startsWith('cat ') ? { stdout: LOCK } : { code: 23, stdout: JSON.stringify(sparse) }));
  assert.deepEqual((await actions.securityCheck(remote(old, { scope: 'all' }))).updates, result.updates);
  // A real failure (no report) still throws, with Composer's message.
  const broken = fakeConnection((cmd) => (cmd.startsWith('cat ') ? { stdout: LOCK } : { code: 127, stderr: 'sh: composer: not found' }));
  await assert.rejects(actions.securityCheck(remote(broken, { scope: 'all' })), /Composer error: .*exited with code 127 - sh: composer: not found/);

  await assert.rejects(actions.securityCheck({ connection, alias: '@prod' }), /"projectDir" param is required/);
  await assert.rejects(actions.securityCheck(remote(connection, { scope: 'php' })), /drupal or all/);
  const missing = fakeConnection(() => ({ code: 1, stderr: 'cat: composer.lock: No such file or directory' }));
  await assert.rejects(actions.securityCheck(remote(missing)), /couldn't read composer.lock/);
});

test('watchdogShow filters by severity, type and text, and caps the count', async () => {
  const connection = fakeConnection(() => ({ stdout: '{"7":{"wid":"7","date":"21/Nov 10:00","type":"php","severity":"Error","message":"Oops"}}' }));
  const rows = await actions.watchdogShow(remote(connection, { severity: 'Error', type: 'php', search: 'Oops', count: 5000 }));
  assert.match(connection.commands[0], /watchdog:show --format=json --count=1000 --severity-min=Error --type=php --filter=Oops/);
  assert.deepEqual(rows, [{ id: '7', date: '21/Nov 10:00', type: 'php', severity: 'Error', message: 'Oops' }]);
  await assert.rejects(actions.watchdogShow(remote(connection, { severity: 'Bad' })), /must be one of/);
});

test('userLogin returns the link and explains a missing uri', async () => {
  const connection = fakeConnection(() => ({ stdout: 'https://example.com/user/reset/1/abc/def/login\n' }));
  assert.equal(await actions.userLogin(remote(connection, { name: 'admin' })), 'https://example.com/user/reset/1/abc/def/login');
  assert.match(connection.commands[0], /user:login --no-browser --name=admin/);
  const noUri = fakeConnection(() => ({ stdout: 'http://default/user/reset/1/abc/def/login' }));
  assert.ok(await actions.userLogin(remote(noUri)));
  const bad = fakeConnection(() => ({ stdout: '/user/reset/1/abc/def/login' }));
  await assert.rejects(actions.userLogin(remote(bad)), /Set "uri"/);
});

test('sqlDump resolves the file against the project folder and reads where Drush saved it', async () => {
  const connection = fakeConnection(() => ({ stderr: '[success] Database dump saved to /var/www/backups/site.sql.gz' }));
  const result = await actions.sqlDump(remote(connection, { resultFile: '../backups/site.sql' }));
  assert.match(
    connection.commands[0],
    /sql:dump --result-file=\/var\/www\/backups\/site.sql --gzip '--structure-tables-list=cache,cache_\*,sessions,watchdog'/
  );
  assert.equal(result.path, '/var/www/backups/site.sql.gz');
  assert.equal(result.gzip, true);

  const auto = fakeConnection(() => ({ stderr: 'Database dump saved to /home/u/drush-backups/db/20261121/db.sql.gz' }));
  const autoResult = await actions.sqlDump(remote(auto, { gzip: 'false', skipCacheTables: false }));
  assert.match(auto.commands[0], /sql:dump --result-file=auto --no-ansi$/);
  assert.equal(autoResult.path, '/home/u/drush-backups/db/20261121/db.sql.gz');
});

// Core runs the plugin under Node's permission model and, with "files":
// "workflow", grants the file when its folder exists (and the folder when it
// doesn't). Downloading must work both ways, run after run.
test('download works under Core\'s file grants, into an existing folder and a new one', () => {
  const pluginDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const dir = fs.realpathSync(tempDir());
  fs.mkdirSync(path.join(dir, 'backups'));
  const run = (file, grant) => {
    const script = `
      import fs from 'node:fs';
      const { default: plugin } = await import(${JSON.stringify(path.join(pluginDir, 'index.mjs'))});
      const connection = { getFile: async (local) => fs.writeFileSync(local, 'dump-bytes'), execCommand: async () => ({ code: 0 }) };
      const result = await plugin.actions.download({ connection, remotePath: '/tmp/site.sql.gz', localPath: ${JSON.stringify(file)} }, {});
      console.log(result.size);`;
    // Read on the file only; write on what the grant names (Core's PluginHosts.ts).
    const flags = ['--permission', `--allow-fs-read=${pluginDir}`, `--allow-fs-read=${file}`, ...grant.map((g) => `--allow-fs-write=${g}`)];
    return execFileSync(process.execPath, [...flags, '--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
  };
  // Existing folder: only the file is granted.
  const existing = path.join(dir, 'backups', 'site-1.sql.gz');
  assert.equal(run(existing, [existing]), '10');
  // Missing folder: the first missing folder is granted, as Core does.
  const fresh = path.join(dir, 'new', 'deeper', 'site-2.sql.gz');
  assert.equal(run(fresh, [path.join(dir, 'new'), path.join(dir, 'new') + '/*']), '10');
  assert.ok(fs.existsSync(fresh));
});

test('download saves into a folder, refuses to overwrite, and can delete the remote file', async () => {
  const dir = tempDir();
  const connection = fakeConnection();
  const task = { getFilePath: () => path.join(dir, 'workflow.yml') };
  const params = { connection, remotePath: '/tmp/site.sql.gz', localPath: 'backups/', deleteRemote: true };
  fs.mkdirSync(path.join(dir, 'backups'));

  const result = await actions.download(params, task);
  assert.equal(result.path, path.join(dir, 'backups', 'site.sql.gz'));
  assert.equal(result.size, 10);
  assert.equal(connection.commands[0], 'rm -f -- /tmp/site.sql.gz');

  await assert.rejects(actions.download(params, task), /already exists/);
  const dataUri = await actions.download({ connection, remotePath: '/tmp/x' }, task);
  assert.equal(dataUri, `data:application/octet-stream;base64,${Buffer.from('dump-bytes').toString('base64')}`);
  await assert.rejects(actions.download({ remotePath: '/tmp/x' }, task), /needs an SSH "connection"/);
});

test('upload checks the server first unless overwrite is on', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'hi');
  const exists = fakeConnection(() => ({ code: 0 }));
  await assert.rejects(actions.upload({ connection: exists, localPath: file, remotePath: 'a.txt' }), /already exists on the server/);

  const missing = fakeConnection(() => ({ code: 1 }));
  const result = await actions.upload({ connection: missing, localPath: file, remotePath: 'a.txt' });
  assert.equal(missing.commands[0], 'test -e a.txt');
  assert.deepEqual(missing.files.put, [{ local: file, remote: 'a.txt' }]);
  assert.equal(result.size, 2);
});

test('without a connection Drush runs locally, without a shell, in the project folder', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'vendor', 'bin'), { recursive: true });
  const fake = path.join(dir, 'vendor', 'bin', 'drush');
  // Prints its working folder and arguments as JSON, like a --format=json command.
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n`);
  fs.chmodSync(fake, 0o755);
  const task = { getFilePath: () => path.join(dir, 'workflow.yml') };

  const result = await actions.status({ projectDir: '.' }, task);
  assert.equal(fs.realpathSync(result.cwd), fs.realpathSync(dir));
  assert.deepEqual(result.args, ['core:status', '--format=json', '--no-ansi']);

  const withSemicolon = await actions.run({ projectDir: dir, command: 'sql:query', args: ['a; b'], json: true }, task);
  assert.deepEqual(withSemicolon.args, ['sql:query', 'a; b', '--format=json', '--no-ansi']);

  await assert.rejects(actions.status({ projectDir: 'missing' }, task), /doesn't exist/);
  await assert.rejects(actions.status({ drushPath: path.join(dir, 'nope') }, task), /couldn't run/);
});
