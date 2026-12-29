import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createHash } from "node:crypto";
import { md5 } from "@noble/hashes/legacy.js";
import { Platform, TFile } from "obsidian";
import { FakeControl, Setting as FakeSetting } from "./obsidian";
import {
  collectLocalFiles,
  isDotPath,
  isExcluded,
  normalizeVaultPath,
  runSync,
  SyncState,
  underPrefix,
} from "../src/sync";
import { checkSyncPlan } from "../src/check-plan";
import { startDesktopLoopbackAuth } from "../src/desktop-loopback-auth";
import { cleanPath, DEFAULT_SETTINGS, GSyncSettings, GSyncSettingTab } from "../src/settings";
import { applyChanges, CacheStore, DriveChange, listRemote, RemoteCache } from "../src/remote-cache";
import { DriveClient, FOLDER_MIME, MissingFolderError, RemoteFile } from "../src/drive";
import { SyncProgress } from "../src/progress";
import { CREATED_TIME_PROPERTY } from "../src/modified-time";

(Platform as { isAndroidApp: boolean; isMobile?: boolean }).isAndroidApp = false;
(Platform as { isAndroidApp: boolean; isMobile?: boolean }).isMobile = false;
(globalThis as unknown as { window?: unknown }).window ??= globalThis;
(globalThis as unknown as { createFragment?: () => unknown }).createFragment = () => ({
  childNodes: [],
  appendText() {},
  createEl: () => ({}),
});

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);
const md5Hex = (b: Uint8Array) => Array.from(md5(b), (x) => x.toString(16).padStart(2, "0")).join("");
const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * In-memory vault supporting both Obsidian standard note indexing (non-dot paths)
 * and adapter-level dot-directory traversal (.claude, .agents, .obsidian, .git, .trash),
 * with optional Windows backslash simulation in adapter.list().
 */
function createMockVault(
  initial: Record<string, string>,
  opts: { windowsSeparatorsInList?: boolean; omitTrashLocal?: boolean } = {}
) {
  let clock = 1_700_000_000_000;
  const files = new Map<string, { bytes: Uint8Array; mtime: number; ctime: number }>();
  const explicitFolders = new Set<string>();
  const trashedNotes: string[] = [];
  const trashedDotFiles: string[] = [];

  const norm = (p: string) => normalizeVaultPath(p);
  const put = (rawPath: string, content: string | Uint8Array, mtime?: number) => {
    const p = norm(rawPath);
    const bytes = typeof content === "string" ? enc(content) : content.slice();
    const existing = files.get(p);
    clock += 1000;
    files.set(p, {
      bytes,
      mtime: mtime ?? clock,
      ctime: existing?.ctime ?? clock,
    });
  };

  for (const [k, v] of Object.entries(initial)) put(k, v);

  const stat = (rawPath: string) => {
    const p = norm(rawPath);
    const f = files.get(p);
    if (f) return { type: "file" as const, mtime: f.mtime, size: f.bytes.byteLength, ctime: f.ctime };
    if (isFolder(p)) return { type: "folder" as const, mtime: clock, size: 0, ctime: clock };
    return null;
  };

  const isFolder = (rawPath: string) => {
    const p = norm(rawPath);
    if (!p) return true;
    if (explicitFolders.has(p)) return true;
    return [...files.keys()].some((k) => k.startsWith(p + "/"));
  };

  const tfile = (p: string) =>
    Object.assign(Object.create(TFile.prototype) as TFile, {
      path: p,
      name: p.slice(p.lastIndexOf("/") + 1),
      stat: stat(p),
    });

  const sep = (p: string) => (opts.windowsSeparatorsInList ? p.replace(/\//g, "\\") : p);

  const adapter: Record<string, unknown> = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => files.has(norm(p)) || isFolder(p),
    mkdir: async (p: string) => {
      explicitFolders.add(norm(p));
    },
    list: async (rawDir: string) => {
      const dir = norm(rawDir);
      const prefix = dir ? dir + "/" : "";
      const childFiles: string[] = [];
      const childFolders = new Set<string>();

      for (const k of files.keys()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash === -1) {
          childFiles.push(sep(k));
        } else {
          childFolders.add(sep(prefix + rest.slice(0, slash)));
        }
      }
      for (const d of explicitFolders) {
        if (!d.startsWith(prefix) || d === dir) continue;
        const rest = d.slice(prefix.length);
        const slash = rest.indexOf("/");
        childFolders.add(sep(slash === -1 ? d : prefix + rest.slice(0, slash)));
      }
      return { files: childFiles.sort(), folders: [...childFolders].sort() };
    },
    read: async (p: string) => {
      const hit = files.get(norm(p));
      if (!hit) throw new Error(`ENOENT: ${p}`);
      return dec(hit.bytes);
    },
    write: async (p: string, text: string) => {
      put(p, text);
    },
    readBinary: async (p: string) => {
      const hit = files.get(norm(p));
      if (!hit) throw new Error(`ENOENT: ${p}`);
      return hit.bytes.slice().buffer;
    },
    writeBinary: async (p: string, buf: ArrayBuffer, options?: { mtime?: number }) => {
      put(p, new Uint8Array(buf.slice(0)), options?.mtime);
    },
    readLocalStream: async function* (p: string) {
      const hit = files.get(norm(p));
      if (!hit) throw new Error(`ENOENT: ${p}`);
      yield hit.bytes.slice().buffer;
    },
    copy: async (from: string, to: string) => {
      const hit = files.get(norm(from));
      if (!hit) throw new Error(`ENOENT: ${from}`);
      put(to, hit.bytes);
    },
    rename: async (from: string, to: string) => {
      const src = norm(from);
      const hit = files.get(src);
      if (!hit) throw new Error(`ENOENT: ${from}`);
      put(to, hit.bytes, hit.mtime);
      files.delete(src);
    },
    remove: async (p: string) => {
      files.delete(norm(p));
    },
  };

  if (!opts.omitTrashLocal) {
    adapter.trashLocal = async (rawPath: string) => {
      const p = norm(rawPath);
      const hit = files.get(p);
      if (hit) {
        trashedDotFiles.push(p);
        put(`.trash/${p}`, hit.bytes, hit.mtime);
        files.delete(p);
      }
    };
  }

  const vault = {
    configDir: ".obsidian",
    getName: () => "box",
    adapter,
    // Standard Obsidian vault.getFiles() only indexes visible (non-dot) files
    getFiles: () => [...files.keys()].filter((k) => !isDotPath(k)).map(tfile),
    getAbstractFileByPath: (rawPath: string) => {
      const p = norm(rawPath);
      if (isDotPath(p)) return null;
      if (files.has(p)) return tfile(p);
      if (isFolder(p)) return { path: p };
      return null;
    },
    readBinary: async (f: { path: string }) => (adapter.readBinary as (p: string) => Promise<ArrayBuffer>)(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer, options?: { mtime?: number }) =>
      (adapter.writeBinary as (p: string, d: ArrayBuffer, o?: { mtime?: number }) => Promise<void>)(f.path, b, options),
    createBinary: async (p: string, b: ArrayBuffer, options?: { mtime?: number }) =>
      (adapter.writeBinary as (p: string, d: ArrayBuffer, o?: { mtime?: number }) => Promise<void>)(p, b, options),
    createFolder: async (p: string) => {
      explicitFolders.add(norm(p));
    },
  };

  const app = {
    vault,
    fileManager: {
      trashFile: async (f: { path: string }) => {
        const p = norm(f.path);
        const hit = files.get(p);
        trashedNotes.push(p);
        if (hit) {
          put(`.trash/${p}`, hit.bytes, hit.mtime);
          files.delete(p);
        }
      },
    },
  };

  const text = (p: string) => {
    const hit = files.get(norm(p));
    return hit ? dec(hit.bytes) : undefined;
  };

  return { app, files, text, put, remove: (p: string) => files.delete(norm(p)), trashedNotes, trashedDotFiles };
}

