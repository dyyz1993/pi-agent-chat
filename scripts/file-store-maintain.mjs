#!/usr/bin/env node
/**
 * file-store-maintain — 按 file-store 的保留策略清理快照库。
 *
 * CLI 里每次会话启动后会在后台自动做一次（默认 24 小时最多一次）；这个脚本是离线 /
 * 手动入口：第一次迁移、想先看会删什么、或者想把要删的东西先归档。
 *
 * 默认 dry-run：只读、只报告，不删任何东西。真正执行必须显式加 --write。
 *
 * 用法:
 *   node scripts/file-store-maintain.mjs [选项]
 *
 * 选项:
 *   --agent-dir <目录>     agent 目录（默认 PI_CODING_AGENT_DIR，再默认 ~/.pi/agent）
 *   --write                真正执行（默认 dry-run）
 *   --archive <文件.tar.gz> --write 之前把将要删除的东西打成一个压缩包（恢复用）
 *   --json <输出文件>      机器可读报告输出到该文件
 *   --quiet                只打印汇总
 *   策略覆盖（都是可选的；不写就用 settings.json 的 fileStore / 缺省值）:
 *   --retention-days <N>       快照保留天数（每个会话最新若干个、待审的除外）
 *   --keep-last <N>            每个会话永远保留最近 N 个快照
 *   --max-per-project <大小>   单个项目 store 上限，如 100MB
 *   --max-total <大小>         所有项目 store 加起来的上限，如 500MB
 *   --orphan-days <N>          多少天没写过的项目 store 整个删掉（0 = 不删）
 *   --min-keep-days <N>        这么多天内写入的对象一律不动
 *   --no-compress              不压缩（默认顺手把存量明文对象压成 .gz）
 *   --project <hash>           只做这个项目的快照清理（目录层面的清理仍看全部）
 *   --help                 打印帮助
 *
 * 策略的实现和缺省值见 extensions/_compat/file-store/retention.ts。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HELP = `用法: node scripts/file-store-maintain.mjs [--agent-dir <目录>] [--write] [--archive <文件.tar.gz>] [--json <文件>] [策略覆盖]`;

function parseArgs(argv) {
  const options = {
    write: false,
    quiet: false,
    agentDir: null,
    archive: null,
    json: null,
    policy: {},
    project: null,
  };
  const size = (value) => value; // 大小原样交给 parseSizeLimit：数字或 "100MB"
  const numeric = {
    "--retention-days": (v) => (options.policy.retentionDays = Number(v)),
    "--keep-last": (v) => (options.policy.keepLastPerSession = Number(v)),
    "--max-per-project": (v) => (options.policy.maxBytesPerProject = size(v)),
    "--max-total": (v) => (options.policy.maxBytesTotal = size(v)),
    "--orphan-days": (v) => (options.policy.orphanStoreDays = Number(v)),
    "--min-keep-days": (v) => (options.policy.minKeepDays = Number(v)),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      process.exit(0);
    } else if (arg === "--write") options.write = true;
    else if (arg === "--quiet") options.quiet = true;
    else if (arg === "--no-compress") options.policy.compress = false;
    else if (arg === "--agent-dir") options.agentDir = argv[++index];
    else if (arg === "--archive") options.archive = argv[++index];
    else if (arg === "--json") options.json = argv[++index];
    else if (arg === "--project") options.project = argv[++index];
    else if (numeric[arg]) numeric[arg](argv[++index]);
    else {
      console.error(`未知参数: ${arg}\n${HELP}`);
      process.exit(2);
    }
  }
  for (const [key, value] of Object.entries(options.policy)) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      console.error(`策略 ${key} 不是合法数字`);
      process.exit(2);
    }
  }
  return options;
}

/**
 * 仓库里没有直接依赖 jiti（它随上游 CLI 来）；从上游包的位置解析，别让它悄悄变成隐式依赖。
 * 上游包的 exports 不暴露 package.json，也没有 require 条件，所以直接拼它的入口路径。
 */
