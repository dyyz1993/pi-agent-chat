/**
 * 设置页里几个短页（第 4 期 K7，照原型 v7）：MCP / 配置层级 / 插件 / 预览域名 / 关于。
 * 每页 = 大标题 + 一句说明 + 若干"一行一张卡"。数据全是运行时的真实来源（见各页注释）。
 */
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Puzzle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getProxyStatus, refreshProxyStatus, setProxyPreference, type ProxyStatus } from "../../../lib/proxy";
import { useSessionStore } from "../../../stores/use-session-store";
import { useStatusStore } from "../../../stores/use-status-store";
import { CopyAction } from "../../primitives/CopyAction";
import {
  SetCard,
  SetDot,
  SetH2,
  SetNote,
  SetSub,
  SetSwitch,
  SetTable,
  SetText,
  SetTitle,
} from "../settings-primitives";

// ── MCP ──────────────────────────────────────────────────────────────────────

interface McpRow {
  name: string;
  status: "connecting" | "connected" | "error" | "disconnected";
  toolCount: number;
  scope: "global" | "project";
  disabled?: boolean;
}

const EMPTY_MCP: McpRow[] = [];

/** MCP server 的"暴露方式"：上游没有暴露给 UI，所以不画这一列，改列作用域（全局 / 项目）。 */
export function McpSection({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation("settings");
  const servers = useStatusStore((s) => (sessionId ? (s.mcpServersBySession[sessionId] ?? EMPTY_MCP) : EMPTY_MCP));

  return (
    <div data-testid="settings-mcp">
      <SetTitle>{t("mcp.title")}</SetTitle>
      <SetSub>{t("mcp.sub")}</SetSub>
      {!sessionId ? (
        <SetNote>{t("mcp.needsSession")}</SetNote>
      ) : servers.length === 0 ? (
        <SetNote>{t("mcp.empty")}</SetNote>
      ) : (
        <SetTable
          testId="settings-mcp-table"
          head={[t("mcp.colName"), t("mcp.colStatus"), t("mcp.colScope"), t("mcp.colTools")]}
          rows={servers.map((srv) => [
            <span key="n" className="font-mono text-xs">
              {srv.name}
            </span>,
            <span key="s" className="inline-flex items-center gap-1.5 text-text-secondary">
              <SetDot on={srv.status === "connected" && !srv.disabled} />
              {srv.disabled
                ? t("mcp.stateDisabled")
                : srv.status === "connected"
                  ? t("mcp.stateConnected")
                  : srv.status === "error"
                    ? t("mcp.stateError")
                    : t("mcp.stateOffline")}
            </span>,
            <span key="sc" className="text-text-tertiary">
              {srv.scope === "global" ? t("mcp.scopeGlobal") : t("mcp.scopeProject")}
            </span>,
            <span key="c" className="text-text-secondary">
              {srv.toolCount}
            </span>,
          ])}
        />
      )}
      <SetNote>{t("mcp.filesNote")}</SetNote>
      <SetH2>{t("mcp.perSessionTitle")}</SetH2>
      <SetCard>
        <SetText title={t("mcp.perSession")} desc={t("mcp.perSessionDesc")} />
      </SetCard>
    </div>
  );
}

// ── 配置层级 ─────────────────────────────────────────────────────────────────

export function ConfigLayersSection() {
  const { t } = useTranslation("settings");
  const head = [
    t("configLayers.colItem"),
    t("configLayers.colGlobal"),
    t("configLayers.colProject"),
    t("configLayers.colSession"),
  ];
  const dash = <span className="text-text-tertiary">—</span>;
  const mono = (text: string) => (
    <span key={text} className="font-mono text-xs">
      {text}
    </span>
  );
  const cell = (key: string) => t(`configLayers.cells.${key}`);
  const rows: ReactNode[][] = [
    [<span key="a" className="font-medium">{t("configLayers.rowAgentsMd")}</span>, mono(cell("agentsMdGlobal")), mono(cell("agentsMdProject")), dash],
    [<span key="a" className="font-medium">{t("configLayers.rowAgents")}</span>, mono(cell("agentsGlobal")), mono(cell("agentsProject")), t("configLayers.cellSessionAgent")],
    [<span key="a" className="font-medium">{t("configLayers.rowSkills")}</span>, mono(cell("skillsGlobal")), mono(cell("skillsProject")), dash],
    [<span key="a" className="font-medium">{t("configLayers.rowPrompts")}</span>, mono(cell("promptsGlobal")), mono(cell("promptsProject")), dash],
    [<span key="a" className="font-medium">{t("configLayers.rowMcp")}</span>, mono(cell("mcpGlobal")), mono(cell("mcpProject")), dash],
    [<span key="a" className="font-medium">{t("configLayers.rowModels")}</span>, mono(cell("modelsGlobal")), dash, t("configLayers.cellSessionTier")],
    [<span key="a" className="font-medium">{t("configLayers.rowPermissions")}</span>, mono(cell("permissionsGlobal")), mono(cell("permissionsProject")), t("configLayers.cellSessionPermission")],
  ];
  return (
    <div data-testid="settings-config-layers">
      <SetTitle>{t("configLayers.title")}</SetTitle>
      <SetSub>{t("configLayers.sub")}</SetSub>
      <SetTable head={head} rows={rows} />
      <SetH2>{t("configLayers.rulesTitle")}</SetH2>
      <SetCard>
        <SetText title={t("configLayers.rules")} desc={t("configLayers.rulesDesc")} />
      </SetCard>
    </div>
  );
}

// ── 插件（扩展） ──────────────────────────────────────────────────────────────

export function PluginsSection({
  sessionId,
  canOpenPanel,
  onOpenPanel,
}: {
  sessionId: string | null;
  canOpenPanel: boolean;
  onOpenPanel: () => void;
}) {
  const { t } = useTranslation("settings");
  const plugins = useStatusStore((s) => s.plugins);
  const togglePluginEnabled = useStatusStore((s) => s.togglePluginEnabled);
  const projectPath = useSessionStore((s) => {
    if (!sessionId) return null;
    for (const [path, sessions] of Object.entries(s.sessionsByProject ?? {})) {
      if (sessions.some((sess) => sess.sessionId === sessionId)) return path;
    }
    return null;
  });

  return (
    <div data-testid="settings-plugins">
      <SetTitle>{t("plugins.title")}</SetTitle>
      <SetSub>{t("plugins.sub")}</SetSub>
      {!sessionId ? (
        <SetNote>{t("plugins.needsSession")}</SetNote>
      ) : plugins.length === 0 ? (
        <SetNote>{t("plugins.empty")}</SetNote>
      ) : (
        plugins.map((p) => (
          <SetCard key={p.path} testId={`settings-plugin-${p.name}`}>
            <SetText
              title={p.name}
              desc={`${p.toolNames.length} ${t("plugins.tools")} · ${
                p.scope === "global" ? t("plugins.scopeGlobal") : t("plugins.scopeProject")
              }`}
            />
            <SetSwitch
              testId={`settings-plugin-switch-${p.name}`}
              label={p.name}
              checked={p.enabled}
              disabled={!projectPath}
              onChange={() => {
                if (!sessionId || !projectPath) return;
                togglePluginEnabled(sessionId, projectPath, p.path);
              }}
            />
          </SetCard>
        ))
      )}

      <SetH2>{t("plugins.howToTitle")}</SetH2>
      <SetCard>
        <SetText title={t("plugins.howTo")} desc={t("plugins.howToDesc")} />
      </SetCard>
      <button
        type="button"
        disabled={!canOpenPanel}
        data-testid="settings-resources-open-plugins"
        onClick={canOpenPanel ? onOpenPanel : undefined}
        className="mb-1.5 flex w-full items-center gap-3 rounded-xl border border-border-primary bg-bg-elevated px-3 py-2.5 text-left text-[13px] transition-colors hover:bg-bg-tertiary disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-bg-elevated"
      >
        <SetText
          title={t("plugins.openPanel")}
          desc={canOpenPanel ? t("plugins.openPanelDesc") : t("resources.needsSession")}
        />
        <Puzzle className="h-4 w-4 shrink-0 text-text-tertiary" />
      </button>
    </div>
  );
}

// ── 预览域名（+ 网络代理） ─────────────────────────────────────────────────────

export function PreviewSection() {
  const { t } = useTranslation("settings");
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus>(() => getProxyStatus());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    refreshProxyStatus()
      .then((s) => {
        if (!cancelled) setProxyStatus(s);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleProxy = () => {
    setLoading(true);
    setProxyPreference(!proxyStatus.preferred)
      .then((s) => setProxyStatus(s))
      .catch(() => setProxyStatus(getProxyStatus()))
      .finally(() => setLoading(false));
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div data-testid="settings-preview">
      <SetTitle>{t("preview.title")}</SetTitle>
      <SetSub>{t("preview.sub")}</SetSub>
      <SetH2>{t("preview.providerTitle")}</SetH2>
      <SetCard>
        <SetText title={t("preview.provider")} desc={t("preview.providerDesc")} />
        <span className="shrink-0 text-xs text-text-secondary">
          {proxyStatus.configured ? t("preview.providerShanbox") : t("preview.providerNone")}
        </span>
      </SetCard>
      <SetCard>
        <SetText
          title={t("proxyEnabled")}
          desc={
            loading
              ? t("proxyStatusChecking")
              : proxyStatus.active
                ? t("proxyStatusActive")
                : proxyStatus.configured === false
                  ? t("proxyStatusNotConfigured")
                  : proxyStatus.preferred
                    ? t("proxyStatusPreferred")
                    : t("proxyStatusDisabled")
          }
        />
        <SetSwitch
          checked={proxyStatus.preferred}
          onChange={toggleProxy}
          disabled={loading}
          label={t("proxyEnabled")}
        />
      </SetCard>
      {origin ? (
        <SetCard>
          <SetText title={origin} desc={t("preview.serverUrlDesc")} mono />
          <CopyAction text={origin} size="xs" />
        </SetCard>
      ) : null}
      <SetH2>{t("preview.noCfTitle")}</SetH2>
      <SetCard>
        <SetText title={t("preview.noCf")} desc={t("preview.noCfDesc")} />
      </SetCard>
    </div>
  );
}

// ── 关于 ─────────────────────────────────────────────────────────────────────

export function AboutSection() {
  const { t } = useTranslation("settings");
  return (
    <div data-testid="settings-about">
      <SetTitle>{t("about.title")}</SetTitle>
      <SetSub>{t("about.sub")}</SetSub>
      <SetCard>
        <SetText title="pi-agent-chat 1.1.5" desc={t("about.runtimeDesc")} />
      </SetCard>
    </div>
  );
}