/**
 * In-memory Google Drive mock supporting hidden files/folders, SHA-256 checksums,
 * Changes API feed, missing root folder simulation, and zero-write verification.
 */
function createMockDrive(
  initial: Record<string, string> = {},
  opts: { rootExists?: boolean; rootPath?: string } = {}
) {
  const rootPath = cleanPath(opts.rootPath ?? "Obsidian/box");
  let rootExists = opts.rootExists ?? true;
  let seq = 0;
  let tokenSeq = 1;
  let timeSeq = 1_700_000_000_000;

  const files = new Map<
    string,
    { id: string; bytes: Uint8Array; modifiedTime: string; properties?: Record<string, string>; trashed?: boolean }
  >();
  const folders = new Map<string, string>(); // full path -> folder id
  const pendingChanges: DriveChange[] = [];
  const writeCalls: string[] = [];
  const downloadCalls: string[] = [];

  const ensureFolderInternal = (fullPath: string): string => {
    const clean = cleanPath(fullPath);
    const existing = folders.get(clean);
    if (existing) return existing;
    const id = `dir-${++seq}-${clean.replace(/\//g, "_") || "root"}`;
    folders.set(clean, id);
    return id;
  };

  if (rootExists) {
    const segs = rootPath.split("/");
    let cur = "";
    for (const s of segs) {
      cur = cur ? `${cur}/${s}` : s;
      ensureFolderInternal(cur);
    }
  }

  const metaOf = (fullPath: string): RemoteFile => {
    const f = files.get(fullPath)!;
    const out: RemoteFile = {
      id: f.id,
      name: fullPath.slice(fullPath.lastIndexOf("/") + 1),
      mimeType: "text/markdown",
      md5Checksum: md5Hex(f.bytes),
      sha256Checksum: sha256Hex(f.bytes),
      modifiedTime: f.modifiedTime,
      size: String(f.bytes.byteLength),
    };
    if (f.properties) out.properties = { ...f.properties };
    return out;
  };

  const setRemoteFile = (relPath: string, content: string | Uint8Array, recordChange = true) => {
    rootExists = true;
    const cleanRel = normalizeVaultPath(relPath);
    const full = `${rootPath}/${cleanRel}`;
    const parts = full.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      ensureFolderInternal(cur);
    }
    const parentPath = parts.slice(0, -1).join("/");
    const parentId = ensureFolderInternal(parentPath);
    const bytes = typeof content === "string" ? enc(content) : content.slice();
    timeSeq += 1000;
    const modifiedTime = new Date(timeSeq).toISOString();
    const existing = files.get(full);
    const id = existing && !existing.trashed ? existing.id : `file-${++seq}`;
    files.set(full, { id, bytes, modifiedTime, trashed: false });
    if (recordChange) {
      pendingChanges.push({
        fileId: id,
        file: { ...metaOf(full), parents: [parentId], trashed: false },
      });
    }
    return metaOf(full);
  };

  const trashRemoteByRel = (relPath: string) => {
    const full = `${rootPath}/${normalizeVaultPath(relPath)}`;
    const hit = files.get(full);
    if (!hit) return;
    hit.trashed = true;
    const parentPath = full.slice(0, full.lastIndexOf("/"));
    const parentId = folders.get(parentPath) ?? "root";
    pendingChanges.push({
      fileId: hit.id,
      file: { ...metaOf(full), parents: [parentId], trashed: true },
    });
  };

  for (const [rel, val] of Object.entries(initial)) {
    setRemoteFile(rel, val, false);
  }

  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id);
  const folderPathById = (id: string) => [...folders.entries()].find(([, fid]) => fid === id)?.[0];

  const drive = {
    ensureFolderPath: async (path: string, options: { create?: boolean } = {}) => {
      const clean = cleanPath(path);
      if (!rootExists && clean === rootPath) {
        if (options.create === false) {
          throw new MissingFolderError(`Drive folder "${clean}" does not exist yet`);
        }
        writeCalls.push(`ensureFolderPath:${clean}`);
        rootExists = true;
      }
      if (!folders.has(clean)) {
        if (options.create === false) throw new MissingFolderError(`Drive folder "${clean}" is missing`);
        writeCalls.push(`createRoot:${clean}`);
      }
      return ensureFolderInternal(clean);
    },
    createFolder: async (name: string, parentId: string) => {
      const parentPath = folderPathById(parentId) ?? rootPath;
      const full = `${parentPath}/${name}`;
      writeCalls.push(`createFolder:${full}`);
      return ensureFolderInternal(full);
    },
    listTree: async (
      rootId: string,
      listOpts: { skip?: (path: string, isFolder: boolean) => boolean; includeHidden?: boolean } = {}
    ) => {
      const base = folderPathById(rootId) ?? rootPath;
      const outFiles = new Map<string, RemoteFile>();
      const outFolders = new Map<string, string>([["", rootId]]);

      for (const [folderFull, fid] of folders.entries()) {
        if (!folderFull.startsWith(base + "/")) continue;
        const rel = folderFull.slice(base.length + 1);
        const segs = rel.split("/");
        if (!listOpts.includeHidden && segs.some((s) => s.startsWith("."))) continue;
        let skipped = false;
        let prefix = "";
        for (const s of segs) {
          prefix = prefix ? `${prefix}/${s}` : s;
          if (listOpts.skip?.(prefix, true)) {
            skipped = true;
            break;
          }
        }
        if (!skipped) outFolders.set(rel, fid);
      }

      for (const [full, f] of files.entries()) {
        if (f.trashed || !full.startsWith(base + "/")) continue;
        const rel = full.slice(base.length + 1);
        const segs = rel.split("/");
        if (!listOpts.includeHidden && segs.some((s) => s.startsWith("."))) continue;
        let skipped = false;
        let folderPrefix = "";
        for (let i = 0; i < segs.length - 1; i++) {
          folderPrefix = folderPrefix ? `${folderPrefix}/${segs[i]}` : segs[i];
          if (listOpts.skip?.(folderPrefix, true)) {
            skipped = true;
            break;
          }
        }
        if (skipped || listOpts.skip?.(rel, false)) continue;
        outFiles.set(rel, metaOf(full));
      }

      return { files: outFiles, folders: outFolders, warnings: [] as string[], duplicates: new Map() };
    },
    changesUsable: async () => ({ usable: true }),
    startPageToken: async () => `tok-${tokenSeq++}`,
    listChanges: async () => ({
      changes: pendingChanges.splice(0),
      newStartPageToken: `tok-${tokenSeq++}`,
    }),
    download: async (id: string) => {
      const hit = byId(id);
      if (!hit || hit[1].trashed) throw new Error(`Remote file missing: ${id}`);
      downloadCalls.push(hit[0]);
      return hit[1].bytes.slice().buffer;
    },
    getFile: async (id: string) => {
      const hit = byId(id);
      if (!hit) throw new Error(`Remote file missing: ${id}`);
      return metaOf(hit[0]);
    },
    fileStatus: async (id: string) => {
      const hit = byId(id);
      if (!hit) return { exists: false, trashed: false, parents: [] as string[] };
      const parentPath = hit[0].slice(0, hit[0].lastIndexOf("/"));
      return { exists: true, trashed: !!hit[1].trashed, parents: [folders.get(parentPath) ?? "root"] };
    },
    createFile: async (name: string, parentId: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) => {
      const parentPath = folderPathById(parentId) ?? rootPath;
      const full = `${parentPath}/${name}`;
      writeCalls.push(`createFile:${full}`);
      timeSeq += 1000;
      const id = `file-${++seq}`;
      files.set(full, {
        id,
        bytes: new Uint8Array(data.slice(0)),
        modifiedTime: modifiedTime ?? new Date(timeSeq).toISOString(),
        properties: createdTime ? { [CREATED_TIME_PROPERTY]: createdTime } : undefined,
        trashed: false,
      });
      const meta = metaOf(full);
      pendingChanges.push({ fileId: id, file: { ...meta, parents: [parentId], trashed: false } });
      return meta;
    },
    updateFile: async (id: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string) => {
      const hit = byId(id);
      if (!hit) throw new Error(`Cannot update missing remote file: ${id}`);
      writeCalls.push(`updateFile:${hit[0]}`);
      timeSeq += 1000;
      hit[1].bytes = new Uint8Array(data.slice(0));
      hit[1].modifiedTime = modifiedTime ?? new Date(timeSeq).toISOString();
      if (createdTime) hit[1].properties = { ...hit[1].properties, [CREATED_TIME_PROPERTY]: createdTime };
      hit[1].trashed = false;
      const parentPath = hit[0].slice(0, hit[0].lastIndexOf("/"));
      const parentId = folders.get(parentPath) ?? "root";
      const meta = metaOf(hit[0]);
      pendingChanges.push({ fileId: id, file: { ...meta, parents: [parentId], trashed: false } });
      return meta;
    },
    setCreatedTime: async (id: string, createdTime: string, modifiedTime?: string) => {
      const hit = byId(id);
      if (!hit) throw new Error(`Cannot setCreatedTime on missing remote file: ${id}`);
      hit[1].properties = { ...hit[1].properties, [CREATED_TIME_PROPERTY]: createdTime };
      if (modifiedTime) hit[1].modifiedTime = modifiedTime;
      return metaOf(hit[0]);
    },
    trash: async (id: string) => {
      const hit = byId(id);
      if (!hit) return;
      writeCalls.push(`trash:${hit[0]}`);
      hit[1].trashed = true;
      const parentPath = hit[0].slice(0, hit[0].lastIndexOf("/"));
      const parentId = folders.get(parentPath) ?? "root";
      pendingChanges.push({ fileId: id, file: { ...metaOf(hit[0]), parents: [parentId], trashed: true } });
    },
  };

  const remoteText = (relPath: string) => {
    const full = `${rootPath}/${normalizeVaultPath(relPath)}`;
    const hit = files.get(full);
    return hit && !hit.trashed ? dec(hit.bytes) : undefined;
  };

  const activeRemotePaths = () =>
    [...files.entries()]
      .filter(([p, f]) => !f.trashed && p.startsWith(rootPath + "/"))
      .map(([p]) => p.slice(rootPath.length + 1))
      .sort();

  return {
    drive,
    files,
    folders,
    writeCalls,
    downloadCalls,
    pendingChanges,
    setRemoteFile,
    trashRemoteByRel,
    remoteText,
    activeRemotePaths,
    isRootCreated: () => rootExists,
  };
}

