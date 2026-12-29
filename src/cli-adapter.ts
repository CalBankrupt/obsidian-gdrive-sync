/* global process -- Node.js CLI runtime */
import { createReadStream, readdirSync, statSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { TFile } from "obsidian";
import type { App, DataAdapter, DataWriteOptions, ListedFiles, Stat, TAbstractFile, TFolder, Vault } from "obsidian";
import { assertLocalUnchanged, LOCAL_READ_CHUNK_SIZE } from "./local-files";
import { assertTransferChunkBytes } from "./transfer-settings";

/**
 * Normalizes any Windows (`\`) or POSIX (`/`) vault-relative path into a strict POSIX
 * relative path (`""` for vault root, `"dir/file.md"` for entries). Rejects `..` traversal.
 */
export function normalizeVaultPath(rawPath: string): string {
  const unified = rawPath.replace(/\\/g, "/").trim();
  if (!unified || unified === "/" || unified === ".") return "";
  const rawSegments = unified.split("/");
  const out: string[] = [];
  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`Path traversal outside vault is not allowed: "${rawPath}"`);
    }
    out.push(seg);
  }
  return out.join("/");
}

/**
 * Resolves a vault-relative path to an absolute OS path inside `vaultRoot`,
 * guaranteeing that it cannot escape `vaultRoot`.
 */
export function resolveInsideVault(vaultRoot: string, rawPath: string): { rel: string; fsPath: string } {
  const root = nodePath.resolve(vaultRoot);
  const rel = normalizeVaultPath(rawPath);
  if (!rel) return { rel: "", fsPath: root };
  const fsPath = nodePath.resolve(root, ...rel.split("/"));
  const rootWithSep = root.endsWith(nodePath.sep) ? root : root + nodePath.sep;
  if (fsPath !== root && !fsPath.startsWith(rootWithSep)) {
    throw new Error(`Resolved path escaped vault root: "${rawPath}"`);
  }
  return { rel, fsPath };
}

function toExactArrayBuffer(buf: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy.buffer;
}

function getErrCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isMissingError(err: unknown): boolean {
  const code = getErrCode(err);
  return code === "ENOENT" || code === "ENOTDIR";
}

function isTransientRenameError(err: unknown): boolean {
  const code = getErrCode(err);
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dest: string, retries = 3): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (e) {
      if (i < retries && isTransientRenameError(e)) {
        await sleepMs(25 * (i + 1));
        continue;
      }
      throw e;
    }
  }
}

async function moveAcrossDevicesSafe(src: string, dest: string): Promise<void> {
  try {
    await renameWithRetry(src, dest);
  } catch (e) {
    const code = getErrCode(e);
    if (code !== "EXDEV") throw e;
    const st = await fsp.stat(src);
    if (st.isDirectory()) {
      await fsp.cp(src, dest, { recursive: true, preserveTimestamps: true });
      await fsp.rm(src, { recursive: true, force: true });
    } else {
      await fsp.copyFile(src, dest);
      await fsp.utimes(dest, st.atime, st.mtime).catch(() => undefined);
      await fsp.unlink(src);
    }
  }
}

