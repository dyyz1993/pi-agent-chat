# extensions/requirements

需求流水线：需求入口 → 录入排期 → 看板 → 总控定时拉取、梳理、移交 → 执行 Agent 在隔离空间里从头跟到底 →
快速小模型验收（判断要不要打扰用户）→ 合并 → 发版。

- **一条需求 = 一份 Markdown 文档（事实源）**：`<PROJECT_USER_STATE_DIR>/requirements/REQ-<n>.md`。头部一行一个字段
  （值是 JSON），正文是给人看的渲染；原始反馈一字不改，机器人的每一步和用户的每个决定都记在「全部记录」里。
  同一目录下的 `inbox.jsonl` 是三个入口进来、还没处理的原始反馈。
- **代码做确定性的事**，模型只在做判断的地方出手（`pipeline.ts` 的 `advance()`）：

  | 谁           | 做什么                                                                 |
  | ------------ | ---------------------------------------------------------------------- |
  | 代码         | 按时段和额度拉取、认领执行 / 验收会话、读回报、套用验收结论、合并回主分支、回收隔离空间、套用用户的决定、超时兜底 |
  | 需求录入机器人 | 是不是需求、和已有的是不是一件事、标题和要点                             |
  | 总控         | 梳理与转化、写移交文档、按待办报一个需求编号去派活 / 返工               |
  | 执行 Agent   | 照移交文档实现、测试、提交、回报（不合并、不推送）                       |
  | 验收机器人   | 对照原始反馈和代码逐条核对、自己跑测试、判断要不要用户验收               |
  | 发版机器人   | 写发版说明（tag 和合并由代码做）                                        |

- **派活在代码里做**：`requirement_dispatch` / `requirement_rework` 经 coordinator 扩展的进程内入口
  （`globalThis.__piAgentChat.delegateTask` / `sendToSession`，和 `session_delegate` 工具同一段代码）把任务派出去——
  总控只要报需求编号。不让小模型转抄参数：实测它会改写任务、把智能体名字写成不存在的。没有这个入口时退回到让模型自己调
  `session_delegate`。
- **工具**（只注册工具，不注册通道，所以不用改加载清单）：`requirement_inbox` / `requirement_intake` / `requirement_list` /
  `requirement_read` / `requirement_due` / `requirement_sort` / `requirement_handover` / `requirement_dispatch` /
  `requirement_rework` / `requirement_assign` / `requirement_decide` / `requirement_release`。
- **机器人定义**在 `agents/`（需求录入机器人、总控、执行者、验收机器人、发版机器人），装到项目的 `.pi/agents/` 里用
  （`scripts/requirements/lab-setup.ts` 会做这一步；还没有做成一键安装）。
- **项目配置** `.pi/requirements.json`：`mainBranch`、`limits`（并行数 / 会话数 / 隔离空间数 / 拉取时段）、`maxRework`、
  `agents`（机器人名字）、`models`（`bot` / `executor`，`provider/modelId`）、`timeouts`、`autoMerge`。不写就用
  `contract.ts` 的 `DEFAULT_CONFIG`。

## 状态怎么走

```
queued 待计划 ──拉取──▶ running/sorting ──梳理──▶ dispatch ──移交+派出──▶ dev ──执行回报──▶ checking ──验收结论──┬─▶ verify 待定 · 等你验收 ──你点头──▶ 合并 ─▶ done ──发版──▶ released
                                                         │                                                              └─▶（不需要你）直接合并 ──────────────▶ done
                                                         └──验收没过 / 合并有冲突 / 你打回 / 没回报──▶ rework ──新的回报──▶ checking
                                                         └──返工次数用完 / 超时 / 回报读不懂──▶ blocked 卡住 · 等你处理
```

## 怎么试

- 单测（零 token）：`npx vitest run test/unit/extensions/requirements --no-file-parallelism`
- 全流程（零 token，隔离的真 server + 真 CLI + 剧本假模型）：`npx vitest run test/integration/extensions/requirements --no-file-parallelism`
- 真模型实验：见 `scripts/requirements/README.md`。

## 没做的

界面和 RPC（看板现在只有工具和脚本能看）、社媒 / 需求收集 / 宣发机器人、GitHub / 邮箱 / 反馈表单的真实接入、
经 ACP 接入的执行者、凭证只给机器人「可以用」、定时任务绑定到具体机器人（现在 loop-scheduler 只能往当前会话发提示词）。
