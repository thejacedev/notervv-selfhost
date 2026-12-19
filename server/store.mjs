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

// Under storage pressure, history is cut back no further than this.
const KEEP_UNDER_PRESSURE = 5;

// One writer per volume. No await between testing the parent and advancing HEAD.
// Published history is kept for `keep.days`, and always its latest
// `keep.revisions` revisions. Each committed object carries the latest
// revision that lists it (`last_rev`): cutting history at a revision removes
// the commits before it and every object no later commit lists. The server
// never needs to read a manifest for this.
export function openStore(filename, quota, keep = { days: 30, revisions: 20 }) {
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
      last_rev INTEGER,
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
  // Stores made before history was cut back: every published object counts
  // as listed by its vault's latest revision until newer revisions pass it.
  if (!db.prepare('PRAGMA table_info(objects)').all().some(c => c.name === 'last_rev')) {
    db.exec(`
      ALTER TABLE objects ADD COLUMN last_rev INTEGER;
      UPDATE objects SET last_rev =
        (SELECT max(revision) FROM commits c WHERE c.vault = objects.vault)
        WHERE staged IS NULL;
    `);
  }
  db.exec('CREATE INDEX IF NOT EXISTS live ON objects(vault, last_rev) WHERE staged IS NULL');
  // SQLite reads length(BLOB) from the record header without loading its data.
  const used = db.prepare('SELECT coalesce(sum(length(body)), 0) AS n FROM objects');
  let bytes = used.get().n;
  const status = db.prepare('SELECT staged FROM objects WHERE vault=? AND id=?');
  const read = db.prepare('SELECT body FROM objects WHERE vault=? AND id=?');
  const add = db.prepare('INSERT INTO objects (vault, id, body, staged) VALUES (?, ?, ?, ?)');
  const touch = db.prepare('UPDATE objects SET staged=? WHERE vault=? AND id=? AND staged IS NOT NULL');
  const listed = db.prepare('UPDATE objects SET staged=NULL, last_rev=? WHERE vault=? AND id=?');
  const heads = db.prepare('SELECT vault, max(revision) AS revision FROM commits GROUP BY vault');
  const since = db.prepare('SELECT min(revision) AS revision FROM commits WHERE vault=? AND created >= ?');
  const oldest = db.prepare('SELECT min(revision) AS revision FROM commits WHERE vault=?');
  const freeable = db.prepare(`SELECT last_rev, sum(length(body)) AS n FROM objects
    WHERE vault=? AND staged IS NULL AND last_rev < ? GROUP BY last_rev ORDER BY last_rev`);
  const dropCommits = db.prepare('DELETE FROM commits WHERE vault=? AND revision < ?');
  const dropObjects = db.prepare('DELETE FROM objects WHERE vault=? AND staged IS NULL AND last_rev < ?');
  const latest = db.prepare('SELECT * FROM commits WHERE vault=? ORDER BY revision DESC LIMIT 1');
  const revision = db.prepare('SELECT * FROM commits WHERE vault=? AND revision=?');
  const history = db.prepare('SELECT * FROM commits WHERE vault=? AND revision < ? ORDER BY revision DESC LIMIT 100');
  const list = db.prepare(`SELECT c.* FROM commits c WHERE c.vault > ?
    AND c.revision=(SELECT max(revision) FROM commits WHERE vault=c.vault)
    ORDER BY c.vault LIMIT 100`);
  const append = db.prepare('INSERT INTO commits VALUES (?, ?, ?, ?, ?)');
  const expire = db.prepare('DELETE FROM objects WHERE staged < ?');
  const ping = db.prepare('SELECT 1 FROM commits LIMIT 1');

  // Remove a vault's revisions before `keep` and the objects only they list.
  function prune(vault, keep) {
    if (!((oldest.get(vault)?.revision ?? keep) < keep)) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      dropCommits.run(vault, keep);
      dropObjects.run(vault, keep);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    bytes = used.get().n;
  }

  // Free at least `need` bytes of this vault's oldest history, keeping its
  // latest revisions. Nothing is removed when that would not be enough.
  function reclaim(vault, need) {
    const head = latest.get(vault);
    if (!head) return;
    const limit = head.revision - KEEP_UNDER_PRESSURE + 1;
    let freed = 0;
    for (const row of freeable.all(vault, limit)) {
      freed += row.n;
      if (freed >= need) return prune(vault, row.last_rev + 1);
    }
  }

  return {
    close: () => db.close(),
    check: () => ping.get(),
    list: after => list.all(after),
    history: (vault, before) => history.all(vault, before),
    head: vault => latest.get(vault),
    revision: (vault, number) => revision.get(vault, number),
    get: (vault, id) => read.get(vault, id)?.body,
    sweep(now = Date.now()) {
      // A client can retry an interrupted upload for a day.
      if (expire.run(now - 86_400_000).changes) bytes = used.get().n;
      for (const { vault, revision } of heads.all()) {
        const recent = since.get(vault, now - keep.days * 86_400_000)?.revision ?? revision + 1;
        prune(vault, Math.min(recent, revision - keep.revisions + 1));
      }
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
      if (bytes + body.length > quota) reclaim(vault, bytes + body.length - quota);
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
        const next = (current?.revision ?? 0) + 1;
        for (const id of new Set([...objects, head])) {
          if (!status.get(vault, id)) throw new Refusal(422, 'Missing encrypted object');
          listed.run(next, vault, id);
        }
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
