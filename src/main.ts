import { SyncProgress } from "./progress";
import { App, Modal, Notice, ObsidianProtocolData, Platform, Plugin } from "obsidian";
import {
  exchangeCode,
  formatCredentialBundle,
  isPendingValid,
  parseCredentialBundle,
  PendingAuth,
  prepareSignIn,
  PreparedSignIn,
  PROTOCOL_ACTION,
  refreshAccessToken,
} from "./auth";
import { LoopbackHandle, startDesktopLoopbackAuth } from "./desktop-loopback-auth";
import { DriveClient, FolderAccess, isSharedDrivePath } from "./drive";
import { normalizeTransferChunkSizeMiB } from "./transfer-settings";
import { cleanPath, DEFAULT_SETTINGS, GSyncSettings, GSyncSettingTab } from "./settings";
import { CacheStore, RemoteCache } from "./remote-cache";
import { ALWAYS_EXCLUDED_DOTS, runSync, SyncOptions, SyncResult, SyncScope, SyncState, syncWideWarnings, underPrefix } from "./sync";
import { ACTION_LABELS_ZH, checkSyncPlan, STATE_BADGES_ZH, SyncPlanReport } from "./check-plan";
import { dedupeDriveFolder, DedupeReport, syncSingleFile } from "./fast-actions";
import { ConfigSyncResult, DEFAULT_CONFIG_SYNC, runConfigSync } from "./config-sync";
import { compactNotice, isNoticeMode, reportSections, settingsNeedAttention, settingsSummary, SyncReport } from "./sync-report";
import { GSYNC_API_VERSION, GSyncApi, GSyncFolder, TeamsExtension } from "./api";
import { appendTeamsLink, isTeamsInstalled, TEAMS_NEEDED, TeamsOffer, teamsOffer } from "./teams-offer";

interface PluginData {
  settings?: Partial<GSyncSettings>;
  /** Sync history for the whole-vault folder. */
  state?: SyncState;
  /** Sync history for each extra folder pair, by pair id. */
  pairStates?: Record<string, SyncState>;
  /** Sync history for settings sync. */
  configState?: SyncState;
  syncInProgress?: boolean;
  pendingAuth?: PendingAuth | null;
}

type SyncTotal = SyncResult & { needsRestart: boolean; needsTeams: boolean; settings: ConfigSyncResult | null; settingsNotRun?: string };

/** "Show last sync report": what synced, what was skipped and why, and what failed. */
class SyncReportModal extends Modal {
  constructor(app: App, private report: SyncReport | null, private zh: boolean) {
    super(app);
  }
  onOpen() {
    const { contentEl } = this;
    if (typeof this.setTitle === "function") {
      this.setTitle(this.zh ? "Google Drive 同步：上次同步报告" : "GSync: last sync report");
    }
    if (!this.report) {
      contentEl.createEl("p", { text: this.zh ? "自本次启动 Obsidian 以来尚未执行过同步。" : "No sync has run since Obsidian started." });
      return;
    }
    contentEl.createEl("p", {
      text: this.zh
        ? `完成时间：${this.report.finishedAt.toLocaleString()}`
        : `Finished ${this.report.finishedAt.toLocaleString()}.`,
    });
    const sections = reportSections(this.report, this.zh ? "zh" : "en");
    if (!sections.length) {
      contentEl.createEl("p", { text: this.zh ? "全部同步顺利完成，无跳过项、无错误。" : "Nothing was skipped and nothing failed." });
    }
    for (const sec of sections) {
      contentEl.createEl("h4", { text: `${sec.title} (${sec.lines.length})` });
      const ul = contentEl.createEl("ul");
      for (const l of sec.lines) ul.createEl("li", { text: l });
    }
  }
  onClose() {
    this.contentEl.empty();
  }
}

/**
 * git-sync-kit / cad-workspace 风格的双向同步控制与只读差异检查窗口：
 * 「刷新检查（只读不改文件）」 → 展示 ↑待上传 / ↓待下载 / 🗑待回收 / ⚡冲突 清单 → 「立即双向同步」
 */
class SyncControlModal extends Modal {
  private report: SyncPlanReport | null = null;
  private busy = false;

  constructor(app: App, private plugin: GSyncPlugin, private autoCheckOnOpen: boolean) {
    super(app);
    this.report = plugin.lastCheckReport;
  }

  onOpen() {
    if (typeof this.setTitle === "function") {
      this.setTitle("Google Drive 双向同步与差异预览");
    }
    this.render();
    if (this.autoCheckOnOpen && !this.busy) {
      void this.runCheck();
    }
  }

  onClose() {
    this.contentEl.empty();
  }

