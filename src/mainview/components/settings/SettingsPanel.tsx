/**
 * 设置面板（第 4 期 K7 照原型 v7 重排）：**单级导航**（196px 左栏，13px，选中 = 浅紫底），
 * 右边内容区最宽 760px；每页 = 大标题 + 一句说明 + 若干"一行一张卡"（见 settings-primitives）。
 * 以前是两级（4 组 → 10 页）+ 一堆带边框的卡片，导航和原型完全不一样。
 *
 * 各页的实现在 sections/：真实数据、真实行为都在那里，本文件只管导航、布局、关闭和恢复默认。
 */
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Bell,
  Boxes,
  FolderOpen,
  Info,
  Layers,
  MessageSquareText,
  Network,
  Settings,
  SlidersHorizontal,
  Trophy,
  X,
  Zap,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSettingsStore, useRetryConfigStore } from "../../stores/use-settings-store";
import { isDesktopRemoteMode, normalizeRemoteWsUrl } from "../../lib/api-client";
import { useSessionStore } from "../../stores/use-session-store";
import { useTierStore } from "../../stores/use-tier-store";
import { useWorkspaceTabsStore } from "../../stores/use-workspace-tabs-store";
import { Button, IconButton } from "../primitives";
import { UsagePanel } from "../usage-panel/UsagePanel";
import { useFocusTrap } from "../../hooks/use-focus-trap";
import { resolveSettingsTab, SETTINGS_NAV, type SettingsTabId } from "./settings-tabs";
import { ModelsSection } from "./sections/ModelsSection";
import { TiersSection } from "./sections/TiersSection";
import { McpSection, ConfigLayersSection, PluginsSection, PreviewSection, AboutSection } from "./sections/ShortPages";
import { SpaceSection } from "./sections/SpaceSection";
import { DisplaySection } from "./sections/DisplaySection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { MachinesSection } from "./sections/MachinesSection";
import { ExternalAgentsSection } from "./sections/ExternalAgentsSection";
import { SetCard, SetH2, SetSub, SetText, SetTitle } from "./settings-primitives";

interface SettingsPanelProps {
  onClose: () => void;
  /** 打开时落到哪一页（首页胶囊 / 资源入口用；旧 id project / retry 自动跳到现在所在的页） */
  initialTab?: SettingsTabId;
}

/** 导航：顺序照原型，我们多出来的四页插在归属最近的位置 */
const NAV: Array<{ id: SettingsTabId; icon: ComponentType<{ className?: string }> }> = [
  { id: "models", icon: Zap },
  { id: "tiers", icon: Layers },
  { id: "mcp", icon: Network },
  { id: "machines", icon: Boxes },
  { id: "space", icon: FolderOpen },
  { id: "display", icon: SlidersHorizontal },
  { id: "notifications", icon: Bell },
  { id: "config", icon: Layers },
  { id: "resources", icon: Boxes },
  { id: "network", icon: Network },
  { id: "external", icon: MessageSquareText },
  { id: "usage", icon: Trophy },
  { id: "about", icon: Info },
];

