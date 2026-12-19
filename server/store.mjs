import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const isId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// One writer per volume. No await between testing the parent and advancing HEAD.
export function openStore(filename, quota) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS objects (
      vault TEXT NOT NULL,
      id TEXT NOT NULL,
      body BLOB NOT NULL,
      staged INTEGER,
      PRIMARY KEY (vault, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS staged ON objects(staged) WHERE staged IS NOT NULL;
    CREATE TABLE IF NOT EXISTS commits (
      vault TEXT NOT NULL,
      revision INTEGER NOT NULL,
      head TEXT NOT NULL,
      parent TEXT,
      created INTEGER NOT NULL,
      PRIMARY KEY (vault, revision),
      UNIQUE (vault, head)
    ) STRICT;
  `);
  // SQLite reads length(BLOB) from the record header without loading its data.
  const used = db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM objects');
  let bytes = used.get().n;
  const status = db.prepare('SELECT staged FROM objects WHERE vault=? AND id=?');
  const read = db.prepare('SELECT body FROM objects WHERE vault=? AND id=?');
  const add = db.prepare('INSERT INTO objects VALUES (?, ?, ?, ?)');
  const touch = db.prepare('UPDATE objects SET staged=? WHERE vault=? AND id=? AND staged IS NOT NULL');
  const latest = db.prepare('SELECT * FROM commits WHERE vault=? ORDER BY revision DESC LIMIT 1');
  const revision = db.prepare('SELECT * FROM commits WHERE vault=? AND revision=?');
  const history = db.prepare('SELECT * FROM commits WHERE vault=? AND revision < ? ORDER BY revision DESC LIMIT 100');
  const list = db.prepare(`SELECT c.* FROM commits c WHERE c.vault > ?
    AND c.revision=(SELECT max(revision) FROM commits WHERE vault=c.vault)
    ORDER BY c.vault LIMIT 100`);
  const append = db.prepare('INSERT INTO commits VALUES (?, ?, ?, ?, ?)');
  const expire = db.prepare('DELETE FROM objects WHERE staged < ?');
  const ping = db.prepare('SELECT 1 FROM commits LIMIT 1');

  return {
    close: () => db.close(),
    check: () => ping.get(),
    list: after => list.all(after),
    history: (vault, before) => history.all(vault, before),
    head: vault => latest.get(vault),
    revision: (vault, number) => revision.get(vault, number),
    get: (vault, id) => read.get(vault, id)?.body,
    sweep(now = Date.now()) {
      // A client can retry an interrupted upload. Published history never expires.
      if (expire.run(now - 86_400_000).changes) bytes = used.get().n;
    },
    put(vault, id, body) {
      if (digest(body) !== id || body.length < 32 || !body.subarray(0, 4).equals(Buffer.from('NVS1'))) {
        throw new Refusal(400, 'Invalid encrypted object or digest');
      }
      const found = status.get(vault, id);
      if (found) {
        if (found.staged !== null) touch.run(Date.now(), vault, id);
        return;
      }
      if (bytes + body.length > quota) throw new Refusal(507, 'Storage limit reached');
      add.run(vault, id, body, Date.now());
      bytes += body.length;
    },
    commit(vault, input) {
      const { parent, head, objects } = input ?? {};
      if (!(parent === null || isId(parent)) || !isId(head) ||
          !Array.isArray(objects) || objects.length > 100_000 || !objects.every(isId)) {
        throw new Refusal(400, 'Invalid commit');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = latest.get(vault);
        if (current?.head === head && current.parent === parent) {
          db.exec('COMMIT');
          return current; // retry after a lost response
        }
        if ((current?.head ?? null) !== parent) throw new Refusal(409, 'Vault changed');
        if (db.prepare('SELECT 1 FROM commits WHERE vault=? AND head=?').get(vault, head)) {
          throw new Refusal(400, 'Reused manifest');
        }
        for (const id of new Set([...objects, head])) {
          const row = status.get(vault, id);
          if (!row) throw new Refusal(422, 'Missing encrypted object');
          if (row.staged !== null) touch.run(null, vault, id);
        }
        const next = (current?.revision ?? 0) + 1;
        append.run(vault, next, head, parent, Date.now());
        db.exec('COMMIT');
        return latest.get(vault);
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
