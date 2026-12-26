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

Notes installs the same way as Travel Atlas and FilmRadar: a stock `node:22-alpine` image, and the app
itself as **notes-server.zip** in the app's folder. There's no custom image to pull.

### The app's folder

```
Notes-Server/                 (a dataset made with the "Apps" preset, mounted at /data)
  notes-server.zip            the version to run
  old/                        earlier zips, to go back to
  app/                        the unpacked app (replaced on every update, never edit it)
  server-data/                everything that's kept: notes.db, backups/, update bookkeeping
```

A zip never contains `server-data`, so updates never touch your notes.

### First install

1. Make a dataset for Notes with **Datasets > Add Dataset**, **Dataset Preset: Apps** (the YAML runs as
   TrueNAS's apps user, 568).
2. Download **notes-server.zip** from the [latest release](https://github.com/ArthXmas/Notes-server/releases/latest)
   and copy it into that dataset.
3. Get a Tailscale auth key at https://login.tailscale.com/admin/settings/keys.
4. In TrueNAS: **Apps > Discover Apps > ⋮ (next to Custom App) > Install via YAML**. Name it `notes-server`,
   paste `docker-compose.hexos.yml`, change the `x-folder` line to your dataset's path and put the key in
   `TS_AUTHKEY`. Save.
5. On the Tailscale machines page, disable key expiry for the new `notes` machine.

On start, the YAML's command finds the newest `notes-server*.zip` in the folder. If its md5 differs from
`server-data/unpacked` (or nothing is unpacked yet) it unpacks it into `app/`, keeping the previous copy in
`app.old/`. A damaged zip is skipped and the installed version keeps running. With no zip and no app it
logs "Copy notes-server.zip into this app's folder" and retries every minute. Then `app/src/start.js` backs
up the database if this version hasn't run before, and starts the server.

### Moving from the earlier image-based install

Edit the existing app (**Apps > notes-server > Edit**) rather than deleting it, so its Tailscale login and
the `notes` address are kept. Stop it, copy notes-server.zip into the same folder, paste the new YAML with
the same folder path, and start it. On first start `notes.db` (with its `-wal`/`-shm` files and any
`backups/`) is moved into `server-data/`, then backed up.

### Check it works

From any device on your tailnet, open `https://notes.<your-tailnet>.ts.net/api/health`.
You should see `{"ok":true,...}`.

### Building it yourself instead

`docker compose up -d --build` with the repo's `docker-compose.yml` builds and runs an image (data in
`./data`). Updating from Settings is off there, since there is no zip to unpack.

## Tailscale

The HexOS YAML runs a Tailscale sidecar next to the server (the same pattern as FilmRadar), so the
server itself doesn't need to be on Tailscale. The login is kept in the `tailscale-state` volume, so
`TS_AUTHKEY` is only used on first install. Phones use `https://notes.<your-tailnet>.ts.net` (Tailscale
serve, with a real certificate). `http://notes:8080` also works from computers on the tailnet.

## Updating

Every push to `main` publishes **notes-server.zip** on the
[latest release](https://github.com/ArthXmas/Notes-server/releases/latest). CI builds it with its packages
installed inside `node:22-alpine` (so the compiled database driver matches) and runs it the way HexOS does
before publishing.

- **By hand (like FilmRadar):** stop the app in TrueNAS, move the old `notes-server.zip` into `old/`, copy in
  the new one, and start the app. If the release notes say the YAML changed, paste the new YAML first.
- **From the app:** Settings > Server > **Upload update zip** (admin only). The zip is saved in the folder,
  older zips move to `old/`, and the server restarts to unpack it.
- **Undo:** stop the app, move the current zip out and put the old one back from `old/`, start. Your notes stay.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | Port inside the container |
| `APP_FOLDER` | `/data` | The app's folder: update zips, `app/`, `old/` and `server-data/` |
| `DATA_DIR` | `APP_FOLDER/server-data` | Where `notes.db` and `backups/` are kept (`./data` when run with `npm start`) |
| `ALLOW_REGISTRATION` | `false` | `true` lets anyone who can reach the server create an account |
| `JWT_SECRET` | generated | Secret for sign-in tokens. Generated once and stored in the database if empty |
| `TOKEN_LIFETIME` | `180d` | With **Keep me signed in** (on by default): how long a sign-in lasts if the phone isn't used. The app renews it daily while in use |
| `SHORT_TOKEN_LIFETIME` | `12h` | Without **Keep me signed in**: the sign-in also ends when the app is closed |
| `VAPID_SUBJECT` | repo URL | Contact URL or `mailto:` sent to push services with reminders |
| `TZ` | UTC | Time zone used in reminder text (the HexOS YAML sets `Europe/London`) |
| `ALLOW_CODE_UPDATES` | `true` | `false` turns off uploading update zips in Settings (copying a zip into the folder still works) |

## Backups

Kept in `server-data/backups/`: one a day while the app runs (`daily-<date>.db`, last 14 kept) and one
before each new version starts for the first time (`before-update-<time>.db`, last 5 kept). Each is a
complete database. To roll back: stop the app, copy one over `server-data/notes.db`, start it. Also
include the folder in your TrueNAS snapshot schedule.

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
