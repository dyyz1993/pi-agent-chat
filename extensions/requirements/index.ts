/**
 * 需求流水线（requirements）：把「需求入口 → 录入排期 → 看板 → 总控定时拉取、梳理、移交 →
 * 执行 Agent 从头跟到底 → 快速小模型验收（判断要不要打扰用户）→ 合并 → 发版」做成一组工具。
 *
 * 每条需求是一份 Markdown 文档（事实源），见 contract.ts。这个扩展只注册工具，不注册通道：
 * 确定性的事（拉取、认领会话、读回报、合并、回收空间）在 pipeline.ts 里由代码做，
 * 模型只在做判断的地方出手——梳理与转化、写移交文档、验收、转述用户的决定。
 *
 * 按项目选择启用：项目里有 `.pi/requirements.json` 才注册工具（普通项目的会话里不多出这一组）。
 * 机器人（智能体定义）在同目录的 agents/ 里；每个项目用 `.pi/requirements.json` 配置
 * 额度、时段、模型和机器人名字（不写就用默认值，见 contract.ts 的 DEFAULT_CONFIG）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import {
  DECISION_LABEL,
  nextVersion,
  normalizeReqId,
  type RawFeedback,
  type Requirement,
} from "./contract.ts";
import { createTag, listTags, worktreePathFor } from "./git.ts";
import {
  acceptanceTask,
  advance,
  decide,
  executorTask,
  reworkMessage,
  renderDue,
} from "./pipeline.ts";
import { CONFIG_FILE, RequirementStore, loadConfig, storeDirFor } from "./store.ts";
import { coordinatorApi } from "./delegate.ts";

const text = (body: string) => ({
  content: [{ type: "text" as const, text: body }],
  details: undefined,
});

function open(ctx: ExtensionContext): RequirementStore {
  const config = loadConfig(ctx.cwd);
  return new RequirementStore(storeDirFor(ctx.cwd), ctx.cwd, config);
}

const oneLine = (r: Requirement) =>
  `${r.id} ${r.title} · ${r.status}${r.phase ? `/${r.phase}` : ""}${r.blocked_reason ? ` · 卡在：${r.blocked_reason}` : ""}`;

const Id = Type.String({ description: "需求编号，如 REQ-3" });

const EmptyParams = Type.Object({});

const ReadParams = Type.Object({ id: Id });

const IntakeParams = Type.Object({
  inboxId: Type.Optional(
    Type.String({
      description: "收件箱条目编号（requirement_inbox 给的 IN-n）；开发者直接说的需求不填",
    }),
  ),
  text: Type.Optional(
    Type.String({ description: "开发者直接说的需求原话（没有 inboxId 时必填）" }),
  ),
  source: Type.Optional(
    Type.String({
      description: "来源：手动输入 / GitHub issue / 反馈表单 / 邮箱 / X（推特） / 应用商店评论",
    }),
  ),
  trace: Type.Optional(Type.String({ description: "溯源链接（issue、帖子、反馈的地址）" })),
  action: Type.Union([Type.Literal("create"), Type.Literal("merge"), Type.Literal("drop")], {
    description:
      "create = 新需求；merge = 和已有需求是一件事，并进去；drop = 不是需求（提问 / 重复 / 垃圾）",
  }),
  title: Type.Optional(Type.String({ description: "一句话说清要什么（create 时必填）" })),
  points: Type.Optional(Type.Array(Type.String(), { description: "需求要点，每条都能验证" })),
  repo: Type.Optional(Type.String({ description: "放进哪个仓库（项目挂了多个仓库时）" })),
  mergeInto: Type.Optional(Type.String({ description: "action=merge 时并进哪条需求（REQ-n）" })),
  note: Type.Optional(Type.String({ description: "判断依据；drop 时写原因" })),
});

const SortParams = Type.Object({
  id: Id,
  action: Type.Union([Type.Literal("develop"), Type.Literal("merge"), Type.Literal("drop")], {
    description: "develop = 按需求开发；merge = 和另一条是一件事，并过去；drop = 不是需求",
  }),
  mergeInto: Type.Optional(Type.String({ description: "action=merge 时并进哪条需求（REQ-n）" })),
  title: Type.Optional(Type.String({ description: "梳理后的标题（要改才填）" })),
  points: Type.Optional(Type.Array(Type.String(), { description: "梳理后的要点（要改才填）" })),
  repo: Type.Optional(Type.String()),
  note: Type.Optional(Type.String({ description: "判断依据" })),
});

const HandoverParams = Type.Object({
  id: Id,
  summary: Type.String({ description: "改动描述：这条需求要做什么、为什么" }),
  changes: Type.Array(Type.String(), { description: "怎么改：涉及哪些文件 / 模块、每处改什么" }),
  tests: Type.Array(Type.String(), { description: "测试命令（可以照着跑的）" }),
  criteria: Type.Array(Type.String(), {
    minItems: 1,
    description: "验收标准，每条都能实际验证：怎么算通过",
  }),
  notes: Type.Optional(Type.String({ description: "约束和注意事项：不要动什么、兼容什么" })),
});

const AssignParams = Type.Object({
  id: Id,
  sessionId: Type.String({ description: "子会话 ID（session_delegate 返回的）" }),
  kind: Type.Union([Type.Literal("executor"), Type.Literal("acceptance")]),
});

const DecideParams = Type.Object({
  id: Id,
  decision: Type.Union([Type.Literal("accept"), Type.Literal("reject"), Type.Literal("cancel")]),
  note: Type.Optional(Type.String({ description: "用户的原话" })),
});

const ReleaseParams = Type.Object({
  notes: Type.Optional(Type.String({ description: "发版说明（基于每期上线的内容写的）" })),
});

const DispatchParams = Type.Object({
  id: Id,
  kind: Type.Optional(
    Type.Union([Type.Literal("executor"), Type.Literal("acceptance")], {
      description:
        "派出什么：executor = 执行 Agent（默认，需求刚写好移交文档时）；acceptance = 验收机器人（执行 Agent 回报之后）。不填由流水线按需求现在在哪一步判断。",
    }),
  ),
});

/** 这个项目有没有启用需求流水线：项目里有 `.pi/requirements.json` 才算。没启用的项目里不注册任何工具。 */
export function isRequirementsEnabled(cwd: string): boolean {
  return existsSync(join(cwd, CONFIG_FILE));
}

