import { memo } from "react";
import { TextContentCard } from "./TextContentCard";
import { ThinkingCard } from "./ThinkingCard";
import { LspDiagnosticsCard } from "./LspDiagnosticsCard";
import { CompactionSummaryCard } from "./CompactionSummaryCard";
import { ToolExecutionCard } from "./ToolExecutionCard";
import { MEMORY_CUSTOM_TYPES, MemoryCard } from "./MemoryCard";
import { BashBackgroundProcessCard } from "./BashBackgroundProcessCard";
import { isBashBackgroundProcessType } from "./bash-background-process";
import { RunResumeCard } from "./RunResumeCard";
import { isRunResumeType } from "./run-resume";
import { SnapshotBadge } from "./snapshot/SnapshotBadge";
import { SubagentExecutionCard } from "./tool-renderers/SubagentRenderer";
import { UIInteractionCard } from "./tool-renderers/UICardRenderer";
import { getToolRenderer } from "./tool-renderers";
import type { ToolRendererProps } from "./tool-renderers";
import { MEMORY_HIDDEN_IN_CHAT, isLspCustomType, isLspVisibleInChat } from "./lsp-constants";
import { useSettingsStore } from "../../stores/use-settings-store";
import { ToolRow, ThinkingRow } from "./turns/ToolRow";
import { summarizeToolBlock } from "../../lib/tool-row";
import type { ContentBlock, UIInteractionBlock } from "../../types";

/** 渲染器自己的卡（renderExecution）；抽出来是为了工具一行式能把它塞进「点开后的详情」里 */
function CustomToolCard({ rendererProps }: { rendererProps: ToolRendererProps }) {
  const renderer = getToolRenderer(rendererProps.block.toolName);
  if (!shouldUseToolRenderer(renderer, rendererProps)) return null;
  const CustomCard = renderer.renderExecution;
  return <CustomCard {...rendererProps} />;
}

function shouldUseToolRenderer(
  renderer: ReturnType<typeof getToolRenderer>,
  props: ToolRendererProps,
): renderer is NonNullable<ReturnType<typeof getToolRenderer>> & {
  renderExecution: NonNullable<NonNullable<ReturnType<typeof getToolRenderer>>["renderExecution"]>;
} {
  return !!renderer?.renderExecution && (renderer.shouldRenderExecution?.(props) ?? true);
}

export interface ContentBlockRendererProps {
  block: ContentBlock;
  isStreaming?: boolean;
  msgId: string;
  blockIndex: number;
  isEntry?: boolean;
  uiBlockMap: Map<string, UIInteractionBlock>;
  mergedResultData?: unknown;
  /**
   * 一行式（第 4 期 K6，用户 2026-12-02 的方向）：「过程」里的工具调用和思考各压成一行，点开才看整张卡。
   * 文本 / 自定义卡 / 交互卡照旧。
   */
  compact?: boolean;
}

