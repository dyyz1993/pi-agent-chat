/**
 * Auto Approver Extension（上游化迁移）。
 *
 * 来源：pi-momo-fork fork-final-0.78.14 extensions/auto-approver/index.ts：
 *
 *   export default function autoApproverExtension(pi: ExtensionAPI): void {
 *     pi.setName("auto-approver");
 *     pi.permissions.registerProvider(createAutoApproverProvider());
 *   }
 *
 * 迁移改动：
 *  - `pi.setName` 上游 ExtensionAPI 没有该成员 → 删除（app 的扩展禁用索引按
 *    目录名，不依赖 setName）；
 *  - `pi.permissions.registerProvider` 上游没有 permissions API → 提供方注册
 *    到 _compat 的跨扩展（globalThis）注册表；权限扩展（extensions/permissions）
 *    按档位链从注册表取用。本扩展被禁用（未加载）时注册表里没有它，autopilot
 *    档位链里的 auto-approver 环节自动跳过（fork 里提供方注册入口就是本扩展；
 *    fork 的 builtin case 恒装配内置实现，禁用扩展实际上不影响链——这是本迁移
 *    按任务要求做的行为修正，见 README「权限运行时」差异表）。
 *  - createAutoApproverProvider 来自搬运后的 _compat/permissions/providers
 *    （fork src/core/permissions/providers/auto-approver.ts 的逐字节搬运）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createAutoApproverProvider, registerPermissionProvider } from "../_compat/permissions";

export default function autoApproverExtension(pi: ExtensionAPI): void {
  void pi;
  registerPermissionProvider("auto-approver", createAutoApproverProvider());
}
