import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import * as nodePath from "node:path";
import { promisify } from "node:util";
import { Platform } from "obsidian";
import { hashLocalFile } from "../src/checksum";
import { createCliApp, normalizeVaultPath } from "../src/cli-adapter";
import { acquireSyncLock, atomicWriteJson, resolveVaultRoot, runCli } from "../src/cli";
import { FOLDER_MIME } from "../src/drive";

const execFileAsync = promisify(execFile);

// Ensure unit calls inside this test bundle run in desktop mode.
Object.assign(Platform as unknown as Record<string, unknown>, {
  isMobile: false,
  isMobileApp: false,
  isAndroidApp: false,
  isDesktop: true,
  isDesktopApp: true,
});

interface MockDriveItem {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  modifiedTime: string;
  createdTime: string;
  properties?: Record<string, string>;
  bytes: Buffer;
  md5Checksum?: string;
  sha256Checksum?: string;
  size?: string;
  version: string;
}

interface MockChangeEntry {
  token: number;
  fileId: string;
}

/**
 * Real local HTTP server implementing Google OAuth2 /token and Google Drive v3 REST + Upload + Changes APIs
 * with binary-safe multipart parsing and real MD5/SHA-256 checksums.
 */
class MockGoogleDriveServer {
  private server: http.Server;
  private nextId = 1;
  private versionSeq = 1;
  private changeSeq = 1;
  readonly items = new Map<string, MockDriveItem>();
  readonly changes: MockChangeEntry[] = [];
  writeRequests = 0;
  port = 0;
  origin = "";