  private async runCheck() {
    if (this.busy) return;
    this.busy = true;
    this.render("正在只读扫描本地与 Google Drive 差异（不改动任何文件）…");
    try {
      this.report = await this.plugin.checkPlan({ fullListing: false });
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async runSyncAction(allowDeletions = false) {
    if (this.busy) return;
    this.busy = true;
    this.render("正在执行双向同步…");
    try {
      await this.plugin.sync(false, { allowDeletions });
      this.report = await this.plugin.checkPlan({ fullListing: false });
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private render(busyMessage?: string) {
    const { contentEl } = this;
    contentEl.empty();

    const s = this.plugin.settings;
    if (!s.clientId || !s.clientSecret || !s.refreshToken) {
      contentEl.createEl("p", {
        text: "⚠ 尚未完成 Google Drive 登录授权，请先在插件设置中填写 OAuth 凭据并登录。",
      });
      return;
    }

    const box = contentEl.createDiv({ cls: "gsync-modal-summary" });
    const header = box.createDiv({ cls: "gsync-modal-summary-header" });
    if (busyMessage) {
      header.createSpan({ text: `🔄 ${busyMessage}` });
    } else if (!this.report) {
      header.createSpan({ text: `云端目录：${s.remoteFolder}（点击下方「刷新检查」预览差异清单）` });
    } else {
      const badge = STATE_BADGES_ZH[this.report.state];
      header.createSpan({
        text: `${badge.icon} ${badge.title}`,
        cls: `gsync-state-${this.report.state}`,
      });
      header.createSpan({
        text: new Date(this.report.checkedAt).toLocaleTimeString(),
        cls: "gsync-badge",
      });
    }

    if (this.report && !busyMessage) {
      box.createDiv({
        text: `云端路径：${s.remoteFolder} · ${this.report.message}`,
        cls: "gsync-modal-counts",
      });

      const c = this.report.counts;
      const badges = box.createDiv({ cls: "gsync-modal-counts gsync-modal-badges" });
      badges.createSpan({ text: `↑ 待上传 ${c.uploadNew + c.uploadEdit}`, cls: "gsync-badge gsync-badge-up" });
      badges.createSpan({ text: `↓ 待下载 ${c.downloadNew + c.downloadEdit}`, cls: "gsync-badge gsync-badge-down" });
      badges.createSpan({ text: `🗑 待回收 ${c.deleteLocal + c.deleteRemote}`, cls: "gsync-badge gsync-badge-del" });
      if (c.conflicts > 0) {
        badges.createSpan({ text: `⚡ 双端冲突 ${c.conflicts}（将自动保留双方）`, cls: "gsync-badge gsync-badge-conflict" });
      }
      if (this.report.state === "latest") {
        badges.createSpan({ text: "✓ 无差异", cls: "gsync-badge gsync-badge-ok" });
      }
    }

    const actions = contentEl.createDiv({ cls: "gsync-modal-actions" });
    const onBtnClick = (btn: HTMLButtonElement, fn: () => void) => {
      btn.disabled = this.busy;
      if (typeof btn.addEventListener === "function") btn.addEventListener("click", fn);
    };
    const checkBtn = actions.createEl("button", { text: "🔍 刷新状态（只读检查）" });
    onBtnClick(checkBtn, () => void this.runCheck());

    const syncBtn = actions.createEl("button", { text: "🔄 立即双向同步", cls: "mod-cta" });
    onBtnClick(syncBtn, () => void this.runSyncAction(false));

    const currentBtn = actions.createEl("button", { text: "⚡ 瞬时同步当前笔记" });
    onBtnClick(currentBtn, () => {
      this.close();
      void this.plugin.syncCurrentFile();
    });

    if (this.report?.holdDeletions) {
      const allowDelBtn = actions.createEl("button", {
        text: "⚠ 允许本次超限删除并同步",
        cls: "mod-warning",
      });
      onBtnClick(allowDelBtn, () => void this.runSyncAction(true));
    }

    const reportBtn = actions.createEl("button", { text: "📋 查看上次同步报告" });
    onBtnClick(reportBtn, () => {
      this.close();
      this.plugin.showLastReport();
    });

    if (this.report && this.report.items.length > 0) {
      contentEl.createEl("h4", {
        text: `差异文件清单（共 ${this.report.items.length}${this.report.truncated ? "+" : ""} 项）`,
      });
      const listEl = contentEl.createDiv({ cls: "gsync-diff-list" });
      for (const item of this.report.items) {
        const row = listEl.createDiv({ cls: "gsync-diff-row" });
        const tagCls =
          item.action === "upload-new" || item.action === "upload-edit"
            ? "gsync-badge-up"
            : item.action === "download-new" || item.action === "download-edit"
            ? "gsync-badge-down"
            : item.action === "conflict"
            ? "gsync-badge-conflict"
            : "gsync-badge-del";
        row.createSpan({ text: ACTION_LABELS_ZH[item.action], cls: `gsync-diff-tag ${tagCls}` });
        row.createSpan({ text: item.path });
      }
    }
  }
}

/**
 * 🧹 安全清理 Google Drive 历史重复副本与空重复目录（先只读预览，确认后仅移入 30 天可恢复回收站）。
 */
class DedupeModal extends Modal {
  private report: DedupeReport | null = null;
  private busy = false;
  private errorMsg = "";

  constructor(app: App, private plugin: GSyncPlugin) {
    super(app);
  }

  onOpen() {
    if (typeof this.setTitle === "function") {
      this.setTitle("Google Drive 云端重复副本检查与清理");
    }
    this.render();
    void this.runScan(true);
  }

  onClose() {
    this.contentEl.empty();
  }

  private async runScan(dryRun: boolean) {
    if (this.busy) return;
    this.busy = true;
    this.errorMsg = "";
    this.render(dryRun ? "正在只读扫描云端目录中的重复副本与重复文件夹…" : "正在将 MD5 完全一致的重复副本与空重复目录移入云端回收站…");
    try {
      this.report = await this.plugin.runDedupe(dryRun, (msg) => {
        if (this.busy) this.render(msg);
      });
    } catch (e) {
      this.errorMsg = (e as Error).message;
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private render(busyMessage?: string) {
    const { contentEl } = this;
    contentEl.empty();

    const s = this.plugin.settings;
    if (!s.clientId || !s.clientSecret || !s.refreshToken) {
      contentEl.createEl("p", {
        text: "⚠ 尚未完成 Google Drive 登录授权，请先在插件设置中填写 OAuth 凭据并登录。",
      });
      return;
    }

    const box = contentEl.createDiv({ cls: "gsync-modal-summary" });
    const header = box.createDiv({ cls: "gsync-modal-summary-header" });
    if (busyMessage) {
      header.createSpan({ text: `🔄 ${busyMessage}` });
    } else if (this.errorMsg) {
      header.createSpan({ text: `✗ 扫描失败：${this.errorMsg}`, cls: "gsync-state-error" });
    } else if (!this.report) {
      header.createSpan({ text: `云端目录：${s.remoteFolder}` });
    } else if (this.report.dryRun) {
      const hasDup = this.report.identicalDuplicateFiles > 0 || this.report.duplicateFoldersFound > 0;
      header.createSpan({
        text: hasDup ? "⚠ 发现历史重复副本 / 重复文件夹" : "✓ 云端目录非常干净，未发现重复项",
        cls: hasDup ? "gsync-state-ahead" : "gsync-state-latest",
      });
      header.createSpan({
        text: `${(this.report.elapsedMs / 1000).toFixed(1)}s`,
        cls: "gsync-badge",
      });
    } else {
      header.createSpan({
        text: `✓ 清理完成：已将 ${this.report.trashedFiles} 个完全相同副本、${this.report.trashedEmptyFolders} 个空重复目录移入回收站`,
        cls: "gsync-state-latest",
      });
      header.createSpan({
        text: `${(this.report.elapsedMs / 1000).toFixed(1)}s`,
        cls: "gsync-badge",
      });
    }

    if (this.report && !busyMessage) {
      const r = this.report;
      box.createDiv({
        text: `扫描目录 ${r.scannedFolders} 个 · 文件 ${r.scannedFiles} 个 · 安全承诺：仅清理 MD5 字节完全一致的冗余副本与已清空的重复目录，且全部移入 Google Drive 回收站（30 天内可随时还原），内容不同的文件绝不触碰。`,
        cls: "gsync-modal-counts",
      });
      const badges = box.createDiv({ cls: "gsync-modal-counts gsync-modal-badges" });
      badges.createSpan({
        text: r.dryRun ? `📄 可清理相同副本 ${r.identicalDuplicateFiles}` : `🗑 已移入回收站文件 ${r.trashedFiles}`,
        cls: r.identicalDuplicateFiles > 0 ? "gsync-badge gsync-badge-up" : "gsync-badge gsync-badge-ok",
      });
      badges.createSpan({
        text: r.dryRun ? `📁 重复文件夹 ${r.duplicateFoldersFound}` : `📁 已清理空目录 ${r.trashedEmptyFolders}`,
        cls: r.duplicateFoldersFound > 0 ? "gsync-badge gsync-badge-up" : "gsync-badge gsync-badge-ok",
      });
      if (r.skippedDifferentContent.length > 0) {
        badges.createSpan({
          text: `🛡 内容不同已跳过保护 ${r.skippedDifferentContent.length}`,
          cls: "gsync-badge gsync-badge-conflict",
        });
      }
      if (r.errors.length > 0) {
        badges.createSpan({
          text: `⚠ 错误 ${r.errors.length}`,
          cls: "gsync-badge gsync-badge-conflict",
        });
      }
    }

    const actions = contentEl.createDiv({ cls: "gsync-modal-actions" });
    const onBtnClick = (btn: HTMLButtonElement, fn: () => void) => {
      btn.disabled = this.busy;
      if (typeof btn.addEventListener === "function") btn.addEventListener("click", fn);
    };

    const rescanBtn = actions.createEl("button", { text: "🔍 重新扫描（只读预览）" });
    onBtnClick(rescanBtn, () => void this.runScan(true));

    if (this.report && this.report.dryRun && (this.report.identicalDuplicateFiles > 0 || this.report.duplicateFoldersFound > 0)) {
      const cleanBtn = actions.createEl("button", {
        text: `🧹 确认移入云端回收站（${this.report.identicalDuplicateFiles} 个副本 · 30 天可恢复）`,
        cls: "mod-cta",
      });
      onBtnClick(cleanBtn, () => void this.runScan(false));
    }

    if (this.report && !this.report.dryRun) {
      const syncBtn = actions.createEl("button", { text: "🔄 立即执行一次同步刷新缓存", cls: "mod-cta" });
      onBtnClick(syncBtn, () => {
        this.close();
        void this.plugin.sync(false);
      });
    }

    if (this.report && this.report.sampleDuplicates.length > 0) {
      contentEl.createEl("h4", {
        text: `相同重复文件示例（显示前 ${this.report.sampleDuplicates.length} 项，共 ${this.report.identicalDuplicateFiles} 项）`,
      });
      const listEl = contentEl.createDiv({ cls: "gsync-diff-list" });
      for (const p of this.report.sampleDuplicates) {
        const row = listEl.createDiv({ cls: "gsync-diff-row" });
        row.createSpan({ text: "MD5 相同", cls: "gsync-diff-tag gsync-badge-up" });
        row.createSpan({ text: p });
      }
    }

    if (this.report && this.report.skippedDifferentContent.length > 0) {
      contentEl.createEl("h4", {
        text: `内容不同的同名文件（已安全跳过，绝不删除，共 ${this.report.skippedDifferentContent.length} 项）`,
      });
      const listEl = contentEl.createDiv({ cls: "gsync-diff-list" });
      for (const p of this.report.skippedDifferentContent.slice(0, 30)) {
        const row = listEl.createDiv({ cls: "gsync-diff-row" });
        row.createSpan({ text: "安全保留", cls: "gsync-diff-tag gsync-badge-conflict" });
        row.createSpan({ text: p });
      }
    }
  }
}

export default class GSyncPlugin extends Plugin {
  settings: GSyncSettings = { ...DEFAULT_SETTINGS };
  state: SyncState = {};
  pairStates: Record<string, SyncState> = {};
  configState: SyncState = {};
  /** This device's access to each folder pair ("main" = whole vault), from the last sync. */
  access = new Map<string, FolderAccess>();
  /** The GSync Teams add-on, when it's installed, enabled and licensed. */
  teams: TeamsExtension | null = null;
  lastCheckReport: SyncPlanReport | null = null;
  private accessToken = "";
  private expiresAt = 0;
  private syncing = false;
  private syncInProgress = false;
  private interruptedLastTime = false;
  private pendingAuth: PendingAuth | null = null;
  private prepared: PreparedSignIn | null = null;
  private loopbackHandle: LoopbackHandle | null = null;
  private autoSyncId: number | null = null;
  private statusEl?: HTMLElement;
  private ribbonEl: HTMLElement | null = null;
  private activeProgress: SyncProgress | null = null;
  private progressNotice: Notice | null = null;
  private progressLastPaint = 0;
  private lastReport: SyncReport | null = null;
  private settingTab!: GSyncSettingTab;
  private drive = new DriveClient(() => this.getAccessToken());

  get driveClient(): DriveClient {
    return this.drive;
  }

  private get isZh(): boolean {
    return this.settings.uiLanguage === "zh";
  }

  isTeams(): boolean {
    return this.teams !== null;
  }

  /** What to offer where GSync says a folder needs GSync Teams; "none" once Teams is active. */
  teamsOffer(): TeamsOffer {
    return teamsOffer(this.isTeams(), isTeamsInstalled(this.app));
  }

  /** Interface for add-ons such as GSync Teams (see src/api.ts). */
  readonly api: GSyncApi = {
    version: GSYNC_API_VERSION,
    request: (url, opts) => this.drive.request(url, opts),
    ensureFolderPath: (path) => this.drive.ensureFolderPath(path),
    folderAccess: (folderId) => this.drive.folderAccess(folderId),
    folders: (): GSyncFolder[] => [
      { id: "main", local: "", remote: this.settings.remoteFolder },
      ...this.settings.pairs.filter((p) => p.local && p.remote).map((p) => ({ id: p.id, local: p.local, remote: p.remote })),
    ],
    registerTeams: (ext) => {
      this.teams = ext;
      this.drive.sharedDriveResolver = (name) => ext.resolveSharedDrive(name);
      return () => {
        if (this.teams !== ext) return;
        this.teams = null;
        this.drive.sharedDriveResolver = null;
      };
    },
  };

  async onload() {
    const data = ((await this.loadData()) ?? {}) as PluginData;
    const isMobile = !!Platform.isMobile;
    const runtimeDefaults: Partial<GSyncSettings> = {
      uiLanguage: "zh",
      syncDotFolders: true,
      authMode: isMobile ? "web" : "loopback",
      ...(isMobile ? { maxFileSizeMB: 15 } : {}),
    };
    this.settings = { ...DEFAULT_SETTINGS, ...runtimeDefaults, ...(data.settings ?? {}) };
    if (isMobile) this.settings.authMode = "web";
    this.settings.configSync = { ...DEFAULT_CONFIG_SYNC, ...(data.settings?.configSync ?? {}) };
    this.settings.pairs = (this.settings.pairs ?? []).map((p) => ({ ...p }));
    this.pairStates = data.pairStates ?? {};
    this.configState = data.configState ?? {};
    this.settings.transferChunkSizeMiB = normalizeTransferChunkSizeMiB(this.settings.transferChunkSizeMiB);
    if (!isNoticeMode(this.settings.notices)) this.settings.notices = DEFAULT_SETTINGS.notices;
    this.state = data.state ?? {};
    this.interruptedLastTime = !!data.syncInProgress;
    this.pendingAuth = data.pendingAuth ?? null;
    this.settings.remoteFolder = this.settings.remoteFolder.replace(/\\/g, "/");
    if (!this.settings.remoteFolder) this.settings.remoteFolder = `Obsidian/${this.app.vault.getName()}`;

    this.settingTab = new GSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);
    if (typeof this.addStatusBarItem === "function") {
      this.statusEl = this.addStatusBarItem();
    }
    if (typeof this.statusEl?.addClass === "function") this.statusEl.addClass("gsync-statusbar-btn");
    if (typeof this.statusEl?.setAttribute === "function") {
      this.statusEl.setAttribute("aria-label", "点击打开 Google Drive 双向同步与差异检查面板");
    }
    if (typeof this.statusEl?.addEventListener === "function") {
      this.statusEl.addEventListener("click", () => this.openControlModal(false));
    }
    this.setStatus(this.isZh ? "GDrive: 就绪" : "GSync: idle");

    this.ribbonEl = this.addRibbonIcon(
      "refresh-cw",
      this.isZh ? "Google Drive 双向同步" : "Sync with Google Drive",
      () => {
        if (this.settings.twoStageRibbon) this.openControlModal(true);
        else void this.sync(false);
      }
    );

    this.addCommand({
      id: "sync-now",
      name: this.isZh ? "立即双向同步" : "Sync now",
      callback: () => void this.sync(false),
    });
    this.addCommand({
      id: "sync-current-file",
      name: this.isZh ? "⚡ 仅瞬时同步当前打开的笔记（免全库扫描）" : "Sync current active note now",
      callback: () => void this.syncCurrentFile(),
    });
    this.addCommand({
      id: "check-sync-diff",
      name: this.isZh ? "检查云端差异 / 同步预览（只读不改文件）" : "Check Drive differences (dry-run preview)",
      callback: () => this.openControlModal(true),
    });
    this.addCommand({
      id: "open-sync-panel",
      name: this.isZh ? "打开双向同步控制面板" : "Open sync control panel",
      callback: () => this.openControlModal(false),
    });
    this.addCommand({
      id: "dedupe-drive-folder",
      name: this.isZh ? "🧹 检查并清理云端重复副本（安全移入回收站）" : "Find and clean duplicate Drive copies (trash only)",
      callback: () => this.openDedupeModal(),
    });
    this.addCommand({
      id: "sync-now-full-listing",
      name: this.isZh ? "全量扫描云端目录并双向同步" : "Sync now, listing every Drive folder",
      callback: () => void this.sync(false, { fullListing: true }),
    });
    this.addCommand({
      id: "sync-now-allowing-deletions",
      name: this.isZh ? "允许超限删除并执行一次同步" : "Sync now, allowing deletions",
      callback: () => void this.sync(false, { allowDeletions: true }),
    });

    this.addCommand({
      id: "show-sync-progress",
      name: this.isZh ? "查看当前同步实时进度" : "Show sync progress",
      callback: () => this.showSyncProgress(),
    });
    this.addCommand({
      id: "show-last-sync-report",
      name: this.isZh ? "查看上次同步报告" : "Show last sync report",
      callback: () => this.showLastReport(),
    });
    this.register(() => {
      this.progressNotice?.hide();
      this.loopbackHandle?.cancel();
    });

    // iOS / mobile background safety: flush checkpoint immediately when OS hides or suspends the WebView mid-sync.
    const flushOnBackground = () => {
      if (this.syncing) void this.saveAll().catch(() => undefined);
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") flushOnBackground();
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      this.register(() => document.removeEventListener("visibilitychange", onVisibilityChange));
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", flushOnBackground);
      this.register(() => window.removeEventListener("pagehide", flushOnBackground));
    }

    // Google -> callback.html -> obsidian://gsync-auth?code=...&state=...
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => {
      void this.finishSignIn(params);
    });

    if (typeof this.app.workspace?.onLayoutReady === "function") {
      this.app.workspace.onLayoutReady(() => {
        if (this.interruptedLastTime) {
          new Notice(
            this.isZh
              ? "GDrive 同步：上次同步未完成（Obsidian 被关闭或中断），已跳过启动自动同步。此前进度已保存，点击同步按钮即可断点续传。"
              : "GSync: the last sync didn't finish (Obsidian closed or crashed). Auto-sync on startup was skipped. Progress was saved, so tap Sync now to resume.",
            15000
          );
          return;
        }
        if (this.settings.syncOnStartup && this.settings.refreshToken) {
          window.setTimeout(() => void this.sync(true), 5000);
        }
      });
    }
    this.scheduleAutoSync();
    // "Sync soon after edits": a sync starts a little after the last change in the vault.
    if (typeof this.app.vault?.on === "function") {
      for (const event of ["create", "modify", "delete", "rename"] as const) {
        this.registerEvent(this.app.vault.on(event as "create", (file) => this.vaultChanged(file.path)));
      }
    }
  }

  onunload() {
    if (this.autoSyncId !== null) {
      window.clearInterval(this.autoSyncId);
      this.autoSyncId = null;
    }
    if (this.editTimer !== null) {
      window.clearTimeout(this.editTimer);
      this.editTimer = null;
    }
    this.loopbackHandle?.cancel();
    this.loopbackHandle = null;
  }

  openControlModal(autoCheck = false) {
    new SyncControlModal(this.app, this, autoCheck).open();
  }

  openDedupeModal() {
    new DedupeModal(this.app, this).open();
  }

  async runDedupe(dryRun: boolean, onProgress?: (msg: string) => void): Promise<DedupeReport> {
    if (this.syncing) {
      throw new Error(this.isZh ? "当前有同步任务正在运行，请等待同步完成后再执行重复项检查。" : "Sync is already running.");
    }
    const s = this.settings;
    if (!s.clientId || !s.clientSecret || !s.refreshToken) {
      throw new Error(this.isZh ? "尚未登录 Google Drive。" : "Not signed in to Google Drive.");
    }
    this.syncing = true;
    this.ribbonEl?.addClass("gsync-ribbon-busy");
    try {
      this.drive.resetCache();
      const remoteCache = s.readChangesOnly === false ? undefined : this.remoteCacheStore();
      return await dedupeDriveFolder(this.drive, this.state, s.remoteFolder, {
        dryRun,
        includeHidden: s.syncDotFolders !== false,
        configDir: this.app.vault.configDir,
        remoteCache,
        cacheKey: "main",
        onProgress,
      });
    } finally {
      this.syncing = false;
      this.ribbonEl?.removeClass("gsync-ribbon-busy");
    }
  }

  async syncCurrentFile(): Promise<void> {
    if (this.syncing) {
      new Notice(this.isZh ? "已有同步任务正在运行中，请稍候。" : "Sync already running.");
      return;
    }
    const s = this.settings;
    if (!s.clientId || !s.clientSecret || !s.refreshToken) {
      new Notice(this.isZh ? "GDrive 同步：请先打开插件设置填写 OAuth 凭据并登录 Google Drive。" : "GSync: sign in first.");
      return;
    }
    const active = typeof this.app.workspace?.getActiveFile === "function" ? this.app.workspace.getActiveFile() : null;
    if (!active) {
      new Notice(this.isZh ? "请先打开一篇笔记，再使用「瞬时同步当前笔记」。" : "Open a note first to sync the current file.");
      return;
    }
    this.syncing = true;
    this.ribbonEl?.addClass("gsync-ribbon-busy");
    this.setStatus(this.isZh ? "GDrive: ⚡ 同步当前笔记…" : "GSync: syncing note…");
    try {
      this.drive.resetCache();
      const remoteCache = s.readChangesOnly === false ? undefined : this.remoteCacheStore();
      const res = await syncSingleFile(this.app, this.drive, s, this.state, active.path, {
        remoteCache,
        cacheKey: "main",
      });
      await this.saveAll();
      const sec = (res.elapsedMs / 1000).toFixed(1);
      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      this.setStatus(`${this.isZh ? "GDrive" : "GSync"}: ${timeStr} ⚡✓`, "latest", `${active.path} (${sec}s)`);
      if (this.isZh) {
        if (res.action === "up-to-date") new Notice(`⚡ 当前笔记已是最新（${sec}s）：${active.name}`);
        else if (res.action === "uploaded") new Notice(`⚡ 当前笔记已瞬时上传（${sec}s）：${active.name}`);
        else if (res.action === "downloaded") new Notice(`⚡ 已瞬时拉取云端最新版（${sec}s）：${active.name}`);
        else new Notice(`⚡ 双端同时修改，已保留本机并另存云端副本（${sec}s）：${res.conflictCopy}`, 12000);
      } else {
        new Notice(`GSync (${sec}s): ${res.action} — ${active.name}`);
      }
    } catch (e) {
      this.setStatus(this.isZh ? "GDrive: 同步出错" : "GSync: error", "error");
      new Notice(
        this.isZh ? `瞬时同步当前笔记失败：${(e as Error).message}` : `Single-file sync failed: ${(e as Error).message}`,
        12000
      );
    } finally {
      this.syncing = false;
      this.lastSyncEnded = Date.now();
      this.ribbonEl?.removeClass("gsync-ribbon-busy");
    }
  }

  async checkPlan(opts: { fullListing?: boolean } = {}): Promise<SyncPlanReport> {
    this.ribbonEl?.addClass("gsync-ribbon-busy");
    this.setStatus(this.isZh ? "GDrive: 检查差异中…" : "GSync: checking…");
    try {
      this.drive.resetCache();
      const pairs = this.settings.pairs.filter((p) => !this.validatePairs().has(p.id));
      const remoteCache = this.settings.readChangesOnly === false ? undefined : this.remoteCacheStore();
      const report = await checkSyncPlan(
        this.app,
        this.drive,
        this.settings,
        this.state,
        {
          localPrefix: "",
          remotePath: this.settings.remoteFolder,
          otherPrefixes: pairs.map((p) => cleanPath(p.local)),
          readOnly: false,
        },
        { remoteCache, cacheKey: "main", fullListing: opts.fullListing }
      );
      this.lastCheckReport = report;
      const badge = STATE_BADGES_ZH[report.state];
      const upCount = report.counts.uploadNew + report.counts.uploadEdit;
      const downCount = report.counts.downloadNew + report.counts.downloadEdit;
      if (report.state === "latest") {
        this.setStatus(this.isZh ? `GDrive: ✓ 已同步` : `GSync: ✓ up to date`, "latest");
      } else if (report.state === "error") {
        this.setStatus(this.isZh ? `GDrive: ✗ 检查失败` : `GSync: error`, "error");
      } else {
        const detail = [upCount ? `↑${upCount}` : "", downCount ? `↓${downCount}` : "", report.counts.conflicts ? `⚡${report.counts.conflicts}` : ""]
          .filter(Boolean)
          .join(" ");
        this.setStatus(`GDrive: ${badge.icon} ${detail}`.trim(), report.state);
      }
      return report;
    } finally {
      if (!this.syncing) this.ribbonEl?.removeClass("gsync-ribbon-busy");
    }
  }

  getPendingLoopbackUrl(): string {
    return this.loopbackHandle?.url ?? "";
  }

  cancelLoopbackSignIn(): void {
    this.loopbackHandle?.cancel();
    this.loopbackHandle = null;
  }

  async startLoopbackSignIn(): Promise<void> {
    if (Platform.isMobile) {
      new Notice(this.isZh ? "移动端不支持 127.0.0.1 本地回环，请在设置中切换为 Web 回调页模式。" : "Loopback sign-in is desktop-only.");
      return;
    }
    this.cancelLoopbackSignIn();
    try {
      const handle = await startDesktopLoopbackAuth({
        clientId: this.settings.clientId,
        clientSecret: this.settings.clientSecret,
        vaultName: this.app.vault.getName(),
        onTokens: async (tokens) => {
          this.loopbackHandle = null;
          this.settings.refreshToken = tokens.refreshToken;
          this.setAccessToken(tokens.accessToken, tokens.expiresAt);
          await this.saveAll();
          this.settingTab.refresh();
          new Notice(this.isZh ? "✓ 已成功登录并连接 Google Drive！" : "GSync: signed in to Google Drive.");
        },
        onError: (err) => {
          this.loopbackHandle = null;
          this.settingTab.refresh();
          new Notice(
            this.isZh ? `Google Drive 登录失败：${err.message}` : `GSync sign-in failed: ${err.message}`,
            15000
          );
        },
      });
      this.loopbackHandle = handle;
      this.settingTab.refresh();
      const win = window.open(handle.url);
      if (win === null) {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(handle.url).catch(() => undefined);
        }
        new Notice(
          this.isZh
            ? "未能自动弹出浏览器，授权链接已自动复制到剪贴板，请粘贴到浏览器中打开完成授权。"
            : "Couldn't open your browser. The sign-in link was copied to your clipboard.",
          15000
        );
      } else {
        new Notice(
          this.isZh
            ? "已在浏览器中打开 Google 授权页面，点击允许后将自动完成登录。"
            : "Finish signing in in your browser.",
          10000
        );
      }
    } catch (e) {
      this.loopbackHandle = null;
      this.settingTab.refresh();
      new Notice(
        this.isZh ? `启动本地回环登录失败：${(e as Error).message}` : `Loopback sign-in failed: ${(e as Error).message}`,
        15000
      );
    }
  }

  private editTimer: number | null = null;
  /** When the last sync ended: changes GSync itself made just before don't count as edits. */
  private lastSyncEnded = 0;

  private vaultChanged(path: string) {
    const delay = this.settings.syncAfterEditsSeconds;
    if (!(delay > 0) || !this.settings.refreshToken) return;
    if (this.syncing || Date.now() - this.lastSyncEnded < 3000) return; // GSync's own writes
    const configDir = this.app.vault.configDir;
    if (path === configDir || path.startsWith(configDir + "/")) return;
    if (this.editTimer !== null) window.clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => {
      this.editTimer = null;
      void this.sync(true);
    }, delay * 1000);
  }

  /** remote-cache.json in GSync's own folder: never synced (see ALWAYS_LOCAL_PLUGINS). */
  private remoteCacheStore(): CacheStore {
    const adapter = this.app.vault.adapter;
    const path = `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/remote-cache.json`;
    let all: Record<string, RemoteCache> | null = null;
    const read = async (): Promise<Record<string, RemoteCache>> => {
      if (all) return all;
      try {
        all = (await adapter.exists(path)) ? (JSON.parse(await adapter.read(path)) as Record<string, RemoteCache>) : {};
      } catch {
        all = {}; // unreadable: start from full listings
      }
      if (typeof all !== "object" || all === null || Array.isArray(all)) all = {};
      return all;
    };
    return {
      load: async (key) => (await read())[key] ?? null,
      save: async (key, cache) => {
        const current = await read();
        if (cache) current[key] = cache;
        else delete current[key];
        await adapter.write(path, JSON.stringify(current));
      },
    };
  }

  async saveAll() {
    await this.saveData({
      settings: this.settings,
      state: this.state,
      pairStates: this.pairStates,
      configState: this.configState,
      syncInProgress: this.syncInProgress,
      pendingAuth: this.pendingAuth,
    } satisfies PluginData);
  }

  /** Called when the settings tab opens, so the tap can open the browser instantly. */
  async prepareSignInLink(): Promise<void> {
    const { clientId, redirectUri } = this.settings;
    if (!clientId) return;
    const fresh =
      this.prepared &&
      this.prepared.url.includes(encodeURIComponent(clientId)) &&
      this.prepared.pending.redirectUri === redirectUri &&
      isPendingValid(this.prepared.pending);
    if (fresh) return;
    try {
      this.prepared = await prepareSignIn(clientId, redirectUri, this.app.vault.getName());
    } catch (e) {
      console.error("[gsync] could not prepare sign-in", e);
      this.prepared = null;
    }
  }

  /** Must run synchronously inside the button tap (no await before window.open). */
  startSignIn(): void {
    const p = this.prepared;
    if (!p || !p.url.includes(encodeURIComponent(this.settings.clientId)) || p.pending.redirectUri !== this.settings.redirectUri) {
      new Notice(this.isZh ? "正在准备授权链接，请稍候再点一次登录按钮。" : "Preparing sign-in… tap Sign in with Google again in a moment.");
      void this.prepareSignInLink();
      return;
    }
    const win = window.open(p.url);
    this.pendingAuth = p.pending;
    this.prepared = null; // each attempt gets fresh codes
    if (win === null) {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(p.url).catch(() => undefined);
      }
      new Notice(
        this.isZh
          ? "无法自动打开浏览器，登录链接已复制到剪贴板，请手动粘贴到浏览器打开。"
          : "Couldn't open your browser. The sign-in link was copied: paste it into Safari or Chrome.",
        15000
      );
    } else {
      new Notice(
        this.isZh
          ? "请在浏览器中完成 Google 授权，完成后将自动跳回 Obsidian。"
          : "Finish signing in in your browser. It will send you back to Obsidian.",
        10000
      );
    }
    void this.saveAll();
    void this.prepareSignInLink();
  }

  private async finishSignIn(params: ObsidianProtocolData) {
    const pending = this.pendingAuth;
    try {
      if (params.error) throw new Error(`Google returned: ${params.error}`);
      if (!params.code) throw new Error("No sign-in code was received.");
      if (!isPendingValid(pending)) throw new Error("This sign-in link expired or wasn't started on this device. Tap Sign in with Google again.");
      if (params.state !== pending.state) throw new Error("Sign-in state didn't match. Tap Sign in with Google again.");
      const tokens = await exchangeCode(this.settings.clientId, this.settings.clientSecret, params.code, pending);
      this.settings.refreshToken = tokens.refreshToken;
      this.setAccessToken(tokens.accessToken, tokens.expiresAt);
      new Notice(this.isZh ? "✓ 已成功登录 Google Drive！" : "GSync: signed in to Google Drive.");
    } catch (e) {
      new Notice(
        this.isZh ? `Google Drive 登录失败：${(e as Error).message}` : `GSync sign-in failed: ${(e as Error).message}`,
        15000
      );
    } finally {
      this.pendingAuth = null;
      await this.saveAll();
      this.settingTab.refresh();
    }
  }

  exportCredentialBundle(): string {
    return formatCredentialBundle({
      clientId: this.settings.clientId,
      clientSecret: this.settings.clientSecret,
      refreshToken: this.settings.refreshToken,
      remoteFolder: this.settings.remoteFolder,
    });
  }

  async importCredentialBundle(raw: string): Promise<void> {
    const bundle = parseCredentialBundle(raw);
    this.settings.clientId = bundle.clientId;
    this.settings.clientSecret = bundle.clientSecret;
    this.settings.refreshToken = bundle.refreshToken;
    if (bundle.remoteFolder) {
      const next = cleanPath(bundle.remoteFolder);
      if (next && next !== this.settings.remoteFolder) this.state = {};
      if (next) this.settings.remoteFolder = next;
    }
    this.setAccessToken("", 0);
    await this.saveAll();
    this.settingTab?.refresh();
  }

  setAccessToken(token: string, expiresAt: number) {
    this.accessToken = token;
    this.expiresAt = expiresAt;
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.expiresAt) return this.accessToken;
    const { clientId, clientSecret, refreshToken } = this.settings;
    if (!refreshToken) throw new Error(this.isZh ? "尚未登录 Google Drive。" : "Not signed in to Google Drive.");
    const t = await refreshAccessToken(clientId, clientSecret, refreshToken);
    this.setAccessToken(t.accessToken, t.expiresAt);
    return t.accessToken;
  }

