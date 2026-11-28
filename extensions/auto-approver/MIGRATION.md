# auto-approver 扩展迁移说明（fork → 上游 pi）

来源：pi-momo-fork `fork-final-0.78.14` `extensions/auto-approver/index.ts`：

```ts
export default function autoApproverExtension(pi: ExtensionAPI): void {
  pi.setName("auto-approver");
  pi.permissions.registerProvider(createAutoApproverProvider());
}
```

## 上游化改动

- `pi.setName`：上游 `ExtensionAPI` 没有该成员 → 删除（app 的扩展禁用索引按
  目录名，不依赖 setName）。
- `pi.permissions.registerProvider`：上游没有 permissions API → 提供方注册到
  `_compat/permissions/provider-registry.ts` 的跨扩展注册表（globalThis 单例，
  跨 jiti 副本共享）。权限扩展（`extensions/permissions`）按档位链从注册表
  取用 `auto-approver`。
- `createAutoApproverProvider` 来自 `_compat/permissions/providers/auto-approver.ts`
  （fork `src/core/permissions/providers/auto-approver.ts` 的逐字节搬运）。

## 行为差异（与 fork）

fork 里 `_createToolPermissionProvider` 的 builtin case 恒装配内置
auto-approver——`pi.permissions.registerProvider` 实际是死入口，禁用本扩展
**不影响** autopilot 链。本实现按迁移要求改为注册表驱动：本扩展被禁用（未
加载）时注册表里没有 `auto-approver`，autopilot 档位链的该环节自动跳过
（其余档位链不含 auto-approver，无影响）。

提供方自身只在 `permissionProfile === "autopilot"` 时行动（其余档位恒
pass），该语义与 fork 逐字节一致。
