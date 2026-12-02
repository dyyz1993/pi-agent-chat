/**
 * @vitest-environment node
 *
 * `test/helpers/integration-server.ts` 的隔离边界单测。
 *
 * 这个 helper 原先把用户真实的 `~/.pi/agent` 整个软链进隔离 HOME：HOME 隔离了，
 * agent 目录没有。`session/ready.test.ts` 每次全量都以仓库路径起 7 个真实 CLI 会话，
 * 会话存根和几千个 file-store 对象全写进那个真实目录（实测一次 3380 个文件）。这里
 * 用一个假的"真实 agent 目录"验证新的边界：资源只读借用、配置拷贝、状态目录落在外面，
 * 以及起 server 的环境变量四个落盘位置都在 tmpDir 下、压得过环境里已有的值。
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildTestServerEnv,
  materializeIsolatedAgentDir,
  realAgentDir,
} from "../../helpers/integration-server";

const workDirs: string[] = [];

function makeDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-integration-server-${label}-`));
  workDirs.push(dir);
  return dir;
}

/** 一个缩小的"真实 agent 目录"：有资源、有配置、也有用户自己的运行状态 */
function makeFakeRealAgentDir() {
  const source = path.join(makeDir("real-agent"), "agent");
  for (const dir of ["extensions", "skills", "sessions/--some-project--", "file-store/ab/cd"]) {
    mkdirSync(path.join(source, dir), { recursive: true });
  }
  writeFileSync(path.join(source, "extensions", "user-ext.ts"), "// user extension\n");
  mkdirSync(path.join(source, "skills", "demo"), { recursive: true });
  writeFileSync(path.join(source, "skills", "demo", "SKILL.md"), "---\nname: demo\n---\n");
  writeFileSync(path.join(source, "auth.json"), '{"mock":{"key":"secret"}}\n', { mode: 0o600 });
  writeFileSync(path.join(source, "settings.json"), '{"theme":"dark"}\n');
  writeFileSync(
    path.join(source, "sessions", "--some-project--", "real-session.jsonl"),
    '{"type":"session"}\n',
  );
  writeFileSync(path.join(source, "file-store", "ab", "cd", "object"), "user snapshot\n");
  return source;
}

const isSymlink = (target: string) => lstatSync(target).isSymbolicLink();

afterEach(() => {
  for (const dir of workDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("materializeIsolatedAgentDir", () => {
  it("borrows resources by symlink but copies config files", async () => {
    const source = makeFakeRealAgentDir();
    const isolated = path.join(makeDir("isolated"), "agent");

    await materializeIsolatedAgentDir(isolated, source);

    expect(isSymlink(path.join(isolated, "extensions"))).toBe(true);
    expect(isSymlink(path.join(isolated, "skills"))).toBe(true);
    expect(readFileSync(path.join(isolated, "skills", "demo", "SKILL.md"), "utf8")).toContain(
      "name: demo",
    );
    for (const name of ["auth.json", "settings.json"]) {
      expect(isSymlink(path.join(isolated, name)), `${name} must not be a symlink`).toBe(false);
    }
    expect(readFileSync(path.join(isolated, "auth.json"), "utf8")).toBe(
      readFileSync(path.join(source, "auth.json"), "utf8"),
    );
    expect(readFileSync(path.join(isolated, "settings.json"), "utf8")).toBe(
      readFileSync(path.join(source, "settings.json"), "utf8"),
    );
  });

  it("keeps the copied credentials private", async () => {
    const source = makeFakeRealAgentDir();
    const isolated = path.join(makeDir("isolated"), "agent");

    await materializeIsolatedAgentDir(isolated, source);

    expect(statSync(path.join(isolated, "auth.json")).mode & 0o777).toBe(0o600);
  });

  it("starts with no runtime state of the user and never writes through to the real dir", async () => {
    const source = makeFakeRealAgentDir();
    const before = readdirSync(source).sort();
    const isolated = path.join(makeDir("isolated"), "agent");

    await materializeIsolatedAgentDir(isolated, source);

    // 隔离目录本身是普通目录，不是指向真实目录的软链
    expect(isSymlink(isolated)).toBe(false);
    expect(readdirSync(isolated).sort()).toEqual([
      "auth.json",
      "extensions",
      "settings.json",
      "skills",
    ]);
    // 用户自己的会话和快照没有带进来
    expect(readdirSync(path.join(source, "sessions", "--some-project--"))).toEqual([
      "real-session.jsonl",
    ]);

    // 测试在隔离目录里"跑出"的状态
    mkdirSync(path.join(isolated, "sessions", "--some-project--"), { recursive: true });
    writeFileSync(
      path.join(isolated, "sessions", "--some-project--", "test-session.jsonl"),
      "{}\n",
    );
    writeFileSync(path.join(isolated, "settings.json"), '{"theme":"light"}\n');

    expect(readdirSync(path.join(source, "sessions", "--some-project--"))).toEqual([
      "real-session.jsonl",
    ]);
    expect(readFileSync(path.join(source, "settings.json"), "utf8")).toBe('{"theme":"dark"}\n');
    expect(readdirSync(source).sort()).toEqual(before);
  });

  it("skips whatever the real agent dir does not have", async () => {
    const source = path.join(makeDir("empty-agent"), "agent");
    mkdirSync(source, { recursive: true });
    const isolated = path.join(makeDir("isolated"), "agent");

    await materializeIsolatedAgentDir(isolated, source);

    expect(isSymlink(isolated)).toBe(false);
    expect(readdirSync(isolated)).toEqual([]);
  });
});

describe("buildTestServerEnv", () => {
  it("points every on-disk location at the tmp dir and overrides the ambient environment", () => {
    const tmpDir = makeDir("server");
    const previous = {
      HOME: process.env.HOME,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
      PI_APP_CONFIG_DIR: process.env.PI_APP_CONFIG_DIR,
    };
    try {
      // 模拟"环境里已经有一个 agent 目录"（worktree 的 .env 或开发者自己 export 的）
      process.env.HOME = path.join(tmpDir, "ambient-home");
      process.env.PI_CODING_AGENT_DIR = path.join(tmpDir, "ambient-agent");
      delete process.env.PI_APP_CONFIG_DIR;

      const env = buildTestServerEnv({ tmpDir, port: 3999, authToken: "t0ken" });

      expect(env.HOME).toBe(path.join(tmpDir, "home"));
      expect(env.PI_CODING_AGENT_DIR).toBe(path.join(tmpDir, "agent"));
      expect(env.PI_APP_CONFIG_DIR).toBe(path.join(tmpDir, "app-config"));
      expect(env.LOG_DIR).toBe(path.join(tmpDir, "logs"));
      expect(env.PORT).toBe("3999");
      expect(env.AUTH_TOKEN).toBe("t0ken");
      expect(env.PI_WARM_POOL).toBe("off");

      const warmOn = buildTestServerEnv({
        tmpDir,
        port: 3999,
        authToken: "t0ken",
        extra: { PI_WARM_POOL: "on" },
      });
      expect(warmOn.PI_WARM_POOL).toBe("on");
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("realAgentDir", () => {
  it("names the user's agent dir without touching it", () => {
    expect(realAgentDir()).toBe(path.join(process.env.HOME ?? "", ".pi", "agent"));
  });
});
