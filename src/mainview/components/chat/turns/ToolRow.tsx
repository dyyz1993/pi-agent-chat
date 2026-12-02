/**
 * 工具一行式（用户 2026-12-02 的方向，参照 ZCode 自己的过程列表）：
 *
 *   已读取 🖼 05-Git面板.png
 *   已执行 Write captions for the prototype-vs-now pairs         0.4s
 *   已编辑 ▪ show-screenshots-after-each-deliverable.md  +11 −7
 *   已读取 🖼 15-手机-会话视图.png  执行失败
 *
 * 一行 = 动词 + 图标 + 目标 + 行尾状态（失败红色带下划线、运行中转圈、后台运行黄色、耗时灰色）；
 * 点开这一行才在下面画原来的整张卡（detail），卡头隐藏（行已经是头了）。
 * 「过程」里的思考块也是一行（「思考」+ 开头几个字），点开看全文。
 */
import { memo, useState, type ReactNode } from "react";
import { Bot, ChevronRight, File, FilePen, Globe, Image as ImageIcon, Loader2, Search, Terminal, Wrench } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ToolRowIcon, ToolRowStatus, ToolRowSummary } from "../../../lib/tool-row";
import { formatDuration } from "../primitives/formatDuration";
import { openFileInPanel } from "../../../lib/open-file-in-panel";
import { cx } from "../../../lib/classes";

const ICONS: Record<ToolRowIcon, typeof File> = {
  file: File,
  image: ImageIcon,
  terminal: Terminal,
  edit: FilePen,
  search: Search,
  globe: Globe,
  bot: Bot,
  tool: Wrench,
};

/** 图标颜色：按类别给一点颜色（文件类型色留给展开后的卡） */
const ICON_TONE: Record<ToolRowIcon, string> = {
  file: "text-text-tertiary",
  image: "text-semantic-media",
  terminal: "text-semantic-tool",
  edit: "text-status-success",
  search: "text-status-warning",
  globe: "text-status-info",
  bot: "text-semantic-agent",
  tool: "text-text-tertiary",
};

function StatusTail({ status, durationMs }: { status: ToolRowStatus; durationMs?: number }) {
  const { t } = useTranslation("chat");
  if (status === "running") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-status-info" data-testid="row-status">
        <Loader2 className="h-3 w-3 animate-spin" />
        {t("toolRow.status.running")}
      </span>
    );
  }
  if (status === "error") {
    return (
      <span
        className="shrink-0 text-xs text-status-error underline decoration-status-error/60 decoration-dashed underline-offset-4"
        data-testid="row-status"
      >
        {t("toolRow.status.error")}
      </span>
    );
  }
  if (status === "terminated") {
    return (
      <span className="shrink-0 text-xs text-text-tertiary" data-testid="row-status">
        {t("toolRow.status.terminated")}
      </span>
    );
  }
  if (status === "background") {
    return (
      <span className="shrink-0 text-xs text-status-warning" data-testid="row-status">
        {t("toolRow.status.background")}
      </span>
    );
  }
  return durationMs !== undefined ? (
    <span className="shrink-0 text-xs tabular-nums text-text-tertiary" data-testid="row-status">
      {formatDuration(durationMs)}
    </span>
  ) : null;
}

