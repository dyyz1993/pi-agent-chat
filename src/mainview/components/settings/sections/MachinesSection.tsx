/**
 * 设置 › 机器（第 3 期 PR-G）：SSH 机器（`project.*SshProfile`）的增删改 + 测连接。
 * 这些 RPC 一直有，只是界面上没有入口（首页的机器胶囊只读列表；SSH 向导只管打开远端项目）。
 */
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, Pencil, Plus, Trash2, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DetectedSshHost, SshProfile } from "../../../../shared/modules/project";
import { apiClient } from "../../../lib/api-client";
import { Button } from "../../primitives/Button";
import { IconButton } from "../../primitives/IconButton";
import { ConfirmDialog } from "../../explorer/ConfirmDialog";

interface FormState {
  id: string | null;
  name: string;
  host: string;
  /** sshArgs 的一行写法（空格分开）；保存时切回数组 */
  sshArgs: string;
  shell: string;
}

const EMPTY_FORM: FormState = { id: null, name: "", host: "", sshArgs: "", shell: "" };

/** " -i ~/.ssh/id_x  -p 2222 " → ["-i", "~/.ssh/id_x", "-p", "2222"]（支持单 / 双引号包起来的段） */
export function parseSshArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

interface TestOutcome {
  ok: boolean;
  text: string;
}

