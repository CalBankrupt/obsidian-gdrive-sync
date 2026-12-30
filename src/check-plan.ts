import { Platform } from "obsidian";
import type { App, TFile } from "obsidian";
import { DriveClient, MissingFolderError, RemoteFile, RemoteTree } from "./drive";
import type { GSyncSettings } from "./settings";
import { CacheStore, listRemote } from "./remote-cache";
import {
  collectLocalFiles,
  DEFAULT_DELETION_LIMIT,
  isExcluded,
  normalizeVaultPath,
  parseExcludes,
  SyncRecord,
  SyncScope,
  SyncState,
  underPrefix,
} from "./sync";
import { hashLocalFile, validSha256 } from "./checksum";

/**
 * git-sync-kit 风格的状态语义（箭头方向 = 数据流向：↓ 往本地拿，↑ 往外送）
 */
export type SyncCheckState = "latest" | "ahead" | "stale" | "diverged" | "conflict" | "error";

export type PlanAction =
  | "upload-new"
  | "upload-edit"
  | "download-new"
  | "download-edit"
  | "delete-remote"
  | "delete-local"
  | "conflict"
  | "skipped-size";

export interface PlanItem {
  path: string;
  action: PlanAction;
}

export interface SyncPlanReport {
  ok: boolean;
  state: SyncCheckState;
  checkedAt: string;
  remoteFolderExists: boolean;
  counts: {
    uploadNew: number;
    uploadEdit: number;
    downloadNew: number;
    downloadEdit: number;
    deleteRemote: number;
    deleteLocal: number;
    conflicts: number;
    skippedSize: number;
  };
  holdDeletions: boolean;
  holdReason?: string;
  message: string;
  items: PlanItem[];
  truncated: boolean;
  error?: string;
}

const rev = (f: RemoteFile) => f.md5Checksum ?? f.modifiedTime;

export const ACTION_LABELS_ZH: Record<PlanAction, string> = {
  "upload-new": "↑ 新增上传",
  "upload-edit": "↑ 修改上传",
  "download-new": "↓ 云端新增",
  "download-edit": "↓ 云端更新",
  "delete-remote": "🗑 云端回收",
  "delete-local": "🗑 本地回收",
  conflict: "⚡ 双端冲突",
  "skipped-size": "⏭ 超限跳过",
};

export const STATE_BADGES_ZH: Record<SyncCheckState, { icon: string; title: string }> = {
  latest: { icon: "✓", title: "已是最新（本地与云端一致）" },
  ahead: { icon: "↑", title: "本地有新改动待上传" },
  stale: { icon: "↓", title: "Google Drive 有新改动待下载" },
  diverged: { icon: "⇅", title: "本地与云端均有待同步改动" },
  conflict: { icon: "⚡", title: "检测到双端修改冲突或删除保护拦截" },
  error: { icon: "✗", title: "检查失败" },
};

/**
 * 100% 只读检查：对比本地工作区与 Google Drive 云端目录，计算即将发生的动作清单。
 * 遵循 git-sync-kit SPEC 规范：check 永远不创建远端目录、不修改任何文件、不改写 state。
 */
