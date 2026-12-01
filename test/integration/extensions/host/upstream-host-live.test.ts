/**
 * @vitest-environment node
 *
 * `__host` 宿主面扩展 × 真实上游 CLI 的集成测试（fork-only RPC 的上游化验收）：
 *  - spawn 上游 CLI（默认内置扩展 + -e file-snapshot + -e _host）+ 本地假模型，
 *    隔离 HOME / PI_CODING_AGENT_DIR / 临时项目（不碰真实 ~/.pi、~/.claude）；
 *  - 面板组（skills/extensions/tools/flags/mcp/agents）逐方法断言返回形状与
 *    fork 契约一致（对照 test/fixtures/extensions/host/fork-shapes.json 的
 *    字段清单，该清单由 probe-host-rpc.mjs 在 fork 上实录）；
 *  - 设置往返：set_settings（global）→ get_settings 反映 → reload（callHost 自
 *    动引导命令上下文）→ 通道恢复可用（get_settings / navigate_tree 正常）；
 *  - 分支导航 + 文件回滚往返：prompt → 外部写文件 → prompt（提交快照）→
 *    get_modified_files / get_file_history / get_file_diff / rollback_preview →
 *    navigate_tree 到第一条 user 消息 → 文件内容回到之前（被删除）；
 *  - skipFiles 往返：第二个文件在 navigate_tree(skipFiles:true) 后保持原样；
 *  - append_system_event 落盘（custom 条目，customType system_event）；
 *  - copy_fork 产出新会话文件（header id 一致）；
 *  - 缺口保持显式：continue() 的 resume channel 以 not available 拒绝；能力表不出现保留通道；
 *  - switchAgent（2026-12-01 起由 __host set_session_agent 提供）：换提示 / 收窄工具 / 记条目 / 回默认还原。
 *
 * 上游包或 _host 扩展不可达时整文件跳过。完全离线（假模型走本地 127.0.0.1），
 * 不消耗 token；进程按 spawn 返回的 PID 清理（SIGKILL 兜底）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { UpstreamRpcClient } from "../../../../src/shared/agent/upstream-backend/upstream-rpc-client";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const UPSTREAM_CLI = path.join(
  repoRoot,
  "node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
);
const HOST_ENTRY = path.join(repoRoot, "extensions/_host/index.ts");
const FILE_SNAPSHOT_ENTRY = path.join(repoRoot, "extensions/file-snapshot/index.ts");
const FORK_SHAPES = JSON.parse(
  readFileSync(path.join(repoRoot, "test/fixtures/extensions/host/fork-shapes.json"), "utf8"),
) as {
  methods: Record<string, { topLevelKeys?: string[]; itemKeys?: string[]; summaryKeys?: string[] }>;
};

const UPSTREAM_AVAILABLE =
  existsSync(UPSTREAM_CLI) && existsSync(HOST_ENTRY) && existsSync(FILE_SNAPSHOT_ENTRY);

const workDirs: string[] = [];
const spawnedPids: number[] = [];

function makeWorkDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-host-live-${label}-`));
  workDirs.push(dir);
  return dir;
}

function makeSessionFile(root: string, projectPath: string): string {
  const sessionsDir = path.join(root, "agent", "sessions", "--bucket--");
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = path.join(sessionsDir, `session-host.jsonl`);
  const header = {
    type: "session",
    version: 3,
    id: `host-it-${Date.now()}`,
    timestamp: new Date().toISOString(),
    cwd: projectPath,
  };
  writeFileSync(sessionPath, `${JSON.stringify(header)}\n`);
  return sessionPath;
}

function trackClient(client: UpstreamRpcClient): void {
  const pid = client.getProcessSnapshot().pid;
  if (pid) spawnedPids.push(pid);
}

async function stopClientHard(client: UpstreamRpcClient): Promise<void> {
  await client.stop().catch(() => {});
  const pid = client.getProcessSnapshot().pid;
  if (pid) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
}

/** fork 契约的键集断言（fixture：test/fixtures/extensions/host/fork-shapes.json）。 */
function expectForkTopKeys(value: unknown, method: string): void {
  const expected = FORK_SHAPES.methods[method]?.topLevelKeys;
  if (!expected) throw new Error(`fixture missing ${method}.topLevelKeys`);
  expect(value, `${method} should return an object`).toBeTypeOf("object");
  expect(Object.keys(value as object).sort()).toEqual([...expected].sort());
}