function makeSettings(overrides: Partial<GSyncSettings> = {}): GSyncSettings {
  return {
    ...DEFAULT_SETTINGS,
    remoteFolder: "Obsidian/box",
    uiLanguage: "zh",
    syncDotFolders: true,
    authMode: "loopback",
    driveDeleteWaitMinutes: 0,
    maxFileSizeMB: 100,
    ...overrides,
  };
}

const noopHooks = { checkpoint: async () => {}, progress: () => {} };

// ============================================================================
// 1. 隐藏目录与写作技能双向同步 & 系统目录 (.obsidian / .git / .trash) 严格隔离
// ============================================================================

test("隐藏目录双向同步：本地新增/修改上传、云端新增/修改下载、冲突保留双份、删除进回收站，且严格隔离 .obsidian/.git/.trash", async () => {
  const local = createMockVault({
    "小说正文/第一章.md": "第一章：轨道电梯点火。",
    ".claude/skills/V4_Workflow_Guardrails/SKILL.md": "# V4 Guardrails v1\n严守限制视角。",
    ".agents/skill.md": "# Agent Skill v1",
    // 以下三个敏感系统/回收目录绝不能被扫描或上传
    ".obsidian/workspace.json": '{"main":"layout"}',
    ".obsidian/plugins/gsync/data.json": '{"refreshToken":"secret"}',
    ".git/config": "[core]\n\trepositoryformatversion = 0",
    ".trash/废弃草稿.md": "旧草稿",
  });
  const cloud = createMockDrive({
    // 云端即便意外存在 .obsidian 或 .git，也绝不能被同步到本地
    ".obsidian/workspace.json": '{"hijack":true}',
    ".git/HEAD": "ref: refs/heads/main",
  });
  const settings = makeSettings({ syncDotFolders: true, driveDeleteWaitMinutes: 0 });
  const state: SyncState = {};

  // --- 阶段 1：本地新增上传（含 .claude 与 .agents）且隔离系统目录 ---
  const r1 = await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  assert.deepEqual(r1.errors, []);
  assert.equal(r1.uploaded, 3);
  assert.equal(r1.downloaded, 0);
  const uploadedPaths = cloud.writeCalls
    .filter((c) => c.startsWith("createFile:"))
    .map((c) => c.replace("createFile:Obsidian/box/", ""))
    .sort();
  assert.deepEqual(uploadedPaths, [
    ".agents/skill.md",
    ".claude/skills/V4_Workflow_Guardrails/SKILL.md",
    "小说正文/第一章.md",
  ]);
  assert.equal(cloud.remoteText(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), "# V4 Guardrails v1\n严守限制视角。");
  assert.equal(cloud.remoteText(".obsidian/plugins/gsync/data.json"), undefined, "本地 OAuth 凭据绝不上传");
  assert.equal(cloud.remoteText(".git/config"), undefined, "本地 .git/config 绝不上传");
  assert.equal(cloud.remoteText(".trash/废弃草稿.md"), undefined, "本地 .trash 绝不上传");
  assert.equal(local.text(".obsidian/workspace.json"), '{"main":"layout"}', "本地 .obsidian 绝不被云端覆盖");
  assert.equal(local.text(".git/HEAD"), undefined, "云端 .git/HEAD 绝不下载到本地");
  assert.equal(state[".obsidian/workspace.json"], undefined);
  assert.equal(state[".git/config"], undefined);
  assert.equal(state[".trash/废弃草稿.md"], undefined);

  // --- 阶段 2：本地修改 .claude 技能文件上传 ---
  local.put(".claude/skills/V4_Workflow_Guardrails/SKILL.md", "# V4 Guardrails v2\n热叙述 × 工业质感。");
  const r2 = await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  assert.deepEqual(r2.errors, []);
  assert.equal(r2.uploaded, 1);
  assert.equal(cloud.remoteText(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), "# V4 Guardrails v2\n热叙述 × 工业质感。");

  // --- 阶段 3：云端新增与云端修改隐藏技能文件 -> 下载到本地 ---
  cloud.setRemoteFile(".claude/skills/Character_Voice/SKILL.md", "# 人物声口校验技能");
  cloud.setRemoteFile(".agents/skill.md", "# Agent Skill v2 (updated on Linux LLM)");
  const r3 = await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  assert.deepEqual(r3.errors, []);
  assert.equal(r3.downloaded, 2);
  assert.equal(local.text(".claude/skills/Character_Voice/SKILL.md"), "# 人物声口校验技能");
  assert.equal(local.text(".agents/skill.md"), "# Agent Skill v2 (updated on Linux LLM)");

  // --- 阶段 4：双端同时修改同一隐藏技能文件 -> 自动生成 (conflict ...) 副本，绝不丢失任何一方 ---
  local.put(".claude/skills/V4_Workflow_Guardrails/SKILL.md", "# V4 Windows 本地改稿版");
  cloud.setRemoteFile(".claude/skills/V4_Workflow_Guardrails/SKILL.md", "# V4 Linux LLM 远端改稿版");
  const r4 = await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  assert.deepEqual(r4.errors, []);
  assert.deepEqual(r4.conflicts, [".claude/skills/V4_Workflow_Guardrails/SKILL.md"]);
  assert.equal(local.text(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), "# V4 Windows 本地改稿版");
  assert.equal(cloud.remoteText(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), "# V4 Windows 本地改稿版");
  const conflictFiles = [...local.files.keys()].filter((k) =>
    k.startsWith(".claude/skills/V4_Workflow_Guardrails/SKILL (conflict ")
  );
  assert.equal(conflictFiles.length, 1, "应在同一隐藏子目录下生成 conflict 副本");
  assert.equal(local.text(conflictFiles[0]), "# V4 Linux LLM 远端改稿版");
  assert.equal(cloud.remoteText(conflictFiles[0]), "# V4 Linux LLM 远端改稿版", "冲突副本也应同步至云端");

  // --- 阶段 5：双向删除移入回收站（本地删 -> 云端 trash；云端删 -> 本地 .trash） ---
  local.remove(".agents/skill.md");
  cloud.trashRemoteByRel(".claude/skills/Character_Voice/SKILL.md");
  const r5 = await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  assert.deepEqual(r5.errors, []);
  assert.equal(r5.deletedRemote, 1);
  assert.equal(r5.deletedLocal, 1);
  assert.equal(cloud.remoteText(".agents/skill.md"), undefined);
  assert.equal(local.text(".claude/skills/Character_Voice/SKILL.md"), undefined);
  assert.deepEqual(local.trashedDotFiles, [".claude/skills/Character_Voice/SKILL.md"]);
  assert.equal(
    local.text(".trash/.claude/skills/Character_Voice/SKILL.md"),
    "# 人物声口校验技能",
    "被云端删除的隐藏技能文件必须保留在本地 .trash 回收站中可恢复"
  );
});