  constructor() {
    this.resetData();
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  resetData(): void {
    this.items.clear();
    this.changes.length = 0;
    this.nextId = 1;
    this.versionSeq = 1;
    this.changeSeq = 1;
    this.writeRequests = 0;
    const now = new Date().toISOString();
    this.items.set("root", {
      id: "root",
      name: "My Drive",
      mimeType: FOLDER_MIME,
      parents: [],
      trashed: false,
      modifiedTime: now,
      createdTime: now,
      bytes: Buffer.alloc(0),
      version: "1",
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
    this.port = addr.port;
    this.origin = `http://127.0.0.1:${this.port}`;
    return this.origin;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private recordChange(fileId: string): void {
    this.changes.push({ token: ++this.changeSeq, fileId });
  }

  private toFileJson(item: MockDriveItem): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      parents: item.parents,
      trashed: item.trashed,
      modifiedTime: item.modifiedTime,
      createdTime: item.createdTime,
      version: item.version,
      ownedByMe: true,
      capabilities: {
        canAddChildren: true,
        canEdit: true,
        canShare: true,
      },
    };
    if (item.mimeType !== FOLDER_MIME) {
      out.size = String(item.bytes.byteLength);
      out.md5Checksum = item.md5Checksum;
      out.sha256Checksum = item.sha256Checksum;
    }
    if (item.properties) {
      out.properties = item.properties;
    }
    return out;
  }

  private applyBinary(item: MockDriveItem, bytes: Buffer, meta?: Record<string, unknown>): void {
    item.bytes = Buffer.from(bytes);
    item.size = String(item.bytes.byteLength);
    item.md5Checksum = createHash("md5").update(item.bytes).digest("hex");
    item.sha256Checksum = createHash("sha256").update(item.bytes).digest("hex");
    item.version = String(++this.versionSeq);
    if (typeof meta?.modifiedTime === "string" && meta.modifiedTime) {
      item.modifiedTime = meta.modifiedTime;
    } else {
      item.modifiedTime = new Date().toISOString();
    }
    if (meta?.properties && typeof meta.properties === "object") {
      item.properties = { ...(item.properties ?? {}), ...(meta.properties as Record<string, string>) };
    }
  }

  private parseMultipart(rawBody: Buffer, contentType: string): { meta: Record<string, unknown>; data: Buffer } {
    const m = /boundary=([^\s;]+)/i.exec(contentType);
    if (!m) throw new Error(`Missing multipart boundary in ${contentType}`);
    const boundary = m[1].replace(/^"|"$/g, "");
    const delim = Buffer.from(`--${boundary}`);
    const sep = Buffer.from("\r\n\r\n");

    const firstStart = rawBody.indexOf(delim);
    if (firstStart < 0) throw new Error("Multipart first boundary not found");
    const part1HeaderStart = firstStart + delim.byteLength + 2; // skip \r\n
    const part1BodyStart = rawBody.indexOf(sep, part1HeaderStart);
    if (part1BodyStart < 0) throw new Error("Multipart part1 header separator not found");
    const secondDelim = rawBody.indexOf(delim, part1BodyStart + 4);
    if (secondDelim < 0) throw new Error("Multipart second boundary not found");

    const jsonBytes = rawBody.subarray(part1BodyStart + 4, secondDelim - 2); // trim trailing \r\n
    const meta = JSON.parse(jsonBytes.toString("utf8")) as Record<string, unknown>;

    const part2HeaderStart = secondDelim + delim.byteLength + 2;
    const part2BodyStart = rawBody.indexOf(sep, part2HeaderStart);
    if (part2BodyStart < 0) throw new Error("Multipart part2 header separator not found");
    const closingDelim = Buffer.from(`\r\n--${boundary}--`);
    const endIdx = rawBody.indexOf(closingDelim, part2BodyStart + 4);
    if (endIdx < 0) throw new Error("Multipart closing boundary not found");

    const data = rawBody.subarray(part2BodyStart + 4, endIdx);
    return { meta, data };
  }

  private matchQuery(item: MockDriveItem, q: string): boolean {
    if (!q) return true;
    if (q.includes("trashed = false") && item.trashed) return false;

    const parentMatch = /'([^']+)'\s+in\s+parents/.exec(q);
    if (parentMatch) {
      const parentId = parentMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      if (!item.parents.includes(parentId)) return false;
    }

    const nameMatch = /name\s*=\s*'((?:\\'|[^'])*)'/.exec(q);
    if (nameMatch) {
      const expectedName = nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      if (item.name !== expectedName) return false;
    }

    if (q.includes(`mimeType = '${FOLDER_MIME}'`)) {
      if (item.mimeType !== FOLDER_MIME) return false;
    }
    return true;
  }

  private async readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    return Buffer.concat(chunks);
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const text = JSON.stringify(payload);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(text);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = new URL(req.url ?? "/", this.origin);
      const rawBody = await this.readBody(req);

      // 1. OAuth2 Token Endpoint
      if (url.pathname === "/token" && method === "POST") {
        const params = new URLSearchParams(rawBody.toString("utf8"));
        const grantType = params.get("grant_type");
        if (grantType === "refresh_token") {
          if (params.get("refresh_token") !== "valid-refresh-token") {
            this.sendJson(res, 400, { error: "invalid_grant" });
            return;
          }
          this.sendJson(res, 200, {
            access_token: "mock-access-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
          return;
        }
        if (grantType === "authorization_code") {
          this.sendJson(res, 200, {
            access_token: "mock-access-token-from-code",
            refresh_token: "valid-refresh-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
          return;
        }
        this.sendJson(res, 400, { error: "unsupported_grant_type" });
        return;
      }

      // Verify Bearer token on Drive endpoints
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer mock-access-token")) {
        this.sendJson(res, 401, { error: "unauthorized" });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        this.writeRequests++;
      }

      // 2. Changes API
      if (url.pathname === "/drive/v3/changes/startPageToken" && method === "GET") {
        this.sendJson(res, 200, { startPageToken: String(this.changeSeq) });
        return;
      }
      if (url.pathname === "/drive/v3/changes" && method === "GET") {
        const since = Number(url.searchParams.get("pageToken") ?? "0");
        const relevant = this.changes.filter((c) => c.token > since);
        // Deduplicate by fileId keeping latest state
        const seen = new Set<string>();
        const outChanges: Array<Record<string, unknown>> = [];
        for (let i = relevant.length - 1; i >= 0; i--) {
          const fid = relevant[i].fileId;
          if (seen.has(fid)) continue;
          seen.add(fid);
          const item = this.items.get(fid);
          if (!item) {
            outChanges.unshift({ changeType: "file", fileId: fid, removed: true });
          } else {
            outChanges.unshift({
              changeType: "file",
              fileId: fid,
              removed: false,
              file: this.toFileJson(item),
            });
          }
        }
        this.sendJson(res, 200, {
          changes: outChanges,
          newStartPageToken: String(this.changeSeq),
        });
        return;
      }

      // 3. Upload API (create & update)
      if (url.pathname === "/upload/drive/v3/files" && method === "POST") {
        const ct = String(req.headers["content-type"] ?? "");
        const { meta, data } = this.parseMultipart(rawBody, ct);
        const id = `file_${this.nextId++}`;
        const now = new Date().toISOString();
        const item: MockDriveItem = {
          id,
          name: String(meta.name ?? "unnamed"),
          mimeType: String(meta.mimeType ?? "application/octet-stream"),
          parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : ["root"],
          trashed: false,
          modifiedTime: typeof meta.modifiedTime === "string" ? meta.modifiedTime : now,
          createdTime: now,
          bytes: Buffer.alloc(0),
          version: "1",
        };
        this.applyBinary(item, data, meta);
        this.items.set(id, item);
        this.recordChange(id);
        this.sendJson(res, 200, this.toFileJson(item));
        return;
      }

      const uploadPatchMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (uploadPatchMatch && method === "PATCH") {
        const id = decodeURIComponent(uploadPatchMatch[1]);
        const item = this.items.get(id);
        if (!item) {
          this.sendJson(res, 404, { error: "not_found" });
          return;
        }
        const uploadType = url.searchParams.get("uploadType");
        if (uploadType === "multipart") {
          const ct = String(req.headers["content-type"] ?? "");
          const { meta, data } = this.parseMultipart(rawBody, ct);
          this.applyBinary(item, data, meta);
        } else {
          this.applyBinary(item, rawBody);
        }
        this.recordChange(id);
        this.sendJson(res, 200, this.toFileJson(item));
        return;
      }

      // 4. Metadata & Folder Files API
      if (url.pathname === "/drive/v3/files" && method === "GET") {
        const q = url.searchParams.get("q") ?? "";
        const matched: Record<string, unknown>[] = [];
        for (const item of this.items.values()) {
          if (item.id === "root") continue;
          if (this.matchQuery(item, q)) {
            matched.push(this.toFileJson(item));
          }
        }
        this.sendJson(res, 200, { files: matched });
        return;
      }

      if (url.pathname === "/drive/v3/files" && method === "POST") {
        const meta = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
        const id = `folder_${this.nextId++}`;
        const now = new Date().toISOString();
        const item: MockDriveItem = {
          id,
          name: String(meta.name ?? "New Folder"),
          mimeType: String(meta.mimeType ?? FOLDER_MIME),
          parents: Array.isArray(meta.parents) ? (meta.parents as string[]) : ["root"],
          trashed: false,
          modifiedTime: now,
          createdTime: now,
          bytes: Buffer.alloc(0),
          version: String(++this.versionSeq),
        };
        this.items.set(id, item);
        this.recordChange(id);
        this.sendJson(res, 200, this.toFileJson(item));
        return;
      }

      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (fileMatch) {
        const id = decodeURIComponent(fileMatch[1]);
        const item = this.items.get(id);
        if (!item) {
          this.sendJson(res, 404, { error: "not_found" });
          return;
        }
        if (method === "GET") {
          if (url.searchParams.get("alt") === "media") {
            const rangeHeader = req.headers.range;
            if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
              const parts = rangeHeader.slice("bytes=".length).split("-");
              const start = Number(parts[0]);
              const end = parts[1] ? Number(parts[1]) : item.bytes.byteLength - 1;
              const slice = item.bytes.subarray(start, end + 1);
              res.writeHead(206, {
                "Content-Type": "application/octet-stream",
                "Content-Range": `bytes ${start}-${end}/${item.bytes.byteLength}`,
                "Content-Length": String(slice.byteLength),
              });
              res.end(slice);
              return;
            }
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(item.bytes.byteLength),
            });
            res.end(item.bytes);
            return;
          }
          this.sendJson(res, 200, this.toFileJson(item));
          return;
        }
        if (method === "PATCH") {
          const patch = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
          if (typeof patch.trashed === "boolean") {
            item.trashed = patch.trashed;
          }
          if (typeof patch.modifiedTime === "string") {
            item.modifiedTime = patch.modifiedTime;
          }
          if (patch.properties && typeof patch.properties === "object") {
            item.properties = { ...(item.properties ?? {}), ...(patch.properties as Record<string, string>) };
          }
          item.version = String(++this.versionSeq);
          this.recordChange(id);
          this.sendJson(res, 200, this.toFileJson(item));
          return;
        }
      }

      this.sendJson(res, 404, { error: `Unhandled route ${method} ${url.pathname}` });
    } catch (err) {
      this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

// Project-local sandbox directory (never uses OS %TEMP% to avoid permission restrictions).
const TMP_ROOT = nodePath.resolve(".tmp-cli-test");
let cliBundlePath = "";
let mockServer: MockGoogleDriveServer;

before(async () => {
  await fsp.rm(TMP_ROOT, { recursive: true, force: true });
  await fsp.mkdir(TMP_ROOT, { recursive: true });

  // Build production artifacts (`main.js` + `gdrive-sync-cli.cjs`) via esbuild.config.mjs in a subprocess
  // so esbuild itself is never bundled into the test file.
  await execFileAsync(process.execPath, [nodePath.resolve("esbuild.config.mjs"), "production"], {
    cwd: process.cwd(),
  });
  cliBundlePath = nodePath.resolve("gdrive-sync-cli.cjs");

  mockServer = new MockGoogleDriveServer();
  await mockServer.start();
});

after(async () => {
  if (mockServer) {
    await mockServer.stop();
  }
  await fsp.rm(TMP_ROOT, { recursive: true, force: true });
});

async function runCliProcess(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined> } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliBundlePath, ...args], {
      cwd: opts.cwd ?? process.cwd(),
      env: {
        ...process.env,
        GSYNC_MOCK_ORIGIN: mockServer.origin,
        ...opts.env,
      },
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

async function seedPluginConfig(
  vaultDir: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const dataPath = nodePath.join(vaultDir, ".obsidian", "plugins", "gsync", "data.json");
  await atomicWriteJson(dataPath, {
    settings: {
      clientId: "test-desktop-client-id.apps.googleusercontent.com",
      clientSecret: "GOCSPX-test-secret",
      refreshToken: "valid-refresh-token",
      remoteFolder: "Obsidian/box",
      syncDotFolders: true,
      propagateDeletes: true,
      maxDeletesPerSync: 50,
      driveDeleteWaitMinutes: 0,
      ...overrides,
    },
    state: {},
  });
  return dataPath;
}

test("CliDataAdapter: Windows/POSIX path normalization, streaming SHA-256 hash, and timestamped .trash protection", async () => {
  const vaultDir = nodePath.join(TMP_ROOT, "unit-adapter-vault");
  await fsp.mkdir(vaultDir, { recursive: true });

  assert.equal(normalizeVaultPath("小说正文\\第一卷\\第一章.md"), "小说正文/第一卷/第一章.md");
  assert.equal(normalizeVaultPath("/.claude\\skills//scifi-writer/SKILL.md/"), ".claude/skills/scifi-writer/SKILL.md");
  assert.equal(normalizeVaultPath(""), "");
  assert.throws(() => normalizeVaultPath("../outside.md"), /traversal/);
  assert.throws(() => normalizeVaultPath("小说正文\\..\\..\\secret.txt"), /traversal/);

  const { adapter, vault, fileManager } = createCliApp(vaultDir);

  // Write a >2 MiB mixed UTF-8 & binary file using Windows backslash path and stream-hash it via readLocalStream
  const bigBuf = Buffer.alloc(2 * 1024 * 1024 + 321);
  for (let i = 0; i < bigBuf.length; i++) bigBuf[i] = (i * 31 + 7) & 0xff;
  bigBuf.write("硬核科幻长篇正文流式校验块", 0, "utf8");
  const expectedSha256 = createHash("sha256").update(bigBuf).digest("hex");

  await adapter.writeBinary(
    "小说正文\\大体积章节.bin",
    bigBuf.buffer.slice(bigBuf.byteOffset, bigBuf.byteOffset + bigBuf.byteLength)
  );
  assert.equal(await adapter.exists("小说正文/大体积章节.bin"), true);

  const files = vault.getFiles();
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "小说正文/大体积章节.bin");

  const actualSha256 = await hashLocalFile(adapter, "小说正文\\大体积章节.bin");
  assert.equal(actualSha256, expectedSha256);

  // Trash twice with identical relative path -> both copies must survive safely inside .trash/
  await adapter.write("草稿/弃稿.md", "第一版弃稿原稿");
  const tfile1 = vault.getFileByPath("草稿/弃稿.md");
  assert.ok(tfile1, "standard file indexed as TFile");
  await fileManager.trashFile(tfile1);
  assert.equal(await adapter.exists("草稿/弃稿.md"), false);
  assert.equal(await adapter.read(".trash/草稿/弃稿.md"), "第一版弃稿原稿");

  await adapter.write("草稿/弃稿.md", "第二版同名弃稿原稿");
  await adapter.trashLocal("草稿\\弃稿.md");
  assert.equal(await adapter.exists("草稿/弃稿.md"), false);

  const trashedList = await adapter.list(".trash/草稿");
  assert.equal(trashedList.files.length, 2, "second deletion gets a timestamp suffix instead of overwriting");
  const contents = await Promise.all(trashedList.files.map((p) => adapter.read(p)));
  assert.deepEqual(contents.sort(), ["第一版弃稿原稿", "第二版同名弃稿原稿"].sort());
});

test("CLI end-to-end check & sync: Chinese filenames, .claude/skills sync, binary safety, isolation of .obsidian/.git/.trash, and upward --vault discovery", async () => {
  mockServer.resetData();
  const winVault = nodePath.join(TMP_ROOT, "vault-win");
  const linuxVault = nodePath.join(TMP_ROOT, "vault-linux-llm");
  await fsp.mkdir(winVault, { recursive: true });
  await fsp.mkdir(linuxVault, { recursive: true });

  await seedPluginConfig(winVault);
  await seedPluginConfig(linuxVault);

  // Populate Windows author vault with Chinese chapters, settings, hidden .claude skills, binary data, and isolated dot-dirs
  await fsp.mkdir(nodePath.join(winVault, "小说正文"), { recursive: true });
  await fsp.mkdir(nodePath.join(winVault, "设定"), { recursive: true });
  await fsp.mkdir(nodePath.join(winVault, ".claude", "skills", "V4_Workflow_Guardrails"), { recursive: true });
  await fsp.mkdir(nodePath.join(winVault, ".git"), { recursive: true });
  await fsp.mkdir(nodePath.join(winVault, ".trash"), { recursive: true });

  await fsp.writeFile(nodePath.join(winVault, "小说正文", "第一章_深空点火.md"), "# 第一章 深空点火\n推进剂阀门在零下两百度发出清脆的撞击声。", "utf8");
  await fsp.writeFile(nodePath.join(winVault, "设定", "飞船参数.md"), "比冲：18500s\n反应堆功率：4.2 GW", "utf8");
  await fsp.writeFile(
    nodePath.join(winVault, ".claude", "skills", "V4_Workflow_Guardrails", "SKILL.md"),
    "---\nname: V4_Workflow_Guardrails\n---\n严守限制视角与工业质感。",
    "utf8"
  );
  const rawBinary = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xfe, 0xed]);
  await fsp.writeFile(nodePath.join(winVault, "修补.bin"), rawBinary);

