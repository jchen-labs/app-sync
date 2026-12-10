import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/merge.js';
const { emptyDoc, mergeDocs, serializeDoc, parseDoc, versionsOf } = globalThis.AppSync;
const doc = (cols) => ({ app: 't', v: 1, collections: cols });
const r = (id, n, updated, extra = {}) => ({ id, n, updated, ...extra });

test('remote-only record is added', () => {
  const { merged } = mergeDocs({ local: doc({}), remote: doc({ tx: { b: r('b', 1, 5) } }), base: {}, dirty: {} });
  assert.deepEqual(merged.collections.tx.b, r('b', 1, 5));
});
test('local dirty edit beats unchanged remote', () => {
  const { merged, conflicts } = mergeDocs({ local: doc({ tx: { a: r('a', 2, 20) } }), remote: doc({ tx: { a: r('a', 1, 10) } }),
    base: { tx: { a: 10 } }, dirty: { tx: { a: true } } });
  assert.equal(merged.collections.tx.a.n, 2); assert.equal(conflicts.length, 0);
});
test('remote change beats clean local', () => {
  const { merged } = mergeDocs({ local: doc({ tx: { a: r('a', 1, 10) } }), remote: doc({ tx: { a: r('a', 3, 30) } }),
    base: { tx: { a: 10 } }, dirty: {} });
  assert.equal(merged.collections.tx.a.n, 3);
});
test('both changed: newer wins, loser logged', () => {
  const L = r('a', 2, 40), R = r('a', 3, 30);
  const { merged, conflicts } = mergeDocs({ local: doc({ tx: { a: L } }), remote: doc({ tx: { a: R } }), base: { tx: { a: 10 } }, dirty: { tx: { a: true } } });
  assert.deepEqual(merged.collections.tx.a, L);
  assert.deepEqual(conflicts, [{ collection: 'tx', id: 'a', kept: L, lost: R }]);
});
test('offline queued edit that loses is logged, not dropped', () => {
  const L = r('a', 2, 20), R = r('a', 3, 30);
  const { merged, conflicts } = mergeDocs({ local: doc({ tx: { a: L } }), remote: doc({ tx: { a: R } }), base: { tx: { a: 10 } }, dirty: { tx: { a: true } } });
  assert.deepEqual(merged.collections.tx.a, R); assert.deepEqual(conflicts[0].lost, L);
});
test('equal timestamps: remote kept, conflict logged', () => {
  const L = r('a', 2, 30), R = r('a', 3, 30);
  const { merged, conflicts } = mergeDocs({ local: doc({ tx: { a: L } }), remote: doc({ tx: { a: R } }), base: { tx: { a: 10 } }, dirty: { tx: { a: true } } });
  assert.deepEqual(merged.collections.tx.a, R); assert.equal(conflicts.length, 1);
});
test('local delete propagates over unchanged remote', () => {
  const { merged } = mergeDocs({ local: doc({ tx: { a: { id: 'a', deleted: true, updated: 50 } } }), remote: doc({ tx: { a: r('a', 1, 10) } }),
    base: { tx: { a: 10 } }, dirty: { tx: { a: true } } });
  assert.equal(merged.collections.tx.a.deleted, true);
});
test('remote delete removes clean local record', () => {
  const { merged } = mergeDocs({ local: doc({ tx: { a: r('a', 1, 10) } }), remote: doc({ tx: { a: { id: 'a', deleted: true, updated: 50 } } }),
    base: { tx: { a: 10 } }, dirty: {} });
  assert.equal(merged.collections.tx.a.deleted, true);
});
test('null remote leaves local as is', () => {
  const local = doc({ tx: { a: r('a', 1, 10) } });
  assert.deepEqual(mergeDocs({ local, remote: null, base: {}, dirty: {} }).merged, local);
});
test('serializeDoc: valid JSON, one record per line, stable order', () => {
  const d1 = doc({ tx: { b: { updated: 2, id: 'b' }, a: { id: 'a', updated: 1 } }, acc: { x: { id: 'x', updated: 3 } } });
  const d2 = doc({ acc: { x: { updated: 3, id: 'x' } }, tx: { a: { updated: 1, id: 'a' }, b: { id: 'b', updated: 2 } } });
  const s = serializeDoc(d1);
  assert.equal(s, serializeDoc(d2));
  assert.deepEqual(parseDoc(s), d2);
  assert.equal(s.split('\n').filter((l) => l.includes('"id":')).length, 3);
});
test('parseDoc rejects non-documents', () => { assert.throws(() => parseDoc('{"x":1}'), /Not an app-sync document/); });
test('versionsOf and emptyDoc', () => {
  assert.deepEqual(versionsOf(doc({ tx: { a: r('a', 1, 7) } })), { tx: { a: 7 } });
  assert.deepEqual(emptyDoc('t'), { app: 't', v: 1, collections: {} });
});
