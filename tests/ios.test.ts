import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import vm from "node:vm";
import { Platform, TFile } from "obsidian";
import { md5 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  DEFAULT_REDIRECT,
  formatCredentialBundle,
  parseCredentialBundle,
  prepareSignIn,
} from "../src/auth";
import { hashLocalFile } from "../src/checksum";
import { checkSyncPlan } from "../src/check-plan";
import { MOBILE_RETIME_MAX_BYTES, runSync, safeRandomId, SyncState } from "../src/sync";
import { DEFAULT_SETTINGS, GSyncSettings, GSyncSettingTab } from "../src/settings";
import { reportSections, settingsSummary } from "../src/sync-report";
import { filesAtOnce } from "../src/transfer-settings";
import type { Setting as FakeSetting } from "./obsidian";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);
const sha256Hex = (b: Uint8Array) => Array.from(sha256(b), (x) => x.toString(16).padStart(2, "0")).join("");
const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, "0")).join("");

function setIosPlatform() {
  Platform.isAndroidApp = false;
  Platform.isMobile = true;
  Platform.isMobileApp = true;
  Platform.isIosApp = true;
  Platform.isDesktop = false;
}

function makeIosSettings(overrides: Partial<GSyncSettings> = {}): GSyncSettings {
  return {
    ...DEFAULT_SETTINGS,
    uiLanguage: "zh",
    authMode: "web",
    syncDotFolders: true,
    remoteFolder: "Obsidian/box",
    maxFileSizeMB: 15,
    filesAtOnce: 0,
    excludes: "desktop.ini\nThumbs.db\n",
    propagateDeletes: true,
    maxDeletesPerSync: 50,
    driveDeleteWaitMinutes: 0,
    ...overrides,
  };
}

function createIosMockVault(
  initial: Record<string, string | Uint8Array>,
  opts: { failTrashLocalOnDot?: boolean; clockStart?: number } = {}
) {
  let clock = opts.clockStart ?? 1_700_000_000_000;
  const files = new Map<string, { bytes: Uint8Array; mtime: number; ctime: number }>();
  const dirs = new Set<string>();

  const put = (p: string, data: string | Uint8Array, mtime?: number) => {
    const bytes = typeof data === "string" ? enc(data) : new Uint8Array(data);
    clock += 1000;
    files.set(p, { bytes, mtime: mtime ?? clock, ctime: 1_690_000_000_000 });
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  };
  for (const [k, v] of Object.entries(initial)) put(k, v);

  const stat = (p: string) => {
    const f = files.get(p);
    if (f) return { type: "file" as const, mtime: f.mtime, size: f.bytes.length, ctime: f.ctime };
    if (dirs.has(p) || [...files.keys()].some((k) => k.startsWith(p + "/"))) {
      return { type: "folder" as const, mtime: clock, size: 0, ctime: clock };
    }
    return null;
  };

  const tfile = (p: string) =>
    Object.assign(Object.create(TFile.prototype) as TFile, {
      path: p,
      name: p.slice(p.lastIndexOf("/") + 1),
      stat: stat(p),
    });

  const trashedByFileManager: string[] = [];
  const adapter = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => files.has(p) || dirs.has(p) || [...files.keys()].some((k) => k.startsWith(p + "/")),
    mkdir: async (p: string) => {
      dirs.add(p);
    },
    readBinary: async (p: string) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return f.bytes.slice().buffer;
    },
    read: async (p: string) => dec((files.get(p) ?? (() => { throw new Error(`ENOENT: ${p}`); })()).bytes),
    writeBinary: async (p: string, data: ArrayBuffer, o?: { mtime?: number }) => {
      put(p, new Uint8Array(data.slice(0)), o?.mtime);
    },
    write: async (p: string, text: string) => {
      put(p, text);
    },
    copy: async (src: string, dst: string) => {
      const f = files.get(src);
      if (!f) throw new Error(`ENOENT: ${src}`);
      put(dst, f.bytes.slice(), f.mtime);
    },
    rename: async (src: string, dst: string) => {
      const f = files.get(src);
      if (!f) throw new Error(`ENOENT: ${src}`);
      put(dst, f.bytes.slice(), f.mtime);
      files.delete(src);
    },
    remove: async (p: string) => {
      files.delete(p);
    },
    trashLocal: async (p: string) => {
      if (opts.failTrashLocalOnDot && p.split("/").some((seg) => seg.startsWith("."))) {
        throw new Error("iOS CapacitorAdapter cannot trashLocal hidden path");
      }
      const f = files.get(p);
      if (f) {
        put(`.trash/${p}`, f.bytes.slice(), f.mtime);
        files.delete(p);
      }
    },
    getResourcePath: (p: string) => `capacitor://localhost/_capacitor_file_/vault/${encodeURI(p)}`,
    list: async (dir: string) => {
      const prefix = dir ? `${dir}/` : "";
      const outFiles = new Set<string>();
      const outFolders = new Set<string>();
      for (const k of files.keys()) {
        if (prefix && !k.startsWith(prefix)) continue;
        const rest = (prefix ? k.slice(prefix.length) : k).split("/");
        if (rest.length === 1) outFiles.add(k);
        else outFolders.add(prefix ? `${dir}/${rest[0]}` : rest[0]);
      }
      return { files: [...outFiles], folders: [...outFolders] };
    },
  };

  const vault = {
    configDir: ".obsidian",
    getName: () => "box",
    adapter,
    // Mirror real Obsidian iOS: getFiles() excludes dot-folders/files (like .claude/skills/)
    getFiles: () =>
      [...files.keys()]
        .filter((k) => !k.split("/").some((seg) => seg.startsWith(".")))
        .map(tfile),
    getAbstractFileByPath: (p: string) => {
      if (p.split("/").some((seg) => seg.startsWith("."))) return null;
      return files.has(p) ? tfile(p) : dirs.has(p) ? {} : null;
    },
    readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer, o?: { mtime?: number }) => adapter.writeBinary(f.path, b, o),
    createBinary: async (p: string, b: ArrayBuffer, o?: { mtime?: number }) => adapter.writeBinary(p, b, o),
    createFolder: async (p: string) => {
      dirs.add(p);
    },
  };

  const app = {
    vault,
    workspace: { iterateAllLeaves: () => undefined },
    fileManager: {
      trashFile: async (f: { path: string }) => {
        trashedByFileManager.push(f.path);
        const item = files.get(f.path);
        if (item) {
          put(`.trash/${f.path}`, item.bytes.slice(), item.mtime);
          files.delete(f.path);
        }
      },
    },
  };

  return {
    app,
    files,
    put,
    trashedByFileManager,
    text: (p: string) => (files.has(p) ? dec(files.get(p)!.bytes) : undefined),
  };
}

