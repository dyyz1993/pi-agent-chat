/**
 * @vitest-environment happy-dom
 *
 * Git 面板照原型重排（第 4 期 K8）：中文文案接上 i18n、头部「提交」「推送」文字按钮 + 领先/落后、
 * 文件行 = 状态字母 + 等宽完整路径、提交列表默认展开。
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExplorerStore } from "../../../src/mainview/stores/use-explorer-store";
import { useGitStore } from "../../../src/mainview/stores/use-git-store";
import { GitPanel } from "../../../src/mainview/components/git/GitPanel";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
  }),
}));

describe("GitPanel (K8 prototype alignment)", () => {
  const fetchLog = vi.fn(async () => {});
  const refreshAll = vi.fn(async () => {});
  const push = vi.fn(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    useExplorerStore.setState({ currentPath: "/repo" });
    useGitStore.setState({
      isGitRepo: true,
      branch: "feat/pill-fix",
      ahead: 2,
      behind: 0,
      staged: [],
      changed: [{ path: "src/mainview/components/chat/MessageCard.tsx", status: "modified", additions: 5, deletions: 1 }],
      untracked: ["docs/new.md"],
      commits: [
        { hash: "a1b2c3d4e5f6", shortHash: "a1b2c3d", message: "fix: stop prefilling demo token", author: "u", date: new Date().toISOString() },
      ],
      loadingCommits: false,
      currentDiff: null,
      loadingDiff: false,
      expandedCommits: new Set(),
      commitFiles: {},
      loadingCommitFiles: new Set(),
      branches: [],
      loadingBranches: false,
      worktrees: [],
      loadingAction: null,
      fetchLog,
      refreshAll,
      push,
    });
  });

  afterEach(cleanup);

  it("renders branch + ahead/behind + text Commit and Push buttons in the header", () => {
    render(<GitPanel hideOuterShell />);
    expect(screen.getByTestId("git-branch-button").textContent).toContain("feat/pill-fix");
    expect(screen.getByTestId("git-ahead-behind").textContent).toBe('aheadBehind:{"ahead":2,"behind":0}');
    expect(screen.getByTestId("git-commit-button").textContent).toContain("commit");
    expect(screen.getByTestId("git-push-button").textContent).toContain("push");
    fireEvent.click(screen.getByTestId("git-push-button"));
    expect(push).toHaveBeenCalledWith("/repo");
  });

  it("shows a leading status letter and the full mono path for each changed / untracked file", () => {
    render(<GitPanel hideOuterShell />);
    const rows = screen.getAllByTestId("git-file-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute("data-status")).toBe("modified");
    expect(rows[0].textContent).toContain("M");
    expect(rows[0].textContent).toContain("src/mainview/components/chat/MessageCard.tsx");
    expect(rows[1].getAttribute("data-status")).toBe("untracked");
    expect(rows[1].textContent).toContain("?");
    expect(rows[1].textContent).toContain("docs/new.md");
  });

  it("expands recent commits by default and renders shortHash + message on one row", () => {
    render(<GitPanel hideOuterShell />);
    expect(screen.getByTestId("git-commits-toggle").getAttribute("aria-expanded")).toBe("true");
    const row = screen.getByTestId("git-commit-row");
    expect(screen.getByTestId("git-commit-hash").textContent).toBe("a1b2c3d");
    expect(row.textContent).toContain("fix: stop prefilling demo token");
  });

  it("opens a hint instead of a dead commit box when Commit is clicked with nothing staged", () => {
    render(<GitPanel hideOuterShell />);
    expect(screen.queryByTestId("git-commit-input")).toBeNull();
    fireEvent.click(screen.getByTestId("git-commit-button"));
    expect(screen.getByTestId("git-commit-input-empty").textContent).toContain("nothingStaged");
  });

  it("uses i18n keys for the non-repo empty state", () => {
    useGitStore.setState({ isGitRepo: false });
    render(<GitPanel hideOuterShell />);
    expect(screen.getByTestId("git-not-repo").textContent).toContain("notGitRepo");
    expect(screen.getByTestId("git-not-repo").textContent).not.toContain("Not a Git repository");
  });
});