  scheduleAutoSync() {
    if (this.autoSyncId !== null) window.clearInterval(this.autoSyncId);
    this.autoSyncId = null;
    const mins = this.settings.autoSyncMinutes;
    if (mins > 0) {
      const id = window.setInterval(() => void this.sync(true), mins * 60 * 1000);
      (id as unknown as { unref?: () => void })?.unref?.();
      this.autoSyncId = id;
      this.registerInterval(this.autoSyncId);
    }
  }

  private setStatus(text: string, stateClass?: string, tooltip?: string) {
    if (typeof this.statusEl?.setText === "function") this.statusEl.setText(text);
    if (typeof this.statusEl?.setAttribute === "function") {
      const tip = tooltip ?? (this.isZh ? "点击打开 Google Drive 双向同步与差异检查面板" : "Click to open Google Drive sync panel");
      this.statusEl.setAttribute("aria-label", tip);
      this.statusEl.setAttribute("title", tip);
    }
    if (typeof this.statusEl?.removeClass === "function") {
      for (const cls of ["gsync-state-latest", "gsync-state-stale", "gsync-state-ahead", "gsync-state-diverged", "gsync-state-conflict", "gsync-state-error"]) {
        this.statusEl.removeClass(cls);
      }
    }
    if (stateClass && typeof this.statusEl?.addClass === "function") {
      this.statusEl.addClass(`gsync-state-${stateClass}`);
    }
  }

