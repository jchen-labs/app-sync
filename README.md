# app-sync

Offline-first sync for small personal web apps, using a **private GitHub repo** as the hub. Each app keeps its data on the device (`localStorage`) and syncs one JSON file through the GitHub REST contents API. Every change becomes a commit, so the repo's history is a full record of the data.

It has no dependencies and no build step. Each file in `src/` runs as a plain `<script>` or as an ES module, and adds itself to `globalThis.AppSync`.

```html
<script src="vendor/app-sync/merge.js"></script>
<script src="vendor/app-sync/github-store.js"></script>
<script src="vendor/app-sync/engine.js"></script>
```

## Document format

```
{ app, v: 1, collections: { [collection]: { [id]: record } } }
```

- **Records:** every record has an `id` and an `updated` timestamp in ms.
- **Deletes:** a delete is kept as a marker, `{ id, deleted: true, updated }`, so it spreads to other devices instead of the item coming back.
- **On disk:** `serializeDoc` writes one record per line, with sorted collections, ids and keys, so a commit diff shows exactly which records changed.

## Merge rules (`mergeDocs`)

For each record, the merge compares the local copy, the remote copy, `base` (the record's version at the last sync) and `dirty` (whether it was changed locally since then):

| Situation | Result |
|---|---|
| The record exists on one side only | That side's copy |
| Only the local copy changed | Local |
| Only the remote copy changed | Remote |
| Both changed | The newer `updated` wins. The other version is returned as a **conflict** and appended to the conflicts file, so nothing is dropped without a trace. |

## Sync engine (`createSyncEngine`)

- **`markDirty(collection, id)`:** call it after every local change. The queue is saved at once, so edits survive the app being killed, even in the middle of a sync.
- **`syncNow(reason)`:** read, merge, write, with up to 3 attempts if the file changed in between, then log any conflicts and apply the merged result. Only one sync runs at a time. If a call arrives during a sync, it triggers exactly one more run afterwards.
- **`scheduleSync(ms = 4000)`:** a debounced sync after edits.
- **`status()`:** returns `{ configured, lastSync, pending, lastError, conflicts, warning }`. `warning` is one of:
  - **`'auth'`:** GitHub rejected the token.
  - **`'stale'`:** changes have been waiting more than 3 days.
  - **`null`:** nothing to warn about.
- **`attachLifecycle(engine)`:** syncs when the page becomes visible (open), when it's hidden (close) and when the device comes back online.
- **Config:** `loadConfig` and `saveConfig` use the shared `localStorage` key `appsync.config`, which holds `{ token, repo, device }`.
- **`requestPersistence()`:** asks the browser not to evict the app's storage on its own.

## GitHub store (`createGitHubStore`)

- **Methods:** `read(path)`, `write(path, text, sha, message)` and `testAccess()`.
- **The token:** a fine-grained personal access token with **Contents: Read and write** on the hub repo only.
- **Errors:** a stale sha raises `ConflictError`. A rejected token (401, or a 403 that isn't a rate limit) raises `AuthError`.

## Tests

```
npm test      # node --test, Node 18+
```
