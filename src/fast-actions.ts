import { App, Platform, TFile } from "obsidian";
import { DriveClient, RemoteFile } from "./drive";
import type { GSyncSettings } from "./settings";
import { CacheStore } from "./remote-cache";
import {
  isDotPath,
  isExcluded,
  normalizeVaultPath,
  parseExcludes,
  safeRandomId,
  SyncState,
} from "./sync";
import { assertLocalUnchanged } from "./local-files";
import { driveTimeToMs, earliest, msToDriveTime, remoteCreatedText, remoteCreatedTime, usableCreatedTime } from "./modified-time";
import { hashLocalFile, validSha256 } from "./checksum";

const rev = (f: RemoteFile) => f.md5Checksum ?? f.modifiedTime;

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function makeConflictCopyPath(path: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const base = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  return `${dir}${base} (conflict ${stamp})${ext}`;
}

export interface SingleFileSyncResult {
  path: string;
  action: "uploaded" | "downloaded" | "conflict" | "up-to-date";
  conflictCopy?: string;
  elapsedMs: number;
}

/**
 * ⚡ Instant single-file bidirectional sync (~0.5s, zero full-vault scan).
 * Checks only the active file against its Drive counterpart, preserves conflict copies on dual edits,
 * updates `state[path]`, and keeps `remote-cache.json` synchronized if present.
 */
