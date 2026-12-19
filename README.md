# Notervv SelfHost

One person, any number of vaults and devices. Run one small HTTP service with a persistent SQLite volume. The Noteriv desktop and phone apps and the optional folder CLI encrypt files and their paths locally. Devices exchange snapshots, upload only changed files, retain history and keep both versions of conflicting edits.

**Save each vault key in a password manager before syncing.** Neither the server nor the device token can recover it. Protect the original files on each device separately.

## 1. Give each device a token

On desktop, open a vault and go to **Settings → Sync → Notervv SelfHost → Connect**. Choose **Generate token**, save the token privately, then choose **Copy hash** for Railway. On an already connected desktop, choose **New device token** to set up a phone or another computer. Set up a separate token per device.

If you prefer the CLI, run the following on a trusted computer using Node 24 or Node 22.18+ on the 22.x line.

```sh
node client/cli.mjs device
```

| Value | Where it belongs |
| --- | --- |
| `nd1_…` device token | On one device. Reuse it for that device's vaults. |
| 64-character device hash | In the server variable `DEVICE_HASHES`. Separate hashes with commas. Keep a private list of which hash belongs to each device. |
| `nv1_…` vault key | On devices that open that particular vault, and in a separate secure backup. |

Only hashes go in the server configuration. The server receives the bearer token over HTTPS for each authenticated request. Keep tokens, keys and client environment files out of Git, logs, screenshots and server backups. Use the built-in generators. Human-chosen strings are unsuitable.

## 2. Start the server

### Railway

Use a dedicated Railway project. The [infrastructure definition](.railway/railway.ts) creates a Dockerfile service named `notervv`, a 1,024 MB volume at `/data`, daily volume backups and a health check at `/healthz`. Review your plan's storage and backup charges. The server refuses to start on Railway without the expected volume.

1. Add a shared project variable called `DEVICE_HASHES` in your target environment. Paste your comma-separated hashes.
2. Use a Railway CLI that supports `railway config` (5.42.1 or later for this SDK). Run these commands here. Check that the plan targets the right project and creates the service and volume before applying.

```sh
npm ci
railway login
railway link
railway config plan
railway config apply
railway up --service notervv
```

3. Generate a public HTTPS domain for **notervv** in Railway networking. Visit `https://YOUR-DOMAIN/healthz` and expect `{"ok":true}`. Use just the origin on devices. Railway provides `PORT`.
4. For a manual deployment, deploy this repository's Dockerfile, attach the volume at `/data`, set `DEVICE_HASHES`, configure the same health check and enable backups. Keep one instance. See [Railway infrastructure as code](https://docs.railway.com/infrastructure-as-code) and [persistent volumes](https://docs.railway.com/volumes).

### Docker Compose

```sh
cp .env.example .env
# Set DEVICE_HASHES in .env before starting.
docker compose up --build -d
curl --fail http://127.0.0.1:8080/healthz
```

Compose binds to loopback and saves data in the `vault-data` volume. For phones, put an HTTPS reverse proxy in front of port 8080. Pass the Authorization header, disable body and credential logging and allow PUT bodies of at least 32 MiB plus 32 bytes. Keep the raw HTTP port private.

For local development, use `node --env-file=.env server/start.mjs`. Both server and CLI use only Node built-ins at runtime. The default database is `./data/notervv/vaults.sqlite` locally and `/data/notervv/vaults.sqlite` in the container. The container creates its own data directory and drops root privileges before listening.

## 3. Connect phones

Use a build of Noteriv that includes **Settings → Notervv SelfHost**. The integration needs the native Expo Crypto and SecureStore modules. Rebuild the app when upgrading from a version without them. The legacy WebDAV form uses a different protocol.

- **First phone** — Open the local vault, disconnect Git and WebDAV for it, enter the server URL and device token, then select **Generate a key for a new vault**. Save the key privately. Choose **Create vault and sync**.
- **Other phones** — Open an empty local vault, enter the same server URL, that phone's token and the saved vault key. Choose **Join vault and sync**. Joining a nonempty folder merges its supported files into the vault. A mistyped key cannot silently start a new vault.
- **More vaults** — Repeat with a fresh key for each. Local names may differ across phones. **Show vault key** on a connected phone lets you enroll another one.
- **Sync timing** — The app checks linked vaults on launch and once a minute while open, one at a time. Use **Sync now** to see the current revision, transfer counts and any conflicts or errors. Offline edits remain local until a successful sync. Leave the app open for large transfers.

## 4. Connect the desktop app

Open a separate local folder for each vault. Remove the Git remote and set the additional provider to None for this vault. Open **Settings → Sync → Notervv SelfHost → Connect**, then enter the HTTPS address and this computer’s device token.

- To join a phone vault, use **Show vault key** on your phone, enter that key on desktop and select **Join vault and sync**. Starting with an empty folder downloads the vault. Existing files are merged.
- To create a vault, select **Generate a key for a new vault**, save the key and choose **Create vault and sync**. Confirm the folder and server. Other devices join using this vault key and their own device tokens.
- **Sync now** runs immediately. **Sync schedule** controls automatic runs. If the system credential store is unavailable, the desktop app warns you that credentials will need to be re-entered after restarting.
- Open **Version history → Recover copy…** and select a location outside your vaults. Copy any files you want from the recovered revision into the active vault and sync.

## Optional folder CLI

Use the CLI for separate folders on machines without the desktop app. Avoid running two sync clients on the same folder. The CLI runs once per invocation.

