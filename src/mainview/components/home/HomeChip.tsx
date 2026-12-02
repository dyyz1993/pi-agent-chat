/**
 * 首页输入框下面的参数胶囊（机器 · 空间 · 智能体 · 档位 · 模型 · 更多）。
 *
 * 带 `options` 的胶囊点开是一个锚定在胶囊上的选项列表（AnchoredPopover，项目的 popover 规矩）；
 * 不带的只是一颗显示用的胶囊（可以 onClick）。
 * 桌面 28px 高，手机上撑到 44px 触控目标（视觉密度和触控目标是两回事，见 docs/ui/button-density.md）。
 */
import { useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { AnchoredPopover } from "../primitives/AnchoredPopover";
import { cx } from "../../lib/classes";
import type { HomeChipOption } from "../../stores/use-home-store";

// 原型 v7 的 .ctx：输入框卡片里的参数胶囊（34px 高、次要边框、次要底色）
export const HOME_CHIP_CLASS = cx(
  "inline-flex items-center gap-1.5 min-h-[34px] max-sm:min-h-11 pl-2 pr-2.5 rounded-full border border-border-secondary",
  "bg-bg-secondary text-[13px] tracking-[.01em] text-text-secondary whitespace-nowrap select-none",
  "hover:border-accent hover:text-text-primary transition-colors",
  "disabled:opacity-60 disabled:cursor-default disabled:hover:border-border-primary disabled:hover:text-text-secondary",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  "cursor-pointer",
);

export const HOME_CHIP_OPTION_CLASS = cx(
  "w-full flex items-start gap-2 px-2.5 py-2 text-left rounded-md hover:bg-surface-hover",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
  "min-h-[44px]",
);

interface HomeChipProps {
  icon?: ReactNode;
  /** 胶囊上显示的字 */
  label: string;
  /** 悬停说明（完整含义） */
  title?: string;
  /** 给了就是可点开选的胶囊 */
  options?: HomeChipOption[];
  /** 当前选中的值（列表里打勾） */
  value?: string | null;
  onSelect?: (value: string) => void;
  onClick?: () => void;
  disabled?: boolean;
  testId?: string;
  /** 选项列表的标题（可省） */
  menuTitle?: string;
}

export function HomeChip({
  icon,
  label,
  title,
  options,
  value,
  onSelect,
  onClick,
  disabled,
  testId,
  menuTitle,
}: HomeChipProps) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);

  if (!options) {
    // 纯展示的胶囊（比如「本机」）：不是按钮，不抢焦点，只有悬停说明
    if (!onClick) {
      return (
        <span
          className={cx(
            HOME_CHIP_CLASS,
            "cursor-default hover:border-border-primary hover:text-text-secondary",
          )}
          title={title}
          data-testid={testId}
        >
          {icon}
          <span className="truncate">{label}</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        className={HOME_CHIP_CLASS}
        title={title}
        onClick={onClick}
        disabled={disabled}
        data-testid={testId}
      >
        {icon}
        <span className="truncate">{label}</span>
      </button>
    );
  }

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={cx(HOME_CHIP_CLASS, open && "border-border-focus text-text-primary")}
        title={title}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
      >
        {icon}
        <span className="truncate">{label}</span>
        <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
      </button>
      <AnchoredPopover
        anchorRef={anchorRef}
        open={open}
        onClose={() => setOpen(false)}
        minWidth={220}
        maxWidth={320}
        maxHeight={360}
        placement="bottom"
        align="start"
        data-testid={testId ? `${testId}-menu` : undefined}
      >
        <div role="listbox" className="p-1">
          {menuTitle && (
            <div className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-text-tertiary">
              {menuTitle}
            </div>
          )}
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={selected}
                className={HOME_CHIP_OPTION_CLASS}
                onClick={() => {
                  setOpen(false);
                  onSelect?.(option.value);
                }}
              >
                <span className="mt-0.5 w-3.5 shrink-0 text-accent">
                  {selected && <Check className="h-3.5 w-3.5" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs text-text-primary">{option.label}</span>
                  {option.description && (
                    <span className="block truncate text-[11px] text-text-tertiary">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </AnchoredPopover>
    </>
  );
}