export const ToolRow = memo(function ToolRow({
  summary,
  blockId,
  detail,
  diffStats,
}: {
  summary: ToolRowSummary;
  blockId: string;
  /** 点开后画的东西：原来的整张工具卡 */
  detail: ReactNode;
  /** 编辑 / 写入的行数变化（有就算出来显示 +N −N） */
  diffStats?: { additions: number; deletions: number };
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const Icon = ICONS[summary.icon];
  // 文件类：点这一行 = 在右侧「文件」面板里打开（联动面板）；行尾的箭头才是展开详情。其它行：点 = 展开
  const opensInPanel = Boolean(summary.path);
  const toggle = () => setOpen((v) => !v);
  const chevron = (
    <ChevronRight
      className={cx(
        "h-3 w-3 shrink-0 text-text-tertiary transition-transform transition-opacity group-hover/row:opacity-100",
        open ? "rotate-90 opacity-100" : "opacity-0",
      )}
    />
  );
  return (
    <div
      data-block-id={blockId}
      data-testid={`tool-row-${blockId}`}
      data-status={summary.status}
      data-kind={summary.kind}
      data-opens-in-panel={opensInPanel ? "true" : undefined}
      className="group/row rounded-md transition-colors hover:bg-bg-tertiary"
    >
      <div className="flex items-center">
      <button
        type="button"
        aria-expanded={opensInPanel ? undefined : open}
        title={opensInPanel ? t("toolRow.openInPanel") : undefined}
        onClick={opensInPanel ? () => void openFileInPanel(summary.path!) : toggle}
        className="flex min-h-[26px] min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[13px] leading-none"
      >
        {/* 动词固定宽度，目标和它对齐 */}
        <span className="w-[3.25rem] shrink-0 text-text-tertiary">{t(`toolRow.verb.${summary.kind}`)}</span>
        <Icon className={cx("h-3.5 w-3.5 shrink-0", ICON_TONE[summary.icon])} />
        <span className="min-w-0 flex-1 truncate text-text-secondary" title={summary.target}>
          {summary.target}
        </span>
        {diffStats && (diffStats.additions > 0 || diffStats.deletions > 0) && (
          <span className="shrink-0 font-mono text-xs tabular-nums">
            {diffStats.additions > 0 && <span className="text-status-success">+{diffStats.additions}</span>}
            {diffStats.additions > 0 && diffStats.deletions > 0 && " "}
            {diffStats.deletions > 0 && <span className="text-status-error">−{diffStats.deletions}</span>}
          </span>
        )}
        <StatusTail status={summary.status} durationMs={summary.durationMs} />
        {opensInPanel ? <span className="w-3 shrink-0" /> : chevron}
      </button>
      {opensInPanel && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={t("toolRow.expand")}
          onClick={toggle}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md"
        >
          {chevron}
        </button>
      )}
      </div>
      {open && (
        <div className="tool-row-detail pb-1 pl-2 pr-1">
          {/* 命令类：先一行「$ 命令」（用户参照图的样子），下面是输出；卡里那个折叠的 Input 段用 CSS 藏掉 */}
          {summary.command && (
            <pre className="mx-1 mb-1 overflow-x-auto whitespace-pre-wrap rounded-lg bg-surface-code px-3 py-2 font-mono text-xs leading-relaxed text-text-secondary">
              <span className="select-none text-text-tertiary">$ </span>
              {summary.command}
            </pre>
          )}
          {detail}
        </div>
      )}
    </div>
  );
});

/** 「过程」里的思考：一行「思考 · 开头几个字」，点开看全文 */
export const ThinkingRow = memo(function ThinkingRow({
  thinking,
  blockId,
  detail,
}: {
  thinking: string;
  blockId: string;
  detail: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  const preview = thinking.replace(/\s+/g, " ").trim().slice(0, 80);
  return (
    <div data-block-id={blockId} data-testid={`thinking-row-${blockId}`}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group/row flex min-h-[26px] w-full items-center gap-2 rounded-md px-2 text-left text-[13px] leading-none transition-colors hover:bg-bg-tertiary"
      >
        <span className="w-[3.25rem] shrink-0 text-text-tertiary">{t("toolRow.verb.think")}</span>
        <span className="min-w-0 flex-1 truncate text-text-tertiary">{preview}</span>
        <ChevronRight
          className={cx("h-3 w-3 shrink-0 text-text-tertiary opacity-0 transition-transform transition-opacity group-hover/row:opacity-100", open && "rotate-90 opacity-100")}
        />
      </button>
      {open && <div className="tool-row-detail pb-1 pl-2 pr-1">{detail}</div>}
    </div>
  );
});