export default function requirementsExtension(pi: ExtensionAPI, options: { cwd?: string } = {}) {
  // 按项目选择启用：普通项目的会话里不该多出这一组工具
  if (!isRequirementsEnabled(options.cwd ?? process.cwd())) return;
  pi.registerTool({
    name: "requirement_inbox",
    label: "收件箱",
    description:
      "列出三个入口进来、还没处理的原始反馈（别人提的 issue、软件里的反馈、开发者自己提的）。",
    parameters: EmptyParams,
    execute: async (_id, _params, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const entries = store.listInbox("new");
      if (!entries.length) return text("收件箱是空的：没有待处理的反馈。");
      return text(
        [`收件箱里还有 ${entries.length} 条没处理：`, ""]
          .concat(
            entries.flatMap((e) => [
              `${e.id} [${e.source}] ${e.who ?? ""} · ${e.at ?? ""}${e.trace ? ` · 溯源 ${e.trace}` : ""}`,
              ...e.text.split("\n").map((line) => `  ${line}`),
              "",
            ]),
          )
          .join("\n"),
      );
    },
  });

  pi.registerTool({
    name: "requirement_intake",
    label: "录入需求",
    description:
      "需求录入机器人用：把一条原始反馈的处理结果记下来——新需求（进「待计划」）、并入已有需求、或丢弃。原始反馈会一字不改地留在需求文档里。",
    parameters: IntakeParams,
    execute: async (_id, params: Static<typeof IntakeParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const who = store.config.agents.intake;
      const entry = params.inboxId
        ? store.listInbox("new").find((e) => e.id === params.inboxId)
        : undefined;
      if (params.inboxId && !entry) return text(`收件箱里没有待处理的 ${params.inboxId}。`);
      const raw: RawFeedback | undefined = entry
        ? {
            source: entry.source,
            who: entry.who,
            at: entry.at,
            text: entry.text,
            trace: entry.trace,
            inboxId: entry.id,
          }
        : params.text
          ? { source: params.source ?? "手动输入", text: params.text, trace: params.trace }
          : undefined;
      if (!raw) return text("要么给 inboxId，要么给开发者说的原话 text。");
      const points = params.points ?? [];

      if (params.action === "drop") {
        if (!entry) return text("丢弃只针对收件箱里的条目（要给 inboxId）。");
        store.patchInbox(entry.id, { state: "dropped", note: params.note });
        return text(`已丢弃 ${entry.id}：${params.note ?? ""}`);
      }

      if (params.action === "merge") {
        if (!params.mergeInto) return text("并入时要给 mergeInto（REQ-n）。");
        const target = normalizeReqId(params.mergeInto);
        store.update(
          target,
          {
            who,
            by: "bot",
            what: `并入一条反馈${entry ? `（${entry.id}）` : ""}`,
            note: params.note,
          },
          (r) => {
            r.raw.push(raw);
            for (const point of points) if (!r.points.includes(point)) r.points.push(point);
            if (params.title) r.title = params.title;
          },
        );
        if (entry) store.patchInbox(entry.id, { state: "done", req: target });
        return text(`已并入 ${target}。`);
      }

      if (!params.title?.trim()) return text("新需求要有一句话标题（title）。");
      const created = store.create({
        title: params.title.trim(),
        source: raw.source,
        trace: raw.trace,
        repo: params.repo,
        points,
        raw: [raw],
        who,
        note: params.note,
      });
      if (entry) store.patchInbox(entry.id, { state: "done", req: created.id });
      return text(
        `已录入 ${created.id}「${created.title}」，进了「待计划」。文档：${store.pathOf(created.id)}`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_list",
    label: "需求看板",
    description:
      "看板：待计划 / 进行中 / 待定 · 等你验收 / 已完成，带额度、拉取时段和每条现在卡在哪。",
    parameters: EmptyParams,
    execute: async (_id, _params, _signal, _onUpdate, ctx) => text(open(ctx).kanbanText()),
  });

  pi.registerTool({
    name: "requirement_read",
    label: "读需求文档",
    description:
      "读一条需求的完整文档：原始反馈、要点、移交文档、执行回报、验收结论、用户的决定和全部记录。",
    parameters: ReadParams,
    execute: async (_id, params: Static<typeof ReadParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const path = store.pathOf(params.id);
      if (!existsSync(path)) return text(`找不到需求 ${normalizeReqId(params.id)}。`);
      return text(readFileSync(path, "utf-8"));
    },
  });

  pi.registerTool({
    name: "requirement_due",
    label: "流水线推进",
    description:
      "总控每次被叫醒（定时任务到点、子会话回报、用户说话）都先调用它。它先把能自动做的做完（拉取、认领会话、读回报、套用验收结论、合并、回收空间），再返回要总控动脑的待办。",
    parameters: EmptyParams,
    execute: async (_id, _params, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const result = advance(store, ctx.sessionManager.getEntries(), { cwd: ctx.cwd });
      return text(renderDue(result, { inProcess: Boolean(coordinatorApi()) }));
    },
  });

  pi.registerTool({
    name: "requirement_sort",
    label: "梳理与转化",
    description: "总控梳理完一条需求后记录结论：按需求开发（接着写移交文档）、并入另一条、或丢弃。",
    parameters: SortParams,
    execute: async (_id, params: Static<typeof SortParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const who = store.config.agents.coordinator;
      const id = normalizeReqId(params.id);
      const r = store.get(id);
      if (r.status !== "running" || r.phase !== "sorting")
        return text(`${id} 现在不在「梳理」这一步（${oneLine(r)}）。`);
      if (params.action === "drop") {
        store.update(id, { who, by: "bot", what: "梳理后丢弃", note: params.note }, (x) => {
          x.status = "dropped";
          x.phase = undefined;
        });
        return text(`${id} 已丢弃。`);
      }
      if (params.action === "merge") {
        if (!params.mergeInto) return text("并入时要给 mergeInto（REQ-n）。");
        const target = normalizeReqId(params.mergeInto);
        if (target === id) return text("不能并进自己。");
        store.update(target, { who, by: "bot", what: `并入了 ${id}`, note: params.note }, (x) => {
          x.raw.push(...r.raw);
          for (const point of r.points) if (!x.points.includes(point)) x.points.push(point);
        });
        store.update(id, { who, by: "bot", what: `并入 ${target}`, note: params.note }, (x) => {
          x.status = "merged";
          x.phase = undefined;
          x.merged_into = target;
        });
        return text(`${id} 已并入 ${target}。`);
      }
      store.update(id, { who, by: "bot", what: "梳理完成：按需求开发", note: params.note }, (x) => {
        if (params.title?.trim()) x.title = params.title.trim();
        if (params.points?.length) x.points = params.points;
        if (params.repo) x.repo = params.repo;
        x.phase = "dispatch";
      });
      return text(`${id} 已记下：按需求开发。接着用 requirement_handover 写移交文档。`);
    },
  });

  pi.registerTool({
    name: "requirement_handover",
    label: "写移交文档",
    description:
      "总控写移交文档（改动描述、怎么改、测试、验收标准）。写完流水线会给出派给执行 Agent 的任务原文。",
    parameters: HandoverParams,
    execute: async (_id, params: Static<typeof HandoverParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const who = store.config.agents.coordinator;
      const id = normalizeReqId(params.id);
      const r = store.get(id);
      if (r.status !== "running" || r.phase !== "dispatch") {
        return text(`${id} 还没到写移交文档这一步（${oneLine(r)}）。先调用 requirement_sort。`);
      }
      store.update(id, { who, by: "bot", what: "写好移交文档" }, (x) => {
        x.handover = {
          summary: params.summary,
          changes: params.changes,
          tests: params.tests,
          criteria: params.criteria,
          notes: params.notes,
          at: store.at(),
          by: who,
        };
        if (!x.exec) x.exec = { branch: `req/${Number(/(\d+)$/.exec(id)?.[1])}-1`, attempts: 0 };
      });
      return text(
        `移交文档已写进 ${id}。再调用一次 requirement_due，它会给出派给执行 Agent 的任务原文。`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_dispatch",
    label: "派活",
    description:
      "总控按 requirement_due 的待办把一条需求派出去：执行 Agent（在它自己的隔离空间里从头做到底）或验收机器人（快速小模型）。智能体、模型、隔离空间、任务原文都由流水线按项目配置填好，总控只要给需求编号。派出后结束这一轮，等回报把总控叫醒。",
    parameters: DispatchParams,
    execute: async (_id, params: Static<typeof DispatchParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const id = normalizeReqId(params.id);
      const r = store.get(id);
      const config = store.config;
      const role = params.kind ?? (r.phase === "checking" ? "acceptance" : "executor");
      const api = coordinatorApi();
      if (!api)
        return text(
          "这个进程里没有 coordinator 的进程内入口，派不了：改用 session_delegate 工具，参数按 requirement_due 给的填。",
        );
      const context = { sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
      if (role === "acceptance") {
        if (r.status !== "running" || r.phase !== "checking" || r.check?.sessionId) {
          return text(`${id} 现在不该派验收（${oneLine(r)}）。`);
        }
        if (r.check?.dispatchedAt) {
          return text(`${id} 刚派过验收了（会话还没被认领上），不要重复派；等它回报。`);
        }
        const outcome = await api.delegateTask(
          {
            title: id,
            task: acceptanceTask(store, r),
            agent: config.agents.acceptance,
            ...(config.models.bot ? { model: config.models.bot } : {}),
            replyMode: "auto",
            timeoutMs: config.timeouts.acceptanceMs,
          },
          context,
        );
        if (!outcome.ok) return text(`给 ${id} 派验收机器人失败：${outcome.error}`);
        store.update(
          id,
          { who: store.config.agents.coordinator, by: "bot", what: "派出验收机器人" },
          (x) => {
            x.check = {
              at: store.at(),
              attempts: x.check?.attempts ?? 0,
              dispatchedAt: store.at(),
            };
          },
        );
        return text(
          `已为 ${id} 派出验收机器人（会话 ${outcome.sessionId}）。它回报后总控会被叫醒，那时再调用 requirement_due。现在结束这一轮。`,
        );
      }
      if (
        r.status !== "running" ||
        r.phase !== "dispatch" ||
        !r.handover ||
        !r.exec ||
        r.exec.sessionId
      ) {
        return text(`${id} 现在不该派执行（${oneLine(r)}）。`);
      }
      if (r.exec.dispatchedAt) {
        return text(`${id} 刚派过了（执行会话还没被认领上），不要重复派；等它回报。`);
      }
      const outcome = await api.delegateTask(
        {
          title: id,
          task: executorTask(store, r),
          agent: config.agents.executor,
          ...(config.models.executor ? { model: config.models.executor } : {}),
          worktree: { branch: r.exec.branch, sourceBranch: config.mainBranch },
          replyMode: "auto",
          timeoutMs: config.timeouts.executorMs,
        },
        context,
      );
      if (!outcome.ok) return text(`给 ${id} 派执行 Agent 失败：${outcome.error}`);
      store.update(
        id,
        { who: store.config.agents.coordinator, by: "bot", what: "派出执行 Agent" },
        (x) => {
          x.exec!.dispatchedAt = store.at();
        },
      );
      return text(
        `已为 ${id} 派出执行 Agent（会话 ${outcome.sessionId}，隔离空间 ${outcome.projectPath}）。它回报后总控会被叫醒，那时再调用 requirement_due。现在结束这一轮。`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_rework",
    label: "返工",
    description:
      "总控按 requirement_due 的待办把返工要求发给执行 Agent（验收没过、合并有冲突、用户打回、没按要求回报）。返工要求由流水线写好，发出去之后等它新的回报。",
    parameters: ReadParams,
    execute: async (_id, params: Static<typeof ReadParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const who = store.config.agents.coordinator;
      const id = normalizeReqId(params.id);
      const r = store.get(id);
      if (r.status !== "running" || r.phase !== "rework" || !r.exec?.sessionId) {
        return text(`${id} 现在不在返工（${oneLine(r)}）。`);
      }
      const message = reworkMessage(store, r);
      const api = coordinatorApi();
      if (!api) {
        // 没有 coordinator 的进程内入口：退回到让总控自己发
        store.update(id, { who, by: "bot", what: "把返工要求发回执行 Agent" }, (x) => {
          x.exec!.reworkSentAt = store.at();
          x.exec!.silentEnd = false;
        });
        return text(
          [
            "没有进程内入口。用 session_delegate_send 发出去：",
            `targetSessionId: ${r.exec.sessionId}`,
            "message: |",
          ]
            .concat(message.split("\n").map((line) => `  ${line}`))
            .join("\n"),
        );
      }
      const sent = await api.sendToSession(r.exec.sessionId, message, "prompt");
      if (!sent.delivered)
        return text(`返工要求没发出去：执行 Agent 的会话 ${r.exec.sessionId} 已经不在了。`);
      store.update(id, { who, by: "bot", what: "把返工要求发回执行 Agent" }, (x) => {
        x.exec!.reworkSentAt = store.at();
        x.exec!.silentEnd = false;
      });
      return text(
        `返工要求已经发给 ${id} 的执行 Agent。它回报后总控会被叫醒，那时再调用 requirement_due。现在结束这一轮。`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_assign",
    label: "关联会话",
    description:
      "兜底：总控派任务时没带上需求编号，流水线对不上号，用它手工把一个子会话标成这条需求的执行或验收会话。",
    parameters: AssignParams,
    execute: async (_id, params: Static<typeof AssignParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const who = store.config.agents.coordinator;
      const id = normalizeReqId(params.id);
      const r = store.get(id);
      if (params.kind === "executor") {
        if (!r.exec) return text(`${id} 还没有移交文档，谈不上执行会话。`);
        store.update(id, { who, by: "bot", what: "关联执行会话" }, (x) => {
          x.sessions = [...new Set([...(x.sessions ?? []), params.sessionId])];
          x.exec!.sessionId = params.sessionId;
          x.exec!.attempts = (x.exec!.attempts ?? 0) + 1;
          x.exec!.startedAt = store.at();
          x.exec!.worktree = worktreePathFor(ctx.cwd, x.exec!.branch);
          x.phase = "dev";
        });
      } else {
        store.update(id, { who, by: "bot", what: "关联验收会话" }, (x) => {
          x.sessions = [...new Set([...(x.sessions ?? []), params.sessionId])];
          x.check = {
            sessionId: params.sessionId,
            at: store.at(),
            attempts: (x.check?.attempts ?? 0) + 1,
          };
        });
      }
      return text(
        `已把 ${params.sessionId} 标成 ${id} 的${params.kind === "executor" ? "执行" : "验收"}会话。`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_decide",
    label: "记录用户的决定",
    description:
      "用户对一条需求做了决定（验收通过 / 打回 / 取消）时，原样记进需求文档。note 必须是用户的原话，不要改写。",
    parameters: DecideParams,
    execute: async (_id, params: Static<typeof DecideParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      if (!existsSync(store.pathOf(params.id)))
        return text(`找不到需求 ${normalizeReqId(params.id)}。`);
      const r = decide(store, params.id, { what: params.decision, note: params.note });
      return text(
        `已记下：${r.id} ${DECISION_LABEL[params.decision]}${params.note ? `「${params.note}」` : ""}。下一次 requirement_due 会按它处理。`,
      );
    },
  });

  pi.registerTool({
    name: "requirement_release",
    label: "发版巡检",
    description:
      "发版机器人定时巡检：把已完成并合并的需求打成一个新的 tag（多项一起发 = 小版本，单项 = 修订版）。",
    parameters: ReleaseParams,
    execute: async (_id, params: Static<typeof ReleaseParams>, _signal, _onUpdate, ctx) => {
      const store = open(ctx);
      const ready = store.active().filter((r) => r.status === "done" && r.merge);
      if (!ready.length) return text("发版巡检：现在没有待发版的任务。");
      const tag = nextVersion(listTags(store.projectRoot), ready.length);
      const message = [
        tag,
        "",
        ...ready.map((r) => `- ${r.id} ${r.title}`),
        params.notes ? `\n${params.notes}` : "",
      ].join("\n");
      const result = createTag(store.projectRoot, tag, message);
      if (!result.ok) return text(`打 tag ${tag} 失败：${result.stderr}`);
      for (const r of ready) {
        store.update(
          r.id,
          { who: store.config.agents.release, by: "bot", what: `发版 ${tag}` },
          (x) => {
            x.release = tag;
            x.status = "released";
            x.phase = undefined;
          },
        );
      }
      return text(
        `发版巡检：${ready.length} 项任务${ready.length > 1 ? "一起" : "单独"}发版为 ${tag}，已绑定 tag。\n${ready
          .map((r) => `- ${r.id} ${r.title}`)
          .join("\n")}`,
      );
    },
  });
}
