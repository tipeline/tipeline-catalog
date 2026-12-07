import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  signedMessage,
  keyIdOf,
  privateKeyFromSeed,
  publicKeyOf,
  signItem,
  hasValidSignature,
  encryptKeyFile,
  decryptKeyFile,
  readHubKeys,
  loadSigningKey,
} from '../scripts/signing.mjs';

// Shared test vector: tipeline's apps/core/tests/hub/HubSignature.test.ts checks the same
// values, so this repo and Core can't drift apart on what gets signed.
const SEED = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const PUBLIC_KEY = 'ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=';
const KEY_ID = '65b60673d6ed884b';
const ITEM = { type: 'plugin', identifier: 'gmail', version: '1.1.2', checksum: `sha256:${'ab'.repeat(32)}` };
const SIGNATURE = 'qQpwk4osdE7s/6gYNoWsHyJbDV1b2Yq6khS2P1V2oxt2OlrVST4uAfQ6+vhN8uY9VgP+8Kz7DknTOWoDt/1+DA==';

const privateKey = privateKeyFromSeed(SEED);
const KEYS = { [KEY_ID]: PUBLIC_KEY };

test('builds the same text, key id and signature as Core', () => {
  assert.equal(signedMessage(ITEM), `tipeline-hub-item:v1\ntype:plugin\nidentifier:gmail\nversion:1.1.2\nchecksum:sha256:${'ab'.repeat(32)}`);
  assert.equal(publicKeyOf(privateKey), PUBLIC_KEY);
  assert.equal(keyIdOf(PUBLIC_KEY), KEY_ID);
  assert.equal(signItem(privateKey, ITEM), `ed25519:${KEY_ID}:${SIGNATURE}`);
});

test('a signature only holds for the item it was made for, by a listed key', () => {
  const signature = signItem(privateKey, ITEM);
  assert.equal(hasValidSignature({ ...ITEM, signature }, KEYS), true);
  assert.equal(hasValidSignature({ ...ITEM, signature, version: '1.1.3' }, KEYS), false);
  assert.equal(hasValidSignature({ ...ITEM, signature, checksum: `sha256:${'cd'.repeat(32)}` }, KEYS), false);
  assert.equal(hasValidSignature({ ...ITEM, signature }, {}), false);
  assert.equal(hasValidSignature(ITEM, KEYS), false);
  const stranger = crypto.generateKeyPairSync('ed25519').privateKey;
  const forged = signItem(stranger, ITEM).replace(/^ed25519:[0-9a-f]{16}/, `ed25519:${KEY_ID}`);
  assert.equal(hasValidSignature({ ...ITEM, signature: forged }, KEYS), false);
});

test('the key file opens with its passphrase only, and holds no plain key', () => {
  const file = encryptKeyFile(SEED, 'correct horse battery');
  assert.equal(file.keyId, KEY_ID);
  assert.equal(file.publicKey, PUBLIC_KEY);
  assert.ok(!JSON.stringify(file).includes(SEED.toString('base64')));
  assert.equal(publicKeyOf(decryptKeyFile(file, 'correct horse battery')), PUBLIC_KEY);
  assert.throws(() => decryptKeyFile(file, 'wrong horse battery'), /Wrong passphrase/);
  assert.throws(() => decryptKeyFile({ ...file, publicKey: 'AAAA' }, 'correct horse battery'), /damaged/);
});

test('hub-keys.json ids must match their keys', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-keys-'));
  assert.deepEqual(readHubKeys(root), {});
  fs.writeFileSync(path.join(root, 'hub-keys.json'), JSON.stringify({ keys: KEYS }));
  assert.deepEqual(readHubKeys(root), KEYS);
  fs.writeFileSync(path.join(root, 'hub-keys.json'), JSON.stringify({ keys: { '0123456789abcdef': PUBLIC_KEY } }));
  assert.throws(() => readHubKeys(root), /doesn't match its public key/);
});

test('loading a signing key refuses a missing file or a key Core would not trust', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-key-'));
  await assert.rejects(loadSigningKey({ keys: KEYS, file: path.join(dir, 'none.json') }), /No signing key at/);
  const file = path.join(dir, 'key.json');
  fs.writeFileSync(file, JSON.stringify(encryptKeyFile(SEED, 'correct horse battery')));
  await assert.rejects(loadSigningKey({ keys: {}, file }), /isn't in hub-keys.json/);
});
