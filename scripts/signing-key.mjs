// Creates the hub release signing key, or shows the public half of an existing one.
//
//   node scripts/signing-key.mjs            → creates ~/.tipeline-signing/hub-signing-key.json
//   node scripts/signing-key.mjs --out <file>
//   node scripts/signing-key.mjs --show [<file>]
//
// Asks for a passphrase (twice) and never prints or stores it. Afterwards it prints the
// public key, which goes in two places: hub-keys.json here, and OFFICIAL_HUB_KEYS in
// tipeline's apps/core/src/hub/officialHub.ts. See scripts/signing.mjs.
//
// Keep the key file off this repo, GitHub and Cloudflare. Best: move it to an encrypted USB
// drive (or a password manager) and point TIPELINE_SIGNING_KEY at it when publishing. Keep
// a second copy somewhere safe: without it, a new key needs a Core release before anything
// new can be published.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_KEY_FILE, encryptKeyFile, readHidden } from './signing.mjs';

const argv = process.argv.slice(2);
const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

function printPublic(file) {
  console.log(`\nKey id:     ${file.keyId}`);
  console.log(`Public key: ${file.publicKey}\n`);
  console.log('hub-keys.json (this repo):');
  console.log(`  { "keys": { "${file.keyId}": "${file.publicKey}" } }\n`);
  console.log('OFFICIAL_HUB_KEYS (tipeline: apps/core/src/hub/officialHub.ts):');
  console.log(`  '${file.keyId}': '${file.publicKey}',`);
}

try {
  if (argv.includes('--show')) {
    const file = arg('--show') ?? DEFAULT_KEY_FILE;
    printPublic(JSON.parse(fs.readFileSync(file, 'utf8')));
  } else {
    const out = path.resolve(arg('--out') ?? DEFAULT_KEY_FILE);
    if (fs.existsSync(out)) throw new Error(`${out} already exists; not overwriting a signing key. Use --out for another file.`);
    const passphrase = await readHidden('New passphrase (at least 12 characters): ');
    if (passphrase.length < 12) throw new Error('The passphrase needs at least 12 characters.');
    if ((await readHidden('Same passphrase again: ')) !== passphrase) throw new Error('The passphrases don\'t match.');
    console.log('Encrypting (takes a moment)…');
    const keyFile = encryptKeyFile(crypto.randomBytes(32), passphrase);
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    fs.writeFileSync(out, `${JSON.stringify(keyFile, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    console.log(`Signing key written to ${out}`);
    printPublic(keyFile);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
