import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import '../src/merge.js';
import '../src/github-store.js';
import '../src/engine.js';
const {
  createSyncEngine, loadConfig, saveConfig, CONFIG_KEY, requestPersistence, attachLifecycle,
  emptyDoc, ConflictError, AuthError,
} = globalThis.AppSync;

// In-memory stand-in for the GitHub store: rejects a write whose sha is stale, like the real API.
function memStore() {
  const files = {};
  let n = 0;
  return {
    files,
    async read(path) { return files[path] ? { text: files[path].text, sha: files[path].sha } : null; },
    async write(path, text, sha, msg) {
      if ((files[path]?.sha ?? null) !== sha) throw new ConflictError();
      files[path] = { text, sha: `s${++n}`, msg };
      return { sha: files[path].sha };
    },
  };
}
// In-memory stand-in for localStorage.
function memStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const DAY3 = 259200000;

// One simulated device: owns a local Doc, edits it at the shared fake clock time, and syncs through `store`.
function device(name, store, clock, { storage = memStorage(), getStore = () => store } = {}) {
  let local = emptyDoc('t');
  const applied = [];
  const eng = createSyncEngine({
    app: 't', label: 'test', path: 't/data.json', conflictsPath: 't/conflicts.json',
    getStore, getLocalDoc: () => local, applyDoc: (d) => { local = d; applied.push(d); },
    storage, now: () => clock.t, device: () => name,
  });
  return {
    eng, storage, applied,
    get local() { return local; },
    edit(c, rec) { (local.collections[c] ??= {})[rec.id] = { ...rec, updated: clock.t }; eng.markDirty(c, rec.id); },
    remove(c, id) { (local.collections[c] ??= {})[id] = { id, deleted: true, updated: clock.t }; eng.markDirty(c, id); },
  };
}
const fileDoc = (store) => JSON.parse(store.files['t/data.json'].text);

test('A edits and syncs; B pulls it', async () => {
  const store = memStore(); const clock = { t: 100 };
  const A = device('A', store, clock); const B = device('B', store, clock);
  A.edit('tx', { id: 'x', n: 1 });
  assert.equal((await A.eng.syncNow('open')).ok, true);
  await B.eng.syncNow('open');
  assert.deepEqual(B.local.collections.tx.x, { id: 'x', n: 1, updated: 100 });
  assert.equal(store.files['t/data.json'].msg, 'test: 1 change from A');
  assert.equal(A.eng.pendingCount(), 0);
});

test('commit message pluralizes', async () => {
  const store = memStore(); const clock = { t: 1 };
  const A = device('A', store, clock);
  A.edit('tx', { id: 'x' }); A.edit('tx', { id: 'y' });
  await A.eng.syncNow('open');
  assert.equal(store.files['t/data.json'].msg, 'test: 2 changes from A');
});

test('delete propagates', async () => {
  const store = memStore(); const clock = { t: 1 };
  const A = device('A', store, clock); const B = device('B', store, clock);
  A.edit('tx', { id: 'x' }); await A.eng.syncNow('open'); await B.eng.syncNow('open');
  clock.t = 2; A.remove('tx', 'x'); await A.eng.syncNow('close');
  await B.eng.syncNow('open');
  assert.equal(B.local.collections.tx.x.deleted, true);
});

test('both edit offline: newer kept, loser in conflicts file', async () => {
  const store = memStore(); const clock = { t: 5 };
  const A = device('A', store, clock); const B = device('B', store, clock);
  A.edit('tx', { id: 'x', n: 'start' }); await A.eng.syncNow('open'); await B.eng.syncNow('open');
  clock.t = 10; A.edit('tx', { id: 'x', n: 'A' });
  clock.t = 20; B.edit('tx', { id: 'x', n: 'B' });
  await A.eng.syncNow('open');
  const res = await B.eng.syncNow('open');
  assert.equal(res.conflicts, 1);
  assert.equal(B.local.collections.tx.x.n, 'B');
  assert.equal(fileDoc(store).collections.tx.x.n, 'B');
  const log = JSON.parse(store.files['t/conflicts.json'].text);
  assert.equal(log.length, 1);
  assert.equal(log[0].device, 'B'); assert.equal(log[0].collection, 'tx'); assert.equal(log[0].id, 'x');
  assert.equal(log[0].kept.n, 'B'); assert.equal(log[0].lost.n, 'A');
  assert.equal(B.eng.status().conflicts, 1);
  B.eng.clearConflictNotice();
  assert.equal(B.eng.status().conflicts, 0);
});

