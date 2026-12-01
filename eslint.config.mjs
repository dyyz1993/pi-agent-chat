import js from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";
import rpcPlugin from "./eslint-plugin-rpc/index.js";
import themePlugin from "./eslint-plugin-theme/index.js";
import noHardcodedPortPlugin from "./eslint-plugin-no-hardcoded-port/index.js";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: [
      "node_modules/**",
      "build/**",
      "dist/**",
      ".vite/**",
      "eslint-plugin-rpc/**",
      "eslint-plugin-theme/**",
      "eslint-plugin-no-hardcoded-port/**",
      "postcss.config.js",
      "probe-compaction.mjs",
      "docs/plans/ion-backend/*.mjs",
      // fake `ssh` 启动器夹具：plain CJS，由 node 直接执行（不经 vitest/TS 管线）
      "test/integration/remote/fixtures/**",
      "probe-*.mjs",
      "tailwind.config.js",
      "scripts/**",
      "preview-test/**",
      "*.html",
      ".codenomad/**",
      ".yalc/**",
      "repro/**",

      "src/electrobun-shim.d.ts",
      "eslint.config.mjs",
      "commitlint.config.js",
      "ecosystem.config.js",
      "dist-server/**",
      "e2e-*.mjs",
      "test-*.mjs",
      "test/rollback-e2e-backtest.test.ts",
      "test/rollback-leafid-persistence.test.ts",
      "test/rollback-managed-restart.test.ts",
      "test/rollback-scenarios.test.ts",
      "test/status-visibility-harness.test.ts",
      "test/streaming-status.test.ts",
      "test/agent-config.test.ts",
      "test/change-review-handler.test.ts",
      "test/getfullmessages-cache.test.ts",
      "test/process-manager-linecount.test.ts",
      "test/rollback-toUserMsgEntryId.test.ts",
    ],
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      rpc: rpcPlugin,
      theme: themePlugin,
      "no-hardcoded-port": noHardcodedPortPlugin,
    },
    rules: {
      // TS 类型安全规则
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-enum-comparison": "error",
      "@typescript-eslint/no-non-null-assertion": "warn",
      "@typescript-eslint/prefer-nullish-coalescing": ["warn", { ignoreConditionalTests: true }],
      "@typescript-eslint/consistent-type-imports": [
        "warn",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-empty-object-type": [
        "error",
        { allowObjectTypes: "always", allowInterfaces: "with-single-extends" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": "allow-with-description",
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": false,
          minimumDescriptionLength: 3,
        },
      ],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-restricted-globals": [
        "error",
        {
          name: "alert",
          message: "Use an in-app confirmation or notification UI instead of system alert().",
        },
        {
          name: "confirm",
          message: "Use an in-app confirmation UI instead of system confirm().",
        },
        {
          name: "prompt",
          message: "Use an in-app input UI instead of system prompt().",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "window",
          property: "alert",
          message: "Use an in-app confirmation or notification UI instead of window.alert().",
        },
        {
          object: "window",
          property: "confirm",
          message: "Use an in-app confirmation UI instead of window.confirm().",
        },
        {
          object: "window",
          property: "prompt",
          message: "Use an in-app input UI instead of window.prompt().",
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXOpeningElement[name.name='select']",
          message: "Use the in-app DropdownSelect/Listbox UI instead of native <select>.",
        },
        {
          selector:
            "CallExpression[callee.object.name='React'][callee.property.name='createElement'] > Literal[value='select']:first-child",
          message: "Use the in-app DropdownSelect/Listbox UI instead of native select elements.",
        },
        {
          selector:
            "CallExpression[callee.name='createElement'] > Literal[value='select']:first-child",
          message: "Use the in-app DropdownSelect/Listbox UI instead of native select elements.",
        },
      ],

      // RPC 规范规则（严格模式，全部 error）
      "rpc/no-bare-method": "error",
      "rpc/no-direct-register": "error",
      "rpc/schema-merge-only": "error",
      "rpc/module-file-naming": "error",
      "rpc/require-typed-register": "error",
      "rpc/require-api-client": "error",
      "rpc/no-namespace-iterate": "error",
      "rpc/no-component-rpc-fetch": "warn",
      "rpc/valid-channel-method": "error",
      "rpc/compaction-entries-sync": "error",
      "rpc/compaction-reload-pairing": "error",
      "rpc/require-channel-timeout": "warn",
      "rpc/require-async-onclick-guard": "warn",

      // 主题/颜色约束规则
      "theme/color-pairing": "error",

      // 禁止写死后端端口（应从 VITE_API_TARGET 解析）
      "no-hardcoded-port/no-hardcoded-port": "error",
    },
  },
  // ── fork 依赖护栏（拔掉 fork 依赖第二步，2026-11-28）──────────────
  // 1) 任何地方禁止 import fork 包（@dyyz1993 scope 的 pi-*）与上游包的
  //    dist 深层路径；src/** 还禁止直接 import 上游三个包——类型/运行时
  //    统一从 src/shared/agent/protocol 转口（该目录单独放行）。
  // 2) test/** 与 extensions/**（将来扩展包目录）允许 import 上游包根入口：
  //    面向运行时的测试（compaction 契约等）和扩展实现要直接用上游 API，
  //    但 fork 与深层路径仍然禁止。
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@dyyz1993/pi-*", "@dyyz1993/pi-*/**"],
              message:
                "pi fork runtime (@dyyz1993/pi-*) has been removed. Use the upstream @earendil-works/pi-* via src/shared/agent/protocol.",
            },
            {
              group: [
                "@earendil-works/pi-ai",
                "@earendil-works/pi-agent-core",
                "@earendil-works/pi-coding-agent",
              ],
              message:
                "Import upstream pi packages only through src/shared/agent/protocol (the app-owned type seam).",
            },
            {
              group: ["@earendil-works/*/dist", "@earendil-works/*/dist/**"],
              message: "Deep imports into upstream pi package dist/ are not allowed.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["test/**/*.{ts,tsx}", "extensions/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@dyyz1993/pi-*", "@dyyz1993/pi-*/**"],
              message:
                "pi fork runtime (@dyyz1993/pi-*) has been removed; tests/extensions target the upstream runtime.",
            },
            {
              group: ["@earendil-works/*/dist", "@earendil-works/*/dist/**"],
              message:
                "Deep imports into upstream pi package dist/ are not allowed; use the package entry.",
            },
          ],
        },
      ],
      // 与 src/** 一致：fork 搬运的扩展/测试大量使用语义化空 catch（忽略预期的
      // IO 失败），逐个加注释会污染与 fork 逐字节对齐的搬运代码。
      "no-empty": ["error", { allowEmptyCatch: true }],
      // 与 src/** 一致：下划线前缀 = 有意不用（fork 搬运代码的既有命名习惯）。
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // fork 搬运的安全代码有意用控制字符正则做清洗/拒绝（redactText 的
      // \u0000-\u001f 过滤、verification/authority 的 \u0000 argv 拒绝、
      // browser_check 的 ANSI \x1b 剥离）；改写正则会改变 fork 行为，
      // 按 no-empty 的同一处置在 extensions/test 范围关闭。
      "no-control-regex": "off",
    },
  },
  {
    // 终端客户端 cli/（Node ≥ 22 的 ESM；不在 tsc 的 include 里）：补 Node 全局，其余沿用推荐规则。
    // 不引入 `globals` 包——它只是 eslint 的间接依赖，没有声明就不能 import。
    files: ["cli/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        console: "readonly",
        URL: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
      },
    },
  },
  {
    // 协议模块是 app 与上游包之间唯一的类型转口，放行上游包根入口。
    files: ["src/shared/agent/protocol/**/*.ts"],
    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    files: ["src/shared/lib/logger.ts"],
    rules: {
      "no-console": "off",
    },
  },
  {
    // renderer（src/mainview）跑在浏览器里，没有 `process`：2026-12-01 首页侧栏读了 process.env.HOME，
    // 一挂载整页崩成 ErrorBoundary，tsc / eslint / Node 单测全绿、只有 Playwright 抓到——所以做成护栏。
    // 唯一豁免 lib/home-dir.ts（那里有 typeof process 守卫 + server 经 RPC 给的家目录）。
    files: ["src/mainview/**/*.{ts,tsx}"],
    ignores: ["src/mainview/lib/home-dir.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...[
          {
            name: "alert",
            message: "Use an in-app confirmation or notification UI instead of system alert().",
          },
          {
            name: "confirm",
            message: "Use an in-app confirmation UI instead of system confirm().",
          },
          {
            name: "prompt",
            message: "Use an in-app input UI instead of system prompt().",
          },
          {
            name: "process",
            message:
              "renderer 里没有 process：运行时信息（家目录、平台…）经 RPC 拿，见 src/mainview/lib/home-dir.ts",
          },
        ],
      ],
      "no-restricted-properties": [
        "error",
        ...[
          {
            object: "window",
            property: "alert",
            message: "Use an in-app confirmation or notification UI instead of window.alert().",
          },
          {
            object: "window",
            property: "confirm",
            message: "Use an in-app confirmation UI instead of window.confirm().",
          },
          {
            object: "window",
            property: "prompt",
            message: "Use an in-app input UI instead of window.prompt().",
          },
          {
            object: "process",
            property: "env",
            message:
              "renderer 里没有 process.env：运行时信息（家目录、平台…）经 RPC 拿，见 src/mainview/lib/home-dir.ts",
          },
        ],
      ],
    },
  },
  eslintConfigPrettier,
);
