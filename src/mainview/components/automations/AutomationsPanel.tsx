/**
 * 自动化面板（第 3 期 PR-F）：loop-scheduler 的定时任务一览 + 新建 / 编辑，占满工作区面板页签。
 *
 * loop 是全局的（settings.json `loopScheduler.loops`），由"当前打开的会话"当调度器执行、把 prompt 投进那个会话
 * （和侧栏的 AutomationsSegment 同一套 use-loop-store）。这里比侧栏多的是：新建 / 编辑表单（名称 · 周期 + 预设 ·
 * 提示词 · 投递方式）、每个任务的下次 / 上次 / 次数 / 上次错误、打开会话。
 */
import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { LoopConfig, LoopStatus } from "../../../shared/modules/loop-scheduler";
import { describeCron } from "../../lib/cron-describe";
import { formatAbsoluteTime } from "../../lib/relative-time";
import { useLoopStore } from "../../stores/use-loop-store";
import { useWorkspaceTabsStore } from "../../stores/use-workspace-tabs-store";
import { ConfirmDialog } from "../explorer/ConfirmDialog";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";

interface AutomationsPanelProps {
  /** 用来跑 loop-scheduler channel 的会话；没有任何会话时为 null */
  carrierSessionId: string | null;
}

type DeliverAs = LoopConfig["deliverAs"];

interface FormState {
  id: string | null;
  name: string;
  cron: string;
  prompt: string;
  deliverAs: DeliverAs;
}

const EMPTY_FORM: FormState = { id: null, name: "", cron: "*/5 * * * *", prompt: "", deliverAs: "followUp" };

/** 周期预设：值就是 cron */
const PRESETS: Array<{ key: string; cron: string }> = [
  { key: "every5m", cron: "*/5 * * * *" },
  { key: "every15m", cron: "*/15 * * * *" },
  { key: "hourly", cron: "0 * * * *" },
  { key: "daily", cron: "0 9 * * *" },
  { key: "weekdays", cron: "0 9 * * 1-5" },
];

export function useCronLabel() {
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
        return t("automation.cron.weekly", { time: d.time, weekday: t(`automation.weekday.${d.weekday}`) });
      case "monthly":
        return t("automation.cron.monthly", { time: d.time, day: d.day });
      default:
        return t("automation.cron.raw", { cron: d.cron });
    }
  };
}

/** 任务现在处于哪种状态：正在跑 / 正常 / 上次失败 / 已暂停 */
export function automationStatusOf(loop: LoopConfig, status: LoopStatus | undefined): "live" | "ok" | "fail" | "off" {
  if (!loop.enabled) return "off";
  if (status?.isRunning) return "live";
  if (status?.lastError) return "fail";
  return "ok";
}

