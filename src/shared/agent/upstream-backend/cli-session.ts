/**
 * CLI 异常死亡后的孤儿清理。
 *
 * 上游的 bash 工具给每条命令 `detached: true`（自己的进程组 + 会话），bash-ext 的受管
 * 命令同样如此。CLI 被 `kill -9` 之后这些命令继续跑：它们不在 CLI 的进程组里，CLI 死后
 * 父子关系也没了，事后无从找起（macOS 上连读别的进程的环境都做不到，环境变量标记
 * 这条路只在 Linux 通）。
 *
 * 所以趁 CLI 还活着的时候记：CLI 存活期间，app 在工具开始执行后的几个时间点拍一张
 * 进程树快照，记下 CLI 的全部后代进程和它们的**启动时间**。CLI **异常**退出后按这份
 * 记录清理：
 *
 *  - 先核对启动时间——PID 被别的进程复用了就跳过，绝不按名字杀；
 *  - 每个确认还活着的第一层后代都是会话 / 进程组的首领（detached），按进程组 SIGKILL
 *    能连带清掉快照之后才起的孙进程；组杀不到的再逐个补一刀；
 *  - app 自己 `stop()` 掉的（正常停止、闲置回收）不清理，后台进程照旧保留；
 *  - Linux 读 `/proc/<pid>/stat`，macOS 用 `ps`；远程（remote-agent-child）与其它平台不清理。
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PS_MAX_BUFFER = 64 * 1024 * 1024;

export interface CliExitFacts {
  /** 这次退出是不是 app 自己 stop() 发起的。 */
  stopRequested: boolean;
  exitCode: number | null;
  signalCode: string | null;
  /** remote-agent-child：CLI 跑在远端，本机枚举不到它的进程。 */
  remote: boolean;
}

/** 只有"不是 app 停的 + 被信号杀死或非零退出"才算异常死亡。 */
export function shouldReapCliSession(facts: CliExitFacts): boolean {
  if (facts.remote || facts.stopRequested) return false;
  return facts.signalCode !== null || (facts.exitCode !== null && facts.exitCode !== 0);
}

/** 一个进程的身份：PID、父 PID、启动时间（同一 PID 的两次生命周期启动时间不同）。 */
export interface ProcessFact {
  pid: number;
  ppid: number;
  start: string;
}

/** `ps -axo pid=,ppid=,lstart=` 的一行：`  PID  PPID  Mon Nov 30 11:40:01 2026`。 */
export function parsePsTree(stdout: string): ProcessFact[] {
  const out: ProcessFact[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) out.push({ pid: Number(match[1]), ppid: Number(match[2]), start: match[3] });
  }
  return out;
}

/**
 * Linux `/proc/<pid>/stat`：`pid (comm) state ppid … starttime …`。comm 里可能有空格和
 * 括号，所以从最后一个 `)` 之后开始数字段。starttime（第 22 个字段）是自开机起的 tick 数，
 * 同一 PID 的两次生命周期一定不同。
 */
export function parseProcStat(pid: number, stat: string): ProcessFact | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(/\s+/);
  const ppid = Number(fields[1]);
  const startTime = Number(fields[19]);
  if (!Number.isFinite(ppid) || !Number.isFinite(startTime)) return null;
  return { pid, ppid, start: `ticks:${startTime}` };
}

/** Linux：读全部进程的 stat；读不到（已退出 / 无权限）的跳过。 */
export function readProcTree(procRoot = "/proc"): ProcessFact[] {
  const out: ProcessFact[] = [];
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const fact = parseProcStat(Number(name), readFileSync(join(procRoot, name, "stat"), "utf8"));
      if (fact) out.push(fact);
    } catch {
      // 该进程已退出或无权读取
    }
  }
  // readdirSync 的顺序不保证；按 PID 排序，结果可复现
  return out.sort((a, b) => a.pid - b.pid);
}

export function readProcTreeSubset(procRoot: string, pids: readonly number[]): ProcessFact[] {
  const out: ProcessFact[] = [];
  for (const pid of pids) {
    try {
      const fact = parseProcStat(pid, readFileSync(join(procRoot, String(pid), "stat"), "utf8"));
      if (fact) out.push(fact);
    } catch {
      // 已退出
    }
  }
  return out;
}

function execPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ps", args, { maxBuffer: PS_MAX_BUFFER }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

const PS_COLUMNS = ["-o", "pid=,ppid=,lstart="];

export async function readPsTree(): Promise<ProcessFact[]> {
  return parsePsTree(await execPs(["-ax", ...PS_COLUMNS]));
}

