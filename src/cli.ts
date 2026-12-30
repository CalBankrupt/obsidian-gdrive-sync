/* global process, require, module -- Node.js CLI runtime */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodeHttp from "node:http";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Platform } from "obsidian";
import { PendingAuth, refreshAccessToken } from "./auth";
import { ACTION_LABELS_ZH, checkSyncPlan, PlanAction, PlanItem, STATE_BADGES_ZH, SyncCheckState, SyncPlanReport } from "./check-plan";
import { createCliApp } from "./cli-adapter";
import { ConfigSyncResult, DEFAULT_CONFIG_SYNC, runConfigSync } from "./config-sync";
import { startDesktopLoopbackAuth } from "./desktop-loopback-auth";
import { DriveClient, isSharedDrivePath } from "./drive";
import { dedupeDriveFolder } from "./fast-actions";
import { CacheStore, RemoteCache } from "./remote-cache";
import { cleanPath, DEFAULT_SETTINGS, FolderPair, GSyncSettings } from "./settings";
import { ALWAYS_EXCLUDED_DOTS, runSync, SyncResult, SyncScope, SyncState, syncWideWarnings, underPrefix } from "./sync";
import { normalizeTransferChunkSizeMiB } from "./transfer-settings";

// CLI always executes in desktop mode on Windows 10/11, Linux, and macOS.
Object.assign(Platform as unknown as Record<string, unknown>, {
  isMobile: false,
  isMobileApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isDesktopApp: true,
});

export const CLI_VERSION = "1.4.0";
const PLUGIN_ID = "gsync";
const DEFAULT_LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours

export interface StoredPluginData {
  settings?: Partial<GSyncSettings>;
  state?: SyncState;
  pairStates?: Record<string, SyncState>;
  configState?: SyncState;
  syncInProgress?: boolean;
  pendingAuth?: PendingAuth | null;
}

export type EnvMap = Record<string, string | undefined>;

function getErrCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  cwd?: string;
  env?: EnvMap;
}

export interface ParsedCliArgs {
  command: "check" | "sync" | "auth" | "dedupe" | "help" | "version";
  vault?: string;
  configDir: string;
  json: boolean;
  full: boolean;
  allowDeletions: boolean;
  apply: boolean;
  quiet: boolean;
  noBrowser: boolean;
  clientId?: string;
  clientSecret?: string;
  remoteFolder?: string;
  timeoutSec?: number;
  unknownFlags: string[];
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  let command: ParsedCliArgs["command"] | null = null;
  let vault: string | undefined;
  let configDir = ".obsidian";
  let json = false;
  let full = false;
  let allowDeletions = false;
  let apply = false;
  let quiet = false;
  let noBrowser = false;
  let clientId: string | undefined;
  let clientSecret: string | undefined;
  let remoteFolder: string | undefined;
  let timeoutSec: number | undefined;
  const unknownFlags: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h" || arg === "help") {
      command = "help";
      continue;
    }
    if (arg === "--version" || arg === "-v" || arg === "version") {
      command = "version";
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--full") {
      full = true;
      continue;
    }
    if (arg === "--allow-deletions") {
      allowDeletions = true;
      continue;
    }
    if (arg === "--apply") {
      apply = true;
      continue;
    }
    if (arg === "--dry-run") {
      apply = false;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
      continue;
    }
    if (arg === "--no-browser") {
      noBrowser = true;
      continue;
    }
    if (arg === "--vault" || arg === "-C") {
      vault = argv[++i];
      continue;
    }
    if (arg.startsWith("--vault=")) {
      vault = arg.slice("--vault=".length);
      continue;
    }
    if (arg === "--config-dir") {
      configDir = argv[++i] || ".obsidian";
      continue;
    }
    if (arg.startsWith("--config-dir=")) {
      configDir = arg.slice("--config-dir=".length) || ".obsidian";
      continue;
    }
    if (arg === "--client-id") {
      clientId = argv[++i];
      continue;
    }
    if (arg.startsWith("--client-id=")) {
      clientId = arg.slice("--client-id=".length);
      continue;
    }
    if (arg === "--client-secret") {
      clientSecret = argv[++i];
      continue;
    }
    if (arg.startsWith("--client-secret=")) {
      clientSecret = arg.slice("--client-secret=".length);
      continue;
    }
    if (arg === "--remote-folder") {
      remoteFolder = argv[++i];
      continue;
    }
    if (arg.startsWith("--remote-folder=")) {
      remoteFolder = arg.slice("--remote-folder=".length);
      continue;
    }
    if (arg === "--timeout") {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
      continue;
    }
    if (arg.startsWith("--timeout=")) {
      const n = Number(arg.slice("--timeout=".length));
      if (Number.isFinite(n) && n > 0) timeoutSec = n;
      continue;
    }
    if (arg.startsWith("-")) {
      unknownFlags.push(arg);
      continue;
    }
    if (!command && (arg === "check" || arg === "sync" || arg === "auth" || arg === "dedupe")) {
      command = arg;
      continue;
    }
    unknownFlags.push(arg);
  }

  return {
    command: command ?? "help",
    vault,
    configDir,
    json,
    full,
    allowDeletions,
    apply,
    quiet,
    noBrowser,
    clientId,
    clientSecret,
    remoteFolder,
    timeoutSec,
    unknownFlags,
  };
}

/**
 * Resolves the target vault root directory.
 * When `--vault` is omitted, walks upward from `cwd` looking for `<dir>/.obsidian/plugins/gsync/data.json`;
 * falls back to `cwd` if none is found.
 */
