import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { App, Platform, TFile } from "obsidian";
import { DriveClient, FOLDER_MIME, RemoteFile, RemoteTree } from "../src/drive";
import { applyChanges, CacheStore, DriveChange, listRemote, RemoteCache } from "../src/remote-cache";
import { collectLocalFiles, runSync, SyncState } from "../src/sync";
import { DEFAULT_SETTINGS, GSyncSettings } from "../src/settings";
import { dedupeDriveFolder, syncSingleFile } from "../src/fast-actions";
import { formatHelpText, parseCliArgs } from "../src/cli";

(Platform as { isAndroidApp: boolean; isMobile: boolean }).isAndroidApp = false;
(Platform as { isAndroidApp: boolean; isMobile: boolean }).isMobile = false;

const enc = (s: string) => new TextEncoder().encode(s).buffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);
const md5Hex = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function makeMemoryStore() {
  const saved = new Map<string, RemoteCache | null>();
  const store: CacheStore = {
    load: async (k) => (saved.get(k) ? JSON.parse(JSON.stringify(saved.get(k))) : null),
    save: async (k, c) => {
      saved.set(k, c ? JSON.parse(JSON.stringify(c)) : null);
    },
  };
  return { store, saved };
}

function makeMockVault(initial: Record<string, { text: string; mtime?: number; ctime?: number }>) {
  let clock = 1_700_000_000_000;
  const files = new Map<string, { bytes: Uint8Array; mtime: number; ctime: number }>();
  const dirs = new Set<string>();
  let statCalls = 0;

  const put = (path: string, text: string, mtime?: number, ctime?: number) => {
    clock += 1000;
    const bytes = new Uint8Array(enc(text));
    files.set(path, { bytes, mtime: mtime ?? clock, ctime: ctime ?? 1_690_000_000_000 });
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  };
  for (const [p, v] of Object.entries(initial)) put(p, v.text, v.mtime, v.ctime);

  const makeTFile = (p: string): TFile => {
    const f = files.get(p)!;
    const tf = Object.create(TFile.prototype) as TFile;
    Object.assign(tf, {
      path: p,
      name: p.slice(p.lastIndexOf("/") + 1),
      stat: { mtime: f.mtime, size: f.bytes.length, ctime: f.ctime },
    });
    return tf;
  };

  const adapter = {
    stat: async (p: string) => {
      statCalls++;
      const f = files.get(p);
      if (f) return { type: "file" as const, mtime: f.mtime, size: f.bytes.length, ctime: f.ctime };
      if (dirs.has(p)) return { type: "folder" as const, mtime: clock, size: 0, ctime: clock };
      return null;
    },
    exists: async (p: string) => files.has(p) || dirs.has(p),
    mkdir: async (p: string) => {
      dirs.add(p);
    },
    readBinary: async (p: string) => {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return f.bytes.slice().buffer;
    },
    writeBinary: async (p: string, data: ArrayBuffer, o?: { mtime?: number; ctime?: number }) => {
      clock += 1000;
      const bytes = new Uint8Array(data.slice(0));
      files.set(p, { bytes, mtime: o?.mtime ?? clock, ctime: o?.ctime ?? 1_690_000_000_000 });
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    },
    list: async (dir: string) => {
      const prefix = dir ? `${dir}/` : "";
      const outF = new Set<string>();
      const outD = new Set<string>();
      for (const k of files.keys()) {
        if (prefix && !k.startsWith(prefix)) continue;
        const rest = (prefix ? k.slice(prefix.length) : k).split("/");
        if (rest.length === 1) outF.add(k);
        else outD.add(prefix ? `${dir}/${rest[0]}` : rest[0]);
      }
      return { files: [...outF], folders: [...outD] };
    },
  };

  const app = {
    vault: {
      configDir: ".obsidian",
      getName: () => "box",
      adapter,
      getFiles: () => [...files.keys()].filter((k) => !k.split("/").some((s) => s.startsWith("."))).map(makeTFile),
      getAbstractFileByPath: (p: string) =>
        !p.split("/").some((s) => s.startsWith(".")) && files.has(p) ? makeTFile(p) : null,
      readBinary: async (f: TFile) => adapter.readBinary(f.path),
      modifyBinary: async (f: TFile, d: ArrayBuffer, o?: { mtime?: number; ctime?: number }) => adapter.writeBinary(f.path, d, o),
      createBinary: async (p: string, d: ArrayBuffer, o?: { mtime?: number; ctime?: number }) => adapter.writeBinary(p, d, o),
      createFolder: async (p: string) => {
        dirs.add(p);
      },
    },
    workspace: { iterateAllLeaves: () => {} },
    fileManager: {
      trashFile: async (f: TFile) => {
        files.delete(f.path);
      },
    },
  } as unknown as App;

  return {
    app,
    files,
    put,
    getStatCalls: () => statCalls,
    resetStatCalls: () => {
      statCalls = 0;
    },
  };
}

