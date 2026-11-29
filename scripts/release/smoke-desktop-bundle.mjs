#!/usr/bin/env node
/**
 * 自包含桌面包的冒烟（scripts/build-desktop.sh --smoke 调用）：把 .app 拷到仓库外的临时目录，
 * 按最终用户的样子起一遍——PATH 里故意不放任何 node（证明用的是包里的 node），HOME /
 * PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR 全指一次性目录（不碰用户的 ~/.pi），预先写好一个
 * 打开的标签页让 app 启动后自动起会话。
 *
 * 断言：
 *  - 主进程日志出现 `app root -> <copy>/Contents/Resources/app/runtime (bundled runtime)`；
 *  - CLI 子进程的命令行是包里的 cli.js，`-e` 清单全部指向包里的 extensions/，且不含仓库路径；
 *  - CLI 子进程的可执行文件是包里的 node；
 *  - 会话到达 `status:"started"`；
 *  - 主进程日志确认 GC 标记线程已降到 1 个（bun 并行 GC 的崩溃缓解，desktop-launch-env.mjs）；
 *  - 结束按 PID 清理，SIGKILL 兜底，无残留子进程；临时目录删除。
 *  - 页面把 RPC 挂到了本机回环 socket 上，并且双向都走通了（Electrobun 的 postMessage 桥在
 *    1.13.1 里缓冲 1 秒就释放，不能当主路，见 src/gateway/desktop-ipc-socket.ts）。
 *
 * `--in-place`：不拷贝、不查自包含那几条，只给 dev 包用（dev 包只能在仓库里跑）。
 *
 * 用法：node scripts/release/smoke-desktop-bundle.mjs <path/to/PiAgentChat*.app> [--keep] [--in-place]
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const appArg = process.argv[2];
const keep = process.argv.includes("--keep");
const inPlace = process.argv.includes("--in-place");
if (!appArg || !existsSync(appArg)) {
  console.error("usage: node scripts/release/smoke-desktop-bundle.mjs <PiAgentChat*.app> [--keep] [--in-place]");
  process.exit(2);
}

const results = [];
const ok = (label, pass, detail = "") => {
  results.push({ label, pass });
  console.log(`${pass ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
};

const work = mkdtempSync(join(tmpdir(), "pi-desktop-bundle-smoke-"));
const appCopy = inPlace ? resolve(appArg) : join(work, "PiAgentChat-smoke.app");
const dirs = {
  home: join(work, "home"),
  agent: join(work, "agent"),
  appConfig: join(work, "app-config"),
  project: join(work, "project"),
};
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

try {
  if (!inPlace) cpSync(resolve(appArg), appCopy, { recursive: true });
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dirs.project, "README.md"), "# desktop bundle smoke\n");
  writeFileSync(
    join(dirs.appConfig, "config.json"),
    JSON.stringify({
      openTabs: [{ id: "tab-smoke", name: "project", path: dirs.project }],
      activeTabId: "tab-smoke",
    }),
  );
  // 主进程按 import.meta.url 解析路径，macOS 上临时目录的符号链接会被还原成 /private/var/…
  const runtimePath = join(appCopy, "Contents", "Resources", "app", "runtime");
  // 包里没有运行时时 realpathSync 会抛错；这种情况留给下面的断言去报
  const runtimeDir = existsSync(runtimePath) ? realpathSync(runtimePath) : runtimePath;
  const bundledNode = join(runtimeDir, "node", "bin", "node");
  let bundledNodeVersion = [0, 0];
  if (!inPlace) {
    ok("bundle carries a self-contained runtime", existsSync(join(runtimeDir, "package.json")), runtimeDir);
    if (existsSync(bundledNode)) {
      bundledNodeVersion = execFileSync(bundledNode, ["-v"], { encoding: "utf8" })
        .trim()
        .replace(/^v/, "")
        .split(".")
        .map(Number);
    }
    ok(
      "bundle carries node >= 22.19",
      bundledNodeVersion[0] > 22 || (bundledNodeVersion[0] === 22 && bundledNodeVersion[1] >= 19),
      bundledNodeVersion.join("."),
    );
  }

  const macosDir = join(appCopy, "Contents", "MacOS");
  const child = spawn(join(macosDir, "bun"), ["../Resources/main.js"], {
    cwd: macosDir,
    env: {
      // 故意不放 node：CLI 子进程只能用包里的（dev 包靠 PATH 里的 node）
      PATH: inPlace ? process.env.PATH : "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: dirs.home,
      PI_CODING_AGENT_DIR: dirs.agent,
      PI_APP_CONFIG_DIR: dirs.appConfig,
      PI_WARM_POOL: "off",
      // 直接起 bun 不经过 launcher，Info.plist 的 LSEnvironment 到不了这里；按最终用户的样子带上
      // （scripts/release/desktop-launch-env.mjs）
      BUN_JSC_numberOfGCMarkers: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => {
    log += chunk;
  });
  child.stderr.on("data", (chunk) => {
    log += chunk;
  });

  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !/"status":"started"/.test(log) && child.exitCode === null) {
    await sleep(250);
  }
  const cliPids = [...new Set([...log.matchAll(/CLI ready \{[^\n]*?"pid":(\d+)/g)].map((m) => Number(m[1])))];

  ok("session reached started", /"status":"started"/.test(log));
  const cliLine = log.split("\n").find((line) => line.includes("CLI ready")) ?? "";
  const cliArgs = /"args":"((?:[^"\\]|\\.)*)"/.exec(cliLine)?.[1] ?? "";
  if (!inPlace) {
    ok("app root is the bundled runtime", log.includes(`app root -> ${runtimeDir} (bundled runtime)`));
    ok("CLI is the bundled cli.js", cliLine.includes(`${runtimeDir}/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`));
    // 预览会在半截路径处截断：只核对以 /index.ts 结尾的完整条目
    const extArgs = [...cliArgs.matchAll(/-e (\S+)/g)]
      .map((m) => m[1])
      .filter((p) => p.endsWith("/index.ts"));
    // 日志里的 args 是截断的预览，只能核对看得见的那几条
    ok(
      "every complete -e points into the bundle",
      extArgs.length > 0 && extArgs.every((p) => p.startsWith(`${runtimeDir}/extensions/`)),
      `${extArgs.length} visible: ${extArgs.map((p) => p.replace(runtimeDir, "<runtime>")).join(" ")}`.slice(0, 300),
    );
    ok("no repository path leaks into the launch", cliArgs && !cliArgs.includes(repoRoot) && !log.includes(`app root -> ${repoRoot}`));
    // 上游 CLI 会把进程标题改成 "pi"，ps 的 comm/args 都看不到 node 路径；用 lsof 的 txt 段拿可执行文件
    const cliExe = cliPids
      .map((pid) => {
        try {
          return execFileSync("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { encoding: "utf8" })
            .split("\n")
            .find((line) => line.startsWith("n/"))
            ?.slice(1)
            .trim();
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
    ok(
      "CLI child runs on the bundled node",
      cliExe.length > 0 && cliExe.every((exe) => exe.startsWith(join(runtimeDir, "node", "bin", "node"))),
      cliExe.join(" "),
    );
  }
  const loadErrors = log.split("\n").filter((line) => /Failed to load extension|Cannot find module/.test(line));
  ok("no extension load errors", loadErrors.length === 0, loadErrors[0]?.slice(0, 160));
  ok("bun GC markers limited to 1 (parallel GC crash mitigation)", log.includes("Bun GC markers limited to 1"));

  const started = /"status":"started"/.test(log);
  if (!started) {
    // 失败时把主进程日志里非 CEF 调试的前几行亮出来，省得再手工复现
    console.log("--- app log (first lines, CEF debug filtered) ---");
    for (const line of log.split("\n").filter((line) => line && !/DEBUG|Initialized webview|CEF\)|CEF:/.test(line)).slice(0, 25)) {
      console.log(line.replace(appCopy, "<app>").replace(work, "<work>").slice(0, 220));
    }
    console.log(`app exit: code=${child.exitCode} signal=${child.signalCode}`);
  }

  child.kill("SIGTERM");
  for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250);
  if (child.exitCode === null) child.kill("SIGKILL");
  await sleep(1500);
  const alive = cliPids.filter((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  ok("no leftover CLI children", alive.length === 0, `${cliPids.length} seen`);
  // 页面把 RPC 挂到了回环 socket 上、双向都走通了；断开那行带总数（进程被 SIGTERM 直接带走时可能没有）
  const ipcClosed = /Desktop IPC socket: renderer disconnected (\{[^\n]*\})/.exec(log)?.[1] ?? "";
  const framesIn = Number(/"framesIn":(\d+)/.exec(ipcClosed)?.[1] ?? 0);
  const framesOut = Number(/"framesOut":(\d+)/.exec(ipcClosed)?.[1] ?? 0);
  ok("renderer attached to the loopback IPC socket", log.includes("Desktop IPC socket: renderer attached"));
  ok(
    "RPC frames went both ways over the loopback socket",
    log.includes("Desktop IPC socket: first renderer → bun frame received") &&
      log.includes("Desktop IPC socket: first bun → renderer frame pushed"),
    ipcClosed ? `in=${framesIn} out=${framesOut}` : "no disconnect line",
  );
  if (keep) console.log(`kept: ${work}`);
} catch (err) {
  ok("smoke ran without exceptions", false, err instanceof Error ? err.message : String(err));
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.pass);
console.log(failed.length === 0 ? `desktop bundle smoke: ${results.length} ok` : `desktop bundle smoke: ${failed.length} FAILED of ${results.length}`);
process.exit(failed.length === 0 ? 0 : 1);