function loadRetention() {
  const upstreamCli = join(
    REPO_ROOT,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "cli.js",
  );
  if (!existsSync(upstreamCli)) {
    throw new Error(`找不到上游 CLI: ${upstreamCli}（先 bun install）`);
  }
  const { createJiti } = createRequire(upstreamCli)("jiti");
  const jiti = createJiti(import.meta.url, { interopDefault: true });
  return jiti(join(REPO_ROOT, "extensions", "_compat", "file-store", "retention.ts"));
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

/** 把一次维护会删掉的文件列出来（相对 storeRoot），供 --archive 归档 */
function removedFiles(report, storeRoot, agentDir) {
  const files = [];
  const dirs = [];
  for (const store of report.stores.removed) dirs.push(store.dir);
  for (const project of report.projects) {
    const storeDir = join(storeRoot, project.projectHash);
    for (const hash of project.deletedHashes) {
      for (const relative of [
        join("objects", hash.slice(0, 2), hash.slice(2)),
        join("objects", hash.slice(0, 2), `${hash.slice(2)}.gz`),
        join("metadata", hash.slice(0, 2), hash.slice(2)),
      ]) {
        if (existsSync(join(storeDir, relative))) files.push(join(project.projectHash, relative));
      }
    }
  }
  return { dirs: dirs.map((dir) => dir.slice(storeRoot.length + 1)), files };
}

function archive(archiveFile, storeRoot, { dirs, files }) {
  if (dirs.length === 0 && files.length === 0) {
    console.log("没有要删除的东西，不生成归档");
    return;
  }
  const workDir = mkdtempSync(join(tmpdir(), "pi-file-store-archive-"));
  const listFile = join(workDir, "files.txt");
  // 目录名和文件名都以哈希开头，可能以 "-" 起始：列表里统一加 "./" 前缀，免得被当成选项
  writeFileSync(
    listFile,
    `${[...dirs, ...files].map((entry) => `./${entry}`).join("\n")}\n`,
    "utf-8",
  );
  mkdirSync(dirname(archiveFile), { recursive: true });
  const result = spawnSync("tar", ["czf", archiveFile, "-C", storeRoot, "-T", listFile], {
    stdio: "inherit",
  });
  rmSync(workDir, { recursive: true, force: true });
  if (result.status !== 0) {
    throw new Error(`tar 退出码 ${result.status}，归档没有生成，终止`);
  }
  console.log(`已归档到 ${archiveFile}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const agentDir =
    options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const storeRoot = join(agentDir, "file-store");
  if (!existsSync(storeRoot)) {
    console.error(`没有 file-store 目录: ${storeRoot}`);
    process.exit(1);
  }
  const retention = loadRetention();
  const now = Date.now();
  // 和 CLI 读同一份 settings.json（fileStore 键）；没有就只有缺省值，再叠命令行覆盖
  let savedSettings;
  try {
    savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
  } catch {
    savedSettings = undefined;
  }
  const policy = {
    ...retention.resolveRetentionPolicy(savedSettings),
    ...options.policy,
  };
  const input = {
    agentDir,
    policy,
    now,
    force: true,
    compress: policy.compress,
    projectHashes: options.project ? new Set([options.project]) : undefined,
    log: options.quiet ? undefined : (message) => console.log(message),
  };

  // 先预演：报告就是接下来真正执行时的计划（now 固定，两次算出来的完全一样）
  console.log(`file-store: ${storeRoot}`);
  console.log(`模式: ${options.write ? "执行（--write）" : "预演（dry-run，默认）"}`);
  console.log(`策略: ${JSON.stringify(policy)}`);
  const plan = await retention.runFileStoreMaintenance({ ...input, dryRun: true });
  const { dirs, files } = removedFiles(plan, storeRoot, agentDir);
  const withSessions = (report) =>
    report.removedStoresWithSessions > 0
      ? `（其中 ${report.removedStoresWithSessions} 个的项目目录还在、会话还引用着快照）`
      : "";
  console.log(
    `计划: 整个删除 ${plan.stores.removed.length} 个项目 store${withSessions(plan)}（${dirs.length} 个目录）；` +
      `项目内清掉 ${plan.projects.reduce((sum, p) => sum + p.objectsDeleted, 0)} 个对象（${files.length} 个文件）；` +
      `现在 ${plan.stores.storesSeen} 个 store / ${plan.stores.filesSeen} 个文件 / ${mb(plan.stores.bytesSeen)}`,
  );

  if (options.json) {
    mkdirSync(dirname(options.json), { recursive: true });
    writeFileSync(options.json, `${JSON.stringify(plan, null, 2)}\n`, "utf-8");
    console.log(`报告已写到 ${options.json}`);
  }
  if (!options.write) {
    console.log("预演结束，什么都没删。确认后加 --write 执行。");
    return;
  }

  if (options.archive) {
    archive(options.archive, storeRoot, { dirs, files });
  }
  const report = await retention.runFileStoreMaintenance({ ...input, dryRun: false });
  const after = retention.listStores(storeRoot);
  console.log(
    `完成: 整个删除 ${report.stores.removed.length} 个项目 store${withSessions(report)}；项目内清掉 ${report.projects.reduce((sum, p) => sum + p.objectsDeleted, 0)} 个对象` +
      (report.projects.some((p) => p.compression)
        ? `，压缩 ${report.projects.reduce((sum, p) => sum + (p.compression?.compressed ?? 0), 0)} 个对象`
        : "") +
      `；现在 ${after.length} 个 store / ${after.reduce((sum, s) => sum + s.files, 0)} 个文件 / ${mb(after.reduce((sum, s) => sum + s.bytes, 0))}；耗时 ${(report.durationMs / 1000).toFixed(1)} s`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
