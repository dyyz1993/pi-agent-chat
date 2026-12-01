import { memo } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronDown, ChevronRight, Loader2, RotateCcw } from "lucide-react";
import type { TurnStatus } from "../../../lib/turn-grouping";
import { formatTime } from "../message-card-helpers";

interface TurnHeaderProps {
  status: TurnStatus;
  /** 「过程」里折着的步数（0 = 没有过程可展开） */
  stepCount: number;
  toolCount: number;
  processExpanded: boolean;
  onToggleProcess: () => void;
  /** 轮结束的时间 / 用的模型（画在右边；最终一条助手卡在轮容器模式下不画自己的头） */
  timestamp?: number;
  model?: string;
}

const STATUS_CLASS: Record<TurnStatus["kind"], string> = {
  done: "",
  running: "text-status-info border-status-info/55",
  waiting: "text-status-warning border-status-warning/55 bg-status-warning/10",
  interrupted: "text-status-error border-status-error/55",
  error: "text-status-error border-status-error/55",
};

/**
 * 一轮的助手容器头部（一问一答，第 2 期）：π 头像（一轮一个）+ 状态标签（运行中 / 待审批 / 待选择 /
 * 已中断 · 可继续 / 出错 · 可继续）+ 「过程 · N 步 · 工具 ×M」开关 + 右边时间 / 模型。
 * 没有状态、也没有过程时只有头像和时间。
 */
export const TurnHeader = memo(function TurnHeader({
  status,
  stepCount,
  toolCount,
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
    <div
      data-testid="turn-header"
      className="flex min-h-8 items-center gap-2 px-1 text-[11px] text-text-tertiary"
    >
      <span
        data-testid="turn-avatar"
        aria-hidden="true"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-border-primary bg-bg-elevated text-sm font-semibold text-accent"
      >
        π
      </span>
      {statusLabel && (
        <span
          data-testid={`turn-status-${status.kind}`}
          className={`inline-flex h-6 items-center gap-1 rounded-full border border-border-primary bg-bg-secondary px-2 font-medium whitespace-nowrap ${STATUS_CLASS[status.kind]}`}
        >
          {status.kind === "running" ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : status.kind === "interrupted" ? (
            <RotateCcw className="h-3 w-3" />
          ) : (
            <AlertTriangle className="h-3 w-3" />
          )}
          {statusLabel}
        </span>
      )}
      {hasProcess && (
        <button
          type="button"
          data-testid="turn-process-toggle"
          aria-expanded={processExpanded}
          onClick={onToggleProcess}
          className="inline-flex h-6 min-w-0 items-center gap-1 rounded-full px-2 hover:bg-bg-tertiary hover:text-text-primary"
        >
          {processExpanded ? (
            <ChevronDown className="h-3 w-3 shrink-0" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0" />
          )}
          <span className="truncate">
            {t("turn.process", { steps: stepCount })}
            {toolCount > 0 ? t("turn.processTools", { tools: toolCount }) : ""}
            {!processExpanded ? ` · ${t("turn.processHint")}` : ""}
          </span>
        </button>
      )}
      <span className="flex-1" />
      <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-text-tertiary dark:text-text-secondary">
        {model && <span className="max-w-[160px] truncate">{model}</span>}
        {timestamp !== undefined && <span>{formatTime(timestamp)}</span>}
      </span>
    </div>
  );
});
