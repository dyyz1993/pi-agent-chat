/**
 * 设置页的排版原语（第 4 期 K7，照原型 v7 的 `.set-h / .set-sub / .set-h2 / .set-card / .tbl / .chip`）。
 * 一页 = 大标题 + 一句说明 + 若干小节；小节里是"一行一张卡"（标题 + 灰色小字 + 右侧控件），
 * 不再是以前那种带边框的卡片堆叠。原型的 CSS 搬成 Tailwind 工具类（和 K5 面板同一做法）。
 */
import type { ReactNode } from "react";
import { cx } from "../../lib/classes";

/** 原型 .set-h：18px 加粗页标题 */
export function SetTitle({ children }: { children: ReactNode }) {
  return <h3 className="m-0 text-lg font-semibold tracking-tight text-text-primary">{children}</h3>;
}

/** 原型 .set-sub：标题下的一句说明，13px 三级灰 */
export function SetSub({ children }: { children: ReactNode }) {
  return <p className="m-0 mb-3.5 text-[13px] leading-5 text-text-tertiary">{children}</p>;
}

/** 原型 .set-h2：13px 加粗小节标题 */
export function SetH2({ children }: { children: ReactNode }) {
  return (
    <h4 className="mb-2 mt-[18px] text-[13px] font-semibold tracking-wide text-text-primary">{children}</h4>
  );
}

/** 卡里"标题 + 灰色小字"的那一块（原型 .set-card .tt） */
export function SetText({
  title,
  desc,
  mono = false,
  pre = false,
  children,
}: {
  title: ReactNode;
  desc?: ReactNode;
  /** 标题用等宽字体（路径 / 命令） */
  mono?: boolean;
  /** 等宽 + 保留换行（配置片段） */
  pre?: boolean;
  children?: ReactNode;
}) {
  return (
    <span className="min-w-0 flex-1">
      <span
        className={cx(
          "block break-words text-[13px] text-text-primary",
          mono && "font-mono text-xs",
          pre && "whitespace-pre-wrap font-mono text-xs leading-4",
        )}
      >
        {title}
      </span>
      {desc ? <span className="mt-0.5 block text-xs leading-4 text-text-tertiary">{desc}</span> : null}
      {children}
    </span>
  );
}

/**
 * 原型 .set-card：一行设置。左边 SetText，右边控件（开关 / 下拉 / 按钮 / 胶囊）。
 * 传 `onClick` 整行就是一个按钮；配开关时用 `clickable` + 外层 label 自己包。
 */
export function SetCard({
  children,
  className,
  testId,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
  onClick?: () => void;
}) {
  if (onClick) {
    return (
      <button
        type="button"
        data-testid={testId}
        onClick={onClick}
        className={cx(CARD, "text-left transition-colors hover:bg-bg-tertiary", className)}
      >
        {children}
      </button>
    );
  }
  return (
    <div data-testid={testId} className={cx(CARD, className)}>
      {children}
    </div>
  );
}

const CARD =
  "mb-1.5 flex w-full items-center gap-3 rounded-xl border border-border-primary bg-bg-elevated px-3 py-2.5 text-[13px]";

/** 原型 .tbl：细线表格（表头三级灰 12px，行 13px） */
export function SetTable({
  head,
  rows,
  testId,
}: {
  head: string[];
  rows: ReactNode[][];
  testId?: string;
}) {
  return (
    <table className="w-full border-collapse text-[13px]" data-testid={testId}>
      <thead>
        <tr>
          {head.map((h) => (
            <th
              key={h}
              className="border-b border-border-primary px-2 py-1.5 text-left text-xs font-medium tracking-wide text-text-tertiary"
            >
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((cells, i) => (
          <tr key={i}>
            {cells.map((cell, j) => (
              <td key={j} className="border-b border-border-primary px-2 py-2 align-middle text-text-primary last:pr-0">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 原型 .chip：22px 高的小胶囊 */
export function SetChip({ children, tone }: { children: ReactNode; tone?: "ssh" }) {
  return (
    <span
      className={cx(
        "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border border-border-primary bg-bg-primary px-[7px] text-xs text-text-secondary",
        tone === "ssh" && "border-status-info/40 text-status-info",
      )}
    >
      {children}
    </span>
  );
}

/** 原型 .dot：8px 状态圆点 */
export function SetDot({ on }: { on: boolean }) {
  return (
    <span className={cx("inline-block h-2 w-2 shrink-0 rounded-full", on ? "bg-status-success" : "bg-text-tertiary")} />
  );
}

/** 原型 .sw：36×20 的开关（设置页统一用这个尺寸） */
export function SetSwitch({
  checked,
  onChange,
  disabled = false,
  label,
  testId,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  label: string;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange();
      }}
      className={cx(
        "relative h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border-focus disabled:cursor-not-allowed disabled:opacity-60",
        checked ? "bg-[var(--color-accent-strong)]" : "bg-border-secondary",
      )}
    >
      <span
        className={cx(
          "pointer-events-none absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white transition-transform",
          checked && "translate-x-4",
        )}
      />
    </button>
  );
}

/** 一排按钮（原型里跟在卡片后面的"添加 / 打开"那排） */
export function SetActions({ children }: { children: ReactNode }) {
  return <div className="mt-3 flex flex-wrap items-center gap-2">{children}</div>;
}

/** 一句话提示（错误 / 待建 / 灰字），不带框 */
export function SetNote({ children, tone = "muted" }: { children: ReactNode; tone?: "muted" | "error" | "warn" }) {
  return (
    <p
      className={cx(
        "m-0 text-xs leading-4",
        tone === "error" && "text-status-error",
        tone === "warn" && "text-status-warning",
        tone === "muted" && "text-text-tertiary",
      )}
    >
      {children}
    </p>
  );
}
