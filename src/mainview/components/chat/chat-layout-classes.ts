/** 消息行：原型 .amsg 是 max-width 860 + 居中（第 4 期 K4）；窄屏自动撑满 */
export const CHAT_LIST_ITEM_CLASS = "mx-auto w-full max-w-[860px] py-px pl-1 pr-1.5";

export const CHAT_CARD_SHELL_CLASS = "relative w-full py-px";

export const CHAT_CARD_INTERACTIVE_SHELL_CLASS =
  "group/msgcard relative w-full py-px transition-colors overflow-hidden";

export const CHAT_CARD_HEADER_BASE_CLASS =
  "relative z-20 flex items-center gap-2 px-3 h-5 select-none border-l-[3px]";

export const CHAT_COMPACT_BLOCK_CLASS = "my-0";

export const CHAT_COMPACT_ROW_BUTTON_BASE_CLASS =
  "w-full px-3 py-0.5 min-h-6 flex items-center gap-1.5 text-xs rounded-md cursor-pointer select-none";

/**
 * 工具卡外框（第 4 期 K3d 照原型 v7 的 .trow）：圆角 8、描边、浮起底色；颜色由 CardContainer 按状态给
 * （原来是无圆角的分隔线式，底色 / 边框色写死在这里）。
 */
export const CARD_CONTAINER_BASE = "rounded-lg border overflow-hidden transition-colors";