export function resolveVaultRoot(explicitVault?: string, cwd = process.cwd(), configDir = ".obsidian"): string {
  const startDir = nodePath.resolve(cwd);
  if (explicitVault && explicitVault.trim()) {
    return nodePath.resolve(startDir, explicitVault.trim());
  }

  let current = startDir;
  for (;;) {
    const candidate = nodePath.join(current, configDir, "plugins", PLUGIN_ID, "data.json");
    if (existsSync(candidate)) {
      return current;
    }
    const parent = nodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return startDir;
}

export function getPluginDir(vaultRoot: string, configDir = ".obsidian"): string {
  return nodePath.join(nodePath.resolve(vaultRoot), configDir, "plugins", PLUGIN_ID);
}

/**
 * Atomically writes JSON data to `filePath` via a sibling temporary file + fsync + rename.
 * Ensures `data.json` and `remote-cache.json` are never corrupted on power loss or interruption.
 */
export async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  const target = nodePath.resolve(filePath);
  const dir = nodePath.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${target}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  const serialized = JSON.stringify(payload, null, 2) + "\n";

  let renamed = false;
  try {
    const fh = await fsp.open(tmpPath, "w");
    try {
      await fh.writeFile(serialized, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }

    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(tmpPath, target);
        renamed = true;
        break;
      } catch (e) {
        const code = getErrCode(e);
        if (attempt < 3 && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
          await new Promise<void>((r) => setTimeout(r, 30 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
  } finally {
    if (!renamed) {
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export interface LockMetadata {
  pid: number;
  hostname: string;
  startedAt: number;
  token: string;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = getErrCode(e);
    if (code === "EPERM") return true;
    return false;
  }
}

/**
 * Acquires an exclusive `.sync.lock` file in the plugin directory.
 * Automatically detects and cleans up stale locks left behind by crashed processes.
 */
export async function acquireSyncLock(
  lockPath: string,
  opts: { staleMs?: number } = {}
): Promise<{ release: () => Promise<void>; lockPath: string }> {
  const resolvedLock = nodePath.resolve(lockPath);
  await fsp.mkdir(nodePath.dirname(resolvedLock), { recursive: true });
  const staleMs = opts.staleMs ?? (Number(process.env.GSYNC_LOCK_STALE_MS) || DEFAULT_LOCK_STALE_MS);
  const myMeta: LockMetadata = {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: Date.now(),
    token: randomUUID(),
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fh = await fsp.open(resolvedLock, "wx");
      try {
        await fh.writeFile(JSON.stringify(myMeta, null, 2) + "\n", "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }

      let released = false;
      const onProcessExit = () => {
        if (released) return;
        try {
          const raw = readFileSync(resolvedLock, "utf8");
          const parsed = JSON.parse(raw) as Partial<LockMetadata>;
          if (parsed.token === myMeta.token) {
            unlinkSync(resolvedLock);
          }
        } catch {
          /* ignore exit cleanup errors */
        }
      };
      process.once("exit", onProcessExit);

      return {
        lockPath: resolvedLock,
        release: async () => {
          if (released) return;
          released = true;
          process.removeListener("exit", onProcessExit);
          try {
            const raw = await fsp.readFile(resolvedLock, "utf8");
            const parsed = JSON.parse(raw) as Partial<LockMetadata>;
            if (parsed.token === myMeta.token) {
              await fsp.rm(resolvedLock, { force: true });
            }
          } catch {
            /* already removed */
          }
        },
      };
    } catch (e) {
      const code = getErrCode(e);
      if (code !== "EEXIST") throw e;

      let existing: Partial<LockMetadata> | null = null;
      let fileMtimeMs = 0;
      try {
        const [raw, st] = await Promise.all([fsp.readFile(resolvedLock, "utf8"), fsp.stat(resolvedLock)]);
        fileMtimeMs = st.mtimeMs;
        existing = JSON.parse(raw) as Partial<LockMetadata>;
      } catch (readErr) {
        if (getErrCode(readErr) === "ENOENT") {
          continue; // Released right as we checked; retry immediately.
        }
      }

      const now = Date.now();
      const lockTime = typeof existing?.startedAt === "number" ? existing.startedAt : fileMtimeMs;
      const ageMs = lockTime > 0 ? now - lockTime : staleMs + 1;
      const sameHost = !existing?.hostname || existing.hostname === os.hostname();
      const pidDead = sameHost && typeof existing?.pid === "number" ? !isProcessAlive(existing.pid) : false;
      const corrupted = !existing || typeof existing.pid !== "number";
      const expired = ageMs > staleMs;

      if (pidDead || expired || (corrupted && now - fileMtimeMs > 2000)) {
        await fsp.rm(resolvedLock, { force: true }).catch(() => undefined);
        continue;
      }

      const holderPid = existing?.pid ?? "unknown";
      const startedStr = lockTime > 0 ? new Date(lockTime).toISOString() : "unknown";
      throw new Error(
        `检测到另一个同步进程正在运行（PID: ${holderPid}，启动时间: ${startedStr}，锁文件: ${resolvedLock}）。为防止并发冲突，本次同步已中止。`
      );
    }
  }

  throw new Error(`无法获取同步进程锁: ${resolvedLock}`);
}

export interface LoadedVaultContext {
  vaultRoot: string;
  pluginDir: string;
  dataPath: string;
  cachePath: string;
  lockPath: string;
  dataFileExists: boolean;
  raw: StoredPluginData;
  settings: GSyncSettings;
  state: SyncState;
  pairStates: Record<string, SyncState>;
  configState: SyncState;
}

export async function loadVaultContext(
  vaultRoot: string,
  configDir = ".obsidian",
  env: EnvMap = process.env
): Promise<LoadedVaultContext> {
  const root = nodePath.resolve(vaultRoot);
  const pluginDir = getPluginDir(root, configDir);
  const dataPath = nodePath.join(pluginDir, "data.json");
  const cachePath = nodePath.join(pluginDir, "remote-cache.json");
  const lockPath = nodePath.join(pluginDir, ".sync.lock");

  let raw: StoredPluginData = {};
  let dataFileExists = false;
  try {
    const content = await fsp.readFile(dataPath, "utf8");
    dataFileExists = true;
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed;
    }
  } catch (e) {
    const code = getErrCode(e);
    if (code !== "ENOENT") {
      throw new Error(`读取配置文件失败 (${dataPath}): ${errorMessage(e)}`);
    }
  }

  const runtimeDefaults: Partial<GSyncSettings> = {
    uiLanguage: "zh",
    syncDotFolders: true,
    authMode: "loopback",
  };

  const settings: GSyncSettings = {
    ...DEFAULT_SETTINGS,
    ...runtimeDefaults,
    ...(raw.settings ?? {}),
    configSync: { ...DEFAULT_CONFIG_SYNC, ...(raw.settings?.configSync ?? {}) },
    pairs: (raw.settings?.pairs ?? []).map((p) => ({ ...p })),
  };

  // Optional environment variable fallbacks for headless Linux / CI automation
  if (!settings.clientId && env.GSYNC_CLIENT_ID) settings.clientId = env.GSYNC_CLIENT_ID.trim();
  if (!settings.clientSecret && env.GSYNC_CLIENT_SECRET) settings.clientSecret = env.GSYNC_CLIENT_SECRET.trim();
  if (!settings.refreshToken && env.GSYNC_REFRESH_TOKEN) settings.refreshToken = env.GSYNC_REFRESH_TOKEN.trim();
  if (!raw.settings?.remoteFolder && env.GSYNC_REMOTE_FOLDER) settings.remoteFolder = env.GSYNC_REMOTE_FOLDER.trim();

  settings.transferChunkSizeMiB = normalizeTransferChunkSizeMiB(settings.transferChunkSizeMiB);
  settings.remoteFolder = settings.remoteFolder.replace(/\\/g, "/").trim();
  if (!settings.remoteFolder) {
    settings.remoteFolder = `Obsidian/${nodePath.basename(root)}`;
  }

  const state: SyncState = { ...(raw.state ?? {}) };
  const pairStates: Record<string, SyncState> = {};
  for (const [k, v] of Object.entries(raw.pairStates ?? {})) {
    pairStates[k] = { ...v };
  }
  const configState: SyncState = { ...(raw.configState ?? {}) };

  return {
    vaultRoot: root,
    pluginDir,
    dataPath,
    cachePath,
    lockPath,
    dataFileExists,
    raw,
    settings,
    state,
    pairStates,
    configState,
  };
}

function createRemoteCacheStore(cachePath: string, readOnly: boolean): CacheStore {
  let cachedAll: Record<string, RemoteCache> | null = null;
  const readAll = async (): Promise<Record<string, RemoteCache>> => {
    if (cachedAll) return cachedAll;
    try {
      const text = await fsp.readFile(cachePath, "utf8");
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cachedAll = parsed as Record<string, RemoteCache>;
        return cachedAll;
      }
    } catch {
      /* missing or unreadable cache starts fresh */
    }
    cachedAll = {};
    return cachedAll;
  };

  return {
    load: async (key: string) => (await readAll())[key] ?? null,
    save: async (key: string, cache: RemoteCache | null) => {
      if (readOnly) return;
      const all = await readAll();
      if (cache) all[key] = cache;
      else delete all[key];
      await atomicWriteJson(cachePath, all);
    },
  };
}

function validatePairs(settings: GSyncSettings, configDir: string): { valid: FolderPair[]; errors: string[] } {
  const valid: FolderPair[] = [];
  const errors: string[] = [];
  const pairs = settings.pairs ?? [];

  for (const p of pairs) {
    const local = cleanPath(p.local);
    const segs = local.split("/");
    if (!local || !p.remote) {
      if (p.local || p.remote) {
        errors.push(`独立目录映射 "${p.local || p.remote}" 配置不完整（需同时设置本地路径与云端路径）。`);
      }
      continue;
    }
    if (local === configDir || local.startsWith(configDir + "/") || segs.some((seg) => ALWAYS_EXCLUDED_DOTS.has(seg))) {
      errors.push(`独立目录映射 "${local}" 不能指向系统目录 (${configDir} / .git / .trash)。`);
      continue;
    }
    if (!settings.syncDotFolders && segs.some((seg) => seg.startsWith("."))) {
      errors.push(`独立目录映射 "${local}" 为隐藏文件夹，请先开启 syncDotFolders。`);
      continue;
    }
    if (pairs.some((o) => o !== p && o.local && (underPrefix(local, cleanPath(o.local)) || underPrefix(cleanPath(o.local), local)))) {
      errors.push(`独立目录映射 "${local}" 与另一条目录映射重叠。`);
      continue;
    }
    if (isSharedDrivePath(p.remote)) {
      errors.push(`独立目录映射 "${local}" 指向共享云端硬盘 (${p.remote})，无头 CLI 仅支持个人云端硬盘或共享文件夹链接。`);
      continue;
    }
    valid.push(p);
  }
  return { valid, errors };
}

function createTokenProvider(settings: GSyncSettings): () => Promise<string> {
  let accessToken = "";
  let expiresAt = 0;
  let refreshing: Promise<string> | null = null;

  return async () => {
    if (accessToken && Date.now() < expiresAt) return accessToken;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      if (!settings.clientId || !settings.clientSecret || !settings.refreshToken) {
        throw new Error(
          "尚未配置 Google Drive OAuth 登录凭据（缺少 clientId / clientSecret / refreshToken）。请先在 Obsidian 插件设置中登录，或运行 `node gdrive-sync-cli.cjs auth`。"
        );
      }
      const res = await refreshAccessToken(settings.clientId, settings.clientSecret, settings.refreshToken);
      accessToken = res.accessToken;
      expiresAt = res.expiresAt;
      return accessToken;
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };
}

function mapActionToGitStatus(action: PlanAction): "A" | "M" | "D" | "C" | "S" {
  switch (action) {
    case "upload-new":
    case "download-new":
      return "A";
    case "upload-edit":
    case "download-edit":
      return "M";
    case "delete-local":
    case "delete-remote":
      return "D";
    case "conflict":
      return "C";
    case "skipped-size":
      return "S";
  }
}

export interface CliCheckJsonReport extends SyncPlanReport {
  workMode: "sync";
  vault: string;
  remoteFolder: string;
  has_update: boolean;
  can_push: boolean;
  diff: {
    count: number;
    truncated: boolean;
    files: Array<{ status: string; action: PlanAction; direction: "up" | "down" | "conflict" | "skip"; path: string }>;
  } | null;
  conflict: {
    count: number;
    files: Array<{ path: string; reason: string }>;
  } | null;
}

function buildCliCheckJson(vaultRoot: string, remoteFolder: string, report: SyncPlanReport): CliCheckJsonReport {
  const downTotal = report.counts.downloadNew + report.counts.downloadEdit + report.counts.deleteLocal;
  const upTotal = report.counts.uploadNew + report.counts.uploadEdit + report.counts.deleteRemote;
  const conflictItems = report.items.filter((i) => i.action === "conflict");
  const hasConflict = report.counts.conflicts > 0 || report.holdDeletions;

  return {
    ...report,
    workMode: "sync",
    vault: vaultRoot,
    remoteFolder,
    has_update: downTotal > 0,
    can_push: upTotal > 0 && !hasConflict && report.ok,
    diff:
      report.items.length > 0
        ? {
            count: report.items.length,
            truncated: report.truncated,
            files: report.items.map((item) => ({
              status: mapActionToGitStatus(item.action),
              action: item.action,
              direction:
                item.action === "upload-new" || item.action === "upload-edit" || item.action === "delete-remote"
                  ? "up"
                  : item.action === "download-new" || item.action === "download-edit" || item.action === "delete-local"
                  ? "down"
                  : item.action === "conflict"
                  ? "conflict"
                  : "skip",
              path: item.path,
            })),
          }
        : null,
    conflict:
      hasConflict
        ? {
            count: report.counts.conflicts || (report.holdDeletions ? 1 : 0),
            files: conflictItems.map((i) => ({ path: i.path, reason: "both-modified" })),
          }
        : null,
  };
}

function mergeCheckReports(reports: SyncPlanReport[]): SyncPlanReport {
  if (reports.length === 1) return reports[0];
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
  const items: PlanItem[] = [];
  const holdReasons: string[] = [];
  const errors: string[] = [];
  let remoteFolderExists = true;
  let holdDeletions = false;
  let truncated = false;

  for (const r of reports) {
    if (!r.ok) errors.push(r.error ?? r.message);
    remoteFolderExists = remoteFolderExists && r.remoteFolderExists;
    holdDeletions = holdDeletions || r.holdDeletions;
    if (r.holdReason) holdReasons.push(r.holdReason);
    truncated = truncated || r.truncated;
    counts.uploadNew += r.counts.uploadNew;
    counts.uploadEdit += r.counts.uploadEdit;
    counts.downloadNew += r.counts.downloadNew;
    counts.downloadEdit += r.counts.downloadEdit;
    counts.deleteRemote += r.counts.deleteRemote;
    counts.deleteLocal += r.counts.deleteLocal;
    counts.conflicts += r.counts.conflicts;
    counts.skippedSize += r.counts.skippedSize;
    items.push(...r.items);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      state: "error",
      checkedAt: new Date().toISOString(),
      remoteFolderExists: false,
      counts,
      holdDeletions,
      holdReason: holdReasons[0],
      message: `检查失败：${errors.join("; ")}`,
      items,
      truncated,
      error: errors.join("; "),
    };
  }

  const totalUp = counts.uploadNew + counts.uploadEdit + counts.deleteRemote;
  const totalDown = counts.downloadNew + counts.downloadEdit + counts.deleteLocal;
  let state: SyncCheckState = "latest";
  if (counts.conflicts > 0 || holdDeletions) state = "conflict";
  else if (totalUp > 0 && totalDown > 0) state = "diverged";
  else if (totalUp > 0) state = "ahead";
  else if (totalDown > 0) state = "stale";

  const msgParts: string[] = [];
  if (counts.uploadNew + counts.uploadEdit > 0) msgParts.push(`↑ 待上传 ${counts.uploadNew + counts.uploadEdit} 项`);
  if (counts.downloadNew + counts.downloadEdit > 0) msgParts.push(`↓ 待下载 ${counts.downloadNew + counts.downloadEdit} 项`);
  if (counts.deleteLocal + counts.deleteRemote > 0) msgParts.push(`🗑 待回收 ${counts.deleteLocal + counts.deleteRemote} 项`);
  if (counts.conflicts > 0) msgParts.push(`⚡ 冲突 ${counts.conflicts} 项`);
  if (holdReasons.length) msgParts.push(`（⚠ ${holdReasons.join("；")}）`);

  return {
    ok: true,
    state,
    checkedAt: new Date().toISOString(),
    remoteFolderExists,
    counts,
    holdDeletions,
    holdReason: holdReasons.length ? holdReasons.join("；") : undefined,
    message: msgParts.length ? msgParts.join(" · ") : "本地与 Google Drive 完全一致，无需同步。",
    items,
    truncated,
  };
}

async function runCheckCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const ctx = await loadVaultContext(
    resolveVaultRoot(args.vault, io.cwd ?? process.cwd(), args.configDir),
    args.configDir,
    io.env ?? process.env
  );

  if (!ctx.settings.clientId || !ctx.settings.clientSecret || !ctx.settings.refreshToken) {
    const errMsg = `未找到有效的 Google Drive 登录凭据（检查路径: ${ctx.dataPath}）。请先在 Obsidian 中登录或运行 auth 子命令。`;
    const errReport: SyncPlanReport = {
      ok: false,
      state: "error",
      checkedAt: new Date().toISOString(),
      remoteFolderExists: false,
      counts: {
        uploadNew: 0,
        uploadEdit: 0,
        downloadNew: 0,
        downloadEdit: 0,
        deleteRemote: 0,
        deleteLocal: 0,
        conflicts: 0,
        skippedSize: 0,
      },
      holdDeletions: false,
      message: `检查失败：${errMsg}`,
      items: [],
      truncated: false,
      error: errMsg,
    };
    const out = buildCliCheckJson(ctx.vaultRoot, ctx.settings.remoteFolder, errReport);
    if (args.json) {
      io.stdout(JSON.stringify(out, null, 2));
    } else {
      io.stderr(`[✗ error] ${errReport.message}`);
    }
    return 1;
  }

  const { app } = createCliApp(ctx.vaultRoot, args.configDir);
  const drive = new DriveClient(createTokenProvider(ctx.settings));
  const { valid: validPairs } = validatePairs(ctx.settings, args.configDir);
  // 100% read-only cache store: never writes or mutates remote-cache.json during `check`.
  const remoteCache = ctx.settings.readChangesOnly === false ? undefined : createRemoteCacheStore(ctx.cachePath, true);

  const scopes: Array<{ id: string; scope: SyncScope; state: SyncState }> = [
    {
      id: "main",
      scope: {
        localPrefix: "",
        remotePath: ctx.settings.remoteFolder,
        otherPrefixes: validPairs.map((p) => cleanPath(p.local)),
        readOnly: false,
      },
      state: ctx.state,
    },
    ...validPairs.map((p) => ({
      id: p.id,
      scope: {
        localPrefix: cleanPath(p.local),
        remotePath: p.remote,
        otherPrefixes: [],
        readOnly: false,
      },
      state: ctx.pairStates[p.id] ?? {},
    })),
  ];

  const reports: SyncPlanReport[] = [];
  for (const job of scopes) {
    const r = await checkSyncPlan(app, drive, ctx.settings, job.state, job.scope, {
      remoteCache,
      cacheKey: job.id,
      fullListing: args.full,
      maxItems: 500,
    });
    reports.push(r);
  }

  const merged = mergeCheckReports(reports);
  const jsonReport = buildCliCheckJson(ctx.vaultRoot, ctx.settings.remoteFolder, merged);

  if (args.json) {
    io.stdout(JSON.stringify(jsonReport, null, 2));
    return merged.ok ? 0 : 1;
  }

  const badge = STATE_BADGES_ZH[merged.state];
  io.stdout(`[${badge.icon} ${merged.state}] ${badge.title}`);
  io.stdout(`仓库路径: ${ctx.vaultRoot}`);
  io.stdout(`云端目录: ${ctx.settings.remoteFolder}`);
  io.stdout(`检查结果: ${merged.message}`);
  if (merged.items.length > 0) {
    io.stdout(`差异清单 (${merged.items.length}${merged.truncated ? "+" : ""} 项):`);
    for (const item of merged.items) {
      io.stdout(`  ${ACTION_LABELS_ZH[item.action]}  ${item.path}`);
    }
  }
  return merged.ok ? 0 : 1;
}

export interface CliSyncJsonReport {
  ok: boolean;
  vault: string;
  remoteFolder: string;
  uploaded: number;
  downloaded: number;
  retimed: number;
  deletedLocal: number;
  deletedRemote: number;
  heldDeletions: number;
  conflicts: string[];
  skipped: string[];
  readOnlyKept: string[];
  warnings: string[];
  errors: string[];
  listing: "full" | "changes";
  needsRestart: boolean;
  settings: ConfigSyncResult | null;
  finishedAt: string;
}

async function runSyncCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const startedAt = Date.now();
  const vaultRoot = resolveVaultRoot(args.vault, io.cwd ?? process.cwd(), args.configDir);
  const pluginDir = getPluginDir(vaultRoot, args.configDir);
  const lockPath = nodePath.join(pluginDir, ".sync.lock");

  let lock: { release: () => Promise<void>; lockPath: string } | null = null;
  try {
    lock = await acquireSyncLock(lockPath);
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (args.json) {
      io.stdout(
        JSON.stringify(
          {
            ok: false,
            vault: vaultRoot,
            remoteFolder: "",
            uploaded: 0,
            downloaded: 0,
            retimed: 0,
            deletedLocal: 0,
            deletedRemote: 0,
            heldDeletions: 0,
            conflicts: [],
            skipped: [],
            readOnlyKept: [],
            warnings: [],
            errors: [errMsg],
            listing: "full",
            needsRestart: false,
            settings: null,
            finishedAt: new Date().toISOString(),
          } satisfies CliSyncJsonReport,
          null,
          2
        )
      );
    } else {
      io.stderr(`[✗ 同步锁定] ${errMsg}`);
    }
    return 1;
  }

  try {
    const ctx = await loadVaultContext(vaultRoot, args.configDir, io.env ?? process.env);
    if (!ctx.settings.clientId || !ctx.settings.clientSecret || !ctx.settings.refreshToken) {
      const errMsg = `未找到有效的 Google Drive 登录凭据（配置文件: ${ctx.dataPath}）。请先在 Obsidian 中登录或运行 auth 子命令。`;
      if (args.json) {
        io.stdout(
          JSON.stringify(
            {
              ok: false,
              vault: ctx.vaultRoot,
              remoteFolder: ctx.settings.remoteFolder,
              uploaded: 0,
              downloaded: 0,
              retimed: 0,
              deletedLocal: 0,
              deletedRemote: 0,
              heldDeletions: 0,
              conflicts: [],
              skipped: [],
              readOnlyKept: [],
              warnings: [],
              errors: [errMsg],
              listing: "full",
              needsRestart: false,
              settings: null,
              finishedAt: new Date().toISOString(),
            } satisfies CliSyncJsonReport,
            null,
            2
          )
        );
      } else {
        io.stderr(`[✗ 错误] ${errMsg}`);
      }
      return 1;
    }

    const { app } = createCliApp(ctx.vaultRoot, args.configDir);
    const drive = new DriveClient(createTokenProvider(ctx.settings));
    const remoteCache = ctx.settings.readChangesOnly === false ? undefined : createRemoteCacheStore(ctx.cachePath, false);

    let syncInProgress = true;
    const persistState = async () => {
      const payload: StoredPluginData = {
        ...ctx.raw,
        settings: ctx.settings,
        state: ctx.state,
        pairStates: ctx.pairStates,
        configState: ctx.configState,
        syncInProgress,
      };
      await atomicWriteJson(ctx.dataPath, payload);
    };

    const { valid: validPairs, errors: pairErrors } = validatePairs(ctx.settings, args.configDir);
    const total: CliSyncJsonReport = {
      ok: true,
      vault: ctx.vaultRoot,
      remoteFolder: ctx.settings.remoteFolder,
      uploaded: 0,
      downloaded: 0,
      retimed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      heldDeletions: 0,
      conflicts: [],
      skipped: [],
      readOnlyKept: [],
      warnings: [],
      errors: [...pairErrors],
      listing: "full",
      needsRestart: false,
      settings: null,
      finishedAt: "",
    };

    const logProgress = (msg: string) => {
      if (args.quiet) return;
      if (args.json) {
        // Keep stdout purely JSON when --json is enabled.
        return;
      }
      io.stderr(msg);
    };

    const jobs: Array<{ id: string; scope: Omit<SyncScope, "readOnly">; getState: () => SyncState }> = [
      {
        id: "main",
        scope: {
          localPrefix: "",
          remotePath: ctx.settings.remoteFolder,
          otherPrefixes: validPairs.map((p) => cleanPath(p.local)),
        },
        getState: () => ctx.state,
      },
      ...validPairs.map((p) => ({
        id: p.id,
        scope: {
          localPrefix: cleanPath(p.local),
          remotePath: p.remote,
          otherPrefixes: [],
        },
        getState: () => (ctx.pairStates[p.id] ??= {}),
      })),
    ];

    if (isSharedDrivePath(ctx.settings.remoteFolder)) {
      jobs.shift();
      total.errors.push(`主云端目录 "${ctx.settings.remoteFolder}" 位于共享云端硬盘，无头 CLI 不支持 Shared Drives。`);
    }

    await persistState();

    try {
      for (const job of jobs) {
        try {
          const jobState = job.getState();
          const rootId = await drive.ensureFolderPath(job.scope.remotePath, {
            create: Object.keys(jobState).length === 0,
          });
          const access = await drive.folderAccess(rootId);
          const r: SyncResult = await runSync(
            app,
            drive,
            ctx.settings,
            jobState,
            {
              checkpoint: () => persistState(),
              progress: () => undefined,
              scanning: () => undefined,
              transfer: (tp) => {
                if (tp.phase === "upload" && (tp.bytes === undefined || tp.bytes === 0)) {
                  logProgress(`  ↑ 上传: ${tp.path}`);
                } else if (tp.phase === "download" && (tp.bytes === undefined || tp.bytes === 0)) {
                  logProgress(`  ↓ 下载: ${tp.path}`);
                }
              },
            },
            { ...job.scope, readOnly: !access.canEdit },
            {
              allowDeletions: args.allowDeletions,
              remoteCache,
              cacheKey: job.id,
              fullListing: args.full,
            }
          );

          total.uploaded += r.uploaded;
          total.downloaded += r.downloaded;
          total.retimed += r.retimed;
          total.deletedLocal += r.deletedLocal;
          total.deletedRemote += r.deletedRemote;
          total.heldDeletions += r.heldDeletions ?? 0;
          total.conflicts.push(...r.conflicts);
          total.skipped.push(...r.skipped);
          total.readOnlyKept.push(...r.readOnlyKept);
          total.warnings.push(...r.warnings);
          total.errors.push(...r.errors);
          if (job.id === "main" && r.listing) {
            total.listing = r.listing;
          }

          if (job.id === "main" && ctx.settings.configSync.enabled) {
            if (!access.canEdit) {
              total.warnings.push("配置同步已跳过：目标云端目录为只读权限。");
            } else {
              const cfgRes = await runConfigSync(
                app,
                drive,
                ctx.settings.configSync,
                rootId,
                ctx.configState,
                {
                  propagateDeletes: ctx.settings.propagateDeletes,
                  maxBytes: Math.max(0, ctx.settings.maxFileSizeMB) * 1024 * 1024,
                },
                {
                  checkpoint: () => persistState(),
                }
              );
              total.uploaded += cfgRes.uploaded;
              total.downloaded += cfgRes.downloaded;
              total.deletedRemote += cfgRes.deleted;
              total.errors.push(...cfgRes.errors);
              total.skipped.push(...cfgRes.skipped);
              total.needsRestart = total.needsRestart || cfgRes.needsRestart;
              total.settings = cfgRes;
            }
          }
        } catch (e) {
          total.errors.push(`${job.scope.remotePath || "Drive folder"}: ${errorMessage(e)}`);
        }
        await persistState();
      }
    } finally {
      syncInProgress = false;
      await persistState();
    }

    total.warnings.push(...syncWideWarnings(ctx.settings));
    total.ok = total.errors.length === 0;
    total.finishedAt = new Date().toISOString();

    if (args.json) {
      io.stdout(JSON.stringify(total, null, 2));
      return total.ok ? 0 : 1;
    }

    const headerIcon = total.ok ? "✓" : "⚠";
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    io.stdout(
      `[${headerIcon} sync] 双向同步完成 (${elapsedSec}s) · ↑ 上传 ${total.uploaded} · ↓ 下载 ${total.downloaded} · 🗑 本地回收 ${total.deletedLocal} / 云端回收 ${total.deletedRemote} · ⚡ 冲突 ${total.conflicts.length}`
    );
    io.stdout(`仓库路径: ${ctx.vaultRoot}`);
    io.stdout(`云端目录: ${ctx.settings.remoteFolder} (扫描方式: ${total.listing === "changes" ? "增量 Changes API" : "全量扫描"})`);
    if (total.conflicts.length > 0) {
      io.stdout(`冲突保留双份 (${total.conflicts.length}): ${total.conflicts.join(", ")}`);
    }
    if (total.skipped.length > 0) {
      io.stdout(`跳过文件 (${total.skipped.length}): ${total.skipped.join(", ")}`);
    }
    const maxWarnLines = 15;
    for (const w of total.warnings.slice(0, maxWarnLines)) {
      io.stderr(`提示: ${w}`);
    }
    if (total.warnings.length > maxWarnLines) {
      io.stderr(`提示: 其余 ${total.warnings.length - maxWarnLines} 条提示已折叠（如存在云端历史重复项，可运行 \`dedupe\` 子命令预览清理）。`);
    }
    for (const err of total.errors) {
      io.stderr(`错误: ${err}`);
    }

    return total.ok ? 0 : 1;
  } finally {
    await lock.release();
  }
}

function tryOpenSystemBrowser(url: string): boolean {
  try {
    if (process.platform === "win32") {
      const child = spawn("rundll32", ["url.dll,FileProtocolHandler", url], {
        detached: true,
        stdio: "ignore",
      });
      child.on("error", () => undefined);
      child.unref();
      return true;
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => undefined);
      child.unref();
      return true;
    }
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => undefined);
      child.unref();
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function runAuthCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const vaultRoot = resolveVaultRoot(args.vault, io.cwd ?? process.cwd(), args.configDir);
  const ctx = await loadVaultContext(vaultRoot, args.configDir, io.env ?? process.env);

  if (args.clientId) ctx.settings.clientId = args.clientId.trim();
  if (args.clientSecret) ctx.settings.clientSecret = args.clientSecret.trim();
  if (args.remoteFolder) ctx.settings.remoteFolder = cleanPath(args.remoteFolder);
  ctx.settings.authMode = "loopback";

  if (!ctx.settings.clientId || !ctx.settings.clientSecret) {
    const msg =
      "缺少 OAuth Client ID 或 Client Secret。请先在 data.json 中填写，或通过 `--client-id <ID> --client-secret <SECRET>` 参数传入。";
    if (args.json) {
      io.stdout(JSON.stringify({ ok: false, error: msg, dataPath: ctx.dataPath }, null, 2));
    } else {
      io.stderr(`[✗ 错误] ${msg}`);
    }
    return 1;
  }

  const timeoutMs = (args.timeoutSec ?? 300) * 1000;
  let resolveDone!: (code: number) => void;
  const donePromise = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const handle = await startDesktopLoopbackAuth({
    clientId: ctx.settings.clientId,
    clientSecret: ctx.settings.clientSecret,
    vaultName: nodePath.basename(ctx.vaultRoot),
    timeoutMs,
    httpModule: nodeHttp,
    onTokens: async (tokens) => {
      ctx.settings.refreshToken = tokens.refreshToken;
      await atomicWriteJson(ctx.dataPath, {
        ...ctx.raw,
        settings: ctx.settings,
        state: ctx.state,
        pairStates: ctx.pairStates,
        configState: ctx.configState,
        syncInProgress: false,
      } satisfies StoredPluginData);

      if (args.json) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              vault: ctx.vaultRoot,
              dataPath: ctx.dataPath,
              remoteFolder: ctx.settings.remoteFolder,
              message: "Google Drive 桌面回环授权成功，凭据已原子写入 data.json。",
            },
            null,
            2
          )
        );
      } else {
        io.stdout(`✓ Google Drive 授权成功！刷新令牌已安全保存至: ${ctx.dataPath}`);
      }
      resolveDone(0);
    },
    onError: (err) => {
      if (args.json) {
        io.stdout(JSON.stringify({ ok: false, error: err.message, dataPath: ctx.dataPath }, null, 2));
      } else {
        io.stderr(`[✗ 授权失败] ${err.message}`);
      }
      resolveDone(1);
    },
  });

  const opened = args.noBrowser ? false : tryOpenSystemBrowser(handle.url);
  if (!args.json) {
    io.stdout("正在启动本地 127.0.0.1 回环 OAuth 授权监听…");
    io.stdout(`请在浏览器中打开以下链接完成 Google 账号授权${opened ? "（已尝试自动打开浏览器）" : ""}：`);
    io.stdout(`\n  ${handle.url}\n`);
  } else {
    io.stderr(`Auth URL: ${handle.url}`);
  }

  return donePromise;
}

