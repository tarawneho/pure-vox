// Tests for the service worker's update behaviour. Usage: node mobile/test/sw.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'sw.js'), 'utf8');

// run sw.js against fakes; returns its handlers and what it fetched / stored
function load() {
  const handlers = {};
  const fetched = [];
  const added = [];
  class Request {
    constructor(url, init = {}) { this.url = new URL(url, 'https://x.io/app/').href; this.cache = init.cache ?? 'default'; this.method = 'GET'; }
  }
  const cache = {
    addAll: async (reqs) => { added.push(...reqs); },
    put: async () => {},
  };
  const context = {
    self: { addEventListener: (t, f) => { handlers[t] = f; }, skipWaiting: async () => {},
      clients: { claim: async () => {} }, location: { origin: 'https://x.io' } },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined },
    fetch: async (req, init) => {
      fetched.push({ url: req.url ?? req, cache: init?.cache ?? req.cache ?? 'default' });
      return { ok: true, clone() { return this; } };
    },
    Request, URL, Promise,
  };
  vm.runInNewContext(source, context);
  return { handlers, fetched, added };
}

const tests = {
  'installing takes fresh files, not the phone\'s HTTP cache': async () => {
    const { handlers, added } = load();
    let done;
    handlers.install({ waitUntil: (p) => { done = p; } });
    await done;
    const app = added.filter((r) => typeof r === 'object' && r.url.startsWith('https://x.io/'));
    assert.ok(app.length >= 5, 'app files not requested as Request objects');
    for (const r of app) assert.equal(r.cache, 'reload', `${r.url} may come from the HTTP cache`);
  },
  'loading the app checks with the server for newer files': async () => {
    const { handlers, fetched } = load();
    let response;
    handlers.fetch({ request: { method: 'GET', url: 'https://x.io/app/app.js', cache: 'default' }, respondWith: (p) => { response = p; } });
    await response;
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].cache, 'no-cache', 'app file may come from the HTTP cache unchecked');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.message}`); }
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