test("隐藏目录开关关闭 (syncDotFolders: false) 时不扫描任何隐藏文件夹；适配器无 trashLocal 时自动 rename 至 .trash", async () => {
  // 1) 关闭 syncDotFolders 时跳过 .claude
  const vOff = createMockVault({
    "设定/世界观.md": "恒星际航行",
    ".claude/skills/SKILL.md": "secret skill",
  });
  const rules = [];
  const collectedOff = await collectLocalFiles(vOff.app.vault as never, () => true, rules, ".obsidian", false);
  assert.deepEqual([...collectedOff.keys()], ["设定/世界观.md"]);

  // 2) 自定义适配器未提供 trashLocal 时，隐藏文件删除自动 rename 进入 .trash/
  const vFallback = createMockVault(
    { ".claude/skills/old.md": "待回收技能" },
    { omitTrashLocal: true }
  );
  const dFallback = createMockDrive({});
  const st: SyncState = {};
  const s = makeSettings({ syncDotFolders: true, driveDeleteWaitMinutes: 0 });
  await runSync(vFallback.app as never, dFallback.drive as never, s, st, noopHooks);
  dFallback.trashRemoteByRel(".claude/skills/old.md");
  const res = await runSync(vFallback.app as never, dFallback.drive as never, s, st, noopHooks);
  assert.deepEqual(res.errors, []);
  assert.equal(res.deletedLocal, 1);
  assert.equal(vFallback.text(".claude/skills/old.md"), undefined);
  assert.equal(vFallback.text(".trash/.claude/skills/old.md"), "待回收技能");
});

test("DriveClient.listTree 与 Changes API (applyChanges / listRemote) 在 includeHidden: true 时支持隐藏技能并跳过系统目录", async () => {
  // 1) 测试真实 DriveClient.listTree 的 includeHidden + skip 过滤（不进入 .obsidian / .git / .trash）
  const treeMap: Record<string, [string, boolean][]> = {
    root: [
      ["小说正文", true],
      [".claude", true],
      [".obsidian", true],
      [".git", true],
      [".trash", true],
      [".editorconfig", false],
    ],
    "root/小说正文": [["第一章.md", false]],
    "root/.claude": [["skills", true]],
    "root/.claude/skills": [["SKILL.md", false]],
    "root/.obsidian": [["workspace.json", false]],
    "root/.git": [["config", false]],
    "root/.trash": [["deleted.md", false]],
  };
  const listedIds: string[] = [];
  const realDrive = new DriveClient(async () => "tok");
  (realDrive as unknown as { req: (u: string) => Promise<unknown> }).req = async (u: string) => {
    const id = /'([^']+)' in parents/.exec(new URL(u).searchParams.get("q") ?? "")![1];
    listedIds.push(id);
    const items = (treeMap[id] ?? []).map(([name, isDir]) => ({
      id: `${id}/${name}`,
      name,
      mimeType: isDir ? FOLDER_MIME : "text/markdown",
      modifiedTime: "2026-01-01T00:00:00Z",
    }));
    return { json: { files: items } };
  };

  const tree = await realDrive.listTree("root", {
    includeHidden: true,
    skip: (p) => isExcluded(p, [], ".obsidian", true),
  });
  assert.deepEqual([...tree.files.keys()].sort(), [".claude/skills/SKILL.md", ".editorconfig", "小说正文/第一章.md"]);
  assert.ok(!listedIds.includes("root/.obsidian"), "绝不能请求列举 .obsidian 子目录");
  assert.ok(!listedIds.includes("root/.git"), "绝不能请求列举 .git 子目录");
  assert.ok(!listedIds.includes("root/.trash"), "绝不能请求列举 .trash 子目录");

  // 2) 测试 applyChanges 与 listRemote + runSync 的增量 Changes API 流程
  const cache: RemoteCache = {
    version: 1,
    rootId: "root",
    filterKey: "fk",
    token: "t1",
    fullAt: Date.now(),
    files: {},
    folders: { "": "root", ".claude": "dir-c", ".claude/skills": "dir-cs", ".git": "dir-git" },
  };
  const hiddenChange: DriveChange[] = [
    {
      fileId: "f-skill",
      file: {
        id: "f-skill",
        name: ".skillrc",
        mimeType: "text/plain",
        modifiedTime: "2026-01-02T00:00:00Z",
        md5Checksum: "m1",
        parents: ["dir-cs"],
      },
    },
    {
      fileId: "f-git",
      file: {
        id: "f-git",
        name: "HEAD",
        mimeType: "text/plain",
        modifiedTime: "2026-01-02T00:00:00Z",
        md5Checksum: "m2",
        parents: ["dir-git"],
      },
    },
  ];
  const skipSys = (p: string) => isExcluded(p, [], ".obsidian", true);

  // includeHidden = false 时，以 . 开头的隐藏文件名被忽略
  const cNoHidden = structuredClone(cache);
  assert.equal(applyChanges(cNoHidden, hiddenChange, skipSys, false), null);
  assert.equal(cNoHidden.files[".claude/skills/.skillrc"], undefined);

  // includeHidden = true 时，.claude/skills/.skillrc 进入缓存，而 .git/HEAD 被 skipSys 拦截
  const cWithHidden = structuredClone(cache);
  assert.equal(applyChanges(cWithHidden, hiddenChange, skipSys, true), null);
  assert.equal(cWithHidden.files[".claude/skills/.skillrc"]?.id, "f-skill");
  assert.equal(cWithHidden.files[".git/HEAD"], undefined);

  // 3) 结合 listRemote + CacheStore 在 runSync 中跑增量同步
  const local = createMockVault({});
  const cloud = createMockDrive({ ".claude/skills/V4/SKILL.md": "v1" });
  const saved = new Map<string, RemoteCache | null>();
  const store: CacheStore = {
    load: async (k) => structuredClone(saved.get(k) ?? null),
    save: async (k, c) => {
      saved.set(k, structuredClone(c));
    },
  };
  const s = makeSettings({ syncDotFolders: true });
  const st: SyncState = {};

  const first = await runSync(local.app as never, cloud.drive as never, s, st, noopHooks, undefined, {
    remoteCache: store,
    cacheKey: "main",
  });
  assert.equal(first.listing, "full");
  assert.equal(local.text(".claude/skills/V4/SKILL.md"), "v1");

  // 云端通过 Changes feed 推送技能更新
  cloud.setRemoteFile(".claude/skills/V4/SKILL.md", "v2-incremental");
  const second = await runSync(local.app as never, cloud.drive as never, s, st, noopHooks, undefined, {
    remoteCache: store,
    cacheKey: "main",
  });
  assert.equal(second.listing, "changes");
  assert.equal(second.downloaded, 1);
  assert.equal(local.text(".claude/skills/V4/SKILL.md"), "v2-incremental");

  // 直接调用 listRemote 验证增量标记
  cloud.setRemoteFile(".claude/skills/V4/extra.md", "extra");
  const listed = await listRemote(cloud.drive, cloud.folders.get("Obsidian/box")!, {
    skip: skipSys,
    store,
    key: "main",
    filterKey: saved.get("main")!.filterKey,
    includeHidden: true,
  });
  assert.equal(listed.incremental, true);
  assert.ok(listed.tree.files.has(".claude/skills/V4/extra.md"));
});

