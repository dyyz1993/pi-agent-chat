import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AfterProviderResponseEvent,
  ContextEvent,
  ExtensionAPI,
  ExtensionFactory,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  TurnEndEvent,
  TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createCompatApi, type CompatExtensionContext, type CompatApi } from "../_compat/index.ts";
import { DEFAULT_CONFIG, type CompactionManagerConfig, type CompactionStrategy } from "./config.ts";
import {
  buildToolResultLookup,
  extractFoldSummary,
  findFoldableEntries,
  formatFoldSummaryForLlm,
} from "./context-fold.ts";
import { microcompactMessages, cachedMicrocompact, stripThinkingBlocks } from "./microcompact.ts";
import { buildMemorySummary, readMemoryFiles } from "./session-memory.ts";
import { shouldWarn, shouldForceCompact } from "./reactive.ts";
import { prepareHalfCompaction } from "./half-compaction.ts";
import { prepareSegmentCompaction } from "./segment-compaction.ts";
import { applySlidingWindow } from "./sliding-window.ts";
import { budgetToolResults } from "./tool-result-budget.ts";
import { snipCompact } from "./snip-compact.ts";
import { buildRecoveryMessages } from "./post-compact-recovery.ts";
import { foldDuplicateLines } from "./line-fold.ts";

/**
 * 上游化迁移说明（相对 fork 的差异见本目录 MIGRATION.md）：
 *  - 入口：fork 包 import → 上游包根入口；pi.on/appendEntry/sendMessage/
 *    registerCommand → createCompatApi 之后的 api.*（fork 事件名经兼容层映射）。
 *  - contextFold 的 turn_end：fork 用 pi.appendEntry + pi.deleteEntries（fork 私有
 *    API，上游没有 deleteEntries）——上游 1.6.1 的 turn_end 是 boundary 事件，
 *    改为返回 SessionBoundaryDraft[]（custom 条目 + replacement:null 的
 *    context_edit 条目，语义与 fork 的 deletion 条目一致：把目标条目从模型
 *    上下文里隐藏）；"已折叠"跳过集合相应从 deletion.targetIds 改为
 *    context_edit(replacement===null).targetId。
 *  - 其余钩子（context ×5、session_before_compact ×2、session_compact、
 *    after_provider_response、agent_start、session_start、turn_end 用量告警）
 *    上游同名同语义，逻辑未动。
 */

function loadConfig(): CompactionManagerConfig {
  const configPath = join(process.cwd(), ".pi", "compaction.json");
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf-8"));
      return {
        toolResultBudget: { ...DEFAULT_CONFIG.toolResultBudget, ...raw.toolResultBudget },
        snipCompact: { ...DEFAULT_CONFIG.snipCompact, ...raw.snipCompact },
        lineFold: { ...DEFAULT_CONFIG.lineFold, ...raw.lineFold },
        microcompact: { ...DEFAULT_CONFIG.microcompact, ...raw.microcompact },
        sessionMemory: { ...DEFAULT_CONFIG.sessionMemory, ...raw.sessionMemory },
        reactive: { ...DEFAULT_CONFIG.reactive, ...raw.reactive },
        contextFold: { ...DEFAULT_CONFIG.contextFold, ...raw.contextFold },
        strategy: (raw.strategy as CompactionStrategy) ?? DEFAULT_CONFIG.strategy,
        halfCompaction: { ...DEFAULT_CONFIG.halfCompaction, ...raw.halfCompaction },
        segmentCompaction: { ...DEFAULT_CONFIG.segmentCompaction, ...raw.segmentCompaction },
        slidingWindow: { ...DEFAULT_CONFIG.slidingWindow, ...raw.slidingWindow },
        postCompactRecovery: { ...DEFAULT_CONFIG.postCompactRecovery, ...raw.postCompactRecovery },
      };
    } catch (err) {
      console.debug(
        "[multi-compaction] config load failed:",
        err instanceof Error ? err.message : err,
      );
      return DEFAULT_CONFIG;
    }
  }
  return DEFAULT_CONFIG;
}