  // Files that MUST NEVER leak to Google Drive
  await fsp.writeFile(nodePath.join(winVault, ".obsidian", "workspace.json"), '{"main":"layout"}', "utf8");
  await fsp.writeFile(nodePath.join(winVault, ".git", "config"), "[core]\nrepositoryformatversion = 0", "utf8");
  await fsp.writeFile(nodePath.join(winVault, ".trash", "旧废稿.md"), "不应上传的回收站文件", "utf8");

  // Verify resolveVaultRoot walks upward from nested subdirectory
  const subDir = nodePath.join(winVault, "小说正文");
  assert.equal(resolveVaultRoot(undefined, subDir), winVault);

  // 1. Run `check --json` from inside subdirectory without `--vault`: must be 100% read-only (0 writes to Drive!)
  const check1 = await runCliProcess(["check", "--json"], { cwd: subDir });
  assert.equal(check1.code, 0, check1.stderr);
  const report1 = JSON.parse(check1.stdout) as {
    ok: boolean;
    state: string;
    remoteFolderExists: boolean;
    counts: { uploadNew: number };
    items: Array<{ path: string; action: string }>;
  };
  assert.equal(report1.ok, true);
  assert.equal(report1.state, "ahead");
  assert.equal(report1.remoteFolderExists, false);
  assert.equal(report1.counts.uploadNew, 4);
  assert.deepEqual(
    report1.items.map((i) => i.path).sort(),
    [".claude/skills/V4_Workflow_Guardrails/SKILL.md", "修补.bin", "小说正文/第一章_深空点火.md", "设定/飞船参数.md"].sort()
  );
  assert.equal(mockServer.writeRequests, 0, "check command must make zero write requests to Google Drive");

