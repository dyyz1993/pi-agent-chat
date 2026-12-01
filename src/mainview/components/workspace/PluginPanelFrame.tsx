/**
 * 插件 UI 面板的承载（第 4 期 PR-H）：一个 `sandbox="allow-scripts"` 的 iframe（不给 allow-same-origin：
 * 面板拿不到页面的 DOM / localStorage / token）+ 父窗口这头的 postMessage 桥。
 *
 * 协议见 lib/plugin-panel-runtime.ts。父窗口只认 event.source 是这个 iframe 的消息；
 * 面板的调用一律转到 `ui-panels.call`（服务端只放行该面板所属扩展注册过的方法）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Loader2 } from "lucide-react";
import { useUiPanelsStore, onUiPanelEvent } from "../../stores/use-ui-panels-store";
import { parsePluginPanelId } from "../../stores/use-workspace-tabs-store";
import {
  injectPanelRuntime,
  markInbound,
  parsePanelOutbound,
  readPanelTheme,
  type PanelContext,
} from "../../lib/plugin-panel-runtime";
import type { UiPanelDescriptor } from "../../../shared/modules/ui-panels";

const EMPTY_PANELS: UiPanelDescriptor[] = [];

export function PluginPanelFrame({
  sessionId,
  panelId,
}: {
  sessionId: string | null;
  panelId: string;
}) {
  const { t } = useTranslation("sidebar");
  const panels = useUiPanelsStore((s) => (sessionId ? s.panelsBySession[sessionId] : undefined)) ?? EMPTY_PANELS;
  const panel = panels.find((p) => p.id === panelId);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [armed, setArmed] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);

  // 清单还没到（比如刷新后直接落在这个页签上）：去要一次
  useEffect(() => {
    if (sessionId && !panel) void useUiPanelsStore.getState().load(sessionId);
  }, [sessionId, panel]);

  // 先挂监听再给 iframe 喂 srcdoc：iframe 一起来就会发 ready，监听晚了就错过
  useLayoutEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const msg = parsePanelOutbound(event.data);
      if (!msg) return;
      if (msg.type === "ready") {
        const parsed = parsePluginPanelId(panelId as `plugin:${string}:${string}`);
        const context: PanelContext = {
          panelId,
          extension: parsed.extension,
          title: panel?.title ?? parsed.panelId,
          sessionId,
          theme: readPanelTheme(document),
        };
        frame.contentWindow?.postMessage(markInbound({ type: "init", context }), "*");
        return;
      }
      if (msg.type === "call") {
        if (!sessionId) {
          frame.contentWindow?.postMessage(
            markInbound({ type: "result", id: msg.id, ok: false, error: "no active session" }),
            "*",
          );
          return;
        }
        void useUiPanelsStore
          .getState()
          .call(sessionId, panelId, msg.method, msg.params)
          .then((result) => {
            frame.contentWindow?.postMessage(
              markInbound(
                result.ok
                  ? { type: "result", id: msg.id, ok: true, result: result.result }
                  : { type: "result", id: msg.id, ok: false, error: result.error },
              ),
              "*",
            );
          })
          .catch((err: unknown) => {
            frame.contentWindow?.postMessage(
              markInbound({ type: "result", id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
              "*",
            );
          });
        return;
      }
      // call-cancel：运行时不发，忽略
    };
    window.addEventListener("message", onMessage);
    setArmed(true);
    return () => window.removeEventListener("message", onMessage);
  }, [sessionId, panelId, panel?.title]);

  // 扩展推给这个面板的事件 → 转进 iframe
  useEffect(() => {
    if (!sessionId) return;
    return onUiPanelEvent((payload) => {
      if (payload.sessionId !== sessionId || payload.panelId !== panelId) return;
      iframeRef.current?.contentWindow?.postMessage(markInbound({ type: "event", data: payload.data }), "*");
    });
  }, [sessionId, panelId]);

  const handleError = useCallback((event: SyntheticEvent<HTMLIFrameElement>) => {
    setCallError(String((event.nativeEvent as ErrorEvent).message ?? "panel failed to load"));
  }, []);

  if (!panel) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-[13px] text-text-tertiary" data-testid="plugin-panel-loading">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("workspace.pluginPanelLoading")}</span>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full bg-bg-primary" data-testid="plugin-panel-host" data-panel-id={panelId}>
      {callError && (
        <div className="absolute inset-x-0 top-0 z-10 flex items-start gap-2 border-b border-status-error/30 bg-status-error/10 px-3 py-2 text-xs text-status-error">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 break-words">{callError}</span>
        </div>
      )}
      {armed && (
        <iframe
          ref={iframeRef}
          title={panel.title}
          data-testid="plugin-panel-frame"
          data-panel-id={panelId}
          sandbox="allow-scripts allow-forms"
          srcDoc={injectPanelRuntime(panel.html)}
          onError={handleError}
          className="h-full w-full border-0 bg-bg-primary"
        />
      )}
    </div>
  );
}
