// app-sync · client for the GitHub REST contents API (read and write one file at a time).
// No import/export: runs as a classic <script> and as an ES module, and adds itself to globalThis.AppSync.
(() => {
  // The file changed on GitHub since it was read (stale sha): re-read, merge, retry.
  class ConflictError extends Error {
    constructor(message = 'The file changed on GitHub since it was read') { super(message); this.name = 'ConflictError'; }
  }
  // GitHub refused the token (401, or 403 that is not a rate limit): sync cannot continue until the token is fixed.
  class AuthError extends Error {
    constructor(status) { super(`Token rejected (${status})`); this.name = 'AuthError'; this.status = status; }
  }

  // UTF-8 safe base64 (btoa/atob alone only handle Latin-1).
  const toBase64 = (text) => {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  const fromBase64 = (b64) => new TextDecoder('utf-8').decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), (ch) => ch.charCodeAt(0)));

  // Default fetch is wrapped so it is called as globalThis.fetch: a detached window.fetch throws "Illegal invocation".
  function createGitHubStore({ token, repo, fetch = (...args) => globalThis.fetch(...args), apiBase = 'https://api.github.com' }) {
    const headers = (accept = 'application/vnd.github+json') => ({
      Accept: accept, Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28',
    });
    const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
    const repoUrl = `${apiBase}/repos/${encodePath(repo)}`;
    const fileUrl = (path) => `${repoUrl}/contents/${encodePath(path)}`;
    // no-store: the API sends max-age=60, and a cached read would merge against a stale copy.
    const call = (url, init) => fetch(url, { cache: 'no-store', ...init });

    async function fail(res) {
      let message = '';
      try { message = (await res.json()).message ?? ''; } catch { /* body was not JSON */ }
      const rateLimited = res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message);
      if (res.status === 401 || (res.status === 403 && !rateLimited)) throw new AuthError(res.status);
      if (res.status === 409 || (res.status === 422 && /sha/i.test(message))) throw new ConflictError();
      throw new Error(`GitHub ${res.status}: ${message}`);
    }

    async function read(path) {
      const res = await call(fileUrl(path), { headers: headers() });
      if (res.status === 404) return null;
      if (!res.ok) await fail(res);
      const meta = await res.json();
      if (meta.content || !meta.size) return { text: fromBase64(meta.content ?? ''), sha: meta.sha };
      // Files over 1 MB come back without content; fetch the raw bytes instead.
      const raw = await call(fileUrl(path), { headers: headers('application/vnd.github.raw') });
      if (!raw.ok) await fail(raw);
      return { text: await raw.text(), sha: meta.sha };
    }

    async function write(path, text, sha, message) {
      const body = { message, content: toBase64(text) };
      if (sha) body.sha = sha;
      const res = await call(fileUrl(path), {
        method: 'PUT', headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!res.ok) await fail(res);
      return { sha: (await res.json()).content.sha };
    }

    async function testAccess() {
      const res = await call(repoUrl, { headers: headers() });
      if (res.ok) return { ok: true };
      if (res.status === 404) return { ok: false, reason: 'Repo not found, or the token has no access to it' };
      try { await fail(res); } catch (e) { return { ok: false, reason: e.message }; }
      return { ok: false, reason: `GitHub ${res.status}` };
    }

    return { read, write, testAccess };
  }

  globalThis.AppSync = Object.assign(globalThis.AppSync || {}, { ConflictError, AuthError, createGitHubStore });
})();