export function SettingsPanel({ onClose, initialTab }: SettingsPanelProps) {
  const { t } = useTranslation("settings");
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTabRaw] = useState<SettingsTabId>(resolveSettingsTab(initialTab ?? "models"));
  const setActiveTab = useCallback((tab: SettingsTabId) => setActiveTabRaw(resolveSettingsTab(tab)), []);

  const sessionId = useSessionStore((s) => s.activeSessionId);
  const availableModels = useSessionStore((s) => s.availableModels);
  const fetchModelState = useSessionStore((s) => s.fetchModelState);
  const proTierModel = useTierProModel();
  const hostMounted = useWorkspaceTabsStore((s) => s.hostMounted);

  // 可用模型要有会话才读得到；首页打开设置时 activeSessionId 为空 → 模型表显示"先进一个会话"
  useEffect(() => {
    if (!sessionId) return;
    fetchModelState(sessionId);
  }, [sessionId, fetchModelState]);

  const desktopRemote = isDesktopRemoteMode();
  const reset = useSettingsStore((s) => s.reset);
  const resetRetryConfig = useRetryConfigStore((s) => s.resetRetryConfig);

  useFocusTrap(panelRef, { onEscape: onClose });

  const canOpenPanel = Boolean(sessionId) && hostMounted;

  const content: Record<SettingsTabId, ReactNode> = {
    models: (
      <ModelsSection
        sessionId={sessionId}
        availableModels={availableModels}
        proModelLabel={proTierModel}
        onGoTiers={() => setActiveTab("tiers")}
      />
    ),
    tiers: <TiersSection />,
    mcp: <McpSection sessionId={sessionId} />,
    machines: (
      <div data-testid="settings-machines-page">
        <SetTitle>{t("machinesTitle")}</SetTitle>
        <SetSub>{t("machines.desc")}</SetSub>
        <MachinesSection />
      </div>
    ),
    space: <SpaceSection />,
    display: <DisplaySection />,
    notifications: <NotificationsSection />,
    config: <ConfigLayersSection />,
    resources: <PluginsSection sessionId={sessionId} canOpenPanel={canOpenPanel} onOpenPanel={() => {
      if (!sessionId) return;
      useWorkspaceTabsStore.getState().openPanel(sessionId, "plugins");
      onClose();
    }} />,
    network: (
      <>
        <PreviewSection />
        {desktopRemote ? <RemoteServerSection /> : null}
      </>
    ),
    external: (
      <div data-testid="settings-external-page">
        <SetTitle>{t("externalTitle")}</SetTitle>
        <SetSub>{t("external.whatDesc")}</SetSub>
        <ExternalAgentsSection />
      </div>
    ),
    usage: <UsagePanel scope="global" embedded />,
    about: <AboutSection />,
    // 旧 id 的别名：内容和目标页一致（resolveSettingsTab 已把它们映射走，这里只是让 Record 完整）
    project: <SpaceSection />,
    retry: <ModelsSection sessionId={sessionId} availableModels={availableModels} proModelLabel={proTierModel} onGoTiers={() => setActiveTab("tiers")} />,
  };

  const panel = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="settings-panel"
      className="fixed inset-0 z-modal flex flex-col overflow-hidden bg-bg-primary text-text-primary"
    >
      <h2 id={titleId} className="sr-only">
        {t("title")}
      </h2>
      {/* 原型没有顶栏：「关闭」是浮在内容区右上角的一个小按钮（safe-area 用绝对定位的容器兜住） */}
      <div
        className="pointer-events-none absolute right-0 z-10 flex items-center"
        style={{ paddingTop: "env(safe-area-inset-top, 0px)", paddingRight: "calc(1.5rem + env(safe-area-inset-right, 0px))" }}
      >
        <IconButton
          label={t("close")}
          size="sm"
          onClick={onClose}
          className="pointer-events-auto mt-5 rounded-md border border-border-secondary bg-bg-elevated shadow-subtle"
          data-testid="settings-close-btn"
        >
          <X className="h-4 w-4" />
        </IconButton>
      </div>

      {/* 手机：横向滚动的页签（原型 .narrow .settings nav）；手机没有左栏，页签行自己带 safe-area 顶距 */}
      <div
        className="surface-header-safe-top flex shrink-0 gap-1 overflow-x-auto border-b border-border-primary bg-bg-secondary px-2 py-2 scrollbar-none md:hidden"
        style={{ paddingLeft: "calc(0.5rem + env(safe-area-inset-left, 0px))" }}
      >
        {SETTINGS_NAV.map((id) => {
          const Icon = NAV.find((n) => n.id === id)?.icon ?? Settings;
          const selected = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              data-testid={`settings-mobile-tab-${id}`}
              onClick={() => setActiveTab(id)}
              className={`flex min-h-[44px] shrink-0 items-center gap-2 rounded-lg px-3 text-[13px] transition-colors ${
                selected ? "bg-accent-muted font-medium text-text-primary" : "text-text-secondary hover:bg-bg-tertiary"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {t(`nav.${id}`)}
            </button>
          );
        })}
      </div>

      <div className="flex min-h-0 flex-1">
        {/* 桌面：单级导航（原型 .settings nav：196px，13px，选中浅紫底） */}
        <nav className="hidden w-[196px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border-primary bg-bg-secondary p-3 md:flex">
          <div className="mb-2 flex items-center gap-2 px-2.5 pb-2 pt-1.5 text-[13px] font-semibold text-text-primary">
            <Settings className="h-4 w-4 text-text-tertiary" />
            {t("title")}
          </div>
          {SETTINGS_NAV.map((id) => {
            const Icon = NAV.find((n) => n.id === id)?.icon ?? Settings;
            const selected = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`settings-tab-${id}`}
                aria-current={selected ? "page" : undefined}
                onClick={() => setActiveTab(id)}
                className={`flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors ${
                  selected ? "bg-accent-muted font-medium text-text-primary" : "text-text-secondary hover:bg-bg-tertiary hover:text-text-primary"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="min-w-0 truncate">{t(`nav.${id}`)}</span>
              </button>
            );
          })}
          <div className="mt-auto px-2.5 pt-3">
            <button
              type="button"
              data-testid="settings-reset"
              onClick={() => {
                reset();
                resetRetryConfig();
              }}
              className="flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
            >
              <Activity className="h-4 w-4 shrink-0" />
              {t("reset")}
            </button>
          </div>
        </nav>

        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className="w-full max-w-[760px] px-6 pb-8 pt-5" data-testid={`settings-page-${activeTab}`}>
            {content[activeTab]}
          </div>
        </main>
      </div>

      {/* 手机：恢复默认 + 关闭 */}
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-t border-border-primary bg-bg-secondary px-4 py-2 md:hidden"
        style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))" }}
      >
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            reset();
            resetRetryConfig();
          }}
        >
          {t("reset")}
        </Button>
        <Button size="sm" variant="primary" onClick={onClose}>
          {t("close")}
        </Button>
      </div>
    </div>
  );

  if (typeof document === "undefined") return null;
  return createPortal(panel, document.body);
}

