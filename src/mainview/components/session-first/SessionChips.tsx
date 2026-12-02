/**
 * 会话的参数胶囊（原型 v7 的 ctxChips）：空间 · 隔离 · 机器 · 智能体 · 档位 · 模型 · 权限 · 思考。
 * 画在两个地方：会话头（switchable：智能体 / 档位 / 模型 / 思考点开能换）和聊天输入框卡片里（compact、只展示）。
 * 第 4 期 K3b 从 SessionHeader 抽出来。
 */
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, Boxes, Brain, Check, ChevronDown, Folder, Gauge, Laptop, Server, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentStore } from "../../stores/use-agent-store";
import { useRemoteHostOf } from "../../stores/use-remote-projects-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useStatusStore } from "../../stores/use-status-store";
import { useTierStore, type TierKey } from "../../stores/use-tier-store";
import { useModelSwitch } from "../../hooks/use-model-switch";
import { apiClient } from "../../lib/api-client";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { useNotificationStore } from "../../stores/use-notification-store";
import { cx } from "../../lib/classes";
import { ModelPickerButton } from "../model-picker/ModelPickerButton";
import { isIsolatedWorktreePath } from "./SessionRow";
import { isDefaultSpacePath } from "../../lib/session-first-actions";
import type { SessionMeta } from "../../../shared/modules/project";

const TIER_LABEL_KEY: Record<TierKey, string> = { fast: "chat:tierFast", pro: "chat:tierPro", max: "chat:tierMax" };

function basenameOf(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/** 当前会话的元信息（sessionsByProject 按项目分组，这里按 sessionId 找） */
export function useActiveSessionMeta(sessionId: string | null): SessionMeta | null {
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  return useMemo(() => {
    if (!sessionId) return null;
    for (const sessions of Object.values(sessionsByProject)) {
      const found = sessions.find((sess) => sess.sessionId === sessionId);
      if (found) return found;
    }
    return null;
  }, [sessionsByProject, sessionId]);
}

/** 原型 .chip：22px 高的 pill；.chip.mini（输入框里）30px */
const CHIP_CLASS = "inline-flex h-[22px] max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-border-primary bg-bg-primary px-[7px] text-xs tracking-[.01em]";
const CHIP_MINI_CLASS = "inline-flex min-h-[30px] max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-border-primary bg-bg-primary px-2 text-xs tracking-[.01em]";

function Chip({
  testId,
  icon,
  title,
  children,
  tone,
  mini,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  children: ReactNode;
  tone?: "warn" | "error";
  mini?: boolean;
}) {
  return (
    <span
      data-testid={testId}
      title={title}
      className={cx(
        mini ? CHIP_MINI_CLASS : CHIP_CLASS,
        tone === "error" ? "text-status-error" : tone === "warn" ? "text-status-warning" : "text-text-secondary",
      )}
    >
      <span className="shrink-0 [&>svg]:h-3 [&>svg]:w-3">{icon}</span>
      <span className="truncate">{children}</span>
    </span>
  );
}

/** 能点开换的胶囊（智能体 / 档位 / 思考）：样子和 Chip 一样，多一个下拉箭头；点开是一列选项 */
function ChipPopover({
  testId,
  icon,
  title,
  label,
  options,
  onSelect,
  disabled,
  mini,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  label: string;
  options: Array<{ value: string; label: string; description?: string; selected: boolean }>;
  onSelect: (value: string) => void;
  disabled?: boolean;
  mini?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={ref}
        type="button"
        data-testid={testId}
        data-open={open ? "true" : undefined}
        title={title}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={cx(
          mini ? CHIP_MINI_CLASS : CHIP_CLASS,
          "transition-colors disabled:cursor-default disabled:opacity-60",
          open ? "border-border-focus bg-bg-elevated text-text-primary" : "border-border-secondary bg-bg-primary/60 text-text-secondary hover:text-text-primary",
        )}
      >
        <span className="shrink-0 [&>svg]:h-3 [&>svg]:w-3">{icon}</span>
        <span className="truncate">{label}</span>
        <ChevronDown className="h-3 w-3 shrink-0 text-text-tertiary" />
      </button>
      <AnchoredPopover
        anchorRef={ref}
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom"
        align="start"
        offset={4}
        minWidth={220}
        maxWidth={300}
        maxHeight={320}
        data-testid={`${testId}-popover`}
      >
        <div role="listbox" className="p-1" onClick={(e) => e.stopPropagation()}>
          {options.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={opt.selected}
              data-testid={`${testId}-option-${opt.value}`}
              onClick={() => {
                setOpen(false);
                if (!opt.selected) onSelect(opt.value);
              }}
              className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs text-text-primary hover:bg-bg-tertiary"
            >
              <span className={cx("mt-0.5 h-3.5 w-3.5 shrink-0", opt.selected ? "text-accent" : "text-transparent")}>
                <Check className="h-3.5 w-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{opt.label}</span>
                {opt.description && <span className="block truncate text-xs text-text-tertiary">{opt.description}</span>}
              </span>
            </button>
          ))}
        </div>
      </AnchoredPopover>
    </>
  );
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const THINKING_LEVEL_KEYS = ["thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium", "thinkingHigh", "thinkingXHigh"] as const;

