import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

const script = readFileSync(new URL("../extension/article_inject.js", import.meta.url), "utf8");
function harness() {
  class Element {
    constructor(tag) { this.tagName = tag; this.id = ""; this.children = []; this.style = {}; this.textContent = ""; this.parent = null; }
    appendChild(child) { child.remove(); child.parent = this; this.children.push(child); return child; }
    remove() { if (this.parent) {this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null;} }
    get content() { return this.textContent + this.children.map(x => x.content).join("\n"); }
  }
  const root = new Element("html");
  const document = {
    title: "Synthetic title", body: { innerText: "Synthetic article body" }, documentElement: root,
    createElement: tag => new Element(tag),
    getElementById(id) { return root.children.find(x => x.id === id) || null; },
    querySelector: () => null,
  };
  const pending = [], messages = [];
  const context = vm.createContext({
    document, location: { hostname: "example.test", href: "https://example.test/article" },
    chrome: { runtime: { sendMessage(message, cb) { messages.push(message); pending.push(cb); } } },
  });
  return { root, document, messages, pending, run: () => vm.runInContext(script, context) };
}
const success = marker => ({ ok: true, result: { labels: { political_content: marker }, confidence: { political_content: .75 }, risk: { engagement_bait: .1 }, flags: ["synthetic"] }, settings: {} });
const card = h => h.document.getElementById("jevlens-article-card");

test("normal article renders one loading card, then result without loading text", async () => {
  const h = harness(), operation = h.run();
  assert.match(card(h).content,/分析中/);
  assert.equal(h.messages.length,1);
  assert.equal(h.messages[0].features.title,"Synthetic title");
  h.pending[0](success("current")); await operation;
  assert.equal(h.root.children.length,1);
  assert.match(card(h).content,/current \(75%\)/);
  assert.doesNotMatch(card(h).content,/分析中/);
});

test("reverse completion of overlapping explicit analyses keeps the latest card", async () => {
  const h = harness(), first = h.run(), second = h.run();
  assert.equal(h.messages.length,2);
  h.pending[1](success("new")); await second;
  h.pending[0](success("old")); await first;
  assert.equal(h.root.children.length,1);
  assert.match(card(h).content,/new/);
  assert.doesNotMatch(card(h).content,/old/);
});

test("stale response arriving before latest response does not replace loading card", async () => {
  const h = harness(), first = h.run(), second = h.run(), active=card(h);
  h.pending[0]({ok:false,error:"stale error"}); await first;
  assert.equal(card(h),active);
  assert.equal(h.root.children.length,1);
  assert.match(active.content,/分析中/);
  assert.doesNotMatch(active.content,/stale error/);
  h.pending[1](success("new")); await second;
  assert.match(active.content,/new/);
});

test("closing during request does not recreate the card after completion", async () => {
  const h = harness(), operation = h.run();
  assert.ok(card(h));
  card(h).children[0].onclick();
  h.pending[0](success("ignored")); await operation;
  assert.equal(h.root.children.length,0);
  assert.equal(h.messages.length,1);
});

test("latest explicit error replaces loading state and does not allow old success to reappear", async () => {
  const h = harness(), first = h.run(), second = h.run();
  h.pending[1]({ok:false,error:"current error"}); await second;
  h.pending[0](success("stale")); await first;
  assert.equal(h.root.children.length,1);
  assert.match(card(h).content,/current error/);
  assert.doesNotMatch(card(h).content,/stale|分析中/);
});
