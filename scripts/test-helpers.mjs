// Test helpers for plugin unit tests: a fake fetch that records requests and
// answers from a handler, so actions run end to end without a real account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