export function MachinesSection() {
  // 通用按钮文案（取消 / 保存 / 删除）在 common 命名空间——这版 react-i18next 给数组命名空间只绑第一个
  // （nsMode 默认不是 fallback），所以要写全名 `common:xxx`
  const { t } = useTranslation("settings");
  const [profiles, setProfiles] = useState<SshProfile[] | null>(null);
  const [detected, setDetected] = useState<DetectedSshHost[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<SshProfile | null>(null);
  const [tests, setTests] = useState<Record<string, TestOutcome>>({});

  const reload = useCallback(async () => {
    try {
      const [list, detectedRes] = await Promise.all([
        apiClient.call("project.listSshProfiles", {}),
        apiClient.call("project.listDetectedSshHosts", {}),
      ]);
      setProfiles(list.profiles);
      setDetected(detectedRes.hosts);
    } catch (err) {
      setProfiles([]);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const save = async () => {
    if (!form) return;
    if (!form.name.trim()) {
      setError(t("machines.form.nameRequired", "先给这台机器起个名字"));
      return;
    }
    if (!form.host.trim()) {
      setError(t("machines.form.hostRequired", "host 不能为空（ssh config 里的 Host 名或 user@host）"));
      return;
    }
    setBusy(true);
    setError(null);
    // 没填就不传这个字段（和"没改过"的旧记录保持同一形状），别存成空数组
    const sshArgs = parseSshArgs(form.sshArgs);
    try {
      await apiClient.call("project.upsertSshProfile", {
        ...(form.id ? { id: form.id } : {}),
        name: form.name.trim(),
        host: form.host.trim(),
        ...(sshArgs.length > 0 ? { sshArgs } : {}),
        ...(form.shell.trim() ? { shell: form.shell.trim() } : {}),
      });
      setForm(null);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const test = async (profile: SshProfile) => {
    setTests((prev) => ({ ...prev, [profile.id]: { ok: true, text: "" } }));
    const key = profile.id;
    try {
      const result = await apiClient.call("project.testSshProfile", {
        profileId: profile.id,
        remotePath: "~",
      });
      const text = result.ok
        ? (result.stdout ?? "").trim()
        : [result.error ?? "", result.stderr ?? ""].filter(Boolean).join("\n").trim();
      setTests((prev) => ({ ...prev, [key]: { ok: result.ok, text: text.slice(0, 300) } }));
    } catch (err) {
      setTests((prev) => ({ ...prev, [key]: { ok: false, text: String(err) } }));
    }
  };

  const remove = async (profile: SshProfile) => {
    try {
      await apiClient.call("project.removeSshProfile", { profileId: profile.id });
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="max-w-3xl space-y-3" data-testid="settings-machines">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 flex-1 text-[11px] leading-4 text-text-tertiary">
          {t("machines.desc", "首页「机器」胶囊里列的就是这些；新建会话时选一台，agent 就在那台机器的目录里跑。")}
        </p>
        <Button
          variant="primary"
          size="sm"
          leadingIcon={<Plus className="h-3.5 w-3.5" />}
          data-testid="machines-add"
          onClick={() => {
            setError(null);
            setForm(EMPTY_FORM);
          }}
        >
          {t("machines.add", "添加机器")}
        </Button>
      </div>

      {error && (
        <div className="rounded-md border border-status-error/30 bg-status-error/10 px-3 py-2 text-xs text-status-error" data-testid="machines-error">
          {error}
        </div>
      )}

      {form && (
        <div className="flex flex-col gap-3 rounded-lg border border-border-primary bg-bg-elevated p-3" data-testid="machines-form">
          <div className="text-[13px] font-medium text-text-primary">
            {form.id ? t("machines.form.editTitle", "编辑机器") : t("machines.form.newTitle", "添加机器")}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-text-secondary">
              <span>{t("machines.form.name", "名字")}</span>
              <input
                data-testid="machines-form-name"
                value={form.name}
                autoFocus
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="min-h-9 rounded-md border border-border-secondary bg-bg-primary px-2.5 text-sm text-text-primary focus:border-border-focus focus:outline-none"
                placeholder={t("machines.form.namePlaceholder", "比如：办公室的 Mac")}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-text-secondary">
              <span>{t("machines.form.host", "host")}</span>
              <input
                data-testid="machines-form-host"
                value={form.host}
                spellCheck={false}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                className="min-h-9 rounded-md border border-border-secondary bg-bg-primary px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
                placeholder={t("machines.form.hostPlaceholder", "~/.ssh/config 里的 Host 名，或 user@host")}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("machines.form.sshArgs", "额外的 ssh 参数（可选，空格分开）")}</span>
            <input
              data-testid="machines-form-sshargs"
              value={form.sshArgs}
              spellCheck={false}
              onChange={(e) => setForm({ ...form, sshArgs: e.target.value })}
              className="min-h-9 rounded-md border border-border-secondary bg-bg-primary px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
              placeholder='-i ~/.ssh/id_ed25519 -p 2222'
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>{t("machines.form.shell", "远端 shell（可选）")}</span>
            <input
              data-testid="machines-form-shell"
              value={form.shell}
              spellCheck={false}
              onChange={(e) => setForm({ ...form, shell: e.target.value })}
              className="min-h-9 w-44 rounded-md border border-border-secondary bg-bg-primary px-2.5 font-mono text-xs text-text-primary focus:border-border-focus focus:outline-none"
              placeholder="zsh -lc"
            />
          </label>
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" data-testid="machines-form-cancel" onClick={() => setForm(null)}>
              {t("common:cancel")}
            </Button>
            <Button variant="primary" size="sm" loading={busy} data-testid="machines-form-save" onClick={() => void save()}>
              {t("common:save")}
            </Button>
          </div>
        </div>
      )}

      {profiles === null ? (
        <div className="flex items-center gap-2 text-xs text-text-tertiary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{t("machines.loading", "正在读取…")}</span>
        </div>
      ) : profiles.length === 0 && !form ? (
        <div className="rounded-lg border border-dashed border-border-secondary px-3 py-6 text-center text-[13px] text-text-tertiary">
          {t("machines.empty", "还没有添加机器。")}
        </div>
      ) : (
        <div className="flex flex-col gap-2" data-testid="machines-list">
          {profiles.map((profile) => {
            const outcome = tests[profile.id];
            const testing = outcome && outcome.ok && outcome.text === "";
            return (
              <div
                key={profile.id}
                className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2.5"
                data-testid={`machines-row-${profile.id}`}
              >
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate text-[13px] font-medium text-text-primary">{profile.name}</span>
                      <span className="truncate font-mono text-[11px] text-text-tertiary">{profile.host}</span>
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-text-tertiary">
                      {[profile.sshArgs?.length ? profile.sshArgs.join(" ") : null, profile.shell ?? null]
                        .filter(Boolean)
                        .join(" · ") || t("machines.noExtraArgs", "默认参数")}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button variant="ghost" size="sm" data-testid={`machines-test-${profile.id}`} disabled={Boolean(testing)} onClick={() => void test(profile)}>
                      {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                      {t("machines.test", "测试连接")}
                    </Button>
                    <IconButton
                      size="sm"
                      label={t("machines.edit", "编辑")}
                      data-testid={`machines-edit-${profile.id}`}
                      onClick={() => {
                        setError(null);
                        setForm({
                          id: profile.id,
                          name: profile.name,
                          host: profile.host,
                          sshArgs: (profile.sshArgs ?? []).join(" "),
                          shell: profile.shell ?? "",
                        });
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </IconButton>
                    <IconButton
                      size="sm"
                      label={t("common:delete")}
                      data-testid={`machines-delete-${profile.id}`}
                      onClick={() => setPendingDelete(profile)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>
                {outcome && !testing && (
                  <div
                    className={`mt-1.5 flex items-start gap-1.5 text-[11px] ${
                      outcome.ok ? "text-status-success" : "text-status-error"
                    }`}
                    data-testid={`machines-test-result-${profile.id}`}
                    data-ok={outcome.ok ? "true" : "false"}
                  >
                    {outcome.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                    <span className="min-w-0 break-words">{outcome.text || (outcome.ok ? t("machines.testOk", "连得上") : t("machines.testFail", "连不上"))}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {detected.length > 0 && (
        <div className="rounded-lg border border-border-secondary bg-bg-primary/45 px-3 py-2" data-testid="machines-detected">
          <div className="text-[11px] text-text-tertiary">
            {t("machines.detectedTitle", "从 ~/.ssh/config 里看到的（点一下预填）：")}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {detected.map((host) => (
              <button
                key={`${host.source}:${host.host}`}
                type="button"
                data-testid={`machines-detected-${host.host}`}
                onClick={() => {
                  setError(null);
                  setForm({
                    id: null,
                    name: host.name || host.host,
                    host: host.host,
                    sshArgs: "",
                    shell: "",
                  });
                }}
                className="min-h-8 rounded-full border border-border-secondary bg-bg-primary px-2.5 text-xs text-text-secondary hover:text-text-primary"
              >
                {host.name || host.host}
              </button>
            ))}
          </div>
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog
          testId="machines-delete-dialog"
          title={t("common:delete")}
          message={t("machines.deleteConfirm", { name: pendingDelete.name, defaultValue: `删除机器「${pendingDelete.name}」？` })}
          onConfirm={() => {
            const target = pendingDelete;
            setPendingDelete(null);
            void remove(target);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}
