import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  Bot,
  Brain,
  FileText,
  ListChecks,
  Package,
  PlugZap,
  RefreshCw,
  ScrollText,
  Settings,
  Shield,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { apiClient } from "../../lib/api-client";
import { formatFilePath } from "../../lib/format-path";
import { createLogger } from "../../../shared/lib/logger";
import { useEffectiveSessionId } from "../../hooks/use-effective-session-id";
import { useLayoutStore } from "../../layouts/use-layout-store";
import type { PanelTabId } from "../../layouts/types";
import { CopyAction, IconButton, PanelHeader, SectionHeader } from "../primitives";
import type { ResourceItem, ResourceScope, ResourceSection, SectionId } from "./resource-model";
import { useResourceInventory } from "./use-resource-inventory";

const log = createLogger("resources");

const SECTION_ICONS: Record<SectionId, React.ComponentType<{ className?: string }>> = {
  contextFiles: FileText,
  agents: Bot,
  skills: Brain,
  prompts: ScrollText,
  extensions: Package,
  mcp: PlugZap,
  settings: Settings,
};

/** 默认展开的分区：这两项是"我的配置到底在哪"最常问的 */
const DEFAULT_EXPANDED = new Set<SectionId>(["contextFiles", "agents"]);

type ViewerState =
  | { status: "idle" }
  | { status: "loading"; item: ResourceItem }
  | { status: "ready"; item: ResourceItem; path: string; content: string; size: number }
  | { status: "error"; item: ResourceItem; message: string };

