import { memo, useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { ArrowDownToLine, X, Eye, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Highlight, themes } from "prism-react-renderer";
import { createLogger } from "../../../../shared/lib/logger";
import type { ContentBlock, UIInteractionBlock } from "../../../types";
import { useSessionStore } from "../../../stores/use-session-store";
import { useBashStore } from "../../../stores/use-bash-store";
import { tryFormatAsYaml } from "../../../../shared/lib/json-to-yaml";
import { apiClient } from "../../../lib/api-client";
import { useThemeStore, isDarkGroup } from "../../../stores/use-theme-store";
import { AnsiText } from "../primitives/AnsiText";
import { ToolCardHeader } from "../primitives/ToolCardHeader";
import { LogViewer } from "../../bash-panel/BashPanel";
import { UIInteractionAnchor } from "./UICardRenderer";
import { useAutoCollapse } from "../../../hooks/use-auto-collapse";

type Block = Extract<ContentBlock, { type: "toolExecution" }>;
const EMPTY_PROCS: never[] = [];

const logger = createLogger("bash");

// Parse the tool block's args (which can be either a plain command string or
// a JSON object containing a `command` field) into the canonical command text
// we use to match against bash processes in useBashStore.
function normalizeBashCommandForMatch(args: string | undefined): string {
  if (!args) return "";
  try {
    const parsed = JSON.parse(args) as unknown;
    if (parsed && typeof parsed === "object" && parsed !== null) {
      const command = (parsed as Record<string, unknown>).command;
      if (typeof command === "string") return command.trim();
    }
  } catch {
    // Plain command strings are expected for live bash cards.
  }
  return args.trim();
}

interface BashDetails {
  background?: {
    pid: number;
    command: string;
    startedAt: number;
    durationMs: number;
    output?: string;
    detached: boolean;
  };
  terminated?: {
    pid?: number;
    command: string;
    startedAt: number;
    endedAt: number;
    durationMs: number;
    output?: string;
  };
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h${remM}m` : `${h}h`;
}

/** Max characters to pass to prism for highlighting (prevents perf issues) */
const HIGHLIGHT_MAX_LEN = 50_000;

function detectOutputLanguage(text: string): {
  language: string | null;
  formatted: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { language: null, formatted: text };

  // JSON detection + formatting
  const firstChar = trimmed[0];
  if (firstChar === "{" || firstChar === "[") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return { language: "json", formatted: JSON.stringify(parsed, null, 2) };
    } catch (e) {
      logger.warn("Failed to detect output language as JSON", { error: String(e) });
    }
  }

  // YAML detection — heuristic: check if multiple lines match key: value
  const lines = trimmed.split("\n").filter((l) => l.trim());
  const yamlLines = lines.filter((l) => /^\s*[\w-.]+\s*:/.test(l));
  if (yamlLines.length >= 2 && yamlLines.length >= lines.length * 0.3) {
    return { language: "yaml", formatted: text };
  }

  return { language: null, formatted: text };
}

function OutputHighlighter({ content, isRunning }: { content: string; isRunning: boolean }) {
  const resolvedTheme = useThemeStore((s) => s.resolvedTheme);
  const prismTheme = isDarkGroup(resolvedTheme) ? themes.nightOwl : themes.nightOwlLight;

  // During streaming: use fast AnsiText (no prism overhead)
  if (isRunning || content.length > HIGHLIGHT_MAX_LEN) {
    return <AnsiText content={content} className="text-xs leading-relaxed" />;
  }

  // After completion: try to detect and highlight structured data
  const { language, formatted } = detectOutputLanguage(content);
  if (!language) {
    return <AnsiText content={content} className="text-xs leading-relaxed" />;
  }

  return (
    <Highlight theme={prismTheme} code={formatted.trimEnd()} language={language}>
      {({ tokens, getLineProps, getTokenProps }) => (
        <pre className="text-xs leading-relaxed font-mono p-0 m-0">
          {tokens.map((line, i) => (
            <div key={i} {...getLineProps({ line })} className="table-row">
              <span className="table-cell text-right pr-2 select-none text-text-tertiary w-6 text-xs">
                {i + 1}
              </span>
              <span className="table-cell whitespace-pre">
                {line.map((token, key) => (
                  <span key={key} {...getTokenProps({ token })} />
                ))}
              </span>
            </div>
          ))}
        </pre>
      )}
    </Highlight>
  );
}

export const BashExecutionCard = memo(function BashExecutionCard({
  block,
  blockId,
  uiBlock,
}: {
  block: Block;
  blockId?: string;
  uiBlock?: UIInteractionBlock;
}) {
  const sid = useSessionStore((s) => s.activeSessionId);
  const { t } = useTranslation("chat");
  const bashProcess = useBashStore((s) => {
    const procs = s.processesBySession[sid ?? ""] || EMPTY_PROCS;
    // Try exact toolCallId match first (most common path during live streaming)
    const exact = procs.find((p) => p.toolCallId === block.toolCallId);
    if (exact) return exact;
    // Fallback: semantic match by command. The bash channel's toolCallId may
    // differ from the LLM's tool_use.id (especially after a page refresh),
    // but the command text is the same. Without this, block.output falls
    // back to whatever the chat store has — which is empty if the bash
    // events arrived before the chat messages were loaded.
    const target = normalizeBashCommandForMatch(block.args);
    if (!target) return undefined;
    // Prefer a running process; fall back to any process with the same command.
    const running = procs.find(
      (p) => p.command?.trim() === target && (p.status === "running" || p.status === "background"),
    );
    return running ?? procs.find((p) => p.command?.trim() === target);
  });
  const blockIsRunning = block.status === "running";
  const blockIsError = block.status === "error";
  const [elapsed, setElapsed] = useState(0);
  const [showLogViewer, setShowLogViewer] = useState(false);
  const [outputOpen, setOutputOpen] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const startedAt = useRef(block.startedAt ?? Date.now());
  const outputScrollRef = useRef<HTMLDivElement>(null);

  const bashDetails = block.details as BashDetails | undefined;
  const timeout = block.timeout;
  const storeStatus = bashProcess?.status;
  const isBackground = !!bashDetails?.background || storeStatus === "background";
  const isTerminated = !!bashDetails?.terminated || storeStatus === "terminated";
  const isRunning = blockIsRunning && !isBackground && !isTerminated;
  const isError = blockIsError;

  // -- collapse logic --
  // collapsed=true: hide input/output, show title bar only
  // User can collapse even while running (shows loading dot)
  // Auto-collapse when running finishes + setting enabled
  const [collapsed, setCollapsed] = useAutoCollapse(isRunning);

  useEffect(() => {
    if (isBackground) {
      setOutputOpen(false);
    }
  }, [isBackground]);

  useEffect(() => {
    const hasOutput = Boolean(block.output || bashProcess?.output);
    if (!isRunning && !isBackground && hasOutput) {
      setOutputOpen(true);
    }
  }, [block.output, bashProcess?.output, isBackground, isRunning]);

  useEffect(() => {
    if (!isRunning) return;
    if (block.startedAt) startedAt.current = block.startedAt;
    setElapsed(Date.now() - startedAt.current);
    const id = setInterval(() => setElapsed(Date.now() - startedAt.current), 1000);
    return () => clearInterval(id);
  }, [isRunning, block.startedAt]);

  const showBackground = elapsed > 5000 && isRunning;

  const handleScroll = useCallback(() => {
    const el = outputScrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setAutoScroll(atBottom);
  }, []);

  // Auto-scroll when new output arrives (only if user hasn't scrolled up)
  useEffect(() => {
    if (!autoScroll || !isRunning) return;
    const el = outputScrollRef.current;
    if (el) {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    }
  }, [block.output, bashProcess?.output, autoScroll, isRunning]);

  async function sendAction(action: "kill" | "background") {
    const sid = useSessionStore.getState().activeSessionId;
    if (!sid) return;
    try {
      await apiClient.call("bash.command", { sessionId: sid, action, toolCallId: block.toolCallId });
    } catch (err) {
      logger.warn("bash action failed", {
        sessionId: sid,
        action,
        toolCallId: block.toolCallId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let borderBg: string;

  if (isBackground) {
    borderBg = "border-status-warning/40 bg-status-warning/5";
  } else if (isTerminated) {
    borderBg = "border-status-error/40 bg-status-error/5";
  } else if (isRunning) {
    borderBg = "border-status-info/40 bg-status-info/5";
  } else if (isError) {
    borderBg = "border-status-error/40 bg-status-error/5";
  } else {
    borderBg = "border-border-primary bg-bg-elevated";
  }

  return (
    <div
      data-block-id={blockId}
      className={`rounded-lg overflow-hidden border transition-colors ${borderBg}`}
    >
      <ToolCardHeader
        toolName="bash"
        status={
          isBackground
            ? "background"
            : isTerminated
              ? "terminated"
              : isRunning
                ? "running"
                : isError
                  ? "error"
                  : "done"
        }
        description={(() => {
          let summary = block.description;
          if (!summary && block.args) {
            try {
              const raw: unknown = JSON.parse(block.args);
              const parsed =
                typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
              if (parsed) {
                if (typeof parsed.description === "string") {
                  summary = parsed.description;
                } else if (typeof parsed.command === "string") {
                  summary = parsed.command.slice(0, 120);
                }
              }
            } catch (e) {
              logger.warn("Failed to parse bash args for summary", { error: String(e) });
            }
            summary ??= block.args.split("\n")[0]?.trim().slice(0, 120);
          }
          // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
          return summary || block.toolName;
        })()}
        collapsed={collapsed}
        onClick={() => setCollapsed(!collapsed)}
        time={
          isRunning ? (
            <span className="shrink-0 flex items-center gap-1 text-xs text-text-tertiary/50 tabular-nums">
              {formatDuration(elapsed)}
              {timeout != null &&
                timeout > 0 &&
                timeout <= 86400 &&
                (() => {
                  const remainingMs = timeout * 1000 - elapsed;
                  const remaining = Math.max(0, remainingMs);
                  const pct = (elapsed / (timeout * 1000)) * 100;
                  return (
                    <span className={pct > 80 ? "text-status-error" : "text-status-warning"}>
                      / {formatDuration(remaining)}
                    </span>
                  );
                })()}
            </span>
          ) : undefined
        }
        badge={
          isBackground ? (
            <>
              <span className="text-status-warning text-xs">{t("bash.backgroundRunning")}</span>
              {bashDetails?.background && (
                <span className="text-xs text-text-tertiary shrink-0">
                  PID: {bashDetails.background.pid}
                </span>
              )}
              {(bashDetails?.background ?? (storeStatus === "background" && bashProcess)) && (
                <span className="text-xs text-text-tertiary/50 tabular-nums shrink-0">
                  {formatDuration(
                    bashDetails?.background?.durationMs ??
                      Date.now() - (bashProcess?.startedAt ?? Date.now()),
                  )}
                  {timeout != null && timeout > 0 && timeout <= 86400 && (
                    <span className="text-text-secondary"> / {formatDuration(timeout * 1000)}</span>
                  )}
                </span>
              )}
            </>
          ) : isTerminated ? (
            <>
              <span className="text-status-error text-xs">{t("common:cancelled")}</span>
              {(bashDetails?.terminated ?? (storeStatus === "terminated" && bashProcess)) && (
                <span className="text-xs text-text-tertiary/50 tabular-nums shrink-0">
                  {formatDuration(
                    bashDetails?.terminated?.durationMs ??
                      (bashProcess?.endedAt ?? Date.now()) - (bashProcess?.startedAt ?? Date.now()),
                  )}
                  {timeout != null && timeout > 0 && timeout <= 86400 && (
                    <span className="text-text-secondary"> / {formatDuration(timeout * 1000)}</span>
                  )}
                </span>
              )}
            </>
          ) : !isRunning && !isError && timeout != null && timeout > 0 && timeout <= 86400 ? (
            (() => {
              const durationMs =
                bashProcess?.endedAt && bashProcess?.startedAt
                  ? bashProcess.endedAt - bashProcess.startedAt
                  : 0;
              return (
                <span className="text-xs text-text-tertiary/50 tabular-nums shrink-0">
                  {formatDuration(durationMs)}
                  <span className="text-text-secondary"> / {formatDuration(timeout * 1000)}</span>
                </span>
              );
            })()
          ) : undefined
        }
      />

      {collapsed ? null : (
        <>
          {/* data-bash-input：工具一行式点开后，命令已经画成「$ 命令」一行了，这一段在 .tool-row-detail 里藏掉 */}
          <details className="group" data-bash-input="">
            <summary className="px-3 py-1 text-xs text-text-tertiary cursor-pointer hover:text-text-secondary select-none flex items-center gap-1.5 border-t border-border-secondary/30">
              <svg
                className="w-3 h-3 transition-transform group-open:rotate-90 shrink-0"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <path d="M4.5 3l3 3-3 3" />
              </svg>
              <span>{t("input")}</span>
            </summary>
            <div className="px-3 pb-2">
              {block.args ? (
                <pre className="text-xs text-status-warning/70 overflow-x-auto whitespace-pre-wrap font-mono max-h-40 overflow-y-auto leading-relaxed">
                  {tryFormatAsYaml(block.args)}
                </pre>
              ) : null}
            </div>
          </details>

          {/* data-bash-output：工具一行式点开后，这一段的「Output」折叠头藏掉，输出直接画成一块代码面 */}
          <details
            data-bash-output=""
            open={uiBlock?.status === "pending" ? true : outputOpen}
            onToggle={(e) => setOutputOpen(e.currentTarget.open)}
            className="group"
          >
            <summary className="px-3 py-1 text-xs text-text-tertiary cursor-pointer hover:text-text-secondary select-none flex items-center gap-1.5 border-t border-border-secondary/30">
              <svg
                className="w-3 h-3 transition-transform group-open:rotate-90 shrink-0"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <path d="M4.5 3l3 3-3 3" />
              </svg>
              <span>{t("output")}</span>
              {isRunning && (
                <span className="ml-auto text-status-info/70 animate-pulse text-xs">
                  {t("streaming")}
                </span>
              )}
            </summary>
            <div className="px-3 pb-2 relative">
              {uiBlock && uiBlock.status === "pending" ? (
                <UIInteractionAnchor block={uiBlock} />
              ) : (
                (() => {
                  // Fall back to the live bash process output when the chat
                  // store hasn't picked it up yet (e.g., after a page refresh
                  // before reconcileChatToolFromBashEvent has run).
                  const liveOutput =
                    !block.output && bashProcess?.output ? bashProcess.output : block.output;
                  return liveOutput ? (
                    <div
                      ref={outputScrollRef}
                      onScroll={handleScroll}
                      className="overflow-y-auto max-h-36"
                    >
                      <OutputHighlighter content={liveOutput} isRunning={isRunning} />
                    </div>
                  ) : isRunning ? (
                    <div className="text-xs text-text-tertiary italic py-1">{t("waiting")}</div>
                  ) : null;
                })()
              )}
              {isRunning && !autoScroll && (
                <button
                  onClick={() => {
                    setAutoScroll(true);
                    const el = outputScrollRef.current;
                    if (el) el.scrollTop = el.scrollHeight;
                  }}
                  className="absolute bottom-1 right-3 flex items-center gap-1 px-1.5 py-0.5 rounded text-xs bg-surface-hover/80 text-text-secondary hover:bg-surface-hover transition-colors shadow-sm"
                  title={t("scroll.scrollToBottom")}
                >
                  <ChevronDown className="w-3 h-3" />
                </button>
              )}
            </div>
          </details>

          {isRunning && (
            <div className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border-secondary/30">
              {showBackground && (
                <button
                  onClick={() => sendAction("background")}
                  className="flex-1 flex items-center justify-center gap-1 px-2 py-1 rounded border border-status-warning/40 text-xs text-status-warning hover:bg-status-warning/10 dark:hover:bg-status-warning/15 transition-colors"
                  title={t("bash.moveToBackground")}
                >
                  <ArrowDownToLine className="w-3 h-3" />
                  <span>{t("bash.background")}</span>
                </button>
              )}
              {!showBackground && <div className="flex-1" />}
              <button
                onClick={() => sendAction("kill")}
                className="flex items-center justify-center gap-1 px-2 py-1 rounded border border-status-error/30 text-xs text-status-error hover:bg-status-error/10 dark:hover:bg-status-error/10 transition-colors"
                title={t("bash.cancelExecution")}
              >
                <X className="w-3 h-3" />
                <span>{t("common:cancel")}</span>
              </button>
            </div>
          )}
        </>
      )}

      {isBackground && (
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-t border-border-secondary/30">
          <div className="flex-1" />
          <button
            onClick={() => setShowLogViewer(true)}
            className="flex items-center justify-center gap-1 px-2 py-1 rounded border border-semantic-tool/40 text-xs text-semantic-tool hover:bg-semantic-tool/10 dark:hover:bg-semantic-tool/15 transition-colors"
            title={t("bash.viewOutput")}
          >
            <Eye className="w-3 h-3" />
            <span>{t("bash.viewOutput")}</span>
          </button>
        </div>
      )}

      {showLogViewer &&
        bashProcess?.logPath &&
        createPortal(
          <LogViewer
            logPath={bashProcess.logPath}
            toolCallId={block.toolCallId}
            onClose={() => setShowLogViewer(false)}
          />,
          document.body,
        )}
    </div>
  );
});