export async function checkSyncPlan(
  app: App,
  drive: DriveClient,
  settings: GSyncSettings,
  state: SyncState,
  scope: SyncScope = { localPrefix: "", remotePath: settings.remoteFolder, otherPrefixes: [], readOnly: false },
  opts: { remoteCache?: CacheStore; cacheKey?: string; fullListing?: boolean; maxItems?: number } = {}
): Promise<SyncPlanReport> {
  const vault = app.vault;
  const prefix = normalizeVaultPath(scope.localPrefix);
  const inScope = (path: string) => underPrefix(path, prefix) && !scope.otherPrefixes.some((o) => o && underPrefix(path, o));
  const toVault = (rel: string) => (prefix ? (rel ? `${prefix}/${rel}` : prefix) : rel);
  const maxBytes = Math.max(0, settings.maxFileSizeMB) * 1024 * 1024;
  const rules = parseExcludes(settings.excludes);
  const configDir = vault.configDir;
  const allowDotFiles = !!settings.syncDotFolders;

  const counts = {
    uploadNew: 0,
    uploadEdit: 0,
    downloadNew: 0,
    downloadEdit: 0,
    deleteRemote: 0,
    deleteLocal: 0,
    conflicts: 0,
    skippedSize: 0,
  };

  const readOnlyStore: CacheStore | undefined = opts.remoteCache
    ? {
        load: async (k) => {
          const cached = await opts.remoteCache?.load(k);
          return cached ? (JSON.parse(JSON.stringify(cached)) as typeof cached) : null;
        },
        save: async () => {
          /* dry-run check never mutates remote cache */
        },
      }
    : undefined;

  try {
    let remoteFolderExists = true;
    const remote = new Map<string, RemoteFile>();
    try {
      const rootId = await drive.ensureFolderPath(scope.remotePath, { create: false });
      const listing = await listRemote(drive, rootId, {
        skip: (rel) => {
          const path = toVault(rel);
          return isExcluded(path, rules, configDir, allowDotFiles) || !inScope(path);
        },
        store: readOnlyStore,
        key: opts.cacheKey ?? "main",
        filterKey: JSON.stringify([prefix, [...scope.otherPrefixes].sort(), rules, configDir, allowDotFiles]),
        fullListing: opts.fullListing,
        includeHidden: allowDotFiles,
        listConcurrency: Platform.isMobile ? 4 : 10,
      });
      const listed: RemoteTree = listing.tree;
      for (const [rel, f] of listed.files) remote.set(toVault(rel), f);
      for (const [rel, extras] of listed.duplicates ?? []) {
        const path = toVault(rel);
        const s = state[path];
        if (!s || remote.get(path)?.id === s.remoteId) continue;
        const mine = extras.find((f) => f.id === s.remoteId);
        if (mine) remote.set(path, mine);
      }
    } catch (e) {
      const hasHistory = Object.keys(state).some(inScope);
      if (e instanceof MissingFolderError && !hasHistory) {
        // 首次同步且云端目标文件夹尚未创建：保持零写入，视远端为空目录计算即将上传的本地文件
        remoteFolderExists = false;
      } else {
        throw e;
      }
    }

    const local = await collectLocalFiles(vault, inScope, rules, configDir, allowDotFiles, prefix);
    const localChangedSince = async (f: TFile, s: SyncRecord): Promise<boolean> => {
      if (f.stat.mtime === s.localMtime && f.stat.size === s.localSize) return false;
      const st = await vault.adapter.stat(f.path);
      if (!st) return true;
      return st.mtime !== s.localMtime || st.size !== s.localSize;
    };

    const paths = Array.from(
      new Set([...local.keys(), ...[...remote.keys()].filter(inScope), ...Object.keys(state).filter(inScope)])
    ).sort();

    const allItems: PlanItem[] = [];
    for (const path of paths) {
      if (isExcluded(path, rules, configDir, allowDotFiles)) continue;
      const l = local.get(path);
      const r = remote.get(path);
      if (maxBytes > 0 && ((l && l.stat.size > maxBytes) || (r && Number(r.size ?? 0) > maxBytes))) {
        counts.skippedSize++;
        allItems.push({ path, action: "skipped-size" });
        continue;
      }
      const s = state[path];

      if (l && r) {
        if (!s) {
          // 首次在双端同时看到同名文件：若有 SHA-256 且大小一致，可直接比对哈希判断内容是否一致
          let same = false;
          const remoteSize = /^\d+$/.test(r.size ?? "") ? Number(r.size) : NaN;
          if (Number.isSafeInteger(remoteSize) && l.stat.size === remoteSize && validSha256(r.sha256Checksum)) {
            try {
              const digest = await hashLocalFile(vault.adapter, path);
              same = digest === r.sha256Checksum.toLowerCase();
            } catch {
              same = false;
            }
          }
          if (!same) {
            counts.conflicts++;
            allItems.push({ path, action: "conflict" });
          }
          continue;
        }
        const lChanged = await localChangedSince(l, s);
        const rChanged = rev(r) !== s.remoteRev || r.id !== s.remoteId;
        if (lChanged && rChanged) {
          // 双端元数据都变了，但若内容完全相同则不算冲突
          let same = false;
          const remoteSize = /^\d+$/.test(r.size ?? "") ? Number(r.size) : NaN;
          if (Number.isSafeInteger(remoteSize) && l.stat.size === remoteSize && validSha256(r.sha256Checksum)) {
            try {
              const digest = await hashLocalFile(vault.adapter, path);
              same = digest === r.sha256Checksum.toLowerCase();
            } catch {
              same = false;
            }
          }
          if (!same) {
            counts.conflicts++;
            allItems.push({ path, action: "conflict" });
          }
        } else if (lChanged && !scope.readOnly) {
          counts.uploadEdit++;
          allItems.push({ path, action: "upload-edit" });
        } else if (rChanged || (lChanged && scope.readOnly)) {
          counts.downloadEdit++;
          allItems.push({ path, action: "download-edit" });
        }
      } else if (l && !r) {
        if (s && settings.propagateDeletes && !(await localChangedSince(l, s))) {
          counts.deleteLocal++;
          allItems.push({ path, action: "delete-local" });
        } else if (!scope.readOnly) {
          counts.uploadNew++;
          allItems.push({ path, action: "upload-new" });
        }
      } else if (!l && r) {
        if (s && settings.propagateDeletes && rev(r) === s.remoteRev && !scope.readOnly) {
          if (!(await vault.adapter.exists(path))) {
            counts.deleteRemote++;
            allItems.push({ path, action: "delete-remote" });
          }
        } else {
          counts.downloadNew++;
          allItems.push({ path, action: "download-new" });
        }
      }
    }

    const plannedDeletes = counts.deleteLocal + counts.deleteRemote;
    const rawLimit = Number(settings.maxDeletesPerSync ?? DEFAULT_DELETION_LIMIT);
    const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : DEFAULT_DELETION_LIMIT;
    const emptyLocal = counts.deleteRemote > 1 && local.size === 0;
    const emptyRemote = counts.deleteLocal > 1 && ![...remote.keys()].some(inScope);
    const holdDeletions = plannedDeletes > 0 && ((limit > 0 && plannedDeletes > limit) || emptyLocal || emptyRemote);
    const holdReason = !holdDeletions
      ? undefined
      : emptyLocal
      ? "本地目录为空，已触发防清空保护"
      : emptyRemote
      ? "云端目录为空，已触发防清空保护"
      : `待删除 ${plannedDeletes} 项超过单次删除上限 (${limit})`;

    const totalUp = counts.uploadNew + counts.uploadEdit + counts.deleteRemote;
    const totalDown = counts.downloadNew + counts.downloadEdit + counts.deleteLocal;

    let checkState: SyncCheckState = "latest";
    if (counts.conflicts > 0 || holdDeletions) checkState = "conflict";
    else if (totalUp > 0 && totalDown > 0) checkState = "diverged";
    else if (totalUp > 0) checkState = "ahead";
    else if (totalDown > 0) checkState = "stale";

    const msgParts: string[] = [];
    if (counts.uploadNew + counts.uploadEdit > 0) msgParts.push(`↑ 待上传 ${counts.uploadNew + counts.uploadEdit} 项`);
    if (counts.downloadNew + counts.downloadEdit > 0) msgParts.push(`↓ 待下载 ${counts.downloadNew + counts.downloadEdit} 项`);
    if (plannedDeletes > 0) msgParts.push(`🗑 待回收 ${plannedDeletes} 项`);
    if (counts.conflicts > 0) msgParts.push(`⚡ 冲突 ${counts.conflicts} 项`);
    if (!remoteFolderExists) msgParts.push(`（首次同步将自动创建云端目录 ${scope.remotePath}）`);
    if (holdReason) msgParts.push(`（⚠ ${holdReason}）`);

    const maxItems = opts.maxItems ?? 200;
    const truncated = allItems.length > maxItems;

    return {
      ok: true,
      state: checkState,
      checkedAt: new Date().toISOString(),
      remoteFolderExists,
      counts,
      holdDeletions,
      holdReason,
      message: msgParts.length ? msgParts.join(" · ") : "本地与 Google Drive 完全一致，无需同步。",
      items: truncated ? allItems.slice(0, maxItems) : allItems,
      truncated,
    };
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      state: "error",
      checkedAt: new Date().toISOString(),
      remoteFolderExists: false,
      counts,
      holdDeletions: false,
      message: `检查失败：${errMsg}`,
      items: [],
      truncated: false,
      error: errMsg,
    };
  }
}