// 1) Incremental Changes API stays active even when Drive has pre-existing duplicates & duplicate folders
test("remote-cache stays active with pre-existing duplicates and extraFolders across incremental syncs", async () => {
  const f1: RemoteFile = { id: "f1", name: "角色.md", mimeType: "text/markdown", modifiedTime: "2026-01-01T00:00:00.000Z", md5Checksum: md5Hex("v1"), size: "2" };
  const f2: RemoteFile = { id: "f2", name: "角色.md", mimeType: "text/markdown", modifiedTime: "2026-01-01T00:00:00.000Z", md5Checksum: md5Hex("v1"), size: "2" };

  let listTreeCalls = 0;
  let nextChanges: DriveChange[] = [];
  let tokenSeq = 1;
  const fakeDrive = {
    listTree: async (): Promise<RemoteTree> => {
      listTreeCalls++;
      return {
        files: new Map([["设定/角色.md", f1]]),
        folders: new Map([["", "root"], ["设定", "dir1"]]),
        warnings: ["Two Drive folders have the same path; GSync reads both: 设定"],
        duplicates: new Map([["设定/角色.md", [f2]]]),
        extraFolders: new Map([["dir2", "设定"]]),
      };
    },
    changesUsable: async () => ({ usable: true }),
    startPageToken: async () => `tok-${tokenSeq++}`,
    listChanges: async () => ({ changes: nextChanges, newStartPageToken: `tok-${tokenSeq++}` }),
  };

  const { store, saved } = makeMemoryStore();
  const base = { skip: () => false, key: "main", filterKey: "fk", store };

  // First listing is full and MUST commit cache INCLUDING duplicates + extraFolders
  const first = await listRemote(fakeDrive, "root", base);
  assert.equal(first.incremental, false);
  assert.equal(listTreeCalls, 1);
  await first.commit(first.tree.folders);
  const committed = saved.get("main");
  assert.ok(committed, "cache must be committed even when pre-existing duplicates exist");
  assert.equal(committed.duplicates?.["设定/角色.md"]?.length, 1);
  assert.equal(committed.extraFolders?.["dir2"], "设定");

  // Second listing reads ONLY incremental changes: updates tracked duplicate f2 AND adds file in secondary folder dir2!
  nextChanges = [
    { fileId: "f2", file: { ...f2, md5Checksum: md5Hex("v2"), parents: ["dir2"] } },
    { fileId: "f-new", file: { id: "f-new", name: "新增.md", mimeType: "text/markdown", modifiedTime: "2026-01-02T00:00:00.000Z", md5Checksum: md5Hex("new"), parents: ["dir2"] } },
  ];
  const second = await listRemote(fakeDrive, "root", base);
  assert.equal(second.incremental, true, "second sync MUST stay incremental with duplicates present");
  assert.equal(listTreeCalls, 1, "zero extra listTree calls on incremental sync");
  assert.equal(second.tree.duplicates?.get("设定/角色.md")?.[0].md5Checksum, md5Hex("v2"));
  assert.equal(second.tree.files.get("设定/新增.md")?.id, "f-new");
  await second.commit(second.tree.folders);

  // Third listing: trashing primary f1 promotes tracked duplicate f2 cleanly!
  nextChanges = [{ fileId: "f1", file: { ...f1, trashed: true, parents: ["dir1"] } }];
  const third = await listRemote(fakeDrive, "root", base);
  assert.equal(third.incremental, true);
  assert.equal(third.tree.files.get("设定/角色.md")?.id, "f2", "trashing primary promotes tracked duplicate");
  assert.equal(third.tree.duplicates?.size ?? 0, 0);

  // Brand-new unexpected collision still triggers safe full listing
  const cacheCopy = JSON.parse(JSON.stringify(saved.get("main"))) as RemoteCache;
  const why = applyChanges(
    cacheCopy,
    [{ fileId: "f3-unexpected", file: { id: "f3-unexpected", name: "角色.md", mimeType: "text/markdown", modifiedTime: "t", parents: ["dir1"] } }],
    () => false
  );
  assert.match(why ?? "", /two Drive files have the same path: 设定\/角色\.md/);
});

