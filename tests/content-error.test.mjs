import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const signals = fs.readFileSync(new URL("../extension/lib/signals.js", import.meta.url), "utf8");
const content = fs.readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../extension/content.css", import.meta.url), "utf8");

// .jevlens-collapsed > *:not(.jevlens-reveal) { display: none }
function hiddenByCollapse(node) {
  let current = node;
  while (current?.parentElement) {
    const parent = current.parentElement;
    if (parent.classList.contains("jevlens-collapsed") && !current.classList.contains("jevlens-reveal")) return true;
    current = parent;
  }
  return false;
}

function dataName(prop) {
  return "data-" + prop.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase());
}

function createDocument() {
  let document;

  function el(tag, options = {}) {
    const attributes = { ...(options.attributes || {}) };
    const node = {
      tagName: String(tag).toLowerCase(),
      className: options.className || "",
      attributes,
      children: [],
      parentElement: null,
      ownText: options.text || "",
      title: ""
    };
    node.dataset = new Proxy(Object.create(null), {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return attributes[dataName(prop)];
      },
      set(_target, prop, value) {
        attributes[dataName(prop)] = String(value);
        return true;
      },
      deleteProperty(_target, prop) {
        delete attributes[dataName(prop)];
        return true;
      }
    });
    node.classList = {
      contains: (name) => node.className.split(/\s+/).filter(Boolean).includes(name),
      add: (...names) => {
        const set = new Set(node.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        node.className = [...set].join(" ");
      },
      remove: (...names) => {
        const drop = new Set(names);
        node.className = node.className.split(/\s+/).filter(name => name && !drop.has(name)).join(" ");
      }
    };
    node.appendChild = (child) => {
      child.remove();
      child.parentElement = node;
      node.children.push(child);
      return child;
    };
    node.insertBefore = (child, ref) => {
      child.remove();
      child.parentElement = node;
      const index = ref ? node.children.indexOf(ref) : -1;
      if (index < 0) node.children.push(child);
      else node.children.splice(index, 0, child);
      return child;
    };
    node.prepend = (...children) => {
      for (let i = children.length - 1; i >= 0; i--) node.insertBefore(children[i], node.children[0]);
    };
    node.append = (...children) => {
      for (const child of children) node.appendChild(child);
    };
    node.remove = () => {
      const parent = node.parentElement;
      if (!parent) return;
      parent.children = parent.children.filter(child => child !== node);
      node.parentElement = null;
    };
    node.replaceChildren = (...children) => {
      for (const child of [...node.children]) child.remove();
      node.append(...children);
    };
    node.contains = (other) => {
      for (let current = other; current; current = current.parentElement) if (current === node) return true;
      return false;
    };
    node.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(attributes, name) ? String(attributes[name]) : null);
    node.setAttribute = (name, value) => { attributes[name] = String(value); };
    node.addEventListener = () => {};
    node.querySelectorAll = (selector) => queryAll(node, selector);
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    Object.defineProperty(node, "isConnected", {
      get() {
        for (let current = node; current; current = current.parentElement) {
          if (current === document.body || current === document.documentElement) return true;
        }
        return false;
      }
    });
    Object.defineProperty(node, "id", {
      get() { return attributes.id || ""; },
      set(value) { attributes.id = String(value); }
    });
    Object.defineProperty(node, "textContent", {
      get() { return node.children.map(child => child.textContent).join("") + node.ownText; },
      set(value) {
        for (const child of [...node.children]) child.remove();
        node.ownText = String(value ?? "");
      }
    });
    Object.defineProperty(node, "innerHTML", {
      get() { return node.ownText; },
      set(value) {
        for (const child of [...node.children]) child.remove();
        node.ownText = "";
        for (const child of parseHTML(String(value))) node.appendChild(child);
      }
    });
    return node;
  }

  function matchSimple(node, selector) {
    let rest = selector.trim();
    if (!rest) return false;
    const tag = rest.match(/^[a-zA-Z][\w-]*/);
    if (tag) {
      if (node.tagName !== tag[0].toLowerCase()) return false;
      rest = rest.slice(tag[0].length);
    }
    while (rest) {
      if (rest.startsWith(".")) {
        const cls = rest.match(/^\.([A-Za-z0-9_-]+)/);
        if (!cls || !node.classList.contains(cls[1])) return false;
        rest = rest.slice(cls[0].length);
        continue;
      }
      if (rest.startsWith("[")) {
        const attr = rest.match(/^\[([^\]=~|^$*]+)(?:([~|^$*]?=)"([^"]*)")?\]/);
        if (!attr) return false;
        const actual = node.attributes[attr[1]];
        const op = attr[2];
        const expected = attr[3];
        if (op == null) {
          if (actual == null) return false;
        } else if (op === "=") {
          if (String(actual ?? "") !== expected) return false;
        } else if (op === "*=") {
          if (!String(actual ?? "").includes(expected)) return false;
        } else if (op === "^=") {
          if (!String(actual ?? "").startsWith(expected)) return false;
        } else {
          return false;
        }
        rest = rest.slice(attr[0].length);
        continue;
      }
      return false;
    }
    return true;
  }

  function queryAll(root, selector) {
    const parts = selector.split(",").map(part => part.trim()).filter(Boolean);
    const out = [];
    const visit = (current) => {
      for (const child of current.children) {
        for (const part of parts) {
          const direct = part.match(/^:scope\s*>\s*(.+)$/);
          if (direct) {
            if (current === root && matchSimple(child, direct[1])) out.push(child);
          } else if (matchSimple(child, part)) out.push(child);
        }
        visit(child);
      }
    };
    visit(root);
    return out;
  }

  function parseHTML(html) {
    const nodes = [];
    const re = /<([a-zA-Z0-9]+)([^>]*)>([^<]*)<\/\1>/g;
    let match;
    while ((match = re.exec(html))) {
      const attributes = {};
      const attrRe = /([:@A-Za-z0-9_-]+)(?:="([^"]*)")?/g;
      let attr;
      while ((attr = attrRe.exec(match[2]))) {
        if (attr[1] === "class") continue;
        attributes[attr[1]] = attr[2] ?? "";
      }
      const classMatch = match[2].match(/class="([^"]*)"/);
      nodes.push(el(match[1], {
        className: classMatch?.[1] || "",
        attributes,
        text: match[3]
      }));
    }
    return nodes;
  }

  document = {
    createElement: (tag) => el(tag),
    getElementById(id) {
      let found = null;
      const walk = (current) => {
        if (!current || found) return;
        if (current.attributes?.id === id) {
          found = current;
          return;
        }
        for (const child of current.children || []) walk(child);
      };
      walk(document.documentElement);
      return found;
    },
    querySelector(selector) {
      return document.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      return document.documentElement ? document.documentElement.querySelectorAll(selector) : [];
    }
  };
  document.documentElement = el("html");
  document.body = el("body");
  document.documentElement.appendChild(document.body);
  return document;
}

