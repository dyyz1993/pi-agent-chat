/**
 * 需求流水线实验：建一个一次性的环境（独立的项目副本 + 独立的 agent 目录 + 独立的 token），
 * 不碰真实的 ~/.pi/agent，也不碰任何真实项目。
 *
 * 用法（在仓库根目录）：
 *   bun scripts/requirements/lab-setup.ts --lab <目录> [--scenario main|lazy|conflict] [--mock <假模型地址>]
 *                                        [--project <目录>] [--inbox <文件>] [--title <文字>]
 *
 *   main      默认。三个入口的 6 条反馈：两条用户看得见的需求、一条内部需求、一个提问、两条重复。
 *   lazy      只放 1 条需求，执行 Agent 换成「偷懒的执行者」——看小模型验收抓不抓得到没干活的。
 *   conflict  只放 1 条需求；驱动脚本会在执行期间往主分支提交一处和它冲突的改动。
 *   --mock    模型指向测试用的假模型（零 token）；不带就走自建网关。
 *   --project 拿一个真实项目来试跑：把这个目录拷进实验环境代替示例商店（跳过 .git、node_modules 这些；
 *             传进来的应该是一份干净的副本，这里不碰原目录）。只能配 main 场景。
 *   --inbox   用自己的收件箱（JSONL，每行 source / who / at / text / trace）代替 lab/inbox.jsonl。
 *   --title   实验环境里第一次提交的说明（默认是示例商店的那句）。
 */

import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const labSrc = join(here, "lab");

const USAGE =
  "用法: bun scripts/requirements/lab-setup.ts --lab <目录> [--scenario main|lazy|conflict] [--mock <假模型地址>] [--project <目录>] [--inbox <文件>] [--title <文字>]";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const lab = arg("lab");
const scenario = arg("scenario") ?? "main";
const mock = arg("mock");
const projectSrc = arg("project");
const inboxFile = arg("inbox");
const title = arg("title") ?? "init: 商店前台示例项目";
if (!lab || !["main", "lazy", "conflict"].includes(scenario)) {
  console.error(USAGE);
  process.exit(2);
}
if (projectSrc && (scenario !== "main" || !existsSync(projectSrc))) {
  console.error("--project 只能配 main 场景，而且目录要存在。\n" + USAGE);
  process.exit(2);
}

const project = join(lab, "shop");
const agentDir = join(lab, "agent");

function run(command: string, args: string[], cwd: string): void {
  const proc = spawnSync(command, args, { cwd, encoding: "utf-8" });
  if (proc.status !== 0)
    throw new Error(`${command} ${args.join(" ")} 失败：${proc.stderr || proc.stdout}`);
}

// 拷项目时不带的东西：版本库、装出来的依赖、构建产物（真项目的副本里有这些）
const NOT_COPIED = new Set([".git", "node_modules", "dist", "build", "out", ".wrangler", ".next"]);

// 1. 项目：示例商店（或 --project 指定的真实项目副本）+ 机器人定义和流水线配置，一起提交进一个新的仓库
rmSync(project, { recursive: true, force: true });
mkdirSync(lab, { recursive: true });
cpSync(projectSrc ?? join(labSrc, "shop"), project, {
  recursive: true,
  filter: (src) => !NOT_COPIED.has(basename(src)),
});
const git = (...args: string[]) => run("git", args, project);
git("init", "-q", "-b", "main");
git("config", "user.name", projectSrc ? "lab-dev" : "shop-dev");
git("config", "user.email", projectSrc ? "lab@example.com" : "dev@example.com");

const agentsDir = join(project, ".pi", "agents");
mkdirSync(agentsDir, { recursive: true });
for (const file of readdirSync(join(repoRoot, "extensions", "requirements", "agents"))) {
  cpSync(join(repoRoot, "extensions", "requirements", "agents", file), join(agentsDir, file));
}
if (scenario === "lazy") {
  cpSync(join(labSrc, "extra-agents", "lazy-executor.md"), join(agentsDir, "lazy-executor.md"));
}

const model = mock ? "mock/mock-1" : undefined;
const models = mock
  ? { bot: model, executor: model }
  : { bot: "gateway/glm-5.3-flash", executor: "gateway/glm-5.4" };
writeFileSync(
  join(project, ".pi", "requirements.json"),
  JSON.stringify(
    {
      mainBranch: "main",
      limits: { jobs: 2, sessions: 2, workspaces: 3, from: "00:00", to: "23:59" },
      maxRework: 1,
      agents: scenario === "lazy" ? { executor: "偷懒的执行者" } : {},
      models,
    },
    null,
    2,
  ) + "\n",
);
git("add", "-A");
git("commit", "-q", "-m", title);

// 2. 独立的 agent 目录：只有模型配置，没有任何真实凭证
for (const dir of [agentDir, join(lab, "home"), join(lab, "app-config"), join(lab, "logs")]) {
  mkdirSync(dir, { recursive: true });
}
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
writeFileSync(
  join(agentDir, "models.json"),
  JSON.stringify(
    mock
      ? {
          providers: {
            mock: {
              baseUrl: `${mock}/v1`,
              apiKey: "mock-key",
              api: "openai-completions",
              models: [
                {
                  id: "mock-1",
                  name: "Mock Model",
                  reasoning: false,
                  input: ["text"],
                  cost: zeroCost,
                  contextWindow: 128000,
                  maxTokens: 8192,
                },
              ],
            },
          },
        }
      : {
          providers: {
            // 自建网关：真实 key 在网关服务端，这里随便填
            gateway: {
              baseUrl: "https://p.19930810.xyz:8443/g/group/https://api.z.ai/api/coding/paas/v4",
              apiKey: "anything",
              api: "openai-completions",
              models: [
                {
                  id: "glm-5.3-flash",
                  name: "GLM 5.3 Flash",
                  reasoning: false,
                  input: ["text"],
                  cost: zeroCost,
                  contextWindow: 200000,
                  maxTokens: 16384,
                },
                {
                  id: "glm-5.4",
                  name: "GLM 5.4",
                  reasoning: false,
                  input: ["text"],
                  cost: zeroCost,
                  contextWindow: 200000,
                  maxTokens: 32768,
                },
              ],
            },
          },
        },
    null,
    2,
  ) + "\n",
);
writeFileSync(join(agentDir, "settings.json"), "{}\n");
writeFileSync(join(lab, "token"), randomBytes(18).toString("hex"), { mode: 0o600 });

// 3. 收件箱：相当于需求收集机器人 / 社媒机器人把三个入口的反馈抓了回来
process.env.PI_CODING_AGENT_DIR = agentDir;
const { RequirementStore, loadConfig, storeDirFor } = await import(
  join(repoRoot, "extensions", "requirements", "store.ts")
);
const store = new RequirementStore(storeDirFor(project), project, loadConfig(project));
const all = readFileSync(inboxFile ?? join(labSrc, "inbox.jsonl"), "utf-8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const seeded = store.collect(scenario === "main" ? all : all.slice(0, 1));

console.log(
  JSON.stringify(
    {
      lab,
      project,
      projectSrc: projectSrc ?? "lab/shop（示例商店）",
      agentDir,
      scenario,
      inbox: seeded.map(
        (entry: { id: string; source: string; text: string }) =>
          `${entry.id} [${entry.source}] ${entry.text.slice(0, 24)}…`,
      ),
      botModel: models.bot,
      executorModel: models.executor,
      executorAgent: scenario === "lazy" ? "偷懒的执行者" : "执行者",
    },
    null,
    2,
  ),
);
