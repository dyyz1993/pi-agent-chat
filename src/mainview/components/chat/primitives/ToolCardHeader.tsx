import { memo, type ReactNode } from "react";
import { getToolIcon } from "../tool-icon-map";
import { useToolDuration } from "./useToolDuration";

export type ToolCardStatus = "running" | "done" | "error" | "background" | "terminated";

interface ToolCardHeaderProps {
  toolName: string;
  status: ToolCardStatus;
  description: ReactNode;
  collapsed?: boolean;
  time?: ReactNode;
  startedAt?: number;
  endedAt?: number;
  badge?: ReactNode;
  action?: ReactNode;
  onClick?: () => void;
  mono?: boolean;
  rtl?: boolean;
  className?: string;
}

function getStatusIconColor(status: ToolCardStatus, baseColor: string): string {
  switch (status) {
    case "running":
      return "text-status-info";
    case "error":
    case "terminated":
      return "text-status-error";
    case "background":
      return "text-status-warning";
    case "done":
      return baseColor;
    default:
      return baseColor;
  }
}

export const ToolCardHeader = memo(function ToolCardHeader({
  toolName,
  status,
  description,
  collapsed,
  time: timeProp,
  startedAt,
  endedAt,
  badge,
  action,
  onClick,
  mono: _mono,
  rtl: useRtl,
  className = "",
}: ToolCardHeaderProps) {
  const isRunning = status === "running";
  const { icon: Icon, color: baseColor } = getToolIcon(toolName);
  const iconColor = getStatusIconColor(status, `${baseColor}/70`);

  const autoDuration = useToolDuration(startedAt, endedAt, status);
  const displayTime = timeProp ?? (autoDuration ? <TimeLabel text={autoDuration} /> : undefined);

  return (
    // data-tool-card-header：工具一行式（ToolRow）点开后画整张卡时，用它把卡头藏掉——行已经是头了
    <div
      data-tool-card-header=""
      className={`flex min-h-8 items-center gap-2 px-2.5 py-1.5 text-xs transition-colors select-none overflow-hidden ${onClick ? "cursor-pointer hover:bg-bg-tertiary" : ""} ${className}`}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      aria-expanded={onClick ? !collapsed : undefined}
    >
      {collapsed && isRunning && (
        <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-status-info animate-pulse" />
      )}

      <Icon className={`w-3.5 h-3.5 shrink-0 ${iconColor}`} />

      <span
        className="flex-1 min-w-0 truncate text-text-secondary"
        title={typeof description === "string" ? description : undefined}
      >
        {useRtl ? (
          <span className="block rtl" style={{ direction: "rtl", textAlign: "left" }}>
            <span style={{ direction: "ltr", display: "inline" }}>{description}</span>
          </span>
        ) : (
          description
        )}
      </span>

      {badge && (
        <span
          className={`h-5 min-w-0 items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
            action ? "flex shrink max-w-[52%] sm:max-w-[60%]" : "flex shrink-0"
          }`}
        >
          {badge}
        </span>
      )}

      {displayTime}

      {action && <span className="shrink-0 flex items-center">{action}</span>}

      {isRunning && !displayTime && !badge && (
        <span className="shrink-0 text-xs text-status-info animate-pulse">...</span>
      )}
    </div>
  );
});

function TimeLabel({ text }: { text: string }) {
  return <span className="shrink-0 text-xs text-text-tertiary tabular-nums">{text}</span>;
}
