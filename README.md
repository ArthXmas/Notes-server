# Notes server

The self-hosted backend for the Notes phone app. One small Docker container with a SQLite database.
It stores user accounts, notes, list types (sections and sub-sections) and priorities, and it has a
sync endpoint so phones can capture notes offline and catch up later.

The phones talk to this server directly over Tailscale. No cloud service or AI is involved at runtime.

## How sharing works

- Everyone has their own login. The **first account created becomes the admin**. After that,
  sign-up is closed, and the admin adds people (`POST /api/users`).
- Each list type is **joint** (everyone sees it and adds to it, e.g. Shopping) or **personal**
  (only its owner sees it). Sub-sections of a personal list are personal too.
- A note is visible to whoever can see its list. A note with no list is only visible to its author.
- Default lists on first run: To do, Shopping, Ideas, General (all joint). Default priorities: High, Medium, Low.
  All of these can be renamed, added or removed.

## Install on HexOS

HexOS runs on TrueNAS, so it can run this as a custom Docker app. There are two ways to install it.

### Option A: Install via YAML (no command line)

1. On GitHub, open the repo's **Actions** tab and check that "Build server image" has run successfully.
   It publishes the image to `ghcr.io/arthxmas/notes-server`.
2. On GitHub, open your profile > **Packages** > `notes-server` > **Package settings**, and either
   make the package public (it contains only the server code, no data or passwords) or keep it
   private and add registry credentials on TrueNAS (a GitHub token with `read:packages`, added under
   **Apps > Configuration > Sign-in to a Docker registry > Add Registry**, URI `https://ghcr.io`).
3. On the server, create a folder for the database, for example a dataset `apps/notes-server` on your pool,
   using **Datasets > Add Dataset** with **Dataset Preset: Apps**. That lets TrueNAS's `apps` user (568)
   write to it, and the YAML runs the server as that user.
4. Open the TrueNAS web UI, then go to
   **Apps > Discover Apps > ⋮ (next to Custom App) > Install via YAML**.
5. Paste the contents of `docker-compose.hexos.yml`, replacing the
   `/mnt/YOUR-POOL/...` path, name the app `notes-server`, and save.

### Option B: Build on the server from a shell

```sh
git clone https://github.com/ArthXmas/Notes-server.git
cd notes-server
docker compose up -d --build
```

The database is kept in `./data` next to the compose file.

### Check it works

From any device on your tailnet, open `http://<server-tailscale-name>:8080/api/health`.
You should see `{"ok":true,...}`.

## Tailscale

1. Make sure the HexOS server itself is on your tailnet (the TrueNAS app catalog has a Tailscale app).
2. Note its MagicDNS name (e.g. `hexos`) or `100.x.y.z` address in the Tailscale admin console.
3. In the phone app, set the server address to `http://<that-name>:8080`.

Traffic over Tailscale is already encrypted end to end. iPhones prefer HTTPS for apps, so step 4 of the
plan will likely add `tailscale serve` to give the server an `https://….ts.net` address.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | Port inside the container |
| `DATA_DIR` | `/data` | Where `notes.db` is stored |
| `ALLOW_REGISTRATION` | `false` | `true` lets anyone who can reach the server create an account |
| `JWT_SECRET` | generated | Secret for sign-in tokens. Generated once and stored in the database if empty |
| `TOKEN_LIFETIME` | `180d` | How long a phone stays signed in |

## Backups

Everything lives in `notes.db` (plus `-wal`/`-shm` files while running) in the data folder. Include
that folder in your TrueNAS snapshot or backup schedule.

## API

All endpoints except health, auth status, register and login need `Authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Health check |
| GET | `/api/auth/status` | `{ needsSetup, registrationOpen }` for the first-run screen |
| POST | `/api/auth/register` | `{ username, password, displayName }` → `{ token, user }` |
| POST | `/api/auth/login` | `{ username, password }` → `{ token, user }` |
| GET | `/api/me` | Current user |
| PUT | `/api/me/password` | `{ currentPassword, newPassword }` |
| GET/POST | `/api/users` | Admin: list / create users |
| GET/POST | `/api/list-types` | List / create (`{ name, parentId?, sortOrder?, personal? }`) |
| PATCH/DELETE | `/api/list-types/:id` | Rename, move, reorder / delete |
| GET/POST | `/api/priorities` | List / create (`{ name, rank, color }`) |
| PATCH/DELETE | `/api/priorities/:id` | Edit / delete |
| GET | `/api/notes` | Search and filter: `q`, `listTypeId`, `includeSubsections`, `priorityId` (comma list), `done`, `owner=me\|joint\|personal` |
| POST | `/api/notes` | Create (`{ id?, text, listTypeId, priorityId }`) |
| PATCH/DELETE | `/api/notes/:id` | Edit / delete |
| GET | `/api/lists` | Lists page: `{ sections: [{ ..., notes, children: [...] }], unfiled }` |
| GET | `/api/sync?since=N` | Pull changes after cursor N |
| POST | `/api/sync` | Push offline changes |

### Offline sync

The phone keeps a local copy and a `cursor` number.

1. **Capture offline**: the phone makes the note with its own UUID and saves it locally as "pending".
2. **Push**: `POST /api/sync` with `{ notes: [{ id, text, listTypeId, priorityId, done, deleted, createdAt, updatedAt, baseVersion }] }`.
   `baseVersion` is the note's `version` the phone last saw (leave it out for new notes).
   Each note comes back as `applied`, `rejected` (with `error`), or `conflict`.
3. **Conflicts**: if someone else changed the note since `baseVersion`, the edit with the later
   `updatedAt` wins. If the server wins, the response includes the server's copy for the phone to keep.
4. **Pull**: `GET /api/sync?since=<cursor>` returns changed `notes` (deletions come as `deleted: true`),
   `removedNoteIds` (notes the user can no longer see), changed `listTypes` and `priorities`, and the new `cursor`.

## Development

```sh
npm install
npm test          # API tests against an in-memory database
npm start         # http://localhost:8080
```