export async function syncSingleFile(
  app: App,
  drive: DriveClient,
  settings: GSyncSettings,
  state: SyncState,
  rawPath: string,
  opts: { remoteCache?: CacheStore; cacheKey?: string } = {}
): Promise<SingleFileSyncResult> {
  const started = Date.now();
  const vault = app.vault;
  const path = normalizeVaultPath(rawPath);
  const rules = parseExcludes(settings.excludes);
  const allowDotFiles = !!settings.syncDotFolders;

  if (!path || isExcluded(path, rules, vault.configDir, allowDotFiles)) {
    throw new Error(`该文件被排除规则或系统隔离目录跳过，无法单独同步：${rawPath}`);
  }
  const before = await vault.adapter.stat(path);
  if (!before || before.type !== "file") {
    throw new Error(`本地文件不存在：${path}`);
  }
  const maxBytes = Math.max(0, settings.maxFileSizeMB) * 1024 * 1024;
  if (maxBytes > 0 && before.size > maxBytes) {
    throw new Error(`文件超出单文件大小上限 (${settings.maxFileSizeMB} MB)：${path}`);
  }

  const readLocal = async (): Promise<ArrayBuffer> => {
    if (!isDotPath(path)) {
      const f = vault.getAbstractFileByPath(path);
      if (f instanceof TFile) return vault.readBinary(f);
    }
    return vault.adapter.readBinary(path);
  };

  const ensureParentDir = async (targetPath: string) => {
    const parts = targetPath.split("/").slice(0, -1);
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (!(await vault.adapter.exists(cur))) await vault.adapter.mkdir(cur);
    }
  };

  const writeLocal = async (targetPath: string, data: ArrayBuffer, mtime?: number, ctime?: number) => {
    const times: { mtime?: number; ctime?: number } = {};
    if (mtime !== undefined) times.mtime = mtime;
    if (ctime !== undefined) times.ctime = ctime;
    const wOpts = Object.keys(times).length ? times : undefined;
    if (isDotPath(targetPath)) {
      await ensureParentDir(targetPath);
      await vault.adapter.writeBinary(targetPath, data, wOpts);
      return;
    }
    const existing = vault.getAbstractFileByPath(targetPath);
    if (existing instanceof TFile) {
      await vault.modifyBinary(existing, data, wOpts);
    } else {
      await ensureParentDir(targetPath);
      await vault.createBinary(targetPath, data, wOpts);
    }
  };

  const cacheKey = opts.cacheKey ?? "main";
  const cached = opts.remoteCache ? await opts.remoteCache.load(cacheKey) : null;

  const ensureParentFolderOnDrive = async (targetPath: string): Promise<string> => {
    const parts = targetPath.split("/").slice(0, -1);
    const parentRel = parts.join("/");
    if (cached?.folders[parentRel]) return cached.folders[parentRel];
    const rootId = cached?.rootId ?? (await drive.ensureFolderPath(settings.remoteFolder, { create: true }));
    let parentId = rootId;
    let cur = "";
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (cached?.folders[cur]) {
        parentId = cached.folders[cur];
        continue;
      }
      parentId = await drive.ensureChildFolder(parentId, seg, true);
      if (cached) cached.folders[cur] = parentId;
    }
    return parentId;
  };

  const recordSync = async (targetPath: string, r: RemoteFile) => {
    const st = await vault.adapter.stat(targetPath);
    if (!st) return;
    const remoteCtime = remoteCreatedText(r);
    state[targetPath] = {
      remoteId: r.id,
      remoteRev: rev(r),
      localMtime: st.mtime,
      localSize: st.size,
      ...(r.modifiedTime ? { remoteTime: r.modifiedTime } : {}),
      ...(remoteCtime ? { remoteCtime } : {}),
    };
    if (cached && opts.remoteCache) {
      if (cached.files[targetPath] && cached.files[targetPath].id !== r.id && cached.duplicates?.[targetPath]?.some((d) => d.id === r.id)) {
        cached.duplicates[targetPath] = cached.duplicates[targetPath].map((d) => (d.id === r.id ? r : d));
      } else {
        cached.files[targetPath] = r;
      }
      await opts.remoteCache.save(cacheKey, cached);
    }
  };

  const s = state[path];
  let remote: RemoteFile | null = null;
  if (s?.remoteId) {
    const st = await drive.fileStatus(s.remoteId);
    if (st.exists && !st.trashed) {
      remote = await drive.getFile(s.remoteId);
    }
  } else {
    // Not in local state yet: check parent folder on Drive by exact filename to avoid creating duplicates.
    const parentId = await ensureParentFolderOnDrive(path);
    const fileName = path.split("/").pop() as string;
    const children = await drive.listChildren(parentId);
    const match = children.find((f) => f.name === fileName && !f.mimeType.startsWith("application/vnd.google-apps."));
    if (match) remote = match;
  }

  const localCtime = s?.ctimeFromDownload ? undefined : usableCreatedTime(before.ctime);

  if (remote) {
    const lChanged = !s || before.mtime !== s.localMtime || before.size !== s.localSize;
    const rChanged = !s || rev(remote) !== s.remoteRev || remote.id !== s.remoteId;

    if (!lChanged && !rChanged) {
      return { path, action: "up-to-date", elapsedMs: Date.now() - started };
    }

    if (lChanged && !rChanged) {
      const data = await readLocal();
      await assertLocalUnchanged(vault.adapter, path, before);
      const sentCtime = earliest(localCtime, remoteCreatedTime(remote));
      const updated = await drive.updateFile(remote.id, data, msToDriveTime(before.mtime), msToDriveTime(sentCtime));
      await recordSync(path, updated);
      return { path, action: "uploaded", elapsedMs: Date.now() - started };
    }

    if (!lChanged && rChanged) {
      const data = await drive.download(remote.id);
      const remoteCtime = remoteCreatedTime(remote);
      const ctime = remoteCtime === undefined ? undefined : earliest(localCtime, remoteCtime);
      await writeLocal(path, data, driveTimeToMs(remote.modifiedTime), ctime);
      await recordSync(path, remote);
      return { path, action: "downloaded", elapsedMs: Date.now() - started };
    }

    // Both sides changed (or first time seeing both without state): compare hash / bytes before declaring conflict.
    const remoteSize = /^\d+$/.test(remote.size ?? "") ? Number(remote.size) : NaN;
    if (Number.isSafeInteger(remoteSize) && before.size === remoteSize && validSha256(remote.sha256Checksum)) {
      const digest = await hashLocalFile(vault.adapter, path);
      await assertLocalUnchanged(vault.adapter, path, before);
      if (digest === remote.sha256Checksum.toLowerCase()) {
        await recordSync(path, remote);
        return { path, action: "up-to-date", elapsedMs: Date.now() - started };
      }
    }

    const [ld, rd] = await Promise.all([readLocal(), drive.download(remote.id)]);
    await assertLocalUnchanged(vault.adapter, path, before);
    if (sameBytes(ld, rd)) {
      await recordSync(path, remote);
      return { path, action: "up-to-date", elapsedMs: Date.now() - started };
    }

    // Keep both versions: local keeps original path, remote saved alongside as "(conflict ...)" copy.
    let cPath = makeConflictCopyPath(path);
    while (await vault.adapter.exists(cPath)) {
      const suffix = "-" + safeRandomId().slice(0, 8);
      const dot = cPath.lastIndexOf(".");
      cPath = dot > cPath.lastIndexOf("/") ? cPath.slice(0, dot) + suffix + cPath.slice(dot) : cPath + suffix;
    }
    const remoteMtime = driveTimeToMs(remote.modifiedTime);
    const remoteCtime = remoteCreatedTime(remote);
    await writeLocal(cPath, rd, remoteMtime, remoteCtime);
    const parentId = await ensureParentFolderOnDrive(cPath);
    const cRemote = await drive.createFile(
      cPath.split("/").pop() as string,
      parentId,
      rd,
      msToDriveTime(remoteMtime),
      msToDriveTime(remoteCtime)
    );
    await recordSync(cPath, cRemote);

    const updated = await drive.updateFile(
      remote.id,
      ld,
      msToDriveTime(before.mtime),
      msToDriveTime(earliest(localCtime, remoteCtime))
    );
    await recordSync(path, updated);
    return { path, action: "conflict", conflictCopy: cPath, elapsedMs: Date.now() - started };
  }

  // Brand-new file on Drive
  const data = await readLocal();
  await assertLocalUnchanged(vault.adapter, path, before);
  const parentId = await ensureParentFolderOnDrive(path);
  const created = await drive.createFile(
    path.split("/").pop() as string,
    parentId,
    data,
    msToDriveTime(before.mtime),
    msToDriveTime(localCtime)
  );
  await recordSync(path, created);
  return { path, action: "uploaded", elapsedMs: Date.now() - started };
}