export function SessionChips({
  sessionId,
  switchable,
  mini,
  testIdPrefix = "session-chip",
}: {
  sessionId: string | null;
  /** 会话头：智能体 / 档位 / 模型 / 思考点开能换 */
  switchable: boolean;
  /** 输入框里的小一号 */
  mini?: boolean;
  /** testid 前缀（会话头 session-chip，输入框 composer-chip） */
  testIdPrefix?: string;
}) {
  const { t } = useTranslation("sidebar");
  const meta = useActiveSessionMeta(sessionId);
  const currentModel = useSessionStore((s) => s.currentModel);
  const availableModels = useSessionStore((s) => s.availableModels);
  const agentReady = useSessionStore((s) => s.agentReady);
  const thinkingLevel = useSessionStore((s) => (sessionId ? s.thinkingLevelBySession[sessionId] : undefined));
  const projectTabs = useSessionStore((s) => s.projectTabs);
  const permissionProfile = useStatusStore((s) => s.permissionProfile);
  const remoteStatus = useStatusStore((s) => (sessionId ? s.remoteRuntimeBySession[sessionId]?.status : undefined));
  const currentAgent = useAgentStore((s) => (sessionId ? (s.currentAgentBySession[sessionId] ?? "build") : "build"));
  const agents = useAgentStore((s) => s.agents);
  const { select: selectModel } = useModelSwitch({ sessionId, projectPath: meta?.projectPath ?? null, currentModel });

  const projectPath = meta?.projectPath ?? "";
  const projectTab = projectTabs.find((tab) => tab.path === projectPath);
  // 机器：远程项目表（刷新后也在）优先，tab 上的 remote 兜底
  const remoteRef = useRemoteHostOf(projectPath) ?? projectTab?.remote ?? null;
  const remoteHost = remoteRef?.host ?? null;
  const isolated = projectPath ? isIsolatedWorktreePath(projectPath) : false;
  const defaultSpace = projectPath ? isDefaultSpacePath(projectPath) : false;
  const spaceLabel = !projectPath
    ? ""
    : defaultSpace
      ? t("home:tab.defaultSpace", { date: basenameOf(projectPath) })
      : projectTab?.name?.trim() ? projectTab.name : basenameOf(projectPath);
  const machineLabel = remoteHost ?? t("home:machine.local");
  const agentLabel =
    currentAgent === "build" ? t("home:agent.default") : agents.find((a) => a.name === currentAgent)?.name ?? currentAgent;
  const currentTier = useTierStore((s) =>
    sessionId && projectPath ? s.getCurrentTierForSession(sessionId, projectPath) : null,
  );
  const permissionLabel: Record<string, string> = {
    normal: t("home:more.permissionNormal"),
    autopilot: t("home:more.permissionAutopilot"),
    readonly: t("home:more.permissionReadonly"),
    yolo: t("home:more.permissionYolo"),
  };
  const modelLabel = currentModel ? currentModel.id.replace(/[-_]/g, " ") : t("home:model.none");
  const id = (name: string) => `${testIdPrefix}-${name}`;

  if (!sessionId) return null;

  return (
    <>
      {projectPath && (
        <Chip
          mini={mini}
          testId={id("space")}
          icon={defaultSpace ? <Sparkles /> : <Folder />}
          title={`${t("home:space.label")}: ${projectPath}${t("sessionHeader.spaceHint")}`}
        >
          {spaceLabel}
        </Chip>
      )}
      {isolated && (
        <Chip mini={mini} testId={id("isolated")} icon={<Boxes />} title={t("home:isolated.hint")}>
          {t("home:isolated.on")}
        </Chip>
      )}
      <Chip
        mini={mini}
        testId={id("machine")}
        icon={remoteHost ? <Server /> : <Laptop />}
        title={`${t("home:machine.label")}: ${machineLabel}`}
        tone={remoteHost && (remoteStatus === "disconnected" || remoteStatus === "error") ? "error" : remoteHost && remoteStatus === "connecting" ? "warn" : undefined}
      >
        {machineLabel}
      </Chip>
      {switchable ? (
        <ChipPopover
          mini={mini}
          testId={id("agent")}
          icon={<Bot />}
          title={`${t("home:agent.label")}: ${agentLabel}`}
          label={agentLabel}
          options={[
            { value: "build", label: t("home:agent.default"), description: t("home:agent.defaultHint"), selected: currentAgent === "build" },
            ...agents.map((a) => ({
              value: a.name,
              label: a.name,
              description: a.description,
              selected: currentAgent === a.name,
            })),
          ]}
          onSelect={(name) => {
            if (agents.length === 0) void useAgentStore.getState().fetchAgents(sessionId);
            void useAgentStore.getState().switchAgent(name, sessionId).catch((err: unknown) => {
              useNotificationStore.getState().push({ message: err instanceof Error ? err.message : String(err), level: "error", sessionId });
            });
          }}
        />
      ) : (
        <Chip mini={mini} testId={id("agent")} icon={<Bot />} title={`${t("home:agent.label")}: ${agentLabel}`}>
          {agentLabel}
        </Chip>
      )}
      {currentTier &&
        (switchable ? (
          <ChipPopover
            mini={mini}
            testId={id("tier")}
            icon={<Gauge />}
            title={t("home:tier.label")}
            label={t(TIER_LABEL_KEY[currentTier])}
            disabled={!agentReady}
            options={(["fast", "pro", "max"] as const).map((tier) => ({
              value: tier,
              label: t(TIER_LABEL_KEY[tier]),
              selected: currentTier === tier,
            }))}
            onSelect={(tier) => void useTierStore.getState().switchToTier(tier as TierKey, sessionId)}
          />
        ) : (
          <Chip mini={mini} testId={id("tier")} icon={<Gauge />} title={t("home:tier.label")}>
            {t(TIER_LABEL_KEY[currentTier])}
          </Chip>
        ))}
      {switchable ? (
        <ModelPickerButton
          models={availableModels}
          value={currentModel ? `${currentModel.provider}/${currentModel.id}` : ""}
          onChange={(key) => void selectModel(key)}
          disabled={!agentReady}
          placement="down"
          dropdownMinWidth={260}
          renderTrigger={({ open }) => (
            <span
              data-testid={id("model")}
              data-open={open ? "true" : undefined}
              className={cx(
                mini ? CHIP_MINI_CLASS : CHIP_CLASS,
                open ? "border-border-focus bg-bg-elevated text-text-primary" : "border-border-secondary bg-bg-primary/60 text-text-secondary",
              )}
            >
              <Zap className="h-3 w-3 shrink-0" />
              <span className="truncate">{modelLabel}</span>
              {currentTier && <span className="text-text-tertiary">· {t(TIER_LABEL_KEY[currentTier])}</span>}
              <ChevronDown className="h-3 w-3 shrink-0 text-text-tertiary" />
            </span>
          )}
        />
      ) : (
        <Chip mini={mini} testId={id("model")} icon={<Zap />} title={t("home:model.label")}>
          {modelLabel}
          {currentTier ? ` · ${t(TIER_LABEL_KEY[currentTier])}` : ""}
        </Chip>
      )}
      <Chip mini={mini} testId={id("permission")} icon={<ShieldCheck />} title={t("home:more.permission")}>
        {permissionLabel[permissionProfile] ?? permissionProfile}
      </Chip>
      {thinkingLevel &&
        (switchable ? (
          <ChipPopover
            mini={mini}
            testId={id("thinking")}
            icon={<Brain />}
            title={t("home:more.thinking")}
            label={t(`status:${THINKING_LEVEL_KEYS[THINKING_LEVELS.indexOf(thinkingLevel as (typeof THINKING_LEVELS)[number])] ?? "thinkingOff"}`)}
            options={THINKING_LEVELS.map((level, idx) => ({
              value: level,
              label: t(`status:${THINKING_LEVEL_KEYS[idx]}`),
              selected: level === thinkingLevel,
            }))}
            onSelect={(level) => {
              void apiClient
                .call("agent.setThinkingLevel", { sessionId, level })
                .then(() => useSessionStore.getState().setThinkingLevel(level, sessionId))
                .catch((err: unknown) => {
                  useNotificationStore.getState().push({ message: err instanceof Error ? err.message : String(err), level: "error", sessionId });
                });
            }}
          />
        ) : (
          <Chip mini={mini} testId={id("thinking")} icon={<Brain />} title={t("home:more.thinking")}>
            {t(`status:${THINKING_LEVEL_KEYS[THINKING_LEVELS.indexOf(thinkingLevel as (typeof THINKING_LEVELS)[number])] ?? "thinkingOff"}`)}
          </Chip>
        ))}
    </>
  );
}
