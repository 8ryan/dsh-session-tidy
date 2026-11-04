# dsh-session-tidy

[![ci](https://github.com/8ryan/dsh-session-tidy/actions/workflows/ci.yml/badge.svg)](https://github.com/8ryan/dsh-session-tidy/actions/workflows/ci.yml)

在设置页加一个「会话整理」菜单项（另有工作区标题旁的 `整理` 按钮）：进入后按会话把「临时文件 / 输出文件」整理进
`<工作区>/<会话名>-<8位会话ID>/`，覆盖所有工作区的会话，进行中的会话自动跳过。

## 它做了什么

| 行为 | 说明 |
| --- | --- |
| 归属判定 | 认两类来源：① 会话日志里**写文件类工具调用**（`write` / `edit` / `present` / `word_*` / `excel_*` / `ppt_*` / `univer_*` 等）记录过的路径；② **shell 命令的产物**——从 `bash` 的命令文本里解析重定向（`>` / `>>` / `2>`）、`tee` / `touch` / `mkdir` / `cp` / `mv` / `install` / `rsync` 的目标，并跟随 `cd`、展开 `{a,b}`；`mkdir` 出来的目录会递归认领**会话开始之后**被写过的文件（避免把目录里原有的旧文件卷进来）。读取类工具不算，归属不明的文件不动，`__pycache__` / `*.pyc` / `.DS_Store` 等构建缓存与系统垃圾不算产出（会随目录一起清掉）。 |
| 整理范围 | 该路径必须位于当前工作区目录内、是真实文件；`node_modules`、`.git` 等目录跳过。`pip install --target <目录>` 安装出的依赖目录也会被认作会话产出并归档，不会在根部留下一个只有 `.pylib` 的空壳文件夹。 |
| 文件夹名 | `<会话名>-<8位会话ID>`，会话名取该会话最后一个 `session/title` 事件（人工改名或自动标题都以最新为准），非法字符替换为 `_`。 |
| 进行中/打开中的会话 | `agents.get(id).status === 'running'` 或宿主仍在内存里加载着（`sessions.get(id) !== undefined`，即某个标签页开着）的会话，**不改名、不改写日志**，只把对账结果排进 `pendingRewrites`，等会话关闭后的下一次整理再做。已打开的 UI 持有旧路径快照，改名后点产物卡片会 404。 |
| 子会话（subagent） | 子任务写出的文件归到**父会话**的归档夹：扫描父会话时一并读取 `parentSession` 指向它的子会话日志（子会话 cwd 必须在工作区内），文件移动、`links` 记账和日志改写都按实际写入的会话处理；父会话或任一子会话进行中时同样推迟（子会话没有独立标签页）。子会话不单独建归档夹。 |
| 重复归档夹 | 同一个会话如果因为历史版本 / 手工改名留下多个归档夹（分隔符是 `-`、`_` 或空格，或者改名前后各一份），整理时会**全部识别出来并合并成一个**；同名文件另起名字，不覆盖。 |
| 外部放回 | 归档之后，如果有脚本 / 自动化任务把文件**放回原位置**（例如修复 launchd 任务时 `mv` 回来一份），下次整理会把这些「复原」的文件重新归档，工作区里不会再多出一个同名文件夹。 |
| 同名项目目录补收 | 如果归档夹里已经有某个项目目录，工作区根部却还留着一份同名目录（典型是输入材料 / 辅助脚本只被会话读取、从未被写文件工具记录），整理时会把根部这份里尚未进入归档夹的文件补收进去，再清掉空壳目录；归档夹里已有的同名文件不覆盖，已被其它会话认领的文件也不动。 |
| 空目录清理 | 会话只执行了 `mkdir`、没有写出任何文件时不会生成归档夹；这些空目录（包括只剩 `.DS_Store` 的）会被直接清掉，不在工作区根部留下无主文件夹。 |
| 改名目录归档 | 会话用 `mv` 把整个目录改名后，日志里留下的是旧目录名；整理时会按改名后的目录（`mv` 目标）重新收集文件，不会因为旧路径不存在就漏掉整个目录。`mv` 只是把文件移进一个已有目录时，只收被移动的那个文件；`cp` / `install` 同样只收被复制的那个条目，不会把目录里原有的文件一起吸走。 |
| 关联保持 | 文件**真实移动**进归档夹，工作区里**不留任何符号链接**（文件夹干净）。会话日志里记录的旧绝对路径会被改写成归档位置（会话底层改链），所以会话里点开文件仍然正确；改写前日志自动备份到 `$DSH_HOME/.tidy-backup/`。旧版本留下的符号链接会在下次整理时自动清掉并改写日志。**旧版本只搬文件、没记 links 的会话**会在下一次整理时做一次「已归档引用对账」：从日志里找出旧位置已消失、归档夹里却有同名文件的路径，补写 links 并改写日志（每个会话只做一次，记 `refRepairVersion`）。文件移走后留下的空目录（包括只剩 `.DS_Store` 的）会一并收掉，工作区里只保留会话归档夹。 |
| 目录引用 | 整个子目录都被搬进归档夹后，会话日志里对旧目录的引用也会跟着改写到归档位置，旧路径不会变成死链。 |
| 改名跟随 | 会话改名时（`session/title` 事件，防抖 600ms）自动把归档夹改成新名字并同步改写日志里的路径；会话仍在运行或仍被标签页打开时只记下新标题，等关闭后的下一次整理再改名、再改写日志；点「立即整理」也会整体校正一次。 |
| 跨工作区跟随 | 会话被 **workspace mover** 移到别的工作区后，下次打开面板（或点「立即整理」）时：归档夹整体搬到新工作区的根目录、文件夹名对齐最新会话名、工作区里不残留任何链接，一次做完。迁移按「清单里的会话 ↔ 工作区注册表里的会话归属」判定，不猜目录。搬迁后日志里的旧路径同样改写为新工作区位置。 |
| 工作区安全改名 | 设置页「工作区改名」：选择工作区、输入新文件夹名（可选新父目录），预检后自动把目录改名/移动，并同步更新工作区注册表、会话档案的 `cwd`、所有会话日志里的旧绝对路径、整理清单与投影缓存。改名期间工作区内的会话必须全部关闭/未驻留；跨磁盘卷、目标已存在会拒绝。失败会尽量回滚目录并保留 `$DSH_HOME/workspace-rename-backup/` 备份。 |
| 一次点开即完成 | 打开面板会自动执行一遍整理（含整理、改名、跨工作区搬迁、日志路径改写），不需要再点第二次；「预览」只看不改，「立即整理」可手动重跑。 |
| 幂等 | 重复点击不会重复移动、不会重复搬迁；目标重名自动加 `-2`；归档夹重名自动加序号，不覆盖别人的文件夹。 |
| 并入 workspace mover | 原 `dsh-workspace-mover` 2.4.2（MIT）整套并入本插件：跨工作区拖拽迁移会话、批量移动、工作区搬家向导、孤儿会话救援面板、5 个 agent 工具（`mover_doctor` / `mover_list_sessions` / `mover_move_session` / `mover_rename_workspace` / `mover_repair_sessions`），源码在 `vendor/mover/`，行为与原来一致。 |
| 工作区旁按钮 | 侧边栏「工作区」标题右侧的 `整理` 按钮：点一下即整理全部工作区，右下角浮窗用进度条实时显示处理状态；完成后若有已归档会话，浮窗给出「删除 N 个」/「跳过」选项，确认后继续显示清理进度，结束后浮窗自动关闭。 |
| 清理已归档 | 面板上「清理已归档」先列出所有已归档会话（标题 · 所属工作区 · 磁盘占用，含归档夹体积），确认后把该会话的日志目录（`$DSH_HOME/sessions/*/<会话ID>/`）、投影缓存、以及它在工作区里的归档夹 `<会话名>-<8位ID>/` 一起移动到 `$DSH_HOME/.tidy-trash/<时间戳>/`，同时把 ID 从归档集合与工作区记账里摘掉（否则会话会以「未归档」身份复活）、并清掉整理清单里对应记账。运行中的会话不会被处理；确认无误后手动删掉 `.tidy-trash` 里的目录即可释放空间。 |
| 免审批根目录 | 要整理的工作区**全部**位于 `~/AI` 内时，Agent 工具 `mode: "apply"` 直接执行、不弹审批（面板本来就不需要审批）；只要有一个工作区在 `~/AI` 之外，仍然走审批。判定看工作区注册表里的真实路径，`~/AI2`、`~/AI/../x` 这类越界路径不算。 |

## 安装

要求：DSH 为支持 `dsh.bundle.patch` + `dsh.client.inject` 的版本（即当前这一代 DSH NEXT）。插件不依赖额外的 npm 包（workspace mover 已 vendor 在 `vendor/mover/`）。

> 面向「另一台电脑」的分步图文说明（含一键安装命令）：**[docs/install.html](docs/install.html)**

**方式一：本地目录（开发/自用）**
```bash
tar -xzf dsh-session-tidy-<版本>.tar.gz -C ~/DSH-plugins   # 或直接 git clone
```
然后在 DSH 里：
```
plugin_manager { action: "install_bundle", target: "/Users/<你>/DSH-plugins/dsh-session-tidy" }
```
安装方式是 `link:`（软链到 profile），所以源目录不能删、不能移动。装完 `Cmd+R` 刷新页面。

**方式二：Git 仓库（推荐，多机同步与升级）**
```bash
git clone <仓库地址> ~/DSH-plugins/dsh-session-tidy
```
同样用 `install_bundle` 指向该目录；升级时 `git pull` 后在 DSH 里对插件 disable → enable 重载（宿主代码不做热更新），客户端改动再 `Cmd+R`。

**方式三：npm 私服**
```bash
npm publish --registry <你的私服>      # 在插件目录执行
plugin_manager { action: "install_bundle", target: "dsh-session-tidy@<版本>" }
```

**安装后验收**
- 设置页左侧出现「会话整理」；侧边栏「工作区」标题右侧出现 `整理` 按钮
- 工具列表出现 `workspace_session_tidy` 与 `mover_*`（`mover_doctor` 应返回 `fail: 0`）
- 若目标机还装着原 `dsh-workspace-mover`，建议禁用，避免设置页出现两个入口

**卸载**
```
plugin_manager { action: "remove_bundle", target: "dsh-session-tidy" }
```
本机的整理清单 `$DSH_HOME/session-output/`、日志备份 `$DSH_HOME/.tidy-backup/`、回收站 `$DSH_HOME/.tidy-trash/` 不会被自动清理。

## 使用

1. 打开「设置 → 会话整理」（设置页左侧菜单项），进入即自动整理一次。
2. 「预览」——只读，列出每个会话将整理哪些文件、哪些会话会被跨工作区搬迁。
3. 「立即整理」——手动重跑；结束后每个会话一行结果（已整理 / 已就绪 / 跳过 / 失败），点行可展开文件清单。
4. 「清理已归档」——列出已归档会话占用的空间，二次确认后一并删除（不可恢复）。

Agent 侧也可以直接调用工具：

```text
workspace_session_tidy { mode: "preview" }          # 预览
workspace_session_tidy { mode: "apply" }            # 整理（~/AI 下的工作区免审批，其它路径需审批）
workspace_session_tidy { mode: "preview", workspaceId: "<id>" }   # 只处理一个工作区
workspace_session_tidy { mode: "archived" }          # 列出已归档会话与占用
workspace_session_tidy { mode: "purge-archived", confirm: true }   # 删除已归档会话（不可恢复）
```

## 数据落在哪

整理清单（每条会话的标题、已整理文件、链接表）放在
`$DSH_HOME/session-output/<workspaceId>.json`，与工作区文件分开存放，删掉不会丢文件。

清理已归档会话时移动的是会话存档本体：会话日志目录与 `$DSH_HOME/storages/session_projcache/sessions/<会话ID>.json`，落在 `$DSH_HOME/.tidy-trash/<时间戳>/<会话ID>/`；工作区里已经整理好的归档夹不受影响。

## 边界

- 只整理「会话写出的文件」，不认识的临时文件宁可不动。
- 归档夹位于工作区根目录，名字结尾一定是 `-xxxxxxxx`（8 位十六进制），可与普通文件夹区分。
- 原路径如果已经被用户放回真实文件，会当作新文件重新整理，不会覆盖内容。
- 会话日志改写前会自动备份到 `$DSH_HOME/.tidy-backup/`，出问题可以直接拷回去。

## 开发

```bash
node --check lib/index.js && node --check client/client.js
node scripts/self-test.mjs      # 用假 ctx + 临时目录跑完整流程（归属、移动、链接、改名、跨工作区搬迁、幂等）
```

安装：

```bash
dsh plugin --profile web add /绝对路径/dsh-session-tidy
```

或在 GUI 的插件管理里安装该目录（bundle 安装）。

## 许可

MIT