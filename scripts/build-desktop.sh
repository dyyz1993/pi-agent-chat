#!/bin/bash
# scripts/build-desktop.sh
# 打一个**自包含**的桌面 .app：把 node 运行时、上游 CLI 的依赖闭包（packaging/web-deps.package.json）
# 和仓库根 extensions/ 一起打进包里的 Contents/Resources/app/runtime/。这样 .app 拷到仓库外面
# 也能起会话（dev 包靠 cwd = 仓库根找 node_modules/ 和 extensions/，离开仓库就起不来）。
#
# 用法：
#   bash scripts/build-desktop.sh [--env=dev|canary|stable] [--smoke] [--skip-frontend] [--sign] [--notarize]
# 环境变量：
#   PI_DESKTOP_NODE_BIN   要打进去的 node 可执行文件（>= 22.19，上游 CLI 的 engines 要求）。
#                         缺省在 ~/.nvm/versions/node/ 下找最新的 v22.x；找不到就报错退出。
#   PI_DESKTOP_SKIP_DEPS  =1 时不重新安装运行时依赖，复用 build/desktop-runtime/node_modules
#   PI_DESKTOP_SIGN_PROFILE / PI_DESKTOP_SIGN_IDENTITY / PI_NOTARY_*   见 sign-desktop-bundle.sh
#
# 产物：build/<env>-<arch>/PiAgentChat*.app（dev 是 PiAgentChat-dev.app）。--smoke 会把 .app
# 拷到仓库外的临时目录，按最终用户的样子起一遍会话（scripts/release/smoke-desktop-bundle.mjs）。
# 需要联网（给 web-deps 清单做 bun install）。
#
# --sign：Developer ID 签名（身份固定为 signing-profiles.json 里 profile 的证书 SHA-1，构建前后各过一次
#   verify-signing.sh）；--notarize：再走公证 + 装订。规则见 ~/.agents/docs/ios-dev-account.md。
# electrobun 只能打宿主机同架构的包：Apple Silicon 版在这台 Mac 上打；Intel 版在 Intel 机器上
#   不带 --sign 打（那台机器上没有私钥，也不该有），拷回本机后单独跑
#   scripts/release/sign-desktop-bundle.sh <app> --notarize。
#
# shellcheck source=scripts/release/web-deps.mjs
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_NAME="dev"
SMOKE=0
SKIP_FRONTEND=0
SIGN=0
NOTARIZE=0
for arg in "$@"; do
  case "$arg" in
    --env=*) ENV_NAME="${arg#--env=}" ;;
    --smoke) SMOKE=1 ;;
    --skip-frontend) SKIP_FRONTEND=1 ;;
    --sign) SIGN=1 ;;
    --notarize) NOTARIZE=1 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

log() { printf '\033[1;36m[build-desktop]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[build-desktop] %s\033[0m\n' "$*" >&2; exit 1; }

case "$ENV_NAME" in
  dev|canary|stable) ;;
  *) die "unknown --env=$ENV_NAME (electrobun channels: dev | canary | stable)" ;;
esac
[ "$NOTARIZE" = "1" ] && [ "$SIGN" = "0" ] && die "--notarize needs --sign"

MIN_NODE_MAJOR=22
MIN_NODE_MINOR=19

node_ok() { # <bin> -> 0 当版本 >= 22.19
  local v
  v="$("$1" -v 2>/dev/null | sed -E 's/^v//')" || return 1
  echo "$v" | awk -F. -v maj="$MIN_NODE_MAJOR" -v min="$MIN_NODE_MINOR" '
    { if ($1 > maj || ($1 == maj && $2 >= min)) exit 0; exit 1 }'
}

resolve_node_bin() {
  if [ -n "${PI_DESKTOP_NODE_BIN:-}" ]; then
    [ -x "$PI_DESKTOP_NODE_BIN" ] || die "PI_DESKTOP_NODE_BIN is not executable: $PI_DESKTOP_NODE_BIN"
    node_ok "$PI_DESKTOP_NODE_BIN" || die "PI_DESKTOP_NODE_BIN must be node >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}"
    echo "$PI_DESKTOP_NODE_BIN"
    return
  fi
  local candidate
  # shellcheck disable=SC2012
  for candidate in $(ls -d "$HOME"/.nvm/versions/node/v${MIN_NODE_MAJOR}.* 2>/dev/null | sort -t. -k2,2n -r); do
    if [ -x "$candidate/bin/node" ] && node_ok "$candidate/bin/node"; then
      echo "$candidate/bin/node"
      return
    fi
  done
  die "no node >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} found under ~/.nvm/versions/node/v${MIN_NODE_MAJOR}.*; set PI_DESKTOP_NODE_BIN=/path/to/node"
}

