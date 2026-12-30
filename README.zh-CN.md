# GDrive 双向同步 (GSync CN)

**面向跨平台 Obsidian 创作者与本地 LLM 自动化工作流的 Google Drive 直连双向同步插件及无界面 CLI 工具。**

本项目基于 MIT 开源项目 [dg0988/ObsidianGSync](https://github.com/dg0988/ObsidianGSync) 进行深度中文化与工程增强，专为 **Windows 10/11 + Linux 多端写作** 以及 **无图形界面 Linux 本地大模型（Local LLM）服务器自动同步写作技能（如 `.claude/skills/`）与稿件** 的场景打造。

- **100% 直连 Google 官方 API**：使用你自己的免费 Google Cloud OAuth 凭据，数据仅在你的设备与 Google Drive 之间传输，无任何第三方中转服务器、无订阅费、无遥测与商业广告。
- **同一套核心同步引擎，双形态运行**：既可作为 **Obsidian 桌面/移动端插件 (`main.js`)** 图形化使用，也可作为 **单文件零外部 npm 依赖的 Node.js 18+ 命令行工具 (`gdrive-sync-cli.cjs`)** 在无头 Linux 服务器上独立运行。

---

## 一、核心功能特性

| 特性 | 说明 |
|---|---|
| **全双工增量双向同步（v1.4 极速引擎）** | 本地与 Google Drive 任意一侧的新增、修改、删除均可精准同步至另一侧；通过 Google Drive `Changes API` 仅拉取增量变更（**即便云端存在历史重复文件/目录也持续生效**），配合 10 并发云端扫描、16 并发本地扫描与内存零等待快路径，上千文件大仓库日常增量同步仅需 **1~2 秒**。 |
| **⚡ 单篇笔记瞬时同步 & 🧹 安全重复清理** | 新增命令「⚡ 仅瞬时同步当前打开的笔记」（免全库扫描，约 **0.5 秒** 同步当前稿件）；内置「🧹 检查并清理云端重复副本」工具（Obsidian 弹窗与 CLI `dedupe` 子命令），先只读预览再按 MD5 精确将完全一致的冗余副本与空重复目录移入 30 天回收站。 |
| **隐藏技能目录同步（`.claude` / `.agents`）** | 默认支持同步仓库内以 `.` 开头的 AI 写作技能与工作流目录（如 `.claude/skills/SKILL.md`），方便在桌面端更新提示词/技能后由远端 Linux LLM 自动拉取加载；同时**严格自动隔离** `.obsidian`、`.git` 与 `.trash`，绝不污染版本库或泄露凭据。 |
| **先只读 `check` 再 `sync`（`git-sync-kit` 体验）** | 遵循「先只读预览差异，确认后再同步」的安全理念。`check` 模式 100% 零写入（哪怕首次同步云端目录尚未创建也绝不写盘），清晰输出 `latest` (✓) / `ahead` (↑) / `stale` (↓) / `diverged` (⇅) / `conflict` (⚡) / `error` (✗) 状态与逐文件清单。 |
| **双端冲突永不覆盖原稿** | 当两台设备同时修改同一篇稿件时，绝不粗暴覆盖任何一方：本机版本保留原文件名，云端版本自动保存为同目录下的 `<文件名> (conflict YYYY-MM-DD HHMM)<扩展名>` 副本并同步收敛。 |
| **软删除回收站 & 批量删除熔断** | 删除操作绝不物理硬销毁原稿：云端移入 Google Drive 回收站（保留 30 天），本地无论在 Obsidian 还是 CLI 下均安全移入 `<仓库>/.trash/`（重名自动附加时间戳）。单次待删文件超过阈值（默认 50）或将导致一侧变空时，自动熔断拦截全部删除。 |
| **`127.0.0.1` 桌面本地回环授权** | Win10/Win11 与 Linux 桌面端原生支持 `http://127.0.0.1:<随机端口>/callback` 本地回环 OAuth 2.0 登录（带 PKCE 保护），无需依赖任何外部 `github.io` 静态回调网页或系统 `obsidian://` 协议注册。 |
| **跨平台单文件无头 CLI** | `gdrive-sync-cli.cjs` 内置流式 SHA-256 哈希校验、Windows `\` 与 Linux `/` 路径自动 POSIX 归一化、`data.json` / `remote-cache.json` 临时文件原子落盘以及 `.sync.lock` 进程并发锁（异常崩溃自动清理陈旧锁）。 |

---

## 二、3 分钟创建个人免费 Google Cloud OAuth 桌面凭据（一次性）

你只需在自己的 Google 账号下创建一对免费的 OAuth 客户端凭据，所有设备（Windows、Linux 桌面、Linux LLM 服务器）均可共用同一对凭据：

1. **创建项目并启用 Google Drive API**
   - 使用你要同步云盘的 Google 账号登录 [Google Cloud Console](https://console.cloud.google.com/)，新建一个免费项目（例如命名为 `Obsidian-GDrive-Sync`）。
   - 进入左侧菜单 **APIs & Services（API 和服务）→ Library（库）**，搜索 **Google Drive API** 并点击 **Enable（启用）**。

2. **配置 OAuth 同意屏幕并发布为正式版（防止 7 天过期）**
   - 进入 **Google Auth Platform（或 OAuth consent screen / OAuth 同意屏幕）**：
     - 填写应用名称（如 `GSync Personal`）与你的联系邮箱；**不要上传应用 Logo**（上传 Logo 会触发人工审核要求）。
     - 受众类型（Audience）选择 **External（外部）**，并将你自己的 Gmail 地址添加为 **Test users（测试用户）**。
   - **关键一步**：在 **Audience（受众）** 页面点击 **Publish app（发布应用）→ Confirm（确认转为 In production 正式版）**。
     > **说明**：如果停留在 `Testing` 状态，Google 会每 7 天强制使 Refresh Token 过期；转为 `In production` 后刷新令牌**长期永久有效**。个人自用**不需要**点击「提交验证（Submit for verification）」，在首次登录网页上点击 **高级（Advanced）→ 继续前往（不安全）** 即可（这是你自己创建的私人客户端，完全安全）。

3. **创建 Desktop app（桌面应用）凭据**
   - 进入 **Credentials（凭据）→ Create Credentials（创建凭据）→ OAuth client ID（OAuth 客户端 ID）**。
   - **Application type（应用类型）** 选择 **Desktop app（桌面应用）**。
   - 点击创建，复制生成的 **Client ID（客户端 ID）** 和 **Client Secret（客户端密钥）** 妥善保存。
   > *注：如果你还需要在 Android / iPhone 手机端使用，可额外创建一个 `Web application` 类型的凭据并配置对应的 Redirect URI，在设置页将授权模式切为「Web 回调页模式」。桌面端与 Linux CLI 强烈推荐使用 `Desktop app` 模式。*

---

## 三、Windows 10/11 与 Linux Obsidian 插件安装与使用

### 1. 安装插件文件

将构建产物复制到你的 Obsidian 仓库插件目录 `<你的仓库>/.obsidian/plugins/gsync/` 下：

```text
<你的仓库>/
└── .obsidian/
    ├── community-plugins.json
    └── plugins/
        └── gsync/
            ├── main.js               # Obsidian 插件主程序
            ├── manifest.json         # 插件清单 (id: "gsync")
            ├── styles.css            # 同步面板与状态徽章样式
            └── gdrive-sync-cli.cjs   # 跨平台无头命令行同步工具（可选随库部署）
```

在 Obsidian 中打开 **Settings（设置）→ Community plugins（社区插件）**，刷新并启用 **GDrive 双向同步 (GSync CN)**（或在 `.obsidian/community-plugins.json` 数组中加入 `"gsync"` 后重启 Obsidian）。

### 2. 完成登录与目录绑定

1. 打开 **设置 → GDrive 双向同步 (GSync CN)**（默认即为简体中文界面）。
2. 确认 **OAuth 授权模式** 为 `桌面本地回环 127.0.0.1（推荐 Win / Linux，零外部依赖）`。
3. 粘贴刚才创建的 **OAuth Client ID** 与 **OAuth Client Secret**，点击 **「使用 Google 登录」**。
4. 在弹出的浏览器页面中授权你的 Google 账号，网页提示「Google Drive 授权已接收」后自动完成绑定。
5. 设置 **Google Drive 云端目录**（例如 `Obsidian/box`；若云端尚不存在，首次同步会自动创建；也支持直接粘贴文件夹分享链接或 `id:<文件夹ID>`）。
6. 确认 **「同步隐藏目录与写作技能（如 .claude / .agents）」** 处于开启状态。

### 3. 日常差异检查与双向同步

- **底部状态栏与耗时显示**：实时显示当前同步状态与 `⚡增量 / 全量` 耗时；点击可直接打开 **「Google Drive 双向同步与差异预览」** 窗口。
- **⚡ 单篇笔记瞬时同步**：正在码字时，可在命令面板搜索 **「仅瞬时同步当前打开的笔记」**（或在同步面板/设置页点击按钮），跳过全库扫描在约 **0.5 秒** 内只同步当前这篇笔记。
- **🧹 云端重复副本安全清理**：若历史上因多设备同步在云端积累了同名重复目录或完全相同的副本，可在设置页「维护与重置」或命令面板打开 **「检查并清理云端重复副本」**，先只读预览，确认后仅将 MD5 完全一致的冗余副本与空重复目录移入 Google Drive 30 天回收站。
- **两段式安全操作**：在设置中开启 **「左侧图标采用两段式点击（git-sync-kit 模式）」** 后，点击左侧同步图标会先只读扫描双端差异，清晰展示 `↑ 待上传`、`↓ 待下载`、`🗑 待回收`、`⚡ 双端冲突` 文件列表，确认无误后再点击 **「🔄 立即双向同步」**。
- **⚠️ 避免双重同步冲突**：若某台电脑的仓库目录已经放在「Google 云端硬盘桌面版（Google Drive for Desktop）」的自动镜像文件夹内，请勿在同一台电脑上同时对同一目录开启本插件自动同步，以免两个同步引擎争抢文件锁。

---

## 四、iPhone / iPad (iOS & iPadOS) 安装与同步指南

本插件原生兼容 **iOS / iPadOS Obsidian**（`isDesktopOnly: false`），针对 Apple WKWebView 做了全面适配：零静态 `require("http")` 依赖、自动切换移动端授权、4 MiB 移动端元数据重写上限防爆内存、自动 2 并发限流、切后台 `visibilitychange` / `pagehide` 紧急断点落盘以及窄屏触控排版。

### 1. 用 BRAT 一键安装（最推荐，免翻找隐藏 `.obsidian` 目录）

iOS 自带的「文件（Files）」App 默认隐藏 `.obsidian`，推荐直接使用社区插件 **BRAT** 安装与后续自动更新：

1. 在 iPhone / iPad 的 Obsidian 中打开 **设置 → 第三方插件（Community plugins）→ 浏览**，搜索安装并启用 **BRAT**（Obsidian42 - BRAT）。
2. 打开 **BRAT 设置 → Add Beta plugin（添加测试版插件）**。
3. 输入仓库地址：`CalBankrupt/obsidian-gdrive-sync`，点击 **Add Plugin**。
4. 回到 **第三方插件** 列表启用 **GDrive 双向同步 (GSync CN)**。

*(也可手动用 `a-Shell` 或 `Working Copy` 将 GitHub Release 中的 `main.js`、`manifest.json`、`styles.css` 放入 `<你的仓库>/.obsidian/plugins/gsync/`。)*

### 2. 完成登录（两种方案任选）

#### 方案 A：10 秒跨设备凭据 JSON 一键导入（最省事，无需新建 Web 凭据！）
1. 在已登录的 Windows / Linux / macOS 电脑 Obsidian 设置页点击 **「复制跨设备凭据 JSON」**（包含 `clientId`、`clientSecret`、`refreshToken` 与 `remoteFolder`）。
2. 通过隔空投送（AirDrop）/ iCloud 通用剪贴板 / 微信文件传输助手发送到 iPhone / iPad（用完即删聊天记录，切勿泄露）。
3. 在 iPhone / iPad 的 Obsidian 插件设置页找到 **「一键导入跨设备凭据 JSON」**，粘贴进去并点击 **「导入凭据」**，即可直接点击同步！
   > *说明：Google OAuth 的刷新令牌换取接口是标准 HTTPS POST，手机端复用桌面端签发的刷新令牌与同一对凭据完全合法有效，不需要额外创建 Web 应用凭据。*

#### 方案 B：在 iPhone / iPad 上通过 Safari 独立登录
1. 在本仓库 GitHub 页面打开 **Settings → Pages**，将 Source 设为 **Deploy from a branch** → 分支 `main`、目录 `/docs`，开启你自己的静态回调页：
   `https://calbankrupt.github.io/obsidian-gdrive-sync/callback.html`
2. 在**同一个** Google Cloud 项目中新建一个类型为 **Web application（Web 应用）** 的 OAuth 客户端，将上述 URL 加入 **Authorized redirect URIs（已获授权的重定向 URI）**。
3. 在 iPhone / iPad 插件设置中粘贴这个 Web 客户端的 `Client ID` 与 `Client Secret`，确认「Web 登录回调页地址」一致，点击 **「使用 Google 登录」**，授权后自动跳回 Obsidian。

### 3. iOS 大型仓库稳定运行建议

- 在插件设置顶部点击 **「📱 套用移动端推荐参数」**（将单文件上限设为 `15 MB`、并发设为 `2`、启用增量 Changes API）。
- 如果桌面仓库包含上千个历史备份文件（如 `backup/`、`_dual_flash_v4u1_runtime/`），可在 iOS 端单独把这些目录加入「排除规则」，既省手机空间又能秒级同步正文与设定。
- **首次全量同步期间请保持 Obsidian 在前台且屏幕常亮**（iOS 切后台数秒后会冻结所有 App 网络连接；如意外中断，后台断点保存会自动记住已完成进度，下次点同步自动续传）。

---

## 五、Linux 本地 LLM 服务器无头 CLI (`gdrive-sync-cli.cjs`) 指南

`gdrive-sync-cli.cjs` 专为无图形界面（Headless）的 Linux 服务器、WSL2 或自动化批处理设计。只要机器安装了 **Node.js 18 或更高版本**，无需执行 `npm install`，单文件即可直接运行。

### 1. 免浏览器配置无头 Linux 服务器凭据

在没有浏览器的 Linux 服务器上，无需折腾 SSH 端口转发登录，直接复用你在 Windows / Linux 桌面端已登录的刷新令牌即可：

**方式 A：写入仓库 `.obsidian/plugins/gsync/data.json`（推荐）**

1. 在已登录的桌面端 Obsidian 插件设置页点击 **「复制 Refresh Token」**。
2. 在 Linux 服务器的仓库目录下创建 `.obsidian/plugins/gsync/data.json`，并收紧文件权限（`chmod 600`）：

```bash
mkdir -p /data/box/.obsidian/plugins/gsync
cat > /data/box/.obsidian/plugins/gsync/data.json << 'EOF'
{
  "settings": {
    "clientId": "你的客户端ID.apps.googleusercontent.com",
    "clientSecret": "GOCSPX-你的客户端密钥",
    "refreshToken": "1//0g你的刷新令牌",
    "remoteFolder": "Obsidian/box",
    "syncDotFolders": true,
    "propagateDeletes": true,
    "maxDeletesPerSync": 50,
    "driveDeleteWaitMinutes": 5
  },
  "state": {}
}
EOF
chmod 600 /data/box/.obsidian/plugins/gsync/data.json
```

**方式 B：通过环境变量注入凭据（适合容器 / CI 密钥管理）**

若不想在磁盘 `data.json` 中预先写入密钥，可直接导出环境变量：

```bash
export GSYNC_CLIENT_ID="你的客户端ID.apps.googleusercontent.com"
export GSYNC_CLIENT_SECRET="GOCSPX-你的客户端密钥"
export GSYNC_REFRESH_TOKEN="1//0g你的刷新令牌"
export GSYNC_REMOTE_FOLDER="Obsidian/box"
```

*(如果是在带有桌面浏览器的终端中首次配置，也可以直接运行 `node gdrive-sync-cli.cjs auth --vault /data/box --client-id <ID> --client-secret <SECRET>` 完成本地回环登录。)*

### 2. CLI 命令与参数速查

```bash
# 查看中文帮助与版本号
node gdrive-sync-cli.cjs --help
node gdrive-sync-cli.cjs --version

# 1. 只读差异检查（100% 零写入，不创建云端目录、不改动任何本地或云端文件）
node gdrive-sync-cli.cjs check --vault /data/box
node gdrive-sync-cli.cjs check --vault /data/box --json
node gdrive-sync-cli.cjs check --vault /data/box --full   # 忽略本地缓存，强制全量扫描云端树

# 2. 执行完整双向同步（含普通稿件 + .claude/skills/ 隐藏技能，自动加 .sync.lock 进程锁）
node gdrive-sync-cli.cjs sync --vault /data/box
node gdrive-sync-cli.cjs sync --vault /data/box --json
node gdrive-sync-cli.cjs sync --vault /data/box --full
node gdrive-sync-cli.cjs sync --vault /data/box --allow-deletions  # 单次放行超限批量删除
```

> **自动仓库定位**：如果在仓库根目录或其任意子目录（如 `/data/box/小说正文/`）下执行命令，可省略 `--vault` 参数，CLI 会自动向上查找包含 `.obsidian/plugins/gsync/data.json` 的仓库根目录（未找到时默认取当前工作目录 `process.cwd()`）。

#### `check` 状态枚举（对齐 `git-sync-kit` 规范）

| `state` | 徽章 | 含义 | 数据流向 |
|---|---|---|---|
| `latest` | `✓` | 本地与 Google Drive 完全一致，无需同步 | 无 |
| `ahead` | `↑` | 本地有新增、修改或删除待推送到云端 | 本地 → 云端 |
| `stale` | `↓` | Google Drive 有新稿件或更新的写作技能待拉取 | 云端 → 本地 |
| `diverged` | `⇅` | 本地与云端各有不同文件的改动，需双向合并 | 本地 ↔ 云端 |
| `conflict` | `⚡` | 同名文件双端同时修改，或触发批量删除熔断保护 | `sync` 将自动保留双份原稿 |
| `error` | `✗` | 凭据缺失、令牌失效或网络连接异常（进程退出码 `1`） | 检查失败 |

### 3. 实战示例 A：本地 LLM 写作工作流批处理脚本

以下脚本展示在部署了本地大模型的 Linux 机器上：**先同步拉取作者在 Windows 端最新修订的 `.claude/skills/` 写作技能与设定 → 运行本地 LLM 任务产出初稿 → 自动推回 Google Drive**：

```bash
#!/usr/bin/env bash
set -euo pipefail

VAULT_DIR="/data/box"
CLI="$VAULT_DIR/.obsidian/plugins/gsync/gdrive-sync-cli.cjs"

echo "=== [1/3] 只读检查 Google Drive 远端变更 ==="
STATE=$(node "$CLI" check --vault "$VAULT_DIR" --json | node -e '
  let s = "";
  process.stdin.on("data", d => s += d);
  process.stdin.on("end", () => {
    const r = JSON.parse(s);
    if (!r.ok) { console.error(r.message); process.exit(1); }
    console.log(r.state);
  });
')
echo "当前仓库状态: $STATE"

if [ "$STATE" != "latest" ]; then
  echo "=== [2/3] 拉取最新设定、正文与 .claude/skills 写作技能 ==="
  node "$CLI" sync --vault "$VAULT_DIR" --quiet
fi

echo "=== [3/3] 执行本地 LLM 辅助审校/初稿生成并回传云端 ==="
# 在此调用你的本地 LLM 推理/Agent 脚本（可直接读取 $VAULT_DIR/.claude/skills/ 与 $VAULT_DIR/设定/）
# python3 /opt/llm-writer/run_pipeline.py --vault "$VAULT_DIR"

# 任务完成后将新产出的初稿或审校报告双向同步回 Google Drive
node "$CLI" sync --vault "$VAULT_DIR"
```

### 4. 实战示例 B：Linux `crontab` / `systemd` 定时后台同步

CLI 内置了基于 PID 存活检测的 `.sync.lock` 排他锁机制：如果上一轮大文件传输尚未结束，下一轮定时触发会自动跳过并退出；若进程因断电意外崩溃，下次启动会自动识别已消亡的 PID 并清理陈旧锁。

**使用 `crontab -e` 每 5 分钟自动双向同步一次：**

```cron
*/5 * * * * /usr/bin/node /data/box/.obsidian/plugins/gsync/gdrive-sync-cli.cjs sync --vault /data/box --quiet >> /var/log/gsync-box.log 2>&1
```

**或使用 `systemd --user` 定时服务：**

`~/.config/systemd/user/gsync-box.service`:
```ini
[Unit]
Description=Obsidian Box Vault Google Drive Bidirectional Sync
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=/data/box
ExecStart=/usr/bin/node /data/box/.obsidian/plugins/gsync/gdrive-sync-cli.cjs sync --vault /data/box
```

`~/.config/systemd/user/gsync-box.timer`:
```ini
[Unit]
Description=Run GSync every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
Persistent=true

[Install]
WantedBy=timers.target
```

启用定时器：
```bash
systemctl --user daemon-reload
systemctl --user enable --now gsync-box.timer
```

---

## 六、源码构建、测试与开源部署说明

### 1. 环境要求与构建命令

- 开发构建环境：**Node.js 18+**、npm
- 运行时依赖：`main.js` 依赖 Obsidian 1.12.3+；`gdrive-sync-cli.cjs` 为单文件全内联打包（已内联 `@noble/hashes` 纯 JS SHA-256/MD5 实现），在任何 Win10/11、Linux、macOS 的 Node 18+ 下**零外部依赖**直接运行。

```bash
# 安装开发依赖
npm install

# 静态类型检查 + 构建双产物 (同时产出 main.js 与 gdrive-sync-cli.cjs)
npm run build

# 运行 ESLint 静态检查
npm run lint

# 运行全套单元测试与 CLI 真实文件系统集成测试
npm test
```

### 2. 部署产物清单

执行 `npm run build` 后，工程根目录会产出并就绪以下核心文件供发布或部署至 `<vault>/.obsidian/plugins/gsync/`：

| 文件 | 用途 |
|---|---|
| `main.js` | Obsidian 插件打包产物（兼容桌面端与移动端） |
| `manifest.json` | Obsidian 插件元信息（`id: "gsync"`，保留配置同步自身隔离保护） |
| `styles.css` | 差异检查弹窗、状态徽章与设置向导框样式 |
| `gdrive-sync-cli.cjs` | 跨平台单文件无头 Node CLI（带 `#!/usr/bin/env node` 可执行头） |

### 3. 安全与隐私设计说明

- **严格域名白名单**：`DriveClient` 底层强制校验所有携带访问令牌的请求仅允许发往 `https://www.googleapis.com/drive/v3/` 与 `https://*.googleapis.com/upload/`。（仅在本地自动化测试显式设置 `GSYNC_MOCK_ORIGIN=http://127.0.0.1:<port>` 时，允许回环重定向至本机 `127.0.0.1` / `localhost` 模拟测试服务，绝不允许指向任何非回环外部主机。）
- **凭据本机隔离**：即使开启了 `.obsidian` 配置与插件同步，`gsync` 自身的 `data.json`（含 OAuth 密钥与刷新令牌）、`remote-cache.json`、`.sync.lock` 以及各设备的窗口布局 `workspace.json` 均被硬编码排除，永远不会上传到云端或覆盖其他设备。
- **严禁提交 `data.json`**：若你的 Obsidian 仓库同时使用 Git 管理，请务必将 `.obsidian/plugins/gsync/data.json`、`remote-cache.json`、`.sync.lock` 加入 `.gitignore`，切勿将 `refreshToken` 提交至公开代码仓库。

---

## 七、开源致谢与许可证 (MIT License)

本项目基于 **MIT License** 开源发布：

- 上游原项目：[dg0988/ObsidianGSync](https://github.com/dg0988/ObsidianGSync) — Copyright (c) 2026 dg0988
- 本地化与跨平台工程增强（简体中文界面、`127.0.0.1` 桌面回环授权、`git-sync-kit` 风格只读 `check` 差异预览、`.claude` 等隐藏技能目录同步、跨平台单文件无头 CLI `gdrive-sync-cli.cjs`）同样遵循 [MIT License](LICENSE) 自由开源。

你可以自由地使用、修改、私有部署或二次分发本软件，只需在分发副本中保留 [`LICENSE`](LICENSE) 文件中的版权与许可声明。
