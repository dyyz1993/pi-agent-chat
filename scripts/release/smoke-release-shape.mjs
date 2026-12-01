#!/usr/bin/env node
/**
 * 发版形态的本地冒烟：按 release.yml 组装 pi-chat-web 的方式在临时目录里搭出一份
 * "产物"，起它、过一遍最小链路。Docker 镜像和 release 包只能在 CI 上构建，这个脚本
 * 让"产物形态"在本机就能验证：
 *
 *   pi-chat-web/
 *     server.js                       ← build-server.sh 的 esbuild 产物
 *     dist/                           ← vite build（--with-frontend）
 *     extensions/                     ← 仓库根 extensions/（TS 源码，CLI 经 jiti 加载）
 *     node_modules/                   ← 只按 packaging/web-deps.package.json 安装
 *
 * 断言：服务起来、会话能启动、13 个桥通道就绪、扩展列表 = extensions/ 下的目录数且
 * 都带上了工具、服务端日志里没有扩展加载错误。运行时用 node（Docker 镜像和
 * install-web.sh 的 node 回退就是它），不继承本机环境，不碰用户的 ~/.pi。
 *
 * 用法：node scripts/release/smoke-release-shape.mjs [--skip-frontend] [--keep]
 * 需要联网（给 web-deps 做 bun install）。
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import WebSocket from "ws";

import { MANIFEST_PATH, SERVER_BUNDLE_EXTERNALS } from "./web-deps.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const READY_TIMEOUT_MS = 180_000;

const { values } = parseArgs({
  options: {
    "skip-frontend": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
  },
});

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    stdio: opts.stdio ?? "pipe",
    env: process.env,
  });
}

async function findFreePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitHttp(url, timeoutMs, isDead = () => false) {
  const start = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      if (response) return;
    } catch {
      // not up yet
    }
    if (isDead()) throw new Error(`${url}: the server process exited before answering`);
    if (Date.now() - start > timeoutMs) throw new Error(`${url} not ready within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    setTimeout(() => reject(new Error("ws connect timeout")), 15000);
  });
}

function makeRpc(ws) {
  let id = 0;
  const pending = new Map();
  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  return (method, params, timeout = 120_000) =>
    new Promise((resolve, reject) => {
      const msgId = `rel-${++id}`;
      const timer = setTimeout(() => {
        pending.delete(msgId);
        reject(new Error(`${method} timeout`));
      }, timeout);
      pending.set(msgId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(JSON.stringify({ type: "request", id: msgId, method, params }));
    });
}

const BANNER =
  'import{fileURLToPath as _f2p}from"node:url";import{dirname as _dn}from"node:path";globalThis.__filename=_f2p(import.meta.url);globalThis.__dirname=_dn(globalThis.__filename);';

/** 只按自己 spawn 记下的句柄 / pid 停产物服务端：SIGTERM → 3s → SIGKILL → 3s，返回它怎么结束的 */
async function stopStagedServer(child) {
  if (!child || !child.pid) return "not started";
  // 子进程可能早就退出了（exit 事件已经发过，再监听也不会来），所以计时器到点也要放行；
  // 否则事件循环空了，node 会以 0 静默退出，后面的清理和汇总一行都不会执行
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
  }
  // 被信号杀掉的子进程 exitCode 保持 null、signalCode 记录信号
  if (child.exitCode !== null) return `exitCode=${child.exitCode}`;
  if (child.signalCode !== null) return `signal=${child.signalCode}`;
  return "still running";
}

