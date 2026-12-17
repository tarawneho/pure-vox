// Tests for the service worker's update behaviour. Usage: node mobile/test/sw.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const mobile = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(mobile, 'sw.js'), 'utf8');

/** Every local file the app's own scripts load: static imports, workers and the worklet. */
function appModules() {
  const found = new Map(); // file -> the script that loads it
  const patterns = [
    /\bfrom\s+['"]\.\/([^'"]+)['"]/g,                   // import ... from './x.js'
    /\bimport\s*\(?\s*['"]\.\/([^'"]+)['"]/g,           // import './x.js' and import('./x.js')
    /new URL\(\s*['"]\.\/([^'"]+)['"]\s*,\s*import\.meta\.url/g, // new Worker(new URL('./x.js', import.meta.url))
    /addModule\(\s*['"](?:\.\/)?([^'"]+)['"]/g,          // audioWorklet.addModule('x.js')
  ];
  for (const file of readdirSync(mobile).filter((f) => f.endsWith('.js') && f !== 'sw.js')) {
    const text = readFileSync(join(mobile, file), 'utf8');
    for (const pattern of patterns) for (const m of text.matchAll(pattern)) if (!found.has(m[1])) found.set(m[1], file);
  }
  return found;
}

const VERSION = source.match(/const VERSION = '([^']+)'/)[1];
const OLD_MODEL_CACHE = source.match(/const OLD_MODEL_CACHE = '([^']+)'/)?.[1];

// run sw.js against fakes; returns its handlers and what it fetched / stored / deleted.
// `cacheNames` are the caches the phone already has when the worker activates.
function load(cacheNames = []) {
  const handlers = {};
  const fetched = [];
  const added = [];
  const deleted = [];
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
    caches: { open: async () => cache, keys: async () => [...cacheNames], delete: async (k) => { deleted.push(k); return true; }, match: async () => undefined },
    fetch: async (req, init) => {
      fetched.push({ url: req.url ?? req, cache: init?.cache ?? req.cache ?? 'default' });
      return { ok: true, clone() { return this; } };
    },
    Request, URL, Promise,
  };
  vm.runInNewContext(source, context);
  return { handlers, fetched, added, deleted };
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
  'every module the app loads is installed for offline use': async () => {
    const { handlers, added } = load();
    let done;
    handlers.install({ waitUntil: (p) => { done = p; } });
    await done;
    const installed = new Set(added.filter((r) => typeof r === 'object').map((r) => r.url.replace('https://x.io/app/', '')));
    const modules = appModules();
    for (const known of ['dsp.js', 'worker.js', 'recorder-worklet.js', 'analysis.js', 'recording.js']) {
      assert.ok(modules.has(known), `the scan no longer finds ${known}: the test is not looking properly`);
    }
    const missing = [...modules].filter(([file]) => !installed.has(file)).map(([file, by]) => `${file} (loaded by ${by})`);
    assert.deepEqual(missing, [], `not in the service worker's FILES list: ${missing.join(', ')}`);
  },
  'installing fetches nothing from another site': async () => {
    const { handlers, added } = load();
    let done;
    handlers.install({ waitUntil: (p) => { done = p; } });
    await done;
    const urls = added.map((r) => (typeof r === 'object' ? r.url : new URL(r, 'https://x.io/app/').href));
    const foreign = urls.filter((u) => new URL(u).origin !== 'https://x.io');
    assert.deepEqual(foreign, [], `install fetches from another site: ${foreign.join(', ')}`);
  },
  'activating deletes old Pure Vox caches and the old speech model, and keeps everything else': async () => {
    assert.ok(OLD_MODEL_CACHE, 'sw.js has no OLD_MODEL_CACHE constant');
    const { handlers, deleted } = load(['purevox-1', VERSION, OLD_MODEL_CACHE, 'other-app']);
    let done;
    handlers.activate({ waitUntil: (p) => { done = p; } });
    await done;
    assert.deepEqual(deleted.sort(), ['purevox-1', OLD_MODEL_CACHE].sort());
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
