import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, mkdirSync,
  existsSync, symlinkSync, unlinkSync } from 'node:fs';
import { once } from 'node:events';
import { createService, settings } from '../server/http.mjs';
import { openStore } from '../server/store.mjs';
import { connect, allowed, serverUrl } from '../client/sync.ts';
import { deviceToken, diskFolder, platform, sha256, vaultKey } from '../client/node.mjs';

async function fixture(t, quota = 10_000_000) {
  const dir = mkdtempSync(join(tmpdir(), 'nv-test-'));
  const filename = join(dir, 'vaults.sqlite');
  const key = vaultKey();
  const tokens = [deviceToken(), deviceToken(), deviceToken()];
  const hashes = tokens.map(sha256);
  const server = createService({ filename, hashes, quota }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const cfg = { key, token: tokens[0], url };
  const headers = { Authorization: 'Bearer ' + cfg.token };
  const devices = await Promise.all(tokens.map(async (token, i) => {
    const root = join(dir, 'phone-' + i);
    mkdirSync(root);
    const local = diskFolder(root, join(dir, 'state'));
    const remote = await connect(platform, { ...cfg, token });
    return { root, local, remote, sync: () => remote.sync(local, local.load()),
      write: (p, data) => writeFileSync(join(root, p), data),
      read: p => readFileSync(join(root, p), 'utf8'), del: p => unlinkSync(join(root, p)) };
  }));
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, filename, cfg, headers, devices, server, hashes, url };
}

test('single-user, fail closed, no transport downgrade or accidental key in Authorization', async t => {
  assert.throws(() => settings({}));
  assert.throws(() => settings({ DEVICE_HASHES: deviceToken() }));
  for (const url of ['http://example.org', 'https://user:pass@example.org', 'https://example.org/notes']) {
    assert.throws(() => serverUrl(url));
  }
  const { cfg, url } = await fixture(t);
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await fetch(url + '/v1/vaults')).status, 401);
  await assert.rejects(connect(platform, { ...cfg, token: cfg.key }));
  const blocked = await connect(platform, { ...cfg, token: deviceToken() });
  await assert.rejects(blocked.create(), /refused/);
});

test('two phones sync notes and binary files, reuse history and never send names, keys or file text', async t => {
  const { dir, cfg, devices: [a,b] } = await fixture(t);
  const secret = 'private file contents 4596';
  const path = 'Secret-猫.md';
  const wire = [];
  const spy = await connect({ ...platform, request(...args) {
    const [url, , , body] = args;
    wire.push(Buffer.from(url), Buffer.from(body ?? ''));
    return platform.request(...args);
  } }, cfg);
  await spy.create();
  a.write(path, secret);
  mkdirSync(join(a.root, 'files'));
  const data = Buffer.from([0, 128, 255, 3]);
  a.write('files/image.png', data);
  a.write('empty.txt', '');
  a.write('.env', 'no');
  assert.equal((await spy.sync(a.local, null)).pushed, 3);
  assert.equal((await b.sync()).pulled, 3);
  assert.equal(b.read(path), secret);
  assert.deepEqual(readFileSync(join(b.root, 'files/image.png')), data);
  assert.equal(existsSync(join(b.root, '.env')), false);
  assert.equal((await b.sync()).revision, 2);
  for (const name of readdirSync(dir).filter(name => name.startsWith('vaults.sqlite'))) {
    const db = readFileSync(join(dir, name));
    for (const text of [secret, path, cfg.key, cfg.token]) assert.ok(!db.includes(text));
  }
  for (const bytes of wire) {
    for (const text of [secret, path, cfg.key]) assert.ok(!bytes.includes(text));
  }
  b.write(path, 'revision 3');
  await b.sync();
  assert.equal((await a.sync()).pulled, 1);
  assert.equal(a.read(path), 'revision 3');
  assert.deepEqual((await spy.history()).map(c => c.revision), [3,2,1]);
  const saved = join(dir, 'saved');
  mkdirSync(saved);
  await spy.checkout(2, diskFolder(saved));
  assert.equal(readFileSync(join(saved, path), 'utf8'), secret);
});

