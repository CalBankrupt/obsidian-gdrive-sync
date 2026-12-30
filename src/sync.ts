import { App, TFile, Platform } from "obsidian";
import { DriveClient, RemoteFile, RemoteTree } from "./drive";
import { GSyncSettings } from "./settings";
import type { TransferProgress } from "./progress";
import { AndroidFiles } from "./android-files";
import { filesAtOnce, transferChunkBytes } from "./transfer-settings";
import { assertLocalUnchanged, sameStat, Snapshot } from "./local-files";
import { hashLocalFile, validSha256 } from "./checksum";
import { sameRemoteVersion } from "./remote-metadata";
import { CacheStore, listRemote } from "./remote-cache";
import { clearlyEarlier, driveTimeToMs, earliest, msToDriveTime, remoteCreatedText, remoteCreatedTime, TIME_SLACK_MS, usableCreatedTime } from "./modified-time";

/** What both sides looked like the last time this path was in sync. */
export interface SyncRecord {
  remoteId: string;
  remoteRev: string;
  localMtime: number;
  localSize: number;
  /**
   * Drive's modifiedTime at that moment. Lets a later sync see that only the time changed
   * (same bytes, so the same md5). Missing in records saved by older versions.
   */
  remoteTime?: string;
  /**
   * The created time Drive carried (see modified-time.ts) once this device had taken it, or had
   * tried to. A different value in Drive means another device sent an earlier created time.
   * Missing in records saved by older versions, and when Drive carries none.
   */
  remoteCtime?: string;
  /**
   * This device downloaded the file while Drive carried no created time, so the local created
   * time is only when it was downloaded. It is not sent to Drive.
   */
  ctimeFromDownload?: boolean;
  /** A local created time Drive did not keep when it was sent; it is not sent again. */
  ctimeNotKept?: string;
  /**
   * Drive's created time this device tried to write and could not (Linux cannot set created
   * times); it is not tried again.
   */
  ctimeNotSet?: string;
  /**
   * When a sync first found this file gone from Drive. The local copy is deleted only once it has
   * stayed gone for the wait (DEFAULT_DELETE_WAIT_MINUTES), because Drive can hide files for a
   * while, for example while a folder is restored from the trash.
   */
  missingSince?: number;
}
export type SyncState = Record<string, SyncRecord>;

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  /**
   * Files whose contents matched Drive and only the times moved: the local file took Drive's
   * times, or Drive took the local created time.
   */
  retimed: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: string[];
  errors: string[];
  warnings: string[];
  skipped: string[];
  /** Local edits/new files in read-only folders that were not uploaded. */
  readOnlyKept: string[];
  /** Deletions not made because of the deletion limit (see SyncOptions.allowDeletions). */
  heldDeletions?: number;
  /** How Drive was read: every folder, or only the changes since the last sync. */
  listing?: "full" | "changes";
}

/** One vault folder <-> one Drive folder. The main pair covers the whole vault (prefix ""). */
export interface SyncScope {
  /** Vault folder this pair covers ("" = whole vault). */
  localPrefix: string;
  /** Drive folder path, e.g. "Obsidian/Notes" or "Shared drives/Company/Notes". */
  remotePath: string;
  /** Vault folders handled by other pairs, which this pair must leave alone. */
  otherPrefixes: string[];
  /** The user can only view this Drive folder: never upload or delete there. */
  readOnly: boolean;
}

export interface SyncHooks {
  /** Persist state mid-sync so a crash doesn't lose finished work. */
  checkpoint: () => Promise<void>;
  transfer?: (progress: TransferProgress) => void;
  progress: (done: number, total: number, transferred: number) => void;
  /** While the Drive folder is being listed: folders listed so far and items found. */
  scanning?: (folders: number, items: number) => void;
}

/** Choices for one sync run. */
export interface SyncOptions {
  /** The user ran "Sync now, allowing deletions": the deletion limit doesn't apply this time. */
  allowDeletions?: boolean;
  /** Where the Drive listing is kept between syncs, so only Drive's changes need reading. */
  remoteCache?: CacheStore;
  /** This folder's key in the cache ("main" or the folder pair's id). */
  cacheKey?: string;
  /** List every Drive folder this time, even when only changes could be read. */
  fullListing?: boolean;
}

/** How long a file must stay gone from Drive before the local copy is deleted, by default. */
export const DEFAULT_DELETE_WAIT_MINUTES = 5;

/** The deletion limit when the setting is missing (settings saved by older versions). */
export const DEFAULT_DELETION_LIMIT = 50;

const rev = (f: RemoteFile) => f.md5Checksum ?? f.modifiedTime;

/**
 * Files above this size keep their local time when only Drive's time changed: setting the time
 * means reading and rewriting the whole file, which is not worth it for large media.
 */
export const RETIME_MAX_BYTES = 32 * 1024 * 1024;
/** Lower retime ceiling on iOS / mobile to avoid loading large binaries into memory just to update mtime. */
export const MOBILE_RETIME_MAX_BYTES = 4 * 1024 * 1024;

/** Cross-platform UUID generator with fallback for older iOS WebKit environments without crypto.randomUUID(). */
export function safeRandomId(): string {
  const c = typeof crypto !== "undefined" ? crypto : undefined;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** How far a file's time may differ from the time we just set and still count as ours. */
export const RETIME_TIME_SLACK_MS = TIME_SLACK_MS;

export function parseExcludes(raw: string): string[] {
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
}

/** Normalize Windows `\` and redundant `/` separators into vault-relative POSIX paths. */
export function normalizeVaultPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
}

/** Internal VCS / trash / temp dot-entries that must never be synced even when syncDotFolders is enabled. */
export const ALWAYS_EXCLUDED_DOTS = new Set([".git", ".trash", ".DS_Store", ".tmp-tests", ".gitsync-tmp"]);

export function isDotPath(path: string): boolean {
  const norm = path.includes("\\") ? normalizeVaultPath(path) : path;
  return norm.split("/").some((seg) => seg.startsWith("."));
}

/**
 * Exclude rules, one per line (gitignore-like):
 * - `*.tmp`: any file whose name ends in .tmp
 * - `node_modules` or `node_modules/`: any file or folder with that name, at any depth, and everything inside it
 * - `Templates/Daily/` or `/Templates/`: that path from the vault (or folder pair) root, and everything inside it
 * Works for folder paths too: if a folder is excluded, so is everything in it, which lets the
 * Drive listing skip excluded folders without walking them.
 */