  // 2. Run `sync --json` on Windows vault -> uploads all 4 items atomically
  const syncWin1 = await runCliProcess(["sync", "--vault", winVault, "--json"]);
  assert.equal(syncWin1.code, 0, syncWin1.stderr);
  const syncRes1 = JSON.parse(syncWin1.stdout) as { ok: boolean; uploaded: number; errors: string[] };
  assert.equal(syncRes1.ok, true);
  assert.equal(syncRes1.uploaded, 4);
  assert.deepEqual(syncRes1.errors, []);

  // Verify no leftover .tmp or .sync.lock files in plugin directory, and data.json is valid JSON
  const pluginEntries = await fsp.readdir(nodePath.join(winVault, ".obsidian", "plugins", "gsync"));
  assert.equal(pluginEntries.some((f) => f.endsWith(".tmp") || f === ".sync.lock"), false);
  const savedWinData = JSON.parse(
    await fsp.readFile(nodePath.join(winVault, ".obsidian", "plugins", "gsync", "data.json"), "utf8")
  ) as { syncInProgress?: boolean; state: Record<string, unknown> };
  assert.equal(savedWinData.syncInProgress, false);
  assert.equal(Object.keys(savedWinData.state).length, 4);

  // Verify .obsidian, .git, .trash never leaked to Drive
  const remoteNames = [...mockServer.items.values()].map((i) => i.name);
  for (const forbidden of [".obsidian", "workspace.json", ".git", "config", ".trash", "旧废稿.md"]) {
    assert.equal(remoteNames.includes(forbidden), false, `Forbidden entry leaked to Drive: ${forbidden}`);
  }

