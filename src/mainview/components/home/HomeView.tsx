/**
 * 首页主区（会话优先首页第 1 期）：一个输入框 + 参数胶囊，按下发送才建会话。
 *
 * 下面两块：「接着上次」（最近 3 个会话）、「或者选个项目再聊」（最近项目 + 其它项目…）。
 * 输入框复用 InputBar（data-testid 同样是 chat-input），发送按钮和 ChatPanel 一样带 aria-label="Send"。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  Boxes,
  Brain,
  Folder,
  FolderOpen,
  Laptop,
  Loader2,
  Server,
  Shield,
  Sparkles,
  Zap,
} from "lucide-react";
import type { RecentProject, SessionMeta, SessionStatus } from "../../../shared/modules/project";
import { createLogger } from "../../../shared/lib/logger";
import { apiClient } from "../../lib/api-client";
import { startSessionFromHome } from "../../lib/home-start";
import { createHomeStartDeps } from "../../lib/session-first-actions";
import { useAgentStore } from "../../stores/use-agent-store";
import { useChatStore } from "../../stores/use-chat-store";
import {
  useHomeStore,
  type HomeChipOption,
  type HomeMachine,
  type HomePermission,
  type HomeSpace,
  type HomeTier,
} from "../../stores/use-home-store";
import { findSessionProjectPath, useSessionStore } from "../../stores/use-session-store";
import { useTierStore } from "../../stores/use-tier-store";
import { InputBar } from "../chat/InputBar";
import { HomeChip } from "./HomeChip";
import { projectLabel, sessionRowTitle } from "../session-first/SessionRow";

const SPACE_INHERIT = "inherit";
const SPACE_DEFAULT = "default";
const SPACE_PROJECT_PREFIX = "project:";
const SPACE_OTHER = "other";
const TIER_INHERIT = "inherit";
const MODEL_INHERIT = "inherit";
const PERM_PREFIX = "perm:";
const THINK_PREFIX = "think:";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

const PERMISSIONS: Array<{ id: HomePermission; key: string }> = [
  { id: "normal", key: "more.permissionNormal" },
  { id: "autopilot", key: "more.permissionAutopilot" },
  { id: "readonly", key: "more.permissionReadonly" },
  { id: "yolo", key: "more.permissionYolo" },
];

/** 「更多」胶囊的值把权限和思考等级编进一个字符串（perm:xxx / think:xxx）。 */
export function parseMoreValue(value: string): { permission?: HomePermission; thinking?: string } {
  if (value.startsWith(PERM_PREFIX)) {
    return { permission: value.slice(PERM_PREFIX.length) as HomePermission };
  }
  if (value.startsWith(THINK_PREFIX)) return { thinking: value.slice(THINK_PREFIX.length) };
  return {};
}

export function spaceToChipValue(space: HomeSpace): string {
  if (space.kind === "inherit") return SPACE_INHERIT;
  if (space.kind === "default") return SPACE_DEFAULT;
  return `${SPACE_PROJECT_PREFIX}${space.path}`;
}

/** 空间是不是 SSH 机器上的远程项目（带了 remote 信息）。 */
export function spaceIsRemote(space: HomeSpace): boolean {
  return space.kind === "project" && Boolean(space.remote);
}

export function chipValueToSpace(
  value: string,
  projects: RecentProject[],
): HomeSpace | "other" | null {
  if (value === SPACE_INHERIT) return { kind: "inherit" };
  if (value === SPACE_DEFAULT) return { kind: "default" };
  if (value === SPACE_OTHER) return "other";
  if (value.startsWith(SPACE_PROJECT_PREFIX)) {
    const path = value.slice(SPACE_PROJECT_PREFIX.length);
    const project = projects.find((p) => p.path === path);
    return {
      kind: "project",
      path,
      name: project?.name ?? path.split("/").filter(Boolean).pop() ?? path,
      // SSH 机器上的项目：把 runtime / remote 一起带上（tab 和 agent.start 都靠它）
      ...(project?.runtime ? { runtime: project.runtime } : {}),
      ...(project?.remote ? { remote: project.remote } : {}),
    };
  }
  return null;
}

