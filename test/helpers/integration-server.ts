/**
 * 集成 / e2e-llm 测试用的 app server：起真实的 `bun src/server.ts`，但运行环境全部隔离。
 *
 * 这里原先的做法是把用户真实的 `~/.pi/agent` 整个软链进隔离 HOME（"这样 CLI 能找到
 * models.json、auth.json、extensions"）。HOME 是隔离了，agent 目录却没有：每次全量测试，
 * `session/ready.test.ts` 都以仓库路径为项目起 7 个真实 CLI 会话，往那个真实的 agent
 * 目录里写会话存根和几千个 file-store 对象（实测一次 3380 个文件；用户真实的
 * `~/.pi/agent/sessions` 里躺着几百个没有消息的存根）。
 *
 * 现在的边界：
 *  - 资源只读借用：`extensions` / `skills` / `agents` / `prompts` 软链到真实 agent 目录；
 *  - 配置拷贝进来：`auth.json` / `models.json` / `models-store.json` / `settings.json` /
 *    `keybindings.json`——测试改了设置或刷新了凭据，也落不到用户的真实文件上；
 *  - 运行状态（sessions / file-store / projects / extensions-data / memory …）一律落在
 *    一次性目录里，随 tmpDir 删除。
 * HOME / PI_CODING_AGENT_DIR / PI_APP_CONFIG_DIR / LOG_DIR 四个都指到 tmpDir 下；隔离的
 * HOME 里 `~/.pi/agent` 也指向这个隔离的 agent 目录（app 侧按 HOME 找用户扩展目录）。
 *
 * 端口：省略 `port` 时自动挑空闲端口。指定端口被占用时直接报错，**不杀任何进程**
 * （旧实现 `lsof -ti:端口 | xargs kill -9` 会杀掉碰巧占着这个端口的任何东西）。
 */
import { spawn, type ChildProcess } from "child_process";
import { existsSync } from "fs";
import { chmod, copyFile, mkdir, rm, symlink } from "fs/promises";
import { createServer } from "net";
import { homedir, tmpdir } from "os";
import { join } from "path";
import WebSocket from "ws";
import {
  defaultTreeDependencies,
  descendantsOf,
  mergeRecorded,
  reapRecorded,
} from "../../src/shared/agent/upstream-backend/cli-session";

export interface TestServerConfig {
  /** 监听端口；省略时自动挑一个空闲端口 */
  port?: number;
  authToken: string;
  projectPath?: string;
  /** 追加 / 覆盖 server 进程的环境变量（TOKEN_USERS 等）；HOME / PI_* 四个仍由 helper 决定 */
  env?: Record<string, string>;
  /**
   * 复用上一次 startTestServer 的隔离目录（"server 重启"类测试：同一份 agent 目录 / 会话文件
   * 再起一个进程）。给了就不再建目录、不再拷配置。
   */
  tmpDir?: string;
  /**
   * 隔离 agent 目录搭好之后、server 进程起来之前跑一段（往 `<agentDir>/extensions/` 放一个测试扩展之类）。
   * server 启动就预热进程池，所以扩展必须在 spawn 之前落盘。
   */
  prepareAgentDir?: (agentDir: string) => Promise<void>;
}

export interface TestServerResult {
  proc: ChildProcess;
  tmpDir: string;
  port: number;
  wsUrl: string;
  /** 隔离出来的 PI_CODING_AGENT_DIR */
  agentDir: string;
}

export function resolvePiCliPath(): string {
  return process.env.PI_CLI_PATH || join(process.cwd(), "node_modules", ".bin", "pi");
}

export function hasPiCliPath(): boolean {
  return existsSync(resolvePiCliPath());
}

/** 从真实 agent 目录只读借用的资源目录 */
const BORROWED_RESOURCE_DIRS = ["extensions", "skills", "agents", "prompts"] as const;

/** 拷贝进隔离目录的配置文件（测试可能写它们，不能软链） */
const COPIED_CONFIG_FILES = [
  "auth.json",
  "models.json",
  "models-store.json",
  "settings.json",
  "keybindings.json",
] as const;

/** 用户真实的 agent 目录：只读它的资源与配置，别的什么都不碰 */
export function realAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

/**
 * 在 `agentDir` 里搭出隔离的 agent 目录。真实目录里没有的条目就跳过（CI 上没有
 * `~/.pi/agent` 时得到一个空的 agent 目录）。
 */
export async function materializeIsolatedAgentDir(agentDir: string, sourceDir: string) {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  for (const name of BORROWED_RESOURCE_DIRS) {
    const source = join(sourceDir, name);
    if (!existsSync(source)) continue;
    await symlink(source, join(agentDir, name), "junction");
  }
  for (const name of COPIED_CONFIG_FILES) {
    const source = join(sourceDir, name);
    if (!existsSync(source)) continue;
    await copyFile(source, join(agentDir, name));
  }
  // auth.json 里是凭据：这份拷贝只给本人读
  const authCopy = join(agentDir, "auth.json");
  if (existsSync(authCopy)) await chmod(authCopy, 0o600);
}