In a private Bash session, use the following commands to join a vault created on the phone. The two prompts hide input and keep secrets out of shell history.

```bash
export SYNC_URL=https://YOUR-DOMAIN
read -rsp 'Device token ' DEVICE_TOKEN && echo
read -rsp 'Vault key ' VAULT_KEY && echo
export DEVICE_TOKEN VAULT_KEY
mkdir -p "$HOME/Notes"
node client/cli.mjs sync "$HOME/Notes"
node client/cli.mjs history
node client/cli.mjs checkout 2 "$HOME/Recovered-revision-2"
unset VAULT_KEY DEVICE_TOKEN
```

To start a vault from the desktop instead, run `node client/cli.mjs key` locally, save the result and use it at the vault key prompt. Use `init DIR` once in place of the first `sync DIR`. Revision 1 is the empty initial tree. If the first upload is interrupted after creation, retry with `sync DIR`.

`history [BEFORE]` lists up to 100 commits newest first, optionally before a revision. `checkout REV NEW_DIR` only writes into a newly created directory. Restore selected files by copying them back to the active folder and syncing. The CLI keeps a revision and digest per real folder path under `$XDG_STATE_HOME/notervv` or `~/.local/state/notervv`. Use separate, non-overlapping directories for different vaults. If a process was killed, remove its reported stale `.lock` file only after checking no sync is running for that directory.

## What happens during sync

- Compare local content hashes and the encrypted remote manifest with the last shared revision. Unchanged syncs read just the head from the network. New snapshots reuse unchanged encrypted file objects. A changed file is transferred as a whole.
- The server checks the expected parent inside an SQLite transaction. A competing push makes the client fetch and merge again, up to three attempts. A device with older unsynced edits keeps the server version in place and adds a named conflict copy of its local version. Review and merge these files manually.
- A deletion propagates to other devices' trash. An edit wins over a concurrent deletion. First sync does not delete files. An entirely empty local listing normally downloads the remote files again to guard against missing storage. To deliberately delete everything from an already synced folder, use `sync DIR --allow-empty` on the CLI. Revisions within the kept history (below) remain recoverable.
- Only [supported vault file extensions](client/sync.ts) are included, covering notes, canvas files, text, structured data, images, PDF, audio and video. Hidden files and folders, app metadata, trash and dependencies stay local. A file over 32 MiB, or one whose name Windows can't use (`< > : " | ? *`, a trailing space or dot, or a reserved name such as `CON`), stays on its own device and is named in each sync's result; the rest syncs. Such a name already on the server is left there untouched. Symlinks and path collisions can stop a run. Case-only renames may require an intermediate name.
- No configured vault count limit. Each file and manifest is limited to 32 MiB and each revision to 100,000 distinct file objects. The server accepts six simultaneous authenticated requests. More devices can retry. The default `MAX_STORAGE_BYTES` is 750,000,000 bytes of encrypted payload across all history and staged uploads. Increase storage and the quota together, allowing room for database indexes, journaling and backups.
- History is kept for `HISTORY_DAYS` (default 30), and always the latest `HISTORY_REVISIONS` (default 20) revisions; the hourly sweep removes older revisions with the encrypted objects only they list. When an upload would pass the quota, the server first removes the vault's oldest revisions, keeping at least the latest 5, and answers 507 only if that would not make room. A device whose last synced revision was removed merges as on a first sync: it deletes nothing, and a file changed on both sides gets a conflict copy.

## Security and recovery

Each vault uses an independent, device-generated 256-bit key. Clients use AES-256-GCM with a new random 96-bit IV and 128-bit tag per encryption. The authenticated data binds each object to the vault and path, or to the revision and parent for a manifest. The full file list, plaintext hashes and names are encrypted. The server stores no vault names. See the [protocol](PROTOCOL.md), [Expo Crypto](https://docs.expo.dev/versions/latest/sdk/crypto/), [SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/) and [OWASP storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html).

**Limits** — The server can observe vault identifiers, encrypted sizes, object relationships, requests and timing. A device token gives account-wide ciphertext access and permission to append history. Any holder of a vault key and its encrypted data can read that vault. Files on your devices are ordinary local files. A compromised endpoint, exposed key, malicious update, or unencrypted second provider can expose them. A malicious server can withhold data, damage availability or show different histories to clients. Local pins catch simple rollbacks, without proving that every device saw the same history. This implementation has not had an independent security audit.

**Lost phone** — Remove its hash from `DEVICE_HASHES` and restart or redeploy. Issue a new token to a replacement phone. Revocation cannot erase already downloaded data. If a vault key may have leaked, sync a trusted copy into a fresh vault with a new key and new device credentials. Old copies stay vulnerable to the old key.

**Backups** — Keep independent encrypted database backups and separate vault-key backups. Take a volume snapshot or stop the service and copy the entire data directory, including any SQLite side files. Restore into an empty volume with the same permissions. Check health and recover a revision into a new folder first. After restoring an older database, use a fresh local directory and compare with surviving device files. Rollback checks deliberately stop an existing checkout from accepting an older head.

## Development

```sh
npm ci
npm run check
npm test
```

The integration suite uses temporary directories and loopback HTTP. It exercises concurrency, history, ciphertext storage, device revocation, interruptions and CLI recovery. The matching Noteriv app vendors `client/sync.ts` as `phone/lib/selfhost-core.ts` so each repository builds independently. Keep these files identical. From the app's `phone` directory, set `SELFHOST_REPO` to this checkout's absolute path and run `npm test` for the cross-repository suite.
