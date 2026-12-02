import { memo } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, ChevronRight, Loader2, RotateCcw } from "lucide-react";
import type { TurnStatus } from "../../../lib/turn-grouping";
import { formatTime } from "../message-card-helpers";
import { cx } from "../../../lib/classes";
import type { ToolKindCounts } from "../../../lib/tool-row";

interface TurnHeaderProps {
  status: TurnStatus;
  /** 「过程」里折着的步数（0 = 没有过程可展开） */
  stepCount: number;
  toolCount: number;
  /** 按类别的工具计数：开关上写「已读 N · 已执行 N · 已改 N」（第 4 期 K6） */
  kinds?: ToolKindCounts;
  processExpanded: boolean;
  onToggleProcess: () => void;
  /** 轮结束的时间 / 用的模型（画在右边；最终一条助手卡在轮容器模式下不画自己的头） */
  timestamp?: number;
  model?: string;
}

/** 原型 .achip 的状态变体：运行中 = info，等待 = warning（带 12% 底色），中断 / 出错 = error */
const STATUS_CLASS: Record<TurnStatus["kind"], string> = {
  done: "",
  running: "border-status-info/55 text-status-info",
  waiting: "border-status-warning/55 bg-status-warning/10 text-status-warning",
  interrupted: "border-status-error/55 text-status-error",
  error: "border-status-error/55 text-status-error",
};

function StatusIcon({ kind }: { kind: TurnStatus["kind"] }) {
  const cls = "h-[13px] w-[13px] shrink-0";
  if (kind === "running") return <Loader2 className={cx(cls, "animate-spin")} />;
  if (kind === "interrupted") return <RotateCcw className={cls} />;
  return <AlertCircle className={cls} />;
}

/**
 * 一轮的助手容器头部（一问一答，第 2 期；皮肤照原型 v7 的 .amsg / .ahead）：π 头像（一轮一个，紫色圆角方）
 * + 状态胶囊（运行中 / 待审批 / 待选择 / 已中断 · 可继续 / 出错 · 可继续）+ 「过程 · N 步 · 工具 ×M」开关
 * + 右边时间 / 模型。没有状态、也没有过程时只有头像和时间。
 */
const KIND_ORDER: Array<keyof ToolKindCounts> = ["read", "exec", "edit", "write", "search", "web", "ask"];
const KIND_KEY: Record<keyof ToolKindCounts, string> = {
  read: "turn.kindRead",
  exec: "turn.kindExec",
  edit: "turn.kindEdit",
  write: "turn.kindWrite",
  search: "turn.kindSearch",
  web: "turn.kindWeb",
  ask: "turn.kindAsk",
};

/** 「已读 2 · 已执行 3 · 已改 1」——只列非零的类别；没有分类信息就退回「工具 ×N」 */
export function formatKindCounts(
  kinds: ToolKindCounts | undefined,
  toolCount: number,
  t: (key: string, vars?: Record<string, unknown>) => string,
): string {
  if (!kinds) return toolCount > 0 ? t("turn.processTools", { tools: toolCount }) : "";
  const parts = KIND_ORDER.filter((kind) => kinds[kind] > 0).map((kind) => t(KIND_KEY[kind], { count: kinds[kind] }));
  return parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

export const TurnHeader = memo(function TurnHeader({
  status,
  stepCount,
  toolCount,
  kinds,
  processExpanded,
  onToggleProcess,
  timestamp,
  model,
}: TurnHeaderProps) {
  const { t } = useTranslation("chat");
  const hasProcess = stepCount > 0;

  const statusLabel =
    status.kind === "running"
      ? t("turn.status.running")
      : status.kind === "waiting"
        ? status.choice
          ? t("turn.status.waitingChoice")
          : t("turn.status.waitingApproval")
        : status.kind === "interrupted"
          ? t("turn.status.interrupted")
          : status.kind === "error"
            ? t("turn.status.error")
            : null;

  return (
    // 原型 .ahead：24px 高、12px 字、三级灰
    <div data-testid="turn-header" className="flex min-h-6 items-center gap-2 px-1 text-xs text-text-tertiary">
      {/* 原型 .av.ai：28px 圆角方、accent-strong 底、白 π */}
      <span
        data-testid="turn-avatar"
        aria-hidden="true"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-accent-strong text-xs font-semibold text-white"
      >
        π
      </span>
      {statusLabel && (
        // 原型 .achip：24px 高的 pill，状态只换颜色和图标
        <span
          data-testid={`turn-status-${status.kind}`}
          className={cx(
            "inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-border-primary bg-bg-secondary px-[9px] text-xs font-medium whitespace-nowrap text-text-secondary",
            STATUS_CLASS[status.kind],
          )}
        >
          <StatusIcon kind={status.kind} />
          {statusLabel}
        </span>
      )}
      {hasProcess && (
        // 原型 .proct：折着的「过程」开关，箭头展开时转 90°
        <button
          type="button"
          data-testid="turn-process-toggle"
          aria-expanded={processExpanded}
          onClick={onToggleProcess}
          className="inline-flex min-h-6 min-w-0 items-center gap-1 rounded-full px-2 text-xs text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
        >
          <ChevronRight className={cx("h-[13px] w-[13px] shrink-0 transition-transform", processExpanded && "rotate-90")} />
          <span className="truncate">
            {t("turn.process", { steps: stepCount })}
            {formatKindCounts(kinds, toolCount, t)}
            {!processExpanded ? ` · ${t("turn.processHint")}` : ""}
          </span>
        </button>
      )}
      <span className="flex-1" />
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-text-tertiary">
        {model && <span className="max-w-[160px] truncate">{model}</span>}
        {timestamp !== undefined && <span>{formatTime(timestamp)}</span>}
      </span>
    </div>
  );
});