async function runDedupeCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  const vaultRoot = resolveVaultRoot(args.vault, io.cwd ?? process.cwd(), args.configDir);
  const pluginDir = getPluginDir(vaultRoot, args.configDir);
  const lockPath = nodePath.join(pluginDir, ".sync.lock");
  const dryRun = !args.apply;

  let lock: { release: () => Promise<void>; lockPath: string } | null = null;
  if (!dryRun) {
    try {
      lock = await acquireSyncLock(lockPath);
    } catch (e) {
      const errMsg = errorMessage(e);
      if (args.json) io.stdout(JSON.stringify({ ok: false, dryRun, error: errMsg }, null, 2));
      else io.stderr(`[✗ 同步锁定] ${errMsg}`);
      return 1;
    }
  }

  try {
    const ctx = await loadVaultContext(vaultRoot, args.configDir, io.env ?? process.env);
    if (!ctx.settings.clientId || !ctx.settings.clientSecret || !ctx.settings.refreshToken) {
      const errMsg = `未找到有效的 Google Drive 登录凭据（配置文件: ${ctx.dataPath}）。请先在 Obsidian 中登录或运行 auth 子命令。`;
      if (args.json) io.stdout(JSON.stringify({ ok: false, dryRun, error: errMsg }, null, 2));
      else io.stderr(`[✗ 错误] ${errMsg}`);
      return 1;
    }

    const drive = new DriveClient(createTokenProvider(ctx.settings));
    const remoteCache = ctx.settings.readChangesOnly === false ? undefined : createRemoteCacheStore(ctx.cachePath, dryRun);
    const report = await dedupeDriveFolder(drive, ctx.state, ctx.settings.remoteFolder, {
      dryRun,
      includeHidden: ctx.settings.syncDotFolders !== false,
      configDir: args.configDir,
      remoteCache,
      cacheKey: "main",
      onProgress: (msg) => {
        if (!args.quiet && !args.json) io.stderr(`  ${msg}`);
      },
    });

    const ok = report.errors.length === 0;
    if (args.json) {
      io.stdout(JSON.stringify({ ok, vault: ctx.vaultRoot, remoteFolder: ctx.settings.remoteFolder, ...report }, null, 2));
      return ok ? 0 : 1;
    }

    const sec = (report.elapsedMs / 1000).toFixed(1);
    if (dryRun) {
      io.stdout(`[🔍 dedupe 预览] 扫描完成 (${sec}s) · 目录 ${report.scannedFolders} 个 · 文件 ${report.scannedFiles} 个`);
      io.stdout(`  MD5 完全相同可清理副本: ${report.identicalDuplicateFiles} 个`);
      io.stdout(`  重复文件夹: ${report.duplicateFoldersFound} 个`);
      if (report.skippedDifferentContent.length > 0) {
        io.stdout(`  内容不同已保护跳过: ${report.skippedDifferentContent.length} 个`);
      }
      if (report.identicalDuplicateFiles > 0 || report.duplicateFoldersFound > 0) {
        io.stdout("  提示: 当前为只读预览未改动云端；如需移入 Google Drive 回收站（30 天可恢复），请附加 --apply 参数。");
      }
    } else {
      io.stdout(
        `[${ok ? "✓" : "⚠"} dedupe 完成] (${sec}s) · 已移入回收站文件 ${report.trashedFiles}/${report.identicalDuplicateFiles} · 已清理空重复目录 ${report.trashedEmptyFolders}/${report.duplicateFoldersFound}`
      );
      if (report.skippedDifferentContent.length > 0) {
        io.stdout(`  内容不同已安全保留: ${report.skippedDifferentContent.length} 个`);
      }
      for (const err of report.errors) io.stderr(`错误: ${err}`);
    }
    return ok ? 0 : 1;
  } finally {
    await lock?.release();
  }
}

