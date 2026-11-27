/**
 * 上游 pi（@earendil-works/pi-coding-agent）RPC 协议线格式。
 *
 * 依据上游 docs/rpc.md、docs/rpc-commands.md、docs/json.md（1.6.1）：
 *  - stdin：一行一个 JSON 命令，可选 `id`；
 *  - stdout：`{type:"response", command, success, data?, error?}` 与事件对象
 *    （事件的 `type` 就是事件名，如 `message_update`；与 fork 的
 *    `{type:"event", event:{...}}` 包装不同）；
 *  - 严格按 `\n` 切帧（见 upstream-rpc-client.ts），事件帧本身没有外层包装。
 */

export interface UpstreamResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface UpstreamEvent {
  type: string;
  [key: string]: unknown;
}

/** stdout 上一行解出的帧：response 或裸事件。 */
export type UpstreamFrame = UpstreamResponse | UpstreamEvent;

export function isResponseFrame(frame: UpstreamFrame): frame is UpstreamResponse {
  return frame.type === "response";
}

/** 上游 get_tree 的节点：{entry, children, label?, labelTimestamp?}（可多根）。 */
export interface UpstreamTreeNode {
  entry?: {
    id?: string;
    parentId?: string | null;
    type?: string;
    label?: string;
    [key: string]: unknown;
  };
  children?: UpstreamTreeNode[];
  label?: string;
  [key: string]: unknown;
}

export interface UpstreamTreeResult {
  tree?: UpstreamTreeNode[];
  leafId?: string | null;
  [key: string]: unknown;
}

/** 上游 get_entries 的条目：SessionEntryBase + 各 type 自己的字段。 */
export interface UpstreamSessionEntry {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: string;
  message?: { role?: string; [key: string]: unknown };
  customType?: string;
  data?: unknown;
  summary?: string;
  tokensBefore?: number;
  [key: string]: unknown;
}

export interface UpstreamEntriesResult {
  entries?: UpstreamSessionEntry[];
  leafId?: string | null;
  [key: string]: unknown;
}

/** app 侧（fork RpcClientAPI）的平铺树条目。 */
export interface AppTreeEntry {
  id: string;
  parentId: string | null;
  type: string;
  label?: string;
}
