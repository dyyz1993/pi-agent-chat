/**
 * 设置 › 通知（第 4 期 K7，照原型 v7 的「通知」页）：推到手机的开关。
 * 三个开关照原型一行一张卡；设备 key 不在这里配（是 secret、不落盘），只说明去哪配。
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiClient } from "../../../lib/api-client";
import { SetCard, SetH2, SetNote, SetSub, SetSwitch, SetText, SetTitle } from "../settings-primitives";

type PushMethod =
  | "notification.setAgentEndPushEnabled"
  | "notification.setAgentEndPushImmersive"
  | "notification.setAgentEndPresenceSuppress";

export function NotificationsSection() {
  const { t } = useTranslation("settings");
  const [pushEnabled, setPushEnabled] = useState<boolean | null>(null);
  const [immersiveOpen, setImmersiveOpen] = useState(true);
  const [presenceSuppress, setPresenceSuppress] = useState(true);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .call("notification.getSettings", {})
      .then((s) => {
        if (cancelled) return;
        setPushEnabled(Boolean(s.agentEndPushEnabled));
        setImmersiveOpen(Boolean(s.immersiveOpen));
        setPresenceSuppress(Boolean(s.presenceSuppress));
      })
      .catch(() => {
        if (cancelled) return;
        setPushEnabled(true);
        setImmersiveOpen(true);
        setPresenceSuppress(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const persist = useCallback((method: PushMethod, value: boolean) => {
    apiClient.call(method, { enabled: value }).catch(() => {});
  }, []);

  return (
    <div data-testid="settings-notifications">
      <SetTitle>{t("notifications.title")}</SetTitle>
      <SetSub>{t("notifications.sub")}</SetSub>
      <SetH2>{t("notifications.drelTitle")}</SetH2>
      <SetCard>
        <SetText title={t("pushNotificationToggle")} desc={t("pushNotificationDesc")} />
        <SetSwitch
          testId="settings-push-enabled"
          label={t("pushNotificationToggle")}
          checked={pushEnabled ?? true}
          onChange={() => {
            const next = !(pushEnabled ?? true);
            setPushEnabled(next);
            persist("notification.setAgentEndPushEnabled", next);
          }}
        />
      </SetCard>
      <SetCard>
        <SetText title={t("pushImmersiveToggle")} desc={t("pushImmersiveDesc")} />
        <SetSwitch
          testId="settings-push-immersive"
          label={t("pushImmersiveToggle")}
          checked={immersiveOpen}
          onChange={() => {
            setImmersiveOpen(!immersiveOpen);
            persist("notification.setAgentEndPushImmersive", !immersiveOpen);
          }}
        />
      </SetCard>
      <SetCard>
        <SetText title={t("pushPresenceSuppressToggle")} desc={t("pushPresenceSuppressDesc")} />
        <SetSwitch
          testId="settings-push-presence"
          label={t("pushPresenceSuppressToggle")}
          checked={presenceSuppress}
          onChange={() => {
            setPresenceSuppress(!presenceSuppress);
            persist("notification.setAgentEndPresenceSuppress", !presenceSuppress);
          }}
        />
      </SetCard>
      <SetCard>
        <SetText title={t("notifications.deviceKey")} desc={t("notifications.deviceKeyDesc")} />
      </SetCard>
      <SetH2>{t("notifications.barkTitle")}</SetH2>
      <SetCard>
        <SetText title={t("notifications.bark")} desc={t("notifications.barkDesc")} />
      </SetCard>
      <div data-testid="settings-push-channel-note">
        <SetNote>{t("pushChannelNote")}</SetNote>
      </div>
    </div>
  );
}
