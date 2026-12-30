# dsh-session-tidy

DeepSeek Harness 插件：把会话（含 subagent）写出的文件整理进 `<工作区>/<会话名>-<会话ID前8位>/`，并内置 workspace mover：跨工作区迁移会话、工作区改名、会话修复与备份管理。

## 安装

要求：DeepSeek Harness 0.4.x（已在 0.4.0-rc.2 desktop profile 验证）；Node.js ≥ 22.15（安装脚本复用 DSH 自带运行时，无需另装）。

```bash
git clone https://github.com/8ryan/dsh-session-tidy.git ~/DSH-plugins/dsh-session-tidy
bash ~/DSH-plugins/dsh-session-tidy/install.sh
```

安装后重启 DSH。也可在 DSH 的插件管理中安装目录 `~/DSH-plugins/dsh-session-tidy`。

升级：`git pull` 后在插件管理里对 `dsh-session-tidy` 停用再启用；客户端改动再刷新页面。

## 使用

设置 → **会话与工作区**：

- **会话整理**：预览 / 立即整理各会话产物；清理已归档会话。
- **会话修复**：找回未挂载会话，修复标题缓存。
- **工作区改名**：安全改名或移动工作区，并同步更新引用。

侧栏「工作区」标题右侧的 `整理` 可一键整理全部工作区。预览只读；正式整理会真实移动文件，移动前自动备份日志到 `$DSH_HOME/.tidy-backup/`。

整理会把每个会话的事件摘要缓存到 `$DSH_HOME/cache/session-tidy/summaries.json`（按会话修订号复用，只重读有变化的会话），同一宿主进程内再次整理会直接复用内存缓存。会话在别的工作区写出的遗留文件也会按写入记录归到真正写入它的会话。

Agent 工具：`workspace_session_tidy`（`preview` / `apply` / `archived` / `purge-archived` / `repair`）及 `mover_*` 系列。

## 开发

```bash
node --check lib/index.js && node --check client/client.js
node scripts/self-test.mjs
```

## 许可

[MIT](LICENSE)。`vendor/mover/` 源自 `dsh-workspace-mover`（MIT），保留其原许可声明（见 `vendor/mover/LICENSE`）。
