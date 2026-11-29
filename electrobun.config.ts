import { readFileSync } from "node:fs";
import type { ElectrobunConfig } from "electrobun";

const desktopRenderer = (
  process.env.PI_ELECTROBUN_RENDERER?.toLowerCase() === "native" ? "native" : "cef"
) as "native" | "cef";
const useCEFRenderer = desktopRenderer === "cef";

// 桌面包的版本号跟 package.json 走（出包前核对版本号 / 构建号时只有一个来源）
const appVersion = (
  JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
    version?: string;
  }
).version;

/**
 * 自包含桌面包（scripts/build-desktop.sh 设 PI_DESKTOP_BUNDLE_RUNTIME=1）：把 node 运行时、
 * 上游 CLI 的依赖闭包和仓库根 extensions/ 打进 Contents/Resources/app/runtime/，.app 拷到
 * 仓库外也能起会话。日常 dev 包不带（它靠 cwd = 仓库根找这些东西，见 src/bun/index.ts）。
 * copy 的目标路径相对 Contents/Resources/app/（与下面的 views/ 同一层）。
 */
const bundleRuntime = process.env.PI_DESKTOP_BUNDLE_RUNTIME === "1";
const runtimeCopies: Record<string, string> = bundleRuntime
  ? {
      "build/desktop-runtime/package.json": "runtime/package.json",
      "build/desktop-runtime/node_modules": "runtime/node_modules",
      "build/desktop-runtime/extensions": "runtime/extensions",
      "build/desktop-runtime/node": "runtime/node",
    }
  : {};

export default {
  app: {
    name: "PiAgentChat",
    identifier: "piagentchat.electrobun.dev",
    version: appVersion,
  },
  build: {
    // canary / stable 渠道会产出 dmg / tar.zst / update.json，缺省写到仓库根的 artifacts/（没被
    // .gitignore 覆盖）；统一放进 build/ 下面
    artifactFolder: "build/artifacts",
    // Vite builds to dist/, we copy from there
    copy: {
      "dist/index.html": "views/mainview/index.html",
      "dist/assets": "views/mainview/assets",
      ...runtimeCopies,
    },
    // Ignore Vite output in watch mode — HMR handles view rebuilds separately
    watchIgnore: ["dist/**"],
    mac: {
      bundleCEF: useCEFRenderer,
      icons: "resources/app-icon.iconset",
      defaultRenderer: desktopRenderer,
      // Developer ID 签名不在这里做：scripts/release/sign-desktop-bundle.sh 在构建之后由内向外
      // 签一遍（electrobun 自带的不覆盖自包含运行时里的 Mach-O，而且 dev 渠道下根本不签）。公证
      // 也不用 electrobun 自带的（它要 Apple ID 密码），走账号文档里的 notarytool + API 密钥。
      codesign: false,
      notarize: false,
      entitlements: {
        "com.apple.security.device.microphone":
          "PiAgentChat uses microphone access for macOS dictation and voice input.",
        "com.apple.security.personal-information.speech-recognition":
          "PiAgentChat uses speech recognition access for macOS dictation and voice input.",
      },
    },
    linux: {
      bundleCEF: false,
      icon: "resources/app-icon.png",
    },
    win: {
      bundleCEF: false,
      icon: "resources/app-icon.ico",
    },
  },
  // 桌面主进程的启动环境（BUN_JSC_numberOfGCMarkers=1，bun 并行 GC 的崩溃缓解）要写进
  // Info.plist 的 LSEnvironment；原因见 scripts/release/desktop-launch-env.mjs。hook 字符串
  // 不分词，所以两个 hook 指向同一个脚本，由它按 electrobun 给的环境变量挑 plist。
  scripts: {
    postBuild: "scripts/release/desktop-launch-env.mjs",
    postWrap: "scripts/release/desktop-launch-env.mjs",
  },
} satisfies ElectrobunConfig;