function expectForkItemKeys(items: unknown, method: string): void {
  const expected = FORK_SHAPES.methods[method]?.itemKeys;
  if (!expected) throw new Error(`fixture missing ${method}.itemKeys`);
  expect(Array.isArray(items)).toBe(true);
  const list = items as Array<Record<string, unknown>>;
  expect(list.length, `${method} items`).toBeGreaterThan(0);
  for (const item of list) {
    expect(Object.keys(item).sort()).toEqual([...expected].sort());
  }
}

/** 等待谓词成立（有上限的轮询；load 高时快照提交可能晚于 agent_end）。 */
async function waitFor(
  label: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`${label} not satisfied within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

// ── 本地假模型：恒定文本回复（离线，不消耗 token）────────────────────

function startTextMockModelServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let counter = 0;
  const server = createServer((req, res) => {
    if (req.method === "GET" && /\/models$/.test(req.url ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url ?? "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "no route" } }));
      return;
    }
    const id = `chatcmpl-host-${++counter}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model: "mock-1",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(chunk({ role: "assistant", content: "" }));
    res.write(chunk({ content: "Host live mock reply." }));
    res.write(chunk({}, "stop"));
    res.write("data: [DONE]\n\n");
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock model server: no port"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: async () => {
          await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
        },
      });
    });
  });
}

