/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";

import {
  getRemoteChildSessionDir,
  normalizeRemoteSessionJsonlForLocalIndex,
} from "../../../src/shared/agent/remote-session-mirror";
import {
  buildRemoteAgentChildRuntimeEnv,
  buildSshCommandRuntimeEnv,
} from "../../../src/shared/agent/runtime-resource-env";

describe("remote runtime env and session mirror helpers", () => {
  it("marks quick SSH sandbox clients as ssh-command runtime", () => {
    expect(
      buildSshCommandRuntimeEnv({
        host: "devbox",
        remotePath: "/srv/app",
      }),
    ).toEqual({
      PI_RUNTIME_KIND: "ssh-command",
      PI_REMOTE_SSH_TOOL_PROXY: "1",
      PI_REMOTE_SSH_HOST: "devbox",
      PI_REMOTE_SSH_CWD: "/srv/app",
    });
  });

  it("marks standard SSH child clients as remote-agent-child runtime", () => {
    expect(
      buildRemoteAgentChildRuntimeEnv({
        remotePiAgentDir: "/tmp/pi-agent",
        nodeOptions: "--max-old-space-size=1536",
        skipMcp: true,
      }),
    ).toEqual({
      PI_CODING_AGENT_DIR: "/tmp/pi-agent",
      PI_RUNTIME_KIND: "remote-agent-child",
      NODE_OPTIONS: "--max-old-space-size=1536",
      PI_SKIP_MCP: "1",
    });
  });

  it("derives a flat remote child session directory (upstream --session-dir contract)", () => {
    // 上游 SessionManager 对 --session-dir 是扁平存储（findById 直接 readdir 该目录，
    // 新会话文件在目录根部），不再按 fork 的 cwd bucket 分层。
    expect(
      getRemoteChildSessionDir({
        remotePiAgentDir: "~/.pi/agent/remote-runtime/child/agent-resources",
        remoteCwd: "/root/projects/fullstack-admin",
      }),
    ).toBe("~/.pi/agent/remote-runtime/child/agent-resources/sessions");
  });

  it("normalizes mirrored remote session JSONL for the local project index", () => {
    const mirrored = normalizeRemoteSessionJsonlForLocalIndex({
      sessionId: "sess-1",
      localProjectPath: "/Users/me/.pi-agent-chat/remote-projects/ssh-abc",
      content:
        '{"type":"session","version":3,"id":"sess-1","timestamp":"2026-06-24T00:00:00.000Z","cwd":"/root/project"}\n' +
        '{"type":"session_info","id":"info","cwd":"/root/project","name":"Remote"}\n' +
        '{"type":"message","id":"m1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n',
    });

    expect(mirrored).toBe(
      '{"type":"session","version":3,"id":"sess-1","timestamp":"2026-06-24T00:00:00.000Z","cwd":"/Users/me/.pi-agent-chat/remote-projects/ssh-abc"}\n' +
        '{"type":"session_info","id":"info","cwd":"/Users/me/.pi-agent-chat/remote-projects/ssh-abc","name":"Remote"}\n' +
        '{"type":"message","id":"m1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}\n',
    );
  });

  it("rejects mirrored session content for a different session id", () => {
    expect(
      normalizeRemoteSessionJsonlForLocalIndex({
        sessionId: "expected",
        localProjectPath: "/local/project",
        content: '{"type":"session","version":3,"id":"other","timestamp":"now","cwd":"/remote"}\n',
      }),
    ).toBeNull();
  });
});
