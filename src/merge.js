// app-sync · document format and merge rules.
// A Doc is { app, v: 1, collections: { [name]: { [id]: Record } } }.
// A Record has an `id` and an `updated` timestamp in ms; a deleted record is { id, deleted: true, updated }.
// No import/export: this file runs as a classic <script> and as an ES module, and adds itself to globalThis.AppSync.
(() => {
  const emptyDoc = (app) => ({ app, v: 1, collections: {} });

  // JSON with object keys sorted at every level, so equal data always gives equal text.
  const sortKeys = (v) => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
    return v;
  };
  const stableStringify = (v) => JSON.stringify(sortKeys(v));

  // Merge one device's copy (local) with the hub's copy (remote), record by record.
  // base: each record's `updated` as of the last successful sync. dirty: records changed locally since then.
  function mergeDocs({ local, remote, base = {}, dirty = {} }) {
    if (!remote) return { merged: structuredClone(local), conflicts: [] };
    const merged = emptyDoc(local?.app ?? remote.app);
    const conflicts = [];
    const lCols = local?.collections ?? {};
    const rCols = remote.collections ?? {};
    for (const c of new Set([...Object.keys(lCols), ...Object.keys(rCols)])) {
      const lc = lCols[c] ?? {};
      const rc = rCols[c] ?? {};
      const out = (merged.collections[c] = {});
      for (const id of new Set([...Object.keys(lc), ...Object.keys(rc)])) {
        const L = lc[id];
        const R = rc[id];
        if (!R) { out[id] = L; continue; }
        if (!L) { out[id] = R; continue; }
        if (stableStringify(L) === stableStringify(R)) { out[id] = R; continue; }
        const localChanged = Boolean(dirty[c]?.[id]);
        const remoteChanged = R.updated !== base[c]?.[id];
        if (localChanged && !remoteChanged) { out[id] = L; continue; }
        if (!localChanged) { out[id] = R; continue; }
        // Both devices changed this record since the last sync: newest wins, the other is kept as a conflict.
        const winner = L.updated > R.updated ? L : R;
        out[id] = winner;
        conflicts.push({ collection: c, id, kept: winner, lost: winner === L ? R : L });
      }
    }
    return { merged, conflicts };
  }

  // One record per line, collections/ids/keys sorted, so commit diffs show exactly which records changed.
  function serializeDoc(doc) {
    const blocks = Object.keys(doc.collections ?? {}).sort().map((c) => {
      const recs = doc.collections[c];
      const lines = Object.keys(recs).sort().map((id) => `${JSON.stringify(id)}: ${stableStringify(recs[id])}`);
      return `${JSON.stringify(c)}: {${lines.length ? `\n${lines.join(',\n')}\n` : ''}}`;
    });
    return `{"app": ${JSON.stringify(doc.app)}, "v": ${doc.v ?? 1}, "collections": {\n${blocks.join(',\n')}\n}}\n`;
  }

  function parseDoc(text) {
    let d;
    try { d = JSON.parse(text); } catch { throw new Error('Not an app-sync document'); }
    const ok = d && typeof d === 'object' && typeof d.app === 'string' && d.v === 1 && d.collections && typeof d.collections === 'object';
    if (!ok) throw new Error('Not an app-sync document');
    return d;
  }

  const versionsOf = (doc) => Object.fromEntries(Object.entries(doc.collections ?? {}).map(
    ([c, recs]) => [c, Object.fromEntries(Object.entries(recs).map(([id, rec]) => [id, rec.updated]))]));

  globalThis.AppSync = Object.assign(globalThis.AppSync || {}, { emptyDoc, mergeDocs, serializeDoc, parseDoc, versionsOf });
})();
