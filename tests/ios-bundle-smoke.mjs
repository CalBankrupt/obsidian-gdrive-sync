/**
 * Strict iOS / iPadOS WKWebView Sandbox Smoke Test against the REAL production bundle `main.js`.
 *
 * Simulates an authentic iOS Obsidian WebView environment:
 *  - ZERO Node.js globals (`process`, `Buffer`, `global` are all undefined)
 *  - `require()` ONLY resolves `"obsidian"` (throws for `"http"`, `"fs"`, `"node:*"`, etc.)
 *  - `Platform = { isMobile: true, isMobileApp: true, isIosApp: true, isAndroidApp: false, isDesktop: false }`
 *  - `structuredClone` and `crypto.randomUUID` removed (older iOS WebKit compatibility check)
 *  - `addStatusBarItem` omitted (mobile host without desktop status bar)
 *  - `capacitor://` fetch rejects on hidden `.claude/` dot-paths to verify fallback hashing
 *  - Verifies full OAuth Safari + `docs/callback.html` -> `obsidian://gsync-auth` loop,
 *    1-tap Credential JSON import, dot-folder bidirectional sync, conflict copy without `randomUUID`,
 *    iOS `visibilitychange`/`pagehide` mid-sync emergency checkpoint flush, Chinese UI modals, and clean unload.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { md5 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function makeDomNode(tag = "div") {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const node = {
    tagName: tag.toUpperCase(),
    textContent: "",
    value: "",
    type: "",
    rows: 0,
    disabled: false,
    href: "",
    className: "",
    children,
    childNodes: children,
    style: {},
    empty() {
      children.length = 0;
      this.textContent = "";
    },
    addClass(c) {
      for (const part of String(c).split(/\s+/).filter(Boolean)) classes.add(part);
    },
    removeClass(c) {
      for (const part of String(c).split(/\s+/).filter(Boolean)) classes.delete(part);
    },
    hasClass(c) {
      return classes.has(c);
    },
    setText(t) {
      this.textContent = String(t);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    removeEventListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    dispatch(ev, payload = {}) {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    },
    appendText(t) {
      this.textContent += String(t);
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    focus() {},
    select() {},
    remove() {},
    createEl(t, opts = {}) {
      const el = makeDomNode(t);
      if (opts?.text !== undefined) el.textContent = String(opts.text);
      if (opts?.cls) el.addClass(opts.cls);
      if (opts?.href) el.href = String(opts.href);
      children.push(el);
      return el;
    },
    createDiv(opts = {}) {
      return this.createEl("div", opts);
    },
    createSpan(opts = {}) {
      return this.createEl("span", opts);
    },
  };
  return node;
}

function collectText(node) {
  let out = node.textContent || "";
  for (const c of node.children || []) out += "\n" + collectText(c);
  return out;
}

async function main() {
  const bundlePath = resolve("main.js");
  const bundleCode = await readFile(bundlePath, "utf8");

  // 1) Static bundle safety gate: ONLY require("obsidian") is allowed in production main.js
  const requires = [...bundleCode.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  const nonObsidian = requires.filter((mod) => mod !== "obsidian");
  assert.deepEqual(
    nonObsidian,
    [],
    `Production main.js must not contain static require() for non-obsidian modules, found: ${nonObsidian.join(", ")}`
  );
  assert.doesNotMatch(bundleCode, /\bstructuredClone\s*\(/, "main.js must not rely on structuredClone()");

  // 2) Build pure iOS WKWebView mock environment (ZERO Node globals)
  const notices = [];
  const openedUrls = [];
  const protocolHandlers = new Map();
  const commands = [];
  const cleanups = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const openedModals = [];
  let visibilityState = "visible";

  // Mock Google Drive v3 + OAuth2 endpoint state
  let driveSeq = 0;
  const driveFiles = new Map();
  const driveFolders = new Map([["root", { id: "root", name: "My Drive", parent: null }]]);
  let pauseFirstUpload = null;
  let resumeFirstUpload = null;

  const findOrCreateDriveFolder = (name, parent) => {
    for (const f of driveFolders.values()) {
      if (f.name === name && f.parent === parent) return f;
    }
    const id = `dir-${++driveSeq}`;
    const entry = { id, name, parent };
    driveFolders.set(id, entry);
    return entry;
  };

  const makeRemoteMeta = (f) => ({
    id: f.id,
    name: f.name,
    mimeType: "application/octet-stream",
    md5Checksum: hex(md5(f.bytes)),
    sha256Checksum: hex(sha256(f.bytes)),
    modifiedTime: f.modifiedTime,
    ...(f.properties ? { properties: { ...f.properties } } : {}),
    size: String(f.bytes.length),
  });

  const requestUrlMock = async (opts) => {
    const url = new URL(opts.url);
    const method = (opts.method || "GET").toUpperCase();

    // OAuth token endpoint
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      const form = new URLSearchParams(opts.body);
      if (form.get("grant_type") === "authorization_code") {
        assert.ok(form.get("code"), "token exchange must include authorization code");
        assert.ok(form.get("code_verifier"), "token exchange must include PKCE verifier");
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          text: JSON.stringify({ access_token: "ios-access-1", expires_in: 3600, refresh_token: "1//ios-refresh-token" }),
          json: { access_token: "ios-access-1", expires_in: 3600, refresh_token: "1//ios-refresh-token" },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      if (form.get("grant_type") === "refresh_token") {
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          text: JSON.stringify({ access_token: "ios-access-refreshed", expires_in: 3600 }),
          json: { access_token: "ios-access-refreshed", expires_in: 3600 },
          arrayBuffer: new ArrayBuffer(0),
        };
      }
    }

    // Drive v3 API
    if (url.hostname === "www.googleapis.com") {
      // Upload / Create / Update file
      if (url.pathname.startsWith("/upload/drive/v3/files")) {
        if (pauseFirstUpload) {
          const waiter = pauseFirstUpload;
          pauseFirstUpload = null;
          await waiter;
        }
        const rawBytes = new Uint8Array(opts.body);
        const ct = opts.contentType || "";
        let meta = {};
        let payload = rawBytes;
        if (ct.startsWith("multipart/related")) {
          const bMatch = ct.match(/boundary=([^;\s]+)/);
          const boundary = `--${bMatch[1]}`;
          const textAll = Buffer.from(rawBytes).toString("latin1");
          const parts = textAll.split(boundary);
          const metaPart = parts[1].split("\r\n\r\n")[1].replace(/\r\n$/, "");
          meta = JSON.parse(Buffer.from(metaPart, "latin1").toString("utf8"));
          const bodyHeaderEnd = textAll.indexOf("\r\n\r\n", textAll.indexOf(boundary, textAll.indexOf(boundary) + 1));
          const bodyEnd = textAll.lastIndexOf(`\r\n${boundary}--`);
          payload = rawBytes.slice(bodyHeaderEnd + 4, bodyEnd);
        }
        if (method === "POST") {
          const id = `file-${++driveSeq}`;
          const rec = {
            id,
            name: meta.name,
            parent: meta.parents[0],
            bytes: new Uint8Array(payload),
            modifiedTime: meta.modifiedTime || new Date().toISOString(),
            trashed: false,
          };
          driveFiles.set(id, rec);
          const json = makeRemoteMeta(rec);
          return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
        }
        if (method === "PATCH") {
          const id = url.pathname.split("/").pop();
          const rec = driveFiles.get(id);
          rec.bytes = new Uint8Array(payload);
          if (meta.modifiedTime) rec.modifiedTime = meta.modifiedTime;
          const json = makeRemoteMeta(rec);
          return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
        }
      }

      // Create folder
      if (url.pathname === "/drive/v3/files" && method === "POST") {
        const meta = JSON.parse(opts.body);
        const created = findOrCreateDriveFolder(meta.name, meta.parents[0]);
        return { status: 200, headers: {}, text: JSON.stringify({ id: created.id }), json: { id: created.id }, arrayBuffer: new ArrayBuffer(0) };
      }

      // List children / search folder
      if (url.pathname === "/drive/v3/files" && method === "GET") {
        const q = url.searchParams.get("q") || "";
        const parentMatch = q.match(/'([^']+)' in parents/);
        const nameMatch = q.match(/name = '([^']+)'/);
        const parentId = parentMatch ? parentMatch[1] : "root";
        const out = [];
        for (const d of driveFolders.values()) {
          if (d.parent !== parentId) continue;
          if (nameMatch && d.name !== nameMatch[1]) continue;
          out.push({ id: d.id, name: d.name, mimeType: "application/vnd.google-apps.folder", modifiedTime: new Date().toISOString() });
        }
        if (!q.includes("application/vnd.google-apps.folder")) {
          for (const f of driveFiles.values()) {
            if (f.trashed || f.parent !== parentId) continue;
            if (nameMatch && f.name !== nameMatch[1]) continue;
            out.push(makeRemoteMeta(f));
          }
        }
        return { status: 200, headers: {}, text: JSON.stringify({ files: out }), json: { files: out }, arrayBuffer: new ArrayBuffer(0) };
      }

      // Changes startPageToken & incremental changes feed
      if (url.pathname === "/drive/v3/changes/startPageToken") {
        return { status: 200, headers: {}, text: '{"startPageToken":"1"}', json: { startPageToken: "1" }, arrayBuffer: new ArrayBuffer(0) };
      }
      if (url.pathname === "/drive/v3/changes") {
        const changes = [...driveFiles.values()].map((f) => ({
          changeType: "file",
          fileId: f.id,
          removed: false,
          file: { ...makeRemoteMeta(f), parents: [f.parent], trashed: f.trashed },
        }));
        const json = { changes, newStartPageToken: "2" };
        return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
      }

      // File metadata / download / trash
      if (url.pathname.startsWith("/drive/v3/files/")) {
        const id = decodeURIComponent(url.pathname.split("/").pop());
        if (url.searchParams.get("alt") === "media") {
          const rec = driveFiles.get(id);
          return { status: 200, headers: {}, text: "", json: null, arrayBuffer: rec.bytes.slice().buffer };
        }
        if (method === "GET") {
          if (driveFolders.has(id)) {
            const json = { id, ownedByMe: true, capabilities: { canAddChildren: true, canEdit: true, canShare: true } };
            return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
          }
          const rec = driveFiles.get(id);
          if (!rec) return { status: 404, headers: {}, text: "not found", json: null, arrayBuffer: new ArrayBuffer(0) };
          const json = { ...makeRemoteMeta(rec), trashed: rec.trashed, parents: [rec.parent] };
          return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
        }
        if (method === "PATCH") {
          const rec = driveFiles.get(id);
          const body = JSON.parse(opts.body);
          if (body.trashed) rec.trashed = true;
          if (body.modifiedTime) rec.modifiedTime = body.modifiedTime;
          if (body.properties) rec.properties = { ...(rec.properties ?? {}), ...body.properties };
          const json = makeRemoteMeta(rec);
          return { status: 200, headers: {}, text: JSON.stringify(json), json, arrayBuffer: new ArrayBuffer(0) };
        }
      }
    }

    throw new Error(`Unhandled mock requestUrl: ${method} ${opts.url}`);
  };

  // Strict real-Obsidian TFile class (crashes if called as `new TFile()` without path!)
  class MockTFile {
    constructor(_vault, path) {
      const idx = path.lastIndexOf("/");
      this.path = path;
      this.name = idx >= 0 ? path.slice(idx + 1) : path;
      this.stat = { mtime: 0, size: 0, ctime: 0 };
    }
  }

  class MockModal {
    constructor(app) {
      this.app = app;
      this.contentEl = makeDomNode("div");
      this.title = "";
    }
    setTitle(t) {
      this.title = t;
    }
    open() {
      openedModals.push(this);
      this.onOpen?.();
    }
    close() {
      this.onClose?.();
    }
  }

  class MockNotice {
    constructor(msg) {
      notices.push(typeof msg === "string" ? msg : collectText(msg));
    }
    setMessage(m) {
      notices.push(String(m));
    }
    hide() {}
  }

  class MockControl {
    constructor() {
      this.inputEl = makeDomNode("input");
      this.text = "";
      this.click = () => undefined;
      this.change = () => undefined;
    }
    setValue(v) { this.inputEl.value = v; return this; }
    setPlaceholder() { return this; }
    addOption() { return this; }
    onChange(fn) { this.change = fn; return this; }
    setCta() { return this; }
    setIcon() { return this; }
    setTooltip() { return this; }
    setDisabled() { return this; }
    setButtonText(t) { this.text = t; return this; }
    onClick(fn) { this.click = fn; return this; }
  }

  class MockSetting {
    constructor(container) {
      this.name = "";
      this.buttons = [];
      this.textAreas = [];
      container.rows.push(this);
    }
    setName(n) { this.name = n; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addText(fn) { fn(new MockControl()); return this; }
    addTextArea(fn) { const c = new MockControl(); fn(c); this.textAreas.push(c); return this; }
    addToggle(fn) { fn(new MockControl()); return this; }
    addDropdown(fn) { fn(new MockControl()); return this; }
    addExtraButton(fn) { fn(new MockControl()); return this; }
    addButton(fn) { const c = new MockControl(); fn(c); this.buttons.push(c); return this; }
  }

  class MockPluginSettingTab {
    constructor(app, plugin) {
      this.app = app;
      this.plugin = plugin;
      const el = makeDomNode("div");
      el.rows = [];
      const origEmpty = el.empty.bind(el);
      el.empty = () => { origEmpty(); el.rows = []; };
      this.containerEl = el;
    }
  }

  let savedPluginData = {
    settings: {
      // Simulate settings originally configured on Windows PC with loopback mode (no mobile maxFileSizeMB)
      authMode: "loopback",
      clientId: "win-cid.apps.googleusercontent.com",
      clientSecret: "GOCSPX-win-secret",
    },
  };
  let saveDataCalls = 0;

  class MockPlugin {
    constructor(app, manifest) {
      this.app = app;
      this.manifest = manifest;
    }
    async loadData() { return JSON.parse(JSON.stringify(savedPluginData)); }
    async saveData(d) { saveDataCalls++; savedPluginData = JSON.parse(JSON.stringify(d)); }
    addSettingTab(tab) { this._tab = tab; }
    // Intentionally OMIT addStatusBarItem to simulate mobile host without desktop status bar!
    addRibbonIcon(_icon, _title, cb) { const el = makeDomNode("div"); el.click = cb; return el; }
    addCommand(cmd) { commands.push(cmd); }
    register(fn) { cleanups.push(fn); }
    registerEvent() {}
    registerInterval() {}
    registerObsidianProtocolHandler(action, cb) { protocolHandlers.set(action, cb); }
  }

  const obsidianMock = {
    App: class {},
    Modal: MockModal,
    Notice: MockNotice,
    Platform: { isMobile: true, isMobileApp: true, isIosApp: true, isAndroidApp: false, isDesktop: false },
    Plugin: MockPlugin,
    PluginSettingTab: MockPluginSettingTab,
    Setting: MockSetting,
    TFile: MockTFile,
    requestUrl: requestUrlMock,
  };

  // Pure iOS WebKit crypto (WITHOUT randomUUID to test older iOS WebKit fallback!)
  const iosCrypto = {
    getRandomValues: (arr) => webcrypto.getRandomValues(arr),
    subtle: webcrypto.subtle,
    randomUUID: undefined,
  };

  const sandboxWindow = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    open: (url) => { openedUrls.push(url); return {}; },
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => winListeners.get(ev)?.delete(fn),
  };

  const sandboxDocument = {
    get visibilityState() { return visibilityState; },
    body: makeDomNode("body"),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => docListeners.get(ev)?.delete(fn),
    execCommand: () => true,
  };

  const moduleObj = { exports: {} };
  const sandbox = vm.createContext({
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id) => {
      if (id === "obsidian") return obsidianMock;
      throw new Error(`iOS WKWebView: Cannot find module '${id}'`);
    },
    window: sandboxWindow,
    document: sandboxDocument,
    navigator: { clipboard: undefined }, // Simulate strict iOS WKWebView without clipboard API
    crypto: iosCrypto,
    performance,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    createFragment: () => makeDomNode("fragment"),
    // Simulate iOS WKWebView where capacitor:// fetch rejects on hidden dot-files
    fetch: async (url) => {
      if (String(url).includes("/.claude/")) throw new TypeError("Load failed");
      throw new TypeError("Unexpected fetch");
    },
    // Explicitly undefined Node / newer globals
    process: undefined,
    Buffer: undefined,
    global: undefined,
    structuredClone: undefined,
  });

  // 3) Evaluate REAL compiled main.js inside isolated iOS WKWebView VM
  vm.runInContext(bundleCode, sandbox, { filename: "main.js" });
  const GSyncPlugin = moduleObj.exports.default ?? moduleObj.exports;
  assert.equal(typeof GSyncPlugin, "function", "main.js must export GSyncPlugin default class");

  // Local iOS vault with Chinese note + hidden .claude writing skill
  let clock = 1_700_000_000_000;
  const vaultFiles = new Map();
  const vaultDirs = new Set();
  const putVault = (p, text) => {
    clock += 1000;
    vaultFiles.set(p, { bytes: enc(text), mtime: clock, ctime: 1_690_000_000_000 });
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) vaultDirs.add(parts.slice(0, i).join("/"));
  };
  putVault("小说正文/第一章.md", "iOS 端正文初稿");
  putVault(".claude/skills/V4_Workflow_Guardrails/SKILL.md", "iOS 写作技能 v1");

  const adapter = {
    stat: async (p) => {
      const f = vaultFiles.get(p);
      if (f) return { type: "file", mtime: f.mtime, size: f.bytes.length, ctime: f.ctime };
      if (vaultDirs.has(p)) return { type: "folder", mtime: clock, size: 0, ctime: clock };
      return null;
    },
    exists: async (p) => vaultFiles.has(p) || vaultDirs.has(p),
    mkdir: async (p) => { vaultDirs.add(p); },
    readBinary: async (p) => vaultFiles.get(p).bytes.slice().buffer,
    read: async (p) => dec(vaultFiles.get(p).bytes),
    writeBinary: async (p, data, o) => {
      clock += 1000;
      vaultFiles.set(p, { bytes: new Uint8Array(data.slice(0)), mtime: o?.mtime ?? clock, ctime: 1_690_000_000_000 });
    },
    write: async (p, text) => putVault(p, text),
    rename: async (a, b) => { vaultFiles.set(b, vaultFiles.get(a)); vaultFiles.delete(a); },
    remove: async (p) => { vaultFiles.delete(p); },
    getResourcePath: (p) => `capacitor://localhost/_capacitor_file_/vault/${encodeURI(p)}`,
    list: async (dir) => {
      const prefix = dir ? `${dir}/` : "";
      const outF = new Set(), outD = new Set();
      for (const k of vaultFiles.keys()) {
        if (prefix && !k.startsWith(prefix)) continue;
        const rest = (prefix ? k.slice(prefix.length) : k).split("/");
        if (rest.length === 1) outF.add(k);
        else outD.add(prefix ? `${dir}/${rest[0]}` : rest[0]);
      }
      return { files: [...outF], folders: [...outD] };
    },
  };

  const makeTFile = (p) => Object.assign(new MockTFile(null, p), { stat: { mtime: vaultFiles.get(p).mtime, size: vaultFiles.get(p).bytes.length, ctime: vaultFiles.get(p).ctime } });
  const app = {
    vault: {
      configDir: ".obsidian",
      getName: () => "box",
      adapter,
      getFiles: () => [...vaultFiles.keys()].filter((k) => !k.split("/").some((s) => s.startsWith("."))).map(makeTFile),
      getAbstractFileByPath: (p) => (!p.split("/").some((s) => s.startsWith(".")) && vaultFiles.has(p) ? makeTFile(p) : null),
      readBinary: async (f) => adapter.readBinary(f.path),
      modifyBinary: async (f, b, o) => adapter.writeBinary(f.path, b, o),
      createBinary: async (p, b, o) => adapter.writeBinary(p, b, o),
      createFolder: async (p) => { vaultDirs.add(p); },
    },
    workspace: {
      onLayoutReady: () => {},
      iterateAllLeaves: () => {},
      getActiveFile: () => (vaultFiles.has("小说正文/第一章.md") ? makeTFile("小说正文/第一章.md") : null),
    },
    fileManager: { trashFile: async (f) => { vaultFiles.delete(f.path); } },
  };

  const plugin = new GSyncPlugin(app, { id: "gsync", dir: ".obsidian/plugins/gsync" });
  await plugin.onload();

  // Verify iOS runtime defaults & Windows-copied loopback override
  assert.equal(plugin.settings.authMode, "web", "iOS must override desktop authMode='loopback' to 'web'");
  assert.equal(plugin.settings.maxFileSizeMB, 15, "iOS default maxFileSizeMB must be 15 MB");
  assert.equal(plugin.settings.syncDotFolders, true, "dot-folder sync must stay enabled on iOS");
  assert.equal(plugin.settings.uiLanguage, "zh");
  assert.equal(commands.length, 9, "all 9 Chinese commands must register on iOS");
  assert.ok(protocolHandlers.has("gsync-auth"), "iOS must register obsidian://gsync-auth protocol handler");
  assert.equal(docListeners.get("visibilitychange")?.size, 1, "iOS must attach visibilitychange checkpoint listener");
  assert.equal(winListeners.get("pagehide")?.size, 1, "iOS must attach pagehide checkpoint listener");

  // 4) Open iOS Settings tab & verify mobile controls
  plugin._tab.display();
  const settingNames = plugin._tab.containerEl.rows.map((r) => r.name);
  assert.ok(settingNames.includes("当前设备授权模式"));
  assert.ok(settingNames.includes("一键导入跨设备凭据 JSON（推荐 iOS / 新设备）"));
  assert.ok(settingNames.includes("📱 iOS / 移动端省内存一键优化"));
  assert.ok(!settingNames.includes("OAuth 授权模式"), "desktop loopback mode dropdown must be hidden on iOS");

  // Loopback sign-in attempt on iOS must reject safely with Notice (zero crash)
  await plugin.startLoopbackSignIn();
  assert.ok(notices.some((n) => n.includes("不支持 127.0.0.1")));

  // 5) Full Safari OAuth Web Flow + docs/callback.html redirect -> obsidian://gsync-auth -> finishSignIn()
  await plugin.prepareSignInLink();
  plugin.startSignIn();
  assert.equal(openedUrls.length, 1, "startSignIn must synchronously open Google OAuth URL");
  const oauthUrl = new URL(openedUrls[0]);
  const stateParam = oauthUrl.searchParams.get("state");
  assert.equal(oauthUrl.searchParams.get("redirect_uri"), "https://calbankrupt.github.io/obsidian-gdrive-sync/callback.html");

  const cbHtml = await readFile(resolve("docs/callback.html"), "utf8");
  const cbScript = cbHtml.match(/<script>([\s\S]*?)<\/script>/)[1];
  const cbEls = { title: makeDomNode("h1"), msg: makeDomNode("p"), open: makeDomNode("a") };
  const cbCtx = vm.createContext({
    URLSearchParams, TextDecoder, Uint8Array, atob, encodeURIComponent,
    window: { location: { search: `?code=safari-ios-code&state=${encodeURIComponent(stateParam)}`, pathname: "/callback.html", href: "" } },
    document: { getElementById: (id) => cbEls[id] },
    history: { replaceState: () => {} },
    setTimeout: () => {},
  });
  vm.runInContext(cbScript, cbCtx);
  const deepLink = new URL(cbEls.open.href);
  assert.equal(deepLink.protocol, "obsidian:");
  protocolHandlers.get("gsync-auth")({
    code: deepLink.searchParams.get("code"),
    state: deepLink.searchParams.get("state"),
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(
    plugin.settings.refreshToken,
    "1//ios-refresh-token",
    `iOS protocol handler must persist exchanged refresh token (notices: ${JSON.stringify(notices)})`
  );

  // 6) One-tap Cross-Device Credential JSON Bundle import on iOS
  await plugin.importCredentialBundle(
    JSON.stringify({
      clientId: "desktop-shared.apps.googleusercontent.com",
      clientSecret: "GOCSPX-desktop-shared",
      refreshToken: "1//desktop-shared-rt",
      remoteFolder: "Obsidian/box",
    })
  );
  assert.equal(plugin.settings.clientId, "desktop-shared.apps.googleusercontent.com");
  assert.equal(plugin.settings.refreshToken, "1//desktop-shared-rt");

  // 7) Dry-run checkPlan + Real Sync + Mid-Sync iOS visibilitychange Emergency Checkpoint Flush!
  const plan = await plugin.checkPlan({ fullListing: true });
  assert.equal(plan.ok, true, plan.error ?? "");
  assert.equal(plan.state, "ahead");
  assert.equal(plan.counts.uploadNew, 2);

  pauseFirstUpload = new Promise((r) => { resumeFirstUpload = r; });
  const syncPromise = plugin.sync(false);
  await new Promise((r) => setTimeout(r, 40));
  const savesBeforeBg = saveDataCalls;
  visibilityState = "hidden";
  for (const fn of docListeners.get("visibilitychange")) fn();
  for (const fn of winListeners.get("pagehide")) fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(saveDataCalls > savesBeforeBg, "iOS visibilitychange/pagehide mid-sync must immediately flush checkpoint to data.json");
  visibilityState = "visible";
  resumeFirstUpload();
  await syncPromise;

  const uploadedNames = [...driveFiles.values()].map((f) => f.name).sort();
  assert.deepEqual(uploadedNames, ["SKILL.md", "第一章.md"], "both Chinese novel note and hidden .claude SKILL.md must upload on iOS");
  assert.equal((plugin.lastReport?.notes?.errors ?? []).length, 0, `first iOS sync errors: ${JSON.stringify(plugin.lastReport?.notes?.errors)}`);

  // 8) Simulate both sides changing hidden .claude SKILL.md -> conflict copy preserved without crypto.randomUUID!
  putVault(".claude/skills/V4_Workflow_Guardrails/SKILL.md", "iOS 端新修订技能");
  const remoteSkill = [...driveFiles.values()].find((f) => f.name === "SKILL.md");
  remoteSkill.bytes = enc("桌面端并发修订技能");
  remoteSkill.modifiedTime = new Date(Date.now() + 5000).toISOString();
  await plugin.sync(false);
  assert.equal((plugin.lastReport?.notes?.errors ?? []).length, 0, `conflict iOS sync errors: ${JSON.stringify(plugin.lastReport?.notes?.errors)}`);
  const conflictFiles = [...vaultFiles.keys()].filter((k) => k.includes("(conflict "));
  assert.equal(conflictFiles.length, 1, "iOS conflict must create (conflict ...) copy beside original without randomUUID");
  assert.equal(dec(vaultFiles.get(".claude/skills/V4_Workflow_Guardrails/SKILL.md").bytes), "iOS 端新修订技能");
  assert.equal(dec(vaultFiles.get(conflictFiles[0]).bytes), "桌面端并发修订技能");

  // 9) Instant single-note sync (syncCurrentFile) + SyncControlModal & SyncReportModal on iOS -> zero errors
  putVault("小说正文/第一章.md", "iOS 端单篇瞬时同步修订稿");
  await plugin.syncCurrentFile();
  const remoteCh1 = [...driveFiles.values()].find((f) => f.name === "第一章.md");
  assert.equal(dec(remoteCh1.bytes), "iOS 端单篇瞬时同步修订稿", "syncCurrentFile must upload active note instantly on iOS");

  plugin.openControlModal(false);
  plugin.showLastReport();
  assert.equal(openedModals.length, 2);
  assert.match(openedModals[1].title, /上次同步报告/);

  // 10) Unload cleanup: zero leaked DOM listeners
  plugin.onunload();
  for (const fn of cleanups) fn();
  assert.equal(docListeners.get("visibilitychange")?.size, 0, "visibilitychange listener must be removed on unload");
  assert.equal(winListeners.get("pagehide")?.size, 0, "pagehide listener must be removed on unload");

  console.log("PASS: Real production main.js passed 10/10 strict iOS WKWebView VM sandbox checks!");
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
