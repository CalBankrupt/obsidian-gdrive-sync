# Changelog

## 1.4.0

**大仓库全量极速同步引擎升级（保留全量同步 · 秒级增量 · 单篇瞬时同步 · 安全重复清理）**

### 同步速度核心突破
- **修复存在历史重复文件/目录时增量缓存失效的问题**（`src/remote-cache.ts` / `src/drive.ts`）：`RemoteCache` 新增 `duplicates` 与 `extraFolders` 追踪，即便云端已存在历史多端生成的重复文件或同名重复目录，Google Drive `Changes API` 依然持续生效，不再被迫每次都全量遍历数百上千个云端文件夹，日常全量同步从数十秒/分钟级降至 **1~2 秒**。
- **全量目录扫描提速 2.5 倍**：桌面端云端目录树枚举并发从 4 提升至 10（移动端保持 4 兼顾内存与限流）；本地隐藏目录（`.claude` 等）扫描由串行递归升级为 16 路并发遍历。
- **零等待快速跳过路径（Zero-Await Fast Path）**：比对阶段对未修改文件在内存中同步过滤（千余文件 `< 2 ms`），无需逐项触发磁盘 `stat` 与异步调度，仅将真正发生改动的路径送入传输队列。
- **杜绝新增重复云端文件夹**：新建云端父目录时优先调用 `ensureChildFolder` 复用已有目录，避免竞态重复建目录。

### 新功能与可视化提速体验
- **⚡ 仅瞬时同步当前打开的笔记**（`src/fast-actions.ts` / 命令面板 / 控制面板 / 设置页）：免全库扫描，仅针对当前编辑的单篇笔记完成双向校验、上传/下载与冲突副本保护，实测 **~0.5 秒** 完成，同步结果自动同步回 `remote-cache.json`。
- **🧹 安全检查与清理云端重复副本工具**（Obsidian 弹窗 + CLI `dedupe` 子命令）：先 100% 只读预览重复统计与示例，用户手动确认后（CLI 需显式加 `--apply`）**仅**将 `md5Checksum` 字节完全一致的冗余副本（优先保留本地 `state` 正在追踪的 ID）以及校验 100% 为空的次级重复目录移入 Google Drive 回收站（30 天可随时恢复）；内容不同的同名文件绝对安全跳过保护。
- **同步模式与耗时遥测**：中文通知栏与底部状态栏提示直接显示本次为 `⚡增量` 还是 `全量` 以及精准耗时（如 `GDrive 同步 (⚡增量 1.2s): 已是最新`）。

## 1.3.0

**iOS / iPadOS 全功能深度适配 & 跨平台中文增强版（支持 BRAT 一键安装）**

### iOS / iPadOS 专项适配与稳定性
- **彻底移除静态 Node `require("http")`**（`src/desktop-loopback-auth.ts`）：桌面回环仅在 Electron / Node 环境下动态获取，生产打包产物 `main.js` 仅依赖 `obsidian`，在 iOS WKWebView 零崩溃、零 Node 依赖告警。
- **跨设备凭据 JSON 一键复制与导入**：桌面端一键复制包含 `clientId` / `clientSecret` / `refreshToken` / `remoteFolder` 的凭据 JSON，在 iPhone / iPad 设置页一键粘贴导入即可直接同步，无需在手机端手敲密钥或额外建 Web 客户端。
- **自托管中英双语移动端 OAuth 回调页**：更新 `docs/callback.html`、`docs/index.html`、`docs/privacy.html`，默认回调地址指向 `https://calbankrupt.github.io/obsidian-gdrive-sync/callback.html`，支持 iOS Safari 触控按钮与中文仓库名解码。
- **iOS 内存与后台保护**：移动端新安装自动默认 `15 MB` 单文件上限、自动 `2` 并发、`4 MiB` 移动端时间戳重写上限（防 Jetsam OOM）；新增 `visibilitychange` / `pagehide` 切后台紧急断点保存，同步中断不丢进度；增加「套用移动端推荐参数」快捷按钮与移动端窄屏响应式 CSS。
- **旧版 iOS WebKit 与 `capacitor://` 兼容**：移除 `structuredClone()` 依赖，增加 `safeRandomId()` 兜底 `crypto.randomUUID()`，为 `capacitor://` 隐藏目录路径（`.claude/`）增加 `adapter.readBinary` 流式校验降级以及 `trashLocal` 失败自动移入 `.trash/` 兜底。
- **全中文同步报告与紧凑状态栏**：中文化同步报告弹窗（`SyncReportModal`）与配置同步提示，修复桌面端超长路径撑破底部状态栏的问题，并修复真实 Obsidian `TFile` 构造函数兼容性问题。
- **严格自动化验收与 BRAT Release**：新增 `tests/ios.test.ts` 与隔离零 Node 全局的 iOS WKWebView VM 沙箱实测脚本 `npm run verify:ios`，GitHub Release 自动附带 `main.js`、`manifest.json`、`styles.css`（供 iOS BRAT 一键安装）与 `gdrive-sync-cli.cjs`（供 Linux 本地 LLM 批处理）。