async function assertPortIsFree(port: number): Promise<void> {
  const probe = createServer();
  const inUse = await new Promise<boolean>((resolve) => {
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => resolve(false));
    });
  });
  if (inUse) {
    throw new Error(
      `Port ${port} is already in use. Nothing was killed — stop whatever listens on it yourself, ` +
        `or omit "port" so the test server picks a free one.`,
    );
  }
}

async function findFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const address = probe.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (port === 0) throw new Error("could not find a free port");
  return port;
}

/** 起测试 server 用的环境：继承 process.env，再把四个落盘位置全部指到 tmpDir 下（这四个不可被 extra 覆盖）。 */
export function buildTestServerEnv(options: {
  tmpDir: string;
  port: number;
  authToken: string;
  extra?: Record<string, string>;
}): Record<string, string> {
  const isolated = {
    PORT: String(options.port),
    AUTH_TOKEN: options.authToken,
    LOG_DIR: join(options.tmpDir, "logs"),
    HOME: join(options.tmpDir, "home"),
    PI_CODING_AGENT_DIR: join(options.tmpDir, "agent"),
    PI_APP_CONFIG_DIR: join(options.tmpDir, "app-config"),
    PI_CLI_PATH: resolvePiCliPath(),
  };
  // 测试 server 默认关掉预热池，避免每次测试额外拉起空闲的 pi CLI（专门测预热池的可经 extra.PI_WARM_POOL 覆盖）
  return {
    ...(process.env as Record<string, string>),
    PI_WARM_POOL: "off",
    ...(options.extra ?? {}),
    ...isolated,
  };
}

export async function startTestServer(config: TestServerConfig): Promise<TestServerResult> {
  const port = config.port ?? (await findFreePort());
  if (config.port !== undefined) await assertPortIsFree(config.port);

  const tmpDir = config.tmpDir ?? join(tmpdir(), `pi-test-${port}-${Date.now()}`);
  const isolatedHome = join(tmpDir, "home");
  const agentDir = join(tmpDir, "agent");
  if (!config.tmpDir) {
    // 空 HOME：pi-hooks 读 ~/.claude 下的 hooks 配置并在事件触发时执行命令，这里不能让它
    // 够得着用户真实的配置；hooks 类测试自己往这个 .claude 里写
    await mkdir(join(isolatedHome, ".claude"), { recursive: true });
    await mkdir(join(tmpDir, "app-config"), { recursive: true });
    await materializeIsolatedAgentDir(agentDir, realAgentDir());
    await mkdir(join(isolatedHome, ".pi"), { recursive: true });
    await symlink(agentDir, join(isolatedHome, ".pi", "agent"), "junction");
  }
  if (config.prepareAgentDir) await config.prepareAgentDir(agentDir);

  const wsUrl = `ws://localhost:${port}/ws?token=${config.authToken}`;
  const proc = spawn("bun", ["src/server.ts"], {
    cwd: process.cwd(),
    env: buildTestServerEnv({ tmpDir, port, authToken: config.authToken, extra: config.env }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const serverLog: string[] = [];
  proc.stdout?.on("data", (d: Buffer) => serverLog.push(`[stdout] ${d.toString().trim()}`));
  proc.stderr?.on("data", (d: Buffer) => serverLog.push(`[stderr] ${d.toString().trim()}`));

  proc.on("exit", (code) => {
    serverLog.push(`[exit] code=${code}`);
  });

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      const log = serverLog.join("\n");
      reject(new Error(`Server startup timeout (port ${port})\nServer log:\n${log}`));
    }, 30000);

    const check = () => {
      if (proc.exitCode !== null) {
        clearTimeout(timeout);
        const log = serverLog.join("\n");
        reject(
          new Error(`Server exited prematurely with code ${proc.exitCode}\nServer log:\n${log}`),
        );
        return;
      }
      const ws = new WebSocket(wsUrl);
      ws.on("open", () => {
        clearTimeout(timeout);
        ws.close();
        resolve();
      });
      ws.on("error", () => {
        setTimeout(check, 500);
      });
    };
    setTimeout(check, 1000);
  });

  return { proc, tmpDir, port, wsUrl, agentDir };
}

export async function stopTestServer(result: TestServerResult): Promise<void> {
  const { proc, tmpDir } = result;
  const treeDeps = defaultTreeDependencies();
  const descendants = new Map<number, string>();
  if (proc.exitCode === null && proc.signalCode === null) {
    // 退出前先记下 server 的子进程树（pi CLI 等）；即使 server 被 SIGKILL 或优雅退出漏掉，也能按 PID 兜底清干净
    if (treeDeps && typeof proc.pid === "number") {
      try {
        mergeRecorded(descendants, descendantsOf(proc.pid, await treeDeps.tree()));
      } catch {
        // best effort
      }
    }
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 5000);
      proc.on("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  if (treeDeps && descendants.size > 0) {
    await reapRecorded(descendants, treeDeps.reap).catch(() => {});
  }
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