function formatTrashTimestamp(d = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function appendStampToPath(relPath: string, stamp: string): string {
  const slash = relPath.lastIndexOf("/");
  const dir = slash >= 0 ? relPath.slice(0, slash + 1) : "";
  const file = relPath.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  if (dot > 0) {
    return `${dir}${file.slice(0, dot)}.${stamp}${file.slice(dot)}`;
  }
  return `${dir}${file}.${stamp}`;
}

export class CliDataAdapter implements DataAdapter {
  readonly vaultRoot: string;

  constructor(vaultRoot: string) {
    this.vaultRoot = nodePath.resolve(vaultRoot);
  }

  getName(): string {
    return nodePath.basename(this.vaultRoot);
  }

  getBasePath(): string {
    return this.vaultRoot;
  }

  private resolve(rawPath: string): { rel: string; fsPath: string } {
    return resolveInsideVault(this.vaultRoot, rawPath);
  }

  async exists(normalizedPath: string, _sensitive?: boolean): Promise<boolean> {
    const { fsPath } = this.resolve(normalizedPath);
    try {
      await fsp.stat(fsPath);
      return true;
    } catch (e) {
      if (isMissingError(e)) return false;
      throw e;
    }
  }

  async stat(normalizedPath: string): Promise<Stat | null> {
    const { fsPath } = this.resolve(normalizedPath);
    try {
      const st = await fsp.stat(fsPath);
      if (!st.isFile() && !st.isDirectory()) return null;
      const ctimeRaw = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
      return {
        type: st.isDirectory() ? "folder" : "file",
        ctime: Math.round(ctimeRaw),
        mtime: Math.round(st.mtimeMs),
        size: st.size,
      };
    } catch (e) {
      if (isMissingError(e)) return null;
      throw e;
    }
  }

  async list(normalizedPath: string): Promise<ListedFiles> {
    const { rel, fsPath } = this.resolve(normalizedPath);
    let entries;
    try {
      entries = await fsp.readdir(fsPath, { withFileTypes: true });
    } catch (e) {
      if (isMissingError(e)) return { files: [], folders: [] };
      throw e;
    }

    const files: string[] = [];
    const folders: string[] = [];
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isFile()) {
        files.push(childRel);
      } else if (entry.isDirectory()) {
        folders.push(childRel);
      } else if (entry.isSymbolicLink()) {
        try {
          const targetStat = await fsp.stat(nodePath.join(fsPath, entry.name));
          if (targetStat.isFile()) files.push(childRel);
          else if (targetStat.isDirectory()) folders.push(childRel);
        } catch {
          /* ignore broken symlink */
        }
      }
    }
    files.sort();
    folders.sort();
    return { files, folders };
  }

  async read(normalizedPath: string): Promise<string> {
    const { fsPath } = this.resolve(normalizedPath);
    return fsp.readFile(fsPath, "utf8");
  }

  async readBinary(normalizedPath: string): Promise<ArrayBuffer> {
    const { fsPath } = this.resolve(normalizedPath);
    const buf = await fsp.readFile(fsPath);
    return toExactArrayBuffer(buf);
  }

  async write(normalizedPath: string, data: string, options?: DataWriteOptions): Promise<void> {
    const encoded = new TextEncoder().encode(data);
    await this.writeBytes(normalizedPath, encoded, options);
  }

  async writeBinary(normalizedPath: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
    await this.writeBytes(normalizedPath, new Uint8Array(data), options);
  }

  private async writeBytes(normalizedPath: string, bytes: Uint8Array, options?: DataWriteOptions): Promise<void> {
    const { rel, fsPath } = this.resolve(normalizedPath);
    if (!rel) throw new Error("Cannot overwrite vault root directory as a file");
    const parentDir = nodePath.dirname(fsPath);
    await fsp.mkdir(parentDir, { recursive: true });

    const tmpPath = `${fsPath}.${process.pid}.${randomUUID().slice(0, 8)}.gsynctmp`;
    let cleaned = false;
    try {
      await fsp.writeFile(tmpPath, bytes);
      if (options?.mtime !== undefined && Number.isFinite(options.mtime) && options.mtime > 0) {
        const mtimeDate = new Date(Math.round(options.mtime));
        await fsp.utimes(tmpPath, mtimeDate, mtimeDate);
      }
      await renameWithRetry(tmpPath, fsPath);
      cleaned = true;
      if (options?.mtime !== undefined && Number.isFinite(options.mtime) && options.mtime > 0) {
        const mtimeDate = new Date(Math.round(options.mtime));
        await fsp.utimes(fsPath, mtimeDate, mtimeDate).catch(() => undefined);
      }
    } finally {
      if (!cleaned) {
        await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
      }
    }
  }

  async append(normalizedPath: string, data: string, options?: DataWriteOptions): Promise<void> {
    const { fsPath } = this.resolve(normalizedPath);
    await fsp.mkdir(nodePath.dirname(fsPath), { recursive: true });
    await fsp.appendFile(fsPath, data, "utf8");
    if (options?.mtime !== undefined && Number.isFinite(options.mtime) && options.mtime > 0) {
      const d = new Date(Math.round(options.mtime));
      await fsp.utimes(fsPath, d, d);
    }
  }

  async appendBinary(normalizedPath: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
    const { fsPath } = this.resolve(normalizedPath);
    await fsp.mkdir(nodePath.dirname(fsPath), { recursive: true });
    await fsp.appendFile(fsPath, new Uint8Array(data));
    if (options?.mtime !== undefined && Number.isFinite(options.mtime) && options.mtime > 0) {
      const d = new Date(Math.round(options.mtime));
      await fsp.utimes(fsPath, d, d);
    }
  }

  async process(normalizedPath: string, fn: (data: string) => string, options?: DataWriteOptions): Promise<string> {
    const current = await this.read(normalizedPath);
    const updated = fn(current);
    await this.write(normalizedPath, updated, options);
    return updated;
  }

  getResourcePath(normalizedPath: string): string {
    const { fsPath } = this.resolve(normalizedPath);
    return pathToFileURL(fsPath).href;
  }

  async mkdir(normalizedPath: string): Promise<void> {
    const { fsPath } = this.resolve(normalizedPath);
    await fsp.mkdir(fsPath, { recursive: true });
  }

  /**
   * Moves a vault file or folder safely into `<vault>/.trash/` without ever hard-deleting user content.
   * When a target path already exists in `.trash/`, appends a timestamp + sequence suffix automatically.
   */
  async trashLocal(normalizedPath: string): Promise<void> {
    const { rel, fsPath } = this.resolve(normalizedPath);
    if (!rel || rel === ".trash" || rel.startsWith(".trash/")) return;

    try {
      await fsp.stat(fsPath);
    } catch (e) {
      if (isMissingError(e)) return;
      throw e;
    }

    let candidateRel = `.trash/${rel}`;
    let counter = 0;
    while (await this.exists(candidateRel)) {
      counter++;
      const stamp = counter === 1 ? formatTrashTimestamp() : `${formatTrashTimestamp()}-${counter}`;
      candidateRel = `.trash/${appendStampToPath(rel, stamp)}`;
    }

    const { fsPath: trashFsPath } = this.resolve(candidateRel);
    await fsp.mkdir(nodePath.dirname(trashFsPath), { recursive: true });
    await moveAcrossDevicesSafe(fsPath, trashFsPath);
  }

  async trashSystem(normalizedPath: string): Promise<boolean> {
    await this.trashLocal(normalizedPath);
    return true;
  }

  async rmdir(normalizedPath: string, recursive: boolean): Promise<void> {
    const { rel, fsPath } = this.resolve(normalizedPath);
    if (!rel) throw new Error("Cannot remove vault root");
    if (!rel.startsWith(".trash/") && recursive) {
      await this.trashLocal(rel);
      return;
    }
    if (recursive) {
      await fsp.rm(fsPath, { recursive: true, force: true });
    } else {
      await fsp.rmdir(fsPath);
    }
  }

  async remove(normalizedPath: string): Promise<void> {
    const { rel, fsPath } = this.resolve(normalizedPath);
    if (!rel) throw new Error("Cannot remove vault root");
    // Protect user notes & skills: always move into .trash unless already cleaning inside .trash.
    if (rel !== ".trash" && !rel.startsWith(".trash/")) {
      await this.trashLocal(rel);
      return;
    }
    await fsp.rm(fsPath, { force: true });
  }

  async rename(normalizedPath: string, normalizedNewPath: string): Promise<void> {
    const src = this.resolve(normalizedPath);
    const dst = this.resolve(normalizedNewPath);
    if (!src.rel || !dst.rel) throw new Error("Cannot rename vault root");
    await fsp.mkdir(nodePath.dirname(dst.fsPath), { recursive: true });
    await moveAcrossDevicesSafe(src.fsPath, dst.fsPath);
  }

  async copy(normalizedPath: string, normalizedNewPath: string): Promise<void> {
    const src = this.resolve(normalizedPath);
    const dst = this.resolve(normalizedNewPath);
    if (!src.rel || !dst.rel) throw new Error("Cannot copy vault root");
    await fsp.mkdir(nodePath.dirname(dst.fsPath), { recursive: true });
    await fsp.copyFile(src.fsPath, dst.fsPath);
  }

  /**
   * Chunked local stream reader used by `readLocalChunks` in `src/local-files.ts`
   * so SHA-256 checksums and chunked uploads stream directly via `fs.createReadStream`
   * without relying on browser `fetch("file://...")`.
   */
  async *readLocalStream(normalizedPath: string, chunkSize = LOCAL_READ_CHUNK_SIZE): AsyncGenerator<ArrayBuffer> {
    assertTransferChunkBytes(chunkSize);
    const before = await this.stat(normalizedPath);
    if (!before || before.type !== "file") {
      throw new Error("Local file is missing");
    }
    const { fsPath } = this.resolve(normalizedPath);
    const stream = createReadStream(fsPath, { highWaterMark: chunkSize });
    let buffer = new Uint8Array(chunkSize);
    let used = 0;
    let total = 0;

    try {
      for await (const rawChunk of stream) {
        const value =
          rawChunk instanceof Uint8Array
            ? rawChunk
            : typeof rawChunk === "string"
            ? new TextEncoder().encode(rawChunk)
            : new Uint8Array(rawChunk as ArrayBufferLike);
        total += value.byteLength;
        if (total > before.size) {
          throw new Error("Local file changed during read");
        }
        let offset = 0;
        while (offset < value.byteLength) {
          if (used === buffer.length) {
            yield buffer.buffer;
            buffer = new Uint8Array(chunkSize);
            used = 0;
          }
          const count = Math.min(buffer.length - used, value.byteLength - offset);
          buffer.set(value.subarray(offset, offset + count), used);
          offset += count;
          used += count;
        }
      }
      if (total !== before.size) {
        throw new Error("Incomplete local file stream");
      }
      await assertLocalUnchanged(this, normalizedPath, before);
      if (used > 0) {
        yield used === buffer.length ? buffer.buffer : toExactArrayBuffer(buffer.subarray(0, used));
      }
    } finally {
      stream.destroy();
    }
  }
}

