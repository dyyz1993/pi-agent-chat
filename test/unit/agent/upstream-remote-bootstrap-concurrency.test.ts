/**
 * bootstrap 上传的并发去重：同一台机器、同一份内容同时只传一次。
 * 2026-12-01 xyz-mac 真机验收：恢复流程给远程项目 tab 建的空会话和首页新会话同时 `agent.start`，两个 scp 往同一个
 * `upload.tgz.uploading` 里写，远端 `tar` 解到半个包（"Damaged tar archive"）→ 其中一个会话起不来、
 * 界面显示 Remote connection lost。
 *
 * 命令执行经 options.exec 注入（vi.mock 对这个模块里的 node:child_process 不生效，真跑 ssh 会去连 user@remote-host）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bootstrapUpstreamRemoteChild,
  inflightBootstrapCount,
  type BootstrapExec,
} from "../../../src/sandbox/upstream-remote-bootstrap";

interface FakeRemote {
  exec: BootstrapExec;
  calls: Array<{ cmd: string; args: string[] }>;
  /** scp 要"传多久"：期间第二个调用会进来 */
  scpDelayMs: number;
  /** 接下来几次 scp 失败 */
  scpFailures: number;
}

function makeFakeRemote(): FakeRemote {
  const remote: FakeRemote = {
    calls: [],
    scpDelayMs: 40,
    scpFailures: 0,
    exec: async (cmd, args) => {
      remote.calls.push({ cmd, args });
      const joined = args.join(" ");
      if (cmd === "ssh" && joined.includes("--version")) return "v22.23.1\n";
      // ready 检查：远端还没就位（解包那条命令也带 .content-sha256，但它是 tar xzf 开头）
      if (cmd === "ssh" && joined.includes(".content-sha256") && !joined.includes("tar xzf")) {
        throw new Error("not ready");
      }
      if (cmd === "scp") {
        if (remote.scpFailures > 0) {
          remote.scpFailures -= 1;
          throw new Error("scp: connection reset");
        }
        await new Promise((resolve) => setTimeout(resolve, remote.scpDelayMs));
      }
      return "";
    },
  };
  return remote;
}

function makeFakePackageTree(root: string): string {
  const pkgDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.7.0",
      engines: { node: ">=22.19.0" },
    }),
  );
  writeFileSync(join(pkgDir, "dist", "cli.js"), "");
  return pkgDir;
}

describe("bootstrapUpstreamRemoteChild concurrency", () => {
  let root: string;
  let remote: FakeRemote;
  let options: {
    target: string;
    remoteShell: string;
    remoteRuntimeDir: string;
    localUpstreamPackageDir: string;
    localExtensionsDir: string;
    remoteNodePath: string;
    exec: BootstrapExec;
  };

  const callsOf = (predicate: (call: { cmd: string; args: string[] }) => boolean) =>
    remote.calls.filter(predicate).length;
  const scpCalls = () => callsOf((c) => c.cmd === "scp");
  const extractCalls = () => callsOf((c) => c.cmd === "ssh" && c.args.join(" ").includes("tar xzf"));
  const readyChecks = () =>
    callsOf(
      (c) =>
        c.cmd === "ssh" &&
        c.args.join(" ").includes(".content-sha256") &&
        !c.args.join(" ").includes("tar xzf"),
    );

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-bootstrap-race-"));
    remote = makeFakeRemote();
    const extensionsDir = join(root, "extensions");
    mkdirSync(join(extensionsDir, "_host"), { recursive: true });
    writeFileSync(join(extensionsDir, "_host", "index.ts"), "");
    options = {
      target: "user@remote-host",
      remoteShell: "sh -lc",
      remoteRuntimeDir: "~/.pi/agent/remote-runtime",
      localUpstreamPackageDir: makeFakePackageTree(root),
      localExtensionsDir: extensionsDir,
      remoteNodePath: "node",
      exec: remote.exec,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("uploads once when two starts race for the same target + content", async () => {
    const [first, second] = await Promise.all([
      bootstrapUpstreamRemoteChild(options),
      bootstrapUpstreamRemoteChild(options),
    ]);
    expect(first.uploaded).toBe(true);
    expect(second.uploaded).toBe(true);
    expect(second.sha256).toBe(first.sha256);
    // 只有一次 scp、一次解包；ready 检查各做各的（便宜，且都发生在就位之前）
    expect(scpCalls()).toBe(1);
    expect(extractCalls()).toBe(1);
    expect(readyChecks()).toBe(2);
    expect(inflightBootstrapCount()).toBe(0);
  });

  it("forgets a failed upload so the next start retries instead of waiting on nothing", async () => {
    remote.scpFailures = 1;
    const results = await Promise.allSettled([
      bootstrapUpstreamRemoteChild(options),
      bootstrapUpstreamRemoteChild(options),
    ]);
    // 两个等的是同一次传输：一起失败（调用方各自报错，用户看到的是启动失败而不是挂死）
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(inflightBootstrapCount()).toBe(0);

    const retried = await bootstrapUpstreamRemoteChild(options);
    expect(retried.uploaded).toBe(true);
    expect(scpCalls()).toBe(2);
  });

  it("does not share one target's upload with another target", async () => {
    const other = { ...options, target: "user@other-host" };
    const [a, b] = await Promise.all([
      bootstrapUpstreamRemoteChild(options),
      bootstrapUpstreamRemoteChild(other),
    ]);
    expect(a.uploaded).toBe(true);
    expect(b.uploaded).toBe(true);
    expect(scpCalls()).toBe(2);
    expect(extractCalls()).toBe(2);
  });
});
