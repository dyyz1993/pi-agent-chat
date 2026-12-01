/**
 * 侧栏每行的分支名（会话优先侧栏，2026-12-01）。
 *
 * 分支按目录问 `git.status`（带 repoPath，不依赖当前项目——`useGitStore` 那份是"最后一次 fetch 的项目"，
 * 跨项目列表不能复用）。每个目录 2 分钟内只问一次、非 git 目录记住空结果、一轮最多问 12 个目录，
 * 这样列表再长成本也有界。
 */
import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../lib/api-client";

const TTL_MS = 120_000;
const MAX_FETCH_PER_ROUND = 12;
const cache = new Map<string, { branch: string | null; at: number }>();
const inFlight = new Set<string>();

export async function fetchBranchLabel(repoPath: string): Promise<string | null> {
  const hit = cache.get(repoPath);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.branch;
  try {
    const result = (await apiClient.call("git.status", { repoPath })) as { branch?: string };
    const trimmed = result.branch?.trim();
    // 非 git 目录返回空串：也记成 null（"" 不是分支名）
    const branch = trimmed?.length ? trimmed : null;
    cache.set(repoPath, { branch, at: Date.now() });
    return branch;
  } catch {
    // 不是 git 目录 / 路径没了：记住空结果，别每轮都重试
    cache.set(repoPath, { branch: null, at: Date.now() });
    return null;
  }
}

/** 目录列表 → { 目录: 分支名 }（没有分支的目录不出现在结果里）。 */
export function useBranchLabels(paths: string[]): Record<string, string> {
  const [labels, setLabels] = useState<Record<string, string>>({});
  const signature = useMemo(() => [...new Set(paths)].sort().join("\n"), [paths]);

  useEffect(() => {
    let cancelled = false;
    const list = signature ? signature.split("\n") : [];
    const pending = list
      .filter((p) => !cache.has(p) && !inFlight.has(p))
      .slice(0, MAX_FETCH_PER_ROUND);
    const fresh = list.filter((p) => {
      const hit = cache.get(p);
      return hit && hit.branch && Date.now() - hit.at < TTL_MS;
    });
    if (fresh.length > 0) {
      setLabels((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const p of fresh) {
          const branch = cache.get(p)?.branch ?? null;
          if (branch && next[p] !== branch) {
            next[p] = branch;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (pending.length === 0) return () => {};
    for (const p of pending) inFlight.add(p);
    void Promise.all(pending.map((p) => fetchBranchLabel(p))).then((results) => {
      for (const p of pending) inFlight.delete(p);
      if (cancelled) return;
      setLabels((prev) => {
        const next = { ...prev };
        pending.forEach((p, index) => {
          const branch = results[index];
          if (branch) next[p] = branch;
        });
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [signature]);

  return labels;
}