  private showSyncProgress() {
    if (!this.activeProgress) {
      new Notice(this.isZh ? "当前没有正在进行的同步任务。" : "No sync in progress.");
      return;
    }
    this.progressNotice?.hide();
    this.progressNotice = new Notice(this.activeProgress.text(), 0);
  }

  showLastReport() {
    new SyncReportModal(this.app, this.lastReport, this.isZh).open();
  }

  private renderProgress(force = false, showNotice = false) {
    if (!this.activeProgress) return;
    const now = performance.now();
    if (!force && now - this.progressLastPaint < 250) return;
    this.progressLastPaint = now;
    const fullText = this.activeProgress.text();
    this.setStatus(this.activeProgress.statusBarText(), undefined, fullText);
    if (this.progressNotice) this.progressNotice.setMessage(fullText);
    else if (showNotice && Platform.isMobile) this.showSyncProgress();
  }

  /** Problems with the folder pairs, by pair id. A bad pair is skipped; the rest still sync. */
  validatePairs(): Map<string, string> {
    const problems = new Map<string, string>();
    const pairs = this.settings.pairs;
    const configDir = this.app.vault.configDir;
    for (const p of pairs) {
      const local = cleanPath(p.local);
      const segs = local.split("/");
      if (!local || !p.remote) {
        problems.set(p.id, this.isZh ? "请同时填写本地子目录和云端目录。" : "Set both a vault folder and a Drive folder.");
      } else if (local === configDir || local.startsWith(configDir + "/") || segs.some((seg) => ALWAYS_EXCLUDED_DOTS.has(seg))) {
        problems.set(p.id, this.isZh ? "不能单独映射 .obsidian / .git / .trash 目录。" : "System folders (.obsidian/.git/.trash) can't be paired.");
      } else if (!this.settings.syncDotFolders && segs.some((seg) => seg.startsWith("."))) {
        problems.set(p.id, this.isZh ? "请先开启「同步隐藏目录」选项后再映射隐藏文件夹。" : "Hidden folders can't be synced while dot-folder sync is off.");
      } else if (pairs.some((o) => o !== p && o.local && (underPrefix(local, cleanPath(o.local)) || underPrefix(cleanPath(o.local), local)))) {
        problems.set(p.id, this.isZh ? `"${local}" 与另一个文件夹映射路径重叠。` : `"${local}" overlaps another folder pair.`);
      } else if (isSharedDrivePath(p.remote) && !this.isTeams()) {
        problems.set(p.id, TEAMS_NEEDED);
      }
    }
    return problems;
  }