  // Re-running check on Windows vault should now be `latest`
  const checkWinAfter = await runCliProcess(["check", "--vault", winVault, "--json"]);
  assert.equal(JSON.parse(checkWinAfter.stdout).state, "latest");

  // 3. Linux LLM machine checks (`stale` ↓) and syncs down all files including `.claude/skills/...`
  const checkLinux1 = await runCliProcess(["check", "--vault", linuxVault, "--json"]);
  assert.equal(checkLinux1.code, 0);
  const linuxPlan1 = JSON.parse(checkLinux1.stdout) as { state: string; has_update: boolean; counts: { downloadNew: number } };
  assert.equal(linuxPlan1.state, "stale");
  assert.equal(linuxPlan1.has_update, true);
  assert.equal(linuxPlan1.counts.downloadNew, 4);

  const syncLinux1 = await runCliProcess(["sync", "--vault", linuxVault, "--json"]);
  assert.equal(syncLinux1.code, 0, syncLinux1.stderr);
  assert.equal(JSON.parse(syncLinux1.stdout).downloaded, 4);

  assert.equal(
    await fsp.readFile(nodePath.join(linuxVault, ".claude", "skills", "V4_Workflow_Guardrails", "SKILL.md"), "utf8"),
    "---\nname: V4_Workflow_Guardrails\n---\n严守限制视角与工业质感。"
  );
  assert.equal(
    await fsp.readFile(nodePath.join(linuxVault, "小说正文", "第一章_深空点火.md"), "utf8"),
    "# 第一章 深空点火\n推进剂阀门在零下两百度发出清脆的撞击声。"
  );
  assert.deepEqual(await fsp.readFile(nodePath.join(linuxVault, "修补.bin")), rawBinary);

