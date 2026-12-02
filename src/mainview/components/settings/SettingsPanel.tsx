import {
  useEffect,
  useCallback,
  useId,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  AlertTriangle,
  Bell,
  Boxes,
  Brain,
  CheckCircle2,
  FolderOpen,
  MessageSquareText,
  Network,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Target,
  Trophy,
  X,
  Zap,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  FONT_PRESET_OPTIONS,
  useSettingsStore,
  type ToggleSettingKey,
  useRetryConfigStore,
  RETRY_DEFAULTS,
} from "../../stores/use-settings-store";
import {
  apiClient,
  isDesktopRemoteMode,
  normalizeRemoteWsUrl,
} from "../../lib/api-client";
import { useSessionStore } from "../../stores/use-session-store";
import { useTierStore, TIER_KEYS, type TierKey } from "../../stores/use-tier-store";
import { useThemeStore } from "../../stores/use-theme-store";
import { ModelPickerButton } from "../model-picker/ModelPickerButton";
import { Button, DropdownSelect, IconButton } from "../primitives";
import { UsagePanel } from "../usage-panel/UsagePanel";
import { useFocusTrap } from "../../hooks/use-focus-trap";
import {
  getProxyStatus,
  refreshProxyStatus,
  setProxyPreference,
  type ProxyStatus,
} from "../../lib/proxy";
import { createLogger } from "../../../shared/lib/logger";
import { useAsyncGuard } from "../../hooks/use-async-guard";
import type { SettingsTabId } from "./settings-tabs";
import { MachinesSection } from "./sections/MachinesSection";
import { DefaultSpaceRow } from "./sections/DefaultSpaceRow";
import { ResourcesSection } from "./sections/ResourcesSection";
import { ExternalAgentsSection } from "./sections/ExternalAgentsSection";

const log = createLogger("settings");

interface SettingsPanelProps {
  onClose: () => void;
  /** 打开时落到哪一页（首页底部的「档位」「MCP」胶囊用） */
  initialTab?: SettingsTabId;
}

const TOGGLE_ITEMS: {
  key: ToggleSettingKey;
  labelKey: string;
  descKey: string;
}[] = [
  { key: "showToolCalls", labelKey: "showToolCalls", descKey: "showToolCallsDesc" },
  { key: "showToolResults", labelKey: "showToolResults", descKey: "showToolResultsDesc" },
  { key: "showThinking", labelKey: "showThinking", descKey: "showThinkingDesc" },
  { key: "collapseThinking", labelKey: "collapseThinking", descKey: "collapseThinkingDesc" },
  { key: "collapseToolCards", labelKey: "collapseToolCards", descKey: "collapseToolCardsDesc" },
  { key: "turnContainers", labelKey: "turnContainers", descKey: "turnContainersDesc" },
  { key: "showTimeline", labelKey: "showTimeline", descKey: "showTimelineDesc" },
  { key: "showMemoryEntries", labelKey: "showMemoryEntries", descKey: "showMemoryEntriesDesc" },
  { key: "showCacheDisplay", labelKey: "showCacheDisplay", descKey: "showCacheDisplayDesc" },
];

const RETRY_OPTIONS = [
  { value: 1, label: "1" },
  { value: 3, label: "3" },
  { value: 5, label: "5" },
  { value: 8, label: "8" },
  { value: 10, label: "10" },
  { value: 15, label: "15" },
  { value: 20, label: "20" },
];

const BASE_DELAY_OPTIONS = [
  { value: 5000, label: "5s" },
  { value: 10000, label: "10s" },
  { value: 15000, label: "15s" },
  { value: 30000, label: "30s" },
  { value: 60000, label: "60s" },
  { value: 120000, label: "120s" },
];

const MAX_DELAY_OPTIONS = [
  { value: 60000, label: "1min" },
  { value: 300000, label: "5min" },
  { value: 600000, label: "10min" },
  { value: 900000, label: "15min" },
  { value: 1800000, label: "30min" },
  { value: 3600000, label: "60min" },
];

type SettingsGroupId = "conversation" | "agent" | "connection" | "workspace";

const SETTINGS_TABS: Array<{
  id: SettingsTabId;
  icon: ComponentType<{ className?: string }>;
  label: string;
}> = [
  { id: "display", icon: SlidersHorizontal, label: "显示" },
  { id: "retry", icon: Activity, label: "重试" },
  { id: "notifications", icon: Bell, label: "通知" },
  { id: "models", icon: Brain, label: "模型" },
  { id: "usage", icon: Trophy, label: "战绩" },
  { id: "project", icon: FolderOpen, label: "项目" },
  { id: "machines", icon: Server, label: "机器" },
  { id: "resources", icon: Boxes, label: "扩展与资源" },
  { id: "external", icon: MessageSquareText, label: "外部 Agent" },
  { id: "network", icon: Network, label: "网络" },
];

