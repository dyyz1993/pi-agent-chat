/**
 * 设置 › 模型（第 4 期 K7，照原型 v7 的「模型」页）：全局默认 + 可用模型表 + 认证 + 重试。
 * 原型是假数据；这里每一块都对应真实数据源：
 *  - 全局默认 = 档位里的 Pro（`tierModels.pro`，见 use-tier-store），本页只展示，改在「档位」页；
 *  - 可用模型 = `agent.getAvailableModels`（需要会话）；
 *  - 认证：界面不读 auth.json 的内容、不显示密钥——没有"哪些提供商已配置"的 RPC，所以只说明位置；
 *  - 重试是模型请求失败后的策略，归在本页一小节（以前是单独一页）。
 */
import { useTranslation } from "react-i18next";
import { Pin } from "lucide-react";
import { SetCard, SetH2, SetNote, SetSub, SetTable, SetText, SetTitle } from "../settings-primitives";
import { RetrySection } from "./RetrySection";

interface ModelRow {
  provider: string;
  id: string;
  name: string;
}

export function ModelsSection({
  sessionId,
  availableModels,
  proModelLabel,
  onGoTiers,
}: {
  sessionId: string | null;
  availableModels: ModelRow[];
  /** 档位 Pro 当前绑的模型显示名（没绑 = 空） */
  proModelLabel: string;
  onGoTiers: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div data-testid="settings-models">
      <SetTitle>{t("models.title")}</SetTitle>
      <SetSub>{t("models.sub")}</SetSub>

      <SetH2>{t("models.defaultTitle")}</SetH2>
      <SetCard testId="settings-global-default">
        <SetText title={t("models.globalDefault")} desc={t("models.globalDefaultDesc")} />
        <button
          type="button"
          onClick={onGoTiers}
          data-testid="settings-global-default-change"
          className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-border-secondary bg-bg-elevated px-2.5 text-xs text-text-primary transition-colors hover:bg-bg-tertiary"
        >
          <span className="font-mono">{proModelLabel || t("models.noDefault")}</span>
        </button>
      </SetCard>

      <SetH2>{t("models.availableTitle", { count: availableModels.length })}</SetH2>
      {!sessionId ? (
        <SetNote>{t("models.needsSession")}</SetNote>
      ) : availableModels.length === 0 ? (
        <SetNote>{t("models.noModels")}</SetNote>
      ) : (
        <SetTable
          testId="settings-available-models"
          head={[t("models.colProvider"), t("models.colModel"), t("models.colName")]}
          rows={availableModels.map((m) => [
            <span key="p" className="text-text-secondary">
              {m.provider}
            </span>,
            <span key="m" className="font-mono text-xs">
              {m.id}
            </span>,
            <span key="n" className="text-text-secondary">
              {m.name}
            </span>,
          ])}
        />
      )}
      <div className="mt-2">
        <SetNote>
          <Pin className="mr-1 inline h-3 w-3 align-[-2px]" />
          {t("models.pinNote")}
        </SetNote>
      </div>

      <SetH2>{t("models.authTitle")}</SetH2>
      <SetCard>
        <SetText title={t("models.authFile")} desc={t("models.authDesc")} />
      </SetCard>

      <RetrySection sessionId={sessionId} />
    </div>
  );
}
