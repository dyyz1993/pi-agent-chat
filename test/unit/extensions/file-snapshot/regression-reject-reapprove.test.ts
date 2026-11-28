/**
 * Regression: approve baseline incorrect after reject-then-recreate cycle.
 *
 * Scenario:
 *   Turn 0: create file.txt = "V1" → reject (rollback to nothing)
 *   Turn 1: create file.txt = "V1" again → approve
 *   Turn 2: modify file.txt = "V2" → pending should show V1→V2 diff
 *
 * Bug: diff shows all-green (only additions, no deletions) because
 * approvedSnapshotEntry points to wrong baseline.
 *
 * 迁移自 fork（标签 fork-final-0.78.14）test/regression-reject-reapprove.test.ts：
 * channel mock 换成 fd3 桥宿主（test/helpers/extensions/host-bridge）；每轮快照
 * 提交不再手动调 mgr.onTurnEnd（fork 由核心做，迁移后由 _compat 的 turn_end
 * 驱动做，dispatch 时自动提交）；断言未放宽。
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import fileReview from "../../../../extensions/file-review/index.ts";
import { FileSnapshotManager } from "../../../../extensions/_compat/file-store/file-snapshot-manager";
import { InternalGit } from "../../../../extensions/_compat/file-store/internal-git";
import {
  createHostBridge,
  createMockCtx,
  createMockPi,
  seedSnapshotManager,
  teardownForkExtMocks,
} from "../../../helpers/extensions/fork-ext-mocks";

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
  const d = join(tmpdir(), `pi-rej-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  tempDirs.push(d);
  return d;
}

describe("regression: reject then recreate then approve then modify", () => {
  it("create→reject→create→approve→modify shows correct V1→V2 diff", async () => {
    const cwd = makeTempDir();
    const storeDir = makeTempDir();
    const git = new InternalGit(storeDir);
    const mgr = new FileSnapshotManager(git);
    mgr.initialize(cwd);

    const host = createHostBridge();
    const mock = createMockPi();
    fileReview(mock.pi);
    seedSnapshotManager(cwd, mgr);
    const ctx = createMockCtx(cwd, mock.entries);
    await mock.dispatch("session_start", {}, ctx);

    // Turn 0: create file.txt = "V1"
    writeFileSync(join(cwd, "file.txt"), "V1\n");
    await mock.dispatch("turn_start", {}, ctx);
    await mock.dispatch("tool_result", {}, ctx);
    await mock.dispatch("turn_end", { turnIndex: 0 }, ctx);

    // Verify pending shows file as added
    let pending = (await host.call("file-review", "review.pending")) as Array<{
      path: string;
      fileStatus: string;
      oldContent?: string | null;
      newContent?: string | null;
      addedLines?: number;
      deletedLines?: number;
    }>;
    expect(pending.find((p) => p.path === "file.txt")).toBeDefined();

    // Reject: file should be deleted
    const rejectResult = (await host.call("file-review", "review.reject", {
      path: "file.txt",
    })) as {
      ok: boolean;
      rolledBack: boolean;
    };
    expect(rejectResult.ok).toBe(true);
    expect(existsSync(join(cwd, "file.txt"))).toBe(false);

    // Turn 1: create file.txt = "V1" again
    writeFileSync(join(cwd, "file.txt"), "V1\n");
    await mock.dispatch("turn_start", {}, ctx);
    await mock.dispatch("tool_result", {}, ctx);
    await mock.dispatch("turn_end", { turnIndex: 1 }, ctx);

    // Approve
    const approveResult = (await host.call("file-review", "review.approve", {
      path: "file.txt",
    })) as { ok: boolean };
    expect(approveResult.ok).toBe(true);

    // Turn 2: modify file.txt = "V2"
    writeFileSync(join(cwd, "file.txt"), "V2\n");
    await mock.dispatch("turn_start", {}, ctx);
    await mock.dispatch("tool_result", {}, ctx);
    await mock.dispatch("turn_end", { turnIndex: 2 }, ctx);

    // Query pending — THE KEY CHECK
    pending = (await host.call("file-review", "review.pending")) as Array<{
      path: string;
      fileStatus: string;
      oldContent?: string | null;
      newContent?: string | null;
      addedLines?: number;
      deletedLines?: number;
    }>;

    const fileEntry = pending.find((p) => p.path === "file.txt");
    console.log(
      "After reject→recreate→approve→modify:",
      fileEntry
        ? JSON.stringify({
            fileStatus: fileEntry.fileStatus,
            oldContent: fileEntry.oldContent,
            newContent: fileEntry.newContent,
            addedLines: fileEntry.addedLines,
            deletedLines: fileEntry.deletedLines,
          })
        : "NOT IN PENDING",
    );

    if (fileEntry) {
      // Should show V1→V2 diff with both additions and deletions
      expect(fileEntry.fileStatus).toBe("modified");
      expect(fileEntry.oldContent).toBe("V1\n");
      expect(fileEntry.newContent).toBe("V2\n");
      expect(fileEntry.deletedLines).toBe(1); // ← THE BUG: should have deletions
      expect(fileEntry.addedLines).toBe(1);
    }
  });
});
