# extensions/_template

扩展模板（会话优先第 4 期 PR-H）：最小可跑的扩展 + 一个插件 UI 面板。

- 下划线开头的目录不会被 app 当扩展加载（和 `_compat` 一样）。要用自己的扩展：复制这个目录成
  `extensions/<name>/`，改 `EXTENSION_NAME`，`index.ts` 顶部的注释写了面板那三步。
- 写扩展的完整说明：`.pi/skills/pi-extension-authoring/SKILL.md`；桥 / 通道协议：`../_compat/README.md`。
- 想验证面板长什么样：把它复制成 `extensions/demo-template/`（去掉下划线、改个名），重启 app，
  工作区「+」→「插件面板」里就有 "Template board"。

面板 HTML 跑在沙箱 iframe 里（`sandbox="allow-scripts allow-forms"`，没有 allow-same-origin）：拿不到页面的
DOM / localStorage / token，只能 `piPanel.call(...)` 到 `registerUiPanel` 第二个参数里注册过的方法。