export function AutomationsPanel({ carrierSessionId }: AutomationsPanelProps) {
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
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<LoopConfig | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (carrierSessionId) void useLoopStore.getState().load(carrierSessionId);
  }, [carrierSessionId]);

  const rows = useMemo(() => {
    const byId = new Map((statuses ?? []).map((s) => [s.id, s] as const));
    return (loops ?? []).map((loop) => ({ loop, status: byId.get(loop.id) }));
  }, [loops, statuses]);

  // 行上的暂停 / 删除：失败要让人看见（删除是乐观更新，扩展拒绝时行已经没了）
  const runAction = async (action: Promise<unknown>) => {
    setActionError(null);
    try {
      await action;
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : String(err));
    }
  };

  const openSession = () => {
    if (carrierSessionId) useWorkspaceTabsStore.getState().activateChat(carrierSessionId);
  };

  const submit = async () => {
    if (!form || !carrierSessionId) return;
    if (!form.name.trim()) {
      setError(t("automation.form.nameRequired"));
      return;
    }
    if (!form.cron.trim()) {
      setError(t("automation.form.cronRequired"));
      return;
    }
    if (!form.prompt.trim()) {
      setError(t("automation.form.promptRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    const store = useLoopStore.getState();
    try {
      const payload = {
        name: form.name.trim(),
        cron: form.cron.trim(),
        prompt: form.prompt.trim(),
        deliverAs: form.deliverAs,
      };
      if (form.id) await store.update(carrierSessionId, form.id, payload);
      else await store.create(carrierSessionId, payload);
      setForm(null);
    } catch (err) {
      // 扩展的拒绝文案原样给用户（"无效的 cron 表达式: …"）
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4"
      data-testid="automation-panel"
    >
      {/* 原型 .set-h / .set-sub：18px 标题 + 一行三级灰说明（第 4 期 K5；页签条的那行标题没了，这里补上） */}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="m-0 text-lg font-semibold tracking-tight text-text-primary">
            {t("sidebar:workspace.panel.automations")}
          </h2>
          <p className="m-0 text-[13px] text-text-tertiary">
            {rows.length > 0 ? t("automation.count", { count: rows.length }) : t("automation.hint")}
          </p>
        </div>
        <Button
          variant="primary"
          size="sm"
          leadingIcon={<Plus className="h-3.5 w-3.5" />}
          data-testid="automation-new"
          disabled={!carrierSessionId}
          onClick={() => {
            setError(null);
            setForm(EMPTY_FORM);
          }}
        >
          {t("automation.create")}
        </Button>
      </div>

      {!carrierSessionId && (
        <div className="rounded-lg border border-border-primary bg-bg-elevated px-3 py-4 text-[13px] text-text-tertiary">
          {t("automation.noSession")}
        </div>
      )}

      {form && (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border-primary bg-bg-elevated p-4"
          data-testid="automation-form"
        >
          <div className="text-sm font-medium text-text-primary">
            {form.id ? t("automation.form.editTitle") : t("automation.form.newTitle")}
          </div>
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("automation.form.name")}</span>
            <input
              data-testid="automation-form-name"
              value={form.name}
              autoFocus
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className="min-h-9 rounded-md border border-border-secondary bg-bg-primary px-2.5 text-sm text-text-primary focus:border-border-focus focus:outline-none"
              placeholder={t("automation.form.namePlaceholder")}
            />
          </label>
          <div className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("automation.form.schedule")}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  data-testid={`automation-preset-${preset.key}`}
                  aria-pressed={form.cron.trim() === preset.cron}
                  onClick={() => setForm({ ...form, cron: preset.cron })}
                  className={`min-h-8 rounded-full border px-2.5 text-xs transition-colors ${
                    form.cron.trim() === preset.cron
                      ? "border-accent bg-accent/10 text-accent"
                      : "border-border-secondary bg-bg-primary text-text-secondary hover:text-text-primary"
                  }`}
                >
                  {cronLabel(preset.cron)}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                data-testid="automation-form-cron"
                value={form.cron}
                spellCheck={false}
                onChange={(e) => setForm({ ...form, cron: e.target.value })}
                className="min-h-9 w-44 rounded-md border border-border-secondary bg-bg-primary px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
              />
              <span className="min-w-0 flex-1 truncate text-xs text-text-tertiary" data-testid="automation-form-cron-desc">
                {cronLabel(form.cron.trim())}
              </span>
            </div>
          </div>
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("automation.form.prompt")}</span>
            <textarea
              data-testid="automation-form-prompt"
              value={form.prompt}
              rows={4}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              className="min-h-24 resize-y rounded-md border border-border-secondary bg-bg-primary px-2.5 py-2 text-sm text-text-primary focus:border-border-focus focus:outline-none"
              placeholder={t("automation.form.promptPlaceholder")}
            />
          </label>
          <div className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("automation.form.deliver")}</span>
            <div className="flex gap-1.5" role="radiogroup" aria-label={t("automation.form.deliver")}>
              {(["followUp", "steer"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={form.deliverAs === mode}
                  data-testid={`automation-form-deliver-${mode}`}
                  onClick={() => setForm({ ...form, deliverAs: mode })}
                  className={`flex min-h-9 items-center gap-2 rounded-md border px-3 text-left transition-colors ${
                    form.deliverAs === mode
                      ? "border-accent bg-accent/10"
                      : "border-border-secondary bg-bg-primary hover:text-text-primary"
                  }`}
                >
                  <span className="text-sm text-text-primary">{t(`automation.deliver.${mode}`)}</span>
                  <span className="text-xs text-text-tertiary">{t(`automation.deliverHint.${mode}`)}</span>
                </button>
              ))}
            </div>
          </div>
          {error && (
            <div className="flex items-start gap-1.5 text-xs text-status-error" data-testid="automation-form-error">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" data-testid="automation-form-cancel" onClick={() => setForm(null)}>
              {t("automation.form.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={saving}
              data-testid="automation-form-save"
              onClick={() => void submit()}
            >
              {t("automation.form.save")}
            </Button>
          </div>
        </div>
      )}

      {carrierSessionId && !loading && rows.length === 0 && !form && (
        // 原型 .empty-pane：图标 + 一句话，不画虚线框
        <div className="flex flex-col items-center justify-center gap-2 py-14 text-[13px] text-text-tertiary">
          <CalendarClock className="h-6 w-6" />
          <span>{t("automation.empty")}</span>
        </div>
      )}

      {actionError && (
        <div className="flex items-start gap-1.5 rounded-md border border-status-error/40 bg-status-error/10 px-3 py-2 text-xs text-status-error" data-testid="automation-panel-error-banner">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      <div className="flex flex-col gap-2" data-testid="automation-panel-list">
        {rows.map(({ loop, status }) => {
          const kind = automationStatusOf(loop, status);
          const Icon =
            kind === "live" ? Loader2 : kind === "fail" ? AlertCircle : kind === "off" ? Pause : CheckCircle2;
          const iconClass =
            kind === "live"
              ? "text-status-info"
              : kind === "fail"
                ? "text-status-error"
                : kind === "off"
                  ? "text-text-tertiary"
                  : "text-status-success";
          const badgeClass =
            kind === "live"
              ? "bg-status-info/15 text-status-info"
              : kind === "fail"
                ? "bg-status-error/15 text-status-error"
                : kind === "off"
                  ? "bg-surface-dim text-text-tertiary"
                  : "bg-status-success/15 text-status-success";
          const badgeText =
            kind === "live"
              ? t("automation.status.live")
              : kind === "fail"
                ? t("automation.status.fail")
                : kind === "off"
                  ? t("automation.status.off")
                  : t("automation.status.ok");
          return (
            <div
              key={loop.id}
              className="flex items-start gap-3 rounded-xl border border-border-primary bg-bg-elevated px-3 py-2.5"
              data-testid={`automation-panel-row-${loop.id}`}
              data-enabled={loop.enabled ? "true" : "false"}
              data-state={kind}
            >
              <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconClass} ${kind === "live" ? "animate-spin" : ""}`} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary" title={loop.name}>
                    {loop.name}
                  </span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badgeClass}`}>
                    {badgeText}
                  </span>
                </div>
                <div className="truncate text-xs text-text-secondary">{cronLabel(loop.cron)}</div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-text-tertiary">
                  <span>{t("automation.runs", { count: status?.runCount ?? 0 })}</span>
                  {status?.nextRun && (
                    <span>{t("automation.nextRun", { time: formatAbsoluteTime(status.nextRun) })}</span>
                  )}
                  {status?.lastRun && (
                    <span>{t("automation.lastRun", { time: formatAbsoluteTime(status.lastRun) })}</span>
                  )}
                  <span>{t(`automation.deliver.${loop.deliverAs}`)}</span>
                </div>
                {status?.lastError && (
                  <div className="mt-1 break-words text-xs text-status-error" data-testid={`automation-panel-error-${loop.id}`}>
                    {status.lastError}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  size="sm"
                  label={t("automation.openSession")}
                  data-testid={`automation-panel-open-${loop.id}`}
                  onClick={openSession}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                </IconButton>
                <IconButton
                  size="sm"
                  label={loop.enabled ? t("automation.pause") : t("automation.resume")}
                  data-testid={`automation-panel-toggle-${loop.id}`}
                  onClick={() =>
                    carrierSessionId &&
                    void runAction(useLoopStore.getState().toggle(carrierSessionId, loop.id, !loop.enabled))
                  }
                >
                  {loop.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                </IconButton>
                <IconButton
                  size="sm"
                  label={t("automation.edit")}
                  data-testid={`automation-panel-edit-${loop.id}`}
                  onClick={() => {
                    setError(null);
                    setForm({
                      id: loop.id,
                      name: loop.name,
                      cron: loop.cron,
                      prompt: loop.prompt,
                      deliverAs: loop.deliverAs,
                    });
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </IconButton>
                <IconButton
                  size="sm"
                  label={t("common:delete", { ns: "common" })}
                  data-testid={`automation-panel-delete-${loop.id}`}
                  onClick={() => setPendingDelete(loop)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            </div>
          );
        })}
      </div>

      {pendingDelete && carrierSessionId && (
        <ConfirmDialog
          title={t("common:delete", { ns: "common" })}
          message={t("automation.deleteConfirm", { name: pendingDelete.name })}
          onConfirm={() => {
            const id = pendingDelete.id;
            setPendingDelete(null);
            void runAction(useLoopStore.getState().remove(carrierSessionId, id));
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