/** 机器胶囊的值：`machine:local` / `machine:ssh:<host>` / `machine:other`（打开 SSH 配置向导）。 */
export const MACHINE_LOCAL = "machine:local";
export const MACHINE_OTHER = "machine:other";
const MACHINE_SSH_PREFIX = "machine:ssh:";

export function machineToChipValue(machine: HomeMachine): string {
  if (machine.kind === "local") return MACHINE_LOCAL;
  return `${MACHINE_SSH_PREFIX}${machine.host}`;
}

export function chipValueToMachine(
  value: string,
  profiles: Array<{ host: string; name: string }>,
): HomeMachine | "other" | null {
  if (value === MACHINE_LOCAL) return { kind: "local" };
  if (value === MACHINE_OTHER) return "other";
  if (value.startsWith(MACHINE_SSH_PREFIX)) {
    const host = value.slice(MACHINE_SSH_PREFIX.length);
    const profile = profiles.find((p) => p.host === host);
    return { kind: "ssh", host, name: profile?.name ?? host };
  }
  return null;
}

interface HomeViewProps {
  recent: SessionMeta[];
  statuses: Record<string, SessionStatus>;
  onOpenSession: (session: SessionMeta) => void;
  onOpenProjectPicker: () => void;
  /** 打开 SSH 机器向导（连接 / 浏览远端目录 / 资源同步）；选好后 App 把机器和空间写回首页参数 */
  onOpenSshDialog?: () => void;
}

