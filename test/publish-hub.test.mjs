import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishToHub } from '../scripts/publish-hub.mjs';
import { keyIdOf, privateKeyFromSeed, publicKeyOf, signItem } from '../scripts/signing.mjs';

const privateKey = privateKeyFromSeed(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)));
const KEYS = { [keyIdOf(publicKeyOf(privateKey))]: publicKeyOf(privateKey) };
const OLD = `sha256:${'aa'.repeat(32)}`;
const NEW = `sha256:${'bb'.repeat(32)}`;

// The packed zip differs from the released one (often only by file dates inside it) while
// the version is the same: the hub keeps the released file, signature and date, but the
// page (guide, listing) still gets the edit.
test('a same-version item with a different file keeps its release but gets its page refreshed', () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-hub-'));
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-dist-'));
  try {
    const released = { type: 'plugin', identifier: 'telegram', version: '1.1.1', file: 'plugins/telegram.zip', checksum: OLD, updatedAt: '2026-12-09T14:16:34Z' };
    released.signature = signItem(privateKey, released);
    fs.mkdirSync(path.join(hubDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'public', 'hub.json'), JSON.stringify({ namespace: 'tipeline', updatedAt: '2026-12-09T14:16:34Z', items: [released] }));
    fs.mkdirSync(path.join(hubDir, 'generated', 'items'), { recursive: true });
    fs.writeFileSync(path.join(hubDir, 'generated', 'items', 'plugin-telegram.json'), JSON.stringify({ guide: { markdown: 'old guide' } }));

    const packed = { ...released, checksum: NEW, updatedAt: '2026-12-12T00:00:00Z' };
    delete packed.signature;
    const record = { type: 'plugin', identifier: 'telegram', version: '1.1.1', checksum: NEW, updatedAt: '2026-12-12T00:00:00Z', screenshots: [], guide: { markdown: 'new guide', images: [] }, changelog: [] };

    const report = publishToHub({
      catalog: { namespace: 'tipeline', updatedAt: '2026-12-12T00:00:00Z', items: [packed] },
      records: [record],
      dist,
      hubDir,
      only: ['telegram'],
      privateKey,
      keys: KEYS,
    });

    assert.deepEqual(report.notBumped, ['plugin telegram 1.1.1']);
    assert.deepEqual(report.refreshed, []);
    assert.deepEqual(report.unsigned, []);
    const page = JSON.parse(fs.readFileSync(path.join(hubDir, 'generated', 'items', 'plugin-telegram.json'), 'utf8'));
    assert.equal(page.guide.markdown, 'new guide');
    assert.equal(page.checksum, OLD);
    assert.equal(page.updatedAt, '2026-12-09T14:16:34Z');
    const hub = JSON.parse(fs.readFileSync(path.join(hubDir, 'public', 'hub.json'), 'utf8'));
    assert.deepEqual(hub.items, [released]);
    assert.equal(hub.updatedAt, '2026-12-09T14:16:34Z');
    assert.equal(fs.existsSync(path.join(hubDir, 'public', 'plugins', 'telegram.zip')), false);
  } finally {
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(dist, { recursive: true, force: true });
  }
});
