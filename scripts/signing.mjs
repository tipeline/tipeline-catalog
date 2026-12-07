// Release signing for hub.tipeline.com. Core refuses any item on the official hub that
// isn't signed by a key it ships with (tipeline: apps/core/src/hub/HubSignature.ts), so
// someone who takes over the hub's hosting, GitHub or Cloudflare still can't ship code.
//
// What gets signed (must match Core byte for byte; test/signing.test.mjs and Core's
// HubSignature.test.ts check the same vector):
//
//   tipeline-hub-item:v1
//   type:<type>
//   identifier:<identifier>
//   version:<version>
//   checksum:sha256:<lowercase hex>
//
// An item's `signature` is `ed25519:<key id>:<base64>`; the key id is the first 16 hex
// characters of the SHA-256 of the raw 32-byte public key.
//
// The private key lives in a key file outside this repo (default
// ~/.tipeline-signing/hub-signing-key.json, or TIPELINE_SIGNING_KEY), encrypted with a
// passphrase (scrypt + AES-256-GCM). Publishing asks for the passphrase on the terminal,
// so a release always needs a person at the keyboard. hub-keys.json in this repo lists
// the public keys; Core's officialHub.ts must list the same ones.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, readJson } from './lib.mjs';

export const DEFAULT_KEY_FILE = path.join(os.homedir(), '.tipeline-signing', 'hub-signing-key.json');
export const keyFilePath = () => process.env.TIPELINE_SIGNING_KEY?.replace(/^~(?=$|\/)/, os.homedir()) || DEFAULT_KEY_FILE;

const SIGNATURE_FORMAT = /^ed25519:([0-9a-f]{16}):([A-Za-z0-9+/]+={0,2})$/;
// scrypt cost: ~0.5 s and 128 MiB per try, which makes guessing the passphrase slow.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function signedMessage(item) {
  return [
    'tipeline-hub-item:v1',
    `type:${item.type}`,
    `identifier:${item.identifier}`,
    `version:${item.version}`,
    `checksum:${String(item.checksum ?? '').trim().toLowerCase()}`,
  ].join('\n');
}

export const keyIdOf = (publicKeyBase64) =>
  crypto.createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('hex').slice(0, 16);

export const privateKeyFromSeed = (seed) =>
  crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });

export const publicKeyOf = (privateKey) =>
  Buffer.from(crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url').toString('base64');

const publicKeyFrom = (base64) =>
  crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(base64, 'base64').toString('base64url') }, format: 'jwk' });

export function signItem(privateKey, item) {
  const keyId = keyIdOf(publicKeyOf(privateKey));
  const signature = crypto.sign(null, Buffer.from(signedMessage(item), 'utf8'), privateKey).toString('base64');
  return `ed25519:${keyId}:${signature}`;
}

/** True when `item.signature` is valid and made by one of `keys` ({ keyId: public key base64 }). */
export function hasValidSignature(item, keys) {
  const match = SIGNATURE_FORMAT.exec(String(item.signature ?? '').trim());
  if (!match || !keys[match[1]]) return false;
  try {
    return crypto.verify(null, Buffer.from(signedMessage(item), 'utf8'), publicKeyFrom(keys[match[1]]), Buffer.from(match[2], 'base64'));
  } catch {
    return false;
  }
}

/** hub-keys.json: the public keys Core trusts for hub.tipeline.com. */
export function readHubKeys(root = ROOT) {
  const file = path.join(root, 'hub-keys.json');
  if (!fs.existsSync(file)) return {};
  const keys = readJson(file).keys ?? {};
  for (const [id, key] of Object.entries(keys)) {
    if (keyIdOf(key) !== id) throw new Error(`hub-keys.json: key "${id}" doesn't match its public key (its id is ${keyIdOf(key)})`);
  }
  return keys;
}

// --- key file ---------------------------------------------------------------

export function encryptKeyFile(seed, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
  const publicKey = publicKeyOf(privateKeyFromSeed(seed));
  return {
    format: 'tipeline-signing-key:v1',
    keyId: keyIdOf(publicKey),
    publicKey,
    kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') },
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptKeyFile(file, passphrase) {
  if (file?.format !== 'tipeline-signing-key:v1') throw new Error('Not a Tipeline signing key file.');
  const { N, r, p, salt } = file.kdf;
  const key = crypto.scryptSync(passphrase, Buffer.from(salt, 'base64'), 32, { N, r, p, maxmem: SCRYPT.maxmem });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.cipher.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(file.cipher.tag, 'base64'));
  let seed;
  try {
    seed = Buffer.concat([decipher.update(Buffer.from(file.ciphertext, 'base64')), decipher.final()]);
  } catch {
    throw new Error('Wrong passphrase for the signing key.');
  }
  const privateKey = privateKeyFromSeed(seed);
  if (publicKeyOf(privateKey) !== file.publicKey) throw new Error('The signing key file is damaged: its keys don\'t match.');
  return privateKey;
}

/** Reads a line from the terminal without echoing it. Refuses when there's no terminal. */
export function readHidden(prompt) {
  if (!process.stdin.isTTY) {
    return Promise.reject(new Error('Signing needs the passphrase typed at a terminal. Run this in your own terminal.'));
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const done = (fn) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stdout.write('\n');
      fn();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(() => resolve(value));
        if (ch === '\u0003') return done(() => reject(new Error('Cancelled.')));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** Loads the signing key, asking for its passphrase, and checks Core will trust it. */
export async function loadSigningKey({ keys = readHubKeys(), file = keyFilePath() } = {}) {
  if (!fs.existsSync(file)) {
    throw new Error(`No signing key at ${file}. Plug in the drive that holds it and set TIPELINE_SIGNING_KEY, or create one with: node scripts/signing-key.mjs`);
  }
  const keyFile = readJson(file);
  if (!keys[keyFile.keyId]) {
    throw new Error(`The signing key ${keyFile.keyId} isn't in hub-keys.json, so Tipeline wouldn't trust what it signs. Add it there and to Core's officialHub.ts first.`);
  }
  const privateKey = decryptKeyFile(keyFile, await readHidden(`Passphrase for signing key ${keyFile.keyId}: `));
  return { privateKey, keyId: keyFile.keyId };
}
