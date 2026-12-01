/**
 * 设置 › 项目 › 默认空间根目录（第 3 期 PR-G）。
 * 没选项目时新会话落在 `<根目录>/<日期>/`；根目录缺省 `~/pi-space`，`project.getDefaultSpaceDir` / `setDefaultSpaceDir`
 * 一直有 RPC、之前界面上没入口。空 = 回到缺省；相对路径按家目录解析（服务端 resolveDefaultSpaceDir）。
 */
import { useEffect, useState } from "react";
import { FolderOpen, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../../../lib/api-client";
import { Button } from "../../primitives/Button";

export function DefaultSpaceRow() {
  // 通用按钮文案（取消 / 保存）在 common 命名空间——这版 react-i18next 给数组命名空间只绑第一个，要写全名
  const { t } = useTranslation("settings");
  const [configured, setConfigured] = useState<string | null>(null);
  const [resolved, setResolved] = useState<string>("");
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .call("project.getDefaultSpaceDir", {})
      .then((res) => {
        if (cancelled) return;
        setConfigured(res.dir ?? null);
        setResolved(res.resolved ?? "");
      })
      .catch(() => {
        // 读不到就按"未设置"显示，不弹错
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async (dir: string) => {
    setSaving(true);
    setError(null);
    try {
      const res = await apiClient.call("project.setDefaultSpaceDir", { dir });
      const fresh = await apiClient.call("project.getDefaultSpaceDir", {});
      setConfigured(fresh.dir ?? null);
      setResolved(res.resolved ?? fresh.resolved ?? "");
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const browse = async () => {
    setBrowsing(true);
    setError(null);
    try {
      // Web 模式：原生选择器返回 { cancelled }（和默认项目目录那条一样），静默返回，用户改用输入框
      const picked = (await apiClient.call("project.browseFolder", {
        defaultPath: configured ?? undefined,
      })) as { cancelled?: boolean; path?: string };
      if (!picked.cancelled && picked.path) {
        await save(picked.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrowsing(false);
    }
  };

  return (
    <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5" data-testid="settings-default-space">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-text-primary">
            {t("defaultSpaceLabel", "默认空间根目录")}
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-text-tertiary">
            {t("defaultSpaceDesc", "首页没选项目就开聊时，会话落在「根目录/当天日期/」里")}
          </div>
          {!loaded ? (
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-text-tertiary">
              <Loader2 className="h-3 w-3 animate-spin" />
            </div>
          ) : (
            <>
              <div className="mt-1.5 break-all text-[12px] text-text-secondary" data-testid="settings-default-space-configured">
                {configured ?? t("defaultSpaceIsDefault", "未设置（缺省 ~/pi-space）")}
              </div>
              <div className="mt-0.5 break-all text-[10px] leading-3 text-text-tertiary" data-testid="settings-default-space-resolved">
                {t("defaultSpaceToday", "今天落到")}：{resolved}
              </div>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="sm" disabled={browsing || saving} data-testid="settings-default-space-browse" onClick={() => void browse()}>
            <FolderOpen className="h-3.5 w-3.5" />
            {t("defaultSpaceBrowse", "选择")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!loaded || saving || browsing}
            data-testid="settings-default-space-edit"
            onClick={() => {
              setError(null);
              setDraft(configured ?? "");
              setEditing(true);
            }}
          >
            {t("defaultSpaceEdit", "手动填写")}
          </Button>
        </div>
      </div>

      {editing && (
        <div className="mt-2 flex flex-col gap-2 border-t border-border-secondary pt-2 sm:flex-row sm:items-center">
          <input
            data-testid="settings-default-space-input"
            value={draft}
            autoFocus
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save(draft);
            }}
            placeholder={t("defaultSpacePlaceholder", "~/pi-space（留空 = 回到缺省）")}
            className="min-h-9 flex-1 rounded-md border border-border-secondary bg-bg-elevated px-2.5 font-mono text-xs text-text-primary placeholder:text-text-tertiary focus:border-border-focus focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={saving} data-testid="settings-default-space-cancel" onClick={() => setEditing(false)}>
              {t("common:cancel")}
            </Button>
            <Button variant="primary" size="sm" loading={saving} data-testid="settings-default-space-save" onClick={() => void save(draft)}>
              {t("common:save")}
            </Button>
          </div>
        </div>
      )}
      {error && (
        <div className="mt-1.5 break-words text-[11px] text-status-error" data-testid="settings-default-space-error">
          {error}
        </div>
      )}
    </div>
  );
}