test("a classification error releases an earlier collapse before showing the error", async () => {
  assert.match(css, /\.jevlens-collapsed\s*>\s*\*:not\(\.jevlens-reveal\)\s*\{[^}]*display:\s*none/);

  const document = createDocument();
  const article = document.createElement("article");
  article.attributes["data-testid"] = "tweet";
  article.className = "jevlens-collapsed jevlens-dim";
  article.dataset.jevlensCollapse = "JevLens 摺疊：風險 90%";
  const reveal = document.createElement("div");
  reveal.className = "jevlens-reveal";
  reveal.textContent = "JevLens 摺疊：風險 90%";
  const tweet = document.createElement("div");
  tweet.attributes["data-testid"] = "tweetText";
  tweet.textContent = "synthetic collapsed post";
  article.append(reveal, tweet);
  document.body.append(article);
  assert.equal(hiddenByCollapse(tweet), true);

  const seen = [];
  const timers = new Map();
  let timerId = 0;
  const context = vm.createContext({
    document,
    location: { hostname: "x.com", href: "https://x.com/home" },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ display: "block" }),
    setTimeout(fn) {
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 0; },
    clearInterval() {},
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(message, callback) {
          seen.push(message?.type);
          if (message?.type === "GET_SETTINGS") {
            callback({
              ok: true,
              hasApiKey: false,
              settings: {
                enabled: true,
                threshold: 0.68,
                actionMode: "collapse",
                fallbackToLocal: false,
                localBlockedHandles: [],
                imageAnalysisEnabled: false
              }
            });
            return;
          }
          if (message?.type === "CLASSIFY") {
            callback({ ok: false, error: "missing API key" });
            return;
          }
          callback({ ok: false, error: "unexpected message" });
        }
      },
      storage: { onChanged: { addListener() {} } }
    }
  });
  vm.runInContext(signals, context, { filename: "signals.js" });
  vm.runInContext(content, context, { filename: "content.js" });

  for (let i = 0; i < 8; i++) {
    const jobs = [...timers.values()];
    timers.clear();
    for (const job of jobs) job();
    for (let step = 0; step < 6; step++) await Promise.resolve();
  }

  const hud = document.getElementById("jevlens-feed-hud");
  const status = hud?.querySelector(".jevlens-hud-status")?.textContent || "";
  const detail = JSON.stringify({
    seen,
    status,
    className: article.className,
    done: article.dataset.jevlensDone,
    collapse: article.dataset.jevlensCollapse,
    text: article.textContent
  });
  const mount = article.querySelector(".jevlens-analysis");
  assert.ok(mount, detail);
  assert.equal(article.dataset.jevlensDone, "error", detail);
  assert.equal(mount.dataset.state, "error");
  assert.equal(mount.title, "missing API key");
  assert.match(mount.textContent, /分析失敗/);
  assert.equal(article.classList.contains("jevlens-collapsed"), false);
  assert.equal(article.classList.contains("jevlens-dim"), false);
  assert.equal(article.dataset.jevlensCollapse, undefined);
  assert.equal(article.querySelector(".jevlens-reveal"), null);
  assert.equal(hiddenByCollapse(mount), false);
  assert.equal(hiddenByCollapse(tweet), false);
  assert.equal(tweet.textContent, "synthetic collapsed post");
  assert.deepEqual(seen, ["GET_SETTINGS", "CLASSIFY"]);
});

