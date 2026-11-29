/**
 * 桌面 app 里哪些 URL 该交给系统浏览器。
 *
 * 页面用 window.open / target=_blank 打开的东西，在 electrobun 里走 new-window-open：原生侧已经把
 * 弹窗拦下（OnBeforePopup 返回 true），主进程只剩"要不要用系统浏览器打开它"。
 *
 * 顶层的 will-navigate 故意不处理：它对 iframe 里的导航一样会触发，而事件里分不出是不是主框架。
 * 聊天里的 HTML / URL / PDF 预览都是 iframe，按它去拦截会让每个预览都弹系统浏览器并重载主视图。
 */
const INTERNAL_SCHEMES = /^(views|about|blob|data):/i;

/** 默认 dev server（Vite HMR）；带自定义 dev server 地址时一起算内部。 */
const DEFAULT_DEV_SERVER_URL = "http://localhost:5173";

export function isInternalDesktopUrl(targetUrl: string, devServerUrl?: string | null): boolean {
  if (!targetUrl) return true;
  if (INTERNAL_SCHEMES.test(targetUrl)) return true;
  try {
    const target = new URL(targetUrl);
    const internalOrigins = ["http://localhost:5173", "http://127.0.0.1:5173"];
    for (const dev of [DEFAULT_DEV_SERVER_URL, devServerUrl]) {
      if (dev) internalOrigins.push(new URL(dev).origin);
    }
    return internalOrigins.includes(target.origin);
  } catch {
    // 非 http(s) 标准 URL（mailto:、自定义 scheme）——交给系统处理
    return false;
  }
}

/**
 * new-window-open 的 payload：URL 字符串，或 electrobun 的 `{ url, isCmdClick, … }` 对象。
 * 返回该用系统浏览器打开的 URL；内部地址和空 payload 返回 null。
 */
export function externalLinkTarget(detail: unknown, devServerUrl?: string | null): string | null {
  const url = typeof detail === "string" ? detail : (detail as { url?: unknown } | null)?.url;
  if (typeof url !== "string" || !url) return null;
  return isInternalDesktopUrl(url, devServerUrl) ? null : url;
}

/**
 * 写日志用的标签：网页地址只留来源（origin），链接的 query / 路径里可能带 token；
 * mailto: 这类没有 origin 的地址只留 scheme。
 */
export function externalLinkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === "null" ? parsed.protocol : parsed.origin;
  } catch {
    return "unknown:";
  }
}
