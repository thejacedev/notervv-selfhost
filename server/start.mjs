import { chownSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createService, settings } from './http.mjs';

process.umask(0o077);
const config = settings(process.env);
const mount = process.env.DATA_DIR || './data';
if (process.env.RAILWAY_ENVIRONMENT_ID && process.env.RAILWAY_VOLUME_MOUNT_PATH !== mount) {
  throw new Error('Attach a persistent Railway volume at DATA_DIR before starting.');
}
const directory = join(mount, 'notervv');
const created = mkdirSync(directory, { recursive: true });
// Railway mounts volumes as root. Give the image's node user only our new
// subdirectory, then drop privileges before opening SQLite or the HTTP port.
if (process.env.NOTERVV_CONTAINER === '1' && process.getuid() === 0) {
  if (created) chownSync(directory, 1000, 1000);
  process.setgroups([]);
  process.setgid(1000);
  process.setuid(1000);
}
const server = createService({ ...config, filename: join(directory, 'vaults.sqlite') });
const port = Number(process.env.PORT || 8080);
server.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log('Notervv SelfHost listening on port', server.address().port);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