function useResourceContent(
  sessionId: string | null,
  selection: ResourceItem | null,
): ViewerState {
  const [state, setState] = useState<ViewerState>({ status: "idle" });

  useEffect(() => {
    if (!selection) {
      setState({ status: "idle" });
      return;
    }
    if (!selection.readable || !selection.path || !sessionId) {
      setState({ status: "error", item: selection, message: "notReadable" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading", item: selection });
    apiClient
      .call("agent.readResourceFile", { sessionId, path: selection.path })
      .then((file) => {
        if (cancelled) return;
        setState({
          status: "ready",
          item: selection,
          path: file.path,
          content: file.content,
          size: file.size,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        log.warn("read resource file failed", { err: String(err) });
        setState({
          status: "error",
          item: selection,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selection]);

  return state;
}

const SCOPE_TONE: Record<ResourceScope, string> = {
  global: "bg-accent/10 text-accent",
  project: "bg-status-success/10 text-status-success",
  ancestor: "bg-status-warning/10 text-status-warning",
  builtin: "bg-bg-secondary text-text-secondary",
  user: "bg-accent/10 text-accent",
  unknown: "bg-bg-secondary text-text-tertiary",
};

function ScopeBadge({ scope }: { scope: ResourceScope }) {
  const { t } = useTranslation("resources");
  return (
    <span
      data-testid={`resource-scope-${scope}`}
      className={`text-[9px] px-1 py-0.5 rounded shrink-0 ${SCOPE_TONE[scope] ?? SCOPE_TONE.unknown}`}
    >
      {t(`scope.${scope}`)}
    </span>
  );
}

/** 有归属才画徽标（扩展 / 提示词不说明显归属） */
function MaybeScopeBadge({ scope }: { scope?: ResourceScope }) {
  return scope ? <ScopeBadge scope={scope} /> : null;
}

function Counts({ item }: { item: ResourceItem }) {
  const { t } = useTranslation("resources");
  const counts = item.counts;
  if (!counts) return null;
  const parts: string[] = [];
  if (counts.tools > 0) parts.push(t("counts.tools", { count: counts.tools }));
  if (counts.commands > 0) parts.push(t("counts.commands", { count: counts.commands }));
  if (counts.channels > 0) parts.push(t("counts.channels", { count: counts.channels }));
  if (counts.disabled) parts.push(t("counts.disabled"));
  if (parts.length === 0) return null;
  return <span className="text-[10px] text-text-tertiary shrink-0">{parts.join(" · ")}</span>;
}

function ResourceRow({ item, onOpen }: { item: ResourceItem; onOpen: (item: ResourceItem) => void }) {
  const path = item.path ? formatFilePath(item.path) : null;
  return (
    <button
      type="button"
      data-testid={`resource-item-${item.id}`}
      onClick={() => onOpen(item)}
      className="w-full text-left px-2.5 py-1.5 hover:bg-surface-hover/30 dark:hover:bg-surface-dim/20 transition-colors min-h-[32px]"
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <MaybeScopeBadge scope={item.scope} />
        <span className="text-[11px] text-text-primary truncate min-w-0" title={item.name}>
          {item.name}
        </span>
        <Counts item={item} />
      </div>
      {item.description && (
        <div className="pl-0.5 text-[10px] text-text-tertiary truncate" title={item.description}>
          {item.description}
        </div>
      )}
      {path && (
        <div className="pl-0.5 text-[10px] text-text-tertiary/70 truncate" title={item.path}>
          {path}
        </div>
      )}
    </button>
  );
}

function ResourceSectionView({
  section,
  expanded,
  onToggle,
  onOpen,
}: {
  section: ResourceSection;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (item: ResourceItem) => void;
}) {
  const { t } = useTranslation("resources");
  const Icon = SECTION_ICONS[section.id];
  return (
    <div className="border-b border-border-secondary dark:border-surface-code/50 last:border-b-0">
      <SectionHeader
        collapsed={!expanded}
        onToggle={onToggle}
        icon={Icon}
        label={t(`section.${section.id}`)}
        badge={section.items.length}
      />
      {expanded &&
        (section.items.length === 0 ? (
          <div className="px-5 py-1 text-[10px] text-text-tertiary">{t("emptySection")}</div>
        ) : (
          <>
            {section.id === "contextFiles" && section.items.length > 1 && (
              <div className="px-5 pt-0.5 text-[10px] text-text-tertiary/70">
                {t("section.orderHint")}
              </div>
            )}
            {section.items.map((item) => (
              <ResourceRow key={item.id} item={item} onOpen={onOpen} />
            ))}
          </>
        ))}
    </div>
  );
}

function ResourceViewer({
  state,
  onBack,
}: {
  state: Exclude<ViewerState, { status: "idle" }>;
  onBack: () => void;
}) {
  const { t } = useTranslation("resources");
  const item = state.item;
  return (
    <div className="flex flex-col h-full min-h-0" data-testid="resource-viewer">
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border-secondary dark:border-surface-code/50 shrink-0">
        <IconButton label={t("viewer.back")} title={t("viewer.back")} onClick={onBack} size="sm">
          <ArrowLeft className="w-4 h-4" />
        </IconButton>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <MaybeScopeBadge scope={item.scope} />
            <span className="text-[11px] text-text-primary truncate" title={item.name}>
              {item.name}
            </span>
          </div>
          {item.path && (
            <div className="text-[10px] text-text-tertiary truncate" title={item.path}>
              {formatFilePath(item.path)}
            </div>
          )}
        </div>
        {state.status === "ready" && (
          <div className="flex items-center gap-0.5 shrink-0">
            <span className="text-[10px] text-text-tertiary pr-1">{state.size} B</span>
            <CopyAction
              textGetter={() => state.content}
              title={t("viewer.copyContent")}
              size="xs"
            />
            <CopyAction text={state.path} title={t("viewer.copyPath")} size="xs" />
          </div>
        )}
      </div>
      <div className="flex-1 min-h-0 overflow-auto">
        {state.status === "loading" && (
          <div className="px-3 py-2 text-[11px] text-text-tertiary">{t("viewer.loading")}</div>
        )}
        {state.status === "error" && (
          <div className="px-3 py-2 text-[11px] text-status-error" role="alert">
            {state.message === "notReadable"
              ? t("viewer.notReadable")
              : /no such file|ENOENT/i.test(state.message)
                ? t("viewer.notFound")
                : `${t("viewer.loadFailed")}: ${state.message}`}
          </div>
        )}
        {state.status === "ready" && (
          <pre
            className="px-3 py-2 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-words text-text-primary"
            data-testid="resource-viewer-content"
          >
            {state.content}
          </pre>
        )}
      </div>
    </div>
  );
}

/**
 * 「资源」面板：一个入口看全这个会话实际加载到的配置，以及每一项来自哪个文件。
 * 数据都是运行时的真实加载结果（经 `__host`），不是按目录猜的；点一行看文件内容。
 */
export function ResourcePanel() {
  const { t } = useTranslation("resources");
  const activeSessionId = useEffectiveSessionId();
  const inventory = useResourceInventory(activeSessionId);
  const [expandedSections, setExpandedSections] = useState<Set<SectionId>>(
    () => new Set(DEFAULT_EXPANDED),
  );
  const [selection, setSelection] = useState<ResourceItem | null>(null);
  const viewer = useResourceContent(activeSessionId, selection);
  const openStatusPanel = useLayoutStore((s) => s.openStatusPanel);

  // 切换会话时收起查看器：上一个会话的文件路径对新会话没有意义
  useEffect(() => {
    setSelection(null);
  }, [activeSessionId]);

  const toggleSection = useCallback((id: SectionId) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const links = useMemo(
    () =>
      [
        { tab: "rules" as PanelTabId, label: t("links.rules"), icon: Shield },
        { tab: "hooks" as PanelTabId, label: t("links.hooks"), icon: ListChecks },
        { tab: "agent" as PanelTabId, label: t("links.agent"), icon: Bot },
      ],
    [t],
  );

  const renderList = () => {
    if (!activeSessionId) {
      return <div className="px-3 py-2 text-[11px] text-text-tertiary">{t("needSession")}</div>;
    }
    if (inventory.loading && inventory.sections.length === 0) {
      return <div className="px-3 py-2 text-[11px] text-text-tertiary">{t("loading")}</div>;
    }
    if (inventory.error === "notStarted" && !inventory.loaded) {
      return (
        <div className="px-3 py-2 text-[11px] text-text-tertiary" role="status">
          {t("notStarted")}
        </div>
      );
    }
    return (
      <>
        {inventory.sections.map((section) => (
          <ResourceSectionView
            key={section.id}
            section={section}
            expanded={expandedSections.has(section.id)}
            onToggle={() => toggleSection(section.id)}
            onOpen={setSelection}
          />
        ))}
        <div className="border-b border-border-secondary dark:border-surface-code/50 last:border-b-0">
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-text-secondary">
            <ListChecks className="w-3 h-3 shrink-0 text-text-tertiary" />
            <span>{t("links.title")}</span>
          </div>
          <div className="px-2.5 pb-2 flex flex-wrap gap-1.5">
            {links.map(({ tab, label, icon: Icon }) => (
              <button
                key={tab}
                type="button"
                data-testid={`resource-link-${tab}`}
                onClick={() => openStatusPanel(tab)}
                className="inline-flex items-center gap-1 px-2 h-7 rounded-md text-[11px] text-text-secondary bg-surface-hover hover:bg-surface-hover/60 transition-colors"
              >
                <Icon className="w-3 h-3" />
                {label}
              </button>
            ))}
          </div>
        </div>
      </>
    );
  };

  return (
    <div className="flex flex-col h-full min-h-0" data-testid="resource-panel">
      <PanelHeader
        icon={BookOpen}
        title={t("title")}
        trailing={
          <span className="ml-auto flex items-center">
            <IconButton
              label={t("refresh")}
              title={`${t("refresh")} — ${t("hint")}`}
              onClick={inventory.refresh}
              disabled={!activeSessionId || inventory.loading}
              size="sm"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${inventory.loading ? "animate-spin" : ""}`} />
            </IconButton>
          </span>
        }
      />
      <div className="flex-1 min-h-0 overflow-auto">
        {viewer.status === "idle" ? (
          renderList()
        ) : (
          <ResourceViewer state={viewer} onBack={() => setSelection(null)} />
        )}
      </div>
    </div>
  );
}