class CliFolderNode {
  vault: unknown;
  path: string;
  name: string;
  parent: TFolder | null = null;
  children: TAbstractFile[] = [];

  constructor(vault: unknown, relPath: string) {
    this.vault = vault;
    this.path = relPath;
    this.name = relPath ? relPath.slice(relPath.lastIndexOf("/") + 1) : "";
  }

  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }
}

function parseFileNameParts(name: string): { basename: string; extension: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { basename: name, extension: "" };
  return { basename: name.slice(0, dot), extension: name.slice(dot + 1) };
}

export class CliVault {
  readonly adapter: CliDataAdapter;
  readonly configDir: string;

  constructor(adapter: CliDataAdapter, configDir = ".obsidian") {
    this.adapter = adapter;
    this.configDir = normalizeVaultPath(configDir) || ".obsidian";
  }

  getName(): string {
    return this.adapter.getName();
  }

  private buildTFile(relPath: string, st: { ctime: number; mtime: number; size: number }): TFile {
    const name = relPath.slice(relPath.lastIndexOf("/") + 1);
    const { basename, extension } = parseFileNameParts(name);
    const proto = typeof TFile === "function" && TFile.prototype ? TFile.prototype : Object.prototype;
    return Object.assign(Object.create(proto) as TFile, {
      vault: this as unknown as Vault,
      path: relPath,
      name,
      basename,
      extension,
      parent: null,
      stat: {
        ctime: st.ctime,
        mtime: st.mtime,
        size: st.size,
      },
    });
  }

