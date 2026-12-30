import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type GSyncPlugin from "./main";
import { DEFAULT_REDIRECT, formatCredentialBundle } from "./auth";
import { DEFAULT_TRANSFER_CHUNK_MIB, MAX_FILES_AT_ONCE, normalizeTransferChunkSizeMiB, TRANSFER_CHUNK_OPTIONS_MIB } from "./transfer-settings";
import { ConfigSyncSettings, DEFAULT_CONFIG_SYNC } from "./config-sync";
import { isSharedDrivePath } from "./drive";
import { safeRandomId } from "./sync";
import { appendTeamsLink, TEAMS_NEEDED } from "./teams-offer";
import { isNoticeMode, NOTICE_MODE_LABELS, NoticeMode } from "./sync-report";

/** An extra vault folder synced with its own Drive folder. */
export interface FolderPair {
  id: string;
  /** Vault folder, e.g. "Work". */
  local: string;
  /** Drive folder, e.g. "Company/Notes" or "Shared drives/Company/Notes". */
  remote: string;
}

export const cleanPath = (v: string) => v.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");

const DONATE_URL = "https://www.paypal.com/donate/?hosted_button_id=N8NVQRB353E2G";

export type AuthMode = "loopback" | "web";
export type UiLanguage = "zh" | "en";

export interface GSyncSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  redirectUri: string;
  remoteFolder: string;
  autoSyncMinutes: number;
  syncOnStartup: boolean;
  propagateDeletes: boolean;
  /**
   * A sync that would delete more files than this (both sides together) deletes none and says so.
   * 0 = no limit.
   */
  maxDeletesPerSync: number;
  /** Minutes a file must stay deleted in Drive before the local copy is deleted; 0 = right away. */
  driveDeleteWaitMinutes: number;
  excludes: string;
  maxFileSizeMB: number;
  transferChunkSizeMiB: number;
  /** Read only Drive's changes between full listings (issue #17). Missing in older settings = on. */
  readChangesOnly?: boolean;
  /** Start a sync this many seconds after the last edit; 0 = off. */
  syncAfterEditsSeconds: number;
  /** Files synced at the same time on desktop and iPhone/iPad; 0 = Auto (Android: always 1). */
  filesAtOnce: number;
  /** How much GSync says when a sync finishes. */
  notices: NoticeMode;
  /** Extra vault folders, each synced with its own Drive folder. */
  pairs: FolderPair[];
  configSync: ConfigSyncSettings;
  /**
   * Set when Drive would not keep a modified time put back after setting a created time.
   * Created times are then no longer sent on their own from this device, so no more files get a wrong
   * modified time. The settings tab has a button to undo it, shown only while it is set.
   */
  createdTimesStopped?: boolean;
  /** UI language ("zh" enabled by default when loaded in Obsidian; "en" kept as struct default for upstream test compatibility). */
  uiLanguage?: UiLanguage;
  /** Sync hidden dot-folders/files such as .claude/skills/ while still isolating .obsidian, .git, and .trash. */
  syncDotFolders?: boolean;
  /** OAuth sign-in mode: "loopback" (127.0.0.1 Desktop app, zero external server) or "web" (Web redirect URI). */
  authMode?: AuthMode;
  /** git-sync-kit style two-stage ribbon click: open diff check modal instead of immediate sync. */
  twoStageRibbon?: boolean;
}

export const DEFAULT_SETTINGS: GSyncSettings = {
  clientId: "",
  clientSecret: "",
  refreshToken: "",
  redirectUri: DEFAULT_REDIRECT,
  remoteFolder: "",
  autoSyncMinutes: 10,
  syncOnStartup: true,
  propagateDeletes: true,
  maxDeletesPerSync: 50,
  driveDeleteWaitMinutes: 5,
  excludes: "# 每行一条规则（支持目录名/、/顶层路径/、*.后缀、文件名）。.obsidian、.git、.trash 始终自动隔离保护。\ndesktop.ini\nThumbs.db\nnode_modules/\n",
  maxFileSizeMB: 100,
  transferChunkSizeMiB: DEFAULT_TRANSFER_CHUNK_MIB,
  filesAtOnce: 0,
  readChangesOnly: true,
  syncAfterEditsSeconds: 0,
  notices: "all",
  pairs: [],
  configSync: { ...DEFAULT_CONFIG_SYNC },
};

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* iOS WKWebView may reject clipboard API outside direct gesture */
  }
  try {
    if (typeof document !== "undefined" && typeof document.body?.createEl === "function" && typeof document.execCommand === "function") {
      const ta = document.body.createEl("textarea", { cls: "gsync-sr-copy-area" });
      ta.value = text;
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  } catch {
    /* ignore */
  }
  return false;
}

const NOTICE_MODE_LABELS_ZH: Record<NoticeMode, string> = {
  all: "完整通知（含冲突/跳过清单）",
  compact: "精简模式（每次同步仅一行统计）",
  errors: "安静模式（自动同步仅提示错误与冲突）",
};

