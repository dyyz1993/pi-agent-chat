// 上游化迁移（来源：pi-momo-fork fork-final-0.78.14 extensions/preview）：
// 仅 import 改上游包（AgentToolResult 经上游根入口导出；Text 组件构造签名
// `new Text(text, paddingX, paddingY)` 与 fork 一致）。工具只消费 ctx.cwd 与
// pi.appendEntry —— 两者都是上游原生成员，不需要 _compat 兼容层。
import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { createConnection } from "node:net";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export type ResourceType =
  | "image"
  | "url"
  | "html"
  | "pdf"
  | "video"
  | "audio"
  | "markdown"
  | "text";

export interface PreviewDetails {
  source: string;
  absolutePath?: string;
  resourceType: ResourceType;
  mimeType?: string;
  status: "ok" | "not_found" | "error";
  size?: number;
  title?: string;
  error?: string;
}

const EXT_TO_RESOURCE: Record<string, { resourceType: ResourceType; mimeType: string }> = {
  ".png": { resourceType: "image", mimeType: "image/png" },
  ".jpg": { resourceType: "image", mimeType: "image/jpeg" },
  ".jpeg": { resourceType: "image", mimeType: "image/jpeg" },
  ".gif": { resourceType: "image", mimeType: "image/gif" },
  ".webp": { resourceType: "image", mimeType: "image/webp" },
  ".svg": { resourceType: "image", mimeType: "image/svg+xml" },
  ".bmp": { resourceType: "image", mimeType: "image/bmp" },
  ".ico": { resourceType: "image", mimeType: "image/x-icon" },
  ".html": { resourceType: "html", mimeType: "text/html" },
  ".htm": { resourceType: "html", mimeType: "text/html" },
  ".pdf": { resourceType: "pdf", mimeType: "application/pdf" },
  ".mp4": { resourceType: "video", mimeType: "video/mp4" },
  ".webm": { resourceType: "video", mimeType: "video/webm" },
  ".ogg": { resourceType: "video", mimeType: "video/ogg" },
  ".mp3": { resourceType: "audio", mimeType: "audio/mpeg" },
  ".wav": { resourceType: "audio", mimeType: "audio/wav" },
  ".flac": { resourceType: "audio", mimeType: "audio/flac" },
  ".md": { resourceType: "markdown", mimeType: "text/markdown" },
  ".mdx": { resourceType: "markdown", mimeType: "text/mdx" },
};

const URL_PATTERN = /^https?:\/\//i;

function isLocalAddress(host: string): boolean {
  if (!host) return false;
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1") return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  return false;
}

function checkReachable(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(timeoutMs);
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

// Content-Type prefix → ResourceType mapping (checked in order, first match wins)
const CONTENT_TYPE_PREFIXES: [string, ResourceType][] = [
  ["text/html", "html"],
  ["image/", "image"],
  ["video/", "video"],
  ["audio/", "audio"],
  ["application/pdf", "pdf"],
  ["text/markdown", "markdown"],
  ["text/", "text"],
];

async function detectUrlContentType(
  url: string,
): Promise<{ resourceType: ResourceType; mimeType: string } | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const resp = await fetch(url, { method: "HEAD", signal: controller.signal });
    clearTimeout(timeout);

    if (!resp.ok) return null;

    const contentType = resp.headers.get("content-type") || "";
    if (!contentType) return null;

    for (const [prefix, type] of CONTENT_TYPE_PREFIXES) {
      if (contentType.startsWith(prefix)) {
        return { resourceType: type, mimeType: contentType };
      }
    }

    return null;
  } catch {
    return null;
  }
}

function isUrl(source: string): boolean {
  return URL_PATTERN.test(source);
}

function detectResource(
  source: string,
  cwd: string,
): {
  resourceType: ResourceType;
  mimeType?: string;
  absolutePath?: string;
} {
  if (isUrl(source)) {
    return { resourceType: "url", absolutePath: source };
  }

  const absolutePath = isAbsolute(source) ? source : resolve(cwd, source);
  const ext = extname(source).toLowerCase();
  const mapped = EXT_TO_RESOURCE[ext];
  if (mapped) {
    return { resourceType: mapped.resourceType, mimeType: mapped.mimeType, absolutePath };
  }
  return { resourceType: "text", mimeType: "text/plain", absolutePath };
}

