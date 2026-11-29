#!/bin/bash
# scripts/release/sign-desktop-bundle.sh
# 给桌面的完整 .app 做 Developer ID 签名（hardened runtime），可选公证 + 装订。给
# scripts/build-desktop.sh --sign 调用，也可以单独跑——Intel 版必须在 Intel 机器上打包（electrobun
# 只出宿主机架构），但私钥只在这台 Mac 的钥匙串里，所以 x64 包是"那边打、拷回来、这边签"。
#
# 用法：
#   bash scripts/release/sign-desktop-bundle.sh <path/to.app> [--notarize] [--entitlements <plist>]
# 环境变量：
#   PI_DESKTOP_SIGN_PROFILE    signing-profiles.json 里的 profile 名（缺省 pi-agent-chat-macos）
#   PI_DESKTOP_SIGN_IDENTITY   profile 还没登记时的兜底：证书 SHA-1（40 位十六进制；不接受 "Apple
#                              Development" 这类按名字自动选择的值）
#   PI_DESKTOP_ALLOW_VERSION_MISMATCH  =1 时不做版本闸（见下面第 0 步）
#   PI_NOTARY_KEY / PI_NOTARY_KEY_ID / PI_NOTARY_ISSUER   公证凭证；缺省读 ~/.asc/config.json
#
# 为什么不用 electrobun 自带的签名：它只在 canary/stable 渠道生效，不碰 Contents/Resources 里
# 自包含运行时的 Mach-O（node、.node 原生模块），公证会拒；它的公证要 Apple ID 密码，而账号文档
# 走的是 notarytool + App Store Connect API 密钥。这里按 electrobun 的顺序由内向外签一遍
# （CEF 库 → framework → helper 可执行文件 → helper.app → MacOS 下的 Mach-O → 运行时里的 Mach-O →
# .app 本体），顺序与 flags 和它的一致，只是多覆盖了运行时目录。
#
#   0. 版本闸：包的 CFBundleVersion 必须等于仓库 package.json 的 version（Intel 版拷回来时目录里
#      可能还是上一次的旧包）；
#   1. 身份门禁：verify-signing.sh <profile> --identity-sha1（钥匙串里找不到或已吊销就停）；
#   2. 由内向外签名 + 封印；
#   3. codesign --verify --deep --strict + verify-signing.sh <profile> <app>；
#   4. --notarize：ditto 打 zip → notarytool submit --wait → stapler staple → spctl -a -vv -t exec
#      → stapler validate。
set -euo pipefail

APP=""
NOTARIZE=0
ENTITLEMENTS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --notarize) NOTARIZE=1 ;;
    --entitlements) ENTITLEMENTS="${2:-}"; shift ;;
    --entitlements=*) ENTITLEMENTS="${1#--entitlements=}" ;;
    -h|--help) sed -n '2,27p' "$0"; exit 0 ;;
    *) [ -z "$APP" ] && APP="$1" || { echo "unknown argument: $1" >&2; exit 2; } ;;
  esac
  shift
done
[ -n "$APP" ] && [ -d "$APP" ] || { sed -n '2,27p' "$0"; exit 2; }
APP="$(cd "$APP" && pwd)"
[ -n "$ENTITLEMENTS" ] && [ -f "$ENTITLEMENTS" ] || ENTITLEMENTS=""

VERIFY="$HOME/.agents/tools/verify-signing.sh"
PROFILE="${PI_DESKTOP_SIGN_PROFILE:-pi-agent-chat-macos}"

log() { printf '\033[1;36m[sign-desktop]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[sign-desktop] %s\033[0m\n' "$*" >&2; exit 1; }