  getRoot(): TFolder {
    return new CliFolderNode(this, "") as unknown as TFolder;
  }

  getAbstractFileByPath(rawPath: string): TAbstractFile | null {
    const { rel, fsPath } = resolveInsideVault(this.adapter.vaultRoot, rawPath);
    if (!rel) return this.getRoot();
    // Match Obsidian Vault index behavior: dot-paths (.obsidian, .claude, .git, .trash) are not indexed as Vault TFiles.
    if (rel.split("/").some((seg) => seg.startsWith("."))) {
      return null;
    }
    const st = statSync(fsPath, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isFile()) {
      const ctimeRaw = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
      return this.buildTFile(rel, {
        ctime: Math.round(ctimeRaw),
        mtime: Math.round(st.mtimeMs),
        size: st.size,
      });
    }
    if (st.isDirectory()) {
      return new CliFolderNode(this, rel) as unknown as TFolder;
    }
    return null;
  }

  getFileByPath(rawPath: string): TFile | null {
    const f = this.getAbstractFileByPath(rawPath);
    return f instanceof TFile ? f : null;
  }

  getFolderByPath(rawPath: string): TFolder | null {
    const f = this.getAbstractFileByPath(rawPath);
    return f && !(f instanceof TFile) ? (f as TFolder) : null;
  }