// ============================================================================
// 2. checkSyncPlan() 只读检查状态机（零写入、全状态、SHA-256 去重、超限删除拦截）
// ============================================================================

test("checkSyncPlan() 首次云端目录不存在时保持 100% 零写入，准确输出 ahead 与待上传清单", async () => {
  const local = createMockVault({
    "小说正文/第一章.md": "正文内容",
    ".claude/skills/V4_Workflow_Guardrails/SKILL.md": "技能规范",
    ".obsidian/workspace.json": "local only",
    ".git/config": "git only",
  });
  const cloud = createMockDrive({}, { rootExists: false });
  const settings = makeSettings();
  const state: SyncState = {};

  const plan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(plan.ok, true);
  assert.equal(plan.remoteFolderExists, false);
  assert.equal(plan.state, "ahead");
  assert.equal(plan.counts.uploadNew, 2);
  assert.deepEqual(
    plan.items.map((i) => `${i.action}:${i.path}`),
    [
      "upload-new:.claude/skills/V4_Workflow_Guardrails/SKILL.md",
      "upload-new:小说正文/第一章.md",
    ]
  );
  // 严格零写入断言
  assert.equal(cloud.isRootCreated(), false, "check 绝不能在云端创建目录");
  assert.deepEqual(cloud.writeCalls, [], "check 绝不能发起任何写请求");
  assert.deepEqual(state, {}, "check 绝不能篡改同步状态基线");
});

test("checkSyncPlan() 准确覆盖 latest / ahead / stale / diverged / conflict 状态机、SHA-256 去重与超限删除 holdDeletions 拦截", async () => {
  const local = createMockVault({
    "a.md": "Alpha",
    "b.md": "Beta",
    "c.md": "Charlie",
    "d.md": "Delta",
  });
  const cloud = createMockDrive({});
  const settings = makeSettings({ maxDeletesPerSync: 2 });
  const state: SyncState = {};

  // 先执行一次同步建立基线，并保存一份内存缓存验证 check 不会污染缓存
  let cacheSnapshot: RemoteCache | null = null;
  let cacheSaveCalls = 0;
  const rawStore: CacheStore = {
    load: async () => cacheSnapshot, // 故意直接返回引用而不 clone，测试 checkSyncPlan 的防污染包装
    save: async (_k, c) => {
      cacheSaveCalls++;
      cacheSnapshot = c;
    },
  };
  await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks, undefined, {
    remoteCache: rawStore,
    cacheKey: "main",
  });
  const savedAfterSync = cacheSaveCalls;
  const tokenAfterSync = cacheSnapshot?.token;
  cloud.writeCalls.length = 0;

  // 1) latest：双端完全一致
  const latestPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state, undefined, {
    remoteCache: rawStore,
  });
  assert.equal(latestPlan.state, "latest");
  assert.equal(latestPlan.items.length, 0);
  assert.equal(cacheSaveCalls, savedAfterSync, "checkSyncPlan 绝不写入 remoteCache");
  assert.equal(cacheSnapshot?.token, tokenAfterSync, "checkSyncPlan 绝不原地污染缓存对象");

  // 2) ahead：本地修改 a.md 并新增 e.md
  local.put("a.md", "Alpha edited locally");
  local.put("e.md", "Echo new");
  const aheadPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(aheadPlan.state, "ahead");
  assert.equal(aheadPlan.counts.uploadEdit, 1);
  assert.equal(aheadPlan.counts.uploadNew, 1);

  // 还原本地改动
  await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);

  // 3) stale：云端修改 b.md 并新增 remote-only.md
  cloud.setRemoteFile("b.md", "Beta updated in Drive");
  cloud.setRemoteFile("remote-only.md", "From Linux LLM");
  const stalePlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state, undefined, {
    remoteCache: rawStore,
  });
  assert.equal(stalePlan.state, "stale");
  assert.equal(stalePlan.counts.downloadEdit, 1);
  assert.equal(stalePlan.counts.downloadNew, 1);

  // 4) diverged：云端仍有 b.md / remote-only.md 待下载，同时本地修改 c.md 待上传
  local.put("c.md", "Charlie edited locally");
  const divergedPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(divergedPlan.state, "diverged");
  assert.equal(divergedPlan.counts.uploadEdit, 1);
  assert.equal(divergedPlan.counts.downloadEdit, 1);
  assert.equal(divergedPlan.counts.downloadNew, 1);

  // 5) conflict：本地也修改 b.md 为不同内容（双端同时修改同一文件）
  local.put("b.md", "Beta conflicting local edit");
  const conflictPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(conflictPlan.state, "conflict");
  assert.equal(conflictPlan.counts.conflicts, 1);

  // 6) SHA-256 同内容去重：
  // 6a) 已跟踪文件双端同时修改为完全相同的字节 -> SHA-256 匹配，不算冲突！
  local.put("b.md", "Beta updated in Drive");
  cloud.downloadCalls.length = 0;
  const sameEditPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(sameEditPlan.counts.conflicts, 0, "双端改为相同内容时通过 SHA-256 去重，不报冲突");
  assert.deepEqual(cloud.downloadCalls, [], "SHA-256 校验无需下载云端文件全文");

  // 6b) 首次无 state 时双端已存在同名同内容文件 -> SHA-256 匹配，状态直接为 latest！
  const freshLocal = createMockVault({ "小说正文/序章.md": "完全一致的序章手稿" });
  const freshCloud = createMockDrive({ "小说正文/序章.md": "完全一致的序章手稿" });
  const freshPlan = await checkSyncPlan(freshLocal.app as never, freshCloud.drive as never, settings, {});
  assert.equal(freshPlan.state, "latest");
  assert.equal(freshPlan.counts.conflicts, 0);
  assert.equal(freshPlan.items.length, 0);

  // 7) 超限删除 holdDeletions 拦截（maxDeletesPerSync = 2，现本地删除 3 个已同步文件 a.md, c.md, d.md）
  await runSync(local.app as never, cloud.drive as never, settings, state, noopHooks);
  local.remove("a.md");
  local.remove("c.md");
  local.remove("d.md");
  const holdPlan = await checkSyncPlan(local.app as never, cloud.drive as never, settings, state);
  assert.equal(holdPlan.counts.deleteRemote, 3);
  assert.equal(holdPlan.holdDeletions, true);
  assert.equal(holdPlan.state, "conflict");
  assert.match(holdPlan.holdReason ?? "", /超过单次删除上限 \(2\)/);
  assert.deepEqual(cloud.writeCalls.filter((c) => c.startsWith("trash:")), [], "check 绝不删除云端文件");
});