const PreviewParams = Type.Object({
  source: Type.String({ description: "File path or URL to preview" }),
  title: Type.Optional(Type.String({ description: "Optional display title for the card" })),
});

let previewId = 0;

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "preview",
    label: "Preview",
    description:
      "Preview a resource (image, URL, PDF, video, audio, markdown, etc.) as a card in the UI. Does not send file content to the LLM.",
    promptSnippet: "Preview a file or URL as a card",
    parameters: PreviewParams,

    async execute(
      _toolCallId: string,
      params: { source: string; title?: string },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: ExtensionContext,
    ): Promise<AgentToolResult<PreviewDetails>> {
      const cwd = ctx?.cwd ?? process.cwd();
      previewId++;

      if (!params.source?.trim()) {
        emit(
          pi,
          previewId,
          { status: "error", error: "source required" },
          `error: source is required`,
        );
        return buildResult("", "text", "error", "Error: source is required", {
          error: "source required",
        });
      }

      const { resourceType, mimeType, absolutePath } = detectResource(params.source, cwd);

      if (resourceType === "url") {
        return handleUrlPreview(pi, previewId, params.source, params.title);
      }

      return handleFilePreview(pi, previewId, params.source, params.title, {
        resourceType,
        mimeType,
        absolutePath,
      });
    },

    renderCall(args, theme) {
      let text = theme.fg("toolTitle", theme.bold("preview "));
      if (args.title) text += theme.fg("dim", `"${args.title}" `);
      text += theme.fg("muted", args.source ?? "");
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded: _expanded }, theme) {
      const details = result.details as PreviewDetails | undefined;
      if (!details) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "", 0, 0);
      }

      if (details.error || details.status === "not_found") {
        return new Text(theme.fg("error", `Preview: ${details.error ?? "error"}`), 0, 0);
      }

      const icon = resourceIcon(details.resourceType);
      const label = details.title ?? details.source;
      const sizeStr = details.size ? ` (${formatSize(details.size)})` : "";

      return new Text(
        `${theme.fg("success", icon)} ${theme.fg("muted", `${label}${sizeStr}`)}`,
        0,
        0,
      );
    },
  });
}

function resourceIcon(type: ResourceType): string {
  switch (type) {
    case "image":
      return "🖼";
    case "url":
      return "🔗";
    case "video":
      return "🎬";
    case "audio":
      return "🎵";
    case "pdf":
      return "📄";
    case "html":
      return "🌐";
    case "markdown":
      return "📝";
    default:
      return "📋";
  }
}

