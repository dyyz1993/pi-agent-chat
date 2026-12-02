/**
 * 设置 › 显示（照原型没有这一页，是我们多出来的）：外观（主题 / 语言）+ 聊天显示开关。
 * 照原型的一行一张卡：每个开关一行（标题 + 灰色小字 + 右侧 .sw 开关），不再是一堆带边框的块。
 */
import { useTranslation } from "react-i18next";
import {
  FONT_PRESET_OPTIONS,
  useSettingsStore,
  type ToggleSettingKey,
} from "../../../stores/use-settings-store";
import { useThemeStore } from "../../../stores/use-theme-store";
import { SetCard, SetH2, SetSub, SetSwitch, SetText, SetTitle } from "../settings-primitives";

const TOGGLE_ITEMS: { key: ToggleSettingKey; labelKey: string; descKey: string }[] = [
  { key: "showToolCalls", labelKey: "showToolCalls", descKey: "showToolCallsDesc" },
  { key: "showToolResults", labelKey: "showToolResults", descKey: "showToolResultsDesc" },
  { key: "showThinking", labelKey: "showThinking", descKey: "showThinkingDesc" },
  { key: "collapseThinking", labelKey: "collapseThinking", descKey: "collapseThinkingDesc" },
  { key: "collapseToolCards", labelKey: "collapseToolCards", descKey: "collapseToolCardsDesc" },
  { key: "turnContainers", labelKey: "turnContainers", descKey: "turnContainersDesc" },
  { key: "showTimeline", labelKey: "showTimeline", descKey: "showTimelineDesc" },
  { key: "showMemoryEntries", labelKey: "showMemoryEntries", descKey: "showMemoryEntriesDesc" },
  { key: "showCacheDisplay", labelKey: "showCacheDisplay", descKey: "showCacheDisplayDesc" },
];

/** 原型 .seg：分段控件（选中 = 浅底 + 主文字色） */
function Seg<T extends string>({
  value,
  onChange,
  options,
  testId,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; desc?: string }[];
  testId?: string;
}) {
  return (
    <div className="flex shrink-0 gap-1 rounded-lg border border-border-primary bg-bg-primary p-[3px]">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          data-testid={testId ? `${testId}-${opt.value}` : undefined}
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
          className={`min-h-8 rounded-md px-3 text-xs transition-colors ${
            value === opt.value ? "bg-bg-elevated font-medium text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function DisplaySection() {
  const { t } = useTranslation("settings");
  const settings = useSettingsStore();
  const toggle = useSettingsStore((s) => s.toggle);
  const appTheme = useThemeStore((s) => s.theme);
  const setAppTheme = useThemeStore((s) => s.setTheme);
  const appLanguage = useThemeStore((s) => s.language);
  const setAppLanguage = useThemeStore((s) => s.setLanguage);
  const chatViewMode = useSettingsStore((s) => s.chatViewMode);
  const setViewMode = useSettingsStore((s) => s.setViewMode);
  const fontPreset = useSettingsStore((s) => s.fontPreset);
  const setFontPreset = useSettingsStore((s) => s.setFontPreset);

  return (
    <div data-testid="settings-display">
      <SetTitle>{t("display.title")}</SetTitle>
      <SetSub>{t("display.sub")}</SetSub>

      <SetH2>{t("appearanceTitle", "外观")}</SetH2>
      <SetCard testId="settings-appearance">
        <SetText title={t("display.theme")} desc={t("display.themeDesc")} />
        <Seg
          testId="settings-theme"
          value={appTheme}
          onChange={setAppTheme}
          options={[
            { value: "light", label: t("themeLight", "浅色") },
            { value: "dark", label: t("themeDark", "深色") },
          ]}
        />
      </SetCard>
      <SetCard>
        <SetText title={t("display.language")} desc={t("display.languageDesc")} />
        <Seg
          testId="settings-language"
          value={appLanguage}
          onChange={setAppLanguage}
          options={[
            { value: "zh-CN", label: "中文" },
            { value: "en", label: "English" },
          ]}
        />
      </SetCard>

      <SetH2>{t("chatDisplay")}</SetH2>
      <SetCard>
        <SetText title={t("chatViewMode")} desc={chatViewMode === "developer" ? t("chatViewModeDeveloperDesc") : t("chatViewModeCleanDesc")} />
        <Seg
          value={chatViewMode}
          onChange={setViewMode}
          options={[
            { value: "developer", label: t("chatViewModeDeveloper") },
            { value: "clean", label: t("chatViewModeClean") },
          ]}
        />
      </SetCard>
      <SetCard>
        <SetText
          title={t("fontPreset")}
          desc={t(FONT_PRESET_OPTIONS.find((o) => o.key === fontPreset)?.descKey ?? "")}
        />
        <Seg
          value={fontPreset}
          onChange={setFontPreset}
          options={FONT_PRESET_OPTIONS.map((o) => ({ value: o.key, label: t(o.labelKey) }))}
        />
      </SetCard>

      <SetH2>{t("display.chatToggles")}</SetH2>
      {TOGGLE_ITEMS.map(({ key, labelKey, descKey }) => (
        <SetCard key={key}>
          <SetText title={t(labelKey)} desc={t(descKey)} />
          <SetSwitch
            testId={`settings-toggle-${key}`}
            label={t(labelKey)}
            checked={settings[key] as boolean}
            onChange={() => toggle(key)}
          />
        </SetCard>
      ))}
    </div>
  );
}