export async function readPsTreeSubset(pids: readonly number[]): Promise<ProcessFact[]> {
  if (pids.length === 0) return [];
  return parsePsTree(await execPs([...PS_COLUMNS, "-p", pids.join(",")]));
}

/** `rootPid` 的全部后代（不含它自己）。父 PID 成环的坏数据靠 visited 兜住。 */
export function descendantsOf(rootPid: number, facts: readonly ProcessFact[]): ProcessFact[] {
  const children = new Map<number, number[]>();
  for (const fact of facts) {
    const list = children.get(fact.ppid);
    if (list) list.push(fact.pid);
    else children.set(fact.ppid, [fact.pid]);
  }
  const byPid = new Map(facts.map((fact) => [fact.pid, fact]));
  const out: ProcessFact[] = [];
  const queue = [...(children.get(rootPid) ?? [])];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const fact = byPid.get(pid);
    if (fact) out.push(fact);
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return out;
}

/** 把一次快照里的后代并进记录：同一 PID 以最新看到的启动时间为准。 */
export function mergeRecorded(
  recorded: Map<number, string>,
  facts: readonly ProcessFact[],
): number {
  let added = 0;
  for (const fact of facts) {
    if (!recorded.has(fact.pid)) added += 1;
    recorded.set(fact.pid, fact.start);
  }
  return added;
}

/** 还活着且启动时间没变的记录；启动时间变了的说明 PID 已被别的进程复用，跳过。 */
export function verifyRecorded(
  recorded: ReadonlyMap<number, string>,
  factsNow: readonly ProcessFact[],
): { alive: ProcessFact[]; reused: number; gone: number } {
  const now = new Map(factsNow.map((fact) => [fact.pid, fact]));
  const alive: ProcessFact[] = [];
  let reused = 0;
  let gone = 0;
  for (const [pid, start] of recorded) {
    const fact = now.get(pid);
    if (!fact) gone += 1;
    else if (fact.start !== start) reused += 1;
    else alive.push(fact);
  }
  return { alive: alive.sort((a, b) => a.pid - b.pid), reused, gone };
}

export interface ReapDependencies {
  /** 现在还活着的记录进程。 */
  lookup: (pids: readonly number[]) => Promise<ProcessFact[]> | ProcessFact[];
  /** 对一个进程组发 SIGKILL（pgid = pid）。 */
  killGroup: (pid: number) => void;
  /** 对单个 PID 发 SIGKILL。 */
  kill: (pid: number) => void;
}

export interface ReapResult {
  recorded: number;
  killed: number;
  reused: number;
  gone: number;
  /** 组杀、单杀都没杀掉的。 */
  failed: number;
}

export async function reapRecorded(
  recorded: ReadonlyMap<number, string>,
  deps: ReapDependencies,
): Promise<ReapResult> {
  const result: ReapResult = { recorded: recorded.size, killed: 0, reused: 0, gone: 0, failed: 0 };
  if (recorded.size === 0) return result;
  const { alive, reused, gone } = verifyRecorded(recorded, await deps.lookup([...recorded.keys()]));
  result.reused = reused;
  result.gone = gone;
  // 升序（父先于子）。先按进程组杀：快照之后才起的孙进程也连带清掉；组杀不动（自己另起
  // 了会话 / 已经没了）再对单个 PID 补一刀。
  for (const fact of alive) {
    try {
      deps.killGroup(fact.pid);
      result.killed += 1;
      continue;
    } catch {
      // 落到单杀
    }
    try {
      deps.kill(fact.pid);
      result.killed += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

export interface TreeDependencies {
  /** 全量进程表。 */
  tree: () => Promise<ProcessFact[]> | ProcessFact[];
  lookup: (pids: readonly number[]) => Promise<ProcessFact[]> | ProcessFact[];
  reap: ReapDependencies;
}

/** 本平台的读取 / 击杀实现；没有读取路径的平台返回 null。 */
export function defaultTreeDependencies(): TreeDependencies | null {
  const kill = (pid: number): void => {
    process.kill(pid, "SIGKILL");
  };
  const killGroup = (pid: number): void => {
    process.kill(-pid, "SIGKILL");
  };
  if (process.platform === "linux") {
    return {
      tree: () => readProcTree(),
      lookup: (pids) => readProcTreeSubset("/proc", pids),
      reap: { lookup: (pids) => readProcTreeSubset("/proc", pids), killGroup, kill },
    };
  }
  if (process.platform === "darwin") {
    return {
      tree: readPsTree,
      lookup: readPsTreeSubset,
      reap: { lookup: readPsTreeSubset, killGroup, kill },
    };
  }
  return null;
}
