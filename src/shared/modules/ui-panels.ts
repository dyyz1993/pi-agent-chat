/**
 * 插件 UI 面板（会话优先第 4 期 PR-H）：扩展经 `_compat` 的 `registerUiPanel` 声明的沙箱面板。
 * 前端用这两个 RPC 拿清单、替面板里的脚本调扩展方法；扩展主动推的事件走 `ui-panels.event`。
 * 传输是 fd 3 桥上的保留 channel `__panels`（bridge-channels.ts），不是某个插件的能力、不进能力表。
 */

export interface UiPanelDescriptor {
  /** app 侧完整 id：`plugin:<extension>:<id>`（工作区页签 id 就是它） */
  id: string;
  extension: string;
  /** 扩展内自己的 id */
  panelId: string;
  title: string;
  /** lucide 图标名（可选） */
  icon?: string;
  /** 面板 HTML；app 注入运行时后放进 `sandbox="allow-scripts"` 的 iframe */
  html: string;
}

export type UiPanelCallResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

export interface UiPanelsMethods {
  /** 这个会话的 agent 加载的扩展声明了哪些面板（agent 没起 / 没有面板 → 空数组） */
  "ui-panels.list": {
    params: { sessionId: string };
    result: { panels: UiPanelDescriptor[] };
  };
  /** 面板里的脚本要调扩展方法：前端经这里转成 `__panels` 的 channel 调用 */
  "ui-panels.call": {
    params: {
      sessionId: string;
      /** 完整 id `plugin:<extension>:<id>` */
      panelId: string;
      method: string;
      params?: Record<string, unknown>;
      /** 缺省 5 秒，最长 30 秒 */
      timeoutMs?: number;
    };
    result: UiPanelCallResult;
  };
}

export interface UiPanelsEvents {
  /** 扩展 `panel.emit(data)` → 这里（按会话过滤广播） */
  "ui-panels.event": { sessionId: string; panelId: string; data: unknown };
}