// ============================================================================
// 3. startDesktopLoopbackAuth() 真实本地 127.0.0.1 回环端口监听与安全校验测试
// ============================================================================

function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.on("error", reject);
  });
}

function assertPortClosed(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      reject(new Error(`Expected 127.0.0.1:${port} to be closed, but connection succeeded`));
    });
    socket.once("error", () => {
      resolve();
    });
  });
}

test("startDesktopLoopbackAuth() 真实监听 127.0.0.1 随机端口，成功完成 PKCE Token 交换并自动关闭端口", async () => {
  let tokenExchangeRequests = 0;
  let capturedForm: URLSearchParams | null = null;

  (globalThis as unknown as { requestUrlMock: (opts: { url: string; body?: string }) => Promise<unknown> }).requestUrlMock =
    async (opts) => {
      assert.equal(opts.url, "https://oauth2.googleapis.com/token");
      tokenExchangeRequests++;
      capturedForm = new URLSearchParams(opts.body ?? "");
      return {
        status: 200,
        text: "{}",
        json: {
          access_token: "ya29.loopback-access",
          refresh_token: "1//0g-loopback-refresh",
          expires_in: 3600,
        },
      };
    };

  let tokenResolve!: (t: { accessToken: string; refreshToken: string; expiresAt: number }) => void;
  let tokenReject!: (e: Error) => void;
  const tokenPromise = new Promise<{ accessToken: string; refreshToken: string; expiresAt: number }>((res, rej) => {
    tokenResolve = res;
    tokenReject = rej;
  });

  const handle = await startDesktopLoopbackAuth({
    clientId: "test-desktop-client.apps.googleusercontent.com",
    clientSecret: "GOCSPX-test-secret",
    vaultName: "box",
    onTokens: async (tokens) => tokenResolve(tokens),
    onError: (err) => tokenReject(err),
  });

  const authUrl = new URL(handle.url);
  assert.equal(authUrl.origin, "https://accounts.google.com");
  const redirectUri = authUrl.searchParams.get("redirect_uri")!;
  const state = authUrl.searchParams.get("state")!;
  const challenge = authUrl.searchParams.get("code_challenge")!;
  assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  const cbUrl = new URL(redirectUri);
  const port = Number(cbUrl.port);
  assert.ok(port > 0);

  // 先访问一个无关路径（如浏览器自动请求 /favicon.ico），应返回 404 且继续保持监听
  const notFound = await httpGet(`http://127.0.0.1:${port}/favicon.ico`);
  assert.equal(notFound.status, 404);

  // 模拟浏览器回调正确的 code 与 state
  const callbackRes = await httpGet(`${redirectUri}?code=4/0AeanS-valid-code&state=${encodeURIComponent(state)}`);
  assert.equal(callbackRes.status, 200);
  assert.match(callbackRes.body, /Google Drive 授权已接收/);

  const tokens = await tokenPromise;
  assert.equal(tokens.accessToken, "ya29.loopback-access");
  assert.equal(tokens.refreshToken, "1//0g-loopback-refresh");
  assert.equal(tokenExchangeRequests, 1);

  // 验证 PKCE S256 code_verifier 与授权链接中的 code_challenge 严格对应
  assert.ok(capturedForm);
  const form = capturedForm as URLSearchParams;
  assert.equal(form.get("code"), "4/0AeanS-valid-code");
  assert.equal(form.get("client_id"), "test-desktop-client.apps.googleusercontent.com");
  assert.equal(form.get("client_secret"), "GOCSPX-test-secret");
  assert.equal(form.get("redirect_uri"), redirectUri);
  const verifier = form.get("code_verifier")!;
  const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(expectedChallenge, challenge, "PKCE S256 code_verifier 必须与 code_challenge 匹配");

  // 验证回环端口已经自动关闭释放
  await assertPortClosed(port);
});

test("startDesktopLoopbackAuth() 在 state 不匹配或 Google 返回 error 参数时安全拒绝并立即关闭端口", async () => {
  let tokenExchangeCalled = false;
  (globalThis as unknown as { requestUrlMock: () => Promise<unknown> }).requestUrlMock = async () => {
    tokenExchangeCalled = true;
    throw new Error("绝不应调用 Token 交换接口");
  };

  // --- 场景 A：state 不匹配（防 CSRF） ---
  let stateErr: Error | null = null;
  const h1 = await startDesktopLoopbackAuth({
    clientId: "cid",
    clientSecret: "csec",
    vaultName: "box",
    onTokens: async () => {
      throw new Error("不应拿到 Token");
    },
    onError: (e) => {
      stateErr = e;
    },
  });
  const redirect1 = new URL(h1.url).searchParams.get("redirect_uri")!;
  const port1 = Number(new URL(redirect1).port);
  const res1 = await httpGet(`${redirect1}?code=some-code&state=forged-csrf-state`);
  assert.equal(res1.status, 400);
  assert.match(res1.body, /授权未完成/);
  assert.ok(stateErr);
  assert.match((stateErr as Error).message, /状态不匹配/);
  assert.equal(tokenExchangeCalled, false);
  await assertPortClosed(port1);

  // --- 场景 B：Google 返回 error=access_denied ---
  let oauthErr: Error | null = null;
  const h2 = await startDesktopLoopbackAuth({
    clientId: "cid",
    clientSecret: "csec",
    vaultName: "box",
    onTokens: async () => {
      throw new Error("不应拿到 Token");
    },
    onError: (e) => {
      oauthErr = e;
    },
  });
  const authUrl2 = new URL(h2.url);
  const redirect2 = authUrl2.searchParams.get("redirect_uri")!;
  const validState2 = authUrl2.searchParams.get("state")!;
  const port2 = Number(new URL(redirect2).port);
  const res2 = await httpGet(`${redirect2}?error=access_denied&state=${encodeURIComponent(validState2)}`);
  assert.equal(res2.status, 400);
  assert.match(res2.body, /access_denied/);
  assert.ok(oauthErr);
  assert.match((oauthErr as Error).message, /access_denied/);
  assert.equal(tokenExchangeCalled, false);
  await assertPortClosed(port2);

  // --- 场景 C：手动 cancel() 与超时自动关闭端口 ---
  const h3 = await startDesktopLoopbackAuth({
    clientId: "cid",
    clientSecret: "csec",
    vaultName: "box",
    onTokens: async () => undefined,
    onError: () => undefined,
  });
  const port3 = Number(new URL(new URL(h3.url).searchParams.get("redirect_uri")!).port);
  h3.cancel();
  await assertPortClosed(port3);

  let timeoutErr: Error | null = null;
  let port4 = 0;
  await new Promise<void>((resolve, reject) => {
    startDesktopLoopbackAuth({
      clientId: "cid",
      clientSecret: "csec",
      vaultName: "box",
      timeoutMs: 35,
      onTokens: async () => reject(new Error("不应成功")),
      onError: (e) => {
        timeoutErr = e;
        resolve();
      },
    })
      .then((h4) => {
        port4 = Number(new URL(new URL(h4.url).searchParams.get("redirect_uri")!).port);
      })
      .catch(reject);
  });
  assert.ok(timeoutErr);
  assert.match((timeoutErr as Error).message, /超时/);
  if (port4 > 0) await assertPortClosed(port4);
});

