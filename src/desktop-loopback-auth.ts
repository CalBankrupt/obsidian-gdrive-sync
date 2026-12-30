import { exchangeCode, prepareSignIn, TokenSet } from "./auth";

export interface LoopbackHandle {
  url: string;
  cancel: () => void;
}

const HTML_OK = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Google Drive 授权成功</title>
  <style>
    body { font-family: system-ui, -apple-system, "Microsoft YaHei", sans-serif; background: #111827; color: #f9fafb; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1f2937; border: 1px solid #374151; border-radius: 12px; padding: 32px 40px; max-width: 460px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,.4); }
    .icon { font-size: 44px; margin-bottom: 12px; color: #86efac; }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.6; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">✓</div>
    <h1>Google Drive 授权已接收</h1>
    <p>正在完成令牌交换，请直接关闭此标签页并返回 Obsidian 查看登录状态。</p>
  </div>
</body>
</html>`;

const htmlError = (msg: string) => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Google Drive 授权失败</title>
  <style>
    body { font-family: system-ui, -apple-system, "Microsoft YaHei", sans-serif; background: #111827; color: #f9fafb; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1f2937; border: 1px solid #7f1d1d; border-radius: 12px; padding: 32px 40px; max-width: 480px; text-align: center; }
    h1 { font-size: 20px; color: #fca5a5; margin: 0 0 10px; }
    p { font-size: 14px; color: #d1d5db; line-height: 1.6; margin: 0; word-break: break-word; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授权未完成</h1>
    <p>${msg.replace(/[<>&"]/g, "")}</p>
  </div>
</body>
</html>`;

type NodeHttpModule = typeof import("node:http");

/**
 * Loads Node's built-in `http` module strictly on desktop / Node runtimes without any literal
 * `require("http")` or static `node:http` import that could break mobile WKWebView bundles or scanners.
 */
function loadNodeHttp(injected?: NodeHttpModule): NodeHttpModule {
  if (injected && typeof injected.createServer === "function") return injected;
  const modId = "http";
  const winReq =
    typeof window !== "undefined"
      ? (window as unknown as { require?: (id: string) => unknown }).require
      : undefined;
  if (typeof winReq === "function") {
    return winReq(modId) as NodeHttpModule;
  }
  const proc = typeof process !== "undefined" ? process : undefined;
  if (typeof proc?.getBuiltinModule === "function") {
    const mod = proc.getBuiltinModule("node:http") as NodeHttpModule | undefined;
    if (mod && typeof mod.createServer === "function") return mod;
  }
  throw new Error("当前运行环境（移动端 / iOS WKWebView）不支持本地 127.0.0.1 回环端口，请使用 Web 回调页登录或直接导入跨设备凭据。");
}

/**
 * Desktop OAuth 2.0 Loopback flow (http://127.0.0.1:<port>/callback).
 * Works natively on Windows 10/11 and Linux Desktop without relying on any external github.io redirect page
 * or custom obsidian:// OS protocol registration.
 * Requires an OAuth Client ID of type "Desktop app" in Google Cloud Console.
 */
export async function startDesktopLoopbackAuth(opts: {
  clientId: string;
  clientSecret: string;
  vaultName: string;
  timeoutMs?: number;
  httpModule?: NodeHttpModule;
  onTokens: (tokens: TokenSet) => Promise<void>;
  onError: (err: Error) => void;
}): Promise<LoopbackHandle> {
  const http = loadNodeHttp(opts.httpModule);

  let settled = false;
  let timer: number | ReturnType<typeof setTimeout> | null = null;
  const server = http.createServer();

  const cleanup = () => {
    if (timer !== null) {
      if (typeof window !== "undefined") window.clearTimeout(timer as number);
      else clearTimeout(timer);
      timer = null;
    }
    try {
      server.close();
      (server as typeof server & { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      /* already closed */
    }
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    cleanup();
    throw new Error("无法绑定本地回环端口 (127.0.0.1)");
  }

  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;
  const prepared = await prepareSignIn(opts.clientId, redirectUri, opts.vaultName);

  server.on("request", (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${addr.port}`);
    if (reqUrl.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      res.end("Not Found");
      return;
    }
    if (settled) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(HTML_OK);
      return;
    }
    settled = true;

    const errParam = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");
    const state = reqUrl.searchParams.get("state");

    if (errParam) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(htmlError(`Google 返回错误: ${errParam}`), () => cleanup());
      opts.onError(new Error(`Google 返回授权错误: ${errParam}`));
      return;
    }
    if (!code || state !== prepared.pending.state) {
      res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(htmlError("授权校验码缺失或状态不匹配，请回到 Obsidian 重新点击登录。"), () => cleanup());
      opts.onError(new Error("本地回环授权状态不匹配或未收到授权码。"));
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(HTML_OK, () => cleanup());

    void exchangeCode(opts.clientId, opts.clientSecret, code, prepared.pending)
      .then((tokens) => opts.onTokens(tokens))
      .catch((e: unknown) => opts.onError(e instanceof Error ? e : new Error(String(e))));
  });

  const scheduleTimeout = typeof window !== "undefined" ? window.setTimeout.bind(window) : setTimeout;
  timer = scheduleTimeout(() => {
    if (!settled) {
      settled = true;
      cleanup();
      opts.onError(new Error("本地回环登录等待超时（5 分钟未完成浏览器授权），请重试。"));
    }
  }, opts.timeoutMs ?? 5 * 60 * 1000);

  return {
    url: prepared.url,
    cancel: () => {
      settled = true;
      cleanup();
    },
  };
}
