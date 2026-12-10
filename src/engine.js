// app-sync · sync engine: keeps one app's data file in step with the hub repo, plus config and lifecycle helpers.
// Needs merge.js and github-store.js loaded first (it reads them from globalThis.AppSync when it runs).
// No import/export: runs as a classic <script> and as an ES module.
(() => {
  const CONFIG_KEY = 'appsync.config'; // shared by every app on the same origin: { token, repo, device }
  const STALE_MS = 259200000; // 3 days

  function loadConfig(storage) {
    let c = null;
    try { c = JSON.parse(storage.getItem(CONFIG_KEY)); } catch { /* corrupted: fall back to defaults */ }
    return { token: c?.token ?? '', repo: c?.repo ?? '', device: c?.device ?? '' };
  }
  function saveConfig(storage, { token = '', repo = '', device = '' }) {
    storage.setItem(CONFIG_KEY, JSON.stringify({ token, repo, device }));
  }

  // Ask the browser not to evict this origin's storage on its own (granted to installed apps on Android Chrome).
  async function requestPersistence() {
    try { return Boolean(await globalThis.navigator?.storage?.persist?.()); } catch { return false; }
  }

  // Sets of record keys, shaped { [collection]: { [id]: true } }.
  const count = (set) => Object.values(set).reduce((n, ids) => n + Object.keys(ids).length, 0);
  const union = (a, b) => {
    const out = structuredClone(a);
    for (const [c, ids] of Object.entries(b)) Object.assign((out[c] ??= {}), ids);
    return out;
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  function createSyncEngine({
    app, label, path, conflictsPath, getStore, getLocalDoc, applyDoc, storage,
    now = Date.now, device, onStatus = () => {},
  }) {
    const KEY = `appsync.${app}.state`;
    const fresh = { base: {}, dirty: {}, lastSync: null, lastError: null, conflicts: 0, authFailed: false, pendingSince: null };
    let state = { ...fresh };
    try { state = { ...fresh, ...JSON.parse(storage.getItem(KEY)) }; } catch { /* corrupted: start fresh */ }

    let inFlight = {}; // edits the running sync is pushing
    let running = null;
    let again = false;
    let timer = null;

    // Waiting edits = queued + in flight. Both are persisted, so an app killed mid-sync resends them on next open.
    const waiting = () => union(state.dirty, inFlight);
    const pendingCount = () => count(waiting());
    const persist = () => storage.setItem(KEY, JSON.stringify({ ...state, dirty: waiting() }));

    function status() {
      const pending = pendingCount();
      const stale = pending > 0 && state.pendingSince != null && now() - state.pendingSince > STALE_MS;
      return {
        configured: Boolean(getStore()), lastSync: state.lastSync, pending, lastError: state.lastError,
        conflicts: state.conflicts, warning: state.authFailed ? 'auth' : stale ? 'stale' : null,
      };
    }
    const report = () => { persist(); onStatus(status()); };

    function markDirty(collection, id) {
      if (pendingCount() === 0) state.pendingSince = now();
      (state.dirty[collection] ??= {})[id] = true;
      report();
    }

    // Read, merge, write the data file; on a stale sha re-read and try again (3 attempts in all).
    async function pushData(store) {
      const A = globalThis.AppSync;
      for (let attempt = 1; ; attempt++) {
        const remote = await store.read(path);
        const { merged, conflicts } = A.mergeDocs({
          local: getLocalDoc(), remote: remote && A.parseDoc(remote.text), base: state.base, dirty: inFlight,
        });
        const text = A.serializeDoc(merged);
        const hasRecords = Object.values(merged.collections).some((c) => Object.keys(c).length);
        if (remote ? text === remote.text : !hasRecords) return { merged, conflicts };
        try {
          await store.write(path, text, remote?.sha ?? null, `${label}: ${plural(count(inFlight), 'change')} from ${device()}`);
          return { merged, conflicts };
        } catch (e) {
          if (!(e instanceof A.ConflictError) || attempt >= 3) throw e;
        }
      }
    }

    // Append the replaced versions to the conflicts file (a JSON array, one entry per line).
    async function appendConflicts(store, conflicts) {
      const A = globalThis.AppSync;
      const at = new Date(now()).toISOString();
      const entries = conflicts.map((c) => ({ at, device: device(), ...c }));
      for (let attempt = 1; ; attempt++) {
        const current = await store.read(conflictsPath);
        let list = [];
        if (current) { try { list = JSON.parse(current.text); } catch { list = []; } }
        const all = [...list, ...entries];
        const text = `[\n${all.map((e) => JSON.stringify(e)).join(',\n')}\n]\n`;
        try {
          await store.write(conflictsPath, text, current?.sha ?? null, `${label}: ${plural(entries.length, 'conflict')} from ${device()}`);
          return;
        } catch (e) {
          if (!(e instanceof A.ConflictError) || attempt >= 3) throw e;
        }
      }
    }

    async function runOnce() {
      const store = getStore();
      if (!store) return { ok: false, error: 'not-configured', conflicts: 0 };
      inFlight = union(inFlight, state.dirty);
      state.dirty = {};
      try {
        const A = globalThis.AppSync;
        const { merged, conflicts } = await pushData(store);
        if (conflicts.length) await appendConflicts(store, conflicts);
        state.base = A.versionsOf(merged);
        inFlight = {};
        // Merge once more against the current local copy, so edits made while the request was in flight are kept.
        applyDoc(A.mergeDocs({ local: getLocalDoc(), remote: merged, base: state.base, dirty: state.dirty }).merged);
        Object.assign(state, {
          lastSync: now(), lastError: null, authFailed: false,
          conflicts: state.conflicts + conflicts.length, pendingSince: count(state.dirty) ? now() : null,
        });
        report();
        return { ok: true, conflicts: conflicts.length };
      } catch (e) {
        // Nothing local is touched: the edits go back in the queue and the error is shown.
        state.dirty = union(inFlight, state.dirty);
        inFlight = {};
        state.lastError = e.message;
        if (e instanceof globalThis.AppSync.AuthError) state.authFailed = true;
        report();
        return { ok: false, error: e.message, conflicts: 0 };
      }
    }

    // One sync at a time; a call made while one runs triggers exactly one more run afterwards.
    function syncNow(reason) {
      if (running) { again = true; return running; }
      running = (async () => {
        let result;
        do { again = false; result = await runOnce(reason); } while (again);
        return result;
      })().finally(() => { running = null; });
      return running;
    }

    function scheduleSync(delayMs = 4000) {
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; syncNow('edit'); }, delayMs);
    }

    function clearConflictNotice() { state.conflicts = 0; report(); }

    return { markDirty, pendingCount, syncNow, scheduleSync, status, clearConflictNotice };
  }

  // Sync when the app opens or comes back (visible), when it is closed or backgrounded (hidden), and when back online.
  function attachLifecycle(engine, { doc = globalThis.document, win = globalThis.window } = {}) {
    doc?.addEventListener('visibilitychange', () => { engine.syncNow(doc.visibilityState === 'visible' ? 'open' : 'close'); });
    win?.addEventListener('online', () => { engine.syncNow('online'); });
  }

  globalThis.AppSync = Object.assign(globalThis.AppSync || {}, {
    CONFIG_KEY, loadConfig, saveConfig, requestPersistence, createSyncEngine, attachLifecycle,
  });
})();
