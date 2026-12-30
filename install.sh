#!/usr/bin/env bash
# dsh-session-tidy 安装脚本
#   用法：bash install.sh [--dry-run] [--clone-only]
#   可覆盖的环境变量：TIDY_REPO_URL、TIDY_DIR、DSH_HOME、TIDY_PROFILE_DIR
set -euo pipefail

REPO_URL="${TIDY_REPO_URL:-https://github.com/8ryan/dsh-session-tidy.git}"
DEST="${TIDY_DIR:-${HOME}/DSH-plugins/dsh-session-tidy}"
DSH_HOME_DIR="${DSH_HOME:-${HOME}/.dsh}"
BUNDLE="dsh-session-tidy"
DRY_RUN=0
CLONE_ONLY=0

# DSH 0.4 桌面版的运行 profile 是 desktop（旧的 web profile 仍兼容）。
if [ -n "${TIDY_PROFILE_DIR:-}" ]; then
  PROFILE_DIR="${TIDY_PROFILE_DIR}"
elif [ -d "${DSH_HOME_DIR}/profiles/desktop" ]; then
  PROFILE_DIR="${DSH_HOME_DIR}/profiles/desktop"
elif [ -d "${DSH_HOME_DIR}/profiles/web" ]; then
  PROFILE_DIR="${DSH_HOME_DIR}/profiles/web"
else
  PROFILE_DIR="${DSH_HOME_DIR}/profiles/desktop"
fi

for arg in "$@"; do
  case "${arg}" in
    --dry-run) DRY_RUN=1 ;;
    --clone-only) CLONE_ONLY=1 ;;
    -h|--help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *) echo "未知参数：${arg}（支持 --dry-run / --clone-only）" >&2; exit 2 ;;
  esac
done

say()  { printf "\033[1;36m▸\033[0m %s\n" "$*"; }
ok()   { printf "\033[1;32m✔\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m!\033[0m %s\n" "$*"; }
die()  { printf "\033[1;31m✖\033[0m %s\n" "$*" >&2; exit 1; }

printf "\033[1mDSH 会话产物整理插件 · 安装器\033[0m\n\n"

# ---------- 1. 前置检查 ----------
say "检查运行环境"
command -v git >/dev/null 2>&1 || die "缺少 git，请先安装 Command Line Tools：xcode-select --install"
[ -d "${PROFILE_DIR}" ] || die "没找到 DSH profile：${PROFILE_DIR}
  → 先安装并至少启动一次 DeepSeek Harness（DSH），然后重新运行本脚本；也可用 TIDY_PROFILE_DIR 指定 profile 目录。"
command -v python3 >/dev/null 2>&1 || die "缺少 python3（macOS 自带，若被删可用 brew install python）"
ok "git / python3 / DSH profile 就绪（${PROFILE_DIR}）"

# ---------- 2. 拉取代码 ----------
mkdir -p "$(dirname "${DEST}")"
if [ -d "${DEST}/.git" ]; then
  say "检测到已有克隆，尝试更新：${DEST}"
  if [ "${DRY_RUN}" = "1" ]; then
    ok "[dry-run] git -C \"${DEST}\" pull --ff-only"
  else
    git -C "${DEST}" pull --ff-only >/dev/null 2>&1 || warn "更新失败（可能有本地改动），继续使用现有代码"
    ok "代码已更新"
  fi
else
  say "克隆仓库到 ${DEST}"
  if [ "${DRY_RUN}" = "1" ]; then
    ok "[dry-run] git clone --depth 1 ${REPO_URL} ${DEST}"
  else
    git clone --depth 1 "${REPO_URL}" "${DEST}" \
      || die "克隆失败。请检查网络能否访问 github.com；限流或私有 fork 可先 gh auth login 再重试。
  → gh auth login   （或用带 Personal Access Token 的 https 地址重试）"
    ok "代码就绪"
  fi
fi

if [ "${CLONE_ONLY}" = "1" ]; then
  ok "仅克隆模式完成：${DEST}"
  exit 0