function createMockDrive(initial: Record<string, string | Uint8Array> = {}) {
  let seq = 0;
  let clock = 1_700_000_000_000;
  const files = new Map<
    string,
    { id: string; bytes: Uint8Array; modifiedTime: string; properties?: Record<string, string>; trashed: boolean }
  >();

  const put = (path: string, content: string | Uint8Array, modifiedTime?: string, createdTime?: string) => {
    const bytes = typeof content === "string" ? enc(content) : new Uint8Array(content);
    clock += 2000;
    const prev = files.get(path);
    const properties = createdTime ? { gsyncCreatedTime: createdTime } : prev?.properties;
    files.set(path, {
      id: prev?.id ?? `id-${++seq}`,
      bytes,
      modifiedTime: modifiedTime ?? new Date(clock).toISOString(),
      ...(properties ? { properties } : {}),
      trashed: false,
    });
  };
  for (const [k, v] of Object.entries(initial)) put(k, v);

  const meta = (path: string) => {
    const f = files.get(path)!;
    return {
      id: f.id,
      name: path.split("/").pop()!,
      mimeType: "application/octet-stream",
      md5Checksum: md5Hex(f.bytes),
      sha256Checksum: sha256Hex(f.bytes),
      modifiedTime: f.modifiedTime,
      ...(f.properties ? { properties: { ...f.properties } } : {}),
      size: String(f.bytes.length),
    };
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id);

  const drive = {
    resetCache: () => undefined,
    ensureFolderPath: async (p: string) => p,
    createFolder: async (name: string, parent: string) => `${parent}/${name}`,
    folderAccess: async () => ({ canEdit: true, inSharedDrive: false, canShare: true }),
    changesUsable: async () => ({ usable: true }),
    startPageToken: async () => "1",
    listChanges: async () => ({ changes: [], newStartPageToken: "1" }),
    listTree: async (root: string, opts: { skip?: (p: string, isFolder: boolean) => boolean; includeHidden?: boolean } = {}) => {
      const out = new Map<string, ReturnType<typeof meta>>();
      const folders = new Map<string, string>([["", root]]);
      for (const [path, f] of files) {
        if (f.trashed || !path.startsWith(root + "/")) continue;
        const rel = path.slice(root.length + 1);
        const parts = rel.split("/");
        if (!opts.includeHidden && parts.some((s) => s.startsWith("."))) continue;
        if (parts.some((_, i) => opts.skip?.(parts.slice(0, i + 1).join("/"), i < parts.length - 1))) continue;
        out.set(rel, meta(path));
        for (let i = 1; i < parts.length; i++) folders.set(parts.slice(0, i).join("/"), `${root}/${parts.slice(0, i).join("/")}`);
      }
      return { files: out, folders, warnings: [] };
    },
    download: async (id: string) => byId(id)![1].bytes.slice().buffer,
    getFile: async (id: string) => meta(byId(id)![0]),
    fileStatus: async (id: string) => {
      const hit = byId(id);
      if (!hit || hit[1].trashed) return { exists: !!hit, trashed: true, parents: [] as string[] };
      return { exists: true, trashed: false, parents: [hit[0].slice(0, hit[0].lastIndexOf("/"))] };
    },
    createFile: async (name: string, parent: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) => {
      const path = `${parent}/${name}`;
      put(path, new Uint8Array(data.slice(0)), modifiedTime, createdTime);
      return meta(path);
    },
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) => {
      const [path] = byId(id)!;
      put(path, new Uint8Array(data.slice(0)), modifiedTime, createdTime);
      return meta(path);
    },
    setCreatedTime: async (id: string, createdTime: string, modifiedTime?: string) => {
      const [path, f] = byId(id)!;
      f.properties = { ...(f.properties ?? {}), gsyncCreatedTime: createdTime };
      if (modifiedTime) f.modifiedTime = modifiedTime;
      return meta(path);
    },
    trash: async (id: string) => {
      const hit = byId(id);
      if (hit) hit[1].trashed = true;
    },
  };

  return {
    drive,
    files,
    put,
    trashByPath: (p: string) => {
      const f = files.get(p);
      if (f) f.trashed = true;
    },
    text: (p: string) => {
      const f = files.get(p);
      return f && !f.trashed ? dec(f.bytes) : undefined;
    },
  };
}

