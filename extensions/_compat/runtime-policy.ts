/**
 * fork 的 extensions/runtime-policy.ts —— 逐语义搬运（ext-b5b learning 批次起
 * 供迁移扩展使用；fork 里 learning / subagent-v2 引用它，这里同样只有这一份）。
 *
 * 来源：pi-momo-fork@fork-final-0.78.14 extensions/runtime-policy.ts。
 * 差异：fork 版会先探测核心包导出的 getRuntimeResourcePolicy()，取不到才走
 * env fallback；上游 1.6.1 没有这个概念（也无同名导出），所以这里只保留
 * fallback —— 由 PI_RUNTIME_KIND / PI_REMOTE_SSH_TOOL_PROXY 决定，本地 runtime
 * 恒全开（与 fork 在核心包缺导出时的行为一致）。
 */

export type ExtensionRuntimeKind = "local" | "ssh-command" | "remote-agent-child" | "remote-server";

export interface ExtensionRuntimeResourcePolicy {
  canLoadUserSkills: boolean;
  canLoadProjectSkills: boolean;
  canLoadUserAgents: boolean;
  canLoadProjectAgents: boolean;
  canLoadUserMemory: boolean;
  canLoadProjectMemory: boolean;
  canLoadPlugins: boolean;
  canLoadHooks: boolean;
  promptMayMentionLocalPaths: boolean;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function getFallbackRuntimeKind(): ExtensionRuntimeKind {
  const kind = process.env.PI_RUNTIME_KIND?.trim();
  if (
    kind === "ssh-command" ||
    kind === "remote-agent-child" ||
    kind === "remote-server" ||
    kind === "local"
  ) {
    return kind;
  }
  return isTruthyEnv(process.env.PI_REMOTE_SSH_TOOL_PROXY) ? "ssh-command" : "local";
}

function fallbackRuntimeResourcePolicy(): ExtensionRuntimeResourcePolicy {
  if (getFallbackRuntimeKind() === "ssh-command") {
    return {
      canLoadUserSkills: false,
      canLoadProjectSkills: false,
      canLoadUserAgents: false,
      canLoadProjectAgents: false,
      canLoadUserMemory: false,
      canLoadProjectMemory: false,
      canLoadPlugins: false,
      canLoadHooks: false,
      promptMayMentionLocalPaths: false,
    };
  }
  const promptMayMentionLocalPaths = getFallbackRuntimeKind() === "local";
  return {
    canLoadUserSkills: true,
    canLoadProjectSkills: true,
    canLoadUserAgents: true,
    canLoadProjectAgents: true,
    canLoadUserMemory: true,
    canLoadProjectMemory: true,
    canLoadPlugins: true,
    canLoadHooks: true,
    promptMayMentionLocalPaths,
  };
}

export function getExtensionRuntimeResourcePolicy(): ExtensionRuntimeResourcePolicy {
  return fallbackRuntimeResourcePolicy();
}
