/**
 * @vitest-environment node
 *
 * 零 token 走完整条需求流水线：隔离的真 app server + 真的 CLI 子进程 + 剧本假模型。
 * 验证的是接线——智能体的工具白名单、总控派活、子会话回报把总控叫醒、验收、合并、回收隔离空间、发版打 tag。
 * 判断类的事情在假模型里是写死的，所以这里证明不了"判断准不准"（那要看真实模型的实验）。
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { drive } from "../../../../scripts/requirements/lib/driver.ts";
import {
  RequirementStore,
  loadConfig,
  storeDirFor,
} from "../../../../extensions/requirements/store.ts";
import {
  startTestServer,
  stopTestServer,
  type TestServerResult,
} from "../../../helpers/integration-server";
import { pointAgentDirAtMock } from "../../../helpers/mock-model";
import {
  startRequirementsFakeModel,
  type RequirementsFakeModel,
} from "../../../helpers/requirements-fake-model";

const repoRoot = process.cwd();
const labSrc = join(repoRoot, "scripts", "requirements", "lab");
const authToken = "requirements-live-token";

let root = "";
let server: TestServerResult | undefined;
let fake: RequirementsFakeModel | undefined;

function git(cwd: string, args: string[]): string {
  const proc = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
  return proc.stdout.trim();
}

// 示例商店 + 机器人定义 + 流水线配置，提交成一个新仓库，再把收件箱塞满（要先设好 PI_CODING_AGENT_DIR）
function seedProject(project: string): void {
  cpSync(join(labSrc, "shop"), project, { recursive: true });
  git(project, ["init", "-q", "-b", "main"]);
  git(project, ["config", "user.name", "shop-dev"]);
  git(project, ["config", "user.email", "dev@example.com"]);
  mkdirSync(join(project, ".pi", "agents"), { recursive: true });
  for (const file of readdirSync(join(repoRoot, "extensions", "requirements", "agents"))) {
    cpSync(
      join(repoRoot, "extensions", "requirements", "agents", file),
      join(project, ".pi", "agents", file),
    );
  }
  writeFileSync(
    join(project, ".pi", "requirements.json"),
    JSON.stringify({
      limits: { jobs: 2 },
      models: { bot: "mock/mock-1", executor: "mock/mock-1" },
    }),
  );
  git(project, ["add", "-A"]);
  git(project, ["commit", "-q", "-m", "init"]);
  const store = new RequirementStore(storeDirFor(project), project, loadConfig(project));
  const inbox = readFileSync(join(labSrc, "inbox.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(store.collect(inbox)).toHaveLength(6);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "pi-requirements-live-"));

  fake = await startRequirementsFakeModel();
  server = await startTestServer({ authToken });
  pointAgentDirAtMock(server.agentDir, fake.baseUrl);

  process.env.PI_CODING_AGENT_DIR = server.agentDir;
  seedProject(join(root, "shop"));
}, 120_000);

afterAll(async () => {
  delete process.env.PI_CODING_AGENT_DIR;
  if (server) await stopTestServer(server);
  await fake?.close();
  rmSync(root, { recursive: true, force: true });
});

describe("requirements pipeline, end to end with a scripted model", () => {
  it("takes three requirements from the inbox to a release without a human in the loop except the acceptance", async () => {
    const project = join(root, "shop");
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const evidence = join(root, "evidence");
    let result;
    try {
      result = await drive({
        project,
        agentDir: server!.agentDir,
        url: `ws://localhost:${server!.port}`,
        token: authToken,
        evidence,
        quietMs: 5000,
        tickTimeoutMs: 300_000,
        maxTicks: 8,
        log: (line) => console.log("[drive]", line),
      });
    } catch (error) {
      console.error(readFileSync(join(evidence, "timeline.jsonl"), "utf-8"));
      throw error;
    }
    expect(previousAgentDir).toBe(server!.agentDir);

    // 三条需求都发了版；收件箱里一个提问被丢弃、两条重复并进了已有需求
    const byStatus = result.requirements.reduce<Record<string, number>>(
      (out, r) => ({ ...out, [r.status]: (out[r.status] ?? 0) + 1 }),
      {},
    );
    expect(byStatus).toEqual({ released: 3 });
    expect(result.requirements.find((r) => r.id === "REQ-1")?.rawCount).toBe(3);
    for (const r of result.requirements.filter((x) => x.status === "released")) {
      expect(r.needsUser).toBe(true);
      expect(r.verdict).toContain("通过");
      expect(r.merge).toBeTruthy();
      expect(r.release).toBeTruthy();
      expect(r.history.join("\n")).toContain("验收通过，同意合并（我看了，可以合并）");
    }

    // 每个角色都真的出场了
    const roles = new Set(fake!.decisions.map((d) => d.role));
    for (const role of ["intake", "coordinator", "executor", "acceptance", "release"])
      expect(roles.has(role)).toBe(true);
    // 剧本里 REQ-3 的执行 Agent 第一次只回报不提交：验收机器人看了分支、判不通过，返工要求把空闲的它叫醒，
    // 它真做了再回报，第二次验收通过——返工这一段也真的走到了
    const third = result.requirements.find((r) => r.id === "REQ-3");
    expect(third?.reworks).toBe(1);
    expect(third?.history.join("\n")).toContain("小模型验收：不通过");
    expect(third?.history.join("\n")).toContain("把返工要求发回执行 Agent");
    expect(result.usage.toolErrors).toBe(0);
    // 权限由总控的档位继承：整条流水线没有向用户要过任何批准
    expect(result.usage.userAsks).toBe(0);

    // 主分支：3 次合并 + 发版 tag；隔离空间都回收了
    const log = git(project, ["log", "--oneline", "--graph", "--all", "--date-order"]);
    expect(log.match(/Merge branch 'req\//g)).toHaveLength(3);
    expect(git(project, ["tag"])).toBe("v1.0.0");
    // 隔离空间都回收了：仓库下只剩主检出
    expect(git(project, ["worktree", "list"]).split("\n")).toHaveLength(1);
    const store = new RequirementStore(storeDirFor(project), project, loadConfig(project));
    expect(store.listInbox("new")).toEqual([]);
    expect(store.listInbox("done")).toHaveLength(5);
    expect(store.listInbox("dropped")).toHaveLength(1);

    // 需求文档留了证
    const doc = readFileSync(join(root, "evidence", "需求文档", "REQ-1.md"), "utf-8");
    expect(doc).toContain("## 原始反馈");
    expect(doc).toContain("## 移交文档");
    expect(doc).toContain("## 你的决定");
    expect(doc).not.toMatch(/undefined|NaN|\[object/);
  }, 600_000);

  it("stops before the release when asked to, and marks every place the pipeline waited for the user", async () => {
    const project = join(root, "shop-hold");
    seedProject(project);
    const decisionsBefore = fake!.decisions.length;
    const evidence = join(root, "evidence-hold");
    // CI 上这台机器很忙，子会话冷启动会超过「安静」的判定：多给几轮巡检和几秒安静
    let result;
    try {
      result = await drive({
        project,
        agentDir: server!.agentDir,
        url: `ws://localhost:${server!.port}`,
        token: authToken,
        evidence,
        quietMs: 8000,
        tickTimeoutMs: 300_000,
        maxTicks: 12,
        stopBeforeRelease: true,
        log: (line) => console.log("[drive-hold]", line),
      });
    } catch (error) {
      console.error(readFileSync(join(evidence, "timeline.jsonl"), "utf-8"));
      throw error;
    }

    // 做完的需求合进了主干，但没发版：没有 tag，发版机器人一次都没被叫到
    expect(result.requirements.map((r) => `${r.id}:${r.status}`).join(" ")).toBe(
      "REQ-1:done REQ-2:done REQ-3:done",
    );
    for (const r of result.requirements) {
      expect(r.release).toBeNull();
      expect(r.merge).toBeTruthy();
    }
    expect(git(project, ["tag"])).toBe("");
    expect(fake!.decisions.slice(decisionsBefore).some((d) => d.role === "release")).toBe(false);

    // 时间线把「停下来等人」的地方标出来了：三条需求各停过一次等验收，同一条不重复记
    const timeline = readFileSync(join(evidence, "timeline.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; text: string });
    expect(timeline.filter((row) => row.kind === "要你出手")).toHaveLength(3);
    expect(timeline.filter((row) => row.kind === "用户决定")).toHaveLength(3);
    expect(timeline.some((row) => row.kind === "步骤" && row.text.includes("停在发版前"))).toBe(
      true,
    );
  }, 600_000);
});
