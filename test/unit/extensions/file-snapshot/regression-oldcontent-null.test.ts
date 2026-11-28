/**
 * Regression test: modified file shows correct oldContent, not null.
 *
 * Bug: When session starts from an empty directory and a file is created then
 * modified (possibly across turns or within one turn), review.pending returns
 * oldContent: null even though fileStatus is "modified". This makes the diff
 * appear as all-green (all additions) instead of a proper modification diff.
 *
 * Root cause: sessionStartTreeHash is null for empty-dir sessions. When the file
 * is committed (getLiveChanges finds no change), batchDiff falls back to
 * sessionStartTreeHash which returns oldContent: null.
 *
 * Fix: When oldContent is null but fileStatus is "modified", search previous
 * turn snapshots for the pre-modification content.
 *
 * 迁移自 fork（标签 fork-final-0.78.14）test/regression-oldcontent-null.test.ts：
 * channel mock 换成 fd3 桥宿主；每轮快照提交改由 _compat 的 turn_end 驱动完成；
 * 断言未放宽。
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  type MockPiHandle,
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
  const d = join(tmpdir(), `pi-reg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  tempDirs.push(d);
  return d;
}

async function runTurn(
  mock: MockPiHandle,
  turnIndex: number,
  actions: () => void,
  ctx: ReturnType<typeof createMockCtx>,
) {
  actions();
  // Simulate turn_end —— 快照提交由 _compat 的 turn_end 驱动完成（fork 由核心做）
  await mock.dispatch("turn_end", { turnIndex }, ctx);
}

describe("regression: modified file oldContent null bug", () => {
  it("create V1 → modify to V2 in turn 1 → pending shows V1→V2 diff", async () => {
    const cwd = makeTempDir(); // empty dir → sessionStartTreeHash = null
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
    await runTurn(
      mock,
      0,
      () => {
        writeFileSync(join(cwd, "file.txt"), "V1\n");
      },
      ctx,
    );

    // Turn 1: modify file.txt = "V2"
    await runTurn(
      mock,
      1,
      () => {
        writeFileSync(join(cwd, "file.txt"), "V2\n");
      },
      ctx,
    );

    // Query pending
    const pending = (await host.call("file-review", "review.pending")) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
      addedLines: number;
      deletedLines: number;
    }>;

    const fileEntry = pending.find((p) => p.path === "file.txt");
    expect(fileEntry).toBeDefined();

    // THE KEY ASSERTION: oldContent should be "V1\n" not null
    expect(fileEntry!.fileStatus).toBe("modified");
    expect(fileEntry!.oldContent).toBe("V1\n");
    expect(fileEntry!.newContent).toBe("V2\n");
    expect(fileEntry!.deletedLines).toBe(1);
    expect(fileEntry!.addedLines).toBe(1);
  });

  it("create V1 only → pending shows all-green (added)", async () => {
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

    // Turn 0: create file only
    await runTurn(
      mock,
      0,
      () => {
        writeFileSync(join(cwd, "new.txt"), "content\n");
      },
      ctx,
    );

    const pending = (await host.call("file-review", "review.pending")) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    const fileEntry = pending.find((p) => p.path === "new.txt");
    expect(fileEntry).toBeDefined();
    // New file should have oldContent: null (correct for "added")
    expect(fileEntry!.fileStatus).toBe("added");
    expect(fileEntry!.oldContent).toBeNull();
  });

  it("create V1 → modify to V2 → modify to V3 → pending shows V2→V3 diff", async () => {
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

    // Turn 0: create
    await runTurn(
      mock,
      0,
      () => {
        writeFileSync(join(cwd, "multi.txt"), "V1\n");
      },
      ctx,
    );

    // Turn 1: modify to V2
    await runTurn(
      mock,
      1,
      () => {
        writeFileSync(join(cwd, "multi.txt"), "V2\n");
      },
      ctx,
    );

    // Turn 2: modify to V3
    await runTurn(
      mock,
      2,
      () => {
        writeFileSync(join(cwd, "multi.txt"), "V3\n");
      },
      ctx,
    );

    const pending = (await host.call("file-review", "review.pending")) as Array<{
      path: string;
      fileStatus: string;
      oldContent: string | null;
      newContent: string | null;
    }>;

    const fileEntry = pending.find((p) => p.path === "multi.txt");
    expect(fileEntry).toBeDefined();
    expect(fileEntry!.fileStatus).toBe("modified");
    // oldContent should be the previous version (V2), not null
    expect(fileEntry!.oldContent).not.toBeNull();
    expect(fileEntry!.newContent).toBe("V3\n");
  });
});