  // 4. Linux LLM updates `.claude` skill and writes a new chapter draft -> pushes -> Windows pulls incrementally
  const futureTime = new Date(Date.now() + 5000);
  const skillPathLinux = nodePath.join(linuxVault, ".claude", "skills", "V4_Workflow_Guardrails", "SKILL.md");
  await fsp.writeFile(skillPathLinux, "---\nname: V4_Workflow_Guardrails\n---\n严守限制视角与工业质感（v2 新增反AI味清单）。", "utf8");
  await fsp.utimes(skillPathLinux, futureTime, futureTime);
  await fsp.writeFile(nodePath.join(linuxVault, "小说正文", "第二章_轨道交会_初稿.md"), "# 第二章 轨道交会\n相对速度归零。", "utf8");

  const syncLinux2 = await runCliProcess(["sync", "--vault", linuxVault, "--json"]);
  assert.equal(syncLinux2.code, 0);
  assert.equal(JSON.parse(syncLinux2.stdout).uploaded, 2);

  const checkWin2 = await runCliProcess(["check", "--vault", winVault, "--json"]);
  assert.equal(JSON.parse(checkWin2.stdout).state, "stale");

  const syncWin2 = await runCliProcess(["sync", "--vault", winVault, "--json"]);
  assert.equal(syncWin2.code, 0);
  const syncWin2Json = JSON.parse(syncWin2.stdout) as { downloaded: number; listing: string };
  assert.equal(syncWin2Json.downloaded, 2);
  assert.equal(syncWin2Json.listing, "changes", "incremental Changes API cache used on subsequent sync");
  assert.match(
    await fsp.readFile(nodePath.join(winVault, ".claude", "skills", "V4_Workflow_Guardrails", "SKILL.md"), "utf8"),
    /v2 新增反AI味清单/
  );
  assert.equal(
    await fsp.readFile(nodePath.join(winVault, "小说正文", "第二章_轨道交会_初稿.md"), "utf8"),
    "# 第二章 轨道交会\n相对速度归零。"
  );
});

