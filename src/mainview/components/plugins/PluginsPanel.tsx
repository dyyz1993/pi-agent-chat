/**
 * 工作区「插件」面板（第 4 期 K10，照原型 v7 的「插件」页）：这个会话实际加载的扩展，一张卡一个——
 * 图标 + 名字 + 一行灰色说明（工具数 / 命令数 / 来源）+ 右侧开关；带 UI 面板的扩展把面板直接画在卡里
 * （沙箱 iframe，第 4 期 PR-H 的 `PluginPanelFrame`）。以前「插件」页签借用的是「资源」面板
 * （上下文文件 / Agents / Skills / MCP 一览），那个面板现在只从「＋ › 更多 › 资源」进。
 *
 * 数据全是运行时的：扩展列表和开关走 `useStatusStore`（`togglePluginEnabled` 写 settings + reload），
 * 面板清单走 `useUiPanelsStore`。运行时不报扩展的"描述 / 来源"——说明行只写注册面上能数出来的事实
 * （工具 / 命令 / 通道 / 事件 / 面板数），不按路径猜全局还是项目级。
 */
import { useEffect } from "react";
import { Boxes, Plug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../stores/use-session-store";
import { useStatusStore } from "../../stores/use-status-store";
import { useUiPanelsStore } from "../../stores/use-ui-panels-store";
import { PluginPanelFrame } from "../workspace/PluginPanelFrame";

export function PluginsPanel({ activeSessionId }: { activeSessionId: string | null }) {
  const { t } = useTranslation("status");
  const plugins = useStatusStore((s) => s.plugins);
  const togglePluginEnabled = useStatusStore((s) => s.togglePluginEnabled);
  const uiPanels = useUiPanelsStore((s) =>
    activeSessionId ? (s.panelsBySession[activeSessionId] ?? EMPTY_PANELS) : EMPTY_PANELS,
  );
  useEffect(() => {
    if (!activeSessionId) return;
    void useUiPanelsStore.getState().load(activeSessionId);
  }, [activeSessionId]);
  const projectPath = useSessionStore((s) => {
    if (!activeSessionId) return null;
    for (const [path, sessions] of Object.entries(s.sessionsByProject ?? {})) {
      if (sessions.some((sess) => sess.sessionId === activeSessionId)) return path;
    }
    return null;
  });

  // 内部模块（_host / _multi-compaction / _compat）不是用户眼里的"插件"；带 UI 面板的排在前面（照原型）
  const panelCount = (name: string) => uiPanels.filter((panel) => panel.extension === name).length;
  const visible = plugins
    .filter((p) => !p.name.startsWith("_"))
    .sort((a, b) => panelCount(b.name) - panelCount(a.name));

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[760px] flex-col gap-2 px-3 py-3" data-testid="plugins-panel">
        {!activeSessionId ? (
          <p className="px-1 py-2 text-xs text-text-tertiary">{t("pluginPanel.needsSession")}</p>
        ) : visible.length === 0 ? (
          <p className="px-1 py-2 text-xs text-text-tertiary">{t("pluginPanel.empty")}</p>
        ) : (
          visible.map((p) => {
            const panels = uiPanels.filter((panel) => panel.extension === p.name);
            // 来源（全局 / 项目）运行时不报、按路径猜必错（app 自带扩展走 -e 从仓库加载，永远不在家目录下）——只写事实
            const facts = [
              p.toolNames.length > 0 ? t("pluginPanel.tools", { count: p.toolNames.length }) : null,
              p.commandNames.length > 0 ? t("pluginPanel.commands", { count: p.commandNames.length }) : null,
              p.channelNames.length > 0 ? t("pluginPanel.channels", { count: p.channelNames.length }) : null,
              p.eventNames.length > 0 ? t("pluginPanel.events", { count: p.eventNames.length }) : null,
              panels.length > 0 ? t("pluginPanel.hasPanel", { count: panels.length }) : null,
            ].filter(Boolean);
            return (
              <div
                key={p.path}
                className="rounded-xl border border-border-primary bg-bg-elevated px-3 py-2.5 text-[13px]"
                data-testid={`plugin-card-${p.name}`}
                data-enabled={p.enabled ? "true" : "false"}
              >
                <div className="flex items-center gap-2">
                  {panels.length > 0 ? (
                    <Boxes className="h-3.5 w-3.5 shrink-0 text-text-tertiary" />
                  ) : (
                    <Plug className="h-3.5 w-3.5 shrink-0 text-text-tertiary" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-text-primary">{p.name}</span>
                    <span className="block truncate text-xs text-text-tertiary">
                      {facts.length > 0
                        ? facts.join(" · ")
                        : p.enabled
                          ? t("pluginPanel.loaded")
                          : t("pluginPanel.disabled")}
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={p.enabled}
                    aria-label={p.name}
                    data-testid={`plugin-switch-${p.name}`}
                    disabled={!projectPath}
                    onClick={() => {
                      if (!activeSessionId || !projectPath) return;
                      togglePluginEnabled(activeSessionId, projectPath, p.path);
                    }}
                    className={`relative h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                      p.enabled ? "bg-[var(--color-accent-strong)]" : "bg-border-secondary"
                    }`}
                  >
                    <span
                      className={`pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform ${
                        p.enabled ? "translate-x-4" : ""
                      }`}
                    />
                  </button>
                </div>
                {p.enabled &&
                  panels.map((panel) => (
                    <div key={panel.id} className="mt-2 h-[170px] overflow-hidden rounded-lg border border-border-primary">
                      <PluginPanelFrame sessionId={activeSessionId} panelId={panel.id} />
                    </div>
                  ))}
              </div>
            );
          })
        )}
        <p className="flex items-center gap-1.5 px-1 pt-1 text-xs text-text-tertiary">
          <Boxes className="h-3.5 w-3.5 shrink-0" />
          {t("pluginPanel.note")}
        </p>
      </div>
    </div>
  );
}

const EMPTY_PANELS: NonNullable<ReturnType<typeof useUiPanelsStore.getState>["panelsBySession"][string]> = [];
