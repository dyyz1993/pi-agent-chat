/**
 * renderer 里的家目录（2026-12-01）。
 *
 * 浏览器里没有 `process`：`src/mainview/**` 一律不许碰 `process.env`（ESLint `no-restricted-globals` /
 * `no-restricted-properties` 拦着，本文件是唯一豁免）。家目录由 server 经 `project.getHomeDir` 告知
 * （`ensureHomeDirLoaded()`，app 启动时调一次），没拿到之前退回 `""`——调用方要能接受空串。
 * Node 侧（单测、SSR）退回 `process.env.HOME`，所以旧测试不用改。
 *
 * 之前的真事故：首页侧栏在 renderer 里读了 `process.env.HOME`，一挂载整页崩成 ErrorBoundary
 * （tsc / eslint / 单测全绿——单测跑在 Node 里，只有真浏览器的 Playwright 抓得到）。
 */
import { apiClient } from "./api-client";

let explicitHome: string | null = null;
let loadStarted = false;

/** 显式设置（单测、或已经拿到 server 的值）。空串 = 回到"未知"。 */
export function setHomeDir(home: string): void {
  explicitHome = home.length > 0 ? home : null;
}

/** 家目录；未知时为 ""。 */
export function getHomeDir(): string {
  if (explicitHome !== null) return explicitHome;
  return typeof process !== "undefined" && process.env?.HOME ? process.env.HOME : "";
}

/** 问一次 server（幂等、不等结果）；失败就保持原样。 */
export function ensureHomeDirLoaded(): void {
  if (loadStarted) return;
  loadStarted = true;
  void apiClient
    .call("project.getHomeDir", {})
    .then((r) => {
      const dir = (r as { dir?: unknown }).dir;
      if (typeof dir === "string" && dir.length > 0) setHomeDir(dir);
    })
    .catch(() => {
      // 下次再试
      loadStarted = false;
    });
}
