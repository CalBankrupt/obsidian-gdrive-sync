# 隐私政策 / Privacy Policy

**适用范围 / Scope**：本隐私政策适用于 **GDrive 双向同步 (GSync CN)** Obsidian 插件及其配套命令行工具（`gdrive-sync-cli.cjs`），以及用户使用本项目源代码为个人或自有账号创建的 Google OAuth 2.0 客户端。

*Last updated: 2026-12-29*

---

## 中文说明

### 1. 本项目访问哪些数据
在你明确授权后，本插件通过 Google 官方 **Google Drive API** 访问你指定的云端硬盘同步目录，用于列出、读取、创建、修改或将同步文件移入回收站，以保持本地 Obsidian 仓库与你的 Google Drive 文件夹双向一致。

### 2. 数据去向与存储方式
- **点对点直连**：所有文件仅在你的本地设备与你的 Google Drive 账号之间直接传输，不经过任何第三方中转服务器。
- **凭据仅保存在本机**：你的 Google OAuth Client ID、Client Secret 与 Refresh Token 仅保存在本地 `.obsidian/plugins/gsync/data.json`（或你自行设置的本机环境变量）中，不会上传到云端，也不会被配置同步功能复制到其他设备。
- **零追踪、零收集**：本项目无后台服务器、无广告、无分析统计、无遥测数据收集，不会出售、出租或向任何第三方共享你的个人数据。

### 3. 撤销授权
你可以随时在 Obsidian 插件设置中点击「退出登录」、卸载插件，或前往 Google 账号权限管理页面撤销授权：
https://myaccount.google.com/permissions

### 4. Google API 服务用户数据政策合规声明
本项目对从 Google API 获取信息的使用及传输完全遵守 [Google API Services User Data Policy（Google API 服务用户数据政策）](https://developers.google.com/terms/api-services-user-data-policy)，包括其中的「受限使用（Limited Use）」要求。

### 5. 联系方式与开源协议
- 问题反馈：[GitHub Issues](https://github.com/CalBankrupt/obsidian-gdrive-sync/issues)
- 本项目基于 [dg0988/ObsidianGSync](https://github.com/dg0988/ObsidianGSync)（MIT License）增强修改，保留原 MIT 版权与许可声明。

---

## English

### 1. What Data Is Accessed
With your explicit authorization, **GDrive Bidirectional Sync (GSync CN)** uses the official **Google Drive API** to list, read, create, upload, update, and move files to trash strictly within the Google Drive folder you configure for synchronization with your Obsidian vault.

### 2. Where Your Data Goes
- **Direct connection only**: Files travel directly between your device and your Google Drive account. There is no developer-operated server or relay.
- **Local credential storage**: Your Google OAuth Client ID, Client Secret, and Refresh Token are stored solely on your local device (`.obsidian/plugins/gsync/data.json` or local environment variables). They are never synced or transmitted to third parties.
- **No tracking or collection**: This project runs no backend server and collects no analytics, telemetry, ads, or personal data. Nothing is sold or shared.

### 3. Revoking Access
You can revoke access at any time by signing out inside plugin settings, uninstalling the plugin, or removing the app at:
https://myaccount.google.com/permissions

### 4. Google API Services User Data Policy
This application's use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

### 5. Contact & License
- Issues: [github.com/CalBankrupt/obsidian-gdrive-sync/issues](https://github.com/CalBankrupt/obsidian-gdrive-sync/issues)
- Forked from [dg0988/ObsidianGSync](https://github.com/dg0988/ObsidianGSync) under the MIT License.