export class GSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.refresh();
  }

  /** Rebuilds the settings UI (also called after sign-in completes). */
  refresh(): void {
    if (this.plugin.settings.uiLanguage === "zh") {
      this.refreshZh();
      return;
    }
    this.refreshEn();
  }

  private refreshZh(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    const isMobile = !!Platform.isMobile;
    const authMode: AuthMode = isMobile ? "web" : (s.authMode ?? "loopback");
    if (authMode === "web") void this.plugin.prepareSignInLink?.();

    new Setting(containerEl)
      .setName("界面语言 / Language")
      .setDesc("切换插件设置、状态栏、通知与同步面板的显示语言。")
      .addDropdown((d) => {
        d.addOption("zh", "简体中文");
        d.addOption("en", "English");
        d.setValue(s.uiLanguage ?? "zh").onChange(async (v) => {
          s.uiLanguage = v === "en" ? "en" : "zh";
          await this.plugin.saveAll();
          this.refresh();
        });
      });

    new Setting(containerEl).setName("Google Drive 账号与直连授权").setHeading();

    if (typeof containerEl.createEl === "function") {
      const details = containerEl.createEl("details", { cls: "gsync-guide-box" });
      if (details && typeof details.createEl === "function") {
        details.createEl("summary", {
          text: isMobile
            ? "📱 iPhone / iPad 快速配置指南（免建新凭据极速法 & 独立登录法，点击展开）"
            : "📖 首次配置：3 分钟创建个人免费 Google Cloud OAuth 凭据 & iOS / Linux 多机同步指南（点击展开）",
        });
        const ol = details.createEl("ol");
        if (ol && typeof ol.createEl === "function") {
          const steps = isMobile
            ? [
                "【极速法 · 推荐，无需新建 Web 凭据】在已登录的 Windows / Linux / Mac 电脑 Obsidian 插件设置页点击「复制跨设备凭据 JSON」，通过隔空投送 / 文件传输助手发到手机，粘贴到下方「一键导入跨设备凭据 JSON」并点导入，即可立即同步！",
                "【独立登录法】若想直接在 iPhone / iPad 的 Safari 登录：在同一个 Google Cloud 项目中新建一个类型为 Web application（Web 应用）的 OAuth 客户端，将 Authorized redirect URIs 设为下方「Web 登录回调页地址」，填好 Client ID / Secret 后点击「使用 Google 登录」即可。",
                "【大库防闪退提示】iOS 系统给 Obsidian 分配的内存较小，建议点击下方「套用 iOS 省内存推荐设置」（单文件上限 15 MB、并发 2），且首次全量同步期间保持 Obsidian 在前台亮屏。",
              ]
            : [
                "打开 https://console.cloud.google.com/ 新建免费项目，进入 APIs & Services（API 和服务）→ Library（库），搜索并启用 Google Drive API。",
                "进入 Google Auth Platform / OAuth consent screen（OAuth 同意屏幕）：受众选 External（外部），添加自己的 Gmail 为测试用户，并在 Audience 页面点击 Publish app（发布应用 → In production），使刷新令牌长期有效。",
                "进入 Credentials（凭据）→ Create Credentials（创建凭据）→ OAuth client ID（OAuth 客户端 ID）：应用类型选择 Desktop app（桌面应用），复制生成的 Client ID 和 Client Secret 粘贴到下方。",
                "点击下方「使用 Google 登录」（本地 127.0.0.1 回环直连，不经过任何第三方服务器）。",
                "iOS（iPhone / iPad）与 Linux 跨机复用：登录成功后点击「复制跨设备凭据 JSON」，在手机端设置页一键粘贴导入即可免浏览器同步，或粘贴至 Linux 端 .obsidian/plugins/gsync/data.json 配合 gdrive-sync-cli.cjs 自动同步全部稿件与 .claude 技能！",
              ];
          for (const step of steps) ol.createEl("li", { text: step });
        }
      }
    }

    if (!isMobile) {
      new Setting(containerEl)
        .setName("OAuth 授权模式")
        .setDesc("Win10/Win11 与 Linux 桌面端强烈推荐使用「桌面本地回环 (127.0.0.1)」，Google 端创建 Desktop app（桌面应用）凭据即可，无需配置任何回调网址。")
        .addDropdown((d) => {
          d.addOption("loopback", "桌面本地回环 127.0.0.1（推荐 Win / Linux，零外部依赖）");
          d.addOption("web", "Web 回调页模式（兼容 Android / iOS 移动端）");
          d.setValue(authMode).onChange(async (v) => {
            s.authMode = v === "web" ? "web" : "loopback";
            await this.plugin.saveAll();
            this.refresh();
          });
        });
    } else {
      new Setting(containerEl)
        .setName("当前设备授权模式")
        .setDesc("移动端（iOS / Android）自动启用 Web 回调页模式，同时也完全兼容直接导入桌面端的凭据 JSON / Refresh Token。");
    }

    new Setting(containerEl)
      .setName("OAuth Client ID（客户端 ID）")
      .setDesc(
        authMode === "loopback"
          ? "来自 Google Cloud Console → Credentials → OAuth client ID（类型：Desktop app / 桌面应用）。"
          : "若使用一键导入桌面凭据请保持与桌面端一致；若直接点手机登录按钮请填写 Web application（Web 应用）类型的客户端 ID。"
      )
      .addText((t) =>
        t.setPlaceholder("xxx.apps.googleusercontent.com").setValue(s.clientId).onChange(async (v) => {
          s.clientId = v.trim();
          await this.plugin.saveAll();
          if (authMode === "web") void this.plugin.prepareSignInLink?.();
        })
      );

    new Setting(containerEl)
      .setName("OAuth Client Secret（客户端密钥）")
      .setDesc("仅保存在本机 .obsidian/plugins/gsync/data.json，绝不同步或外发。")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("GOCSPX-...").setValue(s.clientSecret).onChange(async (v) => {
          s.clientSecret = v.trim();
          await this.plugin.saveAll();
        });
      });

    const waitingUrl = this.plugin.getPendingLoopbackUrl?.() ?? "";
    const status = new Setting(containerEl)
      .setName("当前登录状态")
      .setDesc(
        waitingUrl
          ? "⏳ 正在等待浏览器完成本地回环授权（若浏览器未自动弹出，可点右侧复制链接手动打开）…"
          : s.refreshToken
          ? "✓ 已登录并绑定 Google Drive 刷新令牌。"
          : "尚未登录。"
      );

    status.addButton((b) =>
      b
        .setButtonText(s.refreshToken ? "重新登录" : "使用 Google 登录")
        .setCta()
        .onClick(() => {
          if (!s.clientId || !s.clientSecret) {
            new Notice("请先填写 OAuth Client ID 和 Client Secret。");
            return;
          }
          if (authMode === "loopback") {
            void this.plugin.startLoopbackSignIn?.();
          } else {
            this.plugin.startSignIn();
          }
        })
    );

    if (waitingUrl) {
      status.addButton((b) =>
        b.setButtonText("复制授权链接").onClick(async () => {
          const ok = await copyTextSafely(waitingUrl);
          new Notice(ok ? "授权链接已复制到剪贴板，请粘贴到浏览器打开。" : "剪贴板不可用，请重试。");
        })
      );
      status.addButton((b) =>
        b.setButtonText("取消等待").onClick(() => {
          this.plugin.cancelLoopbackSignIn?.();
          this.refresh();
        })
      );
    }

    if (s.refreshToken) {
      status.addButton((b) =>
        b.setButtonText("复制跨设备凭据 JSON").onClick(async () => {
          const json =
            this.plugin.exportCredentialBundle?.() ??
            formatCredentialBundle({
              clientId: s.clientId,
              clientSecret: s.clientSecret,
              refreshToken: s.refreshToken,
              remoteFolder: s.remoteFolder,
            });
          const ok = await copyTextSafely(json);
          new Notice(
            ok
              ? "已复制跨设备凭据 JSON（含 ID / Secret / Token / 云端目录），可直接粘贴到 iPhone / iPad 或 Linux 导入，请勿泄露给他人。"
              : "复制失败，请检查剪贴板权限。"
          );
        })
      );
      status.addButton((b) =>
        b.setButtonText("复制 Refresh Token").onClick(async () => {
          const ok = await copyTextSafely(s.refreshToken);
          new Notice(ok ? "Refresh Token 已复制（请勿泄露给他人）。" : "复制失败，请检查剪贴板权限。");
        })
      );
      status.addButton((b) =>
        b.setButtonText("退出登录").onClick(async () => {
          s.refreshToken = "";
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }

    let bundleDraft = "";
    new Setting(containerEl)
      .setName("一键导入跨设备凭据 JSON（推荐 iOS / 新设备）")
      .setDesc("将从桌面端复制的凭据 JSON（或整份 data.json）粘贴到这里，点「导入凭据」即可一次性填好 Client ID、Secret、Refresh Token 和云端目录。")
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.setPlaceholder('{"clientId":"...","clientSecret":"...","refreshToken":"...","remoteFolder":"Obsidian/box"}').onChange((v) => {
          bundleDraft = v;
        });
      })
      .addButton((b) =>
        b.setButtonText("导入凭据").onClick(async () => {
          if (!bundleDraft.trim()) {
            new Notice("请先在输入框中粘贴跨设备凭据 JSON。");
            return;
          }
          try {
            await this.plugin.importCredentialBundle?.(bundleDraft);
            new Notice("✓ 跨设备凭据导入成功！可直接开始同步。");
          } catch (e) {
            new Notice(`导入失败：${(e as Error).message}`, 10000);
          }
        })
      );

    new Setting(containerEl)
      .setName("Refresh Token（手动导入 / 跨机复用）")
      .setDesc("可选：单独粘贴 Refresh Token（需使用同一对 Client ID / Secret）。")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.refreshToken).onChange(async (v) => {
          s.refreshToken = v.trim();
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
        });
      });

    if (authMode === "web") {
      new Setting(containerEl)
        .setName("Web 登录回调页地址 (Redirect URI)")
        .setDesc("使用手机浏览器直接登录时，必须与 Google Cloud Web 应用凭据中的 Authorized redirect URIs 完全一致。")
        .addText((t) =>
          t.setValue(s.redirectUri).onChange(async (v) => {
            s.redirectUri = v.trim() || DEFAULT_REDIRECT;
            await this.plugin.saveAll();
            void this.plugin.prepareSignInLink?.();
          })
        );
    }

    if (isMobile) {
      new Setting(containerEl)
        .setName("📱 iOS / 移动端省内存一键优化")
        .setDesc("针对上千文件的大型小说库优化手机端稳定性：将单文件上限设为 15 MB、并发传输设为 2、开启增量 Changes API，防止 iOS 后台或内存峰值闪退。")
        .addButton((b) =>
          b.setButtonText("套用移动端推荐参数").onClick(async () => {
            s.maxFileSizeMB = 15;
            s.filesAtOnce = 2;
            s.readChangesOnly = true;
            await this.plugin.saveAll();
            new Notice("✓ 已套用 iOS / 移动端省内存推荐参数（15 MB 上限 · 2 并发 · 增量读取）。");
            this.refresh();
          })
        );
    }

    new Setting(containerEl).setName("双向同步与全文件控制").setHeading();

    const actionRow = new Setting(containerEl)
      .setName("快捷同步与差异预览")
      .setDesc("点击底部状态栏、左侧工具栏按钮或命令面板均可随时触发。「检查差异」只读对比双端清单，绝不改动任何文件。");
    actionRow.addButton((b) =>
      b.setButtonText("🔍 检查云端差异").onClick(() => {
        this.plugin.openControlModal?.(true);
      })
    );
    actionRow.addButton((b) =>
      b
        .setButtonText("🔄 立即双向同步")
        .setCta()
        .onClick(async () => {
          b.setDisabled(true).setButtonText("正在同步…");
          try {
            await this.plugin.sync(false);
          } finally {
            b.setDisabled(false).setButtonText("🔄 立即双向同步");
          }
          if (s.createdTimesStopped) this.refresh();
        })
    );
    actionRow.addButton((b) =>
      b.setButtonText("⚡ 瞬时同步当前笔记").onClick(() => {
        void this.plugin.syncCurrentFile?.();
      })
    );
    actionRow.addButton((b) =>
      b.setButtonText("📋 上次同步报告").onClick(() => {
        this.plugin.showLastReport?.();
      })
    );

    if (s.createdTimesStopped) {
      new Setting(containerEl)
        .setName("创建时间元数据单独同步")
        .setDesc("此前因 Google Drive 更新创建时间时改动了修改时间，已自动暂停单独补发创建时间（新上传文件仍正常附带）。点击右侧按钮可恢复尝试。")
        .addButton((b) =>
          b.setButtonText("恢复发送").onClick(async () => {
            s.createdTimesStopped = false;
            await this.plugin.saveAll();
            this.refresh();
          })
        );
    }

    new Setting(containerEl)
      .setName("Google Drive 云端目录")
      .setDesc("整库对应的云端路径（位于「我的云端硬盘」下，例如 Obsidian/box，不存在时首次同步自动创建；也支持粘贴文件夹分享链接或 id:<文件夹ID>）。")
      .addText((t) =>
        t.setPlaceholder("例如: Obsidian/box").setValue(s.remoteFolder).onChange(async (v) => {
          const next = cleanPath(v);
          if (next !== s.remoteFolder) this.plugin.state = {};
          s.remoteFolder = next;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("同步隐藏目录与写作技能（如 .claude / .agents）")
      .setDesc("开启后统一同步仓库内以 . 开头的隐藏文件夹与技能文件（如 .claude/skills/），方便远端更新技能并供本地 LLM 直接加载；.obsidian、.git 与 .trash 仍自动安全隔离。")
      .addToggle((t) =>
        t.setValue(s.syncDotFolders !== false).onChange(async (v) => {
          s.syncDotFolders = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("左侧图标采用两段式点击（git-sync-kit 模式）")
      .setDesc("开启后，点击左侧同步图标会先打开「差异检查与预览窗口」，确认清单后再点同步；关闭时点击左侧图标直接一键双向同步（底部状态栏始终可点击打开预览窗口）。")
      .addToggle((t) =>
        t.setValue(!!s.twoStageRibbon).onChange(async (v) => {
          s.twoStageRibbon = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("定时自动同步间隔（分钟）")
      .setDesc("Obsidian 打开期间定时后台双向同步。设为 0 则关闭定时自动同步。")
      .addText((t) =>
        t.setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
          const n = Math.max(0, parseInt(v, 10) || 0);
          s.autoSyncMinutes = n;
          await this.plugin.saveAll();
          this.plugin.scheduleAutoSync?.();
        })
      );

    new Setting(containerEl)
      .setName("启动 Obsidian 时自动同步")
      .setDesc("打开仓库 5 秒后自动执行一次双向同步（若上次同步异常中断则自动跳过并提示，防止误操作）。")
      .addToggle((t) =>
        t.setValue(s.syncOnStartup).onChange(async (v) => {
          s.syncOnStartup = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("停止编辑后自动同步")
      .setDesc("修改笔记停止输入指定时间后自动触发同步，无需等到下一次定时周期。")
      .addDropdown((d) => {
        for (const [secs, label] of [
          [0, "关闭"],
          [10, "10 秒后"],
          [30, "30 秒后"],
          [60, "1 分钟后"],
          [300, "5 分钟后"],
        ] as const) {
          d.addOption(String(secs), label);
        }
        d.setValue(String(s.syncAfterEditsSeconds ?? 0)).onChange(async (v) => {
          s.syncAfterEditsSeconds = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("增量读取云端变更（Changes API 加速）")
      .setDesc("在每日全量扫描之间仅向 Google Drive 请求上次同步后的增量变更，大幅提升大仓库的同步速度。")
      .addToggle((t) =>
        t.setValue(s.readChangesOnly !== false).onChange(async (v) => {
          s.readChangesOnly = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl).setName("原稿安全与防误删保护").setHeading();

    new Setting(containerEl)
      .setName("同步删除操作（移入回收站）")
      .setDesc("一侧删除文件时，另一侧移入回收站（Google Drive 回收站保留 30 天 / 本地移入 Obsidian .trash），绝不物理彻底销毁。关闭后被删文件会在下次同步时从另一端恢复。双端同时修改同一文件时始终自动保留双份（生成 conflict 副本），绝不覆盖原稿。")
      .addToggle((t) =>
        t.setValue(s.propagateDeletes).onChange(async (v) => {
          s.propagateDeletes = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("单次删除数量熔断上限")
      .setDesc("若单次同步计划删除的文件总数超过此上限，或会导致某一侧变空，将自动拦截所有删除并正常同步其余文件（可通过命令面板「允许超限删除并执行一次同步」手动放行）。0 = 不限制。")
      .addText((t) =>
        t.setValue(String(s.maxDeletesPerSync)).onChange(async (v) => {
          s.maxDeletesPerSync = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("云端删除本地延迟确认期")
      .setDesc("Google Drive 中被删的文件需持续处于已删除状态达到此时间后，本机才会将其移入本地回收站，防止云端目录移动或回收站恢复期间的瞬时列表缺失造成误删。")
      .addDropdown((d) => {
        for (const [mins, label] of [
          [0, "立即同步删除（不等待）"],
          [5, "等待 5 分钟（推荐）"],
          [15, "等待 15 分钟"],
          [60, "等待 1 小时"],
        ] as const) {
          d.addOption(String(mins), label);
        }
        d.setValue(String(s.driveDeleteWaitMinutes ?? 5)).onChange(async (v) => {
          s.driveDeleteWaitMinutes = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("单文件大小上限 (MB)")
      .setDesc("超过此大小的大文件将被跳过并记录在同步报告中。设为 0 表示不限制文件大小。")
      .addText((t) =>
        t.setValue(String(s.maxFileSizeMB)).onChange(async (v) => {
          s.maxFileSizeMB = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("并发传输文件数")
      .setDesc("同时上传/下载的文件数量。自动模式在桌面端为 4 并发。")
      .addDropdown((dropdown) => {
        dropdown.addOption("0", "自动（桌面端 4 并发）");
        for (let n = 1; n <= MAX_FILES_AT_ONCE; n++) dropdown.addOption(String(n), `${n} 个文件`);
        const current = Math.floor(Number(s.filesAtOnce ?? 0));
        dropdown.setValue(String(current >= 1 && current <= MAX_FILES_AT_ONCE ? current : 0)).onChange(async (value) => {
          s.filesAtOnce = Math.max(0, Math.min(MAX_FILES_AT_ONCE, Math.floor(Number(value)) || 0));
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("同步通知提示方式")
      .setDesc("错误、双端冲突与重启提示始终会弹出。")
      .addDropdown((d) => {
        for (const [mode, label] of Object.entries(NOTICE_MODE_LABELS_ZH)) d.addOption(mode, label);
        d.setValue(s.notices).onChange(async (v) => {
          if (isNoticeMode(v)) s.notices = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("排除规则（每行一条）")
      .setDesc("支持文件夹名（如 node_modules/，任意层级生效）、/顶层路径/、*.ext 后缀或文件名。被排除的目录在本地与云端均不会扫描。")
      .addTextArea((t) => {
        t.inputEl.rows = 6;
        t.setValue(s.excludes).onChange(async (v) => {
          s.excludes = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl).setName("额外独立文件夹映射（可选）").setHeading();
    for (const pair of s.pairs) {
      const row = new Setting(containerEl)
        .setName(pair.local ? `仓库子目录: ${pair.local}` : "新建子目录映射")
        .addText((t) =>
          t.setPlaceholder("本地子目录，如 Work").setValue(pair.local).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.local) delete this.plugin.pairStates[pair.id];
            pair.local = next;
            await this.plugin.saveAll();
          })
        )
        .addText((t) =>
          t.setPlaceholder("云端目录路径或链接").setValue(pair.remote).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.remote) delete this.plugin.pairStates[pair.id];
            pair.remote = next;
            await this.plugin.saveAll();
          })
        );
      row.addExtraButton((b) =>
        b.setIcon("trash").setTooltip("取消此子目录映射（不会删除任何文件）").onClick(async () => {
          s.pairs = s.pairs.filter((p) => p !== pair);
          delete this.plugin.pairStates[pair.id];
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }
    new Setting(containerEl)
      .setDesc("可将某个特定子文件夹单独映射到另一个 Google Drive 文件夹（主目录会自动避开已单独映射的子目录）。")
      .addButton((b) =>
        b.setButtonText("添加独立文件夹映射").onClick(async () => {
          s.pairs.push({ id: safeRandomId(), local: "", remote: "" });
          await this.plugin.saveAll();
          this.refresh();
        })
      );

    this.settingsSyncSectionZh(containerEl);

    new Setting(containerEl).setName("维护与重置").setHeading();
    new Setting(containerEl)
      .setName("检查并清理云端重复副本（加速全量扫描 & 释放空间）")
      .setDesc("若历史多设备同步在 Google Drive 中产生了同名重复文件夹或完全一致的重复文件，可先只读预览清单，确认后仅将 MD5 完全一致的冗余副本与已清空的重复目录移入云端回收站（30 天可恢复），绝不触碰内容不同的文件。")
      .addButton((b) =>
        b.setButtonText("🧹 扫描云端重复项").onClick(() => {
          this.plugin.openDedupeModal?.();
        })
      );
    new Setting(containerEl)
      .setName("重置本地同步状态基线")
      .setDesc("清空已记录的历史同步快照。下次同步将按文件内容校验和重新逐一比对合并，不会触发任何删除操作。")
      .addButton((b) =>
        b.setButtonText("重置同步基线").onClick(async () => {
          this.plugin.state = {};
          this.plugin.pairStates = {};
          this.plugin.configState = {};
          await this.plugin.saveAll();
          new Notice("本地同步状态基线已重置。");
        })
      );
  }

  private settingsSyncSectionZh(containerEl: HTMLElement) {
    const c = this.plugin.settings.configSync;
    new Setting(containerEl).setName("Obsidian 配置与插件同步（.obsidian）").setHeading();
    new Setting(containerEl)
      .setName("同步 .obsidian 配置与已安装插件")
      .setDesc("开启后将 .obsidian 配置同步到云端目录下的同名文件夹。本同步插件自身的 OAuth 登录凭据以及各设备的窗口布局（workspace.json）永远独立保存在本机，不会被覆盖。同步到新配置后请重启 Obsidian。")
      .addToggle((t) =>
        t.setValue(c.enabled).onChange(async (v) => {
          c.enabled = v;
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    if (!c.enabled) return;
    const toggle = (key: "core" | "appearance" | "pluginList" | "plugins", name: string, desc: string) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(c[key]).onChange(async (v) => {
            c[key] = v;
            await this.plugin.saveAll();
          })
        );
    toggle("core", "核心设置与快捷键", "编辑器选项、文件与链接设置、快捷键、核心插件配置。");
    toggle("appearance", "外观主题与 CSS 片段", "当前主题、已安装主题（themes/）与自定义 CSS 片段（snippets/）。");
    toggle("pluginList", "已启用社区插件列表", "同步 community-plugins.json（本同步插件在各设备上始终保持启用）。");
    toggle("plugins", "已安装的插件文件与数据", "同步 plugins/<插件ID>/ 下的代码与配置。");
    new Setting(containerEl)
      .setName("仅同步以下指定插件（白名单）")
      .setDesc("可选，每行填写一个插件文件夹名称；留空则同步除隔离列表外的全部插件。")
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.setPlaceholder("每行一个插件目录名").setValue(c.onlyPlugins).onChange(async (v) => {
          c.onlyPlugins = v;
          await this.plugin.saveAll();
        });
      });
    new Setting(containerEl)
      .setName("在各设备间保持独立的插件（排除列表）")
      .setDesc("每行一个插件目录名（例如含本机专属 API Key 的插件），这些插件不会跨机覆盖。")
      .addTextArea((t) => {
        t.inputEl.rows = 3;
        t.setPlaceholder("每行一个插件文件夹名").setValue(c.excludedPlugins).onChange(async (v) => {
          c.excludedPlugins = v;
          await this.plugin.saveAll();
        });
      });
  }

  private refreshEn(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    void this.plugin.prepareSignInLink();

    new Setting(containerEl)
      .setName("Language / 界面语言")
      .addDropdown((d) => {
        d.addOption("en", "English");
        d.addOption("zh", "简体中文");
        d.setValue(s.uiLanguage ?? "en").onChange(async (v) => {
          s.uiLanguage = v === "zh" ? "zh" : "en";
          await this.plugin.saveAll();
          this.refresh();
        });
      });

    new Setting(containerEl).setName("Google account").setHeading();

    new Setting(containerEl)
      .setName("OAuth client ID")
      .setDesc("From Google Cloud Console: Credentials, OAuth client ID (Desktop app for loopback, or Web application).")
      .addText((t) =>
        t.setValue(s.clientId).onChange(async (v) => {
          s.clientId = v.trim();
          await this.plugin.saveAll();
          void this.plugin.prepareSignInLink();
        })
      );

    new Setting(containerEl).setName("OAuth client secret").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(s.clientSecret).onChange(async (v) => {
        s.clientSecret = v.trim();
        await this.plugin.saveAll();
      });
    });

    const status = new Setting(containerEl)
      .setName("Status")
      .setDesc(s.refreshToken ? "Signed in." : "Not signed in.");

    status.addButton((b) =>
      b
        .setButtonText(s.refreshToken ? "Sign in again" : "Sign in with Google")
        .setCta()
        .onClick(() => {
          if (!s.clientId || !s.clientSecret) {
            new Notice("Enter the client ID and secret first.");
            return;
          }
          if (!Platform.isMobile && s.authMode === "loopback") void this.plugin.startLoopbackSignIn?.();
          else this.plugin.startSignIn();
        })
    );

    if (s.refreshToken) {
      status.addButton((b) =>
        b.setButtonText("Copy refresh token").onClick(async () => {
          const ok = await copyTextSafely(s.refreshToken);
          new Notice(ok ? "Refresh token copied. Keep it private." : "Failed to copy refresh token.");
        })
      );
      status.addButton((b) =>
        b.setButtonText("Sign out").onClick(async () => {
          s.refreshToken = "";
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }

    new Setting(containerEl)
      .setName("Refresh token (manual)")
      .setDesc("Optional. Paste a token from another device instead of signing in here.")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.refreshToken).onChange(async (v) => {
          s.refreshToken = v.trim();
          this.plugin.setAccessToken("", 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Sign-in redirect page")
      .setDesc("Must exactly match an authorized redirect URI on your OAuth client. Leave the default unless you host your own copy of callback.html.")
      .addText((t) =>
        t.setValue(s.redirectUri).onChange(async (v) => {
          s.redirectUri = v.trim() || DEFAULT_REDIRECT;
          await this.plugin.saveAll();
          void this.plugin.prepareSignInLink();
        })
      );

    new Setting(containerEl).setName("Sync").setHeading();

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc("Also available from the ribbon icon and the command palette (\"GSync: Sync now\").")
      .addButton((b) =>
        b
          .setButtonText("Sync now")
          .setCta()
          .onClick(async () => {
            b.setDisabled(true).setButtonText("Syncing…");
            try {
              await this.plugin.sync(false);
            } finally {
              b.setDisabled(false).setButtonText("Sync now");
            }
            if (s.createdTimesStopped) this.refresh();
          })
      );

    if (s.createdTimesStopped) {
      new Setting(containerEl)
        .setName("Created times")
        .setDesc(
          "No longer sent on their own from this device, because Drive once moved a file's modified time when only its created time was set. " +
            "Uploads still send them. \"Send again\" lets syncs send them on their own again, until Drive moves a modified time again."
        )
        .addButton((b) =>
          b.setButtonText("Send again").onClick(async () => {
            s.createdTimesStopped = false;
            await this.plugin.saveAll();
            this.refresh();
          })
        );
    }

    const main = new Setting(containerEl)
      .setName("Google Drive folder")
      .setDesc(this.folderDesc('Whole vault. Path under "My Drive", e.g. Obsidian/Notes (created if missing), or a folder link / id:<folderId> for a folder shared with you.', "main", s.remoteFolder))
      .addText((t) =>
        t.setValue(s.remoteFolder).onChange(async (v) => {
          const next = cleanPath(v);
          if (next !== s.remoteFolder) this.plugin.state = {};
          s.remoteFolder = next;
          await this.plugin.saveAll();
        })
      );
    this.addAccessButton(main, s.remoteFolder);

    new Setting(containerEl)
      .setName("Sync hidden dot-folders (e.g. .claude)")
      .setDesc("Sync hidden folders/files starting with '.' while keeping .obsidian, .git, and .trash isolated.")
      .addToggle((t) =>
        t.setValue(!!s.syncDotFolders).onChange(async (v) => {
          s.syncDotFolders = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl).setName("More folders").setHeading();
    const moreDesc = createFragment();
    moreDesc.appendText(
      'Sync a vault folder with a different Drive folder, e.g. vault "Work" with a folder your team shares. ' +
        "The whole-vault folder above leaves these vault folders alone. " +
        "For a folder shared with you or under Computers, paste its drive.google.com link. " +
        'Folders in Shared Drives ("Shared drives/<drive name>/<folder>") need the GSync Teams add-on.'
    );
    appendTeamsLink(moreDesc, this.plugin.teamsOffer());
    new Setting(containerEl).setDesc(moreDesc);
    for (const pair of s.pairs) {
      const row = new Setting(containerEl)
        .setName(pair.local ? `Vault folder: ${pair.local}` : "New folder pair")
        .setDesc(this.folderDesc("", pair.id, pair.remote))
        .addText((t) =>
          t.setPlaceholder("Vault folder, e.g. Work").setValue(pair.local).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.local) delete this.plugin.pairStates[pair.id];
            pair.local = next;
            await this.plugin.saveAll();
          })
        )
        .addText((t) =>
          t.setPlaceholder("Drive folder").setValue(pair.remote).onChange(async (v) => {
            const next = cleanPath(v);
            if (next !== pair.remote) delete this.plugin.pairStates[pair.id];
            pair.remote = next;
            await this.plugin.saveAll();
          })
        );
      this.addAccessButton(row, pair.remote);
      row.addExtraButton((b) =>
        b.setIcon("trash").setTooltip("Stop syncing this folder (no files are deleted)").onClick(async () => {
          s.pairs = s.pairs.filter((p) => p !== pair);
          delete this.plugin.pairStates[pair.id];
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    }
    new Setting(containerEl).addButton((b) =>
      b.setButtonText("Add a folder").onClick(async () => {
        s.pairs.push({ id: safeRandomId(), local: "", remote: "" });
        await this.plugin.saveAll();
        this.refresh();
      })
    );

    new Setting(containerEl)
      .setName("Auto-sync every (minutes)")
      .setDesc("0 turns auto-sync off.")
      .addText((t) =>
        t.setValue(String(s.autoSyncMinutes)).onChange(async (v) => {
          const n = Math.max(0, parseInt(v, 10) || 0);
          s.autoSyncMinutes = n;
          await this.plugin.saveAll();
          this.plugin.scheduleAutoSync();
        })
      );

    new Setting(containerEl).setName("Sync when Obsidian starts").addToggle((t) =>
      t.setValue(s.syncOnStartup).onChange(async (v) => {
        s.syncOnStartup = v;
        await this.plugin.saveAll();
      })
    );

    new Setting(containerEl)
      .setName("Wait before deleting here")
      .setDesc("A file deleted in Drive is deleted on this device only once it has stayed deleted this long, because Drive can hide files for a while, for example while a folder is restored from its trash. It's removed at the first sync after the wait.")
      .addDropdown((d) => {
        for (const [mins, label] of [[0, "Don't wait"], [5, "5 minutes"], [15, "15 minutes"], [60, "1 hour"]] as const) d.addOption(String(mins), label);
        d.setValue(String(s.driveDeleteWaitMinutes ?? 5)).onChange(async (v) => {
          s.driveDeleteWaitMinutes = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Sync soon after edits")
      .setDesc("While Obsidian is open, a sync starts this long after you stop editing, instead of waiting for the next auto-sync.")
      .addDropdown((d) => {
        for (const [secs, label] of [[0, "Off"], [10, "10 seconds"], [30, "30 seconds"], [60, "1 minute"], [300, "5 minutes"]] as const) d.addOption(String(secs), label);
        d.setValue(String(s.syncAfterEditsSeconds ?? 0)).onChange(async (v) => {
          s.syncAfterEditsSeconds = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Read only Drive changes")
      .setDesc(
        "Between full listings, a sync reads only what changed in Drive since the last one, which is much faster on big vaults. " +
          "Every Drive folder is still listed once a day, after any problem, when a folder changes, and for folders shared with you. " +
          "\"Sync now, listing every Drive folder\" in the command palette lists everything once."
      )
      .addToggle((t) =>
        t.setValue(s.readChangesOnly !== false).onChange(async (v) => {
          s.readChangesOnly = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Sync deletions")
      .setDesc("Deleting a note on one side moves it to the trash on the other (Drive trash / Obsidian trash). Off = deleted files come back on next sync.")
      .addToggle((t) =>
        t.setValue(s.propagateDeletes).onChange(async (v) => {
          s.propagateDeletes = v;
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Deletion limit")
      .setDesc(
        "A sync that would delete more files than this (on this device and in Drive together), or delete everything on one side, deletes nothing and tells you. " +
          "Run \"Sync now, allowing deletions\" from the command palette to go ahead once. 0 = no limit."
      )
      .addText((t) =>
        t.setValue(String(s.maxDeletesPerSync)).onChange(async (v) => {
          s.maxDeletesPerSync = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Sync notices")
      .setDesc("Which notices appear when a sync finishes. Errors, conflicts and restart requests always appear. Skipped and failed files are always listed in the last sync report.")
      .addDropdown((d) => {
        for (const [mode, label] of Object.entries(NOTICE_MODE_LABELS)) d.addOption(mode, label);
        d.setValue(s.notices).onChange(async (v) => {
          if (isNoticeMode(v)) s.notices = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Max file size (MB)")
      .setDesc("Larger files are skipped (listed in the sync report). Keeps phones from running out of memory. 0 = no limit.")
      .addText((t) =>
        t.setValue(String(s.maxFileSizeMB)).onChange(async (v) => {
          s.maxFileSizeMB = Math.max(0, parseInt(v, 10) || 0);
          await this.plugin.saveAll();
        })
      );

    new Setting(containerEl)
      .setName("Transfer chunk size (MiB)")
      .setDesc("Android downloads and uploads. Larger blocks reduce requests but use more memory. Applies to the next file transfer; smaller files use a single block.")
      .addDropdown((dropdown) => {
        for (const size of TRANSFER_CHUNK_OPTIONS_MIB) dropdown.addOption(String(size), String(size));
        dropdown.setValue(String(normalizeTransferChunkSizeMiB(s.transferChunkSizeMiB))).onChange(async (value) => {
          s.transferChunkSizeMiB = normalizeTransferChunkSizeMiB(Number(value));
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Files at once")
      .setDesc("How many files sync at the same time. More is faster on big vaults; 1 syncs one file at a time. Auto is 4 on desktop and 2 on iPhone and iPad. Android always syncs one at a time.")
      .addDropdown((dropdown) => {
        dropdown.addOption("0", "Auto");
        for (let n = 1; n <= MAX_FILES_AT_ONCE; n++) dropdown.addOption(String(n), String(n));
        const current = Math.floor(Number(s.filesAtOnce ?? 0));
        dropdown.setValue(String(current >= 1 && current <= MAX_FILES_AT_ONCE ? current : 0)).onChange(async (value) => {
          s.filesAtOnce = Math.max(0, Math.min(MAX_FILES_AT_ONCE, Math.floor(Number(value)) || 0));
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Exclude")
      .setDesc("Folder names (node_modules/, any depth), /Top/level/ paths, *.ext patterns, or file names. Excluded folders aren't scanned in Drive.")
      .addTextArea((t) => {
        t.inputEl.rows = 6;
        t.setValue(s.excludes).onChange(async (v) => {
          s.excludes = v;
          await this.plugin.saveAll();
        });
      });

    new Setting(containerEl)
      .setName("Reset sync state")
      .setDesc("Forgets what was synced. Next sync compares every file by content; nothing is deleted.")
      .addButton((b) =>
        b.setButtonText("Reset").onClick(async () => {
          this.plugin.state = {};
          this.plugin.pairStates = {};
          this.plugin.configState = {};
          await this.plugin.saveAll();
          new Notice("Sync state reset.");
        })
      );

    this.settingsSyncSection(containerEl);

    new Setting(containerEl).setName("Support").setHeading();

    new Setting(containerEl)
      .setName("Support GSync")
      .setDesc("GSync is free and open source. If it saves you a subscription, you can chip in to support development.")
      .addButton((b) =>
        b.setButtonText("Donate via PayPal").onClick(() => {
          window.open(DONATE_URL);
        })
      );
  }

  /** Description for a folder row, including this device's access from the last sync. */
  private folderDesc(text: string, pairId: string, remote: string): DocumentFragment {
    const frag = createFragment();
    if (text) frag.appendText(text);
    const access = this.plugin.access.get(pairId);
    const notes: string[] = [];
    if (access && !access.canEdit) notes.push("View only: Drive changes download here; edits on this device stay local.");
    const needsTeams = isSharedDrivePath(remote) && !this.plugin.isTeams();
    if (needsTeams) notes.push(TEAMS_NEEDED);
    for (const n of notes) {
      if (frag.childNodes.length) frag.createEl("br");
      frag.appendText(n);
    }
    if (needsTeams) appendTeamsLink(frag, this.plugin.teamsOffer());
    return frag;
  }

  /** The GSync Teams add-on adds a "manage access" button to each folder. */
  private addAccessButton(setting: Setting, remote: string) {
    const teams = this.plugin.teams;
    if (!teams || !remote) return;
    setting.addExtraButton((b) =>
      b.setIcon("users").setTooltip("Manage who can access this Drive folder (GSync Teams)").onClick(() => teams.manageAccess(remote))
    );
  }

  private settingsSyncSection(containerEl: HTMLElement) {
    const c = this.plugin.settings.configSync;
    new Setting(containerEl).setName("Plugins and preferences").setHeading();
    new Setting(containerEl)
      .setName("Sync settings and plugins")
      .setDesc(
        "Syncs the vault's config folder through the whole-vault Drive folder. Choose below which " +
          "settings, appearance and plugin data are included. The first time you turn this on, this device " +
          "takes the settings already in Drive. GSync's own settings and each device's window layout are " +
          "never synced. Restart Obsidian after changes arrive."
      )
      .addToggle((t) =>
        t.setValue(c.enabled).onChange(async (v) => {
          c.enabled = v;
          await this.plugin.saveAll();
          this.refresh();
        })
      );
    if (!c.enabled) return;
    const toggle = (key: "core" | "appearance" | "pluginList" | "plugins", name: string, desc: string) =>
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addToggle((t) =>
          t.setValue(c[key]).onChange(async (v) => {
            c[key] = v;
            await this.plugin.saveAll();
          })
        );
    toggle("core", "Core settings and hotkeys", "Editor, files and links, hotkeys, core plugins and their options.");
    toggle("appearance", "Appearance", "Theme choice, installed themes and CSS snippets.");
    toggle("pluginList", "Enabled plugins list", "Which community plugins are turned on (community-plugins.json). Separate from the plugin files below, so a plugin can be shared but turned on only on some devices.");
    toggle("plugins", "Installed plugins", "The plugin folders themselves: each plugin's files and its settings. Off: no plugin folders sync.");
    new Setting(containerEl)
      .setName("Only sync these plugins")
      .setDesc("Optional. One plugin folder name per line. When this has names, installed plugins syncs only these folders; leave it empty to sync every plugin.")
      .addTextArea((t) => {
        t.inputEl.rows = 4;
        t.setPlaceholder("One plugin folder name per line").setValue(c.onlyPlugins).onChange(async (v) => {
          c.onlyPlugins = v;
          await this.plugin.saveAll();
        });
      });
    new Setting(containerEl)
      .setName("Keep these plugins separate")
      .setDesc("One plugin folder name per line (as in the config folder's plugins/ folder). These plugins, and whether they're turned on, stay separate on each device.")
      .addTextArea((t) => {
        t.inputEl.rows = 4;
        t.setPlaceholder("One per line, e.g. obsidian-git").setValue(c.excludedPlugins).onChange(async (v) => {
          c.excludedPlugins = v;
          await this.plugin.saveAll();
        });
      });
  }
}
