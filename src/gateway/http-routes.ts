/**
 * HTTP route dispatcher for the web gateway.
 * Handles: /health, /info/{path}, /file/{path}, /file/upload, /fs/{path}
 *
 * Route handler implementations live in ./file-handlers.ts.
 * Path whitelist guard lives in ./path-guard.ts.
 * MIME type mapping lives in ./mime.ts.
 */

import type { IncomingMessage, ServerResponse } from "http";
import { createLogger } from "../shared/lib/logger";
import { createProxyRegistrar } from "./proxy-register";
import { isValidToken } from "./auth";
import {
  handleFsRoute,
  handleFileInfo,
  handleFileContent,
  handleFileUpload,
  handleFileDelete,
} from "./file-handlers";
import { handleProxyRoute } from "./proxy-routes";
import { handleDebugRoute } from "./debug-routes";

const log = createLogger("gateway");

// Token 验证
function verifyToken(req: IncomingMessage, authToken: string): boolean {
  const auth = req.headers["authorization"];
  if (auth === `Bearer ${authToken}`) return true;

  if (req.url) {
    try {
      const url = new URL(req.url, "http://localhost");
      const token = url.searchParams.get("token");
      if (isValidToken(token, authToken)) return true;
    } catch {
      log.debug("verifyToken: failed to parse request URL for token check");
    }
  }
  return false;
}

export interface HttpRouteDeps {
  config: {
    readonly port: number;
    readonly authToken: string;
    readonly maxUploadSize: number;
    readonly proxyApiUrl: string;
    readonly proxyPublicDomain: string;
  };
  getWebSocketClientCount: () => number;
  broadcastEvent?: (event: Record<string, unknown>) => void;
}

export function createHttpHandler(
  deps: HttpRouteDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const { config: cfg, getWebSocketClientCount, broadcastEvent } = deps;

  const proxyRegistrar =
    cfg.proxyApiUrl && cfg.proxyPublicDomain
      ? createProxyRegistrar(cfg.proxyApiUrl, cfg.proxyPublicDomain)
      : null;

  return async (req, res) => {
    // CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Range, Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    if (!req.url) {
      res.writeHead(400).end();
      return;
    }

    const url = new URL(req.url, "http://localhost");

    // Health endpoint (不需要鉴权)
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", clients: getWebSocketClientCount() }));
      return;
    }

    // Proxy routes (不需要鉴权 — 必须在 auth 之前)
    if (await handleProxyRoute({ url, req, res, proxyRegistrar })) {
      return;
    }

    // 以下端点需要 Token 鉴权
    if (!verifyToken(req, cfg.authToken)) {
      log.warn("Auth failed", { path: url.pathname });
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    // 文件服务（干净路径，支持 HTML 相对资源）: GET /fs/{path}
    if (url.pathname.startsWith("/fs/")) {
      await handleFsRoute(url, req, res, cfg.authToken);
      return;
    }

    // 文件元数据: GET /info/{path}
    if (url.pathname.startsWith("/info/")) {
      await handleFileInfo(url.pathname.slice(6), req, res);
      return;
    }

    // 文件内容: GET /file/{path}
    if (url.pathname.startsWith("/file/")) {
      if (url.pathname === "/file/upload" && req.method === "POST") {
        await handleFileUpload(req, url.searchParams.get("path"), res, cfg.maxUploadSize);
        return;
      }
      if (url.pathname === "/file/delete" && req.method === "POST") {
        await handleFileDelete(req, url.searchParams.get("path"), res);
        return;
      }
      await handleFileContent(url.pathname.slice(6), req, res);
      return;
    }

    // Debug & test routes (鉴权之后)
    if (await handleDebugRoute({ url, req, res, broadcastEvent })) {
      return;
    }

    res.writeHead(404);
    res.end();
  };
}