# 0. 版本闸：要签的包必须就是仓库当前这个版本。Intel 版是"那边打、拷回来、这边签"，拷贝失败时
#    build/ 里留着的是上一次的旧包——2026-11-29 差点把上午的 1.1.1 当成 1.1.2 签出去，靠签前手核对
#    版本号才拦住。PI_DESKTOP_ALLOW_VERSION_MISMATCH=1 放行（给别的仓库 / 旧版本补签用）。
ROOT="$(cd "$(dirname "$BASH_SOURCE[0]")/../.." && pwd)"
REPO_VERSION="$(node -p "require('$ROOT/package.json').version" 2>/dev/null || true)"
APP_VERSION="$(plutil -extract CFBundleVersion raw -o - "$APP/Contents/Info.plist" 2>/dev/null || true)"
if [ -z "${PI_DESKTOP_ALLOW_VERSION_MISMATCH:-}" ] && [ -n "$REPO_VERSION" ] && [ "$APP_VERSION" != "$REPO_VERSION" ]; then
  die "refusing to sign: $APP is version '${APP_VERSION:-?}', package.json says $REPO_VERSION — a stale bundle from an earlier build? Rebuild or re-copy it (PI_DESKTOP_ALLOW_VERSION_MISMATCH=1 overrides)"
fi
[ -n "$REPO_VERSION" ] && log "version gate: bundle $APP_VERSION == package.json $REPO_VERSION"

# 1. 身份门禁：优先固定 profile；没登记时只接受显式的 SHA-1 指纹
if [ -x "$VERIFY" ] && "$VERIFY" --list 2>/dev/null | grep -qx "$PROFILE"; then
  SHA1="$("$VERIFY" "$PROFILE" --identity-sha1)" || die "fixed signing identity for '$PROFILE' is not available"
  log "identity: profile $PROFILE -> $SHA1"
else
  SHA1="$(printf '%s' "${PI_DESKTOP_SIGN_IDENTITY:-}" | tr '[:lower:]' '[:upper:]')"
  printf '%s' "$SHA1" | grep -qE '^[0-9A-F]{40}$' \
    || die "profile '$PROFILE' is not registered in signing-profiles.json; set PI_DESKTOP_SIGN_IDENTITY to the certificate SHA-1 (40 hex)"
  LINE="$(security find-identity -v -p codesigning | grep -F " $SHA1 " || true)"
  [ -n "$LINE" ] || die "identity $SHA1 not found in the keychain"
  case "$LINE" in *CSSMERR*) die "identity $SHA1 is not usable: $LINE" ;; esac
  log "identity: $SHA1 (from PI_DESKTOP_SIGN_IDENTITY; register '$PROFILE' in signing-profiles.json to pin it)"
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/pi-sign-desktop.XXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT

# .app 本体的 entitlements：调用方给的（electrobun 构建写出的合并结果）或内置的一份
APP_ENT="$ENTITLEMENTS"
if [ -z "$APP_ENT" ]; then
  APP_ENT="$WORK/app.entitlements"
  cat > "$APP_ENT" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.device.microphone</key>
    <string>PiAgentChat uses microphone access for macOS dictation and voice input.</string>
    <key>com.apple.security.personal-information.speech-recognition</key>
    <string>PiAgentChat uses speech recognition access for macOS dictation and voice input.</string>
</dict>
</plist>
EOF
fi
# 包里另外起进程的可执行文件（自包含运行时的 node）：hardened runtime 下 V8 需要 JIT 授权
NESTED_ENT="$WORK/nested-executable.entitlements"
cat > "$NESTED_ENT" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
</dict>
</plist>
EOF

