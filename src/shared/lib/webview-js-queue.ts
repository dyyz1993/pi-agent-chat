/**
 * 桌面 webview 的 JS 注入闸门：页面就绪（`dom-ready`，CEF 的 browser 已经建好）之前发起的
 * `executeJavascript` 先排队，就绪后按原顺序补发。
 *
 * 为什么需要：CEF 的 release 构建里，browser 还没创建就去 evaluateJavaScript 会命中
 * `scoped_refptr<CefBrowser>::operator->()` 的 CHECK，整个进程 SIGTRAP 崩掉（不是能 catch 的
 * 异常）。窗口刚创建时系统可能立刻发 resize（Intel 13" 上默认 1200x800 的窗口放不下，会被缩放），
 * resize 的处理函数要往页面里同步视口尺寸——Apple Silicon 那台屏幕大、从没在启动期触发过，
 * 2026-11-29 在 Intel 机器上第一次冒烟就崩在这里。
 */
export interface WebviewJsQueue {
  /** 注入 JS；未就绪时排队。返回是否立即执行了。 */
  exec(js: string): boolean;
  /** 页面就绪：之后 的 exec 直接执行，并补发排队的 JS。返回补发的条数。 */
  markReady(): number;
  isReady(): boolean;
  /** 丢弃还在排队的 JS（比如页面最终没加载出来）。返回丢弃的条数。 */
  dropPending(): number;
}

export function createWebviewJsQueue(execNow: (js: string) => void): WebviewJsQueue {
  let ready = false;
  const pending: string[] = [];
  return {
    exec(js) {
      if (ready) {
        execNow(js);
        return true;
      }
      pending.push(js);
      return false;
    },
    markReady() {
      ready = true;
      const queued = pending.splice(0);
      for (const js of queued) execNow(js);
      return queued.length;
    },
    isReady() {
      return ready;
    },
    dropPending() {
      return pending.splice(0).length;
    },
  };
}