  private async syncAllFolders(quiet: boolean, options: SyncOptions): Promise<SyncTotal> {
    const s = this.settings;
    this.drive.resetCache();
    const total: SyncTotal = {
      uploaded: 0, downloaded: 0, retimed: 0, deletedLocal: 0, deletedRemote: 0,
      conflicts: [], errors: [], warnings: [], skipped: [], readOnlyKept: [], needsRestart: false, needsTeams: false, settings: null,
    };
    const add = (r: SyncResult, isMain = false) => {
      total.uploaded += r.uploaded;
      total.downloaded += r.downloaded;
      total.retimed += r.retimed;
      total.deletedLocal += r.deletedLocal;
      total.deletedRemote += r.deletedRemote;
      if (isMain && r.listing) total.listing = r.listing;
      for (const k of ["conflicts", "errors", "warnings", "skipped", "readOnlyKept"] as const) total[k].push(...r[k]);
    };
    const hooks = {
      checkpoint: () => this.saveAll(),
      progress: (done: number, count: number, transferred: number) => {
        this.activeProgress?.files(done, count);
        this.renderProgress(done === count, transferred > 0 || !quiet);
      },
      scanning: (folders: number, items: number) => {
        this.activeProgress?.scan(folders, items);
        this.renderProgress(false, !quiet);
      },
      transfer: (progress: Parameters<NonNullable<Parameters<typeof runSync>[4]["transfer"]>>[0]) => {
        const changed = this.activeProgress?.transfer(progress);
        this.renderProgress(changed, true);
      },
    };

    const remoteCache = s.readChangesOnly === false ? undefined : this.remoteCacheStore();
    const problems = this.validatePairs();
    const pairs = s.pairs.filter((p) => !problems.has(p.id));
    for (const [id, msg] of problems) {
      const p = s.pairs.find((x) => x.id === id);
      if (p && (p.local || p.remote)) total.errors.push(`Folder pair "${p.local || p.remote}": ${msg}`);
      if (msg === TEAMS_NEEDED) total.needsTeams = true;
    }

    const jobs: { id: string; scope: Omit<SyncScope, "readOnly">; state: () => SyncState }[] = [
      {
        id: "main",
        scope: { localPrefix: "", remotePath: s.remoteFolder, otherPrefixes: pairs.map((p) => cleanPath(p.local)) },
        state: () => this.state,
      },
      ...pairs.map((p) => ({
        id: p.id,
        scope: { localPrefix: cleanPath(p.local), remotePath: p.remote, otherPrefixes: [] },
        state: () => (this.pairStates[p.id] ??= {}),
      })),
    ];
    if (isSharedDrivePath(s.remoteFolder) && !this.isTeams()) {
      jobs.shift();
      total.errors.push("The whole-vault Drive folder is in a Shared Drive, which needs the GSync Teams add-on.");
      total.needsTeams = true;
    }

    for (const job of jobs) {
      try {
        const rootId = await this.drive.ensureFolderPath(job.scope.remotePath, { create: Object.keys(job.state()).length === 0 });
        const access = await this.drive.folderAccess(rootId);
        this.access.set(job.id, access);
        add(await runSync(this.app, this.drive, s, job.state(), hooks, { ...job.scope, readOnly: !access.canEdit },
          { ...options, remoteCache, cacheKey: job.id }), job.id === "main");
        if (job.id === "main" && s.configSync.enabled) {
          if (!access.canEdit) {
            total.warnings.push("Settings sync skipped: the whole-vault Drive folder is view-only for you.");
            total.settingsNotRun = "Didn't run: the whole-vault Drive folder is view-only for you.";
          } else {
            this.activeProgress?.settings(0, 0);
            this.renderProgress(true, !quiet);
            const c = await runConfigSync(this.app, this.drive, s.configSync, rootId, this.configState, {
              propagateDeletes: s.propagateDeletes,
              maxBytes: Math.max(0, s.maxFileSizeMB) * 1024 * 1024,
            }, {
              checkpoint: () => this.saveAll(),
              progress: (done: number, count: number) => {
                this.activeProgress?.settings(done, count);
                this.renderProgress(done === count, !quiet);
              },
              transfer: hooks.transfer,
            });
            total.uploaded += c.uploaded;
            total.downloaded += c.downloaded;
            total.deletedRemote += c.deleted;
            total.settings = c;
            total.needsRestart ||= c.needsRestart;
          }
        }
      } catch (e) {
        total.errors.push(`${job.scope.remotePath || "Drive folder"}: ${(e as Error).message}`);
        if (job.id === "main" && s.configSync.enabled && !total.settings) total.settingsNotRun = `Didn't finish: ${(e as Error).message}`;
      }
      await this.saveAll();
    }
    total.warnings.push(...syncWideWarnings(s));
    return total;
  }

