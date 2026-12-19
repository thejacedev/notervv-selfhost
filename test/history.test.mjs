import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { once } from 'node:events';
import { createService } from '../server/http.mjs';
import { openStore } from '../server/store.mjs';
import { connect } from '../client/sync.ts';
import { deviceToken, diskFolder, platform, sha256, vaultKey } from '../client/node.mjs';

async function fixture(t, { quota = 10_000_000, history } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nv-history-'));
  const filename = join(dir, 'vaults.sqlite');
  const key = vaultKey();
  const tokens = [deviceToken(), deviceToken()];
  const hashes = tokens.map(sha256);
  let server;
  const start = async () => {
    server = createService({ filename, hashes, quota, history }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  };
  const stop = () => new Promise(resolve => server.listening ? server.close(resolve) : resolve());
  const url = await start();
  const devices = await Promise.all(tokens.map(async (token, i) => {
    const root = join(dir, 'device-' + i);
    mkdirSync(root);
    const local = diskFolder(root, join(dir, 'state'));
    const device = { root, local, remote: await connect(platform, { key, token, url }),
      sync: () => device.remote.sync(local, local.load()),
      write: (p, data) => writeFileSync(join(root, p), data),
      read: p => readFileSync(join(root, p), 'utf8') };
    return device;
  }));
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  // Point every device at a restarted server.
  const restart = async () => {
    await stop();
    const next = await start();
    for (const [i, d] of devices.entries()) d.remote = await connect(platform, { key, token: tokens[i], url: next });
  };
  return { dir, filename, key, tokens, devices, stop, restart, url: () => 'http://127.0.0.1:' + server.address().port };
}

test('old history is removed with the objects only it lists, and a device pinned before it still syncs', async t => {
  const { devices: [a, b], filename, stop, restart } = await fixture(t);
  await a.remote.create();
  a.write('keep.md', 'never changes');
  a.write('busy.md', 'v0');
  await a.sync();
  await b.sync();
  b.write('offline.md', 'written while away');
  for (let i = 1; i <= 8; i++) {
    a.write('busy.md', 'v' + i);
    await a.sync();
  }
  assert.equal((await a.remote.history()).length, 10);
  await stop();
  const store = openStore(filename, 10_000_000, { days: 0, revisions: 3 });
  const before = (store.history(a.remote.vault, Number.MAX_SAFE_INTEGER)).length;
  store.sweep();
  const kept = store.history(a.remote.vault, Number.MAX_SAFE_INTEGER).map(c => c.revision);
  assert.equal(before, 10);
  assert.deepEqual(kept, [10, 9, 8]);
  store.close();
  await restart();
  // b's last synced revision is gone: its new note goes up, nothing is deleted.
  const outcome = await b.sync();
  assert.equal(outcome.deleted, 0);
  assert.equal(b.read('busy.md'), 'v8');
  assert.equal(b.read('keep.md'), 'never changes');
  await a.sync();
  assert.equal(a.read('offline.md'), 'written while away');
  // An unchanged file's object is listed by every revision, so it survives.
  const saved = join(a.root, '..', 'recovered');
  mkdirSync(saved);
  assert.equal(await a.remote.checkout(8, diskFolder(saved)), 2);
  assert.equal(readFileSync(join(saved, 'keep.md'), 'utf8'), 'never changes');
  await assert.rejects(a.remote.checkout(2, diskFolder(saved)), /missing/);
});

test('a full server gives up its oldest history before it refuses a sync', async t => {
  const { devices: [a] } = await fixture(t, { quota: 60_000 });
  await a.remote.create();
  for (let i = 0; i < 30; i++) {
    a.write('big.md', String(i).repeat(4000).slice(0, 4000));
    await a.sync();
  }
  const revisions = (await a.remote.history()).map(c => c.revision);
  assert.equal(revisions[0], 31);
  assert.ok(revisions.length >= 5 && revisions.length < 31, String(revisions.length));
  // Still refused when the latest revisions alone don't fit.
  a.write('huge.md', 'x'.repeat(70_000));
  await assert.rejects(a.sync(), /storage limit/);
});

test('a file too large or with a name Windows cannot hold is left out and said, and the rest syncs', async t => {
  const { devices: [a, b] } = await fixture(t, { quota: 100_000_000 });
  await a.remote.create();
  a.write('fine.md', 'ok');
  a.write('Why?.md', 'question');
  a.write('clip.mp4', Buffer.alloc(32 * 1024 * 1024 + 1));
  const first = await a.sync();
  assert.equal(first.pushed, 1);
  assert.equal(first.skipped.length, 2);
  assert.match(first.skipped.join('\n'), /Why\?\.md was not synced: .*Windows/);
  assert.match(first.skipped.join('\n'), /clip\.mp4 was not synced: it is larger than 32 MiB/);
  // Unchanged: no upload, still said.
  const again = await a.sync();
  assert.equal(again.pushed + again.deleted, 0);
  assert.equal(again.skipped.length, 2);
  await b.sync();
  assert.equal(b.read('fine.md'), 'ok');
  assert.equal(existsSync(join(b.root, 'Why?.md')), false);
  assert.equal(existsSync(join(b.root, 'clip.mp4')), false);
});

test('a name on the server that this device cannot hold stays there untouched', async t => {
  const { devices: [a, b], key, tokens, url } = await fixture(t);
  const created = await a.remote.create();
  const vault = a.remote.vault;
  const k = key.slice(4);
  const headers = { Authorization: 'Bearer ' + tokens[0] };
  const put = async (plain, context) => {
    const box = await platform.encrypt(k, Buffer.from(plain), Buffer.from('NVS1/' + vault + '/' + context));
    const body = Buffer.concat([Buffer.from('NVS1'), box]);
    const id = sha256(body);
    const res = await fetch(url() + '/v1/vaults/' + vault + '/objects/' + id, { method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body });
    assert.equal(res.status, 204);
    return id;
  };
  // As an older client on Linux would have sent it.
  const odd = await put('from an older client', 'file/Why?.md');
  const fine = await put('plain', 'file/fine.md');
  const rows = [['Why?.md', sha256('from an older client'), odd], ['fine.md', sha256('plain'), fine]];
  const head = await put(JSON.stringify(rows), 'tree/2/' + created.head);
  const res = await fetch(url() + '/v1/vaults/' + vault + '/commits', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent: created.head, head, objects: [odd, fine] }) });
  assert.equal(res.status, 201);
  await b.sync();
  assert.equal(b.read('fine.md'), 'plain');
  assert.equal(existsSync(join(b.root, 'Why?.md')), false);
  b.write('new.md', 'added');
  const outcome = await b.sync();
  assert.equal(outcome.deleted, 0);
  // Revision 3's manifest still lists the name b left alone.
  const commit = await (await fetch(url() + '/v1/vaults/' + vault + '/commits/3', { headers })).json();
  const object = new Uint8Array(await (await fetch(url() + '/v1/vaults/' + vault + '/objects/' + commit.head, { headers })).arrayBuffer());
  const manifest = JSON.parse(Buffer.from(await platform.decrypt(k, object.subarray(4),
    Buffer.from('NVS1/' + vault + '/tree/3/' + commit.parent))).toString());
  assert.deepEqual(manifest.map(r => r[0]).sort(), ['Why?.md', 'fine.md', 'new.md']);
  const saved = join(b.root, '..', 'recovered-names');
  mkdirSync(saved);
  assert.equal(await b.remote.checkout(3, diskFolder(saved)), 2);
  assert.deepEqual(readdirSync(saved).sort(), ['fine.md', 'new.md']);
});