// 2) DriveClient.listTree honors concurrency option (> 4 when requested, <= 4 by default)
test("DriveClient.listTree scales concurrency when requested while keeping default <= 4", async () => {
  const measurePeak = async (concurrency?: number): Promise<number> => {
    const client = new DriveClient(async () => "tok");
    let active = 0;
    let peak = 0;
    client.listChildren = async (folderId: string): Promise<RemoteFile[]> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 25));
      active--;
      if (folderId === "root") {
        return Array.from({ length: 12 }, (_, i) => ({
          id: `sub-${i}`,
          name: `dir-${i}`,
          mimeType: FOLDER_MIME,
          modifiedTime: "2026-01-01T00:00:00.000Z",
        }));
      }
      return [];
    };
    const tree = await client.listTree("root", concurrency !== undefined ? { concurrency } : {});
    assert.equal(tree.folders.size, 13);
    return peak;
  };

  const defaultPeak = await measurePeak();
  const fastPeak = await measurePeak(10);
  assert.ok(defaultPeak <= 4, `default concurrency must stay <= 4, got ${defaultPeak}`);
  assert.ok(fastPeak >= 8 && fastPeak <= 10, `desktop concurrency=10 must exceed 4, got ${fastPeak}`);
});

// 3) Concurrent local dot-folder scanner discovers nested .claude skills while isolating .obsidian/.git/.trash
test("collectLocalFiles scans deep hidden dot-folders concurrently and isolates system dirs", async () => {
  const v = makeMockVault({
    "小说正文/第一章.md": { text: "正文" },
    ".claude/skills/v4/SKILL.md": { text: "skill-1" },
    "设定/.claude/skills/sub/SKILL.md": { text: "skill-2" },
    ".obsidian/plugins/gsync/data.json": { text: "secret" },
    ".git/HEAD": { text: "ref" },
    ".trash/old.md": { text: "trashed" },
  });
  const collected = await collectLocalFiles(v.app.vault, () => true, [], ".obsidian", true, "");
  assert.deepEqual([...collected.keys()].sort(), [
    ".claude/skills/v4/SKILL.md",
    "小说正文/第一章.md",
    "设定/.claude/skills/sub/SKILL.md",
  ]);
});