test('racing pushes rebase, offline divergence preserves both, edits win over deletes', async t => {
  const { devices: [a,b,c] } = await fixture(t);
  await a.remote.create();
  a.write('x.md', 'start');
  a.write('y.md', 'keep');
  await a.sync();
  await Promise.all([b.sync(), c.sync()]);
  a.write('x.md', 'one');
  b.write('x.md', 'two');
  const results = await Promise.all([a.sync(), b.sync()]);
  assert.equal(results.reduce((n, r) => n + r.conflicts, 0), 1);
  await a.sync();
  await b.sync();
  const copy = readdirSync(a.root).find(n => n.includes('conflict'));
  assert.deepEqual([a.read('x.md'), a.read(copy)].sort(), ['one', 'two']);
  assert.equal(b.read(copy), a.read(copy));
  b.del('x.md');
  await b.sync();
  c.write('x.md', 'offline');
  await c.sync();
  await a.sync();
  assert.equal(a.read('x.md'), 'offline');
  a.del('y.md');
  await a.sync();
  await b.sync();
  assert.equal(existsSync(join(b.root, 'y.md')), false);
  assert.equal(readdirSync(join(b.root, '.trash')).length, 1);
});

test('different vaults stay isolated, missing vault never reinitialized, late devices catch up', async t => {
  const { devices: [a,b], cfg, headers, url } = await fixture(t);
  await a.remote.create();
  a.write('a.md', 'A');
  await a.sync();
  const other = await connect(platform, { ...cfg, key: vaultKey() });
  await assert.rejects(other.sync(b.local, null), /missing/);
  await other.create();
  b.write('a.md', 'B');
  await other.sync(b.local, null);
  await assert.rejects(other.sync(a.local, a.local.load()), /different vault/);
  const l = await (await fetch(url + '/v1/vaults', { headers })).json();
  assert.equal(l.length, 2);
  const foreign = a.local.load().head;
  assert.equal((await fetch(url + '/v1/vaults/' + other.vault + '/objects/' + foreign, { headers })).status, 404);
  assert.equal(a.read('a.md'), 'A');
  assert.equal(b.read('a.md'), 'B');
});

test('corruption, history rollback, and intervention during a download fail safely', async t => {
  const { devices: [a,b], cfg } = await fixture(t);
  const first = await a.remote.create();
  a.write('n.md', 'good');
  await a.sync();
  await b.sync();
  a.write('n.md', 'new');
  await a.sync();
  const pin = b.local.load();
  const changed = await connect({ ...platform, async request(...args) {
    const response = await platform.request(...args);
    if (!args[0].includes('/objects/')) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[31] ^= 1;
    return new Response(bytes);
  } }, cfg);
  await assert.rejects(changed.sync(b.local, pin), /Invalid encrypted/);
  const old = await connect({ ...platform, request: () => Response.json(first) }, cfg);
  await assert.rejects(old.sync(b.local, pin), /backwards/);
  assert.equal(b.read('n.md'), 'good');
  await assert.rejects(a.remote.sync({ ...b.local, apply(...args) {
    b.write('n.md', 'still typing');
    return b.local.apply(...args);
  } }, pin), /Concurrent edit/);
  assert.equal(b.read('n.md'), 'still typing');
  assert.deepEqual(b.local.load(), pin);
});

