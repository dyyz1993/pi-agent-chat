/**
 * learning 迁移测试的隔离辅助。
 *
 * fork 的部分测试直接读写真实 `~/.pi/agent`（LearningStore 缺省走
 * getAgentDir()）与真实 `~/.pi/agent/learning`（skip-rules 的
 * getGlobalLearningDir 用 homedir 拼路径，不认 PI_CODING_AGENT_DIR）。
 * 本仓的硬性要求是测试不得触碰用户真实目录，所以凡是构造 LearningStore
 * 或触发 prefetch 的套件都必须先调 installIsolation()：
 *  - PI_CODING_AGENT_DIR → 临时 agent 目录（store / session data 全隔离）；
 *  - HOME → 临时 home（getGlobalLearningDir 的 `~/.pi/agent/learning` 隔离）。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IsolationHandle {
  root: string;
  agentDir: string;
  homeDir: string;
  restore: () => void;
}

export function installIsolation(label: string): IsolationHandle {
  const root = mkdtempSync(join(tmpdir(), `learning-test-${label}-`));
  const agentDir = join(root, "agent");
  const homeDir = join(root, "home");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedHome = process.env.HOME;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HOME = homeDir;
  return {
    root,
    agentDir,
    homeDir,
    restore: () => {
      if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    },
  };
}
