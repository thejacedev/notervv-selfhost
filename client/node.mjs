import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { allowed, MAX_FILE, syncable, TOO_LARGE, UNSAFE_NAME } from './sync.ts';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const deviceToken = () => 'nd1_' + randomBytes(32).toString('hex');
export const vaultKey = () => 'nv1_' + randomBytes(32).toString('hex');

const aes = (key, usage) => webcrypto.subtle.importKey('raw', Buffer.from(key, 'hex'), 'AES-GCM', false, [usage]);
export const platform = {
  sha256,
  async encrypt(key, bytes, additionalData) {
    const iv = randomBytes(12);
    const data = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData },
      await aes(key, 'encrypt'), bytes);
    return Buffer.concat([iv, new Uint8Array(data)]);
  },
  async decrypt(key, box, additionalData) {
    const data = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: box.subarray(0, 12), additionalData },
      await aes(key, 'decrypt'), box.subarray(12));
    return new Uint8Array(data);
  },
  request: (url, method, headers, body, signal) => fetch(url, { method, headers, body, signal, redirect: 'error' }),
};

function atomic(path, data) {
  const tmp = join(dirname(path), '.nv-' + randomBytes(12).toString('hex'));
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, path);
}

// The sync record belongs to this checkout on this device. It contains no secrets.
export function diskFolder(directory, stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'notervv')) {
  const root = realpathSync(directory);
  if (!lstatSync(root).isDirectory()) throw new Error('Choose a vault directory.');
  const state = join(stateDir, sha256(root) + '.json');

  function resolveFile(path) {
    if (!allowed(path)) throw new Error('Invalid file path');
    let name = root;
    const parts = path.split('/');
    for (const [i, part] of parts.entries()) {
      name = join(name, part);
      const info = lstatSync(name, { throwIfNoEntry: false });
      if (!info) continue;
      if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
        throw new Error('Symlink or incompatible path in vault: ' + path);
      }
    }
    return name;
  }

  function read(path) {
    const target = resolveFile(path);
    if (lstatSync(target).size > MAX_FILE) throw new Error('File exceeds 32 MiB: ' + path);
    return readFileSync(target);
  }

  return {
    read,
    load: () => existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null,
    async save(pin) {
      mkdirSync(stateDir, { mode: 0o700, recursive: true });
      atomic(state, JSON.stringify(pin));
    },
    async list() {
      const files = new Map();
      const skipped = new Map();
      function walk(dir, prefix) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          const path = prefix + entry.name;
          if (entry.isSymbolicLink()) throw new Error('Symlink in vault: ' + path);
          if (entry.isDirectory()) walk(join(dir, entry.name), path + '/');
          else if (!syncable(path)) continue;
          else if (!allowed(path)) skipped.set(path, UNSAFE_NAME);
          else if (lstatSync(join(dir, entry.name)).size > MAX_FILE) skipped.set(path, TOO_LARGE);
          else files.set(path, sha256(read(path)));
        }
      }
      walk(root, '');
      return { files, skipped };
    },
    async apply(path, expected, bytes) {
      const target = resolveFile(path);
      const actual = existsSync(target) ? sha256(read(path)) : undefined;
      if (expected !== actual) throw new Error('Concurrent edit, sync again: ' + path);
      if (bytes !== null) {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        atomic(target, bytes);
      } else {
        const trash = join(root, '.trash');
        mkdirSync(trash, { recursive: true, mode: 0o700 });
        if (!lstatSync(trash).isDirectory()) throw new Error('Unsafe trash path.');
        renameSync(target, join(trash, Date.now() + '-' + randomBytes(6).toString('hex') + '_' + path.split('/').pop()));
      }
    },
    async exclusive(work) {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const lock = state + '.lock';
      const fd = openSync(lock, 'wx', 0o600);
      try { return await work(); }
      finally { closeSync(fd); unlinkSync(lock); }
    },
  };
}