  /**
   * Lists all standard non-hidden vault files with POSIX relative paths.
   * Hidden dot-folders (e.g. `.claude/skills/`) are walked via `adapter.list()` by `collectLocalFiles`
   * when `syncDotFolders` is enabled, matching Obsidian's native architecture.
   */
  getFiles(): TFile[] {
    const results: TFile[] = [];
    const walk = (relDir: string, fsDir: string) => {
      let entries;
      try {
        entries = readdirSync(fsDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        const childFs = nodePath.join(fsDir, entry.name);
        if (entry.isFile()) {
          const st = statSync(childFs, { throwIfNoEntry: false });
          if (!st || !st.isFile()) continue;
          const ctimeRaw = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
          results.push(
            this.buildTFile(childRel, {
              ctime: Math.round(ctimeRaw),
              mtime: Math.round(st.mtimeMs),
              size: st.size,
            })
          );
        } else if (entry.isDirectory()) {
          walk(childRel, childFs);
        } else if (entry.isSymbolicLink()) {
          const st = statSync(childFs, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isFile()) {
            const ctimeRaw = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
            results.push(
              this.buildTFile(childRel, {
                ctime: Math.round(ctimeRaw),
                mtime: Math.round(st.mtimeMs),
                size: st.size,
              })
            );
          } else if (st.isDirectory()) {
            walk(childRel, childFs);
          }
        }
      }
    };
    walk("", this.adapter.vaultRoot);
    results.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return results;
  }

  async createFolder(rawPath: string): Promise<TFolder> {
    const rel = normalizeVaultPath(rawPath);
    await this.adapter.mkdir(rel);
    return new CliFolderNode(this, rel) as unknown as TFolder;
  }

  async create(rawPath: string, data: string, options?: DataWriteOptions): Promise<TFile> {
    const rel = normalizeVaultPath(rawPath);
    await this.adapter.write(rel, data, options);
    const st = await this.adapter.stat(rel);
    if (!st) throw new Error(`Failed to stat created file: ${rel}`);
    return this.buildTFile(rel, st);
  }

  async createBinary(rawPath: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<TFile> {
    const rel = normalizeVaultPath(rawPath);
    await this.adapter.writeBinary(rel, data, options);
    const st = await this.adapter.stat(rel);
    if (!st) throw new Error(`Failed to stat created file: ${rel}`);
    return this.buildTFile(rel, st);
  }

  async read(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }

  async cachedRead(file: TFile): Promise<string> {
    return this.adapter.read(file.path);
  }

  async readBinary(file: TFile): Promise<ArrayBuffer> {
    return this.adapter.readBinary(file.path);
  }

  async modify(file: TFile, data: string, options?: DataWriteOptions): Promise<void> {
    await this.adapter.write(file.path, data, options);
    const st = await this.adapter.stat(file.path);
    if (st) {
      file.stat = { ctime: st.ctime, mtime: st.mtime, size: st.size };
    }
  }

  async modifyBinary(file: TFile, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
    await this.adapter.writeBinary(file.path, data, options);
    const st = await this.adapter.stat(file.path);
    if (st) {
      file.stat = { ctime: st.ctime, mtime: st.mtime, size: st.size };
    }
  }

  async trash(file: TAbstractFile, _system?: boolean): Promise<void> {
    await this.adapter.trashLocal(file.path);
  }

  async delete(file: TAbstractFile, _force?: boolean): Promise<void> {
    await this.adapter.trashLocal(file.path);
  }

  async rename(file: TAbstractFile, newPath: string): Promise<void> {
    const relNew = normalizeVaultPath(newPath);
    await this.adapter.rename(file.path, relNew);
    file.path = relNew;
    file.name = relNew.slice(relNew.lastIndexOf("/") + 1);
  }
}

export class CliFileManager {
  constructor(private readonly adapter: CliDataAdapter) {}

  async trashFile(file: TAbstractFile): Promise<void> {
    await this.adapter.trashLocal(file.path);
  }

  async renameFile(file: TAbstractFile, newPath: string): Promise<void> {
    const relNew = normalizeVaultPath(newPath);
    await this.adapter.rename(file.path, relNew);
    file.path = relNew;
    file.name = relNew.slice(relNew.lastIndexOf("/") + 1);
  }
}

export interface CliAppBundle {
  app: App;
  adapter: CliDataAdapter;
  vault: CliVault;
  fileManager: CliFileManager;
}

export function createCliApp(vaultRoot: string, configDir = ".obsidian"): CliAppBundle {
  const adapter = new CliDataAdapter(vaultRoot);
  const vault = new CliVault(adapter, configDir);
  const fileManager = new CliFileManager(adapter);
  const workspace = {
    iterateAllLeaves: () => undefined,
  };
  const app = {
    vault: vault as unknown as Vault,
    fileManager,
    workspace,
  } as unknown as App;

  return { app, adapter, vault, fileManager };
}