// ============================================================================
// 4. 简体中文设置页 (uiLanguage: "zh") 渲染与交互测试 & Win/Linux 路径归一化测试
// ============================================================================

interface TrackedControl extends FakeControl {
  _value?: unknown;
  _options?: Record<string, string>;
  _onChange?: (val: unknown) => Promise<void> | void;
}

test("简体中文设置页 (uiLanguage: 'zh') 完整渲染、无商业捐赠广告，且开关/输入框/下拉交互实时持久化", async () => {
  // 临时增强 FakeControl 原型以捕获中文设置页控件的初始值与 onChange 回调，测试结束后完整还原
  const origSetValue = FakeControl.prototype.setValue;
  const origOnChange = FakeControl.prototype.onChange;
  const origAddOption = FakeControl.prototype.addOption;
  const origAddToggle = FakeSetting.prototype.addToggle;
  const origAddText = FakeSetting.prototype.addText;
  const origAddDropdown = FakeSetting.prototype.addDropdown;

  const controlsBySetting = new WeakMap<FakeSetting, TrackedControl[]>();
  const recordControl = (setting: FakeSetting, ctrl: TrackedControl) => {
    const list = controlsBySetting.get(setting) ?? [];
    list.push(ctrl);
    controlsBySetting.set(setting, list);
  };

  FakeControl.prototype.setValue = function (this: TrackedControl, v?: unknown) {
    this._value = v;
    return this;
  } as typeof FakeControl.prototype.setValue;
  FakeControl.prototype.addOption = function (this: TrackedControl, k?: string, label?: string) {
    this._options ??= {};
    if (k !== undefined) this._options[k] = label ?? "";
    return this;
  } as typeof FakeControl.prototype.addOption;
  FakeControl.prototype.onChange = function (this: TrackedControl, fn?: (v: unknown) => unknown) {
    this._onChange = fn as (v: unknown) => Promise<void>;
    return this;
  } as typeof FakeControl.prototype.onChange;
  FakeSetting.prototype.addToggle = function (this: FakeSetting, build: (c: FakeControl) => unknown) {
    const c = new FakeControl() as TrackedControl;
    build(c);
    recordControl(this, c);
    return this;
  };
  FakeSetting.prototype.addText = function (this: FakeSetting, build: (c: FakeControl) => unknown) {
    const c = new FakeControl() as TrackedControl;
    build(c);
    recordControl(this, c);
    return this;
  };
  FakeSetting.prototype.addDropdown = function (this: FakeSetting, build: (c: FakeControl) => unknown) {
    const c = new FakeControl() as TrackedControl;
    build(c);
    recordControl(this, c);
    return this;
  };

  try {
    const settings = makeSettings({
      uiLanguage: "zh",
      syncDotFolders: true,
      twoStageRibbon: false,
      authMode: "loopback",
      remoteFolder: "Obsidian/box",
    });
    let saveCount = 0;
    let modalOpenedWithAutoCheck: boolean | null = null;
    let loopbackStarted = 0;

    const plugin = {
      settings,
      state: { "a.md": { remoteId: "1", remoteRev: "r", localMtime: 1, localSize: 1 } } as SyncState,
      pairStates: {} as Record<string, SyncState>,
      configState: {} as SyncState,
      access: new Map(),
      prepareSignInLink: async () => undefined,
      getPendingLoopbackUrl: () => "",
      startLoopbackSignIn: async () => {
        loopbackStarted++;
      },
      startSignIn: () => undefined,
      setAccessToken: () => undefined,
      openControlModal: (autoCheck: boolean) => {
        modalOpenedWithAutoCheck = autoCheck;
      },
      showLastReport: () => undefined,
      scheduleAutoSync: () => undefined,
      teamsOffer: () => "link",
      isTeams: () => false,
      saveAll: async () => {
        saveCount++;
      },
      sync: async () => undefined,
    };

    const tab = new GSyncSettingTab({} as never, plugin as never);
    tab.display();

    const getRows = () => (tab.containerEl as unknown as { rows: FakeSetting[] }).rows;
    const findRow = (name: string) => getRows().find((r) => r.name === name);

    // 验证核心中文设置项存在，且不含英文商业捐赠条目
    assert.ok(findRow("界面语言 / Language"));
    assert.ok(findRow("OAuth 授权模式"));
    assert.ok(findRow("Google Drive 云端目录"));
    assert.ok(findRow("同步隐藏目录与写作技能（如 .claude / .agents）"));
    assert.ok(findRow("左侧图标采用两段式点击（git-sync-kit 模式）"));
    assert.ok(findRow("单次删除数量熔断上限"));
    assert.equal(findRow("Support GSync"), undefined, "中文界面绝不渲染捐赠/商业推广行");

    // 交互 1：点击「🔍 检查云端差异」按钮打开预览面板
    const actionRow = findRow("快捷同步与差异预览")!;
    assert.ok(actionRow);
    actionRow.buttons[0].click();
    assert.equal(modalOpenedWithAutoCheck, true);

    // 交互 2：切换「同步隐藏目录与写作技能」与「两段式点击」开关
    const dotToggle = controlsBySetting.get(findRow("同步隐藏目录与写作技能（如 .claude / .agents）")!)![0];
    assert.equal(dotToggle._value, true);
    await dotToggle._onChange?.(false);
    assert.equal(settings.syncDotFolders, false);

    const ribbonToggle = controlsBySetting.get(findRow("左侧图标采用两段式点击（git-sync-kit 模式）")!)![0];
    assert.equal(ribbonToggle._value, false);
    await ribbonToggle._onChange?.(true);
    assert.equal(settings.twoStageRibbon, true);

    // 交互 3：在「Google Drive 云端目录」输入 Windows 反斜杠路径，验证自动归一化并清空旧 state
    const folderInput = controlsBySetting.get(findRow("Google Drive 云端目录")!)![0];
    await folderInput._onChange?.("  \\Obsidian\\小说主库\\\\  ");
    assert.equal(settings.remoteFolder, "Obsidian/小说主库");
    assert.deepEqual(plugin.state, {}, "切换云端目录后应自动清空旧 state 防止误删");

    // 交互 4：填写凭据后在 loopback 模式下点击「使用 Google 登录」触发 startLoopbackSignIn
    settings.clientId = "cid";
    settings.clientSecret = "csec";
    const statusRow = findRow("当前登录状态")!;
    statusRow.buttons[0].click();
    assert.equal(loopbackStarted, 1);

    // 交互 5：开启 .obsidian 配置同步开关，动态展开子选项
    const cfgToggle = controlsBySetting.get(findRow("同步 .obsidian 配置与已安装插件")!)![0];
    await cfgToggle._onChange?.(true);
    assert.equal(settings.configSync.enabled, true);
    assert.ok(findRow("核心设置与快捷键"), "开启配置同步后应重绘显示子开关");
    assert.ok(saveCount >= 4);
  } finally {
    FakeControl.prototype.setValue = origSetValue;
    FakeControl.prototype.onChange = origOnChange;
    FakeControl.prototype.addOption = origAddOption;
    FakeSetting.prototype.addToggle = origAddToggle;
    FakeSetting.prototype.addText = origAddText;
    FakeSetting.prototype.addDropdown = origAddDropdown;
  }
});