const SETTINGS_GROUPS: Array<{
  id: SettingsGroupId;
  icon: ComponentType<{ className?: string }>;
  label: string;
  items: SettingsTabId[];
}> = [
  { id: "conversation", icon: SlidersHorizontal, label: "对话", items: ["display", "retry"] },
  { id: "agent", icon: Brain, label: "Agent", items: ["models", "usage", "notifications"] },
  { id: "workspace", icon: FolderOpen, label: "工作区", items: ["project", "machines", "resources"] },
  { id: "connection", icon: Network, label: "连接", items: ["network", "external"] },
];

function getSettingsTab(tabId: SettingsTabId) {
  return SETTINGS_TABS.find((tab) => tab.id === tabId) ?? SETTINGS_TABS[0];
}

type TierSaveMessage = {
  type: "success" | "error";
  text: string;
};

export function SettingsPanel({ onClose, initialTab }: SettingsPanelProps) {
  const { t } = useTranslation("settings");
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab ?? "display");
  const settings = useSettingsStore();
  const appTheme = useThemeStore((s) => s.theme);
  const setAppTheme = useThemeStore((s) => s.setTheme);
  const appLanguage = useThemeStore((s) => s.language);
  const setAppLanguage = useThemeStore((s) => s.setLanguage);
  const toggle = useSettingsStore((s) => s.toggle);
  const reset = useSettingsStore((s) => s.reset);
  const chatViewMode = useSettingsStore((s) => s.chatViewMode);
  const setViewMode = useSettingsStore((s) => s.setViewMode);
  const fontPreset = useSettingsStore((s) => s.fontPreset);
  const setFontPreset = useSettingsStore((s) => s.setFontPreset);

  const retryConfig = useRetryConfigStore();
  const setRetryConfig = useRetryConfigStore((s) => s.setRetryConfig);
  const resetRetryConfig = useRetryConfigStore((s) => s.resetRetryConfig);

  // Push notification toggles (server reads these at agent_end push time)
  const [pushEnabled, setPushEnabled] = useState<boolean | null>(null);
  const [immersiveOpen, setImmersiveOpen] = useState<boolean>(true);
  const [presenceSuppress, setPresenceSuppress] = useState<boolean>(true);

  // Desktop remote-server connection (desktop shell only)
  const desktopRemote = isDesktopRemoteMode();
  const [remoteUrlDraft, setRemoteUrlDraft] = useState<string>(() => {
    try {
      return localStorage.getItem("rpc-websocket-url") ?? "";
    } catch {
      return "";
    }
  });
  const [remoteTokenDraft, setRemoteTokenDraft] = useState<string>(() => {
    try {
      return localStorage.getItem("rpc-auth-token") ?? "";
    } catch {
      return "";
    }
  });
  const [remoteUrlError, setRemoteUrlError] = useState<string | null>(null);

  const saveRemoteServer = () => {
    const normalized = normalizeRemoteWsUrl(remoteUrlDraft);
    if (!normalized) {
      setRemoteUrlError(t("remoteServerInvalid"));
      return;
    }
    try {
      localStorage.setItem("rpc-websocket-url", normalized);
      if (remoteTokenDraft.trim()) {
        localStorage.setItem("rpc-auth-token", remoteTokenDraft.trim());
      } else {
        localStorage.removeItem("rpc-auth-token");
      }
    } catch {
      return;
    }
    window.location.reload();
  };

  const disconnectRemoteServer = () => {
    try {
      localStorage.removeItem("rpc-websocket-url");
      localStorage.removeItem("rpc-auth-token");
    } catch {
      return;
    }
    window.location.reload();
  };

  useEffect(() => {
    let cancelled = false;
    apiClient.call("notification.getSettings", {})
      .then((settings) => {
        if (cancelled) return;
        setPushEnabled(Boolean(settings.agentEndPushEnabled));
        setImmersiveOpen(Boolean(settings.immersiveOpen));
        setPresenceSuppress(Boolean(settings.presenceSuppress));
      })
      .catch(() => {
        if (!cancelled) {
          setPushEnabled(true);
          setImmersiveOpen(true);
          setPresenceSuppress(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const persistPushSetting = useCallback(
    (
      method:
        | "notification.setAgentEndPushEnabled"
        | "notification.setAgentEndPushImmersive"
        | "notification.setAgentEndPresenceSuppress",
      value: boolean,
    ) => {
      apiClient.call(method, { enabled: value }).catch(() => {});
    },
    [],
  );
  const togglePushEnabled = useCallback(() => {
    const current = pushEnabled ?? true;
    const next = !current;
    setPushEnabled(next);
    persistPushSetting("notification.setAgentEndPushEnabled", next);
  }, [pushEnabled, persistPushSetting]);
  const toggleImmersiveOpen = useCallback(() => {
    const next = !immersiveOpen;
    setImmersiveOpen(next);
    persistPushSetting("notification.setAgentEndPushImmersive", next);
  }, [immersiveOpen, persistPushSetting]);
  const togglePresenceSuppress = useCallback(() => {
    const next = !presenceSuppress;
    setPresenceSuppress(next);
    persistPushSetting("notification.setAgentEndPresenceSuppress", next);
  }, [presenceSuppress, persistPushSetting]);

  const sessionId = useSessionStore((s) => s.activeSessionId);
  const availableModels = useSessionStore((s) => s.availableModels);
  const fetchModelState = useSessionStore((s) => s.fetchModelState);

  // 查找当前 session 所属的项目路径
  const projectPath = useSessionStore((s) => {
    if (!sessionId) return null;
    for (const [path, sessions] of Object.entries(s.sessionsByProject ?? {})) {
      if (sessions.some((sess) => sess.sessionId === sessionId)) return path;
    }
    return null;
  });

  const effectiveTierModels = useTierStore((s) => s.globalDefaults);
  const fetchTierConfig = useTierStore((s) => s.fetchTierConfig);
  const saveGlobalTierModels = useTierStore((s) => s.saveGlobalTierModels);
  const [localTierModels, setLocalTierModels] = useState<Record<string, string>>({});
  const [tierSaving, setTierSaving] = useState(false);
  const [tierSaveMessage, setTierSaveMessage] = useState<TierSaveMessage | null>(null);

  const TIER_ICONS: Record<TierKey, ComponentType<{ className?: string }>> = {
    fast: Zap,
    pro: Target,
    max: Brain,
  };

  const TIER_LABELS: Record<TierKey, string> = {
    fast: t("tierFast"),
    pro: t("tierPro"),
    max: t("tierMax"),
  };

  useEffect(() => {
    if (!sessionId) return;
    fetchTierConfig(sessionId);
    fetchModelState(sessionId);
  }, [sessionId, fetchTierConfig, fetchModelState]);

  useEffect(() => {
    setLocalTierModels({ ...effectiveTierModels });
  }, [effectiveTierModels]);

  const [handleSaveTierConfig, isSavingTierConfig] = useAsyncGuard(
    useCallback(async () => {
      setTierSaveMessage(null);
      if (!sessionId) {
        setTierSaveMessage({ type: "error", text: t("tierSaveNoSession") });
        return;
      }
      setTierSaving(true);
      try {
        void projectPath;
        await saveGlobalTierModels(sessionId, localTierModels);
        setTierSaveMessage({ type: "success", text: t("tierSaveSuccess") });
      } catch (err) {
        log.warn("save tier config failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setTierSaveMessage({ type: "error", text: t("tierSaveFailed") });
      } finally {
        setTierSaving(false);
      }
    }, [sessionId, projectPath, localTierModels, saveGlobalTierModels, t]),
  );

  const [proxyStatus, setProxyStatus] = useState<ProxyStatus>(() => getProxyStatus());
  const [proxyStatusLoading, setProxyStatusLoading] = useState(false);

  const toggleProxy = useCallback(() => {
    setProxyStatusLoading(true);
    setProxyPreference(!proxyStatus.preferred)
      .then(setProxyStatus)
      .catch((err: unknown) => {
        log.warn("update proxy preference failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setProxyStatus(getProxyStatus());
      })
      .finally(() => setProxyStatusLoading(false));
  }, [proxyStatus.preferred]);

  useEffect(() => {
    setProxyStatusLoading(true);
    refreshProxyStatus()
      .then(setProxyStatus)
      .catch((err: unknown) => {
        log.warn("initial proxy status failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setProxyStatus(getProxyStatus());
      })
      .finally(() => setProxyStatusLoading(false));
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    apiClient
      .call("agent.getSettings", { sessionId })
      .then((raw) => {
        const retry = (raw as Record<string, unknown>)?.retry as
          | { enabled?: boolean; maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number }
          | undefined;
        if (retry) {
          setRetryConfig({
            enabled: retry.enabled ?? RETRY_DEFAULTS.enabled,
            maxRetries: retry.maxRetries ?? RETRY_DEFAULTS.maxRetries,
            baseDelayMs: retry.baseDelayMs ?? RETRY_DEFAULTS.baseDelayMs,
            maxDelayMs: retry.maxDelayMs ?? RETRY_DEFAULTS.maxDelayMs,
          });
        }
      })
      .catch(() => {});
  }, [sessionId, setRetryConfig]);

  const persistRetry = useCallback(
    (patch: Partial<typeof retryConfig>) => {
      if (!sessionId) return;
      setRetryConfig(patch);
      const merged = { ...retryConfig, ...patch };
      apiClient
        .call("agent.setSettings", {
          sessionId,
          settings: {
            retry: {
              enabled: merged.enabled,
              maxRetries: merged.maxRetries,
              baseDelayMs: merged.baseDelayMs,
              maxDelayMs: merged.maxDelayMs,
            },
          },
        })
        .catch(() => {});
    },
    [sessionId, retryConfig, setRetryConfig],
  );

  const displayContent = (
    <>
    <SettingsSection title={t("appearanceTitle", "外观")}>
      {/* 主题 / 语言：老侧栏底部那坨控件删掉后（第 4 期 K1，照原型）挪到这里 */}
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 p-3" data-testid="settings-appearance">
        <div className="mb-2 text-[13px] font-medium text-text-primary">{t("appearanceTitle", "外观")}</div>
        <div className="flex flex-wrap items-center gap-2">
          {(["light", "dark"] as const).map((theme) => (
            <button
              key={theme}
              type="button"
              data-testid={`settings-theme-${theme}`}
              aria-pressed={appTheme === theme}
              onClick={() => setAppTheme(theme)}
              className={`min-h-9 rounded-lg border px-3 text-xs transition-colors ${
                appTheme === theme
                  ? "border-accent bg-accent-muted text-accent-text"
                  : "border-border-primary text-text-secondary hover:text-text-primary"
              }`}
            >
              {theme === "light" ? t("themeLight", "浅色") : t("themeDark", "深色")}
            </button>
          ))}
          {(["zh-CN", "en"] as const).map((lang) => (
            <button
              key={lang}
              type="button"
              data-testid={`settings-language-${lang}`}
              aria-pressed={appLanguage === lang}
              onClick={() => setAppLanguage(lang)}
              className={`min-h-9 rounded-lg border px-3 text-xs transition-colors ${
                appLanguage === lang
                  ? "border-accent bg-accent-muted text-accent-text"
                  : "border-border-primary text-text-secondary hover:text-text-primary"
              }`}
            >
              {lang === "zh-CN" ? "中文" : "English"}
            </button>
          ))}
        </div>
      </div>
    </SettingsSection>
    <SettingsSection title={t("chatDisplay")}>
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 p-3">
        <div className="mb-2 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-text-primary">{t("chatViewMode")}</div>
            <div className="mt-0.5 text-[11px] text-text-tertiary">
              {chatViewMode === "developer"
                ? t("chatViewModeDeveloperDesc")
                : t("chatViewModeCleanDesc")}
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 overflow-hidden rounded-md border border-border-secondary bg-bg-elevated/70">
          {(["developer", "clean"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setViewMode(mode)}
              className={`h-8 text-[12px] font-medium transition-colors ${
                chatViewMode === mode
                  ? "bg-accent text-white"
                  : "text-text-secondary hover:bg-surface-hover/60"
              }`}
            >
              {t(`chatViewMode${mode.charAt(0).toUpperCase() + mode.slice(1)}` as const)}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 p-3">
        <div className="mb-2">
          <div className="text-[13px] font-medium text-text-primary">{t("fontPreset")}</div>
          <div className="mt-0.5 text-[11px] text-text-tertiary">
            {t(FONT_PRESET_OPTIONS.find((option) => option.key === fontPreset)?.descKey ?? "")}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-1 rounded-lg border border-border-secondary bg-bg-elevated/60 p-1 dark:bg-surface-dim/60">
          {FONT_PRESET_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => setFontPreset(option.key)}
              className={`min-w-0 whitespace-nowrap rounded-md px-2 py-1.5 text-[12px] font-medium transition-colors ${
                fontPreset === option.key
                  ? "bg-accent text-white"
                  : "text-text-secondary hover:bg-surface-hover/60"
              }`}
            >
              {t(option.labelKey)}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-2">
        {TOGGLE_ITEMS.map(({ key, labelKey, descKey }) => (
          <label
            key={key}
            className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors hover:bg-surface-hover/40"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-text-primary">{t(labelKey)}</div>
              <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">{t(descKey)}</div>
            </div>
            <ToggleSwitch checked={settings[key] as boolean} onChange={() => toggle(key)} />
          </label>
        ))}
      </div>
    </SettingsSection>
    </>
  );

  const retryContent = (
    <SettingsSection title={t("retryTitle")}>
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors hover:bg-surface-hover/40">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">{t("retryEnabled")}</div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t("retryEnabledDesc")}
          </div>
        </div>
        <ToggleSwitch
          checked={retryConfig.enabled}
          onChange={() => persistRetry({ enabled: !retryConfig.enabled })}
        />
      </label>

      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 p-2">
        <SelectRow
          label={t("retryMaxRetries")}
          desc={t("retryMaxRetriesDesc")}
          value={retryConfig.maxRetries}
          options={RETRY_OPTIONS}
          onChange={(v) => persistRetry({ maxRetries: v })}
        />
        <SelectRow
          label={t("retryBaseDelay")}
          desc={t("retryBaseDelayDesc")}
          value={retryConfig.baseDelayMs}
          options={BASE_DELAY_OPTIONS}
          onChange={(v) => persistRetry({ baseDelayMs: v })}
        />
        <SelectRow
          label={t("retryMaxDelay")}
          desc={t("retryMaxDelayDesc")}
          value={retryConfig.maxDelayMs}
          options={MAX_DELAY_OPTIONS}
          onChange={(v) => persistRetry({ maxDelayMs: v })}
        />
      </div>

      <BackoffPreview config={retryConfig} />
    </SettingsSection>
  );

  const pushNotificationContent = (
    <SettingsSection title={t("pushNotificationTitle", "推送通知")}>
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors hover:bg-surface-hover/40">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">
            {t("pushNotificationToggle", "任务完成时推送到手机")}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t(
              "pushNotificationDesc",
              "开启后，任务结束会推送通知到手机（点开直接进入会话）；页面正在使用时自动静黟。关闭后不再推送。",
            )}
          </div>
        </div>
        <ToggleSwitch checked={pushEnabled ?? true} onChange={togglePushEnabled} />
      </label>
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors hover:bg-surface-hover/40">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">
            {t("pushImmersiveToggle", "Drel 内全屏打开")}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t(
              "pushImmersiveDesc",
              "开启后，推送在 Drel 里以全屏（immersive）容器打开会话页，保留可展开的返回控件。",
            )}
          </div>
        </div>
        <ToggleSwitch checked={immersiveOpen} onChange={toggleImmersiveOpen} />
      </label>
      <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors hover:bg-surface-hover/40">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">
            {t("pushPresenceSuppressToggle", "Drel 内打开时静默")}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t(
              "pushPresenceSuppressDesc",
              "默认开启：在 Drel 内打开页面时不推送（你直接看得见），退出 Drel 后恢复推送；桌面浏览器打开不受影响。",
            )}
          </div>
        </div>
        <ToggleSwitch checked={presenceSuppress} onChange={togglePresenceSuppress} />
      </label>
      <div
        className="rounded-lg border border-border-secondary bg-surface-dim px-3 py-2 text-[11px] leading-4 text-text-tertiary dark:bg-surface-dim/40"
        data-testid="settings-push-channel-note"
      >
        {t(
          "pushChannelNote",
          "推送经 Drel 送达（Bark 兼容接口，旧的 Bark 渠道已由它替代）。部署时要配 DREL_KEY 和 PUBLIC_PI_CHAT_URL 才会真的推，没配时上面的开关只是偏好。",
        )}
      </div>
    </SettingsSection>
  );

  const modelsContent = (
    <SettingsSection title={t("tierConfigTitle", "Tier 模型配置")}>
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 p-2">
        {TIER_KEYS.map((tier) => {
          const Icon = TIER_ICONS[tier];
          return (
            <div key={tier} className="flex items-center gap-3 rounded-md px-2 py-2">
              <div className="flex w-20 shrink-0 items-center gap-1.5">
                <Icon className="h-3.5 w-3.5 text-text-tertiary" />
                <span className="text-[13px] text-text-secondary">{TIER_LABELS[tier]}</span>
              </div>
              <div className="min-w-0 flex-1">
                <ModelPickerButton
                  models={availableModels}
                  value={localTierModels[tier] ?? ""}
                  onChange={(v) => {
                    setTierSaveMessage(null);
                    setLocalTierModels((prev) => ({ ...prev, [tier]: v }));
                  }}
                  placeholder={t("tierConfigDefault", "默认")}
                  placement="down"
                />
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {tierSaveMessage && (
          <div
            className={`mr-auto flex min-h-8 min-w-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] ${
              tierSaveMessage.type === "success"
                ? "border-status-success/30 bg-status-success/10 text-status-success"
                : "border-status-error/30 bg-status-error/10 text-status-error"
            }`}
            role="status"
          >
            {tierSaveMessage.type === "success" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0">{tierSaveMessage.text}</span>
          </div>
        )}
        <Button
          size="sm"
          variant="primary"
          onClick={handleSaveTierConfig}
          loading={tierSaving}
          disabled={isSavingTierConfig}
        >
          {t("saveTier")}
        </Button>
      </div>
    </SettingsSection>
  );

  const [defaultProjectDir, setDefaultProjectDir] = useState<string | null>(null);
  const [defaultProjectDirLoaded, setDefaultProjectDirLoaded] = useState(false);
  const [defaultProjectDirSaving, setDefaultProjectDirSaving] = useState(false);

  useEffect(() => {
    if (!defaultProjectDirLoaded) {
      apiClient
        .call("project.getDefaultProjectDir", {})
        .then((res) => setDefaultProjectDir((res.dir as string | null) ?? null))
        .catch(() => setDefaultProjectDir(null))
        .finally(() => setDefaultProjectDirLoaded(true));
    }
  }, [defaultProjectDirLoaded]);

  const [handleChangeDefaultProjectDir, isChangingDefaultProjectDir] = useAsyncGuard(
    useCallback(async () => {
      try {
        setDefaultProjectDirSaving(true);
        const picked = await apiClient.call("project.browseFolder", {
          defaultPath: defaultProjectDir ?? undefined,
        });
        if (!("cancelled" in picked)) {
          const dir = (picked.path as string) || null;
          if (dir) {
            await apiClient.call("project.setDefaultProjectDir", { dir });
            setDefaultProjectDir(dir);
          }
        }
      } catch {
        // ignore
      } finally {
        setDefaultProjectDirSaving(false);
      }
      // Web 模式：browseFolder 返回 cancelled，静默返回。
      // 用户应在「快速创建」面板里设置默认目录（那里有目录浏览器）。
    }, [defaultProjectDir]),
  );

  const projectContent = (
    <SettingsSection title={t("projectSettingsTitle", "项目")}>
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-text-primary">
              {t("defaultProjectDirLabel", "默认项目目录")}
            </div>
            <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
              {t("defaultProjectDirDesc", "快速创建项目时的默认父目录")}
            </div>
            <div
              className={`mt-1.5 text-[12px] break-all ${
                defaultProjectDir ? "text-text-secondary" : "text-status-warning"
              }`}
            >
              {defaultProjectDir ?? t("defaultProjectDirNotSet", "未设置")}
            </div>
            <div className="mt-1.5 text-[10px] leading-3 text-text-tertiary">
              {t(
                "defaultProjectDirWebHint",
                "Web 模式下请到「快速创建」面板设置此目录。",
              )}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleChangeDefaultProjectDir}
            disabled={defaultProjectDirSaving || isChangingDefaultProjectDir}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            {defaultProjectDir
              ? t("defaultProjectDirChange", "更改")
              : t("defaultProjectDirSet", "设置")}
          </Button>
        </div>
      </div>

      <DefaultSpaceRow />
    </SettingsSection>
  );

  const networkContent = (
    <SettingsSection title={t("proxyTitle")}>
      <label
        className={`flex items-start gap-3 rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5 transition-colors ${
          proxyStatusLoading ? "cursor-wait opacity-80" : "cursor-pointer hover:bg-surface-hover/40"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">{t("proxyEnabled")}</div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t("proxyEnabledDesc")}
          </div>
          <div
            className={`mt-1 text-[11px] ${
              proxyStatus.active
                ? "text-status-success"
                : proxyStatus.configured === false
                  ? "text-status-warning"
                  : "text-text-tertiary"
            }`}
          >
            {proxyStatusLoading
              ? t("proxyStatusChecking")
              : proxyStatus.active
                ? t("proxyStatusActive")
                : proxyStatus.configured === false
                  ? t("proxyStatusNotConfigured")
                  : proxyStatus.preferred
                    ? t("proxyStatusPreferred")
                    : t("proxyStatusDisabled")}
          </div>
        </div>
        <ToggleSwitch
          checked={proxyStatus.preferred}
          onChange={toggleProxy}
          disabled={proxyStatusLoading}
        />
      </label>
    </SettingsSection>

  );

  const remoteServerContent = desktopRemote ? (
    <SettingsSection title={t("remoteServerTitle")}>
      <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5">
        <div className="text-[13px] font-medium text-text-primary">
          {desktopRemote ? t("remoteServerActive") : t("remoteServerTitle")}
        </div>
        <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
          {t("remoteServerDesc")}
        </div>
        <label className="mt-3 block">
          <span className="text-[11px] text-text-secondary">{t("remoteServerUrl")}</span>
          <input
            type="text"
            value={remoteUrlDraft}
            onChange={(e) => {
              setRemoteUrlDraft(e.target.value);
              setRemoteUrlError(null);
            }}
            placeholder={t("remoteServerUrlPlaceholder")}
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-border-secondary bg-bg-elevated px-2.5 py-1.5 text-[12px] text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
          />
          <span className="mt-0.5 block text-[10px] text-text-tertiary">
            {t("remoteServerUrlDesc")}
          </span>
        </label>
        {remoteUrlError ? (
          <div className="mt-1 text-[11px] text-status-error">{remoteUrlError}</div>
        ) : null}
        <label className="mt-2 block">
          <span className="text-[11px] text-text-secondary">{t("remoteServerToken")}</span>
          <input
            type="password"
            value={remoteTokenDraft}
            onChange={(e) => setRemoteTokenDraft(e.target.value)}
            spellCheck={false}
            className="mt-1 w-full rounded-md border border-border-secondary bg-bg-elevated px-2.5 py-1.5 text-[12px] text-text-primary focus:border-border-focus focus:outline-none"
          />
        </label>
        <div className="mt-3 flex items-center gap-2">
          <Button onClick={saveRemoteServer}>{t("remoteServerSave")}</Button>
          {desktopRemote ? (
            <Button onClick={disconnectRemoteServer} variant="ghost">
              {t("remoteServerDisconnect")}
            </Button>
          ) : null}
        </div>
      </div>
    </SettingsSection>
  ) : null;

  const usageContent = (
    <SettingsSection title="Agent 战绩" flush>
      <UsagePanel scope="global" embedded />
    </SettingsSection>
  );

  const contentByTab: Record<SettingsTabId, ReactNode> = {
    display: displayContent,
    retry: retryContent,
    notifications: pushNotificationContent,
    models: modelsContent,
    network: (
      <>
        {networkContent}
        {remoteServerContent}
      </>
    ),
    usage: usageContent,
    project: projectContent,
    machines: (
      <SettingsSection title={t("machinesTitle", "机器")}>
        <MachinesSection />
      </SettingsSection>
    ),
    resources: (
      <SettingsSection title={t("resourcesTitle", "扩展与资源")}>
        <ResourcesSection onSwitchTab={setActiveTab} onClose={onClose} />
      </SettingsSection>
    ),
    external: (
      <SettingsSection title={t("externalTitle", "外部 Agent")}>
        <ExternalAgentsSection />
      </SettingsSection>
    ),
  };
  const activeGroup =
    SETTINGS_GROUPS.find((group) => group.items.includes(activeTab)) ?? SETTINGS_GROUPS[0];

  useFocusTrap(panelRef, { onEscape: onClose });

  const panel = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="settings-panel"
      className="fixed inset-0 z-modal flex flex-col overflow-hidden bg-bg-elevated text-text-primary dark:bg-surface-code"
    >
      <div
        className="surface-header-safe-top flex min-h-[52px] shrink-0 items-center gap-3 border-b border-border-secondary bg-surface-dim px-4 py-2 dark:bg-surface-code sm:px-5"
      >
        <SlidersHorizontal className="h-4 w-4 shrink-0 text-accent" />
        <h2 id={titleId} className="min-w-0 flex-1 truncate text-sm font-semibold">
          {t("title")}
        </h2>
        <IconButton label={t("close")} size="sm" onClick={onClose} className="rounded-md">
          <X className="h-4 w-4" />
        </IconButton>
      </div>

      <div className="min-h-0 flex flex-1 flex-col bg-bg-primary md:flex-row">
        <aside className="shrink-0 border-b border-border-secondary bg-bg-elevated/60 p-2 dark:bg-surface-code/60 md:flex md:w-[260px] md:border-b-0 md:border-r md:bg-bg-primary/70 md:p-0">
          <div className="flex gap-1 overflow-x-auto scrollbar-none md:hidden">
            {SETTINGS_TABS.map((tab) => {
              const Icon = tab.icon;
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`settings-mobile-tab-${tab.id}`}
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex min-h-[44px] min-w-[92px] items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors ${
                    selected
                      ? "bg-accent/10 text-accent shadow-[inset_3px_0_0_var(--color-accent)]"
                      : "text-text-tertiary hover:bg-surface-hover/50 hover:text-text-secondary"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate text-[12px] font-medium">{tab.label}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="hidden w-20 shrink-0 flex-col gap-1 border-r border-border-secondary p-2 md:flex">
            {SETTINGS_GROUPS.map((group) => {
              const Icon = group.icon;
              const selected = activeGroup.id === group.id;
              return (
                <button
                  key={group.id}
                  type="button"
                  data-testid={`settings-group-${group.id}`}
                  aria-current={selected ? "page" : undefined}
                  onClick={() => setActiveTab(group.items[0])}
                  className={`flex min-h-[56px] flex-col items-center justify-center gap-1 rounded-lg px-1.5 py-2 text-center transition-colors ${
                    selected
                      ? "bg-accent/10 text-accent"
                      : "text-text-tertiary hover:bg-surface-hover/50 hover:text-text-secondary"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="max-w-full truncate text-[11px] font-medium">{group.label}</span>
                </button>
              );
            })}
          </div>

          <div className="hidden min-w-0 flex-1 flex-col md:flex">
            <div className="border-b border-border-secondary px-3 py-3">
              <div className="text-[11px] font-medium uppercase text-text-tertiary">设置分组</div>
              <div className="mt-1 truncate text-sm font-semibold text-text-primary">
                {activeGroup.label}
              </div>
            </div>
            <div className="flex flex-col gap-1 p-2">
              {activeGroup.items.map((tabId) => {
                const tab = getSettingsTab(tabId);
                const Icon = tab.icon;
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-testid={`settings-tab-${tab.id}`}
                    aria-current={selected ? "page" : undefined}
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex min-h-[40px] items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? "bg-accent/10 text-accent shadow-[inset_3px_0_0_var(--color-accent)]"
                        : "text-text-tertiary hover:bg-surface-hover/50 hover:text-text-secondary"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="min-w-0 truncate text-[12px] font-medium">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </aside>

        <main className="min-h-0 flex-1 overflow-y-auto">
          <div className="w-full max-w-7xl px-3 py-4 sm:px-5 md:px-8 md:py-6">
            {contentByTab[activeTab]}
          </div>
        </main>
      </div>

      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-secondary bg-surface-dim px-4 py-3 dark:bg-surface-code sm:px-5"
        style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom, 0px))" }}
      >
        <Button
          size="md"
          variant="ghost"
          onClick={() => {
            reset();
            resetRetryConfig();
            persistRetry(RETRY_DEFAULTS);
          }}
          leadingIcon={<RotateCcw className="h-3.5 w-3.5" />}
        >
          {t("reset")}
        </Button>
        <Button size="md" variant="primary" onClick={onClose}>
          {t("close")}
        </Button>
      </div>
    </div>
  );

  if (typeof document === "undefined") return null;
  return createPortal(panel, document.body);
}

function SettingsSection({
  title,
  children,
  flush = false,
}: {
  title: ReactNode;
  children: ReactNode;
  flush?: boolean;
}) {
  return (
    <div className={flush ? "space-y-3" : "max-w-3xl space-y-3"}>
      <div>
        <SectionHeader>{title}</SectionHeader>
      </div>
      {children}
    </div>
  );
}

function SectionHeader({ children }: { children: ReactNode }) {
  return <div className="text-[11px] font-medium uppercase text-text-tertiary">{children}</div>;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec}s`;
  const min = sec / 60;
  if (min < 60) return `${Math.round(min * 10) / 10}min`;
  const hr = min / 60;
  return `${Math.round(hr * 10) / 10}h`;
}

function SelectRow<T extends number>({
  label,
  desc,
  value,
  options,
  onChange,
}: {
  label: string;
  desc: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex flex-col gap-2 px-1 py-2 sm:flex-row sm:items-center sm:gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-text-primary">{label}</div>
        <div className="mt-0.5 text-[11px] text-text-tertiary">{desc}</div>
      </div>
      <DropdownSelect
        value={String(value)}
        onChange={(next) => onChange(Number(next) as T)}
        ariaLabel={label}
        className="h-8 w-full text-[12px] sm:h-7 sm:w-auto"
        options={options.map((opt) => ({ value: String(opt.value), label: opt.label }))}
      />
    </div>
  );
}

function BackoffPreview({
  config,
}: {
  config: { enabled: boolean; maxRetries: number; baseDelayMs: number; maxDelayMs: number };
}) {
  const { t } = useTranslation("settings");
  if (!config.enabled || config.maxRetries === 0) return null;

  const steps: string[] = [];
  let totalMs = 0;
  for (let i = 1; i <= config.maxRetries; i++) {
    const ms = Math.min(config.baseDelayMs * Math.pow(2, i - 1), config.maxDelayMs);
    totalMs += ms;
    steps.push(`#${i}: ${formatMs(ms)}`);
  }

  return (
    <div className="mt-1 rounded-lg border border-border-secondary bg-surface-dim px-2 py-2 dark:border-surface-dim dark:bg-surface-dim/40">
      <div className="mb-1 flex items-center justify-between">
        <div className="text-[11px] text-text-tertiary">{t("retryPreview")}</div>
        <div
          className={`text-[11px] font-medium ${totalMs >= 7200000 ? "text-status-success" : totalMs >= 3600000 ? "text-status-warning" : "text-text-tertiary"}`}
        >
          {t("retryTotal")}: {formatMs(totalMs)}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-text-tertiary">
        {steps.map((s) => (
          <span key={s}>{s}</span>
        ))}
      </div>
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        if (disabled) return;
        onChange();
      }}
      className={`relative inline-flex h-[22px] min-h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border p-[2px] transition-[background-color,border-color,box-shadow] duration-200 ease-out focus:outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-2 focus-visible:ring-offset-bg-primary disabled:cursor-not-allowed disabled:opacity-60 ${
        checked
          ? "border-[var(--color-accent)] bg-[var(--color-accent)] shadow-sm shadow-black/10"
          : "border-border-secondary bg-surface-dim hover:bg-surface-hover dark:bg-bg-tertiary dark:hover:bg-surface-dim"
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-sm ring-0 transition-transform duration-200 ease-out ${
          checked ? "translate-x-4" : "translate-x-0"
        }`}
      />
    </button>
  );
}