export default function (pi: ExtensionAPI) {
  const api = createCompatApi(pi, undefined, "_multi-compaction");
  const config = loadConfig();
  setupMultiCompaction(api, config);
}

/**
 * Create a multi-compaction extension factory with a custom config override.
 * Used by tests to inject test-specific parameters (e.g., low maxAgeMs for
 * fast fold triggering, or disabled modules).
 *
 * Merges the override with DEFAULT_CONFIG so unspecified fields keep defaults.
 */
export function createMultiCompaction(
  configOverride: Partial<CompactionManagerConfig>,
): ExtensionFactory {
  const config: CompactionManagerConfig = {
    ...DEFAULT_CONFIG,
    ...configOverride,
    contextFold: { ...DEFAULT_CONFIG.contextFold, ...configOverride.contextFold },
    microcompact: { ...DEFAULT_CONFIG.microcompact, ...configOverride.microcompact },
    toolResultBudget: { ...DEFAULT_CONFIG.toolResultBudget, ...configOverride.toolResultBudget },
    snipCompact: { ...DEFAULT_CONFIG.snipCompact, ...configOverride.snipCompact },
    lineFold: { ...DEFAULT_CONFIG.lineFold, ...configOverride.lineFold },
    sessionMemory: { ...DEFAULT_CONFIG.sessionMemory, ...configOverride.sessionMemory },
    reactive: { ...DEFAULT_CONFIG.reactive, ...configOverride.reactive },
    halfCompaction: { ...DEFAULT_CONFIG.halfCompaction, ...configOverride.halfCompaction },
    segmentCompaction: { ...DEFAULT_CONFIG.segmentCompaction, ...configOverride.segmentCompaction },
    slidingWindow: { ...DEFAULT_CONFIG.slidingWindow, ...configOverride.slidingWindow },
    postCompactRecovery: {
      ...DEFAULT_CONFIG.postCompactRecovery,
      ...configOverride.postCompactRecovery,
    },
  };
  return (pi: ExtensionAPI) => {
    const api = createCompatApi(pi, undefined, "_multi-compaction");
    setupMultiCompaction(api, config);
  };
}

/**
 * Core setup function shared by default export and createMultiCompaction.
 */