async function main() {
  const root = mkdtempSync(path.join(tmpdir(), "pi-release-shape-"));
  const stage = path.join(root, "pi-chat-web");
  const webDeps = path.join(root, "web-deps");
  const serverLog = [];
  let server;
  let ws;
  let wsUrl = "";

  try {
    // 1. 校验并安装运行时依赖（与 release.yml 同一份清单）
    run("node", [path.join(SCRIPT_DIR, "web-deps.mjs")]);
    mkdirSync(webDeps, { recursive: true });
    writeFileSync(path.join(webDeps, "package.json"), readFileSync(MANIFEST_PATH));
    const installStart = Date.now();
    run("bun", ["install", "--registry", "https://registry.npmjs.org"], { cwd: webDeps });
    const installed = readdirSync(path.join(webDeps, "node_modules")).filter(
      (n) => !n.startsWith("."),
    ).length;
    ok(
      "web-deps installed from the manifest",
      installed > 0,
      `${installed} top-level packages in ${Math.round((Date.now() - installStart) / 1000)} s`,
    );
    for (const name of [
      "@earendil-works/pi-coding-agent/dist/cli.js",
      "jiti/package.json",
      "yaml/package.json",
      "ws/package.json",
    ]) {
      ok(`web-deps has ${name}`, existsSync(path.join(webDeps, "node_modules", name)));
    }

    // 2. 服务端 bundle（build-server.sh 的同一条 esbuild 命令；external 列表取自 web-deps.mjs）
    mkdirSync(stage, { recursive: true });
    const esbuild = path.join(REPO_ROOT, "node_modules", ".bin", "esbuild");
    const externals = SERVER_BUNDLE_EXTERNALS.map((name) => `--external:${name}`);
    run(esbuild, [
      "src/server.ts",
      "--bundle",
      "--platform=node",
      "--format=esm",
      "--tree-shaking=false",
      `--outfile=${path.join(stage, "server.js")}`,
      ...externals,
      `--banner:js=${BANNER}`,
    ]);
    ok("built server.js", existsSync(path.join(stage, "server.js")));
    // 上游 CLI 包不能被内联进服务端 bundle：内联会把它的 CJS 依赖一起带进来，
    // 在 node 下启动即抛 "Dynamic require of "child_process" is not supported"。
    // 判据是 esbuild 给每个被打进来的模块留的注释头（app 源码里也有拼出来的
    // "node_modules/@earendil-works/pi-coding-agent/dist/cli.js" 字符串，不能拿它判）。
    const serverJs = readFileSync(path.join(stage, "server.js"), "utf8");
    const inlinedCliModules = serverJs.match(
      /^\/\/ node_modules\/@earendil-works\/pi-coding-agent\/dist\/.*$/gm,
    );
    ok(
      "upstream CLI package is not inlined into server.js",
      inlinedCliModules === null,
      `${(serverJs.length / 1024 / 1024).toFixed(1)} MB, ${serverJs.split("\n").length} lines${inlinedCliModules ? `, ${inlinedCliModules.length} CLI modules inlined` : ""}`,
    );

    // 3. 前端静态文件（与 release.yml 一致；--skip-frontend 跳过）
    if (values["skip-frontend"]) {
      console.log("  ..   frontend build skipped");
    } else {
      run("bun", ["run", "build"], { stdio: "ignore" });
      run("cp", ["-R", path.join(REPO_ROOT, "dist"), path.join(stage, "dist")]);
      ok("frontend dist staged", existsSync(path.join(stage, "dist", "index.html")));
    }

    // 4. 扩展 + 运行时依赖
    run("cp", ["-R", path.join(REPO_ROOT, "extensions"), path.join(stage, "extensions")]);
    run("cp", ["-R", path.join(webDeps, "node_modules"), path.join(stage, "node_modules")]);
    // 下划线开头的目录里只有 _host / _multi-compaction 会被加载（agent-runtime-config 的
    // BUILTIN_INTERNAL_EXTENSION_NAMES）；_compat 是模块、_template 是模板，会和 extensions/ 一起
    // 进发版包但不算"已加载的扩展"——这里数的是会出现在 agent.getExtensions 里的那些。
    const LOADED_INTERNAL_DIRS = new Set(["_host", "_multi-compaction"]);
    const extensionDirs = readdirSync(path.join(stage, "extensions"), { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && (!entry.name.startsWith("_") || LOADED_INTERNAL_DIRS.has(entry.name)),
      )
      .map((entry) => entry.name);
    ok(
      "extensions staged",
      extensionDirs.length > 0,
      `${extensionDirs.length} extension directories`,
    );

    // 5. 隔离的运行环境（不继承本机环境，不碰 ~/.pi）
    const home = path.join(root, "home");
    const agentDir = path.join(root, "agent");
    const appConfigDir = path.join(root, "app-config");
    const logDir = path.join(root, "logs");
    for (const dir of [home, agentDir, appConfigDir, logDir])
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: "http://127.0.0.1:9",
            apiKey: "mock-key",
            api: "openai-completions",
            models: [
              {
                id: "mock-1",
                name: "Mock Model",
                reasoning: false,
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 8192,
              },
            ],
          },
        },
      }),
    );
    const serverLogTail = () => serverLog.join("").trim().split("\n").slice(-25).join("\n");
    const baseEnv = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      NODE_ENV: "production",
      LOG_DIR: logDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_APP_CONFIG_DIR: appConfigDir,
      PI_WARM_POOL: "off",
    };

    // 6. 起产物（与 Docker / install-web 的 node 回退一致：node server.js，cwd = 安装目录）。
    //    挑好的空闲端口在 listen 之前被别的进程抢走（EADDRINUSE，这台机器上偶发）
    //    不算失败：换一个端口重来，最多 3 次。
    const startedAt = Date.now();
    let startupError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      serverLog.length = 0;
      const port = await findFreePort();
      const token = `release-shape-${Date.now()}`;
      const env = { ...baseEnv, PORT: String(port), AUTH_TOKEN: token };
      server = spawn("node", ["server.js"], { cwd: stage, env, stdio: ["ignore", "pipe", "pipe"] });
      server.stdout.on("data", (chunk) => serverLog.push(chunk.toString()));
      server.stderr.on("data", (chunk) => serverLog.push(chunk.toString()));
      try {
        // 子进程一退出、或日志里出现 EADDRINUSE（服务端会带着这个异常继续活着），就别再等了
        await waitHttp(`http://127.0.0.1:${port}/`, READY_TIMEOUT_MS, () =>
          server.exitCode !== null ? true : serverLog.join("").includes("EADDRINUSE"),
        );
        startupError = null;
        wsUrl = `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`;
        break;
      } catch (error) {
        startupError = new Error(`${error.message}\n--- server output ---\n${serverLogTail()}`);
        if (!serverLog.join("").includes("EADDRINUSE")) break;
        console.log(`  ..   port ${port} was taken before listen, retrying (${attempt}/3)`);
        await stopStagedServer(server);
        server = null;
      }
    }
    if (startupError) throw startupError;
    ok("server answers HTTP", true, `${Date.now() - startedAt} ms`);

    ws = await connect(wsUrl);
    const rpc = makeRpc(ws);

    const created = await rpc("session.create", { projectPath: stage });
    const sessionId = created.result?.sessionId;
    const sessionPath = created.result?.sessionPath;
    ok("session.create", Boolean(sessionId && sessionPath));
    ok(
      "session file lands in the configured agent dir",
      Boolean(sessionPath && sessionPath.startsWith(agentDir + path.sep)),
    );

    const t0 = Date.now();
    const started = await rpc("agent.start", { sessionId, projectPath: stage, sessionPath });
    ok(
      "agent.start",
      !started.error && started.result?.status === "started",
      `${Date.now() - t0} ms`,
    );

    let available = [];
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const caps = await rpc("agent.getChannelCapabilities", { sessionId });
      available = Object.entries(caps.result?.channels ?? {})
        .filter(([, channel]) => channel.available === true)
        .map(([name]) => name);
      if (available.length >= 14) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // 14 = 13 个迁自 fork 的 channel + resume（run-resume，2026-11-30 新增）
    ok("14 bridge channels available", available.length === 14, available.sort().join(","));

    const ext = await rpc("agent.getExtensions", { sessionId });
    const extensions = ext.result?.extensions ?? [];
    // macOS 的系统临时目录是 /var → /private/var 的软链，上游报上来的 sourceInfo.path 是 realpath
    const extensionRoots = [
      path.join(stage, "extensions"),
      path.join(realpathSync(stage), "extensions"),
    ];
    const staged = extensions.filter((entry) =>
      extensionRoots.some((root) => entry.path.startsWith(root + path.sep)),
    );
    ok(
      "extension list = the staged extensions/",
      extensions.length === extensionDirs.length && staged.length === extensions.length,
      `${extensions.length} listed, ${extensionDirs.length} staged`,
    );
    const withTools = extensions.filter((entry) => entry.toolNames.length > 0);
    const bashExt = extensions.find((entry) =>
      entry.path.includes(`${path.sep}bash-ext${path.sep}`),
    );
    ok(
      "bundled extensions expose their tools",
      withTools.length >= 12,
      `${withTools.length} of ${extensions.length}`,
    );
    ok("bash-ext owns bash", Boolean(bashExt?.toolNames?.includes("bash")));

    const state = await rpc("agent.getState", { sessionId });
    ok(
      "agent.getState",
      state.result?.isStreaming === false && state.result?.permissionMode === "normal",
      `permissionMode=${state.result?.permissionMode}`,
    );

    const stopped = await rpc("agent.stop", { sessionId });
    ok("agent.stop", stopped.result?.ok === true);

    const log = serverLog.join("");
    const loadErrors = log
      .split("\n")
      .filter((line) =>
        /Extension path does not exist|Cannot find module|ERR_MODULE_NOT_FOUND|Cannot find package|failed to load extension|Extension error/i.test(
          line,
        ),
      );
    ok(
      "no extension load errors in the server log",
      loadErrors.length === 0,
      loadErrors.slice(0, 3).join(" | ").slice(0, 400),
    );
    ok(
      "no fork runtime in the staged node_modules",
      !existsSync(path.join(stage, "node_modules", "@dyyz1993", "pi-coding-agent")),
    );
  } finally {
    if (ws) ws.close();
    if (server && server.pid) {
      const pid = server.pid;
      console.log(`cleanup: staged server pid=${pid} ${await stopStagedServer(server)}`);
    }
    if (values.keep) console.log(`--keep: ${root}`);
    else rmSync(root, { recursive: true, force: true });
  }
  finished = true;
  console.log(`release-shape smoke: ${pass} ok, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

let finished = false;
// 兜底：事件循环在汇总打印之前就空了（某个 await 永远不会回来），node 会以 0 静默退出
process.on("beforeExit", () => {
  if (!finished) {
    console.error("release-shape smoke ended before the summary — a promise never settled");
  }
});

main().catch((error) => {
  finished = true;
  console.error(
    `release-shape smoke crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exit(2);
});
