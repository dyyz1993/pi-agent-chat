/**
 * 设置 › 外部 Agent（第 3 期 PR-G）：把Claude Code / Codex / Cursor 这类 Agent 接到这个 app 上——
 * MCP（`cli/mcp-server.mjs`，16 个工具）或命令行（`cli/pi-chat.mjs`）。两者都只连 app server 的 WebSocket，
 * 和网页前端同一套 RPC，所以扩展、权限、审查、续跑都生效。
 *
 * 规矩：token 只给占位符 `<AUTH_TOKEN>`，永远不把真 token 渲染到页面上（它来自 env，页面也不该知道）。
 */
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { getServerWsUrl } from "../../../lib/api-client";
import { CopyAction } from "../../primitives/CopyAction";

const TOKEN_PLACEHOLDER = "<AUTH_TOKEN>";

export function buildMcpSnippet(wsUrl: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        "pi-agent-chat": {
          command: "node",
          args: ["/abs/path/to/pi-agent-chat/cli/mcp-server.mjs"],
          env: {
            PI_CHAT_URL: wsUrl,
            PI_CHAT_TOKEN: TOKEN_PLACEHOLDER,
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildCliSnippet(wsUrl: string): string {
  return [
    `export PI_CHAT_URL=${wsUrl}`,
    `export PI_CHAT_TOKEN=${TOKEN_PLACEHOLDER}`,
    "",
    `# 一次性任务（stdout 不是终端时每行一个 JSON 事件，最后一行 result）`,
    `node cli/pi-chat.mjs -p "总结一下这个仓库最近改了什么"`,
    "",
    `# 对话（/help 看命令：/sessions /switch /new /model /compact /stop /status /review /approve /reject /resume /todo /quit）`,
    `node cli/pi-chat.mjs`,
  ].join("\n");
}

const MCP_TOOLS = [
  "sessions_list",
  "session_create",
  "messages",
  "status",
  "send",
  "steer",
  "abort",
  "compact",
  "models",
  "set_model",
  "resume",
  "respond_ui",
  "review_pending",
  "review_approve",
  "review_reject",
  "snapshot_rollback",
];

function Snippet({ title, text, testId }: { title: string; text: string; testId: string }) {
  return (
    <div className="rounded-lg border border-border-secondary bg-bg-primary/45">
      <div className="flex items-center justify-between gap-2 border-b border-border-secondary px-3 py-1.5">
        <div className="min-w-0 truncate text-[12px] font-medium text-text-primary">{title}</div>
        <CopyAction text={text} size="xs" />
      </div>
      <pre
        data-testid={testId}
        className="overflow-x-auto px-3 py-2 font-mono text-[11px] leading-4 text-text-secondary"
      >
        {text}
      </pre>
    </div>
  );
}

export function ExternalAgentsSection() {
  const { t } = useTranslation("settings");
  const wsUrl = useMemo(() => getServerWsUrl(), []);
  const mcpSnippet = useMemo(() => buildMcpSnippet(wsUrl), [wsUrl]);
  const cliSnippet = useMemo(() => buildCliSnippet(wsUrl), [wsUrl]);

  return (
    <div className="max-w-3xl space-y-3" data-testid="settings-external">
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5">
        <div className="text-[13px] font-medium text-text-primary">
          {t("external.whatTitle", "能做什么")}
        </div>
        <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
          {t(
            "external.whatDesc",
            "外部 Agent 可以列会话、建会话、发任务（默认等到跑完拿回答）、看状态、回答提问 / 放行权限、审批文件改动。它和网页用的是同一个 server 的同一套 RPC，所以扩展、权限档位、文件审查、中断续跑都照常生效。",
          )}
        </div>
        <div className="mt-1.5 text-[11px] leading-4 text-text-tertiary">
          {t("external.connectAs", "连接地址（就按你现在打开这个页面的地址）")}：
          <span className="font-mono text-text-secondary" data-testid="settings-external-wsurl">
            {wsUrl}
          </span>
        </div>
      </div>

      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5">
        <div className="text-[13px] font-medium text-text-primary">{t("external.tokenTitle", "Token")}</div>
        <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
          {t(
            "external.tokenDesc",
            "就是网页地址里 ?token= 后面那一串（部署时的 AUTH_TOKEN）。只经环境变量交给外部 Agent（PI_CHAT_TOKEN），别写进会提交的文件、别发给别人——同一个 token 就是同一个用户。",
          )}
        </div>
        <div className="mt-1.5 font-mono text-[11px] text-status-warning" data-testid="settings-external-token-hint">
          {t("external.tokenPlaceholder", "下面片段里的")} {TOKEN_PLACEHOLDER} {t("external.tokenReplace", "换成你的")}
        </div>
      </div>

      <Snippet title={t("external.mcpTitle", "MCP（Claude Code / Codex / Cursor 的 MCP 配置里加一段）")} text={mcpSnippet} testId="settings-external-mcp" />
      <div className="-mt-1 px-1 text-[11px] leading-4 text-text-tertiary" data-testid="settings-external-mcp-tools">
        {t("external.mcpTools", "16 个工具")}：{MCP_TOOLS.join(" · ")}
      </div>

      <Snippet title={t("external.cliTitle", "命令行（仓库里的 cli/）")} text={cliSnippet} testId="settings-external-cli" />

      <ul className="list-disc space-y-1 px-5 text-[11px] leading-4 text-text-tertiary">
        <li>
          {t(
            "external.noteNoCli",
            "web 发版包里不带 cli/ 目录——要用 MCP / 命令行得有仓库检出（或把 cli/ 拷到那台机器）。",
          )}
        </li>
        <li>
          {t(
            "external.noteStdio",
            "MCP server 走 stdio、第一个工具调用才连 server；连不上（含 token 错）时每个调用返回点名 PI_CHAT_TOKEN 的错误，日志只在 stderr。",
          )}
        </li>
        <li>
          {t(
            "external.noteExit",
            "命令行退出码：0 完成 · 1 没正常收尾（中止 / 出错）· 2 用法错误 · 3 连不上 / 鉴权失败 · 4 等收尾超时。",
          )}
        </li>
      </ul>
    </div>
  );
}