fi

# ---------- 3. 写入 profile ----------
say "写入 DSH profile：${PROFILE_DIR}/package.json"
if [ "${DRY_RUN}" = "1" ]; then
  ok "[dry-run] 依赖 ${BUNDLE} → link:${DEST}；并加入 dsh.profile.bundles"
else
  python3 - "${PROFILE_DIR}/package.json" "${DEST}" "${BUNDLE}" <<'PY'
import json, shutil, sys, time

pkg_path, dest, bundle = sys.argv[1], sys.argv[2], sys.argv[3]
backup = f"{pkg_path}.bak-{time.strftime('%Y%m%d-%H%M%S')}"
shutil.copy2(pkg_path, backup)

with open(pkg_path, encoding="utf-8") as fh:
    data = json.load(fh)
deps = data.setdefault("dependencies", {})
deps[bundle] = f"link:{dest}"
profile = data.setdefault("dsh", {}).setdefault("profile", {})
bundles = profile.setdefault("bundles", [])
if bundle not in bundles:
    bundles.append(bundle)
with open(pkg_path, "w", encoding="utf-8") as fh:
    json.dump(data, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
print(f"  已备份原文件：{backup}")
PY
  ok "profile 已更新（已加入依赖与 bundles 列表）"
fi

# ---------- 4. 安装依赖 ----------
PNPM_CJS="$(ls -d "${DSH_HOME_DIR}"/dsh-runtimes/*/dependencies/pnpm/bin/pnpm.cjs 2>/dev/null | head -1 || true)"
say "安装插件依赖（pnpm）"
RUNTIME_NODE="$(ls -d "${DSH_HOME_DIR}"/dsh-runtimes/*/dependencies/node/bin/node 2>/dev/null | head -1 || true)"
if [ -n "${RUNTIME_NODE}" ]; then
  NODE_CMD="${RUNTIME_NODE}"
elif command -v node >/dev/null 2>&1; then
  NODE_CMD="$(command -v node)"
elif [ -n "${PNPM_CJS}" ]; then
  die "找不到 node：DSH 运行时里只有 pnpm，请把 Node.js（≥22.15）加入 PATH 后重试"
else
  NODE_CMD=""
fi
if [ -n "${PNPM_CJS}" ]; then
  [ -n "${NODE_CMD}" ] || die "找不到 node：DSH 运行时里没有，PATH 里也没有。请先运行一次 DSH 或安装 Node.js（≥22.15）"
  PNPM_CMD=("${NODE_CMD}" "${PNPM_CJS}")
elif command -v pnpm >/dev/null 2>&1; then
  PNPM_CMD=(pnpm)
else
  die "找不到 pnpm：DSH 运行时里没有，PATH 里也没有。请先运行一次 DSH 或用 brew install pnpm"
fi
if [ "${DRY_RUN}" = "1" ]; then
  ok "[dry-run] (cd \"${PROFILE_DIR}\" && ${PNPM_CMD[*]} install)"
else
  ( cd "${PROFILE_DIR}" && "${PNPM_CMD[@]}" install --reporter=append-only ) || die "pnpm install 失败：把上面的报错发给 agent 排查"
  ok "依赖安装完成"
fi

# ---------- 5. 完成 ----------
cat <<EOF

$(printf '\033[1;32m安装完成\033[0m')  ${DEST}

  插件目录   ${DEST}
  profile    ${PROFILE_DIR}

接下来：
  1. 完全退出并重新打开 DSH（⌘Q → 重新打开），或至少 ⌘R 刷新窗口
  2. 打开「设置 → 会话与工作区」，能看到面板即成
  3. 侧边栏「工作区」标题右侧应出现「整理」按钮

升级：cd "${DEST}" && git pull，然后在 DSH 里把插件禁用→启用（或重启 DSH）
卸载：plugin_manager { action: "remove_bundle", target: "${BUNDLE}" }
EOF
