import type { ElectrobunConfig } from "electrobun";

const desktopRenderer =
	(process.env.PI_ELECTROBUN_RENDERER?.toLowerCase() === "native" ? "native" : "cef") as
		| "native"
		| "cef";
const useCEFRenderer = desktopRenderer === "cef";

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
    version: "1.0.0",
  },
  build: {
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
} satisfies ElectrobunConfig;
