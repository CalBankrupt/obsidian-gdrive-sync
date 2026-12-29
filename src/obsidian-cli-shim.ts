/* global process -- Node.js CLI runtime */
import { webcrypto } from "node:crypto";

// Provide global browser-compatible timers/crypto expected by shared sync modules (e.g. window.setTimeout in drive.ts).
const g = globalThis as Record<string, unknown>;
if (typeof g.window === "undefined") {
  g.window = globalThis;
}
if (typeof g.crypto === "undefined") {
  g.crypto = webcrypto;
}

export const Platform = {
  isMobile: false,
  isMobileApp: false,
  isAndroidApp: false,
  isIosApp: false,
  isPhone: false,
  isTablet: false,
  isDesktop: true,
  isDesktopApp: true,
  isWin: process.platform === "win32",
  isLinux: process.platform === "linux",
  isMacOS: process.platform === "darwin",
  isSafari: false,
  resourcePathPrefix: "file:///",
};

export interface FileStats {
  ctime: number;
  mtime: number;
  size: number;
}

export interface Stat extends FileStats {
  type: "file" | "folder";
}

export interface ListedFiles {
  files: string[];
  folders: string[];
}

export interface DataWriteOptions {
  ctime?: number;
  mtime?: number;
}

export function normalizePath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
  return cleaned || "/";
}

export class TAbstractFile {
  vault: unknown = null;
  path = "";
  name = "";
  parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
  stat: FileStats = { ctime: 0, mtime: 0, size: 0 };
  basename = "";
  extension = "";
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }
}

export class Notice {
  message: string;
  constructor(message = "") {
    this.message = message;
  }
  setMessage(message: string): this {
    this.message = message;
    return this;
  }
  hide(): void {
    /* headless no-op */
  }
}

export class Setting {
  constructor(_containerEl: unknown) {}
  setName(_name: string): this {
    return this;
  }
  setDesc(_desc: unknown): this {
    return this;
  }
  setHeading(): this {
    return this;
  }
  addText(_cb: (component: unknown) => unknown): this {
    return this;
  }
  addTextArea(_cb: (component: unknown) => unknown): this {
    return this;
  }
  addToggle(_cb: (component: unknown) => unknown): this {
    return this;
  }
  addDropdown(_cb: (component: unknown) => unknown): this {
    return this;
  }
  addButton(_cb: (component: unknown) => unknown): this {
    return this;
  }
  addExtraButton(_cb: (component: unknown) => unknown): this {
    return this;
  }
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl = {
    empty(): void {
      /* headless no-op */
    },
  };
  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }
  display(): void {
    /* headless no-op */
  }
}

export class Modal {
  app: unknown;
  contentEl = {
    empty(): void {
      /* headless no-op */
    },
  };
  constructor(app: unknown) {
    this.app = app;
  }
  setTitle(_title: string): this {
    return this;
  }
  open(): void {
    /* headless no-op */
  }
  close(): void {
    /* headless no-op */
  }
}

export class Plugin {
  app: unknown;
  manifest: unknown;
  constructor(app: unknown, manifest: unknown) {
    this.app = app;
    this.manifest = manifest;
  }
}

export interface RequestUrlParam {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

export interface RequestUrlResponsePromise extends Promise<RequestUrlResponse> {
  arrayBuffer: Promise<ArrayBuffer>;
  json: Promise<unknown>;
  text: Promise<string>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function resolveTargetUrl(rawUrl: string): { url: string; originalOrigin?: string } {
  const mockOriginRaw = process.env.GSYNC_MOCK_ORIGIN?.trim();
  if (!mockOriginRaw) return { url: rawUrl };

  let mockUrl: URL;
  try {
    mockUrl = new URL(mockOriginRaw);
  } catch {
    throw new Error(`Invalid GSYNC_MOCK_ORIGIN URL: ${mockOriginRaw}`);
  }
  if (!LOOPBACK_HOSTS.has(mockUrl.hostname)) {
    throw new Error(`GSYNC_MOCK_ORIGIN must point to a local loopback address (127.0.0.1 / localhost), got: ${mockUrl.hostname}`);
  }

  const parsed = new URL(rawUrl);
  if (
    parsed.hostname === "www.googleapis.com" ||
    parsed.hostname.endsWith(".googleapis.com") ||
    parsed.hostname === "accounts.google.com"
  ) {
    const originalOrigin = parsed.origin;
    const basePath = mockUrl.pathname.replace(/\/+$/, "");
    const rewritten = `${mockUrl.origin}${basePath}${parsed.pathname}${parsed.search}`;
    return { url: rewritten, originalOrigin };
  }
  return { url: rawUrl };
}

async function executeRequestUrl(input: RequestUrlParam | string): Promise<RequestUrlResponse> {
  const param: RequestUrlParam = typeof input === "string" ? { url: input } : input;

  const mockHook = (globalThis as { requestUrlMock?: (p: RequestUrlParam) => Promise<RequestUrlResponse> }).requestUrlMock;
  if (typeof mockHook === "function") {
    return mockHook(param);
  }

  const { url, originalOrigin } = resolveTargetUrl(param.url);
  const method = (param.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  let hasContentType = false;
  for (const [k, v] of Object.entries(param.headers ?? {})) {
    headers[k] = v;
    if (k.toLowerCase() === "content-type") hasContentType = true;
  }
  if (param.contentType && !hasContentType) {
    headers["Content-Type"] = param.contentType;
  }
  if (originalOrigin) {
    headers["X-GSync-Original-Origin"] = originalOrigin;
  }

  const init: RequestInit = { method, headers };
  if (param.body !== undefined && method !== "GET" && method !== "HEAD") {
    if (typeof param.body === "string") {
      init.body = param.body;
    } else {
      init.body = new Uint8Array(param.body);
    }
  }

  const res = await fetch(url, init);
  const status = res.status;
  const resHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    resHeaders[key] = value;
  });

  const arrayBuffer = await res.arrayBuffer();
  let textCache: string | undefined;
  let jsonCache: unknown;
  let jsonParsed = false;

  const readText = (): string => {
    if (textCache === undefined) {
      textCache = new TextDecoder("utf-8").decode(arrayBuffer);
    }
    return textCache;
  };

  const response: RequestUrlResponse = {
    status,
    headers: resHeaders,
    arrayBuffer,
    get text(): string {
      return readText();
    },
    get json(): unknown {
      if (!jsonParsed) {
        jsonCache = JSON.parse(readText());
        jsonParsed = true;
      }
      return jsonCache;
    },
  };

  const shouldThrow = param.throw !== false;
  if (shouldThrow && status >= 400) {
    throw new Error(`Request failed, status ${status}: ${readText().slice(0, 300)}`);
  }

  return response;
}

export function requestUrl(request: RequestUrlParam | string): RequestUrlResponsePromise {
  const promise = executeRequestUrl(request) as RequestUrlResponsePromise;
  return Object.defineProperties(promise, {
    arrayBuffer: {
      get: () => promise.then((r) => r.arrayBuffer),
    },
    text: {
      get: () => promise.then((r) => r.text),
    },
    json: {
      get: () => promise.then((r) => r.json),
    },
  });
}
