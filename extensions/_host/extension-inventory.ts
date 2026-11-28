/**
 * fork get_extensions 的扩展侧部分：按 sourceInfo.path 分组工具与命令
 * （builtin 的 path 带 `builtin:` 前缀，剔除；`__host_bootstrap` 引导命令
 * 不对外；skill / prompt 注册的斜杠命令不是扩展，同样剔除——否则每个技能都会
 * 变成一条"扩展"）。channelNames/eventNames/permissionProviderNames 上游无法按扩展
 * 归属，只在 `__host` 自己的条目上如实填 [__host]，其余为空数组（app 侧按
 * spawn 的 -e 清单列出加载了的扩展，见 mergeExtensionList）。
 *
 * 纯函数、不依赖 ExtensionAPI，便于按上游的真实形状单测
 * （test/unit/extensions/host/extension-inventory.test.ts）。
 */

export interface InventoryTool {
  name: string;
  sourceInfo?: unknown;
}

export interface InventoryCommand {
  name: string;
  /** 上游 SlashCommandSource：extension / prompt / skill */
  source?: unknown;
  sourceInfo?: unknown;
}

export interface ExtensionInventoryInput {
  tools: InventoryTool[];
  commands: InventoryCommand[];
  /** 本扩展入口（`__host_bootstrap` 的 sourceInfo.path）；拿不到时为 undefined */
  selfEntryPath: string | undefined;
  /** 本扩展的保留控制通道名，只填在 `__host` 自己的条目上 */
  hostChannel: string;
  /** 本扩展的内部引导命令，不对外列出 */
  bootstrapCommand: string;
}

export function synthesizeExtensions(
  input: ExtensionInventoryInput,
): Array<Record<string, unknown>> {
  const { tools, commands, selfEntryPath, hostChannel, bootstrapCommand } = input;
  const byPath = new Map<
    string,
    { sourceInfo: unknown; toolNames: string[]; commandNames: string[] }
  >();
  const ensureGroup = (path: string, sourceInfo: unknown) => {
    let group = byPath.get(path);
    if (!group) {
      group = { sourceInfo, toolNames: [], commandNames: [] };
      byPath.set(path, group);
    }
    return group;
  };
  /**
   * 这条注册归哪个文件；不是扩展自己的注册返回 ""。
   *
   * 不能看 `sourceInfo.source`：它说的是"资源是怎么被加载的"，不是"这条注册
   * 是不是扩展的"——app 用 `-e` 拉起的扩展是 `"cli"`，自动发现是 `"auto"`，
   * settings 里写的是 `"local"`，而上游 applyExtensionSourceInfo 把扩展的
   * sourceInfo 原样贴到它注册的每个工具和命令上。斜杠命令的判别字段是条目
   * 自己的 `source`（SlashCommandSource：extension / prompt / skill）；工具没有
   * 这个字段，只能看 path 的形态：`builtin:` 前缀和 `<sdk:…>` 这类尖括号路径
   * 不指向磁盘上的文件（上游 isSyntheticPath）。
   */
  const registrationPath = (registration: { source?: unknown; sourceInfo?: unknown }): string => {
    if (typeof registration.source === "string" && registration.source !== "extension") {
      return "";
    }
    const info =
      registration.sourceInfo !== null && typeof registration.sourceInfo === "object"
        ? (registration.sourceInfo as { path?: unknown })
        : undefined;
    const path = String(info?.path ?? "");
    if (!path || path.startsWith("builtin:") || path.startsWith("<")) return "";
    return path;
  };

  for (const tool of tools) {
    if (tool.name.startsWith("mcp__")) continue;
    const path = registrationPath(tool);
    if (!path) continue;
    ensureGroup(path, tool.sourceInfo).toolNames.push(tool.name);
  }
  // 引导命令的 sourceInfo 就是本扩展的 sourceInfo（上游把同一个对象贴给扩展注册
  // 的每个命令和工具；jiti 下 import.meta.url 不可依赖，这是唯一可靠的自识别来源）。
  let selfSourceInfo: unknown;
  for (const command of commands) {
    if (command.name === bootstrapCommand) {
      selfSourceInfo ??= command.sourceInfo;
      continue;
    }
    const path = registrationPath(command);
    if (!path) continue;
    ensureGroup(path, command.sourceInfo).commandNames.push(command.name);
  }

  const extensions: Array<Record<string, unknown>> = [];
  let selfSeen = false;
  for (const [path, group] of byPath) {
    // 本扩展自己注册的工具带的就是入口路径
    const isSelf = path === selfEntryPath;
    if (isSelf) selfSeen = true;
    extensions.push({
      path,
      resolvedPath: path,
      sourceInfo: group.sourceInfo,
      toolNames: group.toolNames,
      commandNames: group.commandNames,
      channelNames: isSelf ? [hostChannel] : [],
      eventNames: [],
      permissionProviderNames: [],
    });
  }
  if (!selfSeen && selfEntryPath !== undefined) {
    extensions.push({
      path: selfEntryPath,
      resolvedPath: selfEntryPath,
      sourceInfo: selfSourceInfo ?? {
        path: selfEntryPath,
        source: "extension",
        scope: "project",
        origin: "file",
      },
      toolNames: [],
      commandNames: [],
      channelNames: [hostChannel],
      eventNames: [],
      permissionProviderNames: [],
    });
  }
  return extensions;
}
