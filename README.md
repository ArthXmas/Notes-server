# Notes server

The self-hosted backend for the Notes phone app. One small Docker container with a SQLite database.
It stores user accounts, notes, list types (sections and sub-sections) and priorities, and it has a
sync endpoint so phones can capture notes offline and catch up later.

The phones talk to this server directly over Tailscale. No cloud service or AI is involved at runtime.

## The phone app

The server also serves the phone app itself (in `public/`), the same way FilmRadar works: open the
server's `https://notes.<your-tailnet>.ts.net` address on the phone and add it to the home screen.

- **iPhone:** open the address in Safari, tap Share, then **Add to Home Screen**.
- **Android:** open it in Chrome, tap ⋮, then **Add to Home screen** / **Install app**.

It needs the `https://` address (not `http://notes:8080`) so it can work offline. The home screen is just
the text box and the List, Priority and Due dropdowns, plus a settings cog. Notes are saved on the phone first and synced through
`/api/sync`, so capturing works with no connection. The Lists page (sections, sub-sections, search,
priority/shared/personal/done filters) also works offline from the phone's copy. Settings has lists,
priorities, people (admin) and password. Lists are added, renamed and deleted on the Lists page
(**New list**, and the **⋯** button on each list). Updating the server updates the app on phones automatically.

### Recently deleted

Deleting a list moves it, with its sub-sections and their notes, to **Recently deleted** (the button under
**New list** on the Lists page) for 30 days. **Restore** brings it all back, for everyone if it's a shared
list. Restoring a sub-section also restores the list it was in. After 30 days it no longer shows there.

### Due-date reminders

