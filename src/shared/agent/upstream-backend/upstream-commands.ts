/**
 * 上游命令响应 → app（fork RpcClientAPI）响应形状的纯函数适配。
 *
 * 契约依据：test/fixtures/pi-contract/diff-fork-bare-vs-upstream-161.md
 * （对同一场景实测 fork 0.78.14 vs 上游 1.6.1 的响应差异）。这里只做
 * 声明式映射：缺什么字段就缺什么，不编造数据；结构性差异逐条注明。
 */

import type { ModelInfo } from "@dyyz1993/pi-coding-agent";

import type {
  AppTreeEntry,
  UpstreamEntriesResult,
  UpstreamSessionEntry,
  UpstreamTreeNode,
  UpstreamTreeResult,
} from "./upstream-types";

// ── get_tree：嵌套 {entry, children} → fork 平铺 entries + leafId ──

/**
 * 上游 get_tree 返回 `tree:[{entry, children}]`（数组，可多根）；
 * fork 返回平铺 `entries:[{id,parentId,type,label?}]`。深度优先展开，
 * label 取节点级（上游 get_tree 文档的 label 字段）或条目级。
 */
export function flattenUpstreamTree(tree: UpstreamTreeResult | UpstreamTreeNode[] | undefined): {
  entries: AppTreeEntry[];
  leafId: string | null;
} {
  const roots = Array.isArray(tree) ? tree : (tree?.tree ?? []);
  const entries: AppTreeEntry[] = [];
  const visit = (node: UpstreamTreeNode): void => {
    const entry = node.entry;
    if (entry && typeof entry.id === "string") {
      const label = typeof node.label === "string" ? node.label : entry.label;
      entries.push({
        id: entry.id,
        parentId: typeof entry.parentId === "string" ? entry.parentId : null,
        type: typeof entry.type === "string" ? entry.type : "message",
        ...(typeof label === "string" ? { label } : {}),
      });
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
  };
  for (const root of roots) visit(root);
  const leafId = Array.isArray(tree)
    ? null
    : typeof tree?.leafId === "string"
      ? (tree.leafId as string)
      : null;
  return { entries, leafId };
}

// ── get_state：上游没有 permissionMode，模型对象两边同构 ──

/**
 * fork 的 RpcSessionState 要求 permissionMode:string；上游没有该字段。
 * app 消费方（process-manager.getState / session-initial-state 的
 * applyPermissionProfileSnapshot）都把它当可选值处理（undefined 走壳默认
 * "normal"），所以这里**不编造默认值**，直接省略。
 * 上游有而 fork 没有的 sessionName 原样保留。
 */
export function mapUpstreamState(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!data || typeof data !== "object") return {};
  const { permissionMode: _omitted, ...rest } = data;
  return rest;
}

// ── get_available_models / set_model ──

/** fork 的 ModelInfo：{provider, id, contextWindow, reasoning}；上游模型对象是超集。 */
export function mapUpstreamModels(data: unknown): ModelInfo[] {
  const models = (data as { models?: unknown } | undefined)?.models;
  if (!Array.isArray(models)) return [];
  return models
    .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
    .map(
      (m): ModelInfo => ({
        provider: String(m.provider ?? ""),
        id: String(m.id ?? ""),
        contextWindow: Number(m.contextWindow ?? 0),
        reasoning: Boolean(m.reasoning),
      }),
    );
}

/** fork set_model 返回 {provider, id}；上游返回完整 Model 对象。 */
export function mapUpstreamSetModel(
  data: unknown,
  fallbackProvider: string,
  fallbackModelId: string,
): { provider: string; id: string } {
  const model = data as { provider?: unknown; id?: unknown } | undefined;
  return {
    provider:
      typeof model?.provider === "string" && model.provider ? model.provider : fallbackProvider,
    id: typeof model?.id === "string" && model.id ? model.id : fallbackModelId,
  };
}

// ── get_session_stats.data.contextUsage → getContextUsage ──

/**
 * 上游 contextUsage 只有 {tokens, contextWindow, percent}（可 null）；
 * fork 还有 breakdown/providerRequest。app 消费方（getContextUsageOperation、
 * TokenStatusBar）只读前三项，后两者缺省即为 undefined —— 不编造。
 */
export function mapUpstreamContextUsage(data: unknown): {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
} {
  const usage = (data as { contextUsage?: Record<string, unknown> } | undefined)?.contextUsage;
  if (!usage || typeof usage !== "object") return { tokens: null, contextWindow: 0, percent: null };
  return {
    tokens: typeof usage.tokens === "number" ? usage.tokens : null,
    contextWindow: Number(usage.contextWindow ?? 0),
    percent: typeof usage.percent === "number" ? usage.percent : null,
  };
}