export function HomeView({
  recent,
  statuses,
  onOpenSession,
  onOpenProjectPicker,
  onOpenSshDialog,
}: HomeViewProps) {
  const { t } = useTranslation("home");
  const { t: tChat } = useTranslation("chat");
  const log = useMemo(() => createLogger("home"), []);
  const params = useHomeStore((s) => s.params);
  const setParams = useHomeStore((s) => s.setParams);
  const starting = useHomeStore((s) => s.starting);
  const error = useHomeStore((s) => s.error);
  const setStarting = useHomeStore((s) => s.setStarting);
  const setError = useHomeStore((s) => s.setError);
  const contextSessionId = useHomeStore((s) => s.contextSessionId);
  const closeHome = useHomeStore((s) => s.closeHome);
  const inputText = useChatStore((s) => s.inputText);

  const agents = useAgentStore((s) => s.agents);
  const availableModelsBySession = useSessionStore((s) => s.availableModelsBySession);
  const currentModel = useSessionStore((s) => s.currentModel);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const [projects, setProjects] = useState<RecentProject[]>([]);
  const [sshProfiles, setSshProfiles] = useState<Array<{ host: string; name: string }>>([]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      apiClient.call("project.listRecent", {}) as Promise<{ projects?: RecentProject[] }>,
      apiClient.call("project.listSshProfiles", {}) as Promise<{
        profiles?: Array<{ host: string; name: string }>;
      }>,
    ])
      .then(([recentResult, profileResult]) => {
        if (cancelled) return;
        setProjects((recentResult.projects ?? []).slice(0, 30));
        setSshProfiles(profileResult.profiles ?? []);
      })
      .catch(() => {
        if (!cancelled) {
          setProjects([]);
          setSshProfiles([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 来源会话在 SSH 机器上：机器和空间跟着它（而不是"本机 + 影子目录"）
  const contextInitedRef = useRef(false);
  useEffect(() => {
    if (contextInitedRef.current || !contextSessionId || params.space.kind !== "inherit") return;
    contextInitedRef.current = true;
    const state = useSessionStore.getState();
    const contextPath = findSessionProjectPath(state, contextSessionId);
    const tab = state.projectTabs.find((item) => item.path === contextPath);
    if (!tab?.remote || tab.runtime !== "ssh") return;
    setParams({
      machine: { kind: "ssh", host: tab.remote.host, name: tab.remote.host },
      space: {
        kind: "project",
        path: tab.path,
        name: tab.name,
        runtime: tab.runtime,
        remote: tab.remote,
      },
    });
  }, [contextSessionId, params.space.kind, setParams]);

  // 来源会话的档位（胶囊上"沿用"时显示它叫什么）；来源会话不在了就是 null
  const contextTier = useMemo(() => {
    if (!contextSessionId) return null;
    const state = useSessionStore.getState();
    const projectPath =
      findSessionProjectPath({ ...state, sessionsByProject }, contextSessionId) ?? "";
    return useTierStore.getState().getCurrentTierForSession(contextSessionId, projectPath);
  }, [contextSessionId, sessionsByProject]);

  // 模型列表：来源会话已经拉到的那份，没有就借用任意一个会话的（同一套配置），再没有就不给选
  const models = useMemo(() => {
    const fromContext = contextSessionId ? availableModelsBySession?.[contextSessionId] : undefined;
    if (fromContext && fromContext.length > 0) return fromContext;
    const anyCached = Object.values(availableModelsBySession ?? {}).find((list) => list.length > 0);
    return anyCached ?? [];
  }, [availableModelsBySession, contextSessionId]);

  const spaceLabel =
    params.space.kind === "project"
      ? params.space.name
      : params.space.kind === "default"
        ? t("space.default")
        : t("space.inherit");
  const agentLabel = params.agent ?? t("agent.default");
  const tierLabel = params.tier ?? contextTier ?? t("model.inherit");
  const inheritModelLabel = contextSessionId ? t("model.inherit") : t("model.none");
  const modelLabel = params.model ?? currentModel?.name ?? inheritModelLabel;
  const moreLabel = useMemo(() => {
    const parts: string[] = [];
    if (params.permission) {
      parts.push(
        t(PERMISSIONS.find((p) => p.id === params.permission)?.key ?? "more.permissionInherit"),
      );
    }
    if (params.thinking) parts.push(params.thinking);
    return parts.length > 0 ? parts.join(" · ") : t("more.label");
  }, [params.permission, params.thinking, t]);

  const handleSend = useCallback(async () => {
    const text = useChatStore.getState().inputText;
    if (!text.trim() || useHomeStore.getState().starting) return;
    setStarting(true);
    setError(null);
    try {
      await startSessionFromHome(
        { text, contextSessionId: useHomeStore.getState().contextSessionId },
        useHomeStore.getState().params,
        createHomeStartDeps(
          (date) => t("tab.defaultSpace", { date }),
          (repo) => t("tab.isolated", { repo }),
        ),
      );
      closeHome();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("home start failed", { err: message });
      // 文字留在输入框里，用户改一下再发
      useChatStore.getState().setInputText(text);
      setError(message);
    }
  }, [closeHome, log, setError, setStarting, t]);

  const machineIsSsh = params.machine.kind === "ssh";
  const spaceOptions = useMemo(() => {
    const options: HomeChipOption[] = [];
    if (machineIsSsh) {
      // SSH 机器：只列这台机器上打开过的远程项目（本地影子目录），其它去远端目录里找
      const host = params.machine.kind === "ssh" ? params.machine.host : "";
      for (const project of projects) {
        if (!project.remote || project.remote.host !== host) continue;
        options.push({
          value: `${SPACE_PROJECT_PREFIX}${project.path}`,
          label: project.name,
          description: `${host}:${project.remote.remotePath}`,
        });
      }
      if (onOpenSshDialog) options.push({ value: SPACE_OTHER, label: t("machine.browse") });
      return options;
    }
    if (contextSessionId && !spaceIsRemote(params.space)) {
      options.push({
        value: SPACE_INHERIT,
        label: t("space.inherit"),
        description: t("space.inheritHint"),
      });
    }
    options.push({
      value: SPACE_DEFAULT,
      label: t("space.default"),
      description: t("space.defaultHint"),
    });
    for (const project of projects) {
      if (project.remote) continue;
      options.push({
        value: `${SPACE_PROJECT_PREFIX}${project.path}`,
        label: project.name,
        description: t("space.projectHint"),
      });
    }
    options.push({ value: SPACE_OTHER, label: t("space.other") });
    return options;
  }, [contextSessionId, machineIsSsh, onOpenSshDialog, params.machine, params.space, projects, t]);

  const machineOptions = useMemo(() => {
    const options: HomeChipOption[] = [
      { value: MACHINE_LOCAL, label: t("machine.local"), description: t("machine.localHint") },
    ];
    for (const profile of sshProfiles) {
      options.push({
        value: `${MACHINE_SSH_PREFIX}${profile.host}`,
        label: profile.name,
        description: profile.host,
      });
    }
    if (onOpenSshDialog) options.push({ value: MACHINE_OTHER, label: t("machine.other") });
    return options;
  }, [onOpenSshDialog, sshProfiles, t]);

  const pickMachine = (value: string) => {
    const machine = chipValueToMachine(value, sshProfiles);
    if (machine === "other") {
      onOpenSshDialog?.();
      return;
    }
    if (!machine) return;
    // 换机器 = 换地方：空间重置（SSH 机器上要重新选远程项目）
    setParams({ machine, space: { kind: "default" }, isolated: false });
  };

  const pickSpace = (value: string) => {
    const space = chipValueToSpace(value, projects);
    if (space === "other") {
      if (machineIsSsh) onOpenSshDialog?.();
      else onOpenProjectPicker();
      return;
    }
    if (space) setParams({ space });
  };

  const agentOptions = useMemo(
    () => [
      { value: "", label: t("agent.default"), description: t("agent.defaultHint") },
      ...agents.map((agent) => ({
        value: agent.name,
        label: agent.name,
        description: agent.description,
      })),
    ],
    [agents, t],
  );

  const tierOptions: HomeChipOption[] = [
    { value: TIER_INHERIT, label: t("model.inherit") },
    { value: "fast", label: "Fast" },
    { value: "pro", label: "Pro" },
    { value: "max", label: "Max" },
  ];

  const modelOptions = useMemo(
    () => [
      { value: MODEL_INHERIT, label: inheritModelLabel },
      ...models.map((model) => ({
        value: `${model.provider}/${model.id}`,
        label: model.name ? model.name : `${model.provider}/${model.id}`,
      })),
    ],
    [inheritModelLabel, models],
  );

  const moreOptions = useMemo(
    () => [
      {
        value: `${PERM_PREFIX}inherit`,
        label: t("more.permissionInherit"),
        description: t("more.permission"),
      },
      ...PERMISSIONS.map((p) => ({
        value: `${PERM_PREFIX}${p.id}`,
        label: t(p.key),
        description: t("more.permission"),
      })),
      {
        value: `${THINK_PREFIX}inherit`,
        label: t("more.thinkingInherit"),
        description: t("more.thinking"),
      },
      ...THINKING_LEVELS.map((level) => ({
        value: `${THINK_PREFIX}${level}`,
        label: level,
        description: t("more.thinking"),
      })),
    ],
    [t],
  );
  const moreValue = params.permission
    ? `${PERM_PREFIX}${params.permission}`
    : params.thinking
      ? `${THINK_PREFIX}${params.thinking}`
      : undefined;

  // 选了 SSH 机器但还没选远程项目：不能发（会被 resolveHomeStart 拒绝），给一句提示
  const needsRemotePick = machineIsSsh && !spaceIsRemote(params.space);
  // 隔离环境：默认空间没有仓库、SSH 机器上建的 worktree 没有本地影子目录——这两种情况不给选
  const isolationAvailable =
    params.machine.kind === "local" &&
    !spaceIsRemote(params.space) &&
    (params.space.kind === "project" ||
      (params.space.kind === "inherit" && Boolean(contextSessionId)));
  const canSend = inputText.trim().length > 0 && !starting && !needsRemotePick;
  const recentThree = recent.slice(0, 3);

  return (
    <div className="flex h-full flex-col overflow-y-auto" data-testid="home-view">
      <div className="m-auto flex w-full max-w-2xl flex-col px-4 py-6 sm:px-6">
        <h1 className="text-xl font-semibold tracking-normal text-text-primary sm:text-2xl">
          {t("title")}
        </h1>
        <p className="mt-1 text-sm text-text-secondary">{t("subtitle")}</p>

        <div className="mt-5 flex items-end gap-1.5 max-[768px]:gap-1">
          <div className="relative flex-1 overflow-visible rounded-xl border border-border-primary bg-bg-elevated/95 transition-colors focus-within:border-border-focus focus-within:shadow-sm">
            <InputBar
              onSend={() => void handleSend()}
              sessionId=""
              disabled={starting}
              sendDisabled={!canSend}
              placeholder={t("placeholder")}
              historyEnabled={false}
            />
          </div>
          <button
            type="button"
            onClick={() => void handleSend()}
            disabled={!canSend}
            aria-label={starting ? t("starting") : tChat("send")}
            title={starting ? t("starting") : tChat("send")}
            data-testid="home-send"
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors max-[768px]:h-10 max-[768px]:w-10 ${
              canSend
                ? "bg-accent text-white hover:bg-accent-hover shadow-sm shadow-accent/20"
                : "bg-surface-dim text-text-tertiary cursor-not-allowed"
            }`}
          >
            {starting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="h-4 w-4" />
            )}
          </button>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="home-chips">
          <HomeChip
            icon={
              machineIsSsh ? (
                <Server className="h-3 w-3 shrink-0" />
              ) : (
                <Laptop className="h-3 w-3 shrink-0" />
              )
            }
            label={params.machine.kind === "ssh" ? params.machine.name : t("machine.local")}
            title={params.machine.kind === "ssh" ? params.machine.host : t("machine.localHint")}
            options={machineOptions}
            value={machineToChipValue(params.machine)}
            menuTitle={t("machine.label")}
            onSelect={pickMachine}
            testId="home-chip-machine"
          />
          <HomeChip
            icon={<Sparkles className="h-3 w-3 shrink-0" />}
            label={spaceLabel}
            title={t("space.label")}
            options={spaceOptions}
            value={spaceToChipValue(params.space)}
            menuTitle={t("space.label")}
            onSelect={pickSpace}
            testId="home-chip-space"
          />
          <HomeChip
            icon={<Boxes className="h-3 w-3 shrink-0" />}
            label={params.isolated ? t("isolated.on") : t("isolated.off")}
            title={isolationAvailable ? t("isolated.hint") : t("isolated.unavailable")}
            onClick={
              isolationAvailable ? () => setParams({ isolated: !params.isolated }) : undefined
            }
            testId="home-chip-isolated"
          />
          <HomeChip
            icon={<Bot className="h-3 w-3 shrink-0" />}
            label={agentLabel}
            title={t("agent.label")}
            options={agentOptions}
            value={params.agent ?? ""}
            menuTitle={t("agent.label")}
            onSelect={(value) => setParams({ agent: value || null })}
            testId="home-chip-agent"
          />
          <HomeChip
            icon={<Zap className="h-3 w-3 shrink-0" />}
            label={tierLabel}
            title={t("tier.label")}
            options={tierOptions}
            value={params.tier ?? TIER_INHERIT}
            menuTitle={t("tier.label")}
            onSelect={(value) =>
              setParams({ tier: value === TIER_INHERIT ? null : (value as HomeTier) })
            }
            testId="home-chip-tier"
          />
          <HomeChip
            icon={<Zap className="h-3 w-3 shrink-0" />}
            label={modelLabel}
            title={t("model.label")}
            options={models.length > 0 ? modelOptions : undefined}
            value={params.model ?? MODEL_INHERIT}
            menuTitle={t("model.label")}
            onSelect={(value) => setParams({ model: value === MODEL_INHERIT ? null : value })}
            testId="home-chip-model"
          />
          <HomeChip
            icon={<Brain className="h-3 w-3 shrink-0" />}
            label={moreLabel}
            title={`${t("more.permission")} · ${t("more.thinking")}`}
            options={moreOptions}
            value={moreValue}
            onSelect={(value) => {
              const parsed = parseMoreValue(value);
              if (value === `${PERM_PREFIX}inherit`) setParams({ permission: null });
              else if (value === `${THINK_PREFIX}inherit`) setParams({ thinking: null });
              else if (parsed.permission) setParams({ permission: parsed.permission });
              else if (parsed.thinking) setParams({ thinking: parsed.thinking });
            }}
            testId="home-chip-more"
          />
        </div>

        {needsRemotePick && (
          <div className="mt-2 text-xs text-status-warning" data-testid="home-pick-remote-hint">
            {t("machine.pickProject")}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-lg border border-status-error/40 bg-status-error/10 px-3 py-2 text-xs text-status-error"
            data-testid="home-start-error"
          >
            <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t("startFailed", { error })}</span>
          </div>
        )}
        {starting && (
          <div className="mt-3 text-xs text-text-tertiary" data-testid="home-starting">
            {t("starting")}
          </div>
        )}

        {recentThree.length > 0 && (
          <div className="mt-8" data-testid="home-recent">
            <div className="mb-2 text-xs font-medium text-text-secondary">{t("continueTitle")}</div>
            <div className="grid gap-2 sm:grid-cols-3">
              {recentThree.map((session) => (
                <button
                  key={session.sessionId}
                  type="button"
                  onClick={() => onOpenSession(session)}
                  className="group flex min-h-[44px] flex-col items-start rounded-lg border border-border-secondary bg-bg-elevated/60 px-3 py-2 text-left transition-colors hover:border-border-focus hover:bg-surface-hover/40"
                  data-testid={`home-recent-${session.sessionId}`}
                >
                  <span className="line-clamp-2 w-full text-xs font-medium text-text-primary">
                    {sessionRowTitle(session, t("sidebar.emptySession"))}
                  </span>
                  <span className="mt-1 flex w-full flex-wrap items-center gap-1 text-[11px] text-text-tertiary">
                    <span className="truncate">
                      {projectLabel(session.projectPath, (date) => t("tab.defaultSpace", { date }))}
                    </span>
                    <span>
                      ·{" "}
                      {statuses[session.sessionId] === "streaming"
                        ? t("status.running")
                        : t("status.idle")}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mt-6" data-testid="home-projects">
          <div className="mb-2 text-xs font-medium text-text-secondary">
            {t("pickProjectTitle")}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {projects
              .filter((project) => !project.remote)
              .slice(0, 6)
              .map((project) => (
                <button
                  key={project.path}
                  type="button"
                  onClick={() =>
                    setParams({
                      space: { kind: "project", path: project.path, name: project.name },
                    })
                  }
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-border-primary bg-bg-elevated px-2.5 text-xs text-text-secondary transition-colors hover:border-border-focus hover:text-text-primary sm:min-h-0 sm:h-7"
                  title={project.path}
                  data-testid={`home-project-${project.path}`}
                >
                  <Folder className="h-3 w-3 shrink-0" />
                  <span className="truncate">{project.name}</span>
                </button>
              ))}
            <button
              type="button"
              onClick={onOpenProjectPicker}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-dashed border-border-primary bg-transparent px-2.5 text-xs text-text-secondary transition-colors hover:border-border-focus hover:text-text-primary sm:min-h-0 sm:h-7"
              data-testid="home-open-project-picker"
            >
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span>{t("otherProjects")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
