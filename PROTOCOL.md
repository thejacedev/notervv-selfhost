# Notervv sync protocol v1

One server represents a single account. Use HTTPS. Clients send `Authorization: Bearer nd1_<64 lowercase hex digits>` on all calls except the public health check. The configured hash is SHA-256 of the full ASCII token including its prefix. Generate 32 random bytes per token. No signup, cookies, client-supplied filesystem paths or administrative API.

## Requests

All identifiers are lowercase SHA-256 hex. Let `V` be `/v1/vaults/{vault}`. A vault ID is the SHA-256 digest of the full ASCII vault key string `nv1_<64 lowercase hex digits>`. The service only learns the ID. The client decodes the 64 hex digits as the raw AES key.

| Method and route | Result |
| --- | --- |
| `GET /healthz` | 200 with a database readiness check |
| `GET /v1/vaults?after=ID` | Up to 100 heads ordered by vault ID, exclusive cursor |
| `GET V/head` | Current commit or 404 |
| `GET V/commits?before=N` | Up to 100 commits, descending revision, exclusive cursor |
| `GET V/commits/N` | One historical commit |
| `PUT V/objects/ID` | Stage raw encrypted bytes as `application/octet-stream`. Idempotent, returns 204 |
| `GET V/objects/ID` | Raw encrypted bytes scoped to this vault |
| `POST V/commits` | Publish an `application/json` snapshot, returning the commit with status 201 |

A commit contains `vault`, `revision` (starting at 1), `head` (encrypted manifest ID), `parent` (previous manifest ID, initially null), and `created` (server Unix milliseconds). Times are informational.

1. Fetch the current commit. Explicit creation starts with a null parent and empty tree. A missing head during normal sync is an error.
2. Encrypt and stage each changed file. Each object ID is the SHA-256 of the whole encrypted envelope. Reuse previous object IDs for unchanged paths.
3. Encrypt and stage the full updated manifest, then send `{"parent":previousHead,"head":newManifestID,"objects":[...allReferencedFileIDs]}`. `objects` MUST list every file object the manifest references, unchanged files included: an object that no kept commit lists is removed with old history. Supply IDs as JSON strings and the initial parent as JSON null. No plaintext hashes, paths or keys go into the request.
4. The server checks that the parent is current, verifies object existence and atomically marks the objects permanent and advances the head. An identical immediate retry returns the same commit. Uncommitted objects expire after 24 hours, checked on startup and hourly. Clients cannot rewrite history. The server removes old revisions itself: each published object records the latest revision whose commit lists it, so removing the revisions before N also removes every object with an older latest revision, without reading any manifest. It keeps `HISTORY_DAYS` days and at least `HISTORY_REVISIONS` revisions, and under quota pressure at least the latest 5. A client whose pinned revision is gone (404) merges against an empty base, like a first sync.
5. Clients validate and decrypt the manifest and verify each fetched object's digest, GCM tag and decrypted file digest. Validate relative paths before writing. Save the local sync point only after applying changes. A failed local apply can leave some files updated. Re-running sync reconciles against the last completed sync point.

Responses include 400 for invalid objects or commits, 401 for an unrecognized token, 404 for missing resources, 409 for a stale parent, 413 for oversized bodies, 415 for unsupported media, 422 for missing referenced objects, 503 for a busy service and 507 for a full payload quota. Refetch and re-plan on 409. Avoid blind force pushes.

## Envelopes

Use standard AES-256-GCM with an independently generated 12-byte random IV and a 16-byte authentication tag. Each binary object is the concatenation of ASCII `NVS1`, the IV, ciphertext and tag. The additional authenticated data is UTF-8, with no trailing newline.

| Object | Authenticated data |
| --- | --- |
| File | `NVS1/{vault}/file/{relativePath}` |
| Manifest | `NVS1/{vault}/tree/{revision}/{parent}` |

Use decoded relative paths joined with forward slashes and decimal revision numbers. For revision 1, use the literal `-` for the authenticated parent. The manifest plaintext is a UTF-8 JSON array of triples `[relativePath, plaintextSHA256Hex, encryptedObjectID]`. Reject duplicate paths, invalid hashes and paths outside the vault. The service can only check framing, size and object IDs. Encryption and authenticated decryption are the responsibility of trusted client builds.

See [the portable client](client/sync.ts) and [Node crypto adapter](client/node.mjs) for executable examples.