test("iOS static safety: manifest, zero literal require('http'), and valid mobile CSS", async () => {
  const manifest = JSON.parse(await readFile(resolve("manifest.json"), "utf8")) as {
    id: string;
    isDesktopOnly: boolean;
    minAppVersion: string;
  };
  assert.equal(manifest.id, "gsync");
  assert.equal(manifest.isDesktopOnly, false);
  assert.match(manifest.minAppVersion, /^\d+\.\d+\.\d+$/);

  const loopbackSrc = await readFile(resolve("src/desktop-loopback-auth.ts"), "utf8");
  const loopbackNoComments = loopbackSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(loopbackNoComments, /\brequire\s*\(\s*["'](?:node:)?http["']\s*\)/, "must not contain literal require('http')");

  const css = await readFile(resolve("styles.css"), "utf8");
  assert.match(css, /\.is-mobile\s+\.gsync-modal-actions/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)/);
  assert.doesNotMatch(css, /,\s*@media/, "CSS selector list must never join directly with @media");
  const openBraces = (css.match(/\{/g) ?? []).length;
  const closeBraces = (css.match(/\}/g) ?? []).length;
  assert.equal(openBraces, closeBraces, "styles.css braces must be balanced");
});

test("iOS docs/callback.html: decodes Chinese vault name, scrubs URL code, and builds obsidian://gsync-auth deep link", async () => {
  const html = await readFile(resolve("docs/callback.html"), "utf8");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "docs/callback.html must contain inline redirect script");
  const scriptCode = scriptMatch[1];

  const prepared = await prepareSignIn("cid-ios", DEFAULT_REDIRECT, "我的小说库 box");
  const authUrl = new URL(prepared.url);
  const state = authUrl.searchParams.get("state")!;
  assert.equal(DEFAULT_REDIRECT, "https://calbankrupt.github.io/obsidian-gdrive-sync/callback.html");

  const runCallback = (search: string) => {
    const els: Record<string, { textContent: string; href: string; classes: Set<string>; classList: { add: (c: string) => void } }> = {};
    for (const id of ["title", "msg", "open"]) {
      const classes = new Set<string>();
      els[id] = { textContent: "", href: "", classes, classList: { add: (c) => classes.add(c) } };
    }
    let replacedPath: string | null = null;
    const timers: (() => void)[] = [];
    const loc = { search, pathname: "/obsidian-gdrive-sync/callback.html", href: "" };
    const ctx = vm.createContext({
      URLSearchParams,
      TextDecoder,
      Uint8Array,
      atob,
      encodeURIComponent,
      window: { location: loc },
      document: { getElementById: (id: string) => els[id] },
      history: { replaceState: (_s: unknown, _t: string, path: string) => { replacedPath = path; } },
      setTimeout: (fn: () => void) => { timers.push(fn); },
    });
    vm.runInContext(scriptCode, ctx);
    return { els, loc, replacedPath, flushTimers: () => timers.forEach((f) => f()) };
  };

  // 1) 正常回调：解码中文库名 + 清理地址栏 + 生成 obsidian://gsync-auth
  const okRun = runCallback(`?code=auth-code-123&state=${encodeURIComponent(state)}`);
  assert.equal(okRun.replacedPath, "/obsidian-gdrive-sync/callback.html");
  assert.match(okRun.els.open.href, /^obsidian:\/\/gsync-auth\?/);
  const deepUrl = new URL(okRun.els.open.href);
  assert.equal(deepUrl.searchParams.get("vault"), "我的小说库 box");
  assert.equal(deepUrl.searchParams.get("code"), "auth-code-123");
  assert.equal(deepUrl.searchParams.get("state"), state);
  okRun.flushTimers();
  assert.equal(okRun.loc.href, okRun.els.open.href);

  // 2) 取消授权 error=access_denied
  const errRun = runCallback(`?error=access_denied&state=${encodeURIComponent(state)}`);
  assert.match(errRun.els.title.textContent, /取消|失败/);
  assert.match(errRun.els.msg.textContent, /access_denied/);

  // 3) 无参数直接打开回调页
  const emptyRun = runCallback("");
  assert.ok(emptyRun.els.open.classes.has("hidden"));
});

test("iOS cross-device credential bundle export & import (direct bundle + raw data.json + error validation)", () => {
  const json = formatCredentialBundle({
    clientId: " 123.apps.googleusercontent.com ",
    clientSecret: " GOCSPX-secret ",
    refreshToken: " 1//0g-refresh-token ",
    remoteFolder: " Obsidian/box ",
  });
  const parsed = parseCredentialBundle(json);
  assert.deepEqual(parsed, {
    clientId: "123.apps.googleusercontent.com",
    clientSecret: "GOCSPX-secret",
    refreshToken: "1//0g-refresh-token",
    remoteFolder: "Obsidian/box",
  });

  // 兼容直接粘贴桌面端整份 data.json
  const fromDataJson = parseCredentialBundle(
    JSON.stringify({
      settings: {
        clientId: "cid-from-data",
        clientSecret: "csec-from-data",
        refreshToken: "rt-from-data",
        remoteFolder: "Obsidian/novel",
      },
      state: { "a.md": { remoteId: "x" } },
    })
  );
  assert.equal(fromDataJson.clientId, "cid-from-data");
  assert.equal(fromDataJson.remoteFolder, "Obsidian/novel");

  assert.throws(() => parseCredentialBundle("{bad json"), /有效的 JSON/);
  assert.throws(() => parseCredentialBundle(JSON.stringify({ clientId: "only-id" })), /缺少必要字段/);
});

test("iOS WKWebView hashLocalFile: handles missing Response.body and capacitor:// dot-path fetch rejection with integrity check", async () => {
  setIosPlatform();
  const content = enc("iOS 技能内容 V4_Workflow_Guardrails\n支持断点续传");
  const expectedHash = sha256Hex(content);
  const v = createIosMockVault({ ".claude/skills/V4_Workflow_Guardrails/SKILL.md": content });
  const origFetch = globalThis.fetch;

  try {
    // 场景 A：WebKit 返回 ok=true 但 body=null 的 Response
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => content.slice().buffer,
      }) as unknown as Response) as typeof fetch;
    const h1 = await hashLocalFile(v.app.vault.adapter as never, ".claude/skills/V4_Workflow_Guardrails/SKILL.md");
    assert.equal(h1, expectedHash);

    // 场景 B：iOS WKWebView 对 capacitor:// 隐藏目录路径 fetch 抛 TypeError，自动降级 adapter.readBinary
    globalThis.fetch = (async () => {
      throw new TypeError("Load failed");
    }) as typeof fetch;
    const h2 = await hashLocalFile(v.app.vault.adapter as never, ".claude/skills/V4_Workflow_Guardrails/SKILL.md");
    assert.equal(h2, expectedHash);

    // 场景 C：降级读取期间文件被外部修改，必须被 stat 完整性检查拦截，绝不返回脏哈希
    const origReadBinary = v.app.vault.adapter.readBinary;
    v.app.vault.adapter.readBinary = async (p: string) => {
      const buf = await origReadBinary(p);
      v.put(p, enc("被并发篡改的新内容-长度一致与否都改变mtime"));
      return buf;
    };
    await assert.rejects(
      () => hashLocalFile(v.app.vault.adapter as never, ".claude/skills/V4_Workflow_Guardrails/SKILL.md"),
      /Local file changed during sync/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("iOS full sync: dot-folders, trashLocal failure fallback, no randomUUID/structuredClone, and 4 MiB mobile retime cap", async () => {
  setIosPlatform();
  assert.equal(filesAtOnce(0, true), 2, "iOS Auto concurrency must stay at 2 to prevent OOM");

  const origRandomUUID = crypto.randomUUID;
  const origStructuredClone = (globalThis as { structuredClone?: unknown }).structuredClone;
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
  (globalThis as { structuredClone?: unknown }).structuredClone = undefined;

  try {
    // safeRandomId 必须在缺失 crypto.randomUUID 的旧版 iOS WebKit 上仍返回标准 UUID v4
    assert.match(safeRandomId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const v = createIosMockVault(
      {
        "小说正文/第一章.md": "手机端正文 v1",
        ".claude/skills/V4_Workflow_Guardrails/SKILL.md": "技能 v1",
      },
      { failTrashLocalOnDot: true }
    );
    const d = createMockDrive({});
    const settings = makeIosSettings();
    const state: SyncState = {};
    const hooks = { checkpoint: async () => undefined, progress: () => undefined };

    // 1) 无 structuredClone 下的只读 checkSyncPlan + 首传同步
    let storedCache: unknown = null;
    const cacheStore = {
      load: async () => storedCache as never,
      save: async (_k: string, c: unknown) => {
        storedCache = c;
      },
    };
    const plan = await checkSyncPlan(v.app as never, d.drive as never, settings, state, undefined, { remoteCache: cacheStore });
    assert.equal(plan.ok, true);
    assert.equal(plan.state, "ahead");
    assert.deepEqual(plan.items.map((i) => i.path), [".claude/skills/V4_Workflow_Guardrails/SKILL.md", "小说正文/第一章.md"]);

    const r1 = await runSync(v.app as never, d.drive as never, settings, state, hooks);
    assert.deepEqual(r1.errors, []);
    assert.equal(r1.uploaded, 2);
    assert.equal(d.text("Obsidian/box/.claude/skills/V4_Workflow_Guardrails/SKILL.md"), "技能 v1");

    // 2) 云端删除隐藏技能文件，iOS 的 adapter.trashLocal 抛错 -> 必须自动降级移入 .trash/ 而非丢失或报错
    d.trashByPath("Obsidian/box/.claude/skills/V4_Workflow_Guardrails/SKILL.md");
    const r2 = await runSync(v.app as never, d.drive as never, settings, state, hooks);
    assert.deepEqual(r2.errors, []);
    assert.equal(r2.deletedLocal, 1);
    assert.equal(v.text(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), undefined);
    assert.equal(v.text(".trash/.claude/skills/V4_Workflow_Guardrails/SKILL.md"), "技能 v1");

    // 3) 移动端大文件（5 MiB > MOBILE_RETIME_MAX_BYTES = 4 MiB）仅云端修改时间变化时，iOS 不得读入内存重写
    const fiveMiB = new Uint8Array(MOBILE_RETIME_MAX_BYTES + 1024 * 1024);
    fiveMiB.fill(0x41);
    v.put("assets/map.bin", fiveMiB);
    const r3 = await runSync(v.app as never, d.drive as never, settings, state, hooks);
    assert.deepEqual(r3.errors, []);
    assert.equal(r3.uploaded, 1);
    const beforeMtime = v.files.get("assets/map.bin")!.mtime;
    // 云端仅更新 modifiedTime（内容字节不变）
    const remoteBig = d.files.get("Obsidian/box/assets/map.bin")!;
    remoteBig.modifiedTime = new Date(beforeMtime + 60_000).toISOString();
    const r4 = await runSync(v.app as never, d.drive as never, settings, state, hooks);
    assert.deepEqual(r4.errors, []);
    assert.equal(r4.retimed, 0, "5 MiB file exceeds 4 MiB iOS retime cap and must not be rewritten");
    assert.equal(v.files.get("assets/map.bin")!.mtime, beforeMtime);
    assert.equal(state["assets/map.bin"].remoteTime, remoteBig.modifiedTime);
  } finally {
    Object.defineProperty(crypto, "randomUUID", { value: origRandomUUID, configurable: true });
    (globalThis as { structuredClone?: unknown }).structuredClone = origStructuredClone;
  }
});

test("iOS settings tab & localized Chinese sync report: mobile auth forced to web, preset button works, Chinese report sections", async () => {
  setIosPlatform();
  (globalThis as { createFragment?: unknown }).createFragment = () => ({ childNodes: [], appendText() {}, createEl: () => ({}) });

  const settings = makeIosSettings({ authMode: "loopback", maxFileSizeMB: 100, filesAtOnce: 4, readChangesOnly: false });
  let prepareCalled = 0;
  let importedRaw = "";
  let savedCount = 0;
  const plugin = {
    settings,
    access: new Map(),
    prepareSignInLink: async () => {
      prepareCalled++;
    },
    startSignIn: () => undefined,
    importCredentialBundle: async (raw: string) => {
      importedRaw = raw;
    },
    teamsOffer: () => "none",
    isTeams: () => false,
    saveAll: async () => {
      savedCount++;
    },
    sync: async () => undefined,
  };

  const tab = new GSyncSettingTab({} as never, plugin as never);
  tab.display();
  const rows = (tab.containerEl as unknown as { rows: FakeSetting[] }).rows;
  assert.ok(prepareCalled >= 1, "iOS must eagerly prepare PKCE Web sign-in link even when data.json had authMode='loopback'");
  assert.equal(rows.find((r) => r.name === "OAuth 授权模式"), undefined, "desktop loopback selector must be hidden on mobile");
  assert.ok(rows.find((r) => r.name === "当前设备授权模式"));
  assert.ok(rows.find((r) => r.name === "一键导入跨设备凭据 JSON（推荐 iOS / 新设备）"));

  // 点击「套用移动端推荐参数」
  const presetRow = rows.find((r) => r.name === "📱 iOS / 移动端省内存一键优化");
  assert.ok(presetRow);
  await presetRow.buttons[0].click();
  assert.equal(settings.maxFileSizeMB, 15);
  assert.equal(settings.filesAtOnce, 2);
  assert.equal(settings.readChangesOnly, true);
  assert.ok(savedCount >= 1);
  assert.equal(importedRaw, "");

  // 简体中文同步报告与配置汇总校验
  const zhSummary = settingsSummary(
    {
      uploaded: 1,
      downloaded: 2,
      deleted: 0,
      errors: [],
      skipped: [".obsidian/plugins/huge/main.js"],
      items: [
        { path: ".obsidian/app.json", outcome: "downloaded" },
        { path: ".obsidian/plugins/huge/main.js", outcome: "skipped", reason: "超过大小上限" },
      ],
      checked: 5,
      needsRestart: true,
    },
    "zh"
  );
  assert.match(zhSummary, /GDrive 同步：配置与插件同步完成/);
  assert.match(zhSummary, /已检查 5 项/);
  const zhSections = reportSections(
    {
      finishedAt: new Date(0),
      notes: { skipped: ["huge.zip"], errors: ["bad.md: network"] },
      settings: {
        uploaded: 1,
        downloaded: 0,
        deleted: 0,
        errors: [],
        skipped: [],
        items: [{ path: ".obsidian/hotkeys.json", outcome: "uploaded" }],
        checked: 1,
        needsRestart: false,
      },
    },
    "zh"
  );
  assert.deepEqual(
    zhSections.map((s) => s.title),
    ["配置与插件：已同步变更", "笔记与文件：同步失败", "笔记与文件：超出大小上限已跳过"]
  );
  assert.equal(zhSections[0].lines[0], "已上传：.obsidian/hotkeys.json");
});