export interface DedupeReport {
  dryRun: boolean;
  scannedFolders: number;
  scannedFiles: number;
  identicalDuplicateFiles: number;
  trashedFiles: number;
  duplicateFoldersFound: number;
  trashedEmptyFolders: number;
  skippedDifferentContent: string[];
  errors: string[];
  sampleDuplicates: string[];
  elapsedMs: number;
}

/**
 * 🧹 100% safe Google Drive duplicate cleanup (trash-only, recoverable for 30 days).
 * - NEVER trashes any file whose md5Checksum differs from the kept canonical file.
 * - Prefers keeping the exact remoteId recorded in `state[path]`.
 * - Only trashes secondary duplicate folders AFTER verifying they are 100% empty.
 */
export async function dedupeDriveFolder(
  drive: DriveClient,
  state: SyncState,
  remotePath: string,
  opts: {
    dryRun: boolean;
    includeHidden?: boolean;
    configDir?: string;
    remoteCache?: CacheStore;
    cacheKey?: string;
    onProgress?: (msg: string) => void;
  }
): Promise<DedupeReport> {
  const started = Date.now();
  const configDir = opts.configDir ?? ".obsidian";
  const allowDotFiles = opts.includeHidden !== false;
  const rootId = await drive.ensureFolderPath(remotePath, { create: false });

  let scannedFolders = 0;
  const tree = await drive.listTree(rootId, {
    includeHidden: allowDotFiles,
    concurrency: Platform.isMobile ? 4 : 10,
    skip: (rel) => isExcluded(rel, [], configDir, allowDotFiles),
    progress: (folders, items) => {
      scannedFolders = folders;
      opts.onProgress?.(`正在扫描云端重复项… ${folders} 个文件夹 / ${items} 项`);
    },
  });

  const toTrashFiles: { path: string; id: string }[] = [];
  const skippedDifferentContent: string[] = [];

  for (const [path, extras] of tree.duplicates ?? []) {
    const primary = tree.files.get(path);
    if (!primary) continue;
    const allCopies = [primary, ...extras];
    const trackedId = state[path]?.remoteId;
    const kept = (trackedId ? allCopies.find((f) => f.id === trackedId) : undefined) ?? primary;

    for (const copy of allCopies) {
      if (copy.id === kept.id) continue;
      if (kept.md5Checksum && copy.md5Checksum && kept.md5Checksum.toLowerCase() === copy.md5Checksum.toLowerCase()) {
        toTrashFiles.push({ path, id: copy.id });
      } else {
        skippedDifferentContent.push(path);
      }
    }
  }

  const extraFolderEntries = [...(tree.extraFolders?.entries() ?? [])];
  const errors: string[] = [];
  let trashedFiles = 0;
  let trashedEmptyFolders = 0;

  if (!opts.dryRun) {
    // 1) Trash byte-identical duplicate file copies with bounded concurrency (8 workers)
    let idx = 0;
    const workerCount = Math.min(8, toTrashFiles.length);
    const trashWorker = async () => {
      while (idx < toTrashFiles.length) {
        const item = toTrashFiles[idx++];
        try {
          await drive.trash(item.id);
          trashedFiles++;
          if (trashedFiles % 25 === 0 || trashedFiles === toTrashFiles.length) {
            opts.onProgress?.(`正在将相同重复文件移入云端回收站：${trashedFiles}/${toTrashFiles.length}`);
          }
        } catch (e) {
          errors.push(`${item.path} (${item.id}): ${(e as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, trashWorker));

    // 2) Trash ONLY verified-empty secondary duplicate folders (deepest paths first so child folders clear before parents)
    extraFolderEntries.sort(([, pathA], [, pathB]) => pathB.split("/").length - pathA.split("/").length);
    for (const [folderId, folderPath] of extraFolderEntries) {
      try {
        const children = await drive.listChildren(folderId);
        if (children.length === 0) {
          await drive.trash(folderId);
          trashedEmptyFolders++;
          if (trashedEmptyFolders % 20 === 0) {
            opts.onProgress?.(`正在清理已清空的重复目录：${trashedEmptyFolders}/${extraFolderEntries.length}`);
          }
        }
      } catch (e) {
        errors.push(`目录 ${folderPath} (${folderId}): ${(e as Error).message}`);
      }
    }

    // Invalidate remote-cache so next sync captures the brand-new clean single-folder tree
    if (opts.remoteCache) {
      await opts.remoteCache.save(opts.cacheKey ?? "main", null);
    }
  }

  return {
    dryRun: opts.dryRun,
    scannedFolders,
    scannedFiles: tree.files.size + toTrashFiles.length + skippedDifferentContent.length,
    identicalDuplicateFiles: toTrashFiles.length,
    trashedFiles,
    duplicateFoldersFound: extraFolderEntries.length,
    trashedEmptyFolders,
    skippedDifferentContent: Array.from(new Set(skippedDifferentContent)),
    errors,
    sampleDuplicates: toTrashFiles.slice(0, 30).map((f) => f.path),
    elapsedMs: Date.now() - started,
  };
}