# 0. 依赖清单与仓库一致（发版产物的运行时依赖清单是单一来源）
log "checking packaging/web-deps.package.json is up to date"
node scripts/release/web-deps.mjs >/dev/null

# 1. 前端
if [ "$SKIP_FRONTEND" = "0" ]; then
  log "vite build"
  bunx vite build >/dev/null
fi

# 2. 运行时暂存：build/desktop-runtime/{package.json,node_modules,extensions,node}
STAGE="$ROOT/build/desktop-runtime"
if [ "${PI_DESKTOP_SKIP_DEPS:-0}" != "1" ] || [ ! -d "$STAGE/node_modules" ]; then
  log "installing runtime deps (packaging/web-deps.package.json) into build/desktop-runtime"
  rm -rf "$STAGE"
  mkdir -p "$STAGE"
  cp packaging/web-deps.package.json "$STAGE/package.json"
  (cd "$STAGE" && bun install --registry https://registry.npmjs.org --silent)
else
  log "reusing build/desktop-runtime/node_modules"
fi
log "copying extensions/"
rm -rf "$STAGE/extensions"
cp -R "$ROOT/extensions" "$STAGE/extensions"
NODE_BIN="$(resolve_node_bin)"
log "bundling node: $NODE_BIN ($("$NODE_BIN" -v))"
mkdir -p "$STAGE/node/bin"
rm -f "$STAGE/node/bin/node"
cp "$NODE_BIN" "$STAGE/node/bin/node"
chmod 755 "$STAGE/node/bin/node"

# 3. electrobun（带上 runtime 的拷贝规则）
#    dev 渠道 = 普通包；canary / stable 渠道 = electrobun 另做成"自解压包"（Contents/MacOS 只剩
#    launcher，完整 .app 被打进 Contents/Resources/<hash>.tar.zst，首次启动才解压）。签名、公证、
#    冒烟都针对完整的 .app，所以这里把完整包从自解压包里取出来放到 <out>/full/。
log "electrobun build --env=$ENV_NAME"
PI_DESKTOP_BUNDLE_RUNTIME=1 npx electrobun build --env="$ENV_NAME"

OUT_DIR="$(ls -dt "$ROOT"/build/"$ENV_NAME"-*/ 2>/dev/null | head -1 || true)"
[ -n "$OUT_DIR" ] || die "no output directory found under build/$ENV_NAME-*/"
OUT_DIR="${OUT_DIR%/}"
WRAPPER="$(ls -d "$OUT_DIR"/PiAgentChat*.app 2>/dev/null | head -1 || true)"
[ -n "$WRAPPER" ] || die "no .app found under $OUT_DIR"
PAYLOAD="$(ls "$WRAPPER"/Contents/Resources/*.tar.zst 2>/dev/null | head -1 || true)"
ENTITLEMENTS="$OUT_DIR/entitlements.plist"
if [ -n "$PAYLOAD" ]; then
  log "unpacking the full app bundle from the self-extracting wrapper"
  APP_PATH="$(node scripts/release/unpack-desktop-bundle.mjs "$WRAPPER" "$OUT_DIR/full")" \
    || die "could not unpack the full app bundle from $PAYLOAD"
else
  APP_PATH="$WRAPPER"
fi
APP_VERSION="$(plutil -extract CFBundleVersion raw -o - "$APP_PATH/Contents/Info.plist" 2>/dev/null || echo '?')"
log "built: $APP_PATH ($("$APP_PATH/Contents/Resources/app/runtime/node/bin/node" -v 2>/dev/null | sed 's/^v/node /') $(uname -m) of the host; version $APP_VERSION, channel $ENV_NAME)"
log "runtime inside the bundle: $(du -sh "$APP_PATH/Contents/Resources/app/runtime" 2>/dev/null | cut -f1 || echo '(none)')"
[ -n "$PAYLOAD" ] && log "self-extracting wrapper (unsigned, as electrobun produced it): $WRAPPER"

if [ "$SIGN" = "1" ]; then
  # 构建后：由内向外 Developer ID 签名 → 验签（→ 公证 + 装订）。任何一步失败都会停。
  SIGN_ARGS=(--entitlements "$ENTITLEMENTS")
  [ "$NOTARIZE" = "1" ] && SIGN_ARGS+=(--notarize)
  bash scripts/release/sign-desktop-bundle.sh "$APP_PATH" "${SIGN_ARGS[@]}"
fi

if [ "$SMOKE" = "1" ]; then
  log "smoke: copying the .app outside the repository and starting a session"
  node scripts/release/smoke-desktop-bundle.mjs "$APP_PATH"
fi
