import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

const source = fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");

function background({ apiKey = "", fallbackToLocal = true, cacheHours = 24, fail = false } = {}) {
  const local = { typesafeApiKey: apiKey };
  const settings = { fallbackToLocal, cacheHours };
  let now = Date.now();
  let listener;
  let calls = 0;
  let shouldFail = fail;
  const inflight = [];
  let holdCount = 0;
  let heldResolve = null;
  const cacheWriteWaiters = [];
  const storage = data => ({
    async get(keys) {
      if (keys == null) return { ...data };
      if (typeof keys === "string") return { [keys]: data[keys] };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map(key => [key, data[key]]));
      return { ...keys, ...data };
    },
    async set(values) {
      Object.assign(data, values);
      if (Object.keys(values).some(key => String(key).startsWith("cache:"))) {
        const waiter = cacheWriteWaiters.shift();
        if (waiter) waiter(values);
      }
    },
    async remove(keys) { for (const key of [keys].flat()) delete data[key]; }
  });
  class Clock extends Date {
    static now() { return now; }
  }
  const context = vm.createContext({
    TextEncoder,
    crypto: webcrypto,
    Date: Clock,
    importScripts() {},
    JevLensJev: {
      MODEL: "jev-latest",
      async evaluate({ apiKey }) {
        calls++;
        let outcome = null;
        if (holdCount > 0 && inflight.length < holdCount) {
          outcome = await new Promise(resolve => {
            inflight.push(resolve);
            if (inflight.length >= holdCount && heldResolve) {
              const done = heldResolve;
              heldResolve = null;
              done();
            }
          });
        }
        if (!apiKey) throw new Error("missing API key");
        if (outcome === "fail" || shouldFail) throw new Error("temporary service failure");
        return { source: "jev_direct", labels: {}, risk: {} };
      }
    },
    JevLensHeuristics: { social: () => ({ labels: {}, risk: {} }) },
    chrome: {
      storage: { local: storage(local), sync: storage(settings) },
      runtime: { onMessage: { addListener(value) { listener = value; } } }
    }
  });
  vm.runInContext(source, context, { filename: "background.js" });
  return {
    local,
    settings,
    get calls() { return calls; },
    recover() { shouldFail = false; },
    advance(ms) { now += ms; },
    holdNext(count) {
      holdCount = count;
      inflight.length = 0;
    },
    whenHeld() {
      if (holdCount > 0 && inflight.length >= holdCount) return Promise.resolve();
      return new Promise(resolve => { heldResolve = resolve; });
    },
    release(index, outcome) {
      const resolve = inflight[index];
      if (typeof resolve !== "function") throw new Error(`no pending classify ${index}`);
      resolve(outcome);
    },
    nextCacheWrite() {
      return new Promise(resolve => cacheWriteWaiters.push(resolve));
    },
    classify() {
      return new Promise(resolve => listener({
        type: "CLASSIFY", kind: "social", features: { text: "synthetic cache fixture" }
      }, {}, resolve));
    }
  };
}

test("adding an API key retries Jev instead of reusing a cached local fallback", async () => {
  const app = background();
  assert.equal((await app.classify()).result.source, "local_fallback");
  app.local.typesafeApiKey = "synthetic-test-key";
  const response = await app.classify();
  assert.equal(response.result.source, "jev_direct");
  assert.equal(app.calls, 2);
});

test("a recovered Jev service is retried immediately after a fallback", async () => {
  const app = background({ apiKey: "synthetic-test-key", fail: true });
  assert.equal((await app.classify()).result.source, "local_fallback");
  app.recover();
  assert.equal((await app.classify()).result.source, "jev_direct");
  assert.equal(app.calls, 2);
});

test("disabling fallback rejects failures even when a local result is cached", async () => {
  const app = background();
  assert.equal((await app.classify()).result.source, "local_fallback");
  app.settings.fallbackToLocal = false;
  const response = await app.classify();
  assert.equal(response.ok, false);
  assert.equal(response.error, "missing API key");
  assert.equal(app.calls, 2);
});

test("no-key local fallbacks retain their short cache window", async () => {
  const app = background();
  await app.classify();
  const response = await app.classify();
  assert.equal(response.result.source, "local_fallback");
  assert.equal(response.result.cached, true);
  assert.equal(app.calls, 1);
  app.advance(5 * 60 * 1000 - 1);
  assert.equal((await app.classify()).result.cached, true);
  assert.equal(app.calls, 1);
  app.advance(1);
  assert.equal((await app.classify()).result.cached, undefined);
  assert.equal(app.calls, 2);
});

test("successful Jev results retain their configured cache window", async () => {
  const app = background({ apiKey: "synthetic-test-key" });
  await app.classify();
  assert.equal((await app.classify()).result.cached, true);
  assert.equal(app.calls, 1);
  app.advance(24 * 3600 * 1000 - 1);
  assert.equal((await app.classify()).result.cached, true);
  assert.equal(app.calls, 1);
  app.advance(1);
  assert.equal((await app.classify()).result.cached, undefined);
  assert.equal(app.calls, 2);
});

test("a later timeout cannot replace a Jev success from a concurrent retry", { timeout: 5000 }, async () => {
  const app = background();
  assert.equal((await app.classify()).result.source, "local_fallback");
  app.local.typesafeApiKey = "synthetic-test-key";
  app.holdNext(2);
  const first = app.classify();
  const second = app.classify();
  await app.whenHeld();
  assert.equal(app.calls, 3);

  const jevWrite = app.nextCacheWrite();
  app.release(0, "ok");
  const written = await jevWrite;
  assert.equal(Object.values(written)[0].value.source, "jev_direct");

  app.release(1, "fail");
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(result => result.result.source).sort(), ["jev_direct", "local_fallback"]);
  assert.ok(Object.values(app.local).some(entry => entry?.value?.source === "jev_direct"));

  const again = await app.classify();
  assert.equal(again.result.source, "jev_direct");
  assert.equal(again.result.cached, true);
  assert.equal(app.calls, 3);
});

test("a backward clock step does not count as a cache hit", async () => {
  const fallback = background();
  await fallback.classify();
  fallback.advance(-1);
  assert.equal((await fallback.classify()).result.cached, undefined);
  assert.equal(fallback.calls, 2);

  const jev = background({ apiKey: "synthetic-test-key" });
  await jev.classify();
  jev.advance(-1);
  assert.equal((await jev.classify()).result.cached, undefined);
  assert.equal(jev.calls, 2);
});

test("zero cache hours disables both local and Jev cache reuse", async () => {
  for (const apiKey of ["", "synthetic-test-key"]) {
    const app = background({ apiKey, cacheHours: 0 });
    await app.classify();
    assert.equal((await app.classify()).result.cached, undefined);
    assert.equal(app.calls, 2);
  }
});

test("a shorter configured cache window also limits no-key fallbacks", async () => {
  const app = background({ cacheHours: 1 / 60 });
  await app.classify();
  app.advance(59_999);
  assert.equal((await app.classify()).result.cached, true);
  app.advance(1);
  assert.equal((await app.classify()).result.cached, undefined);
  assert.equal(app.calls, 2);
});
