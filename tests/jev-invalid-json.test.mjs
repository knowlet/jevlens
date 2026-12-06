import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

await import("../extension/lib/jev.js");
const J = globalThis.JevLensJev;
const options = { apiKey: "synthetic-key", kind: "social", features: { text: "fixture" } };
const INVALID_JSON = "TypeSafe returned invalid JSON";
const PREVIOUS_CLASSIFIER_SCHEMA = "2026-09-social-v4-image";

function invalidJson(error) {
  assert.equal(error.message, INVALID_JSON);
  return true;
}

for (const kind of ["social", "article"]) {
  for (const raw of ["<html>temporary gateway page</html>", '{"answers":', ""]) {
    test(`${kind} rejects malformed success body ${JSON.stringify(raw)}`, async () => {
      let calls = 0;
      await assert.rejects(J.evaluate({ ...options, kind, retries: 2, fetchImpl: async () => {
        calls++;
        return new Response(raw, { status: 200 });
      } }), invalidJson);
      assert.equal(calls, 1, "invalid successful payload is not automatically retried");
    });
  }
}

test("non-JSON authentication errors retain status diagnostics and do not retry", async () => {
  let calls = 0;
  await assert.rejects(J.evaluate({ ...options, fetchImpl: async () => {
    calls++;
    return new Response("unauthorized", { status: 401 });
  } }), error => {
    assert.equal(error.status, 401);
    const prefix = "TypeSafe HTTP 401: ";
    assert.equal(error.message.startsWith(prefix), true);
    const payload = JSON.parse(error.message.slice(prefix.length));
    assert.equal(payload.raw, "unauthorized");
    return true;
  });
  assert.equal(calls, 1);
});

test("non-JSON rate limits still retry and normalize the valid success", async () => {
  let calls = 0;
  const result = await J.evaluate({ ...options, retries: 1, fetchImpl: async () => {
    calls++;
    return calls === 1 ? new Response("busy", { status: 429 }) : new Response(JSON.stringify({
      answers: { spam: { choice: "likely", probabilities: { likely: 0.9, possible: 0.1 } } }
    }), { status: 200 });
  } });
  assert.equal(calls, 2);
  assert.equal(result.source, "jev_direct");
  assert.equal(result.labels.spam, "likely");
  assert.ok(Math.abs(result.risk.spam - 0.95) < 1e-12);
});

for (const fallbackToLocal of [false, true]) {
  test(`background does not cache malformed JSON as direct Jev (fallback=${fallbackToLocal})`, async () => {
    let listener;
    const saved = {};
    const context = vm.createContext({
      TextEncoder, AbortController, setTimeout, clearTimeout, crypto: webcrypto,
      fetch: async () => new Response("<html>synthetic private content</html>", { status: 200 }),
      importScripts() {},
      JevLensHeuristics: { social: () => ({ kind: "social", labels: {}, risk: {} }) },
      chrome: {
        storage: {
          sync: { get: async defaults => ({ ...defaults, fallbackToLocal, imageAnalysisEnabled: false }) },
          local: {
            get: async key => typeof key === "object" ? { typesafeApiKey: "synthetic-key" } : {},
            set: async values => Object.assign(saved, structuredClone(values))
          }
        },
        runtime: { onMessage: { addListener(fn) { listener = fn; } } }
      }
    });
    vm.runInContext(fs.readFileSync(new URL("../extension/lib/jev.js", import.meta.url), "utf8"), context);
    vm.runInContext(fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8"), context);
    const response = await new Promise(resolve => listener(
      { type: "CLASSIFY", kind: "social", features: { text: "fixture" } }, {}, resolve
    ));
    if (fallbackToLocal) {
      assert.equal(response.ok, true);
      assert.equal(response.result.source, "local_fallback");
      assert.equal(response.result.fallback_reason, INVALID_JSON);
      assert.equal(Object.values(saved)[0].value.source, "local_fallback");
      assert.equal(Object.values(saved)[0].value.fallback_reason, INVALID_JSON);
    } else {
      assert.equal(response.ok, false);
      assert.equal(response.error, INVALID_JSON);
      assert.deepEqual(saved, {});
    }
    assert.ok(!JSON.stringify(response).includes("synthetic private content"));
  });
}

// Same fields and order as classify() in extension/background.js.
async function classifierCacheKey(schema) {
  const bytes = new TextEncoder().encode(JSON.stringify({
    kind: "social",
    features: { text: "fixture" },
    imageAnalysisEnabled: false,
    provider: "jev_direct",
    model: J.MODEL,
    schema
  }));
  const digest = await webcrypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  return "cache:" + hex;
}

test("a jev_direct entry cached under the previous schema is re-evaluated", async () => {
  const backgroundSource = fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
  const schema = backgroundSource.match(/const CLASSIFIER_SCHEMA = "([^"]+)"/)[1];
  const oldKey = await classifierCacheKey(PREVIOUS_CLASSIFIER_SCHEMA);
  const currentKey = await classifierCacheKey(schema);

  const stale = {
    at: Date.now(),
    value: {
      source: "jev_direct",
      kind: "social",
      labels: { spam: "unclear" },
      risk: { spam: 0 },
      marker: "stale-html-200"
    }
  };
  let calls = 0;
  const requested = [];
  const saved = {};
  let listener;
  const context = vm.createContext({
    TextEncoder, AbortController, setTimeout, clearTimeout, crypto: webcrypto,
    fetch: async () => {
      calls++;
      return new Response(JSON.stringify({
        answers: { spam: { choice: "likely", probabilities: { likely: 0.9, possible: 0.1 } } }
      }), { status: 200 });
    },
    importScripts() {},
    JevLensHeuristics: { social: () => ({ kind: "social", labels: {}, risk: {} }) },
    chrome: {
      storage: {
        sync: { get: async defaults => ({ ...defaults, fallbackToLocal: false, imageAnalysisEnabled: false }) },
        local: {
          get: async key => {
            if (key && typeof key === "object" && !Array.isArray(key)) {
              return { typesafeApiKey: "synthetic-key" };
            }
            const keys = Array.isArray(key) ? key : [key];
            requested.push(...keys);
            return keys.includes(oldKey) ? { [oldKey]: structuredClone(stale) } : {};
          },
          set: async values => Object.assign(saved, structuredClone(values))
        }
      },
      runtime: { onMessage: { addListener(fn) { listener = fn; } } }
    }
  });
  vm.runInContext(fs.readFileSync(new URL("../extension/lib/jev.js", import.meta.url), "utf8"), context);
  vm.runInContext(backgroundSource, context);
  const response = await new Promise(resolve => listener(
    { type: "CLASSIFY", kind: "social", features: { text: "fixture" } }, {}, resolve
  ));
  assert.deepEqual(requested, [currentKey, currentKey.replace("cache:", "cache:fallback:")]);
  assert.equal(calls, 1);
  assert.equal(response.ok, true);
  assert.equal(response.result.source, "jev_direct");
  assert.equal(response.result.labels.spam, "likely");
  assert.ok(Math.abs(response.result.risk.spam - 0.95) < 1e-12);
  assert.equal(response.result.cached, undefined);
  assert.equal(response.result.marker, undefined);
  assert.deepEqual(Object.keys(saved), [currentKey]);
  assert.notEqual(schema, PREVIOUS_CLASSIFIER_SCHEMA);
  assert.notEqual(currentKey, oldKey);
});