/** 档位 Pro 当前绑的模型显示名（"全局默认"卡展示用）；没绑 / 没会话 = 空 */
function useTierProModel(): string {
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const availableModels = useSessionStore((s) => s.availableModels);
  const globalDefaults = useTierStore((s) => s.globalDefaults);
  const fetchTierConfig = useTierStore((s) => s.fetchTierConfig);
  useEffect(() => {
    if (!sessionId) return;
    fetchTierConfig(sessionId);
  }, [sessionId, fetchTierConfig]);
  const key = globalDefaults.pro ?? "";
  if (!key) return "";
  const hit = availableModels.find((m) => `${m.provider}/${m.id}` === key || m.id === key);
  return hit?.name ?? key;
}

function RemoteServerSection() {
  const { t } = useTranslation("settings");
  const desktopRemote = isDesktopRemoteMode();
  const [urlDraft, setUrlDraft] = useState(() => {
    try {
      return localStorage.getItem("rpc-websocket-url") ?? "";
    } catch {
      return "";
    }
  });
  const [tokenDraft, setTokenDraft] = useState(() => {
    try {
      return localStorage.getItem("rpc-auth-token") ?? "";
    } catch {
      return "";
    }
  });
  const [error, setError] = useState<string | null>(null);

  const save = () => {
    const normalized = normalizeRemoteWsUrl(urlDraft);
    if (!normalized) {
      setError(t("remoteServerInvalid"));
      return;
    }
    try {
      localStorage.setItem("rpc-websocket-url", normalized);
      if (tokenDraft.trim()) localStorage.setItem("rpc-auth-token", tokenDraft.trim());
      else localStorage.removeItem("rpc-auth-token");
    } catch {
      return;
    }
    window.location.reload();
  };
  const disconnect = () => {
    try {
      localStorage.removeItem("rpc-websocket-url");
      localStorage.removeItem("rpc-auth-token");
    } catch {
      return;
    }
    window.location.reload();
  };

  return (
    <>
      <SetH2>{t("remoteServerTitle")}</SetH2>
      <SetCard>
        <SetText title={t("remoteServerActive")} desc={t("remoteServerDesc")} />
      </SetCard>
      <SetCard>
        <div className="min-w-0 flex-1">
          <label className="block">
            <span className="text-xs text-text-secondary">{t("remoteServerUrl")}</span>
            <input
              type="text"
              value={urlDraft}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                setError(null);
              }}
              placeholder={t("remoteServerUrlPlaceholder")}
              spellCheck={false}
              className="mt-1 w-full rounded-md border border-border-secondary bg-bg-primary px-2.5 py-1.5 font-mono text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
            />
            <span className="mt-0.5 block text-xs text-text-tertiary">{t("remoteServerUrlDesc")}</span>
          </label>
          {error ? <p className="mt-1 text-xs text-status-error">{error}</p> : null}
          <label className="mt-2 block">
            <span className="text-xs text-text-secondary">{t("remoteServerToken")}</span>
            <input
              type="password"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              spellCheck={false}
              className="mt-1 w-full rounded-md border border-border-secondary bg-bg-primary px-2.5 py-1.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
            />
          </label>
          <div className="mt-3 flex items-center gap-2">
            <Button size="sm" variant="primary" onClick={save}>
              {t("remoteServerSave")}
            </Button>
            {desktopRemote ? (
              <Button size="sm" variant="ghost" onClick={disconnect}>
                {t("remoteServerDisconnect")}
              </Button>
            ) : null}
          </div>
        </div>
      </SetCard>
    </>
  );
}