export function formatHelpText(): string {
  return [
    `GDrive 双向同步命令行工具 (gdrive-sync-cli) v${CLI_VERSION}`,
    "",
    "用法:",
    "  node gdrive-sync-cli.cjs <命令> [选项]",
    "",
    "命令:",
    "  check               100% 只读检查本地仓库与 Google Drive 差异状态（绝不修改任何文件）",
    "  sync                执行完整双向同步（默认开启 .claude 等隐藏技能目录同步，原子保存状态）",
    "  dedupe              检查并清理云端 MD5 完全相同的重复副本与空重复目录（默认只读预览，加 --apply 才移入回收站）",
    "  auth                启动本地 127.0.0.1 回环 OAuth 2.0 授权并保存 Refresh Token",
    "  help                显示本帮助说明",
    "",
    "选项:",
    "  --vault, -C <路径>   指定 Obsidian 仓库根目录（默认向上查找含 .obsidian/plugins/gsync/data.json 的目录，否则取当前目录）",
    "  --json              以结构化 JSON 格式输出结果（供自动化脚本 / 本地 LLM 工作流解析）",
    "  --full              忽略本地增量缓存，强制全量扫描 Google Drive 云端目录树",
    "  --allow-deletions   [仅 sync] 单次放行超过删除熔断上限的批量删除操作",
    "  --apply             [仅 dedupe] 确认将 MD5 相同的重复副本与空重复目录移入 Google Drive 回收站（30 天可恢复）",
    "  --quiet, -q         [仅 sync / dedupe] 静默进度输出",
    "  --client-id <ID>    [仅 auth] 指定或写入 Google OAuth Desktop Client ID",
    "  --client-secret <S> [仅 auth] 指定或写入 Google OAuth Client Secret",
    "  --remote-folder <P> [仅 auth] 指定云端目标文件夹路径（如 Obsidian/box）",
    "  --no-browser        [仅 auth] 仅打印授权 URL，不自动调用系统浏览器",
    "",
    "输出状态 (check):",
    "  latest (✓)          本地与云端完全一致",
    "  ahead (↑)           本地有新增/修改/回收待推送到云端",
    "  stale (↓)           云端有新增/修改/回收待拉取到本地",
    "  diverged (⇅)        本地与云端均有待同步改动",
    "  conflict (⚡)        存在同名双端修改冲突或删除保护熔断（sync 时双端修改自动保留双份原稿）",
    "  error (✗)           网络或凭据错误",
  ].join("\n");
}

