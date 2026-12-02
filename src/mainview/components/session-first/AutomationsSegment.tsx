/**
 * 侧栏第四段「自动化」（会话优先侧栏，2026-12-01 第 1 期 PR-B）：loop-scheduler 的定时任务一览。
 *
 * loop 是全局的（settings.json 的 loopScheduler.loops，不挂在某个会话上），由"当前打开的那个会话"
 * 当调度器执行、把 prompt 投进那个会话。所以这里只需要一个会话来跑 channel：
 * 当前会话，没有（首页）就用最近的一个。开关 / 删除走 use-loop-store（它会持久化 + reload）。
 * 新建仍在状态面板的 Loop 段（第 3 期再整段搬过来）；首页上没有状态面板就只看不建。
 */
import { useEffect, useState } from "react";
import { Clock, History, Loader2, Pause, Play, Plus, Repeat, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LoopConfig, LoopStatus } from "../../../shared/modules/loop-scheduler";
import { describeCron } from "../../lib/cron-describe";
import { formatAbsoluteTime } from "../../lib/relative-time";
import { useLoopStore } from "../../stores/use-loop-store";
import { ConfirmDialog } from "../explorer/ConfirmDialog";
import { IconButton } from "../primitives/IconButton";

interface AutomationsSegmentProps {
  /** 用来跑 loop-scheduler channel 的会话；没有任何会话时为 null */
  carrierSessionId: string | null;
  /** 聊天视图里：跳到状态面板的 Loop 段新建 */
  onCreate?: () => void;
}

function useCronLabel() {
  const { t } = useTranslation("home");
  return (cron: string): string => {
    const d = describeCron(cron);
    switch (d.key) {
      case "everyMinutes":
        return t("automation.cron.everyMinutes", { minutes: d.minutes });
      case "everyHours":
        return t("automation.cron.everyHours", { hours: d.hours, minute: d.minute });
      case "hourlyAt":
        return t("automation.cron.hourlyAt", { minute: d.minute });
      case "daily":
        return t("automation.cron.daily", { time: d.time });
      case "weekdays":
        return t("automation.cron.weekdays", { time: d.time });
      case "weekly":
        return t("automation.cron.weekly", {
          time: d.time,
          weekday: t(`automation.weekday.${d.weekday}`),
        });
      case "monthly":
        return t("automation.cron.monthly", { time: d.time, day: d.day });
      default:
        return t("automation.cron.raw", { cron: d.cron });
    }
  };
}

export function AutomationsSegment({ carrierSessionId, onCreate }: AutomationsSegmentProps) {
  const { t } = useTranslation("home");
  const cronLabel = useCronLabel();
  const loops = useLoopStore((s) =>
    carrierSessionId ? s.configsBySession[carrierSessionId] : undefined,
  );
  const statuses = useLoopStore((s) =>
    carrierSessionId ? s.statusBySession[carrierSessionId] : undefined,
  );
  const loading = useLoopStore((s) =>
    carrierSessionId ? Boolean(s.loadingBySession[carrierSessionId]) : false,
  );
  const [pendingDelete, setPendingDelete] = useState<LoopConfig | null>(null);

  useEffect(() => {
    if (carrierSessionId) void useLoopStore.getState().load(carrierSessionId);
  }, [carrierSessionId]);

  const statusOf = (id: string): LoopStatus | undefined => statuses?.find((s) => s.id === id);

  return (
    <div className="flex flex-col gap-1 px-1.5 pb-2" data-testid="sidebar-automations">
      <div className="flex items-center justify-between px-1 pb-1 pt-0.5">
        <span className="text-xs text-text-tertiary">
          {loops && loops.length > 0
            ? t("automation.count", { count: loops.length })
            : t("automation.hint")}
        </span>
        {onCreate && (
          <button
            type="button"
            onClick={onCreate}
            className="inline-flex min-h-[32px] items-center gap-1 rounded-md px-1.5 text-xs text-accent hover:bg-accent/10 sm:min-h-0 sm:py-0.5"
            data-testid="automation-create"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("automation.create")}
          </button>
        )}
      </div>

      {!carrierSessionId && (
        <div className="px-1 py-2 text-xs text-text-tertiary">{t("automation.noSession")}</div>
      )}
      {carrierSessionId && !loading && (loops?.length ?? 0) === 0 && (
        <div className="px-1 py-2 text-xs text-text-tertiary">{t("automation.empty")}</div>
      )}

      {carrierSessionId &&
        loops?.map((loop) => {
          const status = statusOf(loop.id);
          const carrier = carrierSessionId;
          // 状态不写字，用颜色 + 图标：在跑 = info 色 + 转圈，启用 = success 色，暂停 = 灰；文字放进 title
          const stateLabel = status?.isRunning
            ? t("automation.runningNow")
            : loop.enabled
              ? t("automation.enabled")
              : t("automation.paused");
          const iconTone = status?.isRunning
            ? "bg-status-info/15 text-status-info"
            : loop.enabled
              ? "bg-status-success/15 text-status-success"
              : "bg-surface-dim text-text-tertiary";
          const runsLabel = t("automation.runs", { count: status?.runCount ?? 0 });
          const lastRunLabel = status?.lastRun
            ? t("automation.lastRun", { time: formatAbsoluteTime(status.lastRun) })
            : "";
          return (
            <div
              key={loop.id}
              className="flex items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-bg-tertiary"
              data-testid={`automation-row-${loop.id}`}
              data-enabled={loop.enabled ? "true" : "false"}
              data-running={status?.isRunning ? "true" : undefined}
              title={[stateLabel, runsLabel, lastRunLabel].filter(Boolean).join(" · ")}
            >
              <span
                className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md ${iconTone}`}
                data-testid={`automation-state-${loop.id}`}
              >
                {status?.isRunning ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Repeat className="h-3 w-3" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-text-primary">{loop.name}</span>
                {/* 周期 · 下次：标签换成图标，跑过几次 / 上次什么时候放进整行的 title */}
                <span className="flex min-w-0 items-center gap-2 text-xs text-text-tertiary">
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <Repeat className="h-3 w-3 shrink-0" />
                    <span className="truncate">{cronLabel(loop.cron)}</span>
                  </span>
                  {status?.nextRun && (
                    <span className="inline-flex shrink-0 items-center gap-1" data-testid={`automation-next-${loop.id}`}>
                      <Clock className="h-3 w-3" />
                      {formatAbsoluteTime(status.nextRun)}
                    </span>
                  )}
                  {(status?.runCount ?? 0) > 0 && (
                    <span className="inline-flex shrink-0 items-center gap-1">
                      <History className="h-3 w-3" />
                      {status?.runCount}
                    </span>
                  )}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  size="sm"
                  label={loop.enabled ? t("automation.pause") : t("automation.resume")}
                  onClick={() =>
                    void useLoopStore.getState().toggle(carrier, loop.id, !loop.enabled)
                  }
                  data-testid={`automation-toggle-${loop.id}`}
                >
                  {loop.enabled ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                </IconButton>
                <IconButton
                  size="sm"
                  label={t("common:delete", { ns: "common" })}
                  onClick={() => setPendingDelete(loop)}
                  data-testid={`automation-delete-${loop.id}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconButton>
              </span>
            </div>
          );
        })}

      {pendingDelete && carrierSessionId && (
        <ConfirmDialog
          title={t("common:delete", { ns: "common" })}
          message={t("automation.deleteConfirm", { name: pendingDelete.name })}
          onConfirm={() => {
            const id = pendingDelete.id;
            setPendingDelete(null);
            void useLoopStore.getState().remove(carrierSessionId, id);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