// 4) Zero-Await Fast Path skips unchanged files with zero per-file adapter.stat calls
test("runSync Zero-Await Fast Path skips 200 unchanged files without per-file stat and syncs only the 1 edited file", async () => {
  const initial: Record<string, { text: string; mtime: number; ctime: number }> = {};
  const remoteFiles = new Map<string, RemoteFile>();
  const state: SyncState = {};
  const baseTime = 1_700_000_000_000;
  const baseIso = new Date(baseTime).toISOString();
  const baseCtimeIso = new Date(1_690_000_000_000).toISOString();

  for (let i = 0; i < 200; i++) {
    const p = `notes/n-${i}.md`;
    const body = `unchanged-${i}`;
    initial[p] = { text: body, mtime: baseTime, ctime: 1_690_000_000_000 };
    const rf: RemoteFile = {
      id: `rf-${i}`,
      name: `n-${i}.md`,
      mimeType: "text/markdown",
      modifiedTime: baseIso,
      md5Checksum: md5Hex(body),
      size: String(Buffer.byteLength(body)),
      properties: { gsyncCreatedTime: baseCtimeIso },
    };
    remoteFiles.set(p, rf);
    state[p] = {
      remoteId: rf.id,
      remoteRev: rf.md5Checksum!,
      localMtime: baseTime,
      localSize: Buffer.byteLength(body),
      remoteTime: baseIso,
      remoteCtime: baseCtimeIso,
    };
  }
  // Modify exactly ONE file locally
  initial["notes/n-42.md"] = { text: "edited-42", mtime: baseTime + 5000, ctime: 1_690_000_000_000 };

  const v = makeMockVault(initial);
  const updatedIds: string[] = [];
  const fakeDrive = {
    ensureFolderPath: async () => "root",
    listTree: async (): Promise<RemoteTree> => ({
      files: remoteFiles,
      folders: new Map([["", "root"], ["notes", "dir-notes"]]),
      warnings: [],
    }),
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string) => {
      updatedIds.push(id);
      const txt = dec(data);
      return {
        id,
        name: "n-42.md",
        mimeType: "text/markdown",
        modifiedTime: modifiedTime ?? new Date().toISOString(),
        md5Checksum: md5Hex(txt),
        size: String(data.byteLength),
        properties: { gsyncCreatedTime: baseCtimeIso },
      };
    },
  } as unknown as DriveClient;

  const settings: GSyncSettings = { ...DEFAULT_SETTINGS, remoteFolder: "Obsidian/box", syncDotFolders: false };
  v.resetStatCalls();
  const res = await runSync(v.app, fakeDrive, settings, state, {
    checkpoint: async () => {},
    progress: () => {},
  });

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.uploaded, 1);
  assert.deepEqual(updatedIds, ["rf-42"]);
  // Only the 1 modified file should touch adapter.stat (not the 199 unchanged files!)
  assert.ok(v.getStatCalls() <= 6, `expected <= 6 stat calls for 1 changed file out of 200, got ${v.getStatCalls()}`);
});

// 5) ensureRemoteParent prefers ensureChildFolder over blind createFolder
test("runSync ensureRemoteParent reuses existing Drive folder via ensureChildFolder instead of duplicating", async () => {
  const v = makeMockVault({ "新目录/草稿.md": { text: "hello" } });
  let ensureChildCalls = 0;
  let createFolderCalls = 0;
  let createdParentId = "";

  const fakeDrive = {
    ensureFolderPath: async () => "root",
    listTree: async (): Promise<RemoteTree> => ({
      files: new Map(),
      folders: new Map([["", "root"]]),
      warnings: [],
    }),
    ensureChildFolder: async (parentId: string, name: string) => {
      ensureChildCalls++;
      assert.equal(parentId, "root");
      assert.equal(name, "新目录");
      return "existing-folder-id";
    },
    createFolder: async () => {
      createFolderCalls++;
      return "bad-dup-folder";
    },
    createFile: async (name: string, parentId: string, data: ArrayBuffer, modifiedTime?: string) => {
      createdParentId = parentId;
      return {
        id: "new-f1",
        name,
        mimeType: "text/markdown",
        modifiedTime: modifiedTime ?? new Date().toISOString(),
        md5Checksum: md5Hex(dec(data)),
        size: String(data.byteLength),
      };
    },
  } as unknown as DriveClient;

  const state: SyncState = {};
  const res = await runSync(v.app, fakeDrive, { ...DEFAULT_SETTINGS, remoteFolder: "Obsidian/box", syncDotFolders: false }, state, {
    checkpoint: async () => {},
    progress: () => {},
  });
  assert.equal(res.errors.length, 0);
  assert.equal(res.uploaded, 1);
  assert.equal(ensureChildCalls, 1);
  assert.equal(createFolderCalls, 0);
  assert.equal(createdParentId, "existing-folder-id");
});