export async function runCli(argv: string[], customIo?: Partial<CliIo>): Promise<number> {
  const io: CliIo = {
    stdout: customIo?.stdout ?? ((line: string) => process.stdout.write(line + "\n")),
    stderr: customIo?.stderr ?? ((line: string) => process.stderr.write(line + "\n")),
    cwd: customIo?.cwd ?? process.cwd(),
    env: customIo?.env ?? process.env,
  };

  const args = parseCliArgs(argv);
  if (args.unknownFlags.length > 0) {
    const msg = `未知的参数或子命令: ${args.unknownFlags.join(" ")}（使用 --help 查看用法）`;
    if (args.json) {
      io.stdout(JSON.stringify({ ok: false, state: "error", error: msg }, null, 2));
    } else {
      io.stderr(`[✗ 参数错误] ${msg}`);
    }
    return 2;
  }

  try {
    if (args.command === "version") {
      io.stdout(CLI_VERSION);
      return 0;
    }
    if (args.command === "help") {
      io.stdout(formatHelpText());
      return 0;
    }
    if (args.command === "check") {
      return await runCheckCommand(args, io);
    }
    if (args.command === "sync") {
      return await runSyncCommand(args, io);
    }
    if (args.command === "dedupe") {
      return await runDedupeCommand(args, io);
    }
    if (args.command === "auth") {
      return await runAuthCommand(args, io);
    }
    io.stdout(formatHelpText());
    return 0;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (args.json) {
      io.stdout(JSON.stringify({ ok: false, state: "error", error: errMsg }, null, 2));
    } else {
      io.stderr(`[✗ 运行异常] ${errMsg}`);
    }
    return 1;
  }
}

// Run automatically only when compiled as the standalone CLI bundle and executed directly (`node gdrive-sync-cli.cjs ...`).
declare const __GSYNC_CLI_STANDALONE__: boolean | undefined;
if (
  typeof __GSYNC_CLI_STANDALONE__ !== "undefined" &&
  __GSYNC_CLI_STANDALONE__ &&
  typeof require === "function" &&
  typeof module === "object" &&
  module !== null &&
  require.main === module
) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
