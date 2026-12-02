/**
 * 设置 › 档位 Fast / Pro / Max（第 4 期 K7，照原型 v7 的「档位」页）：三张并排的档位卡，每张一个模型下拉；
 * 作用范围那卡说清"只有两层：全局默认 + 会话覆盖"。保存逻辑照旧（`saveGlobalTierModels`）。
 */
import { type ComponentType, useCallback, useEffect, useState } from "react";
import { AlertTriangle, Brain, CheckCircle2, Target, Zap } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSessionStore } from "../../../stores/use-session-store";
import { TIER_KEYS, useTierStore, type TierKey } from "../../../stores/use-tier-store";
import { ModelPickerButton } from "../../model-picker/ModelPickerButton";
import { Button } from "../../primitives/Button";
import { useAsyncGuard } from "../../../hooks/use-async-guard";
import { SetCard, SetH2, SetSub, SetText, SetTitle } from "../settings-primitives";

export const TIER_ICONS: Record<TierKey, ComponentType<{ className?: string }>> = {
  fast: Zap,
  pro: Target,
  max: Brain,
};

type TierSaveMessage = { type: "success" | "error"; text: string };

export function TiersSection() {
  const { t } = useTranslation("settings");
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const availableModels = useSessionStore((s) => s.availableModels);
  const fetchModelState = useSessionStore((s) => s.fetchModelState);

  const effectiveTierModels = useTierStore((s) => s.globalDefaults);
  const fetchTierConfig = useTierStore((s) => s.fetchTierConfig);
  const saveGlobalTierModels = useTierStore((s) => s.saveGlobalTierModels);
  const [localTierModels, setLocalTierModels] = useState<Record<string, string>>({});
  const [tierSaving, setTierSaving] = useState(false);
  const [tierSaveMessage, setTierSaveMessage] = useState<TierSaveMessage | null>(null);

  useEffect(() => {
    if (!sessionId) return;
    fetchTierConfig(sessionId);
    fetchModelState(sessionId);
  }, [sessionId, fetchTierConfig, fetchModelState]);

  useEffect(() => {
    setLocalTierModels({ ...effectiveTierModels });
  }, [effectiveTierModels]);

  const [handleSaveTierConfig, isSavingTierConfig] = useAsyncGuard(
    useCallback(async () => {
      setTierSaveMessage(null);
      if (!sessionId) {
        setTierSaveMessage({ type: "error", text: t("tierSaveNoSession") });
        return;
      }
      setTierSaving(true);
      try {
        await saveGlobalTierModels(sessionId, localTierModels);
        setTierSaveMessage({ type: "success", text: t("tierSaveSuccess") });
      } catch {
        setTierSaveMessage({ type: "error", text: t("tierSaveFailed") });
      } finally {
        setTierSaving(false);
      }
    }, [sessionId, localTierModels, saveGlobalTierModels, t]),
  );

  const tierLabels: Record<TierKey, string> = {
    fast: t("tierFast"),
    pro: t("tierPro"),
    max: t("tierMax"),
  };
  const tierDescriptions: Record<TierKey, string> = {
    fast: t("tiers.fastDesc"),
    pro: t("tiers.proDesc"),
    max: t("tiers.maxDesc"),
  };

  return (
    <div data-testid="settings-tiers">
      <SetTitle>{t("tiers.title")}</SetTitle>
      <SetSub>{t("tiers.sub")}</SetSub>

      <div className="grid gap-2.5 sm:grid-cols-3">
        {TIER_KEYS.map((tier) => {
          const Icon = TIER_ICONS[tier];
          return (
            <div
              key={tier}
              className="rounded-xl border border-border-primary bg-bg-elevated p-3"
              data-testid={`settings-tier-${tier}`}
            >
              <div className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-text-primary">
                <Icon className="h-3.5 w-3.5 text-text-tertiary" />
                {tierLabels[tier]}
              </div>
              <div className="mb-2 text-xs text-text-tertiary">{tierDescriptions[tier]}</div>
              <ModelPickerButton
                models={availableModels}
                value={localTierModels[tier] ?? ""}
                onChange={(v) => {
                  setTierSaveMessage(null);
                  setLocalTierModels((prev) => ({ ...prev, [tier]: v }));
                }}
                placeholder={t("tierConfigDefault", "默认")}
                placement="down"
              />
            </div>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {tierSaveMessage && (
          <div
            className={`mr-auto flex min-h-8 min-w-0 items-center gap-1.5 text-xs ${
              tierSaveMessage.type === "success" ? "text-status-success" : "text-status-error"
            }`}
            role="status"
          >
            {tierSaveMessage.type === "success" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0">{tierSaveMessage.text}</span>
          </div>
        )}
        <Button
          size="sm"
          variant="primary"
          onClick={handleSaveTierConfig}
          loading={tierSaving}
          disabled={isSavingTierConfig}
          data-testid="settings-tier-save"
        >
          {t("saveTier")}
        </Button>
      </div>

      <SetH2>{t("tiers.scopeTitle")}</SetH2>
      <SetCard>
        <SetText title={t("tiers.scope")} desc={t("tiers.scopeDesc")} />
      </SetCard>
    </div>
  );
}