export const ContentBlockRenderer = memo(function ContentBlockRenderer({
  block,
  isStreaming,
  msgId,
  blockIndex,
  isEntry,
  uiBlockMap,
  mergedResultData,
  compact = false,
}: ContentBlockRendererProps) {
  const blockId = `${msgId}-${blockIndex}`;
  const showToolCalls = useSettingsStore((s) => s.showToolCalls);
  const showToolResults = useSettingsStore((s) => s.showToolResults);
  const showThinking = useSettingsStore((s) => s.showThinking);
  const toolCallId =
    block.type === "toolExecution"
      ? block.toolCallId
      : block.type === "toolCall"
        ? block.id
        : block.type === "toolResult"
          ? block.toolCallId
          : undefined;
  const uiBlock = toolCallId ? uiBlockMap.get(toolCallId) : undefined;

  switch (block.type) {
    case "text":
      return <TextContentCard text={block.text} isStreaming={isStreaming} blockId={blockId} />;
    case "thinking":
      if (!showThinking) return null;
      if (compact) {
        return (
          <ThinkingRow
            thinking={block.thinking}
            blockId={blockId}
            detail={<ThinkingCard thinking={block.thinking} isStreaming={!!isStreaming} blockId={blockId} />}
          />
        );
      }
      return (
        <ThinkingCard thinking={block.thinking} isStreaming={!!isStreaming} blockId={blockId} />
      );
    case "toolCall":
      if (!showToolCalls) return null;
      {
        const execBlock: Extract<ContentBlock, { type: "toolExecution" }> = {
          type: "toolExecution",
          toolCallId: block.id,
          toolName: block.name,
          args: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
          status: "running",
        };
        const renderer = getToolRenderer(execBlock.toolName);
        const rendererProps = { block: execBlock, blockId, uiBlock };
        const card = shouldUseToolRenderer(renderer, rendererProps) ? (
          <CustomToolCard rendererProps={rendererProps} />
        ) : (
          <ToolExecutionCard block={execBlock} blockId={blockId} uiBlock={uiBlock} />
        );
        return compact ? <ToolRow summary={summarizeToolBlock(execBlock)!} blockId={blockId} detail={card} /> : card;
      }
    case "toolResult":
      if (!showToolResults) return null;
      {
        const execBlock: Extract<ContentBlock, { type: "toolExecution" }> = {
          type: "toolExecution",
          toolCallId: block.toolCallId,
          toolName: block.toolName,
          args: typeof block.args === "string" ? block.args : JSON.stringify(block.args ?? {}),
          status: block.isError ? "error" : "done",
          output: block.content,
          details: block.details,
        };
        const normalizedToolName = execBlock.toolName.toLowerCase();
        if (normalizedToolName === "subagent" || normalizedToolName === "subagent_resume") {
          return <SubagentExecutionCard block={execBlock} blockId={blockId} />;
        }
        const renderer = getToolRenderer(execBlock.toolName);
        const rendererProps = { block: execBlock, blockId, uiBlock };
        const card = shouldUseToolRenderer(renderer, rendererProps) ? (
          <CustomToolCard rendererProps={rendererProps} />
        ) : (
          <ToolExecutionCard block={execBlock} blockId={blockId} uiBlock={uiBlock} />
        );
        return compact ? <ToolRow summary={summarizeToolBlock(execBlock)!} blockId={blockId} detail={card} /> : card;
      }
    case "toolExecution":
      if (!showToolCalls) return null;
      {
        const normalizedToolName = block.toolName.toLowerCase();
        if (normalizedToolName === "subagent" || normalizedToolName === "subagent_resume") {
          return <SubagentExecutionCard block={block} blockId={blockId} />;
        }
        const renderer = getToolRenderer(block.toolName);
        const rendererProps = { block, blockId, uiBlock };
        const card = shouldUseToolRenderer(renderer, rendererProps) ? (
          <CustomToolCard rendererProps={rendererProps} />
        ) : (
          <ToolExecutionCard block={block} blockId={blockId} uiBlock={uiBlock} />
        );
        return compact ? <ToolRow summary={summarizeToolBlock(block)!} blockId={blockId} detail={card} /> : card;
      }
    case "custom":
      if (isLspCustomType(block.customType)) {
        if (!isLspVisibleInChat(block.customType)) {
          return null;
        }
        return <LspDiagnosticsCard data={block.data} />;
      }
      if (MEMORY_HIDDEN_IN_CHAT.has(block.customType)) {
        return null;
      }
      if (block.customType === "step_snapshot") {
        return <SnapshotBadge data={block.data} blockId={blockId} />;
      }
      if (isBashBackgroundProcessType(block.customType)) {
        return <BashBackgroundProcessCard compact data={block.data} />;
      }
      if (isRunResumeType(block.customType)) {
        return <RunResumeCard data={block.data} />;
      }
      if (!MEMORY_CUSTOM_TYPES.has(block.customType)) {
        return null;
      }
      return (
        <MemoryCard
          customType={block.customType}
          data={block.data}
          blockId={blockId}
          isEntry={isEntry}
          mergedResultData={mergedResultData}
        />
      );
    case "compactionSummary":
      return (
        <CompactionSummaryCard
          summary={block.summary}
          blockId={blockId}
          tokensBefore={block.tokensBefore}
          status={block.status}
          reason={block.reason}
          startedAt={block.startedAt}
        />
      );
    case "imageBlock":
      return (
        <div data-block-id={blockId} className="my-1 px-3">
          <img
            src={block.url}
            alt={block.alt ?? ""}
            className="max-w-full max-h-[400px] rounded-lg border border-border-secondary/50"
            loading="lazy"
          />
        </div>
      );
    case "uiInteraction":
      return <UIInteractionCard block={block} />;
  }
});
