import type { ComponentType, ReactNode } from "react";

export interface PanelHeaderProps {
  icon: ComponentType<{ className?: string }>;
  iconCls?: string;
  title: ReactNode;
  trailing?: ReactNode;
  className?: string;
}

/**
 * 面板里的一行标题栏（原型 v7 的 .pane-h：46px、bg-secondary、底边线、13px；第 4 期 K5）。
 * 工作区页签条上已经有面板名，这一行只放面板自己的动作（刷新 / 全部通过…），标题是 13px 的正文色。
 */
export function PanelHeader({ icon: Icon, iconCls, title, trailing, className }: PanelHeaderProps) {
  return (
    <div
      className={`flex min-h-[46px] shrink-0 items-center gap-2 border-b border-border-primary bg-bg-secondary px-3 text-[13px] ${className ?? ""}`}
    >
      <Icon className={`h-3.5 w-3.5 shrink-0 ${iconCls ?? "text-text-tertiary"}`} />
      <span className="min-w-0 truncate font-medium text-text-primary">{title}</span>
      {trailing && <div className="ml-auto flex items-center gap-1">{trailing}</div>}
    </div>
  );
}