test("CLI conflict safety & soft deletions: two-way conflict keeps both copies, deletions move to .trash, and mass-delete circuit breaker holds until --allow-deletions", async () => {
  mockServer.resetData();
  const vaultA = nodePath.join(TMP_ROOT, "conflict-vault-a");
  const vaultB = nodePath.join(TMP_ROOT, "conflict-vault-b");
  await fsp.mkdir(nodePath.join(vaultA, "小说正文"), { recursive: true });
  await fsp.mkdir(nodePath.join(vaultA, ".claude", "skills"), { recursive: true });
  await fsp.mkdir(vaultB, { recursive: true });

  await seedPluginConfig(vaultA, { maxDeletesPerSync: 2 });
  await seedPluginConfig(vaultB, { maxDeletesPerSync: 2 });

  await fsp.writeFile(nodePath.join(vaultA, "小说正文", "第一章.md"), "初始定稿 v1", "utf8");
  await fsp.writeFile(nodePath.join(vaultA, "小说正文", "附录A.md"), "附录 A", "utf8");
  await fsp.writeFile(nodePath.join(vaultA, "小说正文", "附录B.md"), "附录 B", "utf8");
  await fsp.writeFile(nodePath.join(vaultA, "小说正文", "附录C.md"), "附录 C", "utf8");
  await fsp.writeFile(nodePath.join(vaultA, ".claude", "skills", "SKILL.md"), "写作技能 v1", "utf8");

  assert.equal((await runCliProcess(["sync", "--vault", vaultA, "--json"])).code, 0);
  assert.equal((await runCliProcess(["sync", "--vault", vaultB, "--json"])).code, 0);

  // 1. Both devices concurrently edit `小说正文/第一章.md` with different contents
  const t1 = new Date(Date.now() + 10_000);
  const t2 = new Date(Date.now() + 15_000);
  const chapA = nodePath.join(vaultA, "小说正文", "第一章.md");
  const chapB = nodePath.join(vaultB, "小说正文", "第一章.md");
  await fsp.writeFile(chapA, "作者在 Windows 修改的精修版（绝不能丢）", "utf8");
  await fsp.utimes(chapA, t1, t1);
  await fsp.writeFile(chapB, "远端 Linux LLM 并发修改的扩写版（也绝不能丢）", "utf8");
  await fsp.utimes(chapB, t2, t2);

  // Vault B syncs first -> updates remote
  assert.equal((await runCliProcess(["sync", "--vault", vaultB, "--json"])).code, 0);

  // Vault A runs `check` -> must report `conflict`
  const checkConflict = JSON.parse((await runCliProcess(["check", "--vault", vaultA, "--json"])).stdout) as {
    state: string;
    counts: { conflicts: number };
  };
  assert.equal(checkConflict.state, "conflict");
  assert.equal(checkConflict.counts.conflicts, 1);

  // Vault A runs `sync` -> keeps local as `第一章.md` and saves remote as `第一章 (conflict ...).md`
  const syncConflict = JSON.parse((await runCliProcess(["sync", "--vault", vaultA, "--json"])).stdout) as {
    ok: boolean;
    conflicts: string[];
  };
  assert.equal(syncConflict.ok, true);
  assert.deepEqual(syncConflict.conflicts, ["小说正文/第一章.md"]);

  const entriesA = await fsp.readdir(nodePath.join(vaultA, "小说正文"));
  const conflictCopyName = entriesA.find((n) => n.startsWith("第一章 (conflict ") && n.endsWith(".md"));
  assert.ok(conflictCopyName, "conflict copy created beside original note");
  assert.equal(await fsp.readFile(chapA, "utf8"), "作者在 Windows 修改的精修版（绝不能丢）");
  assert.equal(
    await fsp.readFile(nodePath.join(vaultA, "小说正文", conflictCopyName), "utf8"),
    "远端 Linux LLM 并发修改的扩写版（也绝不能丢）"
  );

  // Vault B syncs -> converges with both copies!
  assert.equal((await runCliProcess(["sync", "--vault", vaultB, "--json"])).code, 0);
  assert.equal(await fsp.readFile(chapB, "utf8"), "作者在 Windows 修改的精修版（绝不能丢）");
  assert.equal(
    await fsp.readFile(nodePath.join(vaultB, "小说正文", conflictCopyName), "utf8"),
    "远端 Linux LLM 并发修改的扩写版（也绝不能丢）"
  );

  // 2. Single-side deletion of 1 normal file + 1 `.claude` skill file (within maxDeletesPerSync=2)
  await fsp.unlink(nodePath.join(vaultB, "小说正文", "附录A.md"));
  await fsp.unlink(nodePath.join(vaultB, ".claude", "skills", "SKILL.md"));
  const delSyncB = JSON.parse((await runCliProcess(["sync", "--vault", vaultB, "--json"])).stdout) as {
    ok: boolean;
    deletedRemote: number;
  };
  assert.equal(delSyncB.ok, true);
  assert.equal(delSyncB.deletedRemote, 2);

  // Vault A syncs -> both deleted files must move safely to `<vaultA>/.trash/`, NOT permanently destroyed!
  const delSyncA = JSON.parse((await runCliProcess(["sync", "--vault", vaultA, "--json"])).stdout) as {
    ok: boolean;
    deletedLocal: number;
  };
  assert.equal(delSyncA.ok, true);
  assert.equal(delSyncA.deletedLocal, 2);
  assert.equal(await fsp.readFile(nodePath.join(vaultA, ".trash", "小说正文", "附录A.md"), "utf8"), "附录 A");
  assert.equal(await fsp.readFile(nodePath.join(vaultA, ".trash", ".claude", "skills", "SKILL.md"), "utf8"), "写作技能 v1");

  // 3. Mass deletion circuit breaker (`maxDeletesPerSync`: set to 1, delete 2 files -> held back!)
  const dataPathA = nodePath.join(vaultA, ".obsidian", "plugins", "gsync", "data.json");
  const rawA = JSON.parse(await fsp.readFile(dataPathA, "utf8")) as { settings: Record<string, unknown> };
  rawA.settings.maxDeletesPerSync = 1;
  await atomicWriteJson(dataPathA, rawA);

  await fsp.unlink(nodePath.join(vaultA, "小说正文", "附录B.md"));
  await fsp.unlink(nodePath.join(vaultA, "小说正文", "附录C.md"));

  const checkHeld = JSON.parse((await runCliProcess(["check", "--vault", vaultA, "--json"])).stdout) as {
    state: string;
    holdDeletions: boolean;
  };
  assert.equal(checkHeld.holdDeletions, true);
  assert.equal(checkHeld.state, "conflict");

  const syncHeld = await runCliProcess(["sync", "--vault", vaultA, "--json"]);
  const syncHeldJson = JSON.parse(syncHeld.stdout) as { ok: boolean; heldDeletions: number; deletedRemote: number };
  assert.equal(syncHeld.code, 1);
  assert.equal(syncHeldJson.ok, false);
  assert.equal(syncHeldJson.heldDeletions, 2);
  assert.equal(syncHeldJson.deletedRemote, 0);

  // Passing `--allow-deletions` explicitly releases the circuit breaker for this run
  const syncAllowed = await runCliProcess(["sync", "--vault", vaultA, "--allow-deletions", "--json"]);
  const syncAllowedJson = JSON.parse(syncAllowed.stdout) as { ok: boolean; deletedRemote: number };
  assert.equal(syncAllowed.code, 0, syncAllowed.stderr);
  assert.equal(syncAllowedJson.ok, true);
  assert.equal(syncAllowedJson.deletedRemote, 2);
});

