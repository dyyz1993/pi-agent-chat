/**
 * 会话头（第 4 期 PR-I，按原型 v7 的 renderSession / ctxChips）：聊天视图最顶上一行，**单位是会话不是项目**。
 *
 *   [＋ 新会话] [会话标题（点一下改名）] [空间] [隔离] [机器] [智能体] [模型 ▾] [权限] [思考]   …   [复制链接] [置顶]
 *
 * 之前这一行是项目页签栏（TabBar）——原型里没有项目页签，项目只是会话的一个属性（空间胶囊）。
 * 胶囊按原型：空间 / 权限 / 思考只展示（改它们 = 新开会话），模型可以点开换（左栏底部那套切模型逻辑，共用 hook）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, Boxes, Brain, Check, ChevronDown, Folder, Gauge, Laptop, Link2, Menu, Pin, Plus, Server, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentStore } from "../../stores/use-agent-store";
import { useRemoteHostOf } from "../../stores/use-remote-projects-store";
import { useDelegationBadge } from "../../hooks/use-delegation-badge";
import { ChangeReviewBell, DelegationBadge } from "../chat/ChatPanel";
import { UIPendingCenter } from "../chat/UIPendingCenter";
import { NotificationCenter } from "../chat/NotificationCenter";
import { useHomeStore } from "../../stores/use-home-store";
import { useLayoutStore } from "../../layouts/use-layout-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useStatusStore } from "../../stores/use-status-store";
import { useTierStore, type TierKey } from "../../stores/use-tier-store";
import { useModelSwitch } from "../../hooks/use-model-switch";
import { apiClient } from "../../lib/api-client";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { useNotificationStore } from "../../stores/use-notification-store";
import { cx } from "../../lib/classes";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { useClipboard } from "../chat/preview/use-clipboard";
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
function useActiveSessionMeta(sessionId: string | null): SessionMeta | null {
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

function Chip({
  testId,
  icon,
  title,
  children,
  tone,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  children: ReactNode;
  tone?: "warn" | "error";
}) {
  return (
    <span
      data-testid={testId}
      title={title}
      className={`inline-flex h-[22px] max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-border-primary bg-bg-primary px-[7px] text-xs tracking-[.01em] ${
        tone === "error" ? "text-status-error" : tone === "warn" ? "text-status-warning" : "text-text-secondary"
      }`}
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
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  label: string;
  options: Array<{ value: string; label: string; description?: string; selected: boolean }>;
  onSelect: (value: string) => void;
  disabled?: boolean;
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
        className={`inline-flex h-[22px] max-w-[220px] shrink-0 items-center gap-1 rounded-full border px-[7px] text-xs tracking-[.01em] transition-colors disabled:cursor-default disabled:opacity-60 ${
          open ? "border-border-focus bg-bg-elevated text-text-primary" : "border-border-secondary bg-bg-primary/60 text-text-secondary hover:text-text-primary"
        }`}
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
                {opt.description && <span className="block truncate text-[11px] text-text-tertiary">{opt.description}</span>}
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

export function SessionHeader() {
  const { t } = useTranslation("sidebar");
  const sessionId = useEffectiveSessionId();
  const meta = useActiveSessionMeta(sessionId);
  const renameSession = useSessionStore((s) => s.renameSession);
  const togglePinSession = useSessionStore((s) => s.togglePinSession);
  const currentModel = useSessionStore((s) => s.currentModel);
  const availableModels = useSessionStore((s) => s.availableModels);
  const agentReady = useSessionStore((s) => s.agentReady);
  const thinkingLevel = useSessionStore((s) => (sessionId ? s.thinkingLevelBySession[sessionId] : undefined));
  const projectTabs = useSessionStore((s) => s.projectTabs);
  const permissionProfile = useStatusStore((s) => s.permissionProfile);
  const remoteStatus = useStatusStore((s) => (sessionId ? s.remoteRuntimeBySession[sessionId]?.status : undefined));
  const currentAgent = useAgentStore((s) => (sessionId ? (s.currentAgentBySession[sessionId] ?? "build") : "build"));
  const agents = useAgentStore((s) => s.agents);
  const { copy } = useClipboard(1500, { successMessage: t("sessionHeader.linkCopied") });
  const { select: selectModel } = useModelSwitch({ sessionId, projectPath: meta?.projectPath ?? null, currentModel });
  // 聊天区顶上的工具条没了（第 4 期 K3）：委派徽标 / 待处理 / 通知 / 审查铃铛 挪到这一行的右侧
  const delegation = useDelegationBadge(sessionId);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);
  useEffect(() => {
    setEditing(false);
  }, [sessionId]);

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

  const commitRename = useCallback(() => {
    const next = draft.trim();
    setEditing(false);
    if (!sessionId || !next || next === meta?.name) return;
    renameSession(sessionId, next);
  }, [draft, sessionId, meta?.name, renameSession]);

  const newSession = useCallback(() => {
    useHomeStore.getState().openHome({ contextSessionId: useSessionStore.getState().activeSessionId });
  }, []);

  const copyLink = useCallback(() => {
    if (!sessionId) return;
    const { origin, pathname, search } = window.location;
    void copy(`${origin}${pathname}${search}#/s/${sessionId}`);
  }, [sessionId, copy]);

  const pinned = Boolean(meta?.pinned);

  return (
    <div
      data-testid="session-header"
      className="flex h-12 shrink-0 items-center gap-1.5 overflow-y-hidden border-b border-border-primary bg-bg-secondary px-2 sm:px-3"
    >
      {/* 窄屏：最左边是打开侧栏抽屉的 ☰（原型 .narrow 的 home-menu） */}
      <button
        type="button"
        data-testid="session-header-menu"
        title={t("sidebar.openSessionList", "打开会话列表")}
        aria-label={t("sidebar.openSessionList", "打开会话列表")}
        onClick={() => useLayoutStore.getState().showSession()}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary sm:hidden"
      >
        <Menu className="h-4 w-4" />
      </button>
      <button
        type="button"
        data-testid="session-header-new"
        title={t("sessionHeader.new")}
        aria-label={t("sessionHeader.new")}
        onClick={newSession}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
      >
        <Plus className="h-4 w-4" />
      </button>

      {editing ? (
        <input
          ref={inputRef}
          data-testid="session-header-title-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setEditing(false);
          }}
          className="h-7 w-64 min-w-0 rounded-md border border-border-focus bg-bg-primary px-2 text-[13px] text-text-primary focus:outline-none"
        />
      ) : (
        <button
          type="button"
          data-testid="session-header-title"
          title={t("sessionHeader.renameHint")}
          onClick={() => {
            setDraft(meta?.name ?? "");
            setEditing(true);
          }}
          className="min-w-0 flex-1 truncate rounded-md py-0.5 text-left text-[13.5px] font-semibold text-text-primary hover:bg-bg-tertiary max-sm:hidden"
        >
          {meta?.name?.trim() ? meta.name : t("sessionHeader.untitled")}
        </button>
      )}

      {/* 桌面：标题 flex-1 把胶囊推到右边；手机：标题不画、胶囊可缩可横滚，右边的铃铛 / 链接 / 置顶永远露着（原型 .narrow） */}
      <div className="flex min-w-0 shrink items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {/* 没有会话就没有"上下文"：胶囊整组不画（空态只有 ＋ 和占位标题） */}
        {sessionId && (
          <>
        {projectPath && (
          <Chip
            testId="session-chip-space"
            icon={defaultSpace ? <Sparkles /> : <Folder />}
            title={`${t("home:space.label")}: ${projectPath}${t("sessionHeader.spaceHint")}`}
          >
            {spaceLabel}
          </Chip>
        )}
        {isolated && (
          <Chip testId="session-chip-isolated" icon={<Boxes />} title={t("home:isolated.hint")}>
            {t("home:isolated.on")}
          </Chip>
        )}
        <Chip
          testId="session-chip-machine"
          icon={remoteHost ? <Server /> : <Laptop />}
          title={`${t("home:machine.label")}: ${machineLabel}`}
          tone={remoteHost && (remoteStatus === "disconnected" || remoteStatus === "error") ? "error" : remoteHost && remoteStatus === "connecting" ? "warn" : undefined}
        >
          {machineLabel}
        </Chip>
        <ChipPopover
          testId="session-chip-agent"
          icon={<Bot />}
          title={`${t("home:agent.label")}: ${agentLabel}`}
          label={agentLabel}
          disabled={!sessionId}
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
            if (!sessionId) return;
            if (agents.length === 0) void useAgentStore.getState().fetchAgents(sessionId);
            void useAgentStore.getState().switchAgent(name, sessionId).catch((err: unknown) => {
              useNotificationStore.getState().push({ message: err instanceof Error ? err.message : String(err), level: "error", sessionId });
            });
          }}
        />
        {currentTier && (
          <ChipPopover
            testId="session-chip-tier"
            icon={<Gauge />}
            title={t("home:tier.label")}
            label={t(TIER_LABEL_KEY[currentTier])}
            disabled={!sessionId || !agentReady}
            options={(["fast", "pro", "max"] as const).map((tier) => ({
              value: tier,
              label: t(TIER_LABEL_KEY[tier]),
              selected: currentTier === tier,
            }))}
            onSelect={(tier) => {
              if (!sessionId) return;
              void useTierStore.getState().switchToTier(tier as TierKey, sessionId);
            }}
          />
        )}
        <ModelPickerButton
          models={availableModels}
          value={currentModel ? `${currentModel.provider}/${currentModel.id}` : ""}
          onChange={(key) => void selectModel(key)}
          disabled={!sessionId || !agentReady}
          placement="down"
          dropdownMinWidth={260}
          renderTrigger={({ open }) => (
            <span
              data-testid="session-chip-model"
              data-open={open ? "true" : undefined}
              className={`inline-flex h-[22px] max-w-[220px] items-center gap-1 rounded-full border px-[7px] text-xs tracking-[.01em] ${
                open ? "border-border-focus bg-bg-elevated text-text-primary" : "border-border-secondary bg-bg-primary/60 text-text-secondary"
              }`}
            >
              <Zap className="h-3 w-3 shrink-0" />
              <span className="truncate">{modelLabel}</span>
              {currentTier && <span className="text-text-tertiary">· {t(TIER_LABEL_KEY[currentTier])}</span>}
              <ChevronDown className="h-3 w-3 shrink-0 text-text-tertiary" />
            </span>
          )}
        />
        <Chip testId="session-chip-permission" icon={<ShieldCheck />} title={t("home:more.permission")}>
          {permissionLabel[permissionProfile] ?? permissionProfile}
        </Chip>
        {thinkingLevel && (
          <ChipPopover
            testId="session-chip-thinking"
            icon={<Brain />}
            title={t("home:more.thinking")}
            label={t(`status:${THINKING_LEVEL_KEYS[THINKING_LEVELS.indexOf(thinkingLevel as (typeof THINKING_LEVELS)[number])] ?? "thinkingOff"}`)}
            disabled={!sessionId}
            options={THINKING_LEVELS.map((level, idx) => ({
              value: level,
              label: t(`status:${THINKING_LEVEL_KEYS[idx]}`),
              selected: level === thinkingLevel,
            }))}
            onSelect={(level) => {
              if (!sessionId) return;
              void apiClient
                .call("agent.setThinkingLevel", { sessionId, level })
                .then(() => useSessionStore.getState().setThinkingLevel(level, sessionId))
                .catch((err: unknown) => {
                  useNotificationStore.getState().push({ message: err instanceof Error ? err.message : String(err), level: "error", sessionId });
                });
            }}
          />
        )}
          </>
        )}
      </div>

      {sessionId && (
        <span className="flex shrink-0 items-center gap-0.5" data-testid="session-header-tools">
          {delegation.stats && <DelegationBadge stats={delegation.stats} onClick={delegation.onClick} />}
          <UIPendingCenter />
          <NotificationCenter />
          <ChangeReviewBell />
        </span>
      )}

      <button
        type="button"
        data-testid="session-header-copy-link"
        title={t("sessionHeader.copyLink")}
        aria-label={t("sessionHeader.copyLink")}
        onClick={copyLink}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
      >
        <Link2 className="h-4 w-4" />
      </button>
      <button
        type="button"
        data-testid="session-header-pin"
        data-pinned={pinned ? "true" : "false"}
        title={pinned ? t("sessionHeader.unpin") : t("sessionHeader.pin")}
        aria-label={pinned ? t("sessionHeader.unpin") : t("sessionHeader.pin")}
        aria-pressed={pinned}
        onClick={() => sessionId && togglePinSession(sessionId)}
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-bg-tertiary ${
          pinned ? "text-accent" : "text-text-tertiary hover:text-text-primary"
        }`}
      >
        <Pin className="h-4 w-4" />
      </button>
    </div>
  );
}