SIGNED=0
sign() { # sign <path> <flags...>
  local path="$1" output; shift
  if ! output="$(codesign --force --timestamp --sign "$SHA1" "$@" "$path" 2>&1)"; then
    printf '%s\n' "$output" | sed 's/^/    /' >&2
    die "codesign failed: ${path#"$APP"/}"
  fi
  SIGNED=$((SIGNED + 1))
}
is_macho() { file -b "$1" | grep -q "Mach-O"; }
sign_one() { # sign_one <file> <entitlements|->
  local file="$1" ent="$2"
  if file -b "$file" | grep -q " executable "; then
    if [ "$ent" = "-" ]; then sign "$file" --options runtime; else sign "$file" --options runtime --entitlements "$ent"; fi
    log "  executable  ${file#"$APP"/}"
  else
    sign "$file"
    log "  library     ${file#"$APP"/}"
  fi
}
# sign_macho_tree <dir> <entitlements|-> [defer=<basename>]：目录下所有 Mach-O（可执行文件带 runtime）。
# defer 指定的那个放到最后签：它是 Info.plist 的 CFBundleExecutable，codesign 把它当成整个包的入口，
# 同目录里还有没签的二进制时会报 "code object is not signed at all / In subcomponent"（x64 包实测）。
sign_macho_tree() {
  local dir="$1" ent="$2" defer_arg="${3:-}" file deferred="" defer
  defer="${defer_arg#defer=}"
  [ "$defer_arg" = "$defer" ] && defer=""
  while IFS= read -r -d '' file; do
    is_macho "$file" || continue
    if [ -n "$defer" ] && [ "$(basename "$file")" = "$defer" ]; then deferred="$file"; continue; fi
    sign_one "$file" "$ent"
  done < <(find "$dir" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -perm -u+x \) -print0)
  [ -n "$deferred" ] && sign_one "$deferred" "$ent"
  return 0
}

CONTENTS="$APP/Contents"
FRAMEWORKS="$CONTENTS/Frameworks"

# 2a. 自包含运行时里的 Mach-O（node + .node）
if [ -d "$CONTENTS/Resources/app/runtime" ]; then
  log "runtime binaries"
  sign_macho_tree "$CONTENTS/Resources/app/runtime" "$NESTED_ENT"
fi