test('write race retries and keeps both changes', async () => {
  const store = memStore(); const clock = { t: 1 };
  const B = device('B', store, clock);
  let raced = false;
  const racingStore = { read: store.read, write: async (...args) => {
    if (!raced) { raced = true; await B.eng.syncNow('open'); } // B saves first, so A's sha is now stale
    return store.write(...args);
  } };
  const A = device('A', racingStore, clock);
  A.edit('tx', { id: 'x' }); B.edit('tx', { id: 'y' });
  assert.equal((await A.eng.syncNow('open')).ok, true);
  const tx = fileDoc(store).collections.tx;
  assert.ok(tx.x && tx.y);
});

test('read failure: ok false, local untouched, queue kept', async () => {
  const clock = { t: 1 };
  const A = device('A', { read: async () => { throw new Error('offline'); }, write: async () => ({}) }, clock);
  A.edit('tx', { id: 'x' });
  const res = await A.eng.syncNow('open');
  assert.deepEqual(res, { ok: false, error: 'offline', conflicts: 0 });
  assert.equal(A.applied.length, 0);
  assert.equal(A.eng.pendingCount(), 1);
  assert.equal(A.eng.status().lastError, 'offline');
});

test('auth failure keeps local data and queue', async () => {
  const clock = { t: 1 };
  const A = device('A', { read: async () => { throw new AuthError(401); }, write: async () => ({}) }, clock);
  A.edit('tx', { id: 'x' });
  await A.eng.syncNow('open');
  assert.equal(A.eng.status().lastError, 'Token rejected (401)');
  assert.equal(A.eng.pendingCount(), 1);
  assert.ok(A.local.collections.tx.x);
});

test('edit made during an in-flight sync is kept', async () => {
  const store = memStore(); const clock = { t: 1 };
  const entered = deferred(); const gate = deferred();
  const slow = { read: store.read, write: async (...a) => { entered.resolve(); await gate.promise; return store.write(...a); } };
  const A = device('A', slow, clock);
  A.edit('tx', { id: 'x' });
  const p = A.eng.syncNow('open');
  await entered.promise;
  clock.t = 2; A.edit('tx', { id: 'c' });
  assert.equal(A.eng.pendingCount(), 2); // x in flight, c waiting
  gate.resolve();
  await p;
  assert.ok(A.local.collections.tx.c);
  assert.equal(A.eng.pendingCount(), 1);
});

test('syncNow during a sync runs exactly one more sync', async () => {
  const store = memStore(); const clock = { t: 1 };
  let reads = 0; const gate = deferred();
  const counted = { read: async (p) => { reads++; if (reads === 1) await gate.promise; return store.read(p); }, write: store.write };
  const A = device('A', counted, clock);
  A.edit('tx', { id: 'x' });
  const p1 = A.eng.syncNow('open'); const p2 = A.eng.syncNow('edit'); const p3 = A.eng.syncNow('edit');
  gate.resolve();
  await Promise.all([p1, p2, p3]);
  assert.equal(reads, 2);
});

test('first sync merges, never overwrites', async () => {
  const store = memStore(); const clock = { t: 1 };
  const B = device('B', store, clock); B.edit('tx', { id: 'y' }); await B.eng.syncNow('open');
  const A = device('A', store, clock); A.edit('tx', { id: 'x' });
  await A.eng.syncNow('open');
  assert.ok(A.local.collections.tx.x && A.local.collections.tx.y);
  const tx = fileDoc(store).collections.tx;
  assert.ok(tx.x && tx.y);
});

test('pending edits survive a restart', () => {
  const store = memStore(); const clock = { t: 1 };
  const A = device('A', store, clock); A.edit('tx', { id: 'x' });
  const again = device('A', store, clock, { storage: A.storage });
  assert.equal(again.eng.pendingCount(), 1);
});