function setupMultiCompaction(pi: CompatApi, config: CompactionManagerConfig) {
  const compactMetrics = {
    foldCount: 0,
    memoryCompactCount: 0,
    forceCompactCount: 0,
    rateLimitHits: 0,
    serverErrors: 0,
    strategyCompactCount: 0,
    slidingWindowTruncations: 0,
    toolResultBudgetPersisted: 0,
    snipCompactCount: 0,
    recoveryCount: 0,
  };

  // Timestamps for interval-gated context handlers.
  // Prevents mid-conversation modifications that would bust the prompt cache prefix.
  let lastToolResultBudgetAt = 0;
  let lastSnipCompactAt = 0;
  let lastMicrocompactAt = 0;
  let lastContextFoldAt = 0;

  // === L0: Tool result budget — persist oversized tool results to disk ===
  if (config.toolResultBudget.enabled) {
    pi.on("context", (event: ContextEvent, _ctx) => {
      const now = Date.now();
      if (now - lastToolResultBudgetAt < config.toolResultBudget.minIntervalMs) return;
      const result = budgetToolResults(event.messages, config.toolResultBudget);
      if (result) {
        lastToolResultBudgetAt = now;
        compactMetrics.toolResultBudgetPersisted++;
        return result;
      }
    });
  }

  // === L1: Snip compact — trim middle of long conversations ===
  if (config.snipCompact.enabled) {
    pi.on("context", (event: ContextEvent, _ctx) => {
      const now = Date.now();
      if (now - lastSnipCompactAt < config.snipCompact.minIntervalMs) return;
      const result = snipCompact(event.messages, config.snipCompact);
      if (result) {
        lastSnipCompactAt = now;
        compactMetrics.snipCompactCount++;
        return result;
      }
    });
  }

  // === L1.5: Line fold — fold consecutive identical lines in tool results ===
  if (config.lineFold.enabled) {
    pi.on("context", (event: ContextEvent, _ctx) => {
      return foldDuplicateLines(event.messages, config.lineFold);
    });
  }

  // === Sliding window: intercept context hook (no LLM, no CompactionEntry) ===
  if (config.strategy === "sliding-window" || config.slidingWindow.enabled) {
    pi.on("context", (event: ContextEvent, _ctx) => {
      const result = applySlidingWindow(event.messages, config.slidingWindow);
      if (result) {
        compactMetrics.slidingWindowTruncations++;
        return result;
      }
    });
  }

  // === L2: Microcompact — clear old tool results (time-based + cached) and strip thinking ===
  if (config.microcompact.enabled) {
    pi.on("context", (event: ContextEvent, _ctx) => {
      let messages = event.messages;
      let compacted = false;

      const now = Date.now();
      if (now - lastMicrocompactAt >= config.microcompact.minIntervalMs) {
        // Time-based path
        const microResult = microcompactMessages(
          messages,
          config.microcompact.clearableTools,
          config.microcompact.keepRecentCount,
        );
        if (microResult) {
          messages = microResult.messages;
          compacted = true;
        }

        // Cached path: keep only N most recent tool results with full content
        const cachedResult = cachedMicrocompact(
          messages,
          config.microcompact.clearableTools,
          config.microcompact.maxCachedResults,
        );
        if (cachedResult) {
          messages = cachedResult.messages;
          compacted = true;
        }

        if (compacted) lastMicrocompactAt = now;
      }

      // Strip thinking blocks always runs (doesn't affect cached prefix)
      const thinkResult = stripThinkingBlocks(messages);
      return thinkResult ?? (compacted ? { messages } : undefined);
    });
  } else {
    pi.on("context", (event: ContextEvent, _ctx) => {
      return stripThinkingBlocks(event.messages);
    });
  }

  // === Context fold: fold old assistant messages ===
  // 上游 1.6.1 的 turn_end 是 boundary 事件：折叠动作（custom 条目 + 隐藏目标
  // 条目的 context_edit）通过返回 entries 交给核心提交，等价于 fork 的
  // appendEntry + deleteEntries。
  if (config.contextFold.enabled) {
    pi.on("turn_end", (event: TurnEndEvent, ctx: CompatExtensionContext) => {
      // Cooldown: don't fold more than once per minIntervalMs to prevent
      // fold storms that can re-trigger the agent loop.
      const now = Date.now();
      if (now - lastContextFoldAt < config.contextFold.minIntervalMs) return;

      const entries = ctx.sessionManager.getBranch();

      // Track already-hidden entries to skip them（fork 读 deletion.targetIds；
      // 上游的等价物是 replacement 为 null 的 context_edit 条目）
      const deletedIds = new Set<string>();
      for (const entry of entries) {
        if (entry.type === "context_edit" && entry.replacement === null) {
          deletedIds.add(entry.targetId);
        }
      }

      const foldable = findFoldableEntries(
        entries,
        deletedIds,
        config.contextFold.maxAgeMs,
        config.contextFold.keepRecentCount,
      );

      if (foldable.length === 0) return;

      // Build tool result lookup for annotating fold summaries with success/failure
      const toolResultLookup = buildToolResultLookup(entries);

      // Batch all folds into a single custom entry instead of one per message
      const foldSummaries: { id: string; summary: string }[] = [];
      const foldIds: string[] = [];
      for (const entry of foldable) {
        const msg = entry.message as AssistantMessage;
        const summary = extractFoldSummary(
          msg,
          config.contextFold.maxSummaryLength,
          toolResultLookup,
        );
        foldSummaries.push({ id: entry.id, summary });
        foldIds.push(entry.id);
      }

      // Persist fold metadata (custom entry, not sent to LLM) and hide the
      // original messages from LLM context via context_edit(replacement: null)
      // ——由核心在 boundary 提交（fork 是 appendEntry + deleteEntries 直接落盘）。
      const foldEntries: TurnEndEventResult["entries"] = [
        ...event.entries,
        {
          type: "custom",
          customType: "compaction_fold",
          data: {
            count: foldSummaries.length,
            folds: foldSummaries,
            timestamp: foldable[0]!.message.timestamp,
          },
        },
        ...foldIds.map((id) => ({
          type: "context_edit" as const,
          targetId: id,
          replacement: null,
        })),
      ];

      // Inject a summary into LLM context so the model knows what was folded.
      // Without this, folded messages vanish completely, causing the agent to
      // lose awareness of prior work (especially failures) and re-enter loops.
      //
      // CRITICAL: Must use deliverAs: "nextTurn" to avoid re-triggering the
      // agent loop. Using sendMessage without options during turn_end causes
      // the message to go into the steering queue, which makes runLoop
      // continue and re-call the LLM — creating a text-only reply loop.
      // "nextTurn" delays injection until the next user prompt.
      const foldSummaryText = formatFoldSummaryForLlm(foldSummaries);
      pi.sendMessage(
        {
          customType: "compaction_fold",
          content: foldSummaryText,
          display: false,
          details: { count: foldSummaries.length },
        },
        { deliverAs: "nextTurn" },
      );

      compactMetrics.foldCount += foldable.length;
      lastContextFoldAt = now;
      ctx.ui.notify(`Context fold: folded ${foldable.length} old message(s)`, "info");
      return { entries: foldEntries };
    });
  }

  // === Half / Segment compaction: intercept session_before_compact ===
  if (config.strategy === "half" || config.strategy === "segment") {
    pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, _ctx) => {
      const { preparation, signal } = event;
      if (signal.aborted) return;

      let result:
        | ReturnType<typeof prepareHalfCompaction>
        | ReturnType<typeof prepareSegmentCompaction> = null;

      if (config.strategy === "half") {
        result = prepareHalfCompaction(preparation, config.halfCompaction);
      } else if (config.strategy === "segment") {
        result = prepareSegmentCompaction(preparation, config.segmentCompaction);
      }

      if (!result) return; // fall through to default full compaction

      compactMetrics.strategyCompactCount++;
      pi.appendEntry("compaction_strategy", {
        strategy: config.strategy,
        tokensBefore: result.tokensBefore,
        total: compactMetrics.strategyCompactCount,
        timestamp: Date.now(),
      });

      return { compaction: result };
    });
  }

  // === Session memory: override compaction with memory files ===
  if (config.sessionMemory.enabled) {
    pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx) => {
      const { preparation, signal } = event;

      const memoryFiles = await readMemoryFiles(ctx.cwd, config.sessionMemory.memoryDir);
      if (memoryFiles.size === 0 || signal.aborted) return;

      const result = buildMemorySummary(
        memoryFiles,
        preparation,
        config.sessionMemory.minContentLength,
      );
      if (!result) return;

      compactMetrics.memoryCompactCount++;
      ctx.ui.notify(
        `Session Memory Compact: using ${memoryFiles.size} memory files instead of LLM summary`,
        "info",
      );
      pi.appendEntry("compaction_session_memory", {
        memoryFiles: memoryFiles.size,
        totalMemory: compactMetrics.memoryCompactCount,
        timestamp: Date.now(),
      });

      return { compaction: result };
    });
  }

  // === Post-compaction recovery: re-attach recently read/edited files ===
  if (config.postCompactRecovery.enabled) {
    pi.on("session_compact", async (_event: SessionCompactEvent, ctx) => {
      const entries = ctx.sessionManager.getBranch();
      // Find the latest compaction entry to get file details
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.type !== "compaction") continue;
        const details = entry.details as
          | { readFiles?: string[]; modifiedFiles?: string[] }
          | undefined;
        if (!details) break;

        const fileOps = {
          read: new Set(details.readFiles ?? []),
          edited: new Set(details.modifiedFiles ?? []),
        };

        const recoveryMessages = buildRecoveryMessages(
          fileOps,
          ctx.cwd,
          config.postCompactRecovery,
        );
        if (recoveryMessages.length === 0) break;

        compactMetrics.recoveryCount++;
        ctx.ui.notify(
          `Post-compact recovery: restored ${recoveryMessages.length} file(s) into context`,
          "info",
        );
        pi.appendEntry("compaction_recovery", {
          filesRestored: recoveryMessages.length,
          total: compactMetrics.recoveryCount,
          timestamp: Date.now(),
        });

        // Inject recovery messages into LLM context via sendMessage
        for (const msg of recoveryMessages) {
          if (msg.role !== "user" || typeof msg.content !== "string") continue;
          pi.sendMessage(
            {
              customType: "compaction_recovery",
              content: msg.content,
              display: false,
            },
            { deliverAs: "nextTurn" },
          );
        }

        break;
      }
    });
  }

  // === Reactive: context usage warnings and /compact-force ===
  if (config.reactive.enabled) {
    let warnedThisTurn = false;

    pi.on("after_provider_response", (event: AfterProviderResponseEvent, ctx) => {
      if (event.status === 429) {
        compactMetrics.rateLimitHits++;
        ctx.ui.notify("Rate limited — API is throttling requests", "warning");
        pi.appendEntry("compaction_rate_limit", {
          total: compactMetrics.rateLimitHits,
          timestamp: Date.now(),
        });
      } else if (event.status >= 500) {
        compactMetrics.serverErrors++;
        ctx.ui.notify(`API server error (${event.status}) — will retry automatically`, "warning");
        pi.appendEntry("compaction_server_error", {
          status: event.status,
          total: compactMetrics.serverErrors,
          timestamp: Date.now(),
        });
      }
    });

    pi.on("turn_end", (_event: TurnEndEvent, ctx: CompatExtensionContext) => {
      const usage = ctx.getContextUsage();
      if (!usage || usage.tokens === null) return;

      const { tokens, contextWindow, percent } = usage;

      if (
        shouldForceCompact(tokens, contextWindow, config.reactive.forceCompactPercent) &&
        !warnedThisTurn
      ) {
        ctx.ui.notify(
          `Context critical: ${percent!.toFixed(0)}% (${tokens!.toLocaleString()} / ${contextWindow.toLocaleString()} tokens). Consider /compact-force.`,
          "warning",
        );
        warnedThisTurn = true;
        return;
      }

      if (shouldWarn(tokens, contextWindow, config.reactive.warnPercent) && !warnedThisTurn) {
        ctx.ui.notify(
          `Context high: ${percent!.toFixed(0)}% (${tokens!.toLocaleString()} / ${contextWindow.toLocaleString()} tokens)`,
          "info",
        );
        warnedThisTurn = true;
      }
    });

    pi.on("agent_start", () => {
      warnedThisTurn = false;
    });

    pi.on("session_start", () => {
      warnedThisTurn = false;
    });

    pi.registerCommand("compact-force", {
      description: "Force compaction immediately with optional custom instructions",
      handler: async (args, ctx) => {
        const instructions = args.trim() || undefined;
        ctx.compact({
          customInstructions: instructions,
          onComplete: (result) => {
            compactMetrics.forceCompactCount++;
            try {
              ctx.ui.notify(
                `Compaction done: ${result.tokensBefore.toLocaleString()} tokens compressed`,
                "info",
              );
              pi.appendEntry("compaction_force", {
                tokensBefore: result.tokensBefore,
                total: compactMetrics.forceCompactCount,
                timestamp: Date.now(),
              });
            } catch {
              // ctx/pi may be stale after compact (session replacement)
            }
          },
          onError: (error) => {
            try {
              ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
              pi.appendEntry("compaction_failed", {
                error: error.message,
                total: compactMetrics.forceCompactCount,
                timestamp: Date.now(),
              });
            } catch {
              // ctx/pi may be stale after compact (session replacement)
            }
          },
        });
      },
    });
  }
}