test("a blocked author stays collapsed when the in-flight classification fails", async () => {
  const document = createDocument();
  const article = document.createElement("article");
  article.attributes["data-testid"] = "tweet";
  article.className = "jevlens-collapsed";
  article.dataset.jevlensCollapse = "JevLens 摺疊：風險 90%";
  const reveal = document.createElement("div");
  reveal.className = "jevlens-reveal";
  reveal.textContent = "JevLens 摺疊：風險 90%";
  const userName = document.createElement("div");
  userName.attributes["data-testid"] = "User-Name";
  const handle = document.createElement("a");
  handle.attributes.href = "/@blocked";
  handle.textContent = "@blocked";
  userName.append(handle);
  const tweet = document.createElement("div");
  tweet.attributes["data-testid"] = "tweetText";
  tweet.textContent = "synthetic collapsed post";
  article.append(reveal, userName, tweet);
  document.body.append(article);

  let blockedHandles = [];
  let classifyCallback = null;
  let storageListener = null;
  const timers = new Map();
  let timerId = 0;
  const seen = [];
  const context = vm.createContext({
    document,
    location: { hostname: "x.com", href: "https://x.com/home" },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ display: "block" }),
    setTimeout(fn) {
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 0; },
    clearInterval() {},
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(message, callback) {
          seen.push(message?.type);
          if (message?.type === "GET_SETTINGS") {
            callback({
              ok: true,
              hasApiKey: false,
              settings: {
                enabled: true,
                threshold: 0.68,
                actionMode: "collapse",
                fallbackToLocal: false,
                localBlockedHandles: blockedHandles,
                imageAnalysisEnabled: false
              }
            });
            return;
          }
          if (message?.type === "CLASSIFY") {
            classifyCallback = callback;
            return;
          }
          callback({ ok: false, error: "unexpected message" });
        }
      },
      storage: {
        onChanged: {
          addListener(listener) { storageListener = listener; }
        }
      }
    }
  });
  vm.runInContext(signals, context, { filename: "signals.js" });
  vm.runInContext(content, context, { filename: "content.js" });

  async function settle() {
    for (let i = 0; i < 8; i++) {
      const jobs = [...timers.values()];
      timers.clear();
      for (const job of jobs) job();
      for (let step = 0; step < 6; step++) await Promise.resolve();
    }
  }

  await settle();
  assert.equal(typeof classifyCallback, "function");
  assert.equal(typeof storageListener, "function");
  assert.equal(article.classList.contains("jevlens-collapsed"), true);

  blockedHandles = ["@blocked"];
  storageListener({ localBlockedHandles: { newValue: ["@blocked"] } }, "sync");
  await settle();
  assert.equal(seen.filter(type => type === "CLASSIFY").length, 1);

  classifyCallback({ ok: false, error: "missing API key" });
  await settle();

  const detail = JSON.stringify({
    seen,
    className: article.className,
    done: article.dataset.jevlensDone,
    collapse: article.dataset.jevlensCollapse,
    text: article.textContent
  });
  assert.equal(article.classList.contains("jevlens-collapsed"), true, detail);
  assert.equal(article.dataset.jevlensCollapse, "JevLens 摺疊：風險 90%");
  assert.equal(article.querySelector(".jevlens-reveal"), reveal);
  assert.equal(hiddenByCollapse(tweet), true);
  assert.equal(article.dataset.jevlensDone === "error", false, detail);
  assert.doesNotMatch(article.textContent, /分析失敗/);
  assert.equal(seen.filter(type => type === "CLASSIFY").length, 1);
});
