import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/github-store.js';
const { createGitHubStore, ConflictError, AuthError } = globalThis.AppSync;

const utf8b64 = (text) => Buffer.from(text).toString('base64');

// A fake fetch: records every (url, init) and answers with the queued responses in order.
function fakeStore(responses) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const { status, body = '', headers = {} } = responses.shift();
    return new Response(body, { status, headers });
  };
  return { store: createGitHubStore({ token: 'tok', repo: 'o/app-data', fetch }), calls };
}
const json = (o) => JSON.stringify(o);

test('read decodes UTF-8 and sends auth, version, no-store', async () => {
  const text = 'Café ☕ −$5';
  const { store, calls } = fakeStore([{ status: 200, body: json({ content: utf8b64(text), sha: 's1', size: 12 }) }]);
  assert.deepEqual(await store.read('budget-calendar/data.json'), { text, sha: 's1' });
  assert.equal(calls[0].url, 'https://api.github.com/repos/o/app-data/contents/budget-calendar/data.json');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].init.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(calls[0].init.cache, 'no-store');
});

test('read 404 → null', async () => {
  const { store } = fakeStore([{ status: 404, body: json({ message: 'Not Found' }) }]);
  assert.equal(await store.read('budget-calendar/data.json'), null);
});

test('read over 1 MB falls back to raw', async () => {
  const { store, calls } = fakeStore([
    { status: 200, body: json({ content: '', encoding: 'none', sha: 's2', size: 2_000_000 }) },
    { status: 200, body: 'big file text' },
  ]);
  assert.deepEqual(await store.read('big.json'), { text: 'big file text', sha: 's2' });
  assert.equal(calls[1].init.headers.Accept, 'application/vnd.github.raw');
  assert.equal(calls[1].init.cache, 'no-store');
});

test('write sends base64 content, message, sha', async () => {
  const text = 'Café ☕ −$5\n';
  const { store, calls } = fakeStore([{ status: 200, body: json({ content: { sha: 's2' } }) }]);
  assert.deepEqual(await store.write('budget-calendar/data.json', text, 's1', 'budget: 1 change from pc'), { sha: 's2' });
  assert.equal(calls[0].init.method, 'PUT');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.message, 'budget: 1 change from pc');
  assert.equal(Buffer.from(body.content, 'base64').toString(), text);
  assert.equal(body.sha, 's1');
});

test('write without sha omits it', async () => {
  const { store, calls } = fakeStore([{ status: 201, body: json({ content: { sha: 's1' } }) }]);
  await store.write('new.json', 'x', null, 'm');
  assert.ok(!('sha' in JSON.parse(calls[0].init.body)));
});

test('409 → ConflictError', async () => {
  const { store } = fakeStore([{ status: 409, body: json({ message: 'is at abc but expected def' }) }]);
  await assert.rejects(store.write('a.json', 'x', 'old', 'm'), ConflictError);
});

test('422 "sha wasn\'t supplied" → ConflictError', async () => {
  const { store } = fakeStore([{ status: 422, body: json({ message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }) }]);
  await assert.rejects(store.write('a.json', 'x', null, 'm'), ConflictError);
});

test('401 → AuthError "Token rejected (401)"', async () => {
  const { store } = fakeStore([{ status: 401, body: json({ message: 'Bad credentials' }) }]);
  await assert.rejects(store.read('a.json'), (e) => e instanceof AuthError && e.message === 'Token rejected (401)');
});

test('403 without rate limit → AuthError; rate-limited 403 → plain error', async () => {
  const denied = fakeStore([{ status: 403, body: json({ message: 'Resource not accessible by personal access token' }) }]);
  await assert.rejects(denied.store.write('a.json', 'x', null, 'm'), (e) => e instanceof AuthError && e.message === 'Token rejected (403)');
  const limited = fakeStore([{ status: 403, body: json({ message: 'API rate limit exceeded' }), headers: { 'x-ratelimit-remaining': '0' } }]);
  await assert.rejects(limited.store.read('a.json'), (e) => !(e instanceof AuthError) && /GitHub 403/.test(e.message));
});

test('other non-2xx → Error "GitHub <status>: <message>"', async () => {
  const { store } = fakeStore([{ status: 500, body: json({ message: 'Server Error' }) }]);
  await assert.rejects(store.read('a.json'), { message: 'GitHub 500: Server Error' });
});

test('default fetch is called as globalThis.fetch (browsers throw "Illegal invocation" otherwise)', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function browserLikeFetch() {
    if (this !== globalThis) throw new TypeError('Illegal invocation');
    return Promise.resolve(new Response('', { status: 404 }));
  };
  try {
    assert.equal(await createGitHubStore({ token: 'tok', repo: 'o/app-data' }).read('a.json'), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('testAccess: 200 ok, 404 reason, 401 reason', async () => {
  const ok = fakeStore([{ status: 200, body: json({ full_name: 'o/app-data' }) }]);
  assert.deepEqual(await ok.store.testAccess(), { ok: true });
  assert.equal(ok.calls[0].url, 'https://api.github.com/repos/o/app-data');
  const missing = fakeStore([{ status: 404, body: json({ message: 'Not Found' }) }]);
  assert.deepEqual(await missing.store.testAccess(), { ok: false, reason: 'Repo not found, or the token has no access to it' });
  const bad = fakeStore([{ status: 401, body: json({ message: 'Bad credentials' }) }]);
  assert.deepEqual(await bad.store.testAccess(), { ok: false, reason: 'Token rejected (401)' });
});
