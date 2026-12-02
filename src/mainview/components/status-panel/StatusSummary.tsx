/**
 * 状态面板顶部的 4 行摘要（第 4 期 K9，照原型 v7 的「状态」页）：
 *   ⚡ 模型 glm-5.4   档位 pro
 *   ◫ 扩展 25 个   run-resume、file-review、bash-ext、coordinator…
 *   ⚡ MCP 3 个已连接   pi-agent-chat · github · playwright
 *   ▤ 机器 本机   项目目录 · ~/Project/x
 * 一眼看全这个会话"用的什么"；细节（权限 / Shell / MCP 工具 / LSP / 插件 / 技能 / Loop）仍在下面的分区里，一个没删。
 * 数据全是运行时真实来源：currentModel / 档位 store / 插件列表 / MCP 状态表 / 远程项目表 + worktree 路径判定。
 */
import { Boxes, Plug, Server, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useRemoteHostOf } from "../../stores/use-remote-projects-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useStatusStore } from "../../stores/use-status-store";
import { useTierStore } from "../../stores/use-tier-store";
import { isIsolatedWorktreePath } from "../session-first/SessionRow";

export function StatusSummary({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation("status");

  const currentModel = useSessionStore((s) => s.currentModel);
  const projectPath = useSessionStore((s) => {
    if (!sessionId) return undefined;
    for (const [path, sessions] of Object.entries(s.sessionsByProject ?? {})) {
      if (sessions.some((sess) => sess.sessionId === sessionId)) return path;
    }
    return undefined;
  });
  const currentTier = useTierStore((s) =>
    sessionId && projectPath ? s.getCurrentTierForSession(sessionId, projectPath) : null,
  );
  const plugins = useStatusStore((s) => s.plugins);
  const mcpServers = useStatusStore(
    useShallow((s) => (sessionId ? (s.mcpServersBySession[sessionId] ?? EMPTY) : EMPTY)),
  );
  const remoteHost = useRemoteHostOf(projectPath);

  const modelLabel = currentModel ? currentModel.id : t("summary.noModel");
  const tierLabel = currentTier ? t(`tier${currentTier[0].toUpperCase()}${currentTier.slice(1)}`) : null;
  const pluginNames = plugins.map((p) => p.name).filter((n) => !n.startsWith("_"));
  const connectedMcp = mcpServers.filter((srv) => srv.status === "connected" && !srv.disabled);
  const isolated = projectPath ? isIsolatedWorktreePath(projectPath) : false;

  return (
    <div
      className="flex w-full flex-col gap-1.5 px-1 py-1.5 text-[13px]"
      data-testid="status-summary"
    >
      <SummaryRow icon={<Zap className="h-3.5 w-3.5" />} label={t("summary.model")} testId="status-summary-model">
        <b className="shrink-0 whitespace-nowrap font-semibold">{modelLabel}</b>
        <span className="min-w-0 truncate font-mono text-xs text-text-tertiary">
          {tierLabel ? t("summary.tier", { tier: tierLabel }) : t("summary.noTier")}
        </span>
      </SummaryRow>
      <SummaryRow icon={<Boxes className="h-3.5 w-3.5" />} label={t("summary.extensions")} testId="status-summary-extensions">
        <b className="shrink-0 whitespace-nowrap font-semibold">{t("summary.count", { count: pluginNames.length })}</b>
        <span className="min-w-0 truncate font-mono text-xs text-text-tertiary">
          {pluginNames.slice(0, 4).join(" · ")}
          {pluginNames.length > 4 ? "…" : ""}
        </span>
      </SummaryRow>
      <SummaryRow icon={<Plug className="h-3.5 w-3.5" />} label="MCP" testId="status-summary-mcp">
        <b className="shrink-0 whitespace-nowrap font-semibold">
          {t(connectedMcp.length > 0 ? "summary.mcpConnected" : "summary.mcpNone", { count: connectedMcp.length })}
        </b>
        <span className="min-w-0 truncate font-mono text-xs text-text-tertiary">
          {connectedMcp.map((srv) => srv.name).join(" · ") || t("summary.mcpNoServers")}
        </span>
      </SummaryRow>
      <SummaryRow icon={<Server className="h-3.5 w-3.5" />} label={t("summary.machine")} testId="status-summary-machine">
        <b className="shrink-0 whitespace-nowrap font-semibold">{remoteHost?.host ?? t("home:machine.local")}</b>
        <span className="min-w-0 truncate font-mono text-xs text-text-tertiary">
          {isolated ? t("summary.isolatedWorktree") : t("summary.projectDir")} · {projectPath ?? t("summary.noProject")}
        </span>
      </SummaryRow>
    </div>
  );
}

const EMPTY: never[] = [];

function SummaryRow({
  icon,
  label,
  testId,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[26px] items-center gap-2 text-text-secondary" data-testid={testId}>
      <span className="shrink-0 text-text-tertiary">{icon}</span>
      <span className="shrink-0">{label}</span>
      <span className="flex min-w-0 items-center gap-2 text-text-primary">{children}</span>
    </div>
  );
}