test('reject malformed or missing objects and stale parents without publishing', async t => {
  const { devices: [a], url, headers } = await fixture(t);
  const pin = await a.remote.create();
  const root = url + '/v1/vaults/' + pin.vault;
  const upload = async bytes => (await fetch(root + '/objects/' + sha256(bytes), { method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: bytes })).status;
  const publish = async data => (await fetch(root + '/commits', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })).status;
  assert.equal(await upload('a plaintext note goes here'.repeat(2)), 400);
  const missing = sha256('missing');
  assert.equal(await publish({ head: missing, parent: pin.head, objects: [] }), 422);
  assert.equal(await publish({ head: missing, parent: null, objects: [] }), 409);
  assert.equal(await publish({ head: pin.head, parent: null, objects: [] }), 201);
  assert.equal((await a.remote.history()).length, 1);
});

test('restart persists data, sweeps only unreferenced blobs, revokes tokens', async t => {
  const { devices: [a], server, filename, hashes, cfg } = await fixture(t);
  const pin = await a.remote.create();
  await new Promise(done => server.close(done));
  const db = openStore(filename, 1_000_000);
  const staged = Buffer.from('NVS1' + 'a'.repeat(64));
  db.put(pin.vault, sha256(staged), staged);
  db.sweep(Date.now() + 2 * 86_400_000);
  assert.ok(db.get(pin.vault, pin.head));
  assert.equal(db.get(pin.vault, sha256(staged)), undefined);
  db.close();
  const next = createService({ filename, hashes: hashes.slice(1), quota: 1_000_000 }).listen(0, '127.0.0.1');
  await once(next, 'listening');
  try {
    const client = await connect(platform, { ...cfg, url: 'http://127.0.0.1:' + next.address().port });
    await assert.rejects(client.verify(), /refused/);
  } finally { await new Promise(done => next.close(done)); }
});

test('refuse paths, symlinks, over-quota pushes and accidental whole-vault deletion', async t => {
  for (const path of ['a/../x.md', '.noteriv/settings.json', 'node_modules/a.md', 'C:\\a.md', '/a.md', 'a/.git/x.md']) {
    assert.equal(allowed(path), false);
  }
  const { devices: [a] } = await fixture(t, 1024);
  await a.remote.create();
  a.write('n.md', 'first');
  await a.sync();
  a.del('n.md');
  await a.sync();
  assert.equal(a.read('n.md'), 'first');
  a.write('n.md', 'z'.repeat(1000));
  await assert.rejects(a.sync(), /storage limit/);
  symlinkSync(a.root, join(a.root, 'loop'));
  await assert.rejects(a.sync(), /Symlink/);
  assert.equal((await a.remote.history()).length, 2);
});

test('an unchanged sync only checks HEAD, interrupted push retries without duplicate versions', async t => {
  const { devices: [a], cfg } = await fixture(t);
  await a.remote.create();
  a.write('note.md', 'save once');
  const calls = [];
  const remote = await connect({ ...platform, async request(...args) {
    const res = await platform.request(...args);
    calls.push(args[0]);
    if (args[1] === 'POST') throw new Error('lost connection after commit');
    return res;
  } }, cfg);
  await assert.rejects(remote.sync(a.local, null), /lost connection/);
  assert.equal((await a.sync()).revision, 2);
  calls.length = 0;
  await remote.sync(a.local, a.local.load());
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith('/head'));
});

test('authentication binds a file to its name, and a manifest to its parent and revision', async t => {
  const { devices: [a], cfg } = await fixture(t);
  const key = cfg.key.slice(4);
  const bytes = Buffer.from('secret');
  for (const [context, wrong] of [['file/note.md', 'file/other.md'], ['tree/2/a', 'tree/3/b']]) {
    const aad = Buffer.from('NVS1/' + a.remote.vault + '/' + context);
    const box = await platform.encrypt(key, bytes, aad);
    assert.notDeepEqual(box, await platform.encrypt(key, bytes, aad));
    await assert.rejects(platform.decrypt(key, box, Buffer.from('NVS1/' + a.remote.vault + '/' + wrong)));
    box[box.length - 1] ^= 1;
    await assert.rejects(platform.decrypt(key, box, aad));
  }
});