# 2b. frameworks：先库、后 framework 本体
if [ -d "$FRAMEWORKS" ]; then
  for framework in "$FRAMEWORKS"/*.framework; do
    [ -d "$framework" ] || continue
    log "framework $(basename "$framework")"
    sign_macho_tree "$framework" -
    sign "$framework" --options runtime
  done
fi

# 2c. helper.app：先可执行文件、后 .app 本体（都用 .app 的 entitlements）
if [ -d "$FRAMEWORKS" ]; then
  for helper in "$FRAMEWORKS"/*.app; do
    [ -d "$helper" ] || continue
    log "helper $(basename "$helper")"
    sign_macho_tree "$helper" "$APP_ENT"
    sign "$helper" --options runtime --entitlements "$APP_ENT"
  done
fi

# 2d. MacOS 下的 Mach-O（bun、launcher、*.dylib、bspatch、zig-zstd）；launcher 最后
log "executables and libraries in Contents/MacOS"
MAIN_EXEC="$(plutil -extract CFBundleExecutable raw -o - "$CONTENTS/Info.plist" 2>/dev/null || echo launcher)"
sign_macho_tree "$CONTENTS/MacOS" "$APP_ENT" "defer=$MAIN_EXEC"

# 2e. .app 本体
log "sealing the app bundle"
sign "$APP" --options runtime --entitlements "$APP_ENT"
log "signed $SIGNED item(s)"

# 3. 验签
codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 | tail -2 | sed 's/^/[codesign] /'
if [ -x "$VERIFY" ] && "$VERIFY" --list 2>/dev/null | grep -qx "$PROFILE"; then
  "$VERIFY" "$PROFILE" "$APP"
fi
codesign -dv --verbose=2 "$APP" 2>&1 | grep -E '^(Identifier|TeamIdentifier|Authority|Runtime Version|Timestamp)=' | sed 's/^/  /'
log "designated requirement: $(codesign -d -r- "$APP" 2>/dev/null | sed -n 's/^designated => //p')"
# 包里不应再有非 Developer ID 签名的 Mach-O（公证会拒）；逐个看 Authority 链的第一项
log "checking that every Mach-O in the bundle carries the Developer ID"
while IFS= read -r -d '' file; do
  is_macho "$file" || continue
  first_authority="$(codesign -dvv "$file" 2>&1 | sed -n 's/^Authority=//p' | head -1)"
  case "$first_authority" in
    "Developer ID Application: "*) ;;
    *) die "not signed with Developer ID: ${file#"$APP"/} (${first_authority:-unsigned})" ;;
  esac
done < <(find "$CONTENTS" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -perm -u+x \) -print0)

# 4. 公证 + 装订
if [ "$NOTARIZE" = "1" ]; then
  CFG="$HOME/.asc/config.json"
  NOTARY_KEY="${PI_NOTARY_KEY:-}"
  NOTARY_KEY_ID="${PI_NOTARY_KEY_ID:-}"
  NOTARY_ISSUER="${PI_NOTARY_ISSUER:-}"
  if [ -z "$NOTARY_KEY_ID" ] && [ -f "$CFG" ]; then
    NOTARY_KEY_ID="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get("key_id",""))' "$CFG")"
    NOTARY_ISSUER="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get("issuer_id",""))' "$CFG")"
    NOTARY_KEY="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1])).get("private_key_path",""))' "$CFG")"
  fi
  [ -n "$NOTARY_KEY" ] && [ -f "$NOTARY_KEY" ] || die "notarization key not found (set PI_NOTARY_KEY to the .p8 path)"
  [ -n "$NOTARY_KEY_ID" ] && [ -n "$NOTARY_ISSUER" ] || die "notarization key id / issuer missing (set PI_NOTARY_KEY_ID / PI_NOTARY_ISSUER)"
  ZIP="$WORK/$(basename "$APP").zip"
  log "zipping for notarization"
  ditto -c -k --keepParent "$APP" "$ZIP"
  log "submitting to the notary service (uploads the app to Apple; usually 2-15 minutes)"
  SUBMIT_OUTPUT="$(xcrun notarytool submit "$ZIP" --key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" --wait --output-format json 2>&1)" || {
    printf '%s\n' "$SUBMIT_OUTPUT" | tail -20 | sed 's/^/[notary] /'
    die "notarytool submit failed"
  }
  json_field() { printf '%s' "$SUBMIT_OUTPUT" | python3 -I -c 'import json,sys
raw=sys.stdin.read(); start=raw.find("{")
d=json.loads(raw[start:]) if start>=0 else {}
print(d.get(sys.argv[1],""))' "$1" 2>/dev/null || true; }
  STATUS="$(json_field status)"
  SUBMISSION_ID="$(json_field id)"
  log "notary status: ${STATUS:-unknown} (submission ${SUBMISSION_ID:-?})"
  if [ "$STATUS" != "Accepted" ]; then
    [ -n "$SUBMISSION_ID" ] && xcrun notarytool log "$SUBMISSION_ID" --key "$NOTARY_KEY" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER" 2>/dev/null \
      | python3 -I -c 'import json,sys
raw=sys.stdin.read(); start=raw.find("{")
try:
    d=json.loads(raw[start:])
    for issue in (d.get("issues") or [])[:20]:
        path=(issue.get("path") or [""])
        print("[notary]", issue.get("severity"), issue.get("code"), "-", (issue.get("message") or "")[:200], path[0])
except Exception as e:
    print("[notary] could not parse the log:", e)' | sed 's/^/  /'
    die "notarization did not succeed (status: ${STATUS:-unknown})"
  fi
  log "stapling the ticket"
  xcrun stapler staple "$APP" 2>&1 | tail -2 | sed 's/^/[stapler] /'
  xcrun stapler validate "$APP" 2>&1 | sed 's/^/[stapler] /'
  ASSESS="$(spctl -a -vv -t exec "$APP" 2>&1 || true)"
  printf '%s\n' "$ASSESS" | sed 's/^/[spctl] /'
  printf '%s' "$ASSESS" | grep -q "accepted" || die "Gatekeeper assessment did not accept the app"
fi

log "done: $APP"
