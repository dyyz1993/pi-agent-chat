/**
 * 会话头（第 4 期 PR-I，按原型 v7 的 renderSession / ctxChips）：聊天视图最顶上一行，**单位是会话不是项目**。
 *
 *   [＋ 新会话] [会话标题（点一下改名）] [空间] [隔离] [机器] [智能体] [模型 ▾] [权限] [思考]   …   [复制链接] [置顶]
 *
 * 之前这一行是项目页签栏（TabBar）——原型里没有项目页签，项目只是会话的一个属性（空间胶囊）。
 * 胶囊按原型：空间 / 权限 / 思考只展示（改它们 = 新开会话），模型可以点开换（左栏底部那套切模型逻辑，共用 hook）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Bot, Boxes, Brain, Folder, Laptop, Link2, Pin, Plus, Server, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentStore } from "../../stores/use-agent-store";
import { useRemoteHostOf } from "../../stores/use-remote-projects-store";
import { useHomeStore } from "../../stores/use-home-store";
import { useSessionStore } from "../../stores/use-session-store";
import { useStatusStore } from "../../stores/use-status-store";
import { useTierStore, type TierKey } from "../../stores/use-tier-store";
import { useModelSwitch } from "../../hooks/use-model-switch";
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
      className={`inline-flex h-6 max-w-[220px] shrink-0 items-center gap-1 rounded-full border border-border-secondary bg-bg-primary/60 px-2 text-[11px] ${
        tone === "error" ? "text-status-error" : tone === "warn" ? "text-status-warning" : "text-text-secondary"
      }`}
    >
      <span className="shrink-0 [&>svg]:h-3 [&>svg]:w-3">{icon}</span>
      <span className="truncate">{children}</span>
    </span>
  );
}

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
      className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border-primary bg-bg-secondary px-2"
    >
      <button
        type="button"
        data-testid="session-header-new"
        title={t("sessionHeader.new")}
        aria-label={t("sessionHeader.new")}
        onClick={newSession}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--color-accent)] text-text-inverse transition-colors hover:bg-[var(--color-accent-hover)]"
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
          className="min-w-0 max-w-[28vw] shrink-[2] truncate rounded-md px-1.5 py-0.5 text-left text-[13px] font-semibold text-text-primary hover:bg-bg-tertiary"
        >
          {meta?.name?.trim() ? meta.name : t("sessionHeader.untitled")}
        </button>
      )}

      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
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
        <Chip testId="session-chip-agent" icon={<Bot />} title={`${t("home:agent.label")}: ${agentLabel}`}>
          {agentLabel}
        </Chip>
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
              className={`inline-flex h-6 max-w-[220px] items-center gap-1 rounded-full border px-2 text-[11px] ${
                open ? "border-border-focus bg-bg-elevated text-text-primary" : "border-border-secondary bg-bg-primary/60 text-text-secondary"
              }`}
            >
              <Zap className="h-3 w-3 shrink-0" />
              <span className="truncate">{modelLabel}</span>
              {currentTier && <span className="text-text-tertiary">· {t(TIER_LABEL_KEY[currentTier])}</span>}
            </span>
          )}
        />
        <Chip testId="session-chip-permission" icon={<ShieldCheck />} title={t("home:more.permission")}>
          {permissionLabel[permissionProfile] ?? permissionProfile}
        </Chip>
        {thinkingLevel && (
          <Chip testId="session-chip-thinking" icon={<Brain />} title={t("home:more.thinking")}>
            {thinkingLevel}
          </Chip>
        )}
          </>
        )}
      </div>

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