// ── get_entries → 历史读取三件套 ──

/** branch = leafId 沿 parentId 走到根的路径（时间序还原）。 */
export function branchEntryIds(entries: UpstreamSessionEntry[], leafId: string | null): string[] {
  if (!leafId) return [];
  const parentById = new Map(entries.map((e) => [e.id, e.parentId]));
  const path: string[] = [];
  let cursor: string | null = leafId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    path.push(cursor);
    cursor = parentById.get(cursor) ?? null;
  }
  return path.reverse();
}

function entryTimestampMs(entry: UpstreamSessionEntry): number {
  const parsed = Date.parse(entry.timestamp);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * fork get_full_messages 的 messages：branch 上 type==="message" 的条目，
 * 形状为 {...message, entryId}。
 * 近似（对照 fork rpc-mode get_full_messages 注明）：
 *  - fork 不会写 role:"system" 的 message 条目，上游每轮首轮会写 prompt/tool
 *    声明系统消息 —— 这类条目对 app 不可渲染，这里排除（fork 不存在该形状）；
 *  - fork 的 segment_summary → branchSummary 注入上游没有，跳过；
 *  - fork 的 deletion 条目上游没有，跳过。
 */
export function selectBranchMessageEntries(
  entries: UpstreamSessionEntry[],
  leafId: string | null,
): UpstreamSessionEntry[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  return branchEntryIds(entries, leafId)
    .map((id) => byId.get(id))
    .filter((e): e is UpstreamSessionEntry => {
      if (!e || e.type !== "message") return false;
      return e.message?.role !== "system";
    });
}

export function mapFullMessagesFromEntries(
  entriesResult: UpstreamEntriesResult,
  tree: { entries: AppTreeEntry[]; leafId: string | null },
  options?: { limit?: number; afterEntryId?: string; beforeEntryId?: string },
): Record<string, unknown> {
  const entries = Array.isArray(entriesResult.entries) ? entriesResult.entries : [];
  // get_entries 自带 leafId；万一缺了就退回 get_tree 的 leafId。
  const leafId =
    typeof entriesResult.leafId === "string"
      ? entriesResult.leafId
      : typeof tree.leafId === "string"
        ? tree.leafId
        : null;
  const branch = selectBranchMessageEntries(entries, leafId);
  const messages = branch.map((entry) => ({ ...(entry.message ?? {}), entryId: entry.id }));
  const totalCount = messages.length;

  const paginate = (): { page: typeof messages; hasMore: boolean; nextCursor: string | null } => {
    if (options?.limit === undefined) return { page: messages, hasMore: false, nextCursor: null };
    if (options.beforeEntryId) {
      const endIndex = branch.findIndex((e) => e.id === options.beforeEntryId);
      if (endIndex === -1 || endIndex === 0) return { page: [], hasMore: false, nextCursor: null };
      const startIndex = Math.max(0, endIndex - options.limit);
      const page = messages.slice(startIndex, endIndex);
      const hasMore = startIndex > 0;
      return { page, hasMore, nextCursor: hasMore ? branch[startIndex].id : null };
    }
    const startIndex = options.afterEntryId
      ? Math.max(0, branch.findIndex((e) => e.id === options.afterEntryId) + 1)
      : 0;
    const page = messages.slice(startIndex, startIndex + options.limit);
    const hasMore = startIndex + options.limit < totalCount;
    return {
      page,
      hasMore,
      nextCursor: hasMore ? branch[startIndex + options.limit - 1].id : null,
    };
  };

  const { page, hasMore, nextCursor } = paginate();
  const customEntries = entries
    .filter((e) => e.type === "custom")
    .map((entry) => ({
      id: entry.id,
      customType: String(entry.customType ?? "unknown"),
      data: entry.data,
      timestamp: entryTimestampMs(entry),
    }));
  const compactionEntries = entries
    .filter((e) => e.type === "compaction")
    .map((entry) => ({
      id: entry.id,
      summary: String(entry.summary ?? ""),
      tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : undefined,
      timestamp: entryTimestampMs(entry),
    }));

  return {
    messages: page,
    hasMore,
    totalCount,
    nextCursor,
    tree,
    customEntries,
    compactionEntries,
  };
}

/** getMessageNavPage（app 形状：无 tree/customEntries）。 */
export function mapNavPageFromEntries(
  entriesResult: UpstreamEntriesResult,
  options?: { limit?: number; afterEntryId?: string; beforeEntryId?: string; fromStart?: boolean },
): Record<string, unknown> {
  const entries = Array.isArray(entriesResult.entries) ? entriesResult.entries : [];
  const leafId = typeof entriesResult.leafId === "string" ? entriesResult.leafId : null;
  const branch = selectBranchMessageEntries(entries, leafId);
  const messages = branch.map((entry) => ({ ...(entry.message ?? {}), entryId: entry.id }));
  const totalCount = messages.length;

  if (options?.limit === undefined) {
    return { messages, hasMore: false, totalCount, nextCursor: null };
  }
  if (options.beforeEntryId) {
    // 后向分页：返回 beforeEntryId 之前的 limit 条
    const endIndex = branch.findIndex((e) => e.id === options.beforeEntryId);
    if (endIndex === -1 || endIndex === 0) {
      return { messages: [], hasMore: false, totalCount, nextCursor: null };
    }
    const windowStart = Math.max(0, endIndex - options.limit);
    return {
      messages: messages.slice(windowStart, endIndex),
      hasMore: windowStart > 0,
      totalCount,
      nextCursor: windowStart > 0 ? branch[windowStart].id : null,
    };
  }
  if (options.fromStart) {
    // 头窗：前 limit 条（fork nav fromStart 语义）
    const page = messages.slice(0, options.limit);
    const hasMore = page.length < totalCount;
    return {
      messages: page,
      hasMore,
      totalCount,
      nextCursor: hasMore ? branch[page.length - 1].id : null,
    };
  }
  if (options.afterEntryId) {
    // 前向分页：afterEntryId 之后的 limit 条
    const startIndex = Math.max(0, branch.findIndex((e) => e.id === options.afterEntryId) + 1);
    const page = messages.slice(startIndex, startIndex + options.limit);
    const hasMore = startIndex + options.limit < totalCount;
    return {
      messages: page,
      hasMore,
      totalCount,
      nextCursor: hasMore ? branch[startIndex + options.limit - 1].id : null,
    };
  }
  // 尾窗（默认分页）：末尾 limit 条
  const startIndex = Math.max(0, totalCount - options.limit);
  return {
    messages: messages.slice(startIndex),
    hasMore: startIndex > 0,
    totalCount,
    nextCursor: startIndex > 0 ? branch[startIndex - 1].id : null,
  };
}

/** getFullMessagesAround（app 形状）：target 前后开窗；entryId 定位、无树导航语义。 */
export function mapAroundFromEntries(
  entriesResult: UpstreamEntriesResult,
  options: { targetEntryId: string; before?: number; after?: number },
): Record<string, unknown> {
  const entries = Array.isArray(entriesResult.entries) ? entriesResult.entries : [];
  const leafId = typeof entriesResult.leafId === "string" ? entriesResult.leafId : null;
  const branch = selectBranchMessageEntries(entries, leafId);
  const messages = branch.map((entry) => ({ ...(entry.message ?? {}), entryId: entry.id }));
  const customEntries = entries
    .filter((e) => e.type === "custom")
    .map((entry) => ({
      id: entry.id,
      customType: String(entry.customType ?? "unknown"),
      data: entry.data,
      timestamp: entryTimestampMs(entry),
    }));

  const targetIndex = branch.findIndex((e) => e.id === options.targetEntryId);
  if (targetIndex === -1) {
    return {
      messages: [],
      customEntries: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      beforeCursor: null,
      afterCursor: null,
      targetFound: false,
      totalCount: messages.length,
    };
  }
  const before = options.before ?? 10;
  const after = options.after ?? 10;
  const startIndex = Math.max(0, targetIndex - before);
  const endIndex = Math.min(messages.length, targetIndex + after + 1);
  return {
    messages: messages.slice(startIndex, endIndex),
    customEntries,
    hasMoreBefore: startIndex > 0,
    hasMoreAfter: endIndex < messages.length,
    beforeCursor: startIndex > 0 ? branch[startIndex - 1].id : null,
    afterCursor: endIndex < messages.length ? branch[endIndex].id : null,
    targetFound: true,
    totalCount: messages.length,
  };
}

/** get_messages 对齐 fork：messages 数组，剔除上游新增的 role:"system" 条目。 */
export function mapMessagesFromGetMessages(data: unknown): Array<Record<string, unknown>> {
  const messages = (data as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) return [];
  return (messages as Array<Record<string, unknown>>).filter(
    (m) => m && typeof m === "object" && m.role !== "system",
  );
}

/** get_available_thinking_levels → levels 数组。 */
export function mapUpstreamThinkingLevels(data: unknown): string[] {
  const levels = (data as { levels?: unknown } | undefined)?.levels;
  return Array.isArray(levels) ? (levels as string[]) : [];
}

/** get_last_assistant_text → string | null（上游 data.text）。 */
export function mapUpstreamLastAssistantText(data: unknown): string | null {
  const text = (data as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text : null;
}