// 6) syncSingleFile: up-to-date, upload, download, conflict preservation, and tracked-duplicate cache safety
test("syncSingleFile handles up-to-date, upload, download, conflict copy, and duplicate-safe cache updates", async () => {
  const v = makeMockVault({
    "小说正文/第10章.md": { text: "初始正文" },
  });
  const initStat = (await v.app.vault.adapter.stat("小说正文/第10章.md"))!;
  const remoteStore = new Map<string, { meta: RemoteFile; bytes: ArrayBuffer }>([
    [
      "f-dup",
      {
        meta: {
          id: "f-dup",
          name: "第10章.md",
          mimeType: "text/markdown",
          modifiedTime: new Date(initStat.mtime).toISOString(),
          md5Checksum: md5Hex("初始正文"),
          sha256Checksum: sha256Hex("初始正文"),
          size: String(initStat.size),
        },
        bytes: enc("初始正文"),
      },
    ],
  ]);

  let seq = 1;
  const fakeDrive = {
    ensureFolderPath: async () => "root",
    ensureChildFolder: async () => "dir-novel",
    listChildren: async () => [],
    fileStatus: async (id: string) => ({ exists: remoteStore.has(id), trashed: false, parents: ["dir-novel"] }),
    getFile: async (id: string) => remoteStore.get(id)!.meta,
    download: async (id: string) => remoteStore.get(id)!.bytes.slice(0),
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string) => {
      const txt = dec(data);
      const next: RemoteFile = {
        id,
        name: remoteStore.get(id)!.meta.name,
        mimeType: "text/markdown",
        modifiedTime: modifiedTime ?? new Date().toISOString(),
        md5Checksum: md5Hex(txt),
        sha256Checksum: sha256Hex(txt),
        size: String(data.byteLength),
      };
      remoteStore.set(id, { meta: next, bytes: data.slice(0) });
      return next;
    },
    createFile: async (name: string, _parentId: string, data: ArrayBuffer, modifiedTime?: string) => {
      const id = `created-${seq++}`;
      const txt = dec(data);
      const meta: RemoteFile = {
        id,
        name,
        mimeType: "text/markdown",
        modifiedTime: modifiedTime ?? new Date().toISOString(),
        md5Checksum: md5Hex(txt),
        sha256Checksum: sha256Hex(txt),
        size: String(data.byteLength),
      };
      remoteStore.set(id, { meta, bytes: data.slice(0) });
      return meta;
    },
  } as unknown as DriveClient;

  const state: SyncState = {
    "小说正文/第10章.md": {
      remoteId: "f-dup",
      remoteRev: md5Hex("初始正文"),
      localMtime: initStat.mtime,
      localSize: initStat.size,
      remoteTime: new Date(initStat.mtime).toISOString(),
    },
  };
  const { store, saved } = makeMemoryStore();
  // Pre-seed cache where primary is f-primary and tracked duplicate is f-dup!
  await store.save("main", {
    version: 1,
    rootId: "root",
    filterKey: "fk",
    token: "tok-1",
    fullAt: Date.now(),
    files: {
      "小说正文/第10章.md": { id: "f-primary", name: "第10章.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: md5Hex("初始正文") },
    },
    duplicates: {
      "小说正文/第10章.md": [remoteStore.get("f-dup")!.meta],
    },
    folders: { "": "root", 小说正文: "dir-novel" },
  });

  const settings: GSyncSettings = { ...DEFAULT_SETTINGS, remoteFolder: "Obsidian/box", syncDotFolders: true };

  // a) Up-to-date
  const r0 = await syncSingleFile(v.app, fakeDrive, settings, state, "小说正文/第10章.md", { remoteCache: store });
  assert.equal(r0.action, "up-to-date");

  // b) Local edit -> uploaded AND updates duplicates["小说正文/第10章.md"] without clobbering primary f-primary
  v.put("小说正文/第10章.md", "本机修订版本");
  const r1 = await syncSingleFile(v.app, fakeDrive, settings, state, "小说正文/第10章.md", { remoteCache: store });
  assert.equal(r1.action, "uploaded");
  assert.equal(dec(remoteStore.get("f-dup")!.bytes), "本机修订版本");
  const afterUploadCache = saved.get("main")!;
  assert.equal(afterUploadCache.files["小说正文/第10章.md"].id, "f-primary", "primary cache entry must not be overwritten by duplicate id");
  assert.equal(afterUploadCache.duplicates?.["小说正文/第10章.md"]?.[0].md5Checksum, md5Hex("本机修订版本"));

  // c) Remote edit -> downloaded
  await fakeDrive.updateFile("f-dup", enc("手机端新修订"), new Date(Date.now() + 2000).toISOString());
  const r2 = await syncSingleFile(v.app, fakeDrive, settings, state, "小说正文/第10章.md", { remoteCache: store });
  assert.equal(r2.action, "downloaded");
  assert.equal(dec(await v.app.vault.adapter.readBinary("小说正文/第10章.md")), "手机端新修订");

  // d) Both sides edited -> conflict copy preserved beside original
  v.put("小说正文/第10章.md", "桌面端冲突版本");
  await fakeDrive.updateFile("f-dup", enc("云端冲突版本"), new Date(Date.now() + 4000).toISOString());
  const r3 = await syncSingleFile(v.app, fakeDrive, settings, state, "小说正文/第10章.md", { remoteCache: store });
  assert.equal(r3.action, "conflict");
  assert.ok(r3.conflictCopy && r3.conflictCopy.includes("(conflict "));
  assert.equal(dec(await v.app.vault.adapter.readBinary("小说正文/第10章.md")), "桌面端冲突版本");
  assert.equal(dec(await v.app.vault.adapter.readBinary(r3.conflictCopy)), "云端冲突版本");
});

