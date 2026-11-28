/**
 * 权限档位（profiles）与提供方链（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/core/permissions/profiles.ts —— 逐字节搬运（仅格式按本仓 prettier 重排）。
 *
 * 注意：PROFILES 是模块级 Map。上游 CLI 对每个 -e 入口用独立 jiti 实例加载，
 * 本模块会被复制成多份；fork 里它也是 core 单例（每个 CLI 进程一份）。当前
 * 只有 core 内置档位，无扩展注册自定义档位的场景；若未来有跨扩展的
 * registerPermissionProfile 需求，需要按 _compat 的 globalThis 单例模式收敛
 * （见 README「jiti 副本与进程级单例」）。
 */

export type BuiltinPermissionProfileName = "normal" | "autopilot" | "readonly" | "yolo";
export type PermissionProfileName = string;

/** Legacy names accepted by older agent frontmatter and CLI settings. */
export type LegacyPermissionProfileName =
  | "auto"
  | "acceptEdits"
  | "dontAsk"
  | "always-allow"
  | "always-deny";

export type PermissionProfileInput = string;

export type BuiltinPermissionProviderId =
  | "tool-gate"
  | "stored-decision"
  | "pi-hooks"
  | "path-access"
  | "dangerous-command"
  | "readonly"
  | "auto-approver"
  | "file-time-guard";

export type PermissionProviderId = BuiltinPermissionProviderId | (string & {});

export interface PermissionProfile {
  name: PermissionProfileName;
  label?: string;
  description?: string;
  source?: "core" | `plugin:${string}` | "user";
  preProviders: PermissionProviderId[];
  postProviders: PermissionProviderId[];
  skipPathBoundaryApproval: boolean;
}

const LEGACY_PROFILE_ALIASES: Readonly<
  Record<LegacyPermissionProfileName, BuiltinPermissionProfileName>
> = {
  auto: "normal",
  acceptEdits: "normal",
  dontAsk: "yolo",
  "always-allow": "yolo",
  "always-deny": "normal",
};

const PROFILES = new Map<PermissionProfileName, PermissionProfile>();

const BUILTIN_PROFILES: Record<BuiltinPermissionProfileName, PermissionProfile> = {
  normal: {
    name: "normal",
    label: "Request approval",
    description: "Ask or block when a provider detects a risky operation.",
    source: "core",
    preProviders: ["tool-gate", "stored-decision", "pi-hooks"],
    postProviders: ["path-access", "dangerous-command"],
    skipPathBoundaryApproval: false,
  },
  autopilot: {
    name: "autopilot",
    label: "Autopilot",
    description: "Auto-approve low-risk operations and block risky operations without prompting.",
    source: "core",
    preProviders: ["tool-gate", "stored-decision", "auto-approver", "pi-hooks"],
    postProviders: ["path-access", "dangerous-command"],
    skipPathBoundaryApproval: true,
  },
  readonly: {
    name: "readonly",
    label: "Read only",
    description: "Allow inspection while blocking writes and bash commands.",
    source: "core",
    preProviders: ["tool-gate", "readonly", "stored-decision", "pi-hooks"],
    postProviders: ["path-access", "dangerous-command"],
    skipPathBoundaryApproval: false,
  },
  yolo: {
    name: "yolo",
    label: "Full access",
    description: "Skip dangerous-command prompts while keeping hard tool and path gates.",
    source: "core",
    preProviders: ["tool-gate", "stored-decision", "pi-hooks"],
    postProviders: ["path-access"],
    skipPathBoundaryApproval: true,
  },
};

for (const profile of Object.values(BUILTIN_PROFILES)) {
  PROFILES.set(profile.name, profile);
}

function normalizeLegacyProfileAlias(value: string): PermissionProfileName | undefined {
  return LEGACY_PROFILE_ALIASES[value as LegacyPermissionProfileName];
}

export function isPermissionProfileInput(value: string): value is PermissionProfileInput {
  return PROFILES.has(value) || Boolean(normalizeLegacyProfileAlias(value));
}

export function normalizePermissionProfile(value: string | undefined): PermissionProfileName {
  if (!value) return "normal";
  return normalizeLegacyProfileAlias(value) ?? (PROFILES.has(value) ? value : "normal");
}

export function getPermissionProfile(value: string | undefined): PermissionProfile {
  return PROFILES.get(normalizePermissionProfile(value)) ?? BUILTIN_PROFILES.normal;
}

export function listPermissionProfiles(): PermissionProfile[] {
  return [...PROFILES.values()];
}

export function registerPermissionProfile(profile: PermissionProfile): void {
  const name = profile.name.trim();
  if (!name) throw new Error("Permission profile name cannot be empty.");
  PROFILES.set(name, { ...profile, name });
}

/** fork rpc-mode formatPermissionModes 的等价实现（`__app` set 的错误文案用）。 */
export function formatPermissionModeList(): string {
  const builtin = listPermissionProfiles().map((profile) => profile.name);
  const legacy = ["auto", "acceptEdits", "dontAsk", "always-allow", "always-deny"];
  return [...builtin, ...legacy].join(", ");
}
