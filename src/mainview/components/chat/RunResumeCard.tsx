import { memo } from "react";
import { RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";

import { normalizeRunResumeData, runResumeCapsuleText } from "./run-resume";

interface RunResumeCardProps {
  data: unknown;
}

/**
 * 「续跑」标记的紧凑胶囊（`run_resume` custom 消息）：一轮运行被中断后续跑时
 * 由 runtime 追加，只读展示——不折叠、不参与选择。样式对齐 ModelSwitchCard。
 */
export const RunResumeCard = memo(function RunResumeCard({ data }: RunResumeCardProps) {
  const { t } = useTranslation("chat");
  const normalized = normalizeRunResumeData(data);
  const { titleKey, reasonKey, reasonValues } = runResumeCapsuleText(normalized);

  return (
    <div className="flex justify-center py-0.5">
      <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border-primary bg-bg-secondary px-3 py-1 text-xs text-text-secondary">
        <RotateCcw className="h-3 w-3 shrink-0 text-accent" aria-hidden />
        <span className="shrink-0 font-medium">{t(titleKey)}</span>
        {reasonKey && (
          <span className="min-w-0 truncate text-text-tertiary">
            {t(reasonKey, reasonValues ?? {})}
          </span>
        )}
      </div>
    </div>
  );
});
