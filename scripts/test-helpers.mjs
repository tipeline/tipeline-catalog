// Test helpers for plugin unit tests: a fake fetch that records requests and
// answers from a handler, so actions run end to end without a real account.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Replaces globalThis.fetch until the returned restore() is called.
 * handler(call) returns { status?, json?, text?, body?, headers? }, where
 * call = { url: URL, method, headers, body (string|Buffer|undefined), json() }.
 */
export function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const call = {
      url: new URL(String(input)),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body,
      json() {
        return JSON.parse(String(init.body));
      },
    };
    calls.push(call);
    const reply = (await handler(call)) ?? {};
    const status = reply.status ?? 200;
    const body =
      reply.body ?? (reply.json !== undefined ? JSON.stringify(reply.json) : (reply.text ?? ''));
    return new Response(status === 204 ? null : body, { status, headers: reply.headers ?? {} });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tipeline-catalog-test-'));
}

/**
 * Runs one plugin action in a child Node process under the file grants Core gives a
 * plugin that declares "files": "workflow" (tipeline apps/core/src/plugin/PluginHosts.ts):
 * read on each named file, write from the first folder that would have to be created
 * (the file itself when its folder exists), plus that folder's `/*` when it's missing.
 * Anything else on disk is refused, as in Tipeline.
 *
 * reply(url, init) answers fetch in the child with { body } or { json }; it is sent as
 * source, so it can't use variables from the test. Paths must be absolute and real
 * (fs.realpathSync), as Core resolves them. Returns the action's result, parsed from JSON.
 */
export function runUnderFileGrants({ pluginDir, action, params, files, reply }) {
  const firstMissing = (target) => {
    let missing = target;
    for (let parent = path.dirname(missing); parent !== missing && !fs.existsSync(parent); parent = path.dirname(parent)) {
      missing = parent;
    }
    return missing;
  };
  const flags = ['--permission', `--allow-fs-read=${pluginDir}`];
  for (const file of files) {
    const missing = firstMissing(file);
    flags.push(`--allow-fs-read=${file}`, `--allow-fs-write=${missing}`);
    if (!fs.existsSync(missing)) flags.push(`--allow-fs-write=${missing}/*`);
  }
  const script = `
    const reply = ${reply.toString()};
    globalThis.fetch = async (input, init = {}) => {
      const answer = (await reply(new URL(String(input)), init)) ?? {};
      return new Response(answer.body ?? JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200 });
    };
    const { default: plugin } = await import(${JSON.stringify(path.join(pluginDir, 'index.mjs'))});
    const result = await plugin.actions[${JSON.stringify(action)}](${JSON.stringify(params)}, { getFilePath: () => ${JSON.stringify(path.join(os.tmpdir(), 'workflow.yml'))} });
    console.log(JSON.stringify(result));`;
  try {
    const out = execFileSync(process.execPath, [...flags, '--input-type=module', '-e', script], { encoding: 'utf8', stdio: 'pipe' });
    return JSON.parse(out.trim());
  } catch (error) {
    // Surface the plugin's own error, not the child process's.
    const reason = String(error.stderr ?? '').split('\n').find((line) => /Error|ERR_/.test(line)) ?? error.message;
    throw new Error(reason.trim());
  }
}

/** The folder a test plugin lives in, from its test file's import.meta.url. */
export function pluginDirOf(testFileUrl) {
  return path.dirname(path.dirname(fileURLToPath(testFileUrl)));
}