// 7) dedupeDriveFolder: dryRun zero writes; apply trashes ONLY identical MD5 copies + empty duplicate folders
test("dedupeDriveFolder safely previews and trashes ONLY MD5-identical duplicates and verified-empty duplicate folders", async () => {
  const sameMd5 = md5Hex("完全相同的内容");
  const diffMd5A = md5Hex("版本A");
  const diffMd5B = md5Hex("版本B");

  const folderChildren = new Map<string, RemoteFile[]>([
    ["dir-dup-empty-parent", [{ id: "dir-dup-empty-child", name: "子目录", mimeType: FOLDER_MIME, modifiedTime: "t" }]],
    ["dir-dup-empty-child", [{ id: "f-ident-dup", name: "角色.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: sameMd5 }]],
    ["dir-dup-nonempty", [{ id: "f-diff-2", name: "第一章.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: diffMd5B }]],
  ]);
  const trashedIds: string[] = [];

  const fakeDrive = {
    ensureFolderPath: async () => "root",
    listTree: async (): Promise<RemoteTree> => ({
      files: new Map<string, RemoteFile>([
        ["设定/子目录/角色.md", { id: "f-ident-1", name: "角色.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: sameMd5 }],
        ["小说正文/第一章.md", { id: "f-diff-1", name: "第一章.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: diffMd5A }],
      ]),
      folders: new Map([["", "root"], ["设定", "dir-1"], ["设定/子目录", "dir-1-sub"], ["小说正文", "dir-novel"]]),
      warnings: [],
      duplicates: new Map<string, RemoteFile[]>([
        ["设定/子目录/角色.md", [{ id: "f-ident-dup", name: "角色.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: sameMd5 }]],
        ["小说正文/第一章.md", [{ id: "f-diff-2", name: "第一章.md", mimeType: "text/markdown", modifiedTime: "t", md5Checksum: diffMd5B }]],
      ]),
      extraFolders: new Map([
        ["dir-dup-empty-parent", "设定"],
        ["dir-dup-empty-child", "设定/子目录"],
        ["dir-dup-nonempty", "小说正文"],
      ]),
    }),
    listChildren: async (id: string) => folderChildren.get(id) ?? [],
    trash: async (id: string) => {
      trashedIds.push(id);
      for (const [parentId, list] of folderChildren) {
        folderChildren.set(parentId, list.filter((x) => x.id !== id));
      }
    },
  } as unknown as DriveClient;

  // state tracks f-ident-dup -> dedupe MUST keep f-ident-dup and trash f-ident-1 instead!
  const state: SyncState = {
    "设定/子目录/角色.md": { remoteId: "f-ident-dup", remoteRev: sameMd5, localMtime: 1, localSize: 1 },
  };
  const { store, saved } = makeMemoryStore();
  await store.save("main", { version: 1, rootId: "root", filterKey: "fk", token: "t1", fullAt: Date.now(), files: {}, folders: { "": "root" } });

  // Preview dryRun=true: ZERO trash calls, cache untouched
  const preview = await dedupeDriveFolder(fakeDrive, state, "Obsidian/box", { dryRun: true, remoteCache: store });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.identicalDuplicateFiles, 1);
  assert.equal(preview.duplicateFoldersFound, 3);
  assert.deepEqual(preview.skippedDifferentContent, ["小说正文/第一章.md"]);
  assert.equal(trashedIds.length, 0, "dryRun must NEVER trash anything");
  assert.ok(saved.get("main"), "dryRun must NOT clear remote-cache");

  // Apply dryRun=false: trashes f-ident-1 (kept tracked f-ident-dup!), skips f-diff-2, leaves non-empty folders alone, clears cache
  // Also make dir-dup-empty-child actually empty when f-ident-1 is trashed (simulate f-ident-dup living in primary dir instead):
  state["设定/子目录/角色.md"].remoteId = "f-ident-1";
  const applied = await dedupeDriveFolder(fakeDrive, state, "Obsidian/box", { dryRun: false, remoteCache: store });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.trashedFiles, 1);
  assert.equal(applied.trashedEmptyFolders, 2, "both deepest empty child and now-empty parent duplicate folder must be trashed");
  assert.deepEqual(applied.skippedDifferentContent, ["小说正文/第一章.md"]);
  assert.deepEqual(trashedIds, ["f-ident-dup", "dir-dup-empty-child", "dir-dup-empty-parent"]);
  assert.ok(!trashedIds.includes("f-diff-1") && !trashedIds.includes("f-diff-2"), "different-content duplicates must NEVER be trashed");
  assert.ok(!trashedIds.includes("dir-dup-nonempty"), "non-empty duplicate folder must NEVER be trashed");
  assert.equal(saved.get("main"), null, "remote-cache must be cleared after cleanup so next sync builds clean tree");
});

// 8) CLI dedupe argument parsing & help documentation
test("CLI parses dedupe subcommand defaulting safely to dry-run unless --apply is set", () => {
  const dry = parseCliArgs(["dedupe", "--vault", "/tmp/box", "--json"]);
  assert.equal(dry.command, "dedupe");
  assert.equal(dry.apply, false);
  assert.equal(dry.json, true);
  assert.equal(dry.unknownFlags.length, 0);

  const apply = parseCliArgs(["dedupe", "--apply"]);
  assert.equal(apply.command, "dedupe");
  assert.equal(apply.apply, true);

  const help = formatHelpText();
  assert.match(help, /dedupe/);
  assert.match(help, /--apply/);
});