export function isExcluded(path: string, rules: string[], configDir: string, allowDotFiles = false): boolean {
  const norm = path.includes("\\") ? normalizeVaultPath(path) : path;
  const normConfig = configDir && configDir.includes("\\") ? normalizeVaultPath(configDir) : configDir;
  // Never touch the vault config folder (usually .obsidian, handled separately by config-sync)
  // or VCS/trash folders (.git, .trash ...). Other dot-folders (e.g. .claude/skills) sync when allowDotFiles is true.
  if (normConfig && (norm === normConfig || norm.startsWith(normConfig + "/"))) return true;
  const segments = norm.split("/");
  if (segments.some((seg) => ALWAYS_EXCLUDED_DOTS.has(seg))) return true;
  if (!allowDotFiles && segments.some((seg) => seg.startsWith("."))) return true;
  return rules.some((r) => {
    const rule = r.includes("\\") ? r.replace(/\\/g, "/") : r;
    if (rule.startsWith("*.")) return norm.toLowerCase().endsWith(rule.slice(1).toLowerCase());
    const anchored = rule.replace(/^\/+|\/+$/g, "");
    if (!anchored) return false;
    if (rule.startsWith("/") || anchored.includes("/")) return norm === anchored || norm.startsWith(anchored + "/");
    return segments.includes(anchored);
  });
}

function createVirtualTFile(
  vault: App["vault"],
  path: string,
  stat: { mtime: number; size: number; ctime: number },
  base?: TFile
): TFile {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const basename = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  // Avoid invoking Obsidian's real TFile constructor (new TFile() requires (vault, path) and calls path.lastIndexOf()).
  const proto = typeof TFile === "function" && TFile.prototype ? TFile.prototype : Object.prototype;
  const file = Object.create(proto) as TFile;
  if (base) {
    Object.defineProperties(file, Object.getOwnPropertyDescriptors(base));
  }
  const defineField = (key: string, value: unknown) => {
    Object.defineProperty(file, key, { value, writable: true, enumerable: true, configurable: true });
  };
  defineField("vault", vault);
  defineField("path", path);
  defineField("name", name);
  defineField("basename", basename);
  defineField("extension", extension);
  defineField("parent", base?.parent ?? null);
  defineField("stat", stat);
  return file;
}

/**
 * Collects all in-scope local files. Uses Obsidian's fast `vault.getFiles()` for standard files,
 * and when `allowDotFiles` is enabled also walks dot-directories (like `.claude/skills/`) via `vault.adapter.list`.
 */