describe.skipIf(!UPSTREAM_AVAILABLE)("upstream host extension live", () => {
  let root: string;
  let agentDir: string;
  let projectDir: string;
  let client: UpstreamRpcClient;
  let mock: { baseUrl: string; close: () => Promise<void> };

  beforeAll(async () => {
    root = makeWorkDir("main");
    agentDir = path.join(root, "agent");
    projectDir = path.join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: "placeholder",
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
    mock = await startTextMockModelServer();
    // fork get_agents_files 契约：cwd 的 AGENTS.md 上下文文件出现在 agentsFiles
    writeFileSync(path.join(projectDir, "AGENTS.md"), "# probe project context\n");
    const sessionPath = makeSessionFile(root, projectDir);
    client = new UpstreamRpcClient({
      cliPath: UPSTREAM_CLI,
      cwd: projectDir,
      sessionPath,
      extraArgs: ["-e", FILE_SNAPSHOT_ENTRY, "-e", HOST_ENTRY],
      env: {
        HOME: path.join(root, "home"),
        PI_CODING_AGENT_DIR: agentDir,
      },
      readyTimeoutMs: 120_000,
      requestTimeoutMs: 60_000,
    });
    trackClient(client);
    await client.start();
  }, 180_000);

  afterAll(async () => {
    await stopClientHard(client);
    await mock.close();
    for (const dir of workDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("面板组：skills/tools/flags/mcp 形状与 fork 契约一致", async () => {
    const skills = await client.getSkills();
    // 探针项目没有 skill 目录 → 空数组是合法 fork 形状；用 setters 路径检查 itemKeys
    expect(Array.isArray(skills)).toBe(true);

    const extensions = await client.getExtensions();
    expect(Array.isArray(extensions)).toBe(true);
    expect(extensions.length).toBeGreaterThanOrEqual(2); // file-snapshot + _host（spawn -e 清单合成）
    const paths = extensions.map((extension) => extension.path);
    expect(paths.some((p) => p.includes("extensions/_host/index.ts"))).toBe(true);
    expect(paths.some((p) => p.includes("extensions/file-snapshot/index.ts"))).toBe(true);

    const tools = await client.getTools();
    expect(Array.isArray(tools)).toBe(true);
    if (tools.length > 0) {
      expect(Object.keys(tools[0]).sort()).toEqual(
        [...FORK_SHAPES.methods.get_tools.itemKeys].sort(),
      );
    }

    const allTools = await client.getAllTools();
    expectForkItemKeys([allTools[0]], "get_all_tools");
    expect(allTools.some((tool) => tool.name === "read")).toBe(true);

    const active = await client.getActiveTools();
    expect(Array.isArray(active)).toBe(true);
    expect(active.length).toBeGreaterThan(0);

    await client.setActiveTools(["read", "bash"]);
    const narrowed = await client.getActiveTools();
    expect([...narrowed].sort()).toEqual(["bash", "read"]);
    await client.setActiveTools(active); // 还原

    expect(await client.getFlags()).toEqual([]);
    const flagValues = await client.getFlagValues();
    expect(typeof flagValues).toBe("object");
    await expect(client.setFlag("probe-live-flag", true)).resolves.toBeUndefined();
    const valuesAfter = await client.getFlagValues();
    expect(valuesAfter["probe-live-flag"]).toBe(true);

    const mcpServers = await client.getMcpServers();
    expect(Array.isArray(mcpServers)).toBe(true);

    const queue = await client.getQueue();
    expectForkTopKeys(queue, "get_queue");
    expect(queue.steering).toEqual([]);
    expect(queue.followUp).toEqual([]);

    await expect(client.clearQueue()).resolves.toEqual({ steering: [], followUp: [] });
    await expect(client.abortRetry()).resolves.toBeUndefined();
  }, 90_000);

  it("内部引导命令不进斜杠命令列表（它是 app 与 _host 之间的实现细节）", async () => {
    const commands = await client.getCommands();
    const names = commands.map((command) => String((command as { name?: unknown }).name));
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain("__host_bootstrap");
    // 命令确实注册在 CLI 里（getExtensions 的 commandNames 里也看不到它）
    const extensions = await client.getExtensions();
    const listedCommands = extensions.flatMap((extension) =>
      Array.isArray(extension.commandNames) ? extension.commandNames.map(String) : [],
    );
    expect(listedCommands).not.toContain("__host_bootstrap");
  }, 60_000);

  it("Agent 面板：builtins + 发现 + 详情与 fork 形状一致", async () => {
    const agents = await client.getAgents();
    // fork 的 summary 字段是可选集：undefined 字段在响应里省略（探针实录：
    // build 只有 avatar/color/description/filePath/name/source/tier）。
    // 断言：字段都落在 fork 契约集合内，且必填字段齐全。
    const summaryFields = FORK_SHAPES.methods.get_agents.itemKeys ?? [];
    const requiredSummaryFields = ["name", "description", "source", "filePath"];
    for (const agent of agents) {
      const keys = Object.keys(agent);
      for (const key of keys) expect(summaryFields).toContain(key);
      for (const key of requiredSummaryFields) expect(keys).toContain(key);
    }
    const names = agents.map((agent) => agent.name);
    expect(names).toContain("build");
    expect(names).toContain("explore");
    expect(names).toContain("plan");
    const build = agents.find((agent) => agent.name === "build");
    expect(build?.tier).toBe("pro");
    expect(build?.source).toBe("builtin");

    const detail = await client.getAgentDetail("build");
    expect(detail.name).toBe("build");
    expect(detail.source).toBe("builtin");
    expect(detail.systemPrompt.length).toBeGreaterThan(0);
    expect(detail.filePath).toBe("");

    expect(await client.getCurrentAgent()).toEqual({ agentName: "build" });
    expect(await client.getLatestAgentChange()).toBeNull();

    const agentsFiles = await client.getAgentsFiles();
    expect(Array.isArray(agentsFiles)).toBe(true);
    if (agentsFiles.length > 0) {
      expect(Object.keys(agentsFiles[0]).sort()).toEqual(["content", "path"]);
    }
    // fork 语义：cwd 的 AGENTS.md 在上下文文件清单里（祖先目录的 AGENTS.md 也
    // 会被 collect——tmpdir 上层可能有别人的同名文件，只按精确路径断言自己写的）
    const ownContextFile = agentsFiles.find(
      (file) => file.path === path.join(projectDir, "AGENTS.md"),
    );
    expect(ownContextFile?.content).toContain("probe project context");

    await expect(client.getAgentDetail("no-such-agent")).rejects.toThrow(
      /Agent "no-such-agent" not found/,
    );
  }, 60_000);

  it("资源面板：read_resource_file 只放行运行时当作资源加载过的文件", async () => {
    // 上下文文件（cwd 的 AGENTS.md）——放行
    const contextFile = await client.readResourceFile(path.join(projectDir, "AGENTS.md"));
    expect(contextFile.content).toContain("probe project context");
    expect(contextFile.size).toBe(contextFile.content.length);
    // 全局 / 项目设置文件——放行
    expect(
      (await client.readResourceFile(path.join(agentDir, "settings.json"))).content.trim(),
    ).toBe("{}");
    // 用户 Agent 定义（启动后新建也能读：范围按"此刻的发现结果"算）
    const agentsDir = path.join(agentDir, "agents");
    mkdirSync(agentsDir, { recursive: true });
    const agentFile = path.join(agentsDir, "probe-agent.md");
    writeFileSync(agentFile, "---\nname: probe-agent\ndescription: probe\n---\nYou are a probe.\n");
    expect((await client.getAgents()).map((agent) => agent.name)).toContain("probe-agent");
    expect((await client.readResourceFile(agentFile)).content).toContain("You are a probe.");
    // 技能目录下的 SKILL.md——放行
    const skillDir = path.join(agentDir, "skills", "probe-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: probe-skill\ndescription: probe\n---\n# probe\n",
    );
    expect((await client.readResourceFile(path.join(skillDir, "SKILL.md"))).content).toContain(
      "# probe",
    );

    // 范围外：项目里的普通文件、Agent 目录里没被当成 Agent 的文件、机密文件名——全部拒绝
    const readme = path.join(projectDir, "README.md");
    writeFileSync(readme, "not a resource\n");
    await expect(client.readResourceFile(readme)).rejects.toThrow(/not an allowed resource file/);
    const stray = path.join(agentsDir, "notes.txt");
    writeFileSync(stray, "stray\n");
    await expect(client.readResourceFile(stray)).rejects.toThrow(/not an allowed resource file/);
    // models.json 就在 agentDir 根下、也确实是运行时读过的配置，但它是机密：一律不给
    await expect(client.readResourceFile(path.join(agentDir, "models.json"))).rejects.toThrow(
      /not an allowed resource file/,
    );
    await expect(client.readResourceFile(path.join(projectDir, "missing.md"))).rejects.toThrow(
      /not an allowed resource file/,
    );
  }, 60_000);

  it("设置 + reload 往返：写入 → reload → 通道恢复可用", async () => {
    // 初始全局/项目设置（探针 agentDir 为空设置文件；上游启动可能补写自己的
    // 版本记录键，所以只断言对象形状，不断言恰好为空）
    expect(await client.getSettings()).toBeTypeOf("object");
    expect(await client.getSettings("project")).toBeTypeOf("object");

    await client.setSettings({ probeReloadKey: "v1", compaction: { enabled: true } });
    const after = await client.getSettings();
    expect(after.probeReloadKey).toBe("v1");
    expect((after.compaction as { enabled?: boolean } | undefined)?.enabled).toBe(true);

    // 项目设置：探针环境上游默认信任空资源项目（ctx.isProjectTrusted() === true，
    // 与 fork 在同一隔离环境下一致），写入落到 <project>/.pi/settings.json
    await client.setSettings({ probeProjectKey: "v1" }, "project");
    const projectSettings = await client.getSettings("project");
    expect(projectSettings.probeProjectKey).toBe("v1");
    const projectSettingsFile = path.join(projectDir, ".pi", "settings.json");
    expect(existsSync(projectSettingsFile)).toBe(true);
    expect(
      (JSON.parse(readFileSync(projectSettingsFile, "utf8")) as Record<string, unknown>)
        .probeProjectKey,
    ).toBe("v1");

    // reload：callHost 需要命令上下文（ctxMissing → 自动 prompt "/__host_bootstrap"
    // 引导）；reload 后扩展工厂重跑、通道重新 hello，之后面板命令继续可用
    await client.reload();
    const settingsAfterReload = await client.getSettings();
    expect(settingsAfterReload.probeReloadKey).toBe("v1");

    // reload 后命令上下文槽随新扩展模块重置：navigateTree 应能自动重新引导并成功
    const tree = await client.getTreeWithLeaf();
    const entries = tree.entries;
    expect(entries.length).toBeGreaterThan(0);
    const navigateResult = await client.navigateTree(entries[entries.length - 1].id, {
      skipFiles: true,
    });
    expect(navigateResult.cancelled).toBe(false);
  }, 120_000);

  it("分支导航 + 文件回滚往返：文件内容回到之前", async () => {
    // turn 1：建立基线
    await client.promptAndWait("first turn");
    // 外部写文件（快照按 workspace 扫描，不要求 agent 工具写入）
    const filePath = path.join(projectDir, "rollback-me.txt");
    writeFileSync(filePath, "after first turn\n");
    // turn 2：提交包含该文件的快照
    await client.promptAndWait("second turn");

    const modified = await client.getModifiedFiles();
    expectForkTopKeys(modified, "get_modified_files");
    await waitFor("getModifiedFiles to see rollback-me.txt", async () => {
      const fresh = await client.getModifiedFiles();
      modified.files = fresh.files;
      return modified.files.some((file) => file.path.endsWith("rollback-me.txt"));
    });
    const modifiedFile = modified.files.find((file) => file.path.endsWith("rollback-me.txt"));
    expect(modifiedFile?.status).toBe("added");
    expect(typeof modifiedFile?.entryId).toBe("string");
    expect(typeof modifiedFile?.turnIndex).toBe("number");

    const history = await client.getFileHistory({ filePath: "rollback-me.txt" });
    expect(history.history.length).toBeGreaterThanOrEqual(1);
    const historyEntry = history.history.at(-1);
    expect(Object.keys(historyEntry).sort()).toEqual(
      [...(FORK_SHAPES.methods.get_file_history.itemKeys ?? [])].sort(),
    );
    expect(historyEntry.status).toBe("added");
    expect(typeof historyEntry.snapshotHash).toBe("string");

    // get_file_diff：用 history 的 hash 对（fork 契约：null | {path, old/new, unifiedDiff}）
    const diff = await client.getFileDiff({
      filePath: "rollback-me.txt",
      fromHash: historyEntry.previousHash ?? undefined,
      toHash: historyEntry.snapshotHash,
    });
    expect(diff).not.toBeNull();
    expect(Object.keys(diff).sort()).toEqual(["newContent", "oldContent", "path", "unifiedDiff"]);
    expect(diff.unifiedDiff).toContain("rollback-me.txt");
    expect(diff.newContent).toContain("after first turn");

    // 无 diff 的文件 → null（fork 同形）
    expect(await client.getFileDiff({ filePath: "never-touched.txt" })).toBeNull();

    const batch = await client.getBatchDiffs();
    expectForkTopKeys(batch, "get_batch_diffs");
    expect(Object.keys(batch.summary).sort()).toEqual(
      [...(FORK_SHAPES.methods.get_batch_diffs.summaryKeys ?? [])].sort(),
    );
    const batchEntry = batch.files.find((file) => file.path.endsWith("rollback-me.txt"));
    expect(batchEntry?.diff?.unifiedDiff).toContain("rollback-me.txt");

    // 回滚预览（只读）：目标 = 第一条 user 消息（文件创建之前）
    const fullMessages = await client.getFullMessages();
    const firstUserEntry = fullMessages.messages.find(
      (message) => message.role === "user",
    )?.entryId;
    expect(typeof firstUserEntry).toBe("string");
    const preview = await client.previewRollback(firstUserEntry);
    expectForkTopKeys(preview, "rollback_preview");
    expect(preview.deleted).toContain("rollback-me.txt");

    // 真导航：对话回滚 + 文件回滚一个动作。目标 = 第二条 user 消息
    // （fork 语义：导航到第一条 user 消息会让叶子变成 null、路径上没有
    // user 消息，user-message 保护会取消并给出 reason；第二条的目标叶子在
    // 第一轮的 assistant/custom 链上方，路径上有 1 条 user 消息，放行）
    const secondUserEntry = fullMessages.messages.filter((message) => message.role === "user")[1]
      ?.entryId;
    expect(typeof secondUserEntry).toBe("string");
    const navigateResult = await client.navigateTree(secondUserEntry);
    expect(navigateResult.cancelled).toBe(false);
    expect(typeof navigateResult.newLeafId).toBe("string");
    expect(navigateResult.editorText).toBe("second turn");
    expect(existsSync(filePath)).toBe(false);

    // fork 的 user-message 保护：导航到第一条 user 消息（路径上没有 user 消息）
    // 被取消，reason 与 fork 同文案
    const protectedResult = await client.navigateTree(firstUserEntry);
    expect(protectedResult.cancelled).toBe(true);
    expect(protectedResult.reason).toContain("would remove all user messages");
    expect(existsSync(filePath)).toBe(false);
  }, 240_000);

  it("skipFiles 往返：对话回滚但不回滚文件", async () => {
    const filePath = path.join(projectDir, "keep-me.txt");
    writeFileSync(filePath, "keep\n");
    await client.promptAndWait("third turn");

    const fullMessages = await client.getFullMessages();
    const firstUserEntry = fullMessages.messages.find(
      (message) => message.role === "user",
    )?.entryId;
    const result = await client.navigateTree(firstUserEntry, { skipFiles: true });
    expect(result.cancelled).toBe(false);
    // fork skipFiles 语义：文件保持不动
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("keep\n");
  }, 180_000);

  it("append_system_event 落盘 + copy_fork 产出新会话文件", async () => {
    const event = await client.appendSystemEvent({
      eventType: "extension_toggled",
      eventLabel: "host live probe",
      data: { probe: true },
      display: false,
    });
    expect(typeof event.entryId).toBe("string");
    expect(event.entryId.length).toBeGreaterThan(0);
    await expect(
      client.appendSystemEvent({ eventType: "bogus_type", eventLabel: "x" }),
    ).rejects.toThrow(/Invalid system event type/);
    await expect(
      client.appendSystemEvent({ eventType: "cwd_changed", eventLabel: "  " }),
    ).rejects.toThrow(/System event label cannot be empty/);

    const systemPrompt = await client.getSystemPrompt();
    expectForkTopKeys(systemPrompt, "get_system_prompt");
    expect(systemPrompt.systemPrompt.length).toBeGreaterThan(0);
    expect(Array.isArray(systemPrompt.appendSystemPrompt)).toBe(true);

    const tree = await client.getTreeWithLeaf();
    expect(tree.leafId).toBeTruthy();
    const copy = await client.copyFork(tree.leafId as string);
    expect(typeof copy.newSessionFile).toBe("string");
    expect(typeof copy.newSessionId).toBe("string");
    const header = JSON.parse(
      readFileSync(copy.newSessionFile as string, "utf8").split("\n")[0],
    ) as {
      type: string;
      id: string;
    };
    expect(header.type).toBe("session");
    expect(header.id).toBe(copy.newSessionId);
    rmSync(copy.newSessionFile as string, { force: true });
  }, 120_000);

  it("缺口保持显式：其余 fork-only 命令抛 not implemented；保留通道不进能力表", async () => {
    // continue 自 2026-11-30 起由 run-resume 扩展提供（见 run-resume/run-resume-live.test.ts）；
    // 这里没加载它，channel 以 not available 明确拒绝，而不是 not implemented 或伪装成功
    await expect(client.continue()).rejects.toThrow(/channel resume .*not available/);
    await expect(client.deleteEntries(["x"])).rejects.toThrow(/not implemented/);
    await expect(client.setCwd(projectDir)).rejects.toThrow(/not implemented/);

    const capabilities = await client.getChannelCapabilities();
    const channelNames = Object.keys(capabilities.channels ?? {});
    expect(channelNames).not.toContain("__host");
    expect(channelNames).not.toContain("__app");
    expect(channelNames).not.toContain("__ui");
  }, 60_000);

  it("switchAgent 自 2026-12-01 起由 __host 提供：换提示、收窄工具、记条目；回默认还原", async () => {
    const before = await client.getActiveTools();
    // 内置 plan：tools = read / grep / find / ls（explore 还带 bash，不适合用来证明收窄）
    const switched = await client.switchAgent("plan");
    expect(switched.agentName).toBe("plan");
    expect([...switched.tools].sort()).toEqual(["find", "grep", "ls", "read"]);
    expect([...(await client.getActiveTools())].sort()).toEqual(["find", "grep", "ls", "read"]);
    expect(await client.getCurrentAgent()).toEqual({ agentName: "plan" });
    expect(await client.getLatestAgentChange()).toMatchObject({
      agentName: "plan",
      agentConfig: { tools: expect.arrayContaining(["read"]) },
    });
    // 定义不存在 → 明确报错，不伪装成功
    await expect(client.switchAgent("no-such-agent-live")).rejects.toThrow(/no-such-agent-live/);

    // 回默认：工具还原成切换前的集合
    expect((await client.switchAgent("build")).agentName).toBe("build");
    expect([...(await client.getActiveTools())].sort()).toEqual([...before].sort());
    expect(await client.getCurrentAgent()).toEqual({ agentName: "build" });
    expect(await client.getLatestAgentChange()).toMatchObject({ agentName: "build" });
  }, 60_000);
});
