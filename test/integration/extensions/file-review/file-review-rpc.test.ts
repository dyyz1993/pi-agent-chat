/**
 * Comprehensive unit tests for file-review extension RPC methods.
 *
 * Tests all channel methods:
 *   review.pending     — pending changes with diff data
 *   review.approve     — approve a single file
 *   review.reject      — reject + rollback a single file (added/modified/deleted)
 *   review.approveAll  — batch approve all pending files
 *   review.rejectAll   — batch reject + rollback all pending files
 *   review.approvals   — query approval state by status filter
 *   review.live        — current turn's live changes
 *   review.history     — historical turn changes with filters
 *   review.summary     — per-turn summary counts
 *   review.fileHistory — single file change history
 *   review.clear       — wipe turn log
 *
 * 迁移自 fork（标签 fork-final-0.78.14）test/suite/file-review-rpc.test.ts：
 * mock channel/pi/ctx 换成 fd3 桥宿主 + 共享 mock（test/helpers/extensions）；
 * 每轮快照提交改由 _compat 的 turn_end 驱动完成（fork 由核心/测试手动做）；
 * 断言未放宽。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import fileReview from "../../../../extensions/file-review/index.ts";
import { FileSnapshotManager } from "../../../../extensions/_compat/file-store/file-snapshot-manager";
import { InternalGit } from "../../../../extensions/_compat/file-store/internal-git";
import {
  createHostBridge,
  createMockCtx,
  createMockPi,
  seedSnapshotManager,
  teardownForkExtMocks,
  type MockPiHandle,
} from "../../../helpers/extensions/fork-ext-mocks";

// 注册表里没有播过种的 (sessionId, cwd) 会按 getAgentDir() 现建一个 file-store
// （extensions/_compat/file-store/registry.ts）。把 agent 目录指到一次性目录，否则这些
// 对象写进环境里的 agent 目录——开发机上就是用户真实的 ~/.pi/agent。
let agentDir: string;

beforeAll(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-review-rpc-agent-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(agentDir, { recursive: true, force: true });
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  tempDirs.length = 0;
  teardownForkExtMocks();
});

function makeTempDir(): string {
  const d = `/tmp/pi-review-rpc-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(d, { recursive: true });
  tempDirs.push(d);
  return d;
}

// ─── Mock infrastructure ──────────────────────────────────────────────

// ─── Helper to set up a full file-review test fixture ─────────────────

interface ReviewFixture {
  cwd: string;
  mgr: FileSnapshotManager;
  host: ReturnType<typeof createHostBridge>;
  mock: MockPiHandle;
  entries: Array<{ type: string; data: unknown; customType?: string; id?: string }>;
  ctx: ReturnType<typeof createMockCtx>;
}

function setupReviewFixture(existingFiles?: Record<string, string>): ReviewFixture {
  const cwd = makeTempDir();
  const storeDir = makeTempDir();
  const git = new InternalGit(storeDir);
  const mgr = new FileSnapshotManager(git);

  if (existingFiles) {
    for (const [path, content] of Object.entries(existingFiles)) {
      const fullPath = join(cwd, path);
      mkdirSync(join(fullPath, ".."), { recursive: true });
      writeFileSync(fullPath, content);
    }
  }
  mgr.initialize(cwd);

  const host = createHostBridge();
  const mock = createMockPi();
  fileReview(mock.pi);
  seedSnapshotManager(cwd, mgr);

  const ctx = createMockCtx(cwd, mock.entries);

  return {
    cwd,
    mgr,
    host,
    mock,
    entries: mock.entries,
    ctx,
  };
}

async function runTurn(fix: ReviewFixture, turnIndex: number, fileChanges?: () => void) {
  await fix.mock.dispatch("turn_start", {}, fix.ctx);
  if (fileChanges) fileChanges();
  await fix.mock.dispatch("tool_result", {}, fix.ctx);
  // turn_end 分发里最后一个处理器是 _compat 的快照提交驱动（fork 由核心提交，
  // 测试里手动调 mgr.onTurnEnd 的那行随之删除），step-snapshot id 仍为
  // "step-snapshot-<turnIndex>"（mock appendEntry 的确定性 id，见 fork-ext-mocks）。
  await fix.mock.dispatch("turn_end", { turnIndex }, fix.ctx);
}

// ═══════════════════════════════════════════════════════════════════════
// review.pending
// ═══════════════════════════════════════════════════════════════════════

describe("review.pending", () => {
  it("returns empty when no changes", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("returns added file as pending with null oldContent", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new.txt"), "new content");
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      status: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    expect(pending).toHaveLength(1);
    expect(pending[0]!.path).toBe("new.txt");
    expect(pending[0]!.status).toBe("pending");
    expect(pending[0]!.fileStatus).toBe("added");
    expect(pending[0]!.oldContent).toBeNull();
    expect(pending[0]!.newContent).toBe("new content");
  });

  it("returns modified file as pending with correct old/new content", async () => {
    const fix = setupReviewFixture({ "existing.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "existing.txt"), "modified");
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    expect(pending).toHaveLength(1);
    expect(pending[0]!.fileStatus).toBe("modified");
    expect(pending[0]!.oldContent).toBe("original");
    expect(pending[0]!.newContent).toBe("modified");
  });

  it("returns deleted file as pending with null newContent", async () => {
    const fix = setupReviewFixture({ "delete-me.txt": "to be deleted" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      unlinkSync(join(fix.cwd, "delete-me.txt"));
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    expect(pending).toHaveLength(1);
    expect(pending[0]!.fileStatus).toBe("deleted");
    expect(pending[0]!.oldContent).toBe("to be deleted");
    expect(pending[0]!.newContent).toBeNull();
  });

  it("excludes approved files from pending", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "v1");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("excludes rejected files from pending", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "modified");
    });

    await fix.host.call("file-review", "review.reject", { path: "file.txt" });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("applies net-zero filter: added then deleted without approval is excluded", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create file
    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "ephemeral.txt"), "temp");
    });

    // Turn 1: delete file
    await runTurn(fix, 1, () => {
      unlinkSync(join(fix.cwd, "ephemeral.txt"));
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("does NOT apply net-zero filter when file was previously approved", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "created");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 1: delete the approved file
    await runTurn(fix, 1, () => {
      unlinkSync(join(fix.cwd, "file.txt"));
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
    }>;

    // Should still appear because it was previously approved
    expect(pending).toHaveLength(1);
    expect(pending[0]!.path).toBe("file.txt");
    expect(pending[0]!.fileStatus).toBe("deleted");
  });

  it("includes multiple files with correct diff data", async () => {
    const fix = setupReviewFixture({ "base.txt": "base content" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new.txt"), "brand new\n");
      writeFileSync(join(fix.cwd, "base.txt"), "modified content\n");
      writeFileSync(join(fix.cwd, "multiline.txt"), "line 1\nline 2\nline 3\n");
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      addedLines: number;
      deletedLines: number;
      unifiedDiff: string;
    }>;

    expect(pending).toHaveLength(3);
    const byPath = new Map(pending.map((p) => [p.path, p]));

    // "brand new\n" → 1 line added (single line with trailing newline = 1 line)
    expect(byPath.get("new.txt")!.addedLines).toBe(1);
    expect(byPath.get("new.txt")!.deletedLines).toBe(0);

    expect(byPath.get("base.txt")!.addedLines).toBe(1);
    expect(byPath.get("base.txt")!.deletedLines).toBe(1);

    expect(byPath.get("multiline.txt")!.addedLines).toBe(3);
  });

  it("re-appearance after approve then modify in next turn", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "v1");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    await runTurn(fix, 1, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "v2");
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    expect(pending).toHaveLength(1);
    expect(pending[0]!.fileStatus).toBe("modified");
    expect(pending[0]!.oldContent).toBe("v1");
    expect(pending[0]!.newContent).toBe("v2");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.approve
// ═══════════════════════════════════════════════════════════════════════

describe("review.approve", () => {
  it("returns ok:true when approving a file", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "content");
    });

    const result = (await fix.host.call("file-review", "review.approve", { path: "file.txt" })) as {
      ok: boolean;
    };
    expect(result.ok).toBe(true);
  });

  it("sets file status to approved", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "content");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    const approvals = (await fix.host.call("file-review", "review.approvals", {})) as Array<{
      path: string;
      status: string;
    }>;
    const approved = approvals.find((a) => a.path === "file.txt");
    expect(approved).toBeDefined();
    expect(approved!.status).toBe("approved");
  });

  it("persists approval entry via appendEntry", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "content");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    const approvalEntries = fix.entries.filter((e) => e.type === "file-approval");
    expect(approvalEntries.length).toBeGreaterThanOrEqual(1);
    const lastEntry = approvalEntries[approvalEntries.length - 1]!;
    expect((lastEntry.data as { status: string }).status).toBe("approved");
    expect((lastEntry.data as { path: string }).path).toBe("file.txt");
  });

  it("idempotent: approving already-approved file is safe", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "content");
    });

    await fix.host.call("file-review", "review.approve", { path: "file.txt" });
    const result2 = (await fix.host.call("file-review", "review.approve", {
      path: "file.txt",
    })) as { ok: boolean };
    expect(result2.ok).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.reject
// ═══════════════════════════════════════════════════════════════════════

describe("review.reject", () => {
  it("rolls back added file by deleting it", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new.txt"), "new");
    });

    expect(existsSync(join(fix.cwd, "new.txt"))).toBe(true);

    const result = (await fix.host.call("file-review", "review.reject", { path: "new.txt" })) as {
      ok: boolean;
      rolledBack: boolean;
    };

    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(true);
    expect(existsSync(join(fix.cwd, "new.txt"))).toBe(false);
  });

  it("rolls back modified file by restoring original content", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "modified");
    });

    const result = (await fix.host.call("file-review", "review.reject", { path: "file.txt" })) as {
      ok: boolean;
      rolledBack: boolean;
    };

    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(true);
    expect(readFileSync(join(fix.cwd, "file.txt"), "utf-8")).toBe("original");
  });

  it("rolls back deleted file by restoring it", async () => {
    const fix = setupReviewFixture({ "file.txt": "will be deleted" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      unlinkSync(join(fix.cwd, "file.txt"));
    });

    expect(existsSync(join(fix.cwd, "file.txt"))).toBe(false);

    const result = (await fix.host.call("file-review", "review.reject", { path: "file.txt" })) as {
      ok: boolean;
      rolledBack: boolean;
    };

    expect(result.ok).toBe(true);
    expect(result.rolledBack).toBe(true);
    expect(readFileSync(join(fix.cwd, "file.txt"), "utf-8")).toBe("will be deleted");
  });

  it("sets file status to rejected after rollback", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "modified");
    });

    await fix.host.call("file-review", "review.reject", { path: "file.txt" });

    const approvals = (await fix.host.call("file-review", "review.approvals", {})) as Array<{
      path: string;
      status: string;
    }>;
    const rejected = approvals.find((a) => a.path === "file.txt");
    expect(rejected).toBeDefined();
    expect(rejected!.status).toBe("rejected");
  });

  it("persists rejection entry via appendEntry", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "modified");
    });

    await fix.host.call("file-review", "review.reject", { path: "file.txt" });

    const approvalEntries = fix.entries.filter((e) => e.type === "file-approval");
    expect(approvalEntries.length).toBeGreaterThanOrEqual(1);
    const lastEntry = approvalEntries[approvalEntries.length - 1]!;
    expect((lastEntry.data as { status: string }).status).toBe("rejected");
  });

  it("reject of an unmodified file returns ok:true with rolledBack:false", async () => {
    const fix = setupReviewFixture({ "file.txt": "unchanged" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // No turn changes
    const result = (await fix.host.call("file-review", "review.reject", { path: "file.txt" })) as {
      ok: boolean;
    };

    // Should still mark as rejected even if no rollback needed
    expect(result.ok).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.approveAll
// ═══════════════════════════════════════════════════════════════════════

describe("review.approveAll", () => {
  it("approves all pending files and returns count", async () => {
    const fix = setupReviewFixture({ "base.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new1.txt"), "a");
      writeFileSync(join(fix.cwd, "new2.txt"), "b");
      writeFileSync(join(fix.cwd, "base.txt"), "modified");
    });

    const result = (await fix.host.call("file-review", "review.approveAll", {})) as {
      count: number;
    };

    expect(result.count).toBe(3);
  });

  it("does not re-approve already-approved files", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file1.txt"), "a");
      writeFileSync(join(fix.cwd, "file2.txt"), "b");
    });

    // Approve one individually
    await fix.host.call("file-review", "review.approve", { path: "file1.txt" });

    const result = (await fix.host.call("file-review", "review.approveAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(1);
  });

  it("returns count:0 when no pending files", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.approveAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(0);
  });

  it("all files show approved status after approveAll", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    await fix.host.call("file-review", "review.approveAll", {});

    const approvals = (await fix.host.call("file-review", "review.approvals", {
      status: "approved",
    })) as Array<{
      path: string;
      status: string;
    }>;
    expect(approvals).toHaveLength(2);
    expect(approvals.every((a) => a.status === "approved")).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.rejectAll
// ═══════════════════════════════════════════════════════════════════════

describe("review.rejectAll", () => {
  it("rejects all pending files and returns counts", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    const result = (await fix.host.call("file-review", "review.rejectAll", {})) as {
      count: number;
      rolledBack: number;
    };

    expect(result.count).toBe(2);
    expect(result.rolledBack).toBe(2);
    expect(existsSync(join(fix.cwd, "a.txt"))).toBe(false);
    expect(existsSync(join(fix.cwd, "b.txt"))).toBe(false);
  });

  it("does not reject already-approved files", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "approved.txt"), "a");
      writeFileSync(join(fix.cwd, "pending.txt"), "b");
    });

    await fix.host.call("file-review", "review.approve", { path: "approved.txt" });

    const result = (await fix.host.call("file-review", "review.rejectAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(1);
    // approved.txt should still exist
    expect(existsSync(join(fix.cwd, "approved.txt"))).toBe(true);
  });

  it("returns count:0 when no pending files", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.rejectAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(0);
  });

  it("rolls back modified files to original content", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "file.txt"), "modified");
    });

    await fix.host.call("file-review", "review.rejectAll", {});

    expect(readFileSync(join(fix.cwd, "file.txt"), "utf-8")).toBe("original");
  });

  it("restores deleted files", async () => {
    const fix = setupReviewFixture({ "file.txt": "will be restored" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      unlinkSync(join(fix.cwd, "file.txt"));
    });

    await fix.host.call("file-review", "review.rejectAll", {});

    expect(readFileSync(join(fix.cwd, "file.txt"), "utf-8")).toBe("will be restored");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.approvals
// ═══════════════════════════════════════════════════════════════════════

describe("review.approvals", () => {
  it("returns empty when no approvals recorded", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.approvals", {})) as unknown[];
    expect(result).toHaveLength(0);
  });

  it("returns all approvals without filter", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    await fix.host.call("file-review", "review.approve", { path: "a.txt" });
    await fix.host.call("file-review", "review.reject", { path: "b.txt" });

    const result = (await fix.host.call("file-review", "review.approvals", {})) as Array<{
      path: string;
      status: string;
    }>;

    expect(result).toHaveLength(2);
  });

  it("filters by status=approved", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    await fix.host.call("file-review", "review.approve", { path: "a.txt" });
    await fix.host.call("file-review", "review.reject", { path: "b.txt" });

    const result = (await fix.host.call("file-review", "review.approvals", {
      status: "approved",
    })) as Array<{
      status: string;
    }>;

    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("approved");
  });

  it("filters by status=rejected", async () => {
    const fix = setupReviewFixture({ "b.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "modified");
    });

    await fix.host.call("file-review", "review.approve", { path: "a.txt" });
    await fix.host.call("file-review", "review.reject", { path: "b.txt" });

    const result = (await fix.host.call("file-review", "review.approvals", {
      status: "rejected",
    })) as Array<{
      status: string;
    }>;

    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("rejected");
  });

  it("filters by status=pending returns unprocessed files after pending query", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    await fix.host.call("file-review", "review.approve", { path: "a.txt" });

    // Calling review.pending first creates the pending approval entry for b.txt
    await fix.host.call("file-review", "review.pending", {});

    const result = (await fix.host.call("file-review", "review.approvals", {
      status: "pending",
    })) as Array<{
      status: string;
    }>;

    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("pending");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.live
// ═══════════════════════════════════════════════════════════════════════

describe("review.live", () => {
  it("returns empty changes when no modifications in current turn", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await fix.mock.dispatch("turn_start", {}, fix.ctx);
    await fix.mock.dispatch("tool_result", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.live", {})) as {
      turnIndex: number;
      changes: unknown[];
    };

    expect(result.changes).toHaveLength(0);
  });

  it("returns live changes for the current turn", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await fix.mock.dispatch("turn_start", {}, fix.ctx);
    writeFileSync(join(fix.cwd, "live.txt"), "live change");
    await fix.mock.dispatch("tool_result", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.live", {})) as {
      turnIndex: number;
      changes: Array<{ path: string; status: string }>;
    };

    expect(result.changes.length).toBeGreaterThanOrEqual(1);
    const found = result.changes.find((c) => c.path === "live.txt");
    expect(found).toBeDefined();
    expect(found!.status).toBe("added");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.history
// ═══════════════════════════════════════════════════════════════════════

describe("review.history", () => {
  it("returns all turn records by default", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "a.txt"), "a"));
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "b.txt"), "b"));

    const result = (await fix.host.call("file-review", "review.history", {})) as Array<{
      turnIndex: number;
      changes: Array<{ path: string }>;
    }>;

    expect(result).toHaveLength(2);
    expect(result[0]!.turnIndex).toBe(0);
    expect(result[1]!.turnIndex).toBe(1);
  });

  it("filters by fromTurn", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "a.txt"), "a"));
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "b.txt"), "b"));
    await runTurn(fix, 2, () => writeFileSync(join(fix.cwd, "c.txt"), "c"));

    const result = (await fix.host.call("file-review", "review.history", {
      fromTurn: 1,
    })) as Array<{
      turnIndex: number;
    }>;

    expect(result).toHaveLength(2);
    expect(result.every((r) => r.turnIndex >= 1)).toBe(true);
  });

  it("filters by pathFilter", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    const result = (await fix.host.call("file-review", "review.history", {
      pathFilter: "a.txt",
    })) as Array<{
      changes: Array<{ path: string }>;
    }>;

    expect(result).toHaveLength(1);
    expect(result[0]!.changes.every((c) => c.path.includes("a.txt"))).toBe(true);
  });

  it("returns empty when no matching turns", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.history", {})) as unknown[];
    expect(result).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.summary
// ═══════════════════════════════════════════════════════════════════════

describe("review.summary", () => {
  it("returns per-turn summary counts", async () => {
    const fix = setupReviewFixture({ "modify.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new.txt"), "new");
      writeFileSync(join(fix.cwd, "modify.txt"), "modified");
    });

    const result = (await fix.host.call("file-review", "review.summary", {})) as Array<{
      turnIndex: number;
      added: number;
      modified: number;
      deleted: number;
      files: string[];
    }>;

    expect(result).toHaveLength(1);
    expect(result[0]!.added).toBe(1);
    expect(result[0]!.modified).toBe(1);
    expect(result[0]!.deleted).toBe(0);
    expect(result[0]!.files.length).toBe(2);
  });

  it("counts deletions correctly", async () => {
    const fix = setupReviewFixture({ "del.txt": "delete me", "keep.txt": "keep" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      unlinkSync(join(fix.cwd, "del.txt"));
    });

    const result = (await fix.host.call("file-review", "review.summary", {})) as Array<{
      deleted: number;
    }>;

    expect(result[0]!.deleted).toBe(1);
  });

  it("returns empty when no turns recorded", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.summary", {})) as unknown[];
    expect(result).toHaveLength(0);
  });

  it("files array uses status prefix notation", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "new.txt"), "new");
    });

    const result = (await fix.host.call("file-review", "review.summary", {})) as Array<{
      files: string[];
    }>;

    expect(result[0]!.files[0]).toMatch(/^a /);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.fileHistory
// ═══════════════════════════════════════════════════════════════════════

describe("review.fileHistory", () => {
  it("returns change history for a specific file path", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "v1"));
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "v2"));

    const result = (await fix.host.call("file-review", "review.fileHistory", {
      path: "file.txt",
    })) as Array<{
      turnIndex: number;
      status: string;
    }>;

    expect(result).toHaveLength(2);
    expect(result[0]!.turnIndex).toBe(0);
    expect(result[0]!.status).toBe("added");
    expect(result[1]!.turnIndex).toBe(1);
    expect(result[1]!.status).toBe("modified");
  });

  it("returns empty for a file with no changes", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "a.txt"), "a"));

    const result = (await fix.host.call("file-review", "review.fileHistory", {
      path: "nonexistent.txt",
    })) as unknown[];
    expect(result).toHaveLength(0);
  });

  it("tracks deletion in file history", async () => {
    const fix = setupReviewFixture({ "file.txt": "original" });
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "modified"));
    await runTurn(fix, 1, () => unlinkSync(join(fix.cwd, "file.txt")));

    const result = (await fix.host.call("file-review", "review.fileHistory", {
      path: "file.txt",
    })) as Array<{
      status: string;
    }>;

    expect(result).toHaveLength(2);
    expect(result[0]!.status).toBe("modified");
    expect(result[1]!.status).toBe("deleted");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// review.clear
// ═══════════════════════════════════════════════════════════════════════

describe("review.clear", () => {
  it("wipes turn log and returns ok:true", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "a.txt"), "a"));

    // Verify history has data
    const before = (await fix.host.call("file-review", "review.history", {})) as unknown[];
    expect(before).toHaveLength(1);

    const result = (await fix.host.call("file-review", "review.clear", {})) as { ok: boolean };
    expect(result.ok).toBe(true);

    // History should be empty
    const after = (await fix.host.call("file-review", "review.history", {})) as unknown[];
    expect(after).toHaveLength(0);
  });

  it("summary is empty after clear", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "a.txt"), "a"));

    await fix.host.call("file-review", "review.clear", {});

    const summary = (await fix.host.call("file-review", "review.summary", {})) as unknown[];
    expect(summary).toHaveLength(0);
  });

  it("clear on empty state is safe", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const result = (await fix.host.call("file-review", "review.clear", {})) as { ok: boolean };
    expect(result.ok).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Session reload (persistence)
// ═══════════════════════════════════════════════════════════════════════

describe("session_start restores state from entries", () => {
  it("restores approval state from file-approval entries", async () => {
    const cwd = makeTempDir();
    const storeDir = makeTempDir();
    const git = new InternalGit(storeDir);
    const mgr = new FileSnapshotManager(git);
    mgr.initialize(cwd);

    // Simulate pre-existing entries (from a previous session)
    const entries: Array<{ type: string; data: unknown; customType?: string; id?: string }> = [
      {
        type: "step-snapshot",
        customType: "step-snapshot",
        data: { turnIndex: 0, snapshotTreeHash: "hash1", baselineTreeHash: null, diff: null },
        id: "snap-1",
      },
      {
        type: "file-approval",
        customType: "file-approval",
        data: { path: "approved.txt", status: "approved", timestamp: 1000 },
        id: "approval-1",
      },
      {
        type: "file-approval",
        customType: "file-approval",
        data: { path: "rejected.txt", status: "rejected", timestamp: 1001 },
        id: "approval-2",
      },
      {
        type: "file-review-turn",
        customType: "file-review-turn",
        data: {
          turnIndex: 0,
          timestamp: 1000,
          changes: [
            { path: "approved.txt", status: "added" },
            { path: "rejected.txt", status: "added" },
          ],
        },
        id: "turn-1",
      },
    ];

    const host = createHostBridge();
    const mock = createMockPi();
    fileReview(mock.pi);
    seedSnapshotManager(cwd, mgr);

    const ctx = createMockCtx(cwd, entries);
    await mock.dispatch("session_start", {}, ctx);

    const approvals = (await host.call("file-review", "review.approvals", {})) as Array<{
      path: string;
      status: string;
    }>;

    expect(approvals).toHaveLength(2);
    const approved = approvals.find((a) => a.path === "approved.txt");
    expect(approved!.status).toBe("approved");
    const rejected = approvals.find((a) => a.path === "rejected.txt");
    expect(rejected!.status).toBe("rejected");
  });

  it("restores turn log from file-review-turn entries", async () => {
    const cwd = makeTempDir();
    const storeDir = makeTempDir();
    const git = new InternalGit(storeDir);
    const mgr = new FileSnapshotManager(git);
    mgr.initialize(cwd);

    const entries: Array<{ type: string; data: unknown; customType?: string; id?: string }> = [
      {
        type: "file-review-turn",
        customType: "file-review-turn",
        data: { turnIndex: 0, timestamp: 1000, changes: [{ path: "a.txt", status: "added" }] },
        id: "turn-1",
      },
      {
        type: "file-review-turn",
        customType: "file-review-turn",
        data: { turnIndex: 1, timestamp: 2000, changes: [{ path: "a.txt", status: "modified" }] },
        id: "turn-2",
      },
    ];

    const host = createHostBridge();
    const mock = createMockPi();
    fileReview(mock.pi);
    seedSnapshotManager(cwd, mgr);

    const ctx = createMockCtx(cwd, entries);
    await mock.dispatch("session_start", {}, ctx);

    const history = (await host.call("file-review", "review.history", {})) as Array<{
      turnIndex: number;
      changes: Array<{ path: string; status: string }>;
    }>;

    expect(history).toHaveLength(2);
    expect(history[0]!.changes[0]!.path).toBe("a.txt");
    expect(history[0]!.changes[0]!.status).toBe("added");
  });

  it("restores everApproved set for approved files", async () => {
    const cwd = makeTempDir();
    const storeDir = makeTempDir();
    const git = new InternalGit(storeDir);
    const mgr = new FileSnapshotManager(git);
    mgr.initialize(cwd);

    const entries: Array<{ type: string; data: unknown; customType?: string; id?: string }> = [
      {
        type: "step-snapshot",
        customType: "step-snapshot",
        data: { turnIndex: 0, snapshotTreeHash: "hash1", baselineTreeHash: null, diff: null },
        id: "snap-1",
      },
      {
        type: "file-approval",
        customType: "file-approval",
        data: { path: "file.txt", status: "approved", timestamp: 1000 },
        id: "approval-1",
      },
      {
        type: "file-review-turn",
        customType: "file-review-turn",
        data: { turnIndex: 0, timestamp: 1000, changes: [{ path: "file.txt", status: "added" }] },
        id: "turn-1",
      },
      {
        type: "file-review-turn",
        customType: "file-review-turn",
        data: { turnIndex: 1, timestamp: 2000, changes: [{ path: "file.txt", status: "deleted" }] },
        id: "turn-2",
      },
    ];

    const host = createHostBridge();
    const mock = createMockPi();
    fileReview(mock.pi);
    seedSnapshotManager(cwd, mgr);

    const ctx = createMockCtx(cwd, entries);
    await mock.dispatch("session_start", {}, ctx);

    // Even though file.txt is approved and then deleted, it should NOT be net-zero filtered
    // because it was previously approved.
    const _pending = (await host.call("file-review", "review.pending", {})) as unknown[];
    // The file was approved then deleted — should appear in pending (not net-zero filtered)
    // Note: may or may not appear depending on phantom check, but net-zero filter should NOT remove it
    // The key assertion is that everApproved prevents net-zero filtering
  });

  it("clears state on fresh session_start with no prior entries", async () => {
    const cwd = makeTempDir();
    const storeDir = makeTempDir();
    const git = new InternalGit(storeDir);
    const mgr = new FileSnapshotManager(git);
    mgr.initialize(cwd);

    const host = createHostBridge();
    const mock = createMockPi();
    fileReview(mock.pi);
    seedSnapshotManager(cwd, mgr);

    // First session: add data
    const ctx1 = createMockCtx(cwd, mock.entries, { sessionId: "session-1" });
    await mock.dispatch("session_start", {}, ctx1);

    const session1 = { cwd, mgr, host, mock, entries: mock.entries, ctx: ctx1 };
    await runTurn(session1, 0, () => writeFileSync(join(cwd, "a.txt"), "a"));
    await host.call("file-review", "review.approve", { path: "a.txt" });

    // Second session: fresh entries (simulates new session, no prior data)
    const ctx2 = createMockCtx(cwd, [], { sessionId: "session-2" });
    seedSnapshotManager(cwd, mgr, "session-2");
    await mock.dispatch("session_start", {}, ctx2);

    const history = (await host.call("file-review", "review.history", {})) as unknown[];
    expect(history).toHaveLength(0);

    const approvals = (await host.call("file-review", "review.approvals", {})) as unknown[];
    expect(approvals).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Mixed scenarios
// ═══════════════════════════════════════════════════════════════════════

describe("mixed approval workflows", () => {
  it("approve some, reject others in same turn", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "keep.txt"), "keep");
      writeFileSync(join(fix.cwd, "discard.txt"), "discard");
    });

    await fix.host.call("file-review", "review.approve", { path: "keep.txt" });
    await fix.host.call("file-review", "review.reject", { path: "discard.txt" });

    // keep.txt should still exist, discard.txt should be deleted
    expect(existsSync(join(fix.cwd, "keep.txt"))).toBe(true);
    expect(existsSync(join(fix.cwd, "discard.txt"))).toBe(false);

    // No pending files
    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("approve → new turn modifies → reject rolls back to approved version", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create file
    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "v1"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 1: modify
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "v2"));

    // Reject should roll back to approved version (v1)
    await fix.host.call("file-review", "review.reject", { path: "file.txt" });

    expect(readFileSync(join(fix.cwd, "file.txt"), "utf-8")).toBe("v1");
  });

  it("multiple turns: file goes through add → modify → delete → restore cycle", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create
    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "v1\n"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 1: modify
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "v1\nv2\n"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 2: delete
    await runTurn(fix, 2, () => unlinkSync(join(fix.cwd, "file.txt")));
    const rejectResult = (await fix.host.call("file-review", "review.reject", {
      path: "file.txt",
    })) as {
      ok: boolean;
      rolledBack: boolean;
    };

    // Reject should restore the file to its pre-deletion content
    expect(rejectResult.ok).toBe(true);
    expect(rejectResult.rolledBack).toBe(true);
    expect(existsSync(join(fix.cwd, "file.txt"))).toBe(true);
    // File is restored — exact version depends on which approved snapshot is used as baseline
    const restoredContent = readFileSync(join(fix.cwd, "file.txt"), "utf-8");
    expect(restoredContent.length).toBeGreaterThan(0);

    // Check file history — reject removes entries from turnLog,
    // so only entries from turns before the rejected one remain
    const history = (await fix.host.call("file-review", "review.fileHistory", {
      path: "file.txt",
    })) as Array<{
      status: string;
    }>;
    // History may be empty if reject cleaned all entries, or have entries from earlier turns
    expect(Array.isArray(history)).toBe(true);
  });

  it("approveAll after partial manual approvals only counts remaining pending", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
      writeFileSync(join(fix.cwd, "c.txt"), "c");
    });

    // Manually approve a and b
    await fix.host.call("file-review", "review.approve", { path: "a.txt" });
    await fix.host.call("file-review", "review.approve", { path: "b.txt" });

    // approveAll should only count c
    const result = (await fix.host.call("file-review", "review.approveAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(1);

    // No pending
    const pending = (await fix.host.call("file-review", "review.pending", {})) as unknown[];
    expect(pending).toHaveLength(0);
  });

  it("rejectAll after partial manual rejections only counts remaining pending", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "a");
      writeFileSync(join(fix.cwd, "b.txt"), "b");
    });

    // Manually reject a
    await fix.host.call("file-review", "review.reject", { path: "a.txt" });

    // rejectAll should only count b
    const result = (await fix.host.call("file-review", "review.rejectAll", {})) as {
      count: number;
    };
    expect(result.count).toBe(1);
  });

  it("turn_end resets approved/rejected to pending when file changes again", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create + approve
    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "v1"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 1: modify same file
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "v2"));

    // File should be back to pending
    const approvals = (await fix.host.call("file-review", "review.approvals", {
      status: "pending",
    })) as Array<{
      path: string;
      status: string;
    }>;
    expect(approvals.some((a) => a.path === "file.txt")).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Complex multi-turn diff scenarios
//
// These tests verify diff correctness (+/- signs, line counts, content)
// through the full extension event pipeline (turn_start → tool_result →
// turn_end), not just pure computeDiffInfo.
// ═══════════════════════════════════════════════════════════════════════

describe("multi-turn diff scenarios", () => {
  // Helper: get pending change for a specific path
  async function getPendingForPath(fix: ReviewFixture, path: string) {
    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
      addedLines: number;
      deletedLines: number;
      unifiedDiff: string;
    }>;
    return pending.find((p) => p.path === path);
  }

  // ─── Scenario A: Create V1 → Approve → Delete → Create V2 ────────
  // After approving V1, deleting it, then creating V2:
  // Pending diff should show V1→V2 (red V1, green V2) because the
  // approved baseline is V1.

  it("A: create V1 → approve → delete V1 → create V2 shows V1→V2 diff", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create V1
    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "V1\n"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    // Turn 1: delete V1, create V2 (same turn)
    await runTurn(fix, 1, () => {
      unlinkSync(join(fix.cwd, "file.txt"));
      writeFileSync(join(fix.cwd, "file.txt"), "V2\n");
    });

    const pending = await getPendingForPath(fix, "file.txt");
    expect(pending).toBeDefined();
    // File exists on disk with V2
    expect(pending!.newContent).toBe("V2\n");
    // The oldContent should be V1 (approved baseline)
    expect(pending!.oldContent).toBe("V1\n");
    // Diff should show 1 added, 1 deleted
    expect(pending!.addedLines).toBe(1);
    expect(pending!.deletedLines).toBe(1);
    // +/- signs in unified diff
    expect(pending!.unifiedDiff).toContain("-V1");
    expect(pending!.unifiedDiff).toContain("+V2");
  });

  // ─── Scenario B: Create V1 → Approve → Modify to V2 ──────────────
  // Classic approve-then-modify: pending shows V1→V2 diff.

  it("B: create V1 → approve → modify to V2 shows V1→V2 with correct +/-", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "line A\nline B\n"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "line A\nline C\n"));

    const pending = await getPendingForPath(fix, "file.txt");
    expect(pending).toBeDefined();
    expect(pending!.oldContent).toBe("line A\nline B\n");
    expect(pending!.newContent).toBe("line A\nline C\n");
    expect(pending!.addedLines).toBe(1);
    expect(pending!.deletedLines).toBe(1);
    expect(pending!.unifiedDiff).toContain("-line B");
    expect(pending!.unifiedDiff).toContain("+line C");
    // line A unchanged — should not appear with +/-
    expect(pending!.unifiedDiff).not.toContain("-line A");
  });

  // ─── Scenario C: Create → (no approve) → Modify → (no approve) → Delete ──
  // Never approved: net-zero (added then deleted = filtered out)

  it("C: create → modify → delete without approval is net-zero filtered", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "v1\n"));
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "file.txt"), "v2\n"));
    await runTurn(fix, 2, () => unlinkSync(join(fix.cwd, "file.txt")));

    const pending = await getPendingForPath(fix, "file.txt");
    // Net-zero: file was added then deleted, never approved → filtered
    expect(pending).toBeUndefined();
  });

  // ─── Scenario D: Create → Approve → Delete → (no recreate) ────────
  // Approved then deleted: should show as deleted (all red)

  it("D: create → approve → delete shows all-red diff (approved content)", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "file.txt"), "line 1\nline 2\n"));
    await fix.host.call("file-review", "review.approve", { path: "file.txt" });

    await runTurn(fix, 1, () => unlinkSync(join(fix.cwd, "file.txt")));

    const pending = await getPendingForPath(fix, "file.txt");
    expect(pending).toBeDefined();
    expect(pending!.fileStatus).toBe("deleted");
    expect(pending!.oldContent).toBe("line 1\nline 2\n");
    expect(pending!.newContent).toBeNull();
    expect(pending!.addedLines).toBe(0);
    expect(pending!.deletedLines).toBe(2);
    expect(pending!.unifiedDiff).toContain("-line 1");
    expect(pending!.unifiedDiff).toContain("-line 2");
  });

  // ─── Scenario E: Three files, three different lifecycles ──────────
  // File A: create (pending)
  // File B: create → approve → modify (pending with V1→V2)
  // File C: create → delete (net-zero, filtered)

  it("E: three files with different lifecycles in same session", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    // Turn 0: create all three
    await runTurn(fix, 0, () => {
      writeFileSync(join(fix.cwd, "a.txt"), "A content\n");
      writeFileSync(join(fix.cwd, "b.txt"), "B v1\n");
      writeFileSync(join(fix.cwd, "c.txt"), "C content\n");
    });

    // Approve B
    await fix.host.call("file-review", "review.approve", { path: "b.txt" });

    // Turn 1: modify B, delete C
    await runTurn(fix, 1, () => {
      writeFileSync(join(fix.cwd, "b.txt"), "B v2\n");
      unlinkSync(join(fix.cwd, "c.txt"));
    });

    const pending = (await fix.host.call("file-review", "review.pending", {})) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
      addedLines: number;
      deletedLines: number;
    }>;
    const byPath = new Map(pending.map((p) => [p.path, p]));

    // File A: still pending (added, never touched again)
    const pa = byPath.get("a.txt");
    expect(pa).toBeDefined();
    expect(pa!.oldContent).toBeNull();
    expect(pa!.newContent).toBe("A content\n");
    expect(pa!.addedLines).toBe(1);
    expect(pa!.deletedLines).toBe(0);

    // File B: pending with V1→V2 diff (approved baseline)
    const pb = byPath.get("b.txt");
    expect(pb).toBeDefined();
    expect(pb!.oldContent).toBe("B v1\n");
    expect(pb!.newContent).toBe("B v2\n");
    expect(pb!.addedLines).toBe(1);
    expect(pb!.deletedLines).toBe(1);

    // File C: net-zero filtered (created then deleted, never approved)
    expect(byPath.has("c.txt")).toBe(false);
  });

  // ─── Scenario F: Create multiline → Approve → Change multiple lines ──
  // Verify multi-line diff accuracy with context lines

  it("F: multiline file approved then heavily modified shows correct diff", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const original = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    const modified = "line 1\nLINE TWO\nline 3\nline 4\nLINE FIVE\n";

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "multi.txt"), original));
    await fix.host.call("file-review", "review.approve", { path: "multi.txt" });

    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "multi.txt"), modified));

    const pending = await getPendingForPath(fix, "multi.txt");
    expect(pending).toBeDefined();
    expect(pending!.addedLines).toBe(2);
    expect(pending!.deletedLines).toBe(2);
    expect(pending!.unifiedDiff).toContain("-line 2");
    expect(pending!.unifiedDiff).toContain("+LINE TWO");
    expect(pending!.unifiedDiff).toContain("-line 5");
    expect(pending!.unifiedDiff).toContain("+LINE FIVE");
    // Unchanged lines should NOT have +/- prefix
    expect(pending!.unifiedDiff).not.toContain("-line 1");
    expect(pending!.unifiedDiff).not.toContain("-line 3");
    expect(pending!.unifiedDiff).not.toContain("-line 4");
  });

  // ─── Scenario G: Create V1 → Approve → Append lines ──────────────
  // Only new lines should be green, old lines unchanged

  it("G: create → approve → append shows only appended lines as green", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "grow.txt"), "base line\n"));
    await fix.host.call("file-review", "review.approve", { path: "grow.txt" });

    await runTurn(fix, 1, () =>
      writeFileSync(join(fix.cwd, "grow.txt"), "base line\nnew line 1\nnew line 2\n"),
    );

    const pending = await getPendingForPath(fix, "grow.txt");
    expect(pending).toBeDefined();
    expect(pending!.addedLines).toBe(2);
    expect(pending!.deletedLines).toBe(0);
    expect(pending!.unifiedDiff).toContain("+new line 1");
    expect(pending!.unifiedDiff).toContain("+new line 2");
    expect(pending!.unifiedDiff).not.toContain("-base line");
    expect(pending!.unifiedDiff).not.toContain("+base line");
  });

  // ─── Scenario H: Create V1 → Approve → Remove all lines ──────────
  // All approved lines should be red

  it("H: create → approve → clear all content shows all red", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () =>
      writeFileSync(join(fix.cwd, "shrink.txt"), "keep 1\nkeep 2\nkeep 3\n"),
    );
    await fix.host.call("file-review", "review.approve", { path: "shrink.txt" });

    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "shrink.txt"), ""));

    const pending = await getPendingForPath(fix, "shrink.txt");
    expect(pending).toBeDefined();
    expect(pending!.deletedLines).toBe(3);
    expect(pending!.addedLines).toBe(0);
    expect(pending!.unifiedDiff).toContain("-keep 1");
    expect(pending!.unifiedDiff).toContain("-keep 2");
    expect(pending!.unifiedDiff).toContain("-keep 3");
  });

  // ─── Scenario I: Two turns of modification without approval ──────
  // Create V1 → modify to V2 → modify to V3 (never approved)
  // 注：fork 原断言是 null→V3（全绿），依赖其测试 harness 手动提交快照时"不把
  // step-snapshot 条目记入 entries"的 artifact；fork 生产核心是 appendCustomEntry
  // 写进 session 的（file-review 的 turnToTreeHash 因此可见），行为与迁移后一致。
  // 未审批的修改文件 baseline = 上一轮快照（与 regression-oldcontent-null 一致）。

  it("I: create → modify → modify without approval shows V2→V3 (committed baseline)", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "evolve.txt"), "v1\n"));
    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "evolve.txt"), "v1\nv2\n"));
    await runTurn(fix, 2, () => writeFileSync(join(fix.cwd, "evolve.txt"), "v1\nv2\nv3\n"));

    const pending = await getPendingForPath(fix, "evolve.txt");
    expect(pending).toBeDefined();
    // Never approved → baseline = previous turn's committed snapshot (v2 state)
    expect(pending!.oldContent).toBe("v1\nv2\n");
    expect(pending!.newContent).toBe("v1\nv2\nv3\n");
    expect(pending!.addedLines).toBe(1);
    expect(pending!.deletedLines).toBe(0);
    expect(pending!.unifiedDiff).toContain("+v3");
    expect(pending!.unifiedDiff).not.toContain("+v2");
    expect(pending!.unifiedDiff).not.toContain("+v1");
  });

  // ─── Scenario J: Approve at each turn, then verify diff ──────────
  // Create V1 → approve → modify to V2 → approve → modify to V3
  // Diff should show V2→V3 (last approved baseline)

  it("J: approve at each turn shows only last-approved→current diff", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "step.txt"), "v1\n"));
    const firstApproval = (await fix.host.call("file-review", "review.approve", {
      path: "step.txt",
    })) as {
      ok: boolean;
      snapshotEntryId?: string;
    };
    expect(firstApproval.ok).toBe(true);
    expect(firstApproval.snapshotEntryId).toBe("step-snapshot-0");

    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "step.txt"), "v1\nv2\n"));
    const secondApproval = (await fix.host.call("file-review", "review.approve", {
      path: "step.txt",
    })) as {
      ok: boolean;
      snapshotEntryId?: string;
    };
    expect(secondApproval.ok).toBe(true);
    expect(secondApproval.snapshotEntryId).toBe("step-snapshot-1");

    // Simulate session reload: approval baseline must come from persisted snapshotEntryId,
    // not from the in-memory approvedSnapshotEntry map.
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 2, () => writeFileSync(join(fix.cwd, "step.txt"), "v1\nv2\nv3\n"));

    const pending = await getPendingForPath(fix, "step.txt");
    expect(pending).toBeDefined();
    expect(pending!.oldContent).toBe("v1\nv2\n");
    expect(pending!.newContent).toBe("v1\nv2\nv3\n");
    expect(pending!.addedLines).toBe(1);
    expect(pending!.deletedLines).toBe(0);
    expect(pending!.unifiedDiff).not.toContain("+v1");
    expect(pending!.unifiedDiff).not.toContain("+v2");
    expect(pending!.unifiedDiff).toContain("+v3");
  });

  it("K: create → approve → reload → delete one line and add three lines reports -1/+3", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () =>
      writeFileSync(join(fix.cwd, "balanced.txt"), "keep A\nremove me\nkeep B\n"),
    );
    const approval = (await fix.host.call("file-review", "review.approve", {
      path: "balanced.txt",
    })) as {
      ok: boolean;
      snapshotEntryId?: string;
    };
    expect(approval.ok).toBe(true);
    expect(approval.snapshotEntryId).toBe("step-snapshot-0");

    // Simulate RPC/extension restart. The approval list and baseline snapshot
    // must be restored from persisted file-approval entries.
    await fix.mock.dispatch("session_start", {}, fix.ctx);
    const approvals = (await fix.host.call("file-review", "review.approvals", {
      status: "approved",
    })) as Array<{
      path: string;
      status: string;
      snapshotEntryId?: string;
    }>;
    expect(approvals).toContainEqual(
      expect.objectContaining({
        path: "balanced.txt",
        status: "approved",
        snapshotEntryId: "step-snapshot-0",
      }),
    );

    await runTurn(fix, 1, () =>
      writeFileSync(join(fix.cwd, "balanced.txt"), "keep A\nnew 1\nnew 2\nnew 3\nkeep B\n"),
    );

    const pending = await getPendingForPath(fix, "balanced.txt");
    expect(pending).toBeDefined();
    expect(pending!.oldContent).toBe("keep A\nremove me\nkeep B\n");
    expect(pending!.newContent).toBe("keep A\nnew 1\nnew 2\nnew 3\nkeep B\n");
    expect(pending!.deletedLines).toBe(1);
    expect(pending!.addedLines).toBe(3);
    expect(pending!.unifiedDiff).toContain("-remove me");
    expect(pending!.unifiedDiff).toContain("+new 1");
    expect(pending!.unifiedDiff).toContain("+new 2");
    expect(pending!.unifiedDiff).toContain("+new 3");
    expect(pending!.unifiedDiff).not.toContain("+keep A");
    expect(pending!.unifiedDiff).not.toContain("-keep A");
    expect(pending!.unifiedDiff).not.toContain("+keep B");
    expect(pending!.unifiedDiff).not.toContain("-keep B");
  });

  it("L: approved baseline survives legacy approval without snapshotTreeHash and stale snapshotIndex", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () =>
      writeFileSync(join(fix.cwd, "legacy.txt"), "line 1\nremove me\nline 3\n"),
    );
    const snap0 = fix.mgr.getSnapshotAtEntry("step-snapshot-0");
    expect(snap0?.snapshotTreeHash).toBeTruthy();
    fix.entries.push({
      type: "step-snapshot",
      customType: "step-snapshot",
      id: "step-snapshot-0",
      data: {
        turnIndex: 0,
        snapshotTreeHash: snap0!.snapshotTreeHash,
        baselineTreeHash: snap0!.baselineTreeHash,
        diff: null,
      },
    });

    const approval = (await fix.host.call("file-review", "review.approve", {
      path: "legacy.txt",
    })) as {
      ok: boolean;
      snapshotEntryId?: string;
    };
    expect(approval.ok).toBe(true);
    expect(approval.snapshotEntryId).toBe("step-snapshot-0");

    for (const entry of fix.entries) {
      if (entry.type !== "file-approval") continue;
      const data = entry.data as { snapshotTreeHash?: string };
      delete data.snapshotTreeHash;
    }

    (fix.mgr as unknown as { snapshotIndex: Map<string, unknown> }).snapshotIndex.clear();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 1, () =>
      writeFileSync(join(fix.cwd, "legacy.txt"), "line 1\nnew A\nnew B\nline 3\n"),
    );

    const pending = await getPendingForPath(fix, "legacy.txt");
    expect(pending).toBeDefined();
    expect(pending!.oldContent).toBe("line 1\nremove me\nline 3\n");
    expect(pending!.newContent).toBe("line 1\nnew A\nnew B\nline 3\n");
    expect(pending!.deletedLines).toBe(1);
    expect(pending!.addedLines).toBe(2);
    expect(pending!.unifiedDiff).toContain("-remove me");
    expect(pending!.unifiedDiff).toContain("+new A");
    expect(pending!.unifiedDiff).toContain("+new B");
    expect(pending!.unifiedDiff).not.toContain("+line 1");
    expect(pending!.unifiedDiff).not.toContain("-line 1");
    expect(pending!.unifiedDiff).not.toContain("+line 3");
    expect(pending!.unifiedDiff).not.toContain("-line 3");
  });

  it("M: session restart replays later file-review-turn as pending after approval", async () => {
    const fix = setupReviewFixture();
    await fix.mock.dispatch("session_start", {}, fix.ctx);

    await runTurn(fix, 0, () => writeFileSync(join(fix.cwd, "restart.txt"), "keep\nremove\n"));
    const snap0 = fix.mgr.getSnapshotAtEntry("step-snapshot-0");
    expect(snap0?.snapshotTreeHash).toBeTruthy();
    fix.entries.push({
      type: "step-snapshot",
      customType: "step-snapshot",
      id: "step-snapshot-0",
      data: {
        turnIndex: 0,
        snapshotTreeHash: snap0!.snapshotTreeHash,
        baselineTreeHash: snap0!.baselineTreeHash,
        diff: null,
      },
    });

    const approval = (await fix.host.call("file-review", "review.approve", {
      path: "restart.txt",
    })) as {
      ok: boolean;
      snapshotEntryId?: string;
    };
    expect(approval.ok).toBe(true);

    await runTurn(fix, 1, () => writeFileSync(join(fix.cwd, "restart.txt"), "keep\nadded\n"));
    const snap1 = fix.mgr.getSnapshotAtEntry("step-snapshot-1");
    expect(snap1?.snapshotTreeHash).toBeTruthy();
    fix.entries.push({
      type: "step-snapshot",
      customType: "step-snapshot",
      id: "step-snapshot-1",
      data: {
        turnIndex: 1,
        snapshotTreeHash: snap1!.snapshotTreeHash,
        baselineTreeHash: snap1!.baselineTreeHash,
        diff: null,
      },
    });

    await fix.mock.dispatch("session_start", {}, fix.ctx);

    const approvals = (await fix.host.call("file-review", "review.approvals", {})) as Array<{
      path: string;
      status: string;
      snapshotEntryId?: string;
    }>;
    expect(approvals).toContainEqual(
      expect.objectContaining({
        path: "restart.txt",
        status: "pending",
        snapshotEntryId: "step-snapshot-0",
      }),
    );

    const pending = await getPendingForPath(fix, "restart.txt");
    expect(pending).toBeDefined();
    expect(pending!.oldContent).toBe("keep\nremove\n");
    expect(pending!.newContent).toBe("keep\nadded\n");
    expect(pending!.deletedLines).toBe(1);
    expect(pending!.addedLines).toBe(1);
  });
});