## 1.2.0

GSync 1.2 is about keeping your notes safe when something goes wrong, and about speed on big vaults. Several of these ideas come from forks of GSync by CthulhuMythos, kamikimana and sy57cwb766-cell. Thank you.

### Safety

- **Deletion limit.** A sync that would delete more files than the limit (new setting **Deletion limit**, 50 by default, 0 = no limit), or delete everything on one side, now deletes nothing, syncs everything else and says why. This protects against a vault that didn't load or a Drive folder that was emptied or swapped. New command **Sync now, allowing deletions** goes ahead once.
- **A missing Drive folder stops the sync.** If a folder that has synced before is moved, renamed or deleted in Drive, GSync stops and changes nothing. Before, it made a new empty folder with the same path, and the next step could move every synced note on the device to the trash.
- **Checks before deleting a note on this device.** When Drive's folder listing no longer shows a note, GSync asks Drive about that file directly. If Drive still has it in the synced folder, nothing is deleted and the sync report says so. If it was moved out of the synced folder, the note is kept and uploaded again. A renamed file is moved right away.
- **Wait before deleting here** (new setting, 5 minutes). A file trashed or deleted in Drive is removed from the device only once it has stayed that way for the wait, because Drive can hide files for a while, for example while a folder is restored from its trash. It goes at the first sync after the wait.
- **Checks before trashing a file in Drive.** The file must really be gone from the device (not just missing from Obsidian's file list yet), and Drive's copy must not have changed since the listing. A changed copy is downloaded instead.
- **Two Drive folders with the same name** in one place are both read, so files in either don't look deleted, and the oldest one is always chosen when resolving a folder path. Duplicate files keep using the copy synced last time.
- **Incomplete Drive listings stop the sync** instead of looking like deletions.
- **GSync's Google sign-in goes only to the Google Drive API**, including requests from add-ons like GSync Teams, and add-ons can no longer set the sign-in header themselves.
- **No duplicate files or folders from retries.** A create that failed with a server error is reported instead of being repeated.

### Speed

- **Several files at once.** New setting **Files at once**: Auto syncs 4 files at a time on desktop and 2 on iPhone and iPad, or choose 1 to 8. Android keeps syncing one file at a time.
- **Read only Drive changes** (new setting, on). Between full scans, a sync asks Drive only for what changed since the last sync, instead of listing every folder (GitHub issue #17). A full scan still runs on the first sync, once a day, when excludes or folder pairs change, when a synced folder is added, renamed, moved or deleted, and after any problem. Folders shared with you are always scanned in full. New command **Sync now, listing every Drive folder**.
- **Sync soon after edits** (new setting, off by default). While Obsidian is open, a sync starts 10 seconds to 5 minutes after you stop editing (GitHub issue #17).

### Also since 1.1.7

- **Send again** button next to **Created times** in settings, to undo a created-times stop (#24, by iharakenji).

### Before you update

Nothing to change. Existing settings get the new defaults: a deletion limit of 50, a 5-minute wait before deleting files that were deleted in Drive, Files at once on Auto, Read only Drive changes on, and Sync soon after edits off.