Turn them on per phone in Settings > Reminders. The server checks every minute and sends one push
notification when a note comes due (not if it's ticked off): to everyone for a note in a shared list, to the
author for a personal one. Changing the due time sets a new reminder. On iPhone this needs iOS 16.4+ and the
Home Screen app. Notifications go through Apple's / Google's push services, so the server needs internet
access and the phone needs signal (Tailscale isn't needed for the notification itself).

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
   make the package public (it contains only the server code, no data or passwords). Registry
   credentials added in TrueNAS didn't work for Install via YAML apps in testing, so public is the supported route.
3. On the server, create a folder for the database, for example a dataset `apps/notes-server` on your pool,
   using **Datasets > Add Dataset** with **Dataset Preset: Apps**. That lets TrueNAS's `apps` user (568)
   write to it, and the YAML runs the server as that user.
4. Open the TrueNAS web UI, then go to
   **Apps > Discover Apps > ⋮ (next to Custom App) > Install via YAML**.
5. Paste the contents of `docker-compose.hexos.yml`, replacing the Tailscale auth key and the
   `/mnt/YOUR-POOL/...` path, name the app `notes-server`, and save.

### Option B: Build on the server from a shell

```sh
git clone https://github.com/ArthXmas/Notes-server.git
cd notes-server
docker compose up -d --build
```

The database is kept in `./data` next to the compose file.

### Check it works

From any device on your tailnet, open `https://notes.<your-tailnet>.ts.net/api/health`.
You should see `{"ok":true,...}`.

## Tailscale

The HexOS YAML runs a Tailscale sidecar next to the server (the same pattern as FilmRadar), so the
server itself doesn't need to be on Tailscale.

1. Generate an auth key at https://login.tailscale.com/admin/settings/keys and paste it into `TS_AUTHKEY`.
2. After install, a machine called `notes` appears. Disable its key expiry in the admin console.
3. Phones use `https://notes.<your-tailnet>.ts.net` (Tailscale serve, with a real certificate).
   `http://notes:8080` also works from computers on the tailnet.

## Updating

### Automatic (the default in `docker-compose.hexos.yml`)

Every push to `main` builds a new `ghcr.io/arthxmas/notes-server:latest` image. The YAML's `updater`
service ([Watchtower](https://github.com/nicholas-fedor/watchtower), the maintained fork) checks once an hour
and, when there's a new image, restarts `notes-server` on it. Nothing to do by hand. On the first start of
any new version the launcher backs up `notes.db` to `backups/` first, so lists and notes are always kept.
The updater only manages containers labelled `com.centurylinklabs.watchtower.scope: notes`, so other apps
(FilmRadar, Finance) aren't touched. To switch back to manual updates, set the `enable` label on
`notes-server` to `"false"`.

If another app on the same server runs its own Watchtower, that one needs its own `--scope` (or `--scope none`).
An unscoped Watchtower treats other instances as duplicates and stops them, and it updates every labelled
container regardless of scope ([Watchtower docs](https://containrrr.dev/watchtower/running-multiple-instances/)).

### By zip (manual fallback, like FilmRadar)

Every build on `main` also publishes **notes-server.zip** on the
[latest release](https://github.com/ArthXmas/Notes-server/releases/latest). To update:

- **From the app:** Settings > Server > **Upload update zip** (admin only). The server saves it in the data
  folder and restarts.
- **Or by hand:** copy the zip into the data folder (any name starting `notes-server` and ending `.zip`)
  and restart the app in TrueNAS.

On start, `src/launcher.js` looks for the newest `notes-server*.zip` in the data folder. If it's new, it
backs up the database to `backups/` (the last 10 are kept), unpacks the zip into `app/` (the previous copy
stays in `app.old/`) and runs it. `notes.db` itself is never touched, so all lists and notes are kept. If the
update won't start, the version built into the image runs instead. Whichever is newer wins, the zip or the
image, so pulling a newer image also still works. An update that adds a new npm package needs a new image.
Whenever a version runs for the first time, whichever way it arrived, the database is backed up first.


| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | Port inside the container |
| `DATA_DIR` | `/data` | Where `notes.db` is stored |
| `ALLOW_REGISTRATION` | `false` | `true` lets anyone who can reach the server create an account |
| `JWT_SECRET` | generated | Secret for sign-in tokens. Generated once and stored in the database if empty |
| `TOKEN_LIFETIME` | `180d` | With **Keep me signed in** (on by default): how long a sign-in lasts if the phone isn't used. The app renews it daily while in use |
| `SHORT_TOKEN_LIFETIME` | `12h` | Without **Keep me signed in**: the sign-in also ends when the app is closed |
| `VAPID_SUBJECT` | repo URL | Contact URL or `mailto:` sent to push services with reminders |
| `TZ` | UTC | Time zone used in reminder text (the HexOS YAML sets `Europe/London`) |
| `ALLOW_CODE_UPDATES` | `true` | `false` turns off uploading update zips from Settings (copying a zip into the data folder still works) |

## Backups

Everything lives in `notes.db` (plus `-wal`/`-shm` files while running) in the data folder. Include
that folder in your TrueNAS snapshot or backup schedule. Every zip update also saves a copy first in
`backups/notes-<date>-before-update.db`; to roll back, stop the app and copy one over `notes.db`.

## API

All endpoints except health, auth status, register and login need `Authorization: Bearer <token>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Health check |
| GET | `/api/auth/status` | `{ needsSetup, registrationOpen }` for the first-run screen |
| POST | `/api/auth/register` | `{ username, password, displayName }` → `{ token, user }` |
| POST | `/api/auth/login` | `{ username, password, remember? }` → `{ token, user }` (`remember: false` = 12-hour sign-in) |
| POST | `/api/auth/refresh` | Swap a kept sign-in's token for a fresh one |
| GET | `/api/me` | Current user |
| PUT | `/api/me/password` | `{ currentPassword, newPassword }` |
| GET/POST | `/api/users` | Admin: list / create users |
| GET/POST | `/api/list-types` | List / create (`{ name, parentId?, sortOrder?, personal? }`) |
| PATCH/DELETE | `/api/list-types/:id` | Rename, move, reorder / delete (to Recently deleted, with its sub-sections) |
| GET | `/api/list-types/deleted` | Recently deleted lists (last 30 days) with `noteCount` and `purgeAt` |
| POST | `/api/list-types/:id/restore` | Restore a deleted list, its sub-sections deleted with it, and its parents |
| GET/POST | `/api/priorities` | List / create (`{ name, rank, color }`) |
| PATCH/DELETE | `/api/priorities/:id` | Edit / delete |
| GET | `/api/notes` | Search and filter: `q`, `listTypeId`, `includeSubsections`, `priorityId` (comma list), `done`, `owner=me\|joint\|personal` |
| POST | `/api/notes` | Create (`{ id?, text, listTypeId, priorityId, dueAt? }`) |
| PATCH/DELETE | `/api/notes/:id` | Edit / delete |
| GET | `/api/lists` | Lists page: `{ sections: [{ ..., notes, children: [...] }], unfiled }` |
| GET | `/api/sync?since=N` | Pull changes after cursor N |
| POST | `/api/sync` | Push offline changes |
| GET | `/api/push/key` | Public key for push subscriptions |
| POST | `/api/push/subscribe` | Save this phone's push subscription (`PushSubscription.toJSON()`) |
| POST | `/api/push/unsubscribe` | `{ endpoint }` |
| POST | `/api/push/test` | Send a test notification to my phones |
| GET | `/api/admin/server` | Admin: version, build date, running from zip or image, backups |
| POST | `/api/admin/update` | Admin: upload an update zip (raw body); the server restarts to apply it |

### Offline sync

The phone keeps a local copy and a `cursor` number.

1. **Capture offline**: the phone makes the note with its own UUID and saves it locally as "pending".
2. **Push**: `POST /api/sync` with `{ notes: [{ id, text, listTypeId, priorityId, done, dueAt, deleted, createdAt, updatedAt, baseVersion }] }`.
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