test("Windows '\\' 与 Linux '/' 跨平台路径归一化及简体中文进度提示测试", async () => {
  // 1) 纯函数路径归一化与安全隔离
  assert.equal(cleanPath(" \\Obsidian\\box\\\\子目录\\ "), "Obsidian/box/子目录");
  assert.equal(normalizeVaultPath("\\.claude\\skills\\V4_Workflow_Guardrails\\\\SKILL.md"), ".claude/skills/V4_Workflow_Guardrails/SKILL.md");
  assert.equal(isDotPath(".claude\\skills\\SKILL.md"), true);
  assert.equal(isDotPath("小说正文\\第一章.md"), false);
  assert.equal(underPrefix("小说正文\\第一卷\\第一章.md", "小说正文\\第一卷"), true);

  // Windows 反斜杠下的系统目录也必须 100% 严格拦截
  assert.equal(isExcluded(".obsidian\\workspace.json", [], ".obsidian", true), true);
  assert.equal(isExcluded("子目录\\.git\\config", [], ".obsidian", true), true);
  assert.equal(isExcluded(".trash\\旧稿.md", [], ".obsidian", true), true);
  assert.equal(isExcluded(".claude\\skills\\SKILL.md", [], ".obsidian", true), false);

  // 2) 模拟 Windows 端 adapter.list 返回 `\` 分隔符 -> 上传云端 -> Linux 端 `/` 分隔符完整拉取并双向收敛
  const winVault = createMockVault(
    {
      "小说正文\\第一章.md": "Windows 端写作正文",
      "设定\\飞船参数.md": "比冲 12000s",
      ".claude\\skills\\V4_Workflow_Guardrails\\SKILL.md": "跨平台技能规范",
      ".obsidian\\workspace.json": "win-layout",
      ".git\\HEAD": "ref: refs/heads/main",
    },
    { windowsSeparatorsInList: true }
  );
  const sharedCloud = createMockDrive({}, { rootExists: false });
  const winSettings = makeSettings({ remoteFolder: cleanPath("Obsidian\\box") });
  const winState: SyncState = {};

  const winPlan = await checkSyncPlan(winVault.app as never, sharedCloud.drive as never, winSettings, winState);
  assert.equal(winPlan.state, "ahead");
  assert.deepEqual(
    winPlan.items.map((i) => i.path),
    [
      ".claude/skills/V4_Workflow_Guardrails/SKILL.md",
      "小说正文/第一章.md",
      "设定/飞船参数.md",
    ],
    "Windows 反斜杠路径在计划阶段必须全部归一化为 POSIX 正斜杠"
  );

  const winSync = await runSync(winVault.app as never, sharedCloud.drive as never, winSettings, winState, noopHooks);
  assert.deepEqual(winSync.errors, []);
  assert.equal(winSync.uploaded, 3);

  // Linux LLM 端空库拉取
  const linuxVault = createMockVault({}, { windowsSeparatorsInList: false });
  const linuxState: SyncState = {};
  const linuxSync = await runSync(linuxVault.app as never, sharedCloud.drive as never, makeSettings(), linuxState, noopHooks);
  assert.deepEqual(linuxSync.errors, []);
  assert.equal(linuxSync.downloaded, 3);
  assert.equal(linuxVault.text("小说正文/第一章.md"), "Windows 端写作正文");
  assert.equal(linuxVault.text("设定/飞船参数.md"), "比冲 12000s");
  assert.equal(linuxVault.text(".claude/skills/V4_Workflow_Guardrails/SKILL.md"), "跨平台技能规范");
  assert.equal(linuxVault.text(".obsidian/workspace.json"), undefined);
  assert.equal(linuxVault.text(".git/HEAD"), undefined);

  // 3) SyncProgress 中文状态文案校验
  let now = 0;
  const prog = new SyncProgress(() => now, "zh");
  assert.equal(prog.text(), "GDrive 同步：正在准备同步…");
  prog.scan(2, 18);
  assert.equal(prog.text(), "GDrive 同步：正在扫描云端目录… 2 个文件夹，18 项");
  prog.files(1, 5);
  prog.transfer({ phase: "upload", path: "小说正文/第一章.md", bytes: 1048576, total: 2097152 });
  now = 1000;
  assert.match(prog.text(), /GDrive 同步：已检查 1\/5 项\n↑ 正在上传: 小说正文\/第一章\.md\n1\.0 \/ 2\.0 MiB · 50%/);
  assert.equal(prog.statusBarText(), "GDrive: 1/5 ↑50%");

  // 超长中文路径不得进入底部状态栏短文案，避免撑破 Obsidian 状态栏遮挡设置按钮
  prog.files(411, 1926);
  prog.transfer({
    phase: "hash",
    path: "backup/2026-12-02_095500_聚变超导路径重构前/设定/科技/能源/场反位形聚变 FRC.md",
    bytes: 0,
    total: 1024,
  });
  assert.equal(prog.statusBarText(), "GDrive: 411/1926 · 校验");
  assert.ok(!prog.statusBarText().includes("backup/"));
  assert.ok(prog.text().includes("场反位形聚变 FRC.md"));
});

test("regression: checkSyncPlan & runSync never invoke new TFile() without arguments (real Obsidian 1.13.x compat)", async () => {
  const v = createMockVault(
    {
      "小说正文/第一章.md": "正文内容",
      "设定\\飞船.md": "设定内容",
      ".claude/skills/V4_Workflow_Guardrails/SKILL.md": "技能内容",
    },
    { windowsSeparatorsInList: true }
  );
  const d = createMockDrive({}, { rootExists: false });
  const state: SyncState = {};
  const g = globalThis as { __strictTFileCtor?: boolean };
  g.__strictTFileCtor = true;
  try {
    const plan = await checkSyncPlan(v.app as never, d.drive as never, makeSettings(), state);
    assert.equal(plan.ok, true, plan.error ?? "");
    assert.equal(plan.state, "ahead");
    assert.deepEqual(
      plan.items.map((i) => i.path),
      [".claude/skills/V4_Workflow_Guardrails/SKILL.md", "小说正文/第一章.md", "设定/飞船.md"]
    );
    const syncRes = await runSync(v.app as never, d.drive as never, makeSettings(), state, noopHooks);
    assert.deepEqual(syncRes.errors, []);
    assert.equal(syncRes.uploaded, 3);
  } finally {
    delete g.__strictTFileCtor;
  }
});