export async function collectLocalFiles(
  vault: App["vault"],
  inScope: (path: string) => boolean,
  rules: string[],
  configDir: string,
  allowDotFiles: boolean,
  prefix = ""
): Promise<Map<string, TFile>> {
  const local = new Map<string, TFile>();
  for (const f of vault.getFiles()) {
    const norm = f.path.includes("\\") ? normalizeVaultPath(f.path) : f.path;
    const file = norm === f.path ? f : createVirtualTFile(vault, norm, f.stat, f);
    if (inScope(norm) && !isExcluded(norm, rules, configDir, allowDotFiles)) {
      local.set(norm, file);
    }
  }
  if (allowDotFiles && typeof vault.adapter.list === "function") {
    const LOCAL_SCAN_CONCURRENCY = 16;
    const normPrefix = prefix ? normalizeVaultPath(prefix) : "";
    const queue: [string, boolean][] = [[normPrefix, normPrefix ? isDotPath(normPrefix) : false]];
    const visitedDirs = new Set<string>([normPrefix]);
    const scanDir = async (dir: string, insideDot: boolean) => {
      let listed: { files: string[]; folders: string[] };
      try {
        listed = await vault.adapter.list(dir);
      } catch {
        return;
      }
      const statTasks: Promise<void>[] = [];
      for (const rawFile of listed.files) {
        const p = normalizeVaultPath(rawFile);
        if (!p) continue;
        const name = p.slice(p.lastIndexOf("/") + 1);
        if ((insideDot || name.startsWith(".")) && !local.has(p) && inScope(p) && !isExcluded(p, rules, configDir, true)) {
          statTasks.push(
            vault.adapter.stat(p).then((st) => {
              if (st && st.type === "file") {
                local.set(p, createVirtualTFile(vault, p, { mtime: st.mtime, size: st.size, ctime: st.ctime }));
              }
            })
          );
        }
      }
      if (statTasks.length) await Promise.all(statTasks);
      for (const rawFolder of listed.folders) {
        const d = normalizeVaultPath(rawFolder);
        const name = d.slice(d.lastIndexOf("/") + 1);
        if (!name || d === configDir || ALWAYS_EXCLUDED_DOTS.has(name)) continue;
        if (isExcluded(d, rules, configDir, true)) continue;
        const nextDot = insideDot || name.startsWith(".");
        if ((!prefix || underPrefix(d, prefix) || underPrefix(prefix, d)) && !visitedDirs.has(d)) {
          visitedDirs.add(d);
          queue.push([d, nextDot]);
        }
      }
    };
    const running = new Set<Promise<void>>();
    while (queue.length || running.size) {
      while (queue.length && running.size < LOCAL_SCAN_CONCURRENCY) {
        const [dir, insideDot] = queue.shift() as [string, boolean];
        const task: Promise<void> = scanDir(dir, insideDot).finally(() => running.delete(task));
        running.add(task);
      }
      if (running.size) await Promise.race(running);
    }
  }
  return local;
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function conflictPath(path: string): string {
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

export function underPrefix(path: string, prefix: string): boolean {
  const p = path.includes("\\") ? normalizeVaultPath(path) : path;
  const pre = prefix.includes("\\") ? normalizeVaultPath(prefix) : prefix;
  return !pre || p === pre || p.startsWith(pre + "/");
}

export const CREATED_TIMES_STOPPED_WARNING =
  "Created times are no longer sent on their own from this device, because Drive once moved a file's modified time when only its created time was set. " +
  "Uploads still send them. To send them on their own again, press \"Send again\" next to \"Created times\" in GSync's settings.";

/** Warnings for a whole sync (all folder pairs together), shown once. */
export function syncWideWarnings(settings: GSyncSettings): string[] {
  return settings.createdTimesStopped ? [CREATED_TIMES_STOPPED_WARNING] : [];
}

export async function runSync(
  app: App,
  drive: DriveClient,
  settings: GSyncSettings,
  state: SyncState,
  hooks: SyncHooks,
  scope: SyncScope = { localPrefix: "", remotePath: settings.remoteFolder, otherPrefixes: [], readOnly: false },
  options: SyncOptions = {}
): Promise<SyncResult> {
  const vault = app.vault;
  const res: SyncResult = { uploaded: 0, downloaded: 0, retimed: 0, deletedLocal: 0, deletedRemote: 0, conflicts: [], errors: [], warnings: [], skipped: [], readOnlyKept: [] };
  const prefix = normalizeVaultPath(scope.localPrefix);
  const inScope = (path: string) => underPrefix(path, prefix) && !scope.otherPrefixes.some((o) => o && underPrefix(path, o));
  /** Vault path -> path inside the Drive folder. */
  const toRemote = (path: string) => (prefix ? path.slice(prefix.length + 1) : path);
  const toVault = (rel: string) => (prefix ? (rel ? `${prefix}/${rel}` : prefix) : rel);
  const maxBytes = Math.max(0, settings.maxFileSizeMB) * 1024 * 1024;
  const rules = parseExcludes(settings.excludes);
  const configDir = vault.configDir;
  const allowDotFiles = !!settings.syncDotFolders;
  const creatingAdapterDir = new Map<string, Promise<void>>();
  const ensureAdapterParent = async (path: string) => {
    const parts = path.split("/").slice(0, -1);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const key = cur;
      if (await vault.adapter.exists(key)) continue;
      let pending = creatingAdapterDir.get(key);
      if (!pending) {
        pending = vault.adapter.mkdir(key).catch(async (e: unknown) => {
          if (!(await vault.adapter.exists(key))) throw e;
        }).finally(() => creatingAdapterDir.delete(key));
        creatingAdapterDir.set(key, pending);
      }
      await pending;
    }
  };
  const readLocalBinary = async (path: string, fileHint?: TFile): Promise<ArrayBuffer> => {
    if (!isDotPath(path)) {
      const f = vault.getAbstractFileByPath(path);
      if (f instanceof TFile) return vault.readBinary(f);
      if (fileHint instanceof TFile) return vault.readBinary(fileHint);
    }
    return vault.adapter.readBinary(path);
  };
  const trashLocalFile = async (path: string, l: TFile) => {
    if (!isDotPath(path) && vault.getAbstractFileByPath(path) instanceof TFile) {
      await app.fileManager.trashFile(l);
      return;
    }
    const ad = vault.adapter as Partial<typeof vault.adapter>;
    if (typeof ad.trashLocal === "function") {
      try {
        await ad.trashLocal(path);
        return;
      } catch {
        // On iOS CapacitorAdapter, trashLocal may fail for hidden dot-paths; fall through to .trash move/copy.
      }
    }
    if (typeof ad.mkdir === "function" && typeof ad.exists === "function") {
      let dest = `.trash/${path}`;
      if (await ad.exists(dest)) dest = `.trash/${path}.${Date.now()}`;
      await ensureAdapterParent(dest);
      if (typeof ad.rename === "function") {
        await ad.rename(path, dest);
        return;
      }
      if (typeof ad.copy === "function" && typeof ad.remove === "function") {
        await ad.copy(path, dest);
        await ad.remove(path);
        return;
      }
    }
    if (typeof ad.remove === "function") {
      await ad.remove(path);
      return;
    }
    await app.fileManager.trashFile(l);
  };
  // Names with invisible format characters are written through the vault (GitHub issue #14).
  const vaultWrite = async (path: string, data: ArrayBuffer) => {
    if (isDotPath(path)) {
      await ensureAdapterParent(path);
      await vault.adapter.writeBinary(path, data);
      return;
    }
    const existing = vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) await vault.modifyBinary(existing, data);
    else {
      await ensureLocalParent(path);
      await vault.createBinary(path, data);
    }
  };
  const android = Platform.isAndroidApp ? new AndroidFiles(vault.adapter, configDir, vaultWrite) : null;
  if (android) res.warnings.push(...await android.recover());

  // Once this folder has synced, a missing Drive folder is not created again: an empty new folder
  // would make every synced file look deleted in Drive, and the next step would trash them here.
  const hasHistory = Object.keys(state).some(inScope);
  const rootId = await drive.ensureFolderPath(scope.remotePath, { create: !hasHistory });
  // Don't walk Drive folders this pair will never sync: excluded ones (node_modules/ ...) and
  // vault folders that belong to other pairs.
  // Between full listings, only Drive's changes since the last sync are read (issue #17).
  const listing = await listRemote(drive, rootId, {
    skip: (rel) => {
      const path = toVault(rel);
      return isExcluded(path, rules, configDir, allowDotFiles) || !inScope(path);
    },
    progress: hooks.scanning,
    store: options.remoteCache,
    key: options.cacheKey ?? "main",
    filterKey: JSON.stringify([prefix, [...scope.otherPrefixes].sort(), rules, configDir, allowDotFiles]),
    fullListing: options.fullListing,
    includeHidden: allowDotFiles,
    listConcurrency: Platform.isMobile ? 4 : 10,
  });
  const listed: RemoteTree = listing.tree;
  res.listing = listing.incremental ? "changes" : "full";
  res.warnings.push(...listed.warnings);
  // Re-key the Drive listing by vault path, so the rest of the engine works in vault paths.
  const tree: RemoteTree = { files: new Map(), folders: new Map(), warnings: listed.warnings };
  for (const [rel, f] of listed.files) tree.files.set(toVault(rel), f);
  for (const [rel, id] of listed.folders) tree.folders.set(toVault(rel), id);
  // Two Drive files at one path: keep using the one this device synced last time, so the choice
  // doesn't flip between syncs and replace the local file with the other copy.
  for (const [rel, extras] of listed.duplicates ?? []) {
    const path = toVault(rel);
    const s = state[path];
    if (!s || tree.files.get(path)?.id === s.remoteId) continue;
    const mine = extras.find((f) => f.id === s.remoteId);
    if (mine) tree.files.set(path, mine);
  }
  /** Every Drive file id the listing found, and every folder id in the synced folder. */
  const listedIds = new Set<string>([...tree.files.values(), ...[...(listed.duplicates?.values() ?? [])].flat()].map((f) => f.id));
  const treeFolderIds = new Set<string>([...tree.folders.values(), ...(listed.extraFolders?.keys() ?? [])]);

  const local = await collectLocalFiles(vault, inScope, rules, configDir, allowDotFiles, prefix);
  const remote = tree.files;

  // ---- helpers ------------------------------------------------------------
  /**
   * What the last successful write of a path did to its created time, for record() to save:
   * "tried": a created time was written (a device that cannot set it keeps its own);
   * "download": the file came from Drive without a created time, so its local created time is
   * only when it was downloaded.
   */
  const ctimeNotes = new Map<string, "tried" | "download">();

  const record = async (path: string, r: RemoteFile, expected?: Snapshot) => {
    const ctimeNote = ctimeNotes.get(path);
    ctimeNotes.delete(path);
    const previous = state[path];
    const st = await vault.adapter.stat(path);
    if (expected !== undefined && !sameStat(expected, st)) throw new Error("Local file changed before recording sync; retry sync");
    if (!st) return;
    state[path] = { remoteId: r.id, remoteRev: rev(r), localMtime: st.mtime, localSize: st.size };
    if (r.modifiedTime) state[path].remoteTime = r.modifiedTime;
    if (previous?.ctimeNotKept !== undefined) state[path].ctimeNotKept = previous.ctimeNotKept;
    const remoteCtime = remoteCreatedText(r);
    const remoteMs = remoteCreatedTime(r);
    const localMs = usableCreatedTime(st.ctime);
    const taken = remoteMs === undefined || (localMs !== undefined && !clearlyEarlier(remoteMs, localMs));
    // The local created time stays the download time until Drive's created time is written to it.
    // A device that cannot set created times (Linux) keeps the download time after trying.
    const ctimeWritten = ctimeNote === "tried" && remoteMs !== undefined && taken;
    const fromDownload = ctimeNote === "download" || (previous?.ctimeFromDownload === true && !ctimeWritten);
    if (fromDownload) state[path].ctimeFromDownload = true;
    // Drive's created time counts as taken when this device tried to write it, already has it
    // (or an earlier one), or tried before and could not set it (Linux). Otherwise the next sync
    // gives the local file Drive's earlier time, for example after an upload that kept Drive's
    // earlier created time, or after an editor saved by replacing the file.
    if (remoteCtime === undefined) return;
    const couldNotSet = (ctimeNote === "tried" && !taken) || previous?.ctimeNotSet === remoteCtime;
    if (couldNotSet) state[path].ctimeNotSet = remoteCtime;
    if (ctimeNote === "tried" || taken || couldNotSet) state[path].remoteCtime = remoteCtime;
  };

  /** Drive folders being created, so two files going to one new folder don't create it twice. */
  const creatingRemote = new Map<string, Promise<string>>();
  const ensureRemoteParent = async (path: string): Promise<string> => {
    const parts = toRemote(path).split("/").slice(0, -1);
    let cur = prefix;
    let parentId = tree.folders.get(prefix) as string;
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const key = cur;
      let id = tree.folders.get(key);
      if (!id) {
        let pending = creatingRemote.get(key);
        if (!pending) {
          const createOrReuse =
            typeof drive.ensureChildFolder === "function"
              ? drive.ensureChildFolder(parentId, p, true)
              : drive.createFolder(p, parentId);
          pending = createOrReuse.then((created) => {
            tree.folders.set(key, created);
            return created;
          });
          creatingRemote.set(key, pending);
          pending.catch(() => creatingRemote.delete(key));
        }
        id = await pending;
      }
      parentId = id;
    }
    return parentId;
  };

  /** Local folders being created, for the same reason. */
  const creatingLocal = new Map<string, Promise<void>>();
  const ensureLocalParent = async (path: string) => {
    const parts = path.split("/").slice(0, -1);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      const key = cur;
      if (vault.getAbstractFileByPath(key)) continue;
      let pending = creatingLocal.get(key);
      if (!pending) {
        pending = vault.createFolder(key).then(() => undefined, (e: unknown) => {
          // Another file's sync may have made it in the meantime.
          if (!vault.getAbstractFileByPath(key)) throw e;
        }).finally(() => creatingLocal.delete(key));
        creatingLocal.set(key, pending);
      }
      await pending;
    }
  };

  /**
   * Write a file. With `mtime`, the file keeps that modified time instead of "now"; with
   * `ctime`, it takes that created time (devices that cannot set created times ignore it).
   */
  const writeLocal = async (path: string, data: ArrayBuffer, mtime?: number, ctime?: number) => {
    const times: { mtime?: number; ctime?: number } = {};
    if (mtime !== undefined) times.mtime = mtime;
    if (ctime !== undefined) times.ctime = ctime;
    const options = Object.keys(times).length ? times : undefined;
    if (isDotPath(path)) {
      await ensureAdapterParent(path);
      await vault.adapter.writeBinary(path, data, options);
    } else {
      const existing = vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) await vault.modifyBinary(existing, data, options);
      else {
        await ensureLocalParent(path);
        await vault.createBinary(path, data, options);
      }
    }
    if (ctime !== undefined) ctimeNotes.set(path, "tried");
  };

  /**
   * The local created time worth keeping or sending: none when it is only when this device
   * downloaded the file, or when it looks wrong (see modified-time.ts).
   */
  const localCreatedTime = (path: string, ctime: number | undefined): number | undefined => {
    if (state[path]?.ctimeFromDownload) return undefined;
    return usableCreatedTime(ctime);
  };

  const uploadNew = async (path: string, data: ArrayBuffer, modifiedTime?: string, createdTime?: string): Promise<RemoteFile> => {
    if (scope.readOnly) throw new Error("Read-only folder: uploads are not allowed");
    const parentId = await ensureRemoteParent(path);
    const name = path.split("/").pop() as string;
    return drive.createFile(name, parentId, data, modifiedTime, createdTime);
  };

  const downloading = (path: string, remote: RemoteFile) => {
    hooks.transfer?.({ phase: "download", path, bytes: 0, total: Number(remote.size) });
    return drive.downloadChunks(remote, (bytes, total) => hooks.transfer?.({ phase: "download", path, bytes, total }), transferChunkBytes(settings.transferChunkSizeMiB));
  };

  const downloadLocal = async (path: string, remote: RemoteFile) => {
    if (!android) {
      hooks.transfer?.({ phase: "download", path });
      const data = await drive.download(remote.id);
      hooks.transfer?.({ phase: "install", path });
      // The earlier created time wins; without one in Drive, the file keeps its own.
      const remoteCtime = remoteCreatedTime(remote);
      const existing = await vault.adapter.stat(path);
      if (remoteCtime === undefined) {
        await writeLocal(path, data, driveTimeToMs(remote.modifiedTime));
        // A new local file got "now" as its created time: not a time to send to other devices.
        if (!existing) ctimeNotes.set(path, "download");
        return;
      }
      const ctime = earliest(localCreatedTime(path, existing?.ctime), remoteCtime);
      return writeLocal(path, data, driveTimeToMs(remote.modifiedTime), ctime);
    }
    // Android installs the staged copy with adapter.copy, which takes no modified or created
    // time, so the file keeps the install time.
    const expected = await vault.adapter.stat(path);
    const staged = await android.stage(downloading(path, remote), () => downloading(path, remote));
    try {
      hooks.transfer?.({ phase: "install", path });
      await staged.install(path, expected);
    }
    finally { await staged.dispose(); }
  };

  /**
   * Upload the local file, as a new Drive file or over `remote`. `copyCreatedTime` is Drive's
   * created time for a conflict copy made from Drive's version.
   */
  const uploadLocal = async (path: string, remote?: RemoteFile, copyCreatedTime?: number): Promise<RemoteFile> => {
    if (scope.readOnly) throw new Error("Read-only folder: uploads are not allowed");
    if (!android) {
      hooks.transfer?.({ phase: "upload", path });
      const dot = isDotPath(path);
      const file = dot ? null : vault.getAbstractFileByPath(path);
      if (!dot && !(file instanceof TFile)) throw new Error("Local file missing");
      // Read the time from disk around the read, so the time sent belongs to the bytes sent.
      const before = await vault.adapter.stat(path);
      if (!before || before.type !== "file") throw new Error("Local file missing");
      const data = file instanceof TFile ? await vault.readBinary(file) : await vault.adapter.readBinary(path);
      await assertLocalUnchanged(vault.adapter, path, before);
      const modifiedTime = msToDriveTime(before.mtime);
      // The earlier created time wins, so Drive's earlier one is kept.
      const localCtime = localCreatedTime(path, before.ctime);
      const remoteCtime = remote ? remoteCreatedTime(remote) : undefined;
      const sentCtime = earliest(earliest(localCtime, remoteCtime), copyCreatedTime);
      const createdTime = msToDriveTime(sentCtime);
      if (remote) return drive.updateFile(remote.id, data, modifiedTime, createdTime);
      return uploadNew(path, data, modifiedTime, createdTime);
    }
    // Android sends no created time of its own: what Android reports as one may not be when the
    // file was made. Drive keeps the created time it already has, and a conflict copy gets
    // Drive's.
    const expected = await vault.adapter.stat(path);
    if (!expected) throw new Error("Local file missing");
    const modifiedTime = msToDriveTime(expected.mtime);
    const target = remote ? { id: remote.id, modifiedTime } : {
      name: path.split("/").pop() as string, parentId: await ensureRemoteParent(path), modifiedTime,
      createdTime: msToDriveTime(copyCreatedTime),
    };
    await android.assertUnchanged(path, expected);
    const chunkSize = transferChunkBytes(settings.transferChunkSizeMiB);
    const uploaded = await drive.uploadChunks(expected.size, android.readChunks(path, chunkSize), target,
      (bytes, total) => hooks.transfer?.({ phase: "upload", path, bytes, total }), chunkSize);
    await android.assertUnchanged(path, expected);
    return uploaded;
  };

  /**
   * Whether the local file changed since the last sync. Obsidian's cached stat may lag behind
   * a write (for example right after we set a file's time), so a difference is checked on disk.
   * Otherwise a lagging cache would look like an edit and be uploaded again and again.
   */
  const localChangedSince = async (f: TFile, s: SyncRecord): Promise<boolean> => {
    if (f.stat.mtime === s.localMtime && f.stat.size === s.localSize) return false;
    const st = await vault.adapter.stat(f.path);
    if (!st) return true;
    return st.mtime !== s.localMtime || st.size !== s.localSize;
  };

  /** True when any tab (editor, PDF, image ...) shows this file. */
  const isOpenInEditor = (path: string): boolean => {
    let open = false;
    app.workspace?.iterateAllLeaves((leaf) => {
      const file = (leaf.view as { file?: TFile | null }).file;
      if (file?.path === path) open = true;
    });
    return open;
  };

  /**
   * Neither side's bytes changed, but Drive's times did: another device uploaded the same bytes
   * with a new modified time, or sent an earlier created time. Give the local file those times
   * without downloading, in one rewrite. Returns true when the local file was rewritten.
   */
  const followRemoteTimes = async (path: string, l: TFile, r: RemoteFile, s: SyncRecord): Promise<boolean> => {
    const mtimeChanged = !!r.modifiedTime && s.remoteTime !== r.modifiedTime;
    const remoteCtimeText = remoteCreatedText(r);
    const ctimeChanged = remoteCtimeText !== s.remoteCtime;
    if (!mtimeChanged && !ctimeChanged) return false;
    const remember = () => {
      if (mtimeChanged) s.remoteTime = r.modifiedTime;
      s.remoteCtime = remoteCtimeText;
      return false;
    };
    // Android installs files with adapter.copy, which cannot set a time.
    if (android) return remember();

    // The times Drive asks for; undefined means there is nothing to set.
    // Records from older versions have no remoteTime. Then we cannot tell whether Drive's
    // modified time is newer information or just the upload time, so it is only remembered.
    // A created time is always safe to take: only an earlier one is ever taken.
    let mtime = mtimeChanged && s.remoteTime !== undefined ? driveTimeToMs(r.modifiedTime) : undefined;
    let ctime = ctimeChanged ? remoteCreatedTime(r) : undefined;
    // ctime and mtime are cleared below when there turns out to be nothing to set.
    if (mtime === undefined && ctime === undefined) return remember();
    // Rewriting a note that is open in an editor could disturb typing; try a later sync.
    if (isOpenInEditor(path)) return false;

    // Use the disk, not Obsidian's cached stat, which may not have seen a fresh edit yet.
    const expected = await vault.adapter.stat(path);
    if (!expected || expected.type !== "file") throw new Error("Local file missing");
    // An edit the cache has not seen yet: leave it (and Drive's times) for the next sync,
    // which will upload the edit.
    if (expected.mtime !== s.localMtime || expected.size !== s.localSize) return false;
    if (mtime === expected.mtime) mtime = undefined;
    // The earlier created time wins: a later one in Drive is only remembered.
    if (ctime !== undefined && !clearlyEarlier(ctime, localCreatedTime(path, expected.ctime))) ctime = undefined;
    if (mtime === undefined && ctime === undefined) return remember();
    const retimeLimit = Platform.isMobile ? MOBILE_RETIME_MAX_BYTES : RETIME_MAX_BYTES;
    if (expected.size > retimeLimit) return remember();
    // The file keeps its modified time when only the created time changes.
    const mtimeToWrite = mtime ?? expected.mtime;
    // An edit made right after the write gets "now" as its time. If the time we write is that
    // close to now, the check after the write could not tell the edit apart: try a later sync.
    if (Math.abs(mtimeToWrite - Date.now()) <= RETIME_TIME_SLACK_MS) return false;

    const data = await readLocalBinary(path, l);
    await assertLocalUnchanged(vault.adapter, path, expected);
    hooks.transfer?.({ phase: "install", path });
    await writeLocal(path, data, mtimeToWrite, ctime);
    // An edit that lands right after the write must not be recorded as "in sync". Such an edit
    // gets "now" as its time, far from the old time we set; the 2 s slack allows for file
    // systems that store times coarsely. The created time is not checked: a device that cannot
    // set it (Linux) keeps its own, and is not asked again.
    const written = await vault.adapter.stat(path);
    if (!written) throw new Error("Local file missing after setting its time; retry sync");
    const sizeKept = written.size === data.byteLength;
    const timeKept = Math.abs(written.mtime - mtimeToWrite) <= RETIME_TIME_SLACK_MS;
    if (!sizeKept || !timeKept) throw new Error("Local file changed while setting its time; retry sync");
    // record() saves Drive's created time as taken: this device tried to write it, or it was
    // only remembered because the local one is earlier.
    await record(path, r, written);
    return true;
  };

  /** The contents changed in Drive meanwhile: the next sync sees the new contents. */
  const assertSameRemoteContents = (updated: RemoteFile, r: RemoteFile) => {
    if (rev(updated) !== rev(r)) throw new Error("Remote file changed while setting its created time; retry sync");
  };

  /**
   * Neither side's bytes changed, but the local created time is earlier than the one in Drive
   * (or Drive has none). Send it as metadata only, keeping Drive's modified time.
   * Returns true when Drive's created time was set.
   */
  /**
   * Created times are sent one file at a time, even while other files sync in parallel: when
   * Drive moves a modified time, sending stops at that file and no other file is hit.
   */
  let ctimeQueue: Promise<unknown> = Promise.resolve();
  const pushCreatedTime = (path: string, l: TFile, r: RemoteFile, s: SyncRecord): Promise<boolean> => {
    const run = ctimeQueue.then(() => pushCreatedTimeNow(path, l, r, s));
    ctimeQueue = run.catch(() => undefined);
    return run;
  };
  const pushCreatedTimeNow = async (path: string, l: TFile, r: RemoteFile, s: SyncRecord): Promise<boolean> => {
    if (settings.createdTimesStopped) return false;
    if (s.ctimeFromDownload) return false;
    // Drive's times changed and this device left them for a later sync (see followRemoteTimes).
    // Recording Drive's times now would lose that change.
    const mtimePending = !!r.modifiedTime && s.remoteTime !== r.modifiedTime;
    if (mtimePending || remoteCreatedText(r) !== s.remoteCtime) return false;
    const remoteCtime = remoteCreatedTime(r);
    // Obsidian's cached created time first, so files with nothing to send cost no disk access.
    const cachedCtime = usableCreatedTime(l.stat.ctime);
    if (cachedCtime === undefined || !clearlyEarlier(cachedCtime, remoteCtime)) return false;

    const expected = await vault.adapter.stat(path);
    if (!expected || expected.type !== "file") return false;
    // An edit not recorded yet: the next sync uploads it, created time included.
    if (expected.mtime !== s.localMtime || expected.size !== s.localSize) return false;
    const localCtime = usableCreatedTime(expected.ctime);
    if (localCtime === undefined || !clearlyEarlier(localCtime, remoteCtime)) return false;
    const createdTime = msToDriveTime(localCtime);
    if (createdTime === undefined || s.ctimeNotKept === createdTime) return false;

    // The request below sends Drive's modified time from the listing, which may be minutes old.
    // If another device uploaded since, that would put its new contents' modified time back.
    // Read Drive again right before, and leave a changed file to the next sync.
    const fresh = await drive.getFile(r.id);
    if (rev(fresh) !== rev(r) || fresh.modifiedTime !== r.modifiedTime || remoteCreatedText(fresh) !== remoteCreatedText(r)) return false;
    // Send Drive's modified time in the same request: Drive may move it on a metadata change,
    // and a second request to put it back could fail after the first one moved it.
    const updated = await drive.setCreatedTime(r.id, createdTime, r.modifiedTime);
    assertSameRemoteContents(updated, r);
    if (updated.modifiedTime !== r.modifiedTime) {
      // Other devices would take the time of this change as the file's modified time.
      // Stop on this device until the user undoes it in the settings tab, so no more files are hit.
      settings.createdTimesStopped = true;
      // This device keeps its own modified time: record Drive's new times as already seen.
      s.remoteRev = rev(updated);
      s.remoteTime = updated.modifiedTime;
      s.remoteCtime = remoteCreatedText(updated);
      throw new Error("Drive did not keep the modified time while setting the created time; created times are no longer sent on their own from this device (see \"Created times\" in GSync's settings)");
    }
    if (remoteCreatedText(updated) !== createdTime) {
      s.ctimeNotKept = createdTime;
      throw new Error("Drive did not keep the created time; it is not sent again for this file");
    }
    await assertLocalUnchanged(vault.adapter, path, expected);
    s.remoteRev = rev(updated);
    s.remoteTime = updated.modifiedTime;
    s.remoteCtime = createdTime;
    return true;
  };

  /** A path that is free both here and in Drive, next to `path`. */
  const freeCopyPath = async (path: string, label: string): Promise<string> => {
    let c = conflictPath(path).replace("(conflict ", `(${label} `);
    while (await vault.adapter.exists(c) || tree.files.has(c)) {
      const suffix = "-" + safeRandomId().slice(0, 8);
      const dot = c.lastIndexOf(".");
      c = dot > c.lastIndexOf("/") ? c.slice(0, dot) + suffix + c.slice(dot) : c + suffix;
    }
    return c;
  };

  /**
   * Read-only folder: Drive is the source of truth. A local edit is kept as a
   * "(local edit …)" copy next to the file, then the Drive version is restored.
   */
  const restoreFromDrive = async (path: string, l: TFile | undefined, r: RemoteFile) => {
    if (l) {
      const copy = await freeCopyPath(path, "local edit");
      await vault.adapter.copy(path, copy);
      res.readOnlyKept.push(copy);
    }
    await downloadLocal(path, r);
    await record(path, r);
    res.downloaded++;
  };

  const syncReadOnly = async (path: string, l: TFile | undefined, r: RemoteFile | undefined, s: SyncRecord | undefined) => {
    if (l && r) {
      if (s) delete s.missingSince; // back in Drive
      const lChanged = !s || await localChangedSince(l, s);
      const rChanged = !s || rev(r) !== s.remoteRev || r.id !== s.remoteId;
      if (!lChanged && !rChanged) {
        if (s && await followRemoteTimes(path, l, r, s)) res.retimed++;
        return;
      }
      if (!s && validSha256(r.sha256Checksum) && String(l.stat.size) === r.size) {
        const digest = await hashLocalFile(vault.adapter, path,
          bytes => hooks.transfer?.({ phase: "hash", path, bytes, total: l.stat.size }));
        if (digest === r.sha256Checksum.toLowerCase()) { await record(path, r); return; }
      }
      if (lChanged) await restoreFromDrive(path, l, r);
      else { await downloadLocal(path, r); await record(path, r); res.downloaded++; }
    } else if (l && !r) {
      if (s && settings.propagateDeletes && !(await localChangedSince(l, s))) {
        if (holdDeletions) { held++; return; }
        const gone = await driveCopyGone(s);
        if (gone === "missed") { res.errors.push(`${path}: ${MISSED}`); return; }
        if (gone === "gone" && waitBeforeDelete(s)) { waiting++; return; }
        if (gone === "gone" || gone === "renamed") {
          await trashLocalFile(path, l); // removed in Drive -> remove here
          delete state[path];
          res.deletedLocal++;
          return;
        }
      }
      delete state[path];
      res.readOnlyKept.push(path); // new local file, or moved out of the folder in Drive: stays on this device only
    } else if (!l && r) {
      await downloadLocal(path, r); // also restores files deleted on this device
      await record(path, r);
      res.downloaded++;
    } else {
      delete state[path];
    }
  };

  const resolveBothChanged = async (path: string, l: TFile, r: RemoteFile) => {
    const expected = await vault.adapter.stat(path);
    if (!expected || expected.type !== "file") throw new Error("Local file missing during comparison");
    // Only compare files already matched by their full vault-relative path.
    // A missing/invalid checksum keeps the exact comparison fallback.
    let equal: boolean | undefined;
    const remoteSize = /^\d+$/.test(r.size ?? "") ? Number(r.size) : NaN;
    if (Number.isSafeInteger(remoteSize) && expected.size !== remoteSize) equal = false;
    else if (validSha256(r.sha256Checksum)) {
      const digest = await hashLocalFile(vault.adapter, path,
        bytes => hooks.transfer?.({ phase: "hash", path, bytes, total: expected.size }));
      if (!sameRemoteVersion(r, await drive.getFile(r.id))) throw new Error("Remote file changed during comparison; retry sync");
      await assertLocalUnchanged(vault.adapter, path, expected);
      equal = digest === r.sha256Checksum.toLowerCase();
      if (equal) { await record(path, r, expected); return; }
    }
    if (android) {
      const staged = await android.stage(downloading(path, r), () => downloading(path, r));
      try {
        if (equal === undefined) {
          hooks.transfer?.({ phase: "compare", path });
          equal = await android.equal(path, staged.path);
        }
        await android.assertUnchanged(path, expected);
        if (equal) { await record(path, r, expected); return; }
        let cPath = conflictPath(path);
        while (await vault.adapter.exists(cPath) || tree.files.has(cPath)) {
          const suffix = "-" + safeRandomId();
          const dot = cPath.lastIndexOf(".");
          cPath = dot > cPath.lastIndexOf("/") ? cPath.slice(0, dot) + suffix + cPath.slice(dot) : cPath + suffix;
        }
        hooks.transfer?.({ phase: "install", path: cPath });
        await staged.install(cPath, null);
        const cRemote = await uploadLocal(cPath, undefined, remoteCreatedTime(r));
        await record(cPath, cRemote);
        await android.assertUnchanged(path, expected);
        const updated = await uploadLocal(path, r);
        await record(path, updated);
        res.conflicts.push(path);
        return;
      } finally { await staged.dispose(); }
    }
    hooks.transfer?.({ phase: equal === undefined ? "compare" : "download", path });
    const [ld, rd] = await Promise.all([readLocalBinary(path, l), drive.download(r.id)]);
    await assertLocalUnchanged(vault.adapter, path, expected);
    if (equal === undefined && sameBytes(ld, rd)) {
      await record(path, r, expected);
      return;
    }
    // Keep both: local wins the original name, Drive's version is saved beside it.
    const cPath = conflictPath(path);
    hooks.transfer?.({ phase: "install", path: cPath });
    // The copy is Drive's version, so it keeps Drive's times; the original keeps the local
    // modified time and the earlier created time. Times that look wrong (see modified-time.ts)
    // are left out, and the file gets "now".
    const remoteMtime = driveTimeToMs(r.modifiedTime);
    const remoteCtime = remoteCreatedTime(r);
    await writeLocal(cPath, rd, remoteMtime, remoteCtime);
    // Without a created time in Drive, the copy's own created time is "now": not one to send.
    if (remoteCtime === undefined) ctimeNotes.set(cPath, "download");
    hooks.transfer?.({ phase: "upload", path: cPath });
    const cRemote = await uploadNew(cPath, rd, msToDriveTime(remoteMtime), msToDriveTime(remoteCtime));
    await record(cPath, cRemote);
    hooks.transfer?.({ phase: "upload", path });
    const originalCtime = earliest(localCreatedTime(path, expected.ctime), remoteCtime);
    const updated = await drive.updateFile(r.id, ld, msToDriveTime(expected.mtime), msToDriveTime(originalCtime));
    await record(path, updated);
    res.conflicts.push(path);
  };

  /**
   * The listing no longer shows a file this device synced. Before deleting the local copy, ask
   * Drive about the file itself, because a listing can miss files:
   * "gone": trashed, deleted, or listed at another path in the synced folder (renamed or moved);
   * "missed": Drive still has it in the synced folder, so the listing missed it;
   * "moved out": Drive still has it, outside the synced folder.
   */
  const driveCopyGone = async (s: SyncRecord): Promise<"gone" | "renamed" | "missed" | "moved out"> => {
    if (listedIds.has(s.remoteId)) return "renamed";
    const status = await drive.fileStatus(s.remoteId);
    if (!status.exists || status.trashed) return "gone";
    if (status.parents.some((p) => treeFolderIds.has(p))) return "missed";
    return "moved out";
  };
  const MISSED = "Drive still has this file, but its folder listing left it out. Nothing was deleted; the next sync tries again.";
  const rawWait = Number(settings.driveDeleteWaitMinutes ?? DEFAULT_DELETE_WAIT_MINUTES);
  const deleteWaitMs = (Number.isFinite(rawWait) ? Math.max(0, rawWait) : DEFAULT_DELETE_WAIT_MINUTES) * 60 * 1000;
  /**
   * A file trashed or deleted in Drive: true while the local copy should wait. The first sync
   * that finds it gone notes the time; a sync at least the wait later deletes it.
   */
  const waitBeforeDelete = (s: SyncRecord): boolean => {
    if (deleteWaitMs <= 0) return false;
    const now = Date.now();
    if (s.missingSince === undefined || s.missingSince > now) {
      s.missingSince = now;
      return true;
    }
    return now - s.missingSince < deleteWaitMs;
  };
  let waiting = 0;

  // ---- main pass ----------------------------------------------------------
  const paths = Array.from(new Set([...local.keys(), ...[...remote.keys()].filter(inScope), ...Object.keys(state).filter(inScope)])).sort();

  // ---- deletion limit -----------------------------------------------------
  // Count the deletions this sync could make before making any. Too many at once, or emptying
  // one side, usually means something went wrong (a vault that didn't load, a Drive folder that
  // was emptied or swapped), not that the user deleted it all: then nothing is deleted.
  let plannedLocal = 0, plannedRemote = 0;
  if (settings.propagateDeletes) {
    for (const path of paths) {
      const s = state[path];
      if (!s || isExcluded(path, rules, configDir, allowDotFiles)) continue;
      const l = local.get(path), r = remote.get(path);
      if (maxBytes > 0 && ((l && l.stat.size > maxBytes) || (r && Number(r.size ?? 0) > maxBytes))) continue;
      if (l && !r) plannedLocal++;
      else if (!l && r && !scope.readOnly && rev(r) === s.remoteRev) plannedRemote++;
    }
  }
  const plannedDeletes = plannedLocal + plannedRemote;
  const rawLimit = Number(settings.maxDeletesPerSync ?? DEFAULT_DELETION_LIMIT);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : DEFAULT_DELETION_LIMIT;
  const emptyLocal = plannedRemote > 1 && local.size === 0;
  const emptyRemote = plannedLocal > 1 && ![...remote.keys()].some(inScope);
  const holdDeletions = !options.allowDeletions && plannedDeletes > 0 &&
    ((limit > 0 && plannedDeletes > limit) || emptyLocal || emptyRemote);
  let held = 0;

  const work = () => res.uploaded + res.downloaded + res.retimed + res.deletedLocal + res.deletedRemote + res.conflicts.length;
  let lastCheckpointWork = 0;
  let lastCheckpointAt = Date.now();
  let done = 0;

  /** Sync one path. Errors are kept per file, so one bad file doesn't stop the others. */
  const syncPath = async (path: string): Promise<void> => {
    if (isExcluded(path, rules, configDir, allowDotFiles)) return;
    if (android?.blockedPaths.has(path)) {
      res.errors.push(`${path}: interrupted transfer needs recovery before syncing`);
      return;
    }
    try {
      const l = local.get(path);
      const r = remote.get(path);
      if (maxBytes > 0 && ((l && l.stat.size > maxBytes) || (r && Number(r.size ?? 0) > maxBytes))) {
        res.skipped.push(path);
        return;
      }
      const s = state[path];

      if (scope.readOnly) {
        await syncReadOnly(path, l, r, s);
        return;
      }

      if (l && r) {
        if (!s) {
          await resolveBothChanged(path, l, r); // first time we've seen both: compare contents
          return;
        }
        delete s.missingSince; // back in Drive
        const lChanged = await localChangedSince(l, s);
        const rChanged = rev(r) !== s.remoteRev || r.id !== s.remoteId;
        if (lChanged && rChanged) await resolveBothChanged(path, l, r);
        else if (lChanged) {
          const updated = await uploadLocal(path, r);
          await record(path, updated);
          res.uploaded++;
        } else if (rChanged) {
          await downloadLocal(path, r);
          await record(path, r);
          res.downloaded++;
        } else if (await followRemoteTimes(path, l, r, s)) {
          res.retimed++;
        } else if (!android && await pushCreatedTime(path, l, r, s)) {
          // Android sends no created time (see uploadLocal).
          res.retimed++;
        }
      } else if (l && !r) {
        let gone: "gone" | "renamed" | "missed" | "moved out" | null = null;
        if (s && settings.propagateDeletes && !(await localChangedSince(l, s))) {
          if (holdDeletions) { held++; return; }
          gone = await driveCopyGone(s);
          if (gone === "gone" && waitBeforeDelete(s)) { waiting++; return; }
        }
        if (gone === "gone" || gone === "renamed") {
          await trashLocalFile(path, l); // deleted in Drive -> delete here
          delete state[path];
          res.deletedLocal++;
        } else if (gone === "missed") {
          res.errors.push(`${path}: ${MISSED}`);
        } else {
          // A new local file, an edited one, or one moved out of the synced folder in Drive:
          // upload it as a new file.
          if (gone === "moved out") delete state[path];
          const created = await uploadLocal(path);
          await record(path, created);
          res.uploaded++;
        }
      } else if (!l && r) {
        if (s && settings.propagateDeletes && rev(r) === s.remoteRev) {
          if (holdDeletions) { held++; return; }
          // Obsidian's file list can lag behind the disk: a file that's there was not deleted.
          if (await vault.adapter.exists(path)) {
            res.errors.push(`${path}: Obsidian hasn't listed this file yet. Nothing was deleted; the next sync tries again.`);
            return;
          }
          // The listing may be minutes old: another device may have changed the file since.
          const fresh = await drive.getFile(r.id);
          if (rev(fresh) !== s.remoteRev) {
            await downloadLocal(path, fresh);
            await record(path, fresh);
            res.downloaded++;
            return;
          }
          await drive.trash(r.id); // deleted here -> move to Drive trash
          delete state[path];
          res.deletedRemote++;
        } else {
          await downloadLocal(path, r);
          await record(path, r);
          res.downloaded++;
        }
      } else {
        delete state[path]; // gone on both sides
      }
    } catch (e) {
      res.errors.push(`${path}: ${(e as Error).message}`);
    }
  };

  /** Save progress every 10 transfers or 5 seconds, one save at a time. */
  let saving: Promise<void> | null = null;
  const checkpoint = async () => {
    if (saving) return saving;
    if (!(work() - lastCheckpointWork >= 10 || (work() > lastCheckpointWork && Date.now() - lastCheckpointAt > 5000))) return;
    lastCheckpointWork = work();
    lastCheckpointAt = Date.now();
    saving = hooks.checkpoint().finally(() => { saving = null; });
    return saving;
  };

  // Zero-await fast path: skip completely unchanged files synchronously in memory (<2 ms for thousands of files),
  // sending only genuinely changed/new/deleted/oversized files through the async worker pool.
  const isUnchangedFast = (path: string): boolean => {
    if (isExcluded(path, rules, configDir, allowDotFiles)) return true;
    if (android?.blockedPaths.has(path)) return false;
    const l = local.get(path);
    const r = remote.get(path);
    const s = state[path];
    if (!l || !r || !s) return false;
    if (maxBytes > 0 && (l.stat.size > maxBytes || Number(r.size ?? 0) > maxBytes)) return false;
    if (s.missingSince !== undefined) return false;
    if (l.stat.mtime !== s.localMtime || l.stat.size !== s.localSize) return false;
    if (rev(r) !== s.remoteRev || r.id !== s.remoteId) return false;
    if (r.modifiedTime && s.remoteTime !== r.modifiedTime) return false;
    if (remoteCreatedText(r) !== s.remoteCtime) return false;
    if (!scope.readOnly && !android && !settings.createdTimesStopped && !s.ctimeFromDownload) {
      const cachedCtime = usableCreatedTime(l.stat.ctime);
      if (cachedCtime !== undefined && clearlyEarlier(cachedCtime, remoteCreatedTime(r)) && msToDriveTime(cachedCtime) !== s.ctimeNotKept) {
        return false;
      }
    }
    return true;
  };

  const activePaths: string[] = [];
  for (const path of paths) {
    if (isUnchangedFast(path)) done++;
    else activePaths.push(path);
  }
  if (activePaths.length > 0) {
    hooks.progress(done, paths.length, work());
  }

  // Several files at once: most of a sync is waiting on Drive. Android stages each transfer
  // through its own recovery journal, so it keeps one file at a time.
  const concurrency = android ? 1 : filesAtOnce(settings.filesAtOnce, Platform.isMobile === true);
  let next = 0;
  const worker = async () => {
    while (next < activePaths.length) {
      const path = activePaths[next++];
      done++;
      hooks.progress(done - 1, paths.length, work());
      await checkpoint();
      await syncPath(path);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, activePaths.length) }, worker));
  const lastSave = (): Promise<void> | null => saving; // set inside checkpoint()
  await lastSave();
  hooks.progress(paths.length, paths.length, work());
  if (held) {
    const why = emptyLocal ? "this device has no files in this folder"
      : emptyRemote ? "the Drive folder has no files"
      : `that is more than the deletion limit of ${limit}`;
    res.errors.unshift(
      `${scope.remotePath || "Drive folder"}: nothing was deleted. This sync would delete up to ${plannedLocal} file(s) on this device and ${plannedRemote} in Drive, and ${why}. ` +
        "Everything else synced. If you meant to delete them, run \"Sync now, allowing deletions\" from the command palette."
    );
  }
  res.heldDeletions = held;
  if (waiting) {
    res.warnings.push(`${waiting} file(s) were deleted in Drive. They're removed from this device once they've stayed deleted for ${Math.round(deleteWaitMs / 60000)} minute(s).`);
  }
  // Save the new changes position only after a clean sync: after any error, the next sync reads
  // the same changes again.
  if (!res.errors.length) {
    const folders = new Map<string, string>();
    for (const [path, id] of tree.folders) if (path === prefix || underPrefix(path, prefix)) folders.set(path === prefix ? "" : toRemote(path), id);
    await listing.commit(folders);
  }
  return res;
}
