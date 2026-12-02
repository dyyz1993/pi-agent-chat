/**
 * 设置 › 模型 › 自动重试（第 4 期 K7 从单独一页并进模型页）：模型请求失败后的重试策略。
 * 配置经 `agent.setSettings` 写到运行时 settings.json 的 `retry` 键；退避时间表按指数算出来给人看。
 */
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../../../lib/api-client";
import { RETRY_DEFAULTS, useRetryConfigStore } from "../../../stores/use-settings-store";
import { DropdownSelect } from "../../primitives";
import { SetCard, SetH2, SetNote, SetSwitch, SetText } from "../settings-primitives";

const RETRY_OPTIONS = [1, 3, 5, 8, 10, 15, 20].map((value) => ({ value, label: String(value) }));
const BASE_DELAY_OPTIONS = [
  [5000, "5s"],
  [10000, "10s"],
  [15000, "15s"],
  [30000, "30s"],
  [60000, "60s"],
  [120000, "120s"],
].map(([value, label]) => ({ value: value as number, label: label as string }));
const MAX_DELAY_OPTIONS = [
  [60000, "1min"],
  [300000, "5min"],
  [600000, "10min"],
  [900000, "15min"],
  [1800000, "30min"],
  [3600000, "60min"],
].map(([value, label]) => ({ value: value as number, label: label as string }));

export interface RetryConfig {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec}s`;
  const min = sec / 60;
  if (min < 60) return `${Math.round(min * 10) / 10}min`;
  const hr = min / 60;
  return `${Math.round(hr * 10) / 10}h`;
}

export function backoffSteps(config: RetryConfig): string[] {
  const steps: string[] = [];
  for (let i = 1; i <= config.maxRetries; i++) {
    steps.push(`#${i}: ${formatMs(Math.min(config.baseDelayMs * Math.pow(2, i - 1), config.maxDelayMs))}`);
  }
  return steps;
}

export function RetrySection({ sessionId }: { sessionId: string | null }) {
  const { t } = useTranslation("settings");
  const retryConfig = useRetryConfigStore();
  const setRetryConfig = useRetryConfigStore((s) => s.setRetryConfig);

  // 运行时已有的 retry 配置：有会话才读得到（没会话时显示的是本地缺省）
  useEffect(() => {
    if (!sessionId) return;
    apiClient
      .call("agent.getSettings", { sessionId })
      .then((raw) => {
        const retry = (raw as Record<string, unknown>)?.retry as Partial<RetryConfig> | undefined;
        if (retry) {
          setRetryConfig({
            enabled: retry.enabled ?? RETRY_DEFAULTS.enabled,
            maxRetries: retry.maxRetries ?? RETRY_DEFAULTS.maxRetries,
            baseDelayMs: retry.baseDelayMs ?? RETRY_DEFAULTS.baseDelayMs,
            maxDelayMs: retry.maxDelayMs ?? RETRY_DEFAULTS.maxDelayMs,
          });
        }
      })
      .catch(() => {});
  }, [sessionId, setRetryConfig]);

  const persistRetry = useCallback(
    (patch: Partial<RetryConfig>) => {
      if (!sessionId) return;
      setRetryConfig(patch);
      const merged = { ...retryConfig, ...patch };
      apiClient
        .call("agent.setSettings", {
          sessionId,
          settings: {
            retry: {
              enabled: merged.enabled,
              maxRetries: merged.maxRetries,
              baseDelayMs: merged.baseDelayMs,
              maxDelayMs: merged.maxDelayMs,
            },
          },
        })
        .catch(() => {});
    },
    [sessionId, retryConfig, setRetryConfig],
  );

  const steps = backoffSteps(retryConfig);

  return (
    <div data-testid="retry-section">
      <SetH2>{t("retryTitle")}</SetH2>
      <SetCard testId="retry-enabled-row">
        <SetText title={t("retryEnabled")} desc={t("retryEnabledDesc")} />
        <SetSwitch
          testId="retry-enabled-toggle"
          label={t("retryEnabled")}
          checked={retryConfig.enabled}
          onChange={() => persistRetry({ enabled: !retryConfig.enabled })}
        />
      </SetCard>
      <SetCard>
        <SelectRow
          label={t("retryMaxRetries")}
          desc={t("retryMaxRetriesDesc")}
          value={retryConfig.maxRetries}
          options={RETRY_OPTIONS}
          onChange={(v) => persistRetry({ maxRetries: v })}
        />
      </SetCard>
      <SetCard>
        <SelectRow
          label={t("retryBaseDelay")}
          desc={t("retryBaseDelayDesc")}
          value={retryConfig.baseDelayMs}
          options={BASE_DELAY_OPTIONS}
          onChange={(v) => persistRetry({ baseDelayMs: v })}
        />
      </SetCard>
      <SetCard>
        <SelectRow
          label={t("retryMaxDelay")}
          desc={t("retryMaxDelayDesc")}
          value={retryConfig.maxDelayMs}
          options={MAX_DELAY_OPTIONS}
          onChange={(v) => persistRetry({ maxDelayMs: v })}
        />
      </SetCard>
      {retryConfig.enabled && retryConfig.maxRetries > 0 ? (
        <div data-testid="retry-backoff-preview" className="mb-1.5 px-1 py-2">
          <div className="mb-1 flex items-center justify-between text-xs text-text-tertiary">
            <span>{t("retryPreview")}</span>
            <span>{t("retryTotal")}: {formatMs(backoffTotalMs(retryConfig))}</span>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs text-text-tertiary">
            {steps.map((s) => (
              <span key={s}>{s}</span>
            ))}
          </div>
        </div>
      ) : null}
      {!sessionId ? <SetNote>{t("retryNeedsSession")}</SetNote> : null}
    </div>
  );
}

export function backoffTotalMs(config: RetryConfig): number {
  let totalMs = 0;
  for (let i = 1; i <= config.maxRetries; i++) {
    totalMs += Math.min(config.baseDelayMs * Math.pow(2, i - 1), config.maxDelayMs);
  }
  return totalMs;
}

function SelectRow<T extends number>({
  label,
  desc,
  value,
  options,
  onChange,
}: {
  label: string;
  desc: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <>
      <SetText title={label} desc={desc} />
      <DropdownSelect
        value={String(value)}
        onChange={(next) => onChange(Number(next) as T)}
        ariaLabel={label}
        className="h-7 w-auto text-[12px]"
        options={options.map((opt) => ({ value: String(opt.value), label: opt.label }))}
      />
    </>
  );
}
