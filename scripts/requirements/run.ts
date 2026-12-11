/**
 * 需求流水线实验的命令行入口：连上 app server，代替定时任务叫醒机器人、代替用户做验收决定，并留证。
 * 实际逻辑在 lib/driver.ts（集成测试也用它）。
 *
 * 用法（PI_CHAT_TOKEN 只从环境变量来，不打印、不落盘）：
 *   bun scripts/requirements/run.ts --lab <目录> --url ws://127.0.0.1:<端口> [--evidence <目录>] [--scenario main|lazy|conflict] [--max-ticks 14] [--stop-before-release]
 *   --stop-before-release  跑到发版前就停（不叫发版机器人）：拿真项目试跑、又不想真发版时用。
 *   <目录>/shop 是实验环境里的项目：默认是示例商店，lab-setup.ts 带 --project 时是那个项目的副本。
 */

import { join } from "node:path";

import { drive } from "./lib/driver.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function required(name: string): string {
  const value = arg(name);
  if (!value) {
    console.error(
      `缺少 --${name}。用法: bun scripts/requirements/run.ts --lab <目录> --url ws://127.0.0.1:<端口> [--evidence <目录>]`,
    );
    process.exit(2);
  }
  return value;
}

const lab = required("lab");
const token = process.env.PI_CHAT_TOKEN ?? "";
if (!token) {
  console.error("缺少环境变量 PI_CHAT_TOKEN（app server 的 AUTH_TOKEN）。");
  process.exit(2);
}
const scenario = arg("scenario");
if (scenario && !["main", "lazy", "conflict"].includes(scenario)) {
  console.error("--scenario 只能是 main / lazy / conflict");
  process.exit(2);
}

const result = await drive({
  project: join(lab, "shop"),
  agentDir: join(lab, "agent"),
  url: required("url"),
  token,
  evidence: arg("evidence") ?? join(lab, "evidence"),
  scenario: (scenario as "main" | "lazy" | "conflict" | undefined) ?? "main",
  maxTicks: arg("max-ticks") ? Number(arg("max-ticks")) : undefined,
  quietMs: arg("quiet-ms") ? Number(arg("quiet-ms")) : undefined,
  tickEveryMs: arg("tick-every-ms") ? Number(arg("tick-every-ms")) : undefined,
  stopBeforeRelease: process.argv.includes("--stop-before-release"),
  log: (line) => console.log(line),
});

for (const session of result.sessions) {
  console.log(
    `- ${session.label.padEnd(12)} ${String(session.turns).padStart(2)} 轮 · ${String(session.tools).padStart(2)} 次工具${session.toolErrors ? `（失败 ${session.toolErrors}）` : ""} · ${session.requests} 次请求 · 问用户 ${session.ui} 次`,
  );
}
