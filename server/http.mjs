import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { digest, isId, openStore, Refusal } from './store.mjs';

const MAX_OBJECT = 32 * 1024 * 1024 + 32;
const MAX_COMMIT = 8 * 1024 * 1024;

export function settings(env) {
  const hashes = (env.DEVICE_HASHES ?? '').split(',').map(s => s.trim());
  if (!hashes.every(isId)) throw new Error('Set DEVICE_HASHES to comma-separated device SHA-256 hashes.');
  const quota = Number(env.MAX_STORAGE_BYTES || 750_000_000);
  if (!Number.isSafeInteger(quota) || quota <= 0) throw new Error('Invalid MAX_STORAGE_BYTES');
  const days = Number(env.HISTORY_DAYS || 30);
  const revisions = Number(env.HISTORY_REVISIONS || 20);
  if (!Number.isSafeInteger(days) || days < 0) throw new Error('Invalid HISTORY_DAYS');
  if (!Number.isSafeInteger(revisions) || revisions < 1) throw new Error('Invalid HISTORY_REVISIONS');
  return { hashes, quota, history: { days, revisions } };
}

async function body(req, type, max) {
  if (req.headers['content-type']?.split(';')[0] !== type || req.headers['content-encoding']) {
    throw new Refusal(415, 'Unsupported media type');
  }
  if (Number(req.headers['content-length']) > max) throw new Refusal(413, 'Request too large');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new Refusal(413, 'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function number(value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Refusal(400, 'Expected positive integer');
  }
  return Number(value);
}

export function createService({ filename, hashes, quota, history }) {
  const store = openStore(filename, quota, history);
  const credentials = hashes.map(h => Buffer.from(h, 'hex'));
  let active = 0;
  const sweep = () => {
    try { store.sweep(); } catch { console.error('Could not expire staged uploads or old history'); }
  };
  sweep();
  const timer = setInterval(sweep, 3_600_000).unref();

  const server = createServer({ requestTimeout: 120_000, headersTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const get = req.method === 'GET';
    const json = (code, value) => {
      if (value === undefined) throw new Refusal(404, 'Not found');
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      if (get && req.url === '/healthz') {
        store.check();
        return json(200, { ok: true });
      }
      const match = /^Bearer (nd1_[0-9a-f]{64})$/.exec(req.headers.authorization);
      const hash = Buffer.from(digest(match?.[1] ?? ''), 'hex');
      if (!match || !credentials.some(h => timingSafeEqual(h, hash))) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new Refusal(401, 'Device token required');
      }
      if (active >= 6) throw new Refusal(503, 'Try again shortly');
      active++;
      res.once('close', () => { active--; });

      const [path, query] = req.url.split('?');
      const args = new URLSearchParams(query);
      if (get && path === '/v1/vaults') {
        const after = args.get('after') ?? '';
        if (after && !isId(after)) throw new Refusal(400, 'Invalid cursor');
        return json(200, store.list(after));
      }
      const route = /^\/v1\/vaults\/([0-9a-f]{64})\/(head|commits|objects)(?:\/([a-z0-9]+))?$/.exec(path);
      if (!route) throw new Refusal(404, 'Not found');
      const [, vault, resource, id] = route;
      if (resource === 'head' && get && !id) return json(200, store.head(vault));
      if (resource === 'commits') {
        if (get && id) return json(200, store.revision(vault, number(id)));
        if (get) {
          const before = args.has('before') ? number(args.get('before')) : Number.MAX_SAFE_INTEGER;
          return json(200, store.history(vault, before));
        }
        if (!id && req.method === 'POST') {
          const bytes = await body(req, 'application/json', MAX_COMMIT);
          let input;
          try { input = JSON.parse(bytes.toString('utf8')); }
          catch { throw new Refusal(400, 'Invalid JSON'); }
          return json(201, store.commit(vault, input));
        }
      }
      if (resource === 'objects' && isId(id)) {
        if (get) {
          const data = store.get(vault, id);
          if (!data) throw new Refusal(404, 'Object not found');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
          return res.end(data);
        }
        if (req.method === 'PUT') {
          store.put(vault, id, await body(req, 'application/octet-stream', MAX_OBJECT));
          return res.writeHead(204).end();
        }
      }
      throw new Refusal(405, 'Unsupported request');
    } catch (error) {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      if (error instanceof Refusal) return json(error.status, { error: error.message });
      console.error('Storage or request failed', error.code ?? 'unknown');
      json(500, { error: 'Internal error' });
    }
  });
  server.maxConnections = 128;
  server.once('close', () => {
    clearInterval(timer);
    store.close();
  });
  return server;
}