test('pending edits survive a restart in the middle of a sync', async () => {
  const store = memStore(); const clock = { t: 1 };
  const entered = deferred();
  const hung = { read: store.read, write: async () => { entered.resolve(); return new Promise(() => {}); } }; // the app is killed here
  const A = device('A', hung, clock); A.edit('tx', { id: 'x' });
  A.eng.syncNow('close');
  await entered.promise;
  const again = device('A', store, clock, { storage: A.storage });
  assert.equal(again.eng.pendingCount(), 1);
});

test('not configured is a quiet no-op', async () => {
  const clock = { t: 1 };
  const A = device('A', null, clock, { getStore: () => null });
  A.edit('tx', { id: 'x' });
  assert.deepEqual(await A.eng.syncNow('open'), { ok: false, error: 'not-configured', conflicts: 0 });
  assert.equal(A.eng.status().configured, false);
  assert.equal(A.eng.status().lastError, null);
});

test('scheduleSync debounces to one sync', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const store = memStore(); const clock = { t: 1 };
    let reads = 0;
    const counted = { read: (p) => { reads++; return store.read(p); }, write: store.write };
    const A = device('A', counted, clock);
    A.edit('tx', { id: 'x' });
    A.eng.scheduleSync(); mock.timers.tick(1000);
    A.eng.scheduleSync(); mock.timers.tick(3999);
    assert.equal(reads, 0);
    mock.timers.tick(1);
    assert.equal(reads, 1);
  } finally {
    mock.timers.reset();
  }
});

test('loadConfig/saveConfig round trip with defaults', () => {
  const storage = memStorage();
  assert.equal(CONFIG_KEY, 'appsync.config');
  assert.deepEqual(loadConfig(storage), { token: '', repo: '', device: '' });
  saveConfig(storage, { token: 't', repo: 'o/app-data', device: 'pc' });
  assert.deepEqual(loadConfig(storage), { token: 't', repo: 'o/app-data', device: 'pc' });
  assert.deepEqual(JSON.parse(storage.getItem('appsync.config')), { token: 't', repo: 'o/app-data', device: 'pc' });
});

test('auth failure sets the auth warning', async () => {
  const clock = { t: 1 };
  const A = device('A', { read: async () => { throw new AuthError(401); }, write: async () => ({}) }, clock);
  A.edit('tx', { id: 'x' });
  await A.eng.syncNow('open');
  assert.equal(A.eng.status().warning, 'auth');
});

test('stale warning after 3 days with pending edits', () => {
  const store = memStore(); const clock = { t: 1000 };
  const A = device('A', store, clock); A.edit('tx', { id: 'x' });
  clock.t = 1000 + DAY3; assert.equal(A.eng.status().warning, null);
  clock.t = 1000 + DAY3 + 1; assert.equal(A.eng.status().warning, 'stale');
  const idle = device('B', store, clock); // nothing waiting → no warning, however long ago
  assert.equal(idle.eng.status().warning, null);
});

test('warning clears after a successful sync', async () => {
  const store = memStore(); const clock = { t: 1 };
  let fail = true;
  const flaky = { read: async (p) => { if (fail) throw new AuthError(401); return store.read(p); }, write: store.write };
  const A = device('A', flaky, clock); A.edit('tx', { id: 'x' });
  await A.eng.syncNow('open');
  assert.equal(A.eng.status().warning, 'auth');
  fail = false;
  await A.eng.syncNow('open');
  assert.equal(A.eng.status().warning, null);
  assert.equal(A.eng.status().lastError, null);
});

test('attachLifecycle maps visibility and online events to syncs', () => {
  const reasons = [];
  const doc = new EventTarget(); const win = new EventTarget();
  attachLifecycle({ syncNow: (r) => { reasons.push(r); return Promise.resolve(); } }, { doc, win });
  doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('online'));
  assert.deepEqual(reasons, ['close', 'open', 'online']);
});

test('requestPersistence returns false when the API is missing', async () => {
  assert.equal(await requestPersistence(), false);
});