  async sync(quiet: boolean, options: SyncOptions = {}) {
    if (this.syncing) {
      if (!quiet) new Notice(this.isZh ? "同步任务正在运行中，请稍候。" : "Sync already running.");
      return;
    }
    const s = this.settings;
    if (!s.clientId || !s.clientSecret || !s.refreshToken) {
      if (!quiet) new Notice(this.isZh ? "GDrive 同步：请先打开插件设置填写 OAuth 凭据并登录 Google Drive。" : "GSync: set up and sign in from the plugin settings first.");
      return;
    }
    this.syncing = true;
    this.syncInProgress = true;
    this.interruptedLastTime = false;
    this.ribbonEl?.addClass("gsync-ribbon-busy");
    await this.saveAll();
    if (Platform.isMobile && !quiet && Object.keys(this.state).length === 0) {
      new Notice(
        this.isZh
          ? "📱 移动端首次全量同步期间请保持 Obsidian 在前台亮屏；若中途切出，进度已自动保存，下次可断点续传。"
          : "Keep Obsidian open and the screen awake during the first mobile sync.",
        10000
      );
    }
    this.setStatus(this.isZh ? "GDrive: 正在同步…" : "GSync: syncing…");
    this.activeProgress = new SyncProgress(() => performance.now(), this.isZh ? "zh" : "en");
    this.renderProgress(true, !quiet);
    const syncStartedAt = Date.now();
    try {
      const r = await this.syncAllFolders(quiet, options);
      const elapsedSec = ((Date.now() - syncStartedAt) / 1000).toFixed(1);
      this.syncInProgress = false;
      this.lastCheckReport = null;
      await this.saveAll();
      this.lastReport = { finishedAt: new Date(), notes: { skipped: r.skipped, errors: r.errors }, settings: r.settings, settingsNotRun: r.settingsNotRun };
      const allErrors = [...r.errors, ...(r.settings?.errors ?? [])];
      const parts: string[] = [];
      if (r.uploaded) parts.push(`↑${r.uploaded}`);
      if (r.downloaded) parts.push(`↓${r.downloaded}`);
      if (r.retimed) parts.push(`🕒${r.retimed}`);
      if (r.deletedLocal + r.deletedRemote) parts.push(`🗑${r.deletedLocal + r.deletedRemote}`);
      if (r.conflicts.length) parts.push(this.isZh ? `⚡${r.conflicts.length} 项冲突` : `⚠ ${r.conflicts.length} conflict(s)`);
      const summary = parts.length ? parts.join(" ") : (this.isZh ? "已是最新" : "up to date");
      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const modeTag = r.listing === "changes" ? "⚡增量" : "全量";
      const statusTip = this.isZh
        ? `上次同步：${timeStr}（${modeTag} · ${elapsedSec}s）· ${summary}（点击打开同步控制面板）`
        : `Last sync: ${timeStr} (${elapsedSec}s) · ${summary}`;
      this.setStatus(
        `${this.isZh ? "GDrive" : "GSync"}: ${timeStr} ${allErrors.length ? "⚠" : "✓"}`,
        allErrors.length ? "error" : "latest",
        statusTip
      );

      const mode = s.notices;
      const prefix = this.isZh ? `GDrive 同步 (${modeTag} ${elapsedSec}s)` : "GSync";
      if (mode === "all") {
        if (!quiet || parts.length || allErrors.length) new Notice(`${prefix}: ${summary}`);
      } else {
        const changed = !!(r.uploaded || r.downloaded || r.retimed || r.deletedLocal || r.deletedRemote);
        const text = compactNotice({ summary, changed, skipped: r.skipped.length, settings: r.settings, readOnlyKept: r.readOnlyKept.length }, mode, quiet);
        if (text) {
          const msg = createFragment();
          msg.appendText((this.isZh ? text.replace(/^GSync:/, `${prefix}:`) : text) + " ");
          const link = msg.createEl("a", { text: this.isZh ? "查看报告" : "Show report", href: "#" });
          link.addEventListener("click", (ev) => {
            ev.preventDefault();
            this.showLastReport();
          });
          new Notice(msg, 6000);
        }
      }
      if (r.conflicts.length) {
        new Notice(
          this.isZh
            ? `检测到双端同时修改，已自动保留本机原稿并将云端版本另存为 "(conflict …)" 副本：\n${r.conflicts.slice(0, 5).join("\n")}`
            : `Both sides changed; Drive's version saved as a "(conflict …)" copy:\n${r.conflicts.slice(0, 5).join("\n")}`,
          15000
        );
      }
      if (allErrors.length) {
        console.error("[gsync] errors", allErrors);
        new Notice(
          this.isZh
            ? `${allErrors.length} 项同步未完成。首条原因：${allErrors[0]}`
            : `${allErrors.length} file(s) failed to sync. First: ${allErrors[0]}`,
          15000
        );
      }
      const c = r.settings;
      if (mode === "all" && c && (!quiet || c.items.some((i) => i.outcome !== "not synced"))) {
        const msg = createFragment();
        msg.appendText(settingsSummary(c, this.isZh ? "zh" : "en") + " ");
        const link = msg.createEl("a", { text: this.isZh ? "查看详情" : "Show details", href: "#" });
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          this.showLastReport();
        });
        new Notice(msg, settingsNeedAttention(c) ? 0 : 10000);
      }
      const offer = this.teamsOffer();
      if (r.needsTeams && !quiet && offer !== "none" && !this.isZh) {
        const msg = createFragment();
        msg.appendText(`GSync: ${TEAMS_NEEDED}`);
        appendTeamsLink(msg, offer);
        new Notice(msg, 15000);
      }
      if (mode === "all" && r.readOnlyKept.length) {
        new Notice(
          this.isZh
            ? `只读目录中有 ${r.readOnlyKept.length} 处本地改动已另存为 "(local edit …)" 本地副本：\n${r.readOnlyKept.slice(0, 5).join("\n")}`
            : `${r.readOnlyKept.length} change(s) in view-only folders stayed on this device (edits are kept as "(local edit …)" copies):\n${r.readOnlyKept.slice(0, 5).join("\n")}`,
          15000
        );
      }
      if (r.needsRestart) {
        new Notice(
          this.isZh
            ? "GDrive 同步：已从其他设备同步新的配置或插件，请重启 Obsidian 使其生效。"
            : "GSync: settings or plugins arrived from another device. Restart Obsidian to apply them.",
          0
        );
      }
      if (mode === "all" && r.skipped.length) {
        new Notice(
          this.isZh
            ? `已跳过 ${r.skipped.length} 个超过 ${s.maxFileSizeMB} MB 大小上限的文件：\n${r.skipped.slice(0, 5).join("\n")}`
            : `Skipped ${r.skipped.length} file(s) over ${s.maxFileSizeMB} MB:\n${r.skipped.slice(0, 5).join("\n")}`,
          15000
        );
      }
      if (r.warnings.length) console.warn("[gsync] warnings", r.warnings);
    } catch (e) {
      this.setStatus(this.isZh ? "GDrive: 同步出错" : "GSync: error", "error");
      console.error("[gsync]", e);
      new Notice(
        this.isZh ? `GDrive 同步失败：${(e as Error).message}` : `GSync failed: ${(e as Error).message}`,
        15000
      );
    } finally {
      this.ribbonEl?.removeClass("gsync-ribbon-busy");
      this.progressNotice?.hide();
      this.progressNotice = null;
      this.activeProgress = null;
      if (this.syncInProgress) {
        this.syncInProgress = false;
        await this.saveAll();
      }
      this.syncing = false;
      this.lastSyncEnded = Date.now();
    }
  }
}