test("CLI .sync.lock concurrency guard, dead-PID stale lock recovery, and `auth` loopback token persistence", async () => {
  mockServer.resetData();
  const lockVault = nodePath.join(TMP_ROOT, "lock-and-auth-vault");
  await fsp.mkdir(lockVault, { recursive: true });
  await seedPluginConfig(lockVault);

  const lockFile = nodePath.join(lockVault, ".obsidian", "plugins", "gsync", ".sync.lock");

  // 1. Active lock held by current live PID blocks concurrent sync
  const activeLock = await acquireSyncLock(lockFile);
  try {
    const blocked = await runCliProcess(["sync", "--vault", lockVault, "--json"]);
    assert.equal(blocked.code, 1);
    const blockedJson = JSON.parse(blocked.stdout) as { ok: boolean; errors: string[] };
    assert.equal(blockedJson.ok, false);
    assert.match(blockedJson.errors[0], /另一个同步进程正在运行/);
  } finally {
    await activeLock.release();
  }

  // 2. Stale lock left by a crashed/non-existent PID is automatically cleaned up
  await atomicWriteJson(lockFile, {
    pid: 99999999,
    hostname: "",
    startedAt: Date.now() - 10_000,
    token: "crashed-token",
  });
  const recovered = await runCliProcess(["sync", "--vault", lockVault, "--json"]);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).ok, true);
  await assert.rejects(fsp.stat(lockFile), /ENOENT/);

  // 3. `auth` subcommand binds 127.0.0.1 loopback callback, exchanges code, and atomically writes refreshToken
  const authVault = nodePath.join(TMP_ROOT, "fresh-auth-vault");
  await fsp.mkdir(authVault, { recursive: true });

  const prevMock = (globalThis as { requestUrlMock?: unknown }).requestUrlMock;
  (globalThis as { requestUrlMock?: (p: { url: string }) => Promise<unknown> }).requestUrlMock = async (param) => {
    assert.equal(param.url, "https://oauth2.googleapis.com/token");
    const payload = JSON.stringify({
      access_token: "fresh-loopback-access",
      refresh_token: "fresh-loopback-refresh-token",
      expires_in: 3600,
    });
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      text: payload,
      json: JSON.parse(payload),
      arrayBuffer: new TextEncoder().encode(payload).buffer,
    };
  };

  try {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const authPromise = runCli(
      [
        "auth",
        "--vault",
        authVault,
        "--client-id",
        "loopback-cid.apps.googleusercontent.com",
        "--client-secret",
        "GOCSPX-loopback-sec",
        "--remote-folder",
        "Obsidian/NovelBox",
        "--no-browser",
        "--json",
      ],
      {
        stdout: (line) => stdoutLines.push(line),
        stderr: (line) => stderrLines.push(line),
      }
    );

    // Wait for stderr to emit `Auth URL: https://accounts.google.com/...`
    let authUrlStr = "";
    for (let i = 0; i < 50; i++) {
      const line = stderrLines.find((l) => l.startsWith("Auth URL: "));
      if (line) {
        authUrlStr = line.slice("Auth URL: ".length).trim();
        break;
      }
      await new Promise<void>((r) => setTimeout(r, 20));
    }
    assert.ok(authUrlStr, "CLI auth printed authorization URL");
    const googleAuthUrl = new URL(authUrlStr);
    const redirectUri = googleAuthUrl.searchParams.get("redirect_uri");
    const state = googleAuthUrl.searchParams.get("state");
    assert.ok(redirectUri?.startsWith("http://127.0.0.1:"));
    assert.ok(state);

    // Simulate browser redirected back to 127.0.0.1:<port>/callback?code=...&state=...
    const callbackRes = await fetch(`${redirectUri}?code=test-oauth-code&state=${encodeURIComponent(state)}`);
    assert.equal(callbackRes.status, 200);

    const exitCode = await authPromise;
    assert.equal(exitCode, 0);
    const authResult = JSON.parse(stdoutLines.join("\n")) as { ok: boolean; remoteFolder: string };
    assert.equal(authResult.ok, true);
    assert.equal(authResult.remoteFolder, "Obsidian/NovelBox");

    const savedAuthData = JSON.parse(
      await fsp.readFile(nodePath.join(authVault, ".obsidian", "plugins", "gsync", "data.json"), "utf8")
    ) as { settings: { refreshToken: string; clientId: string; remoteFolder: string } };
    assert.equal(savedAuthData.settings.refreshToken, "fresh-loopback-refresh-token");
    assert.equal(savedAuthData.settings.clientId, "loopback-cid.apps.googleusercontent.com");
    assert.equal(savedAuthData.settings.remoteFolder, "Obsidian/NovelBox");
  } finally {
    (globalThis as { requestUrlMock?: unknown }).requestUrlMock = prevMock;
  }
});
