/**
 * How the page learns that bun's loopback IPC socket exists
 * (see src/gateway/desktop-ipc-socket.ts for what the socket is for).
 *
 * - Bundled page (`views://…`): it ships in the same build as bun, so the
 *   socket is always there. The views:// scheme handler cannot take a query
 *   string, so nothing is flagged.
 * - Dev page (Vite dev server): the page comes from the working tree while the
 *   desktop main process comes from the last `electrobun build`, so the two can
 *   be different versions. Bun flags its dev URL; an unflagged page belongs to
 *   an older bun and must use the Electrobun bridge right away instead of
 *   waiting for a socket that never comes.
 */
export const DESKTOP_IPC_URL_FLAG = "piDesktopIpc";

export function withDesktopIpcUrlFlag(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${DESKTOP_IPC_URL_FLAG}=1`;
}

export function pageExpectsDesktopIpcSocket(page: { protocol: string; search: string }): boolean {
  if (page.protocol === "views:") return true;
  return new URLSearchParams(page.search).get(DESKTOP_IPC_URL_FLAG) === "1";
}
