/* Encrypts a url or key for assets/tracker.config.js (encryptedUrl / encryptedKey).
 *
 *     node encrypt-value.mjs "https://xxxx.supabase.co"
 *     node encrypt-value.mjs "sb_publishable_..."
 *
 * Paste the printed value into the config, then run
 * `node embed-access.mjs && node stamp-cache-version.mjs`.
 *
 * Uses AES-256-GCM with `urlKey` from assets/tracker.config.js, the same key
 * the page decrypts with. The key ships with the page: this keeps values out of
 * the repo as plain text, it does not make them secret. Never encrypt a
 * service_role / secret key for the page - it must not ship at all.
 *
 * Add --decrypt to turn a value back into plain text:
 *     node encrypt-value.mjs --decrypt "<value>"
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const decrypt = args.includes('--decrypt');
const value = (args.find((a) => !a.startsWith('--')) || '').trim();

if (!value) {
  console.error('Usage: node encrypt-value.mjs "<url or key>"');
  console.error('       node encrypt-value.mjs --decrypt "<encrypted value>"');
  process.exit(1);
}
if (!decrypt && /^(sb_secret_|eyJ)/.test(value) && !/^sb_publishable_/.test(value)) {
  // eyJ... is a legacy JWT key: fine if it is the anon key, fatal if service_role.
  try {
    const role = JSON.parse(Buffer.from(value.split('.')[1], 'base64url')).role;
    if (role !== 'anon') throw new Error(role);
  } catch {
    console.error('Refusing: that looks like a secret / service_role key. It must never ship with the page.');
    process.exit(1);
  }
}

const sandbox = {};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(root, 'assets', 'tracker.config.js'), 'utf8'), sandbox);
const urlKey = String(sandbox.window.RT_TRACKER_CONFIG?.urlKey || '');
if (!/^[A-Za-z0-9_-]{43}$/.test(urlKey)) {
  console.error('assets/tracker.config.js has no valid urlKey (32 bytes, base64url).');
  process.exit(1);
}

const key = await webcrypto.subtle.importKey('raw', Buffer.from(urlKey, 'base64url'), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

if (decrypt) {
  const raw = Buffer.from(value, 'base64url');
  const pt = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12));
  console.log(new TextDecoder().decode(pt));
} else {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value)));
  console.log(`'${Buffer.concat([iv, ct]).toString('base64url')}'`);
}
