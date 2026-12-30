// Service-worker logic tests — runs the real sw.js in a Node vm with mocked
// self/caches/fetch. No network, no browser. Run: node tools/sw-test.js
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const ORIGIN = 'https://test.local';

const norm = req => new URL(typeof req === 'string' ? req : req.url, ORIGIN + '/').href;

function makeEnv({ online = true, failUrls = [] } = {}) {
  const store = new Map(); // cacheName -> Map(key -> response)
  const listeners = {};
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (t, fn) => { listeners[t] = fn; },
    skipWaiting: () => { self._skipWaiting = true; },
  };
  const fetchImpl = async input => {
    const url = norm(input);
    if (!online || failUrls.some(f => url.includes(f))) throw new Error('network failure: ' + url);
    return { ok: true, status: 200, url, _net: true, clone() { return this; }, text: async () => 'net' };
  };
  const caches = {
    open: async name => {
      if (!store.has(name)) store.set(name, new Map());
      const m = store.get(name);
      return {
        add: async url => { const res = await fetchImpl(url); m.set(norm(url), res); },
        put: async (req, res) => m.set(norm(req), res),
        match: async req => m.get(norm(req)),
        keys: async () => [...m.keys()].map(url => ({ url })),
        delete: async req => m.delete(norm(req)),
      };
    },
    match: async req => {
      const key = norm(req);
      for (const m of store.values()) if (m.has(key)) return m.get(key);
      return undefined;
    },
    keys: async () => [...store.keys()],
    delete: async name => store.delete(name),
  };
  class Response { static error() { return { ok: false, status: 0, error: true }; } }
  const sandbox = { self, caches, fetch: fetchImpl, URL, Response, console };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { self, listeners, store };
}

const req = (url, { method = 'GET', mode = 'same-origin' } = {}) => ({ url, method, mode });
function makeEvent(request) {
  const e = { request };
  e.waitUntil = p => { e._p = p; };
  e.respondWith = p => { e._r = p; };
  return e;
}

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name); }
}

// install: pre-caches the shell, without skipWaiting
{
  const env = makeEnv();
  const e = makeEvent(req(ORIGIN + '/'));
  env.listeners.install(e);
  await e._p;
  check('install pre-caches the 10-file app shell', env.store.get('shell-v1')?.size === 10);
  check('install does not call skipWaiting', !env.self._skipWaiting);
}
// install: one missing file must not fail the whole install
{
  const env = makeEnv({ failUrls: ['geo.js'] });
  const e = makeEvent(req(ORIGIN + '/'));
  env.listeners.install(e);
  await e._p;
  check('install tolerates a missing shell file', env.store.get('shell-v1')?.size === 9);
}
// activate: old shell caches removed, data caches kept
{
  const env = makeEnv();
  env.store.set('shell-v0', new Map());
  env.store.set('shell-v1', new Map());
  env.store.set('map-data-v1', new Map());
  const e = makeEvent(req(ORIGIN + '/'));
  env.listeners.activate(e);
  await e._p;
  check('activate deletes old shell-* caches', !env.store.has('shell-v0'));
  check('activate keeps current shell and map-data-v1', env.store.has('shell-v1') && env.store.has('map-data-v1'));
}
// fetch online: network first, and the response is stored
{
  const env = makeEnv();
  const e = makeEvent(req(ORIGIN + '/app.js'));
  env.listeners.fetch(e);
  const res = await e._r;
  check('online same-origin GET is served from the network', res?._net === true);
  await new Promise(r => setImmediate(r));
  check('online response is stored in the shell cache', env.store.get('shell-v1')?.has(ORIGIN + '/app.js'));
}
// fetch offline: cache hit
{
  const env = makeEnv({ online: false });
  env.store.set('shell-v1', new Map([[ORIGIN + '/styles.css', { ok: true, url: ORIGIN + '/styles.css', _cache: true }]]));
  const e = makeEvent(req(ORIGIN + '/styles.css'));
  env.listeners.fetch(e);
  const res = await e._r;
  check('offline cache hit serves the cached copy', res?._cache === true);
}
// fetch offline: navigation miss falls back to cached index.html
{
  const env = makeEnv({ online: false });
  env.store.set('shell-v1', new Map([[ORIGIN + '/index.html', { ok: true, url: ORIGIN + '/index.html', _cache: true }]]));
  const e = makeEvent(req(ORIGIN + '/some/page', { mode: 'navigate' }));
  env.listeners.fetch(e);
  const res = await e._r;
  check('offline navigation falls back to cached index.html', res?.url === ORIGIN + '/index.html');
}
// fetch offline: other miss returns Response.error()
{
  const env = makeEnv({ online: false });
  env.store.set('shell-v1', new Map());
  const e = makeEvent(req(ORIGIN + '/missing.js'));
  env.listeners.fetch(e);
  const res = await e._r;
  check('offline non-navigation miss returns Response.error()', res?.error === true);
}
// cross-origin and non-GET requests are left to the browser
{
  const env = makeEnv();
  const cross = makeEvent(req('https://unpkg.com/maplibre-gl.js'));
  env.listeners.fetch(cross);
  check('cross-origin requests are not intercepted', cross._r === undefined);
  const post = makeEvent(req(ORIGIN + '/api', { method: 'POST' }));
  env.listeners.fetch(post);
  check('non-GET requests are not intercepted', post._r === undefined);
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed ? 1 : 0);
