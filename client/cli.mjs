import { mkdirSync } from 'node:fs';
import { connect } from './sync.ts';
import { deviceToken, diskFolder, platform, sha256, vaultKey } from './node.mjs';

async function main([command, arg, dest]) {
  if (command === 'device') {
    const token = deviceToken();
    console.log('Device token (client only)', token);
    console.log('Add to DEVICE_HASHES (server)', sha256(token));
    return;
  }
  if (command === 'key') return console.log(vaultKey());
  if (!['init', 'sync', 'history', 'checkout'].includes(command)) {
    throw new Error('Usage: node client/cli.mjs device | key | init DIR | sync DIR [--allow-empty] | history [BEFORE] | checkout REV NEW_DIR');
  }
  const { SYNC_URL: url, DEVICE_TOKEN: token, VAULT_KEY: key } = process.env;
  if (!url || !token || !key) throw new Error('Set SYNC_URL, DEVICE_TOKEN and VAULT_KEY on the client.');
  const remote = await connect(platform, { url, token, key });
  if (command === 'history') {
    const rows = await remote.history(arg ? Number(arg) : undefined);
    for (const r of rows) console.log(r.revision, new Date(r.created).toISOString(), r.head);
    return;
  }
  if (command === 'checkout') {
    if (!dest || !Number.isSafeInteger(Number(arg)) || Number(arg) < 1) throw new Error('Provide a revision and a new destination directory.');
    mkdirSync(dest, { mode: 0o700 });
    console.log('Files recovered', await remote.checkout(Number(arg), diskFolder(dest)));
    return;
  }
  if (!arg || (dest && (command !== 'sync' || dest !== '--allow-empty'))) throw new Error('Expected a vault directory.');
  const folder = diskFolder(arg);
  await folder.exclusive(async () => {
    const pin = folder.load();
    if (command === 'init') {
      if (pin) throw new Error('This folder is already linked.');
      await remote.create();
    }
    console.log(await remote.sync(folder, pin, dest === '--allow-empty'));
  });
}

process.umask(0o077);
main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
