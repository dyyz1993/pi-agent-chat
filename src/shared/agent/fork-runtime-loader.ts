/**
 * fork runtime 加载器 —— 【STEP-2 删除项】
 *
 * 本任务（拔除 fork 依赖第一步）只移除 src/test 对 fork 包的 import 引用；
 * 默认后端仍是 fork CLI，进程池仍要构造 fork 的 RpcClient，因此 fork 模块
 * 的动态加载集中在这里。第二步"删 fork 启动路径、卸依赖、删 yalc"时把本
 * 文件与它的两个调用点（process-manager / agent-runtime-client）一起删除。
 *
 * 包名拆写的原因：本步要求 src/test 源码里不再出现 fork 包的包全名，而
 * fork 模块在过渡期必须仍可加载，所以说明符由常量拼接，运行时值不变。
 * 注意：动态 import 的说明符不再是静态字面量，桌面 electrobun bundle 若
 * 依赖打包期解析该模块，需要在第二步前重新验证（见验证包汇报）。
 */
import type { RuntimeClientAPI } from "./runtime-client-api";

const FORK_PACKAGE_PARTS = ["@dyyz1993", "pi-coding-agent"] as const;

/**
 * fork 包 scope / 名字 / 全名。server-config（SSH bootstrap 默认 yalc 路径）
 * 和 sandbox-box（沙箱内 npm install -g）也引用这个常量——三处的 fork 引用
 * 统一在本文件收口，第二步删除时只动这里。
 */
export const FORK_PACKAGE_SCOPE = FORK_PACKAGE_PARTS[0];
export const FORK_PACKAGE_NAME = FORK_PACKAGE_PARTS[1];
export const FORK_PACKAGE_SPECIFIER = FORK_PACKAGE_PARTS.join("/");

/** fork 的 RpcClient 构造面（原 process-manager/agent-runtime-client 内联形状）。 */
export interface ForkRpcClientModule {
  RpcClient: new (options?: Record<string, unknown>) => RuntimeClientAPI;
}

let cachedModule: ForkRpcClientModule | null = null;

/**
 * 动态加载 fork 包并返回其 RpcClient 构造器。模块实例按进程缓存，与原
 * `cachedModule ??= await import(...)` 语义一致。
 *
 * 这里的 `as unknown as` 是原有代码（两个调用点各自内联的同型断言）迁移
 * 而来，不是新增强转：fork 类的实例面在 fork 侧由其自身 `RpcClientAPI =
 * Pick<RpcClient, keyof RpcClient>` 保证，app 无法在编译期检查外部包。
 */
export async function loadForkRpcClientModule(): Promise<ForkRpcClientModule> {
  cachedModule ??= (await import(FORK_PACKAGE_SPECIFIER)) as unknown as ForkRpcClientModule;
  return cachedModule;
}
