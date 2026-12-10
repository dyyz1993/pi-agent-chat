# scripts/requirements — 需求流水线实验

在一个一次性的环境里（独立的项目副本 + 独立的 agent 目录 + 独立的 token，不碰真实的 `~/.pi/agent`）把
`extensions/requirements` 整条跑一遍，并留下证据。真模型要花钱、要起多个进程，**放到 xyz-mac 这类实验机上跑**。

```bash
# 0. 准备：仓库里 bun install；模型走自建网关（不需要真实 key），或用剧本假模型（零 token）
bun install --frozen-lockfile

# 1. 假模型（可选；零 token 只验证接线）
nohup bun scripts/requirements/fake-model.ts --port 18901 > fake-model.out 2>&1 &

# 2. 建实验环境（--scenario main | lazy | conflict；--mock <假模型地址>）
bun scripts/requirements/lab-setup.ts --lab ~/lab/pi-requirements/lab --scenario main

# 3. 起隔离的 app server，再跑
bash scripts/requirements/lab-server.sh start ~/lab/pi-requirements/lab 18902
PI_CHAT_TOKEN="$(cat ~/lab/pi-requirements/lab/token)" \
  bun scripts/requirements/run.ts --lab ~/lab/pi-requirements/lab --url ws://127.0.0.1:18902 --scenario main
bash scripts/requirements/lab-server.sh stop ~/lab/pi-requirements/lab
```

| 文件                              | 干什么                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `lab-setup.ts`                    | 建环境：复制示例商店 `lab/shop`、git init、装机器人定义、写 `.pi/requirements.json` 和模型配置、往收件箱放进 `lab/inbox.jsonl` |
| `lab-server.sh`                   | 起停隔离的 app server（按 pid）                                                            |
| `run.ts` / `lib/driver.ts`        | 代替定时任务叫醒机器人、代替用户做验收决定、留证（看板快照、时间线、每个会话的用量、git 记录） |
| `fake-model.ts`                   | 剧本假模型（实现在 `test/helpers/requirements-fake-model.ts`，集成测试也用它）             |
| `lab/shop/`                       | 实验用的小项目：购物车逻辑 + `node --test` 的测试 + 一个页面                                |
| `lab/inbox.jsonl`                 | 三个入口的 6 条原始反馈（issue、反馈表单、开发者自己提的、X），含一个提问和两条重复          |
| `lab/extra-agents/lazy-executor.md` | 「偷懒的执行者」：一行不改却回报做完了，用来检验验收机器人抓不抓得到                      |

场景：

- **main**：6 条反馈全放进去，看录入、并行执行、验收分流、合并、发版。
- **lazy**：1 条需求 + 偷懒的执行者，看验收机器人能不能识破「没干活却说做完了」。
- **conflict**：1 条需求；执行期间驱动脚本往主分支提交一处和它冲突的改动，看合并冲突怎么处理。

证据目录（`--evidence`）：`timeline.jsonl`（每一步）、`看板-NN-*.txt`（每一步之后的看板）、`需求文档/REQ-*.md`、
`git.txt`、`sessions.json`（每个会话的轮数 / 工具 / 用量 / 问用户次数）、`result.json`。