function formatSize(bytes: number): string {
  if (bytes > 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes > 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

/**
 * Emit a preview event: write a debug log line and forward the payload to
 * appendEntry("preview", ...). Centralizing this avoids the 7 places where
 * the original execute() called console.debug + pi.appendEntry in tandem.
 */
function emit(
  pi: ExtensionAPI,
  previewId: number,
  payload: Record<string, unknown>,
  debugMsg: string,
): void {
  console.debug(`[preview] #${previewId} ${debugMsg}`);
  pi.appendEntry("preview", { id: previewId, ...payload });
}

/**
 * Build a uniform AgentToolResult<PreviewDetails>. `extra` carries only the
 * optional fields (absolutePath, mimeType, size, title, error) — source,
 * resourceType, and status are always set explicitly to avoid drift.
 */
function buildResult(
  source: string,
  resourceType: ResourceType,
  status: PreviewDetails["status"],
  text: string,
  extra: Partial<Omit<PreviewDetails, "source" | "resourceType" | "status">> = {},
): AgentToolResult<PreviewDetails> {
  return {
    content: [{ type: "text", text }],
    details: { source, resourceType, status, ...extra },
  };
}

/**
 * Handle URL preview: for local/LAN addresses, do TCP reachability check +
 * HTTP content-type detection; otherwise treat as a generic URL.
 */
async function handleUrlPreview(
  pi: ExtensionAPI,
  previewId: number,
  source: string,
  title: string | undefined,
): Promise<AgentToolResult<PreviewDetails>> {
  if (/^https?:\/\//i.test(source)) {
    try {
      const parsed = new URL(source);
      if (isLocalAddress(parsed.hostname)) {
        const port = parseInt(parsed.port || (parsed.protocol === "https:" ? "443" : "80"), 10);
        const reachable = await checkReachable(parsed.hostname, port);
        if (!reachable) {
          const msg = `Preview 失败：${parsed.host} 未在局域网开放，服务可能只监听 127.0.0.1。请将服务绑定到 0.0.0.0 后重试。`;
          emit(
            pi,
            previewId,
            {
              source,
              status: "error",
              error: "local address not reachable",
              host: parsed.host,
              port,
            },
            `error: local address "${parsed.host}:${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}" not reachable`,
          );
          return buildResult(source, "url", "error", msg, {
            absolutePath: source,
            title,
            error: `${parsed.host} 未在局域网开放，可能只监听 127.0.0.1`,
          });
        }

        // 服务可达 → 探测实际内容类型
        const detected = await detectUrlContentType(source);
        if (detected) {
          emit(
            pi,
            previewId,
            {
              source,
              type: detected.resourceType,
              mimeType: detected.mimeType,
              status: "ok",
              title,
            },
            `local url detected as ${detected.resourceType}: ${source} (${detected.mimeType})`,
          );
          return buildResult(
            source,
            detected.resourceType,
            "ok",
            `Preview: ${source} (${detected.resourceType}, ${detected.mimeType})`,
            {
              absolutePath: source,
              mimeType: detected.mimeType,
              title,
            },
          );
        }
      }
    } catch {
      // URL parse 失败，继续正常流程
    }
  }

  emit(pi, previewId, { source, type: "url", status: "ok", title }, `url: ${source}`);
  return buildResult(source, "url", "ok", `Preview: ${source} (url)`, {
    absolutePath: source,
    title,
  });
}

interface DetectedFile {
  resourceType: ResourceType;
  mimeType?: string;
  absolutePath?: string;
}

/**
 * Handle file preview: resolve path, check existence, stat for size/directory.
 * Reuses formatSize() instead of duplicating the size formatting inline.
 */
function handleFilePreview(
  pi: ExtensionAPI,
  previewId: number,
  source: string,
  title: string | undefined,
  detected: DetectedFile,
): AgentToolResult<PreviewDetails> {
  const { resourceType, mimeType, absolutePath } = detected;

  if (!absolutePath || !existsSync(absolutePath)) {
    emit(
      pi,
      previewId,
      { source, type: resourceType, status: "not_found" },
      `not_found: ${source}`,
    );
    return buildResult(source, resourceType, "not_found", `Preview: ${source} not found`, {
      absolutePath,
      title,
      error: "file not found",
    });
  }

  const stat = statSync(absolutePath);
  if (stat.isDirectory()) {
    emit(
      pi,
      previewId,
      { source, type: resourceType, status: "error", error: "is a directory" },
      `error: ${source} is a directory`,
    );
    return buildResult(source, resourceType, "error", `Preview: ${source} is a directory`, {
      absolutePath,
      title,
      error: "is a directory",
    });
  }

  const sizeStr = formatSize(stat.size);
  emit(
    pi,
    previewId,
    {
      source,
      type: resourceType,
      mimeType,
      size: stat.size,
      status: "ok",
      title,
    },
    `ok: ${source} (${resourceType}, ${sizeStr})`,
  );
  return buildResult(
    source,
    resourceType,
    "ok",
    `Preview: ${source} (${resourceType}${mimeType ? `, ${mimeType}` : ""}, ${sizeStr})`,
    {
      absolutePath,
      mimeType,
      size: stat.size,
      title,
    },
  );
}
