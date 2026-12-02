/**
 * 设置 › 默认空间（第 4 期 K7，照原型 v7 的「默认空间」页）：没选项目时新会话落在哪。
 * 一行一张卡：位置（DefaultSpaceRow：选择 / 手填 / 回缺省）+ 默认项目目录（快速创建用，以前在「项目」页）。
 * 原型里"自动起标题 / 进最近"两个开关在真实产品里没有对应设置，不画。
 */
import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../../../lib/api-client";
import { Button } from "../../primitives/Button";
import { SetCard, SetH2, SetSub, SetText, SetTitle } from "../settings-primitives";
import { DefaultSpaceRow } from "./DefaultSpaceRow";

export function SpaceSection() {
  const { t } = useTranslation("settings");
  return (
    <div data-testid="settings-space">
      <SetTitle>{t("space.title")}</SetTitle>
      <SetSub>{t("space.sub")}</SetSub>
      <DefaultSpaceRow />
      <SetH2>{t("projectSettingsTitle", "项目")}</SetH2>
      <DefaultProjectDirCard />
    </div>
  );
}

function DefaultProjectDirCard() {
  const { t } = useTranslation("settings");
  const [dir, setDir] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiClient
      .call("project.getDefaultProjectDir", {})
      .then((res) => setDir((res.dir as string | null) ?? null))
      .catch(() => setDir(null))
      .finally(() => setLoaded(true));
  }, []);

  const change = async () => {
    setBusy(true);
    try {
      const picked = await apiClient.call("project.browseFolder", { defaultPath: dir ?? undefined });
      if (!("cancelled" in picked)) {
        const next = (picked.path as string) || null;
        if (next) {
          await apiClient.call("project.setDefaultProjectDir", { dir: next });
          setDir(next);
        }
      }
    } catch {
      // Web 模式：browseFolder 返回 cancelled，静默返回
    } finally {
      setBusy(false);
    }
  };

  return (
    <SetCard testId="settings-default-project-dir">
      <SetText
        title={t("defaultProjectDirLabel", "默认项目目录")}
        desc={
          <>
            {t("defaultProjectDirDesc", "快速创建项目时的默认父目录")}
            <span
              className={`mt-1 block break-all text-xs ${dir ? "text-text-secondary" : "text-status-warning"}`}
              data-testid="settings-default-project-dir-value"
            >
              {loaded ? (dir ?? t("defaultProjectDirNotSet", "未设置")) : "…"}
            </span>
            <span className="mt-0.5 block">{t("defaultProjectDirWebHint", "Web 模式下请到「快速创建」面板设置此目录。")}</span>
          </>
        }
      />
      <Button variant="secondary" size="sm" disabled={busy || !loaded} onClick={() => void change()}>
        <FolderOpen className="h-3.5 w-3.5" />
        {dir ? t("defaultProjectDirChange", "更改") : t("defaultProjectDirSet", "设置")}
      </Button>
    </SetCard>
  );
}
