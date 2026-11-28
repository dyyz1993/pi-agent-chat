#!/usr/bin/env node
/**
 * migrate-sessions — 把 fork 运行时写出的旧会话文件整理成上游原装 pi
 * (@earendil-works/pi-coding-agent@1.6.1) 能正常打开的格式。
 *
 * 默认 dry-run：只读、只报告，不写任何东西（也不创建备份目录）。
 * 真正修改必须显式加 --write，且写之前先把原文件完整备份到备份目录，
 * 备份校验（字节数 + sha256）通过后才动原文件。
 *
 * 用法:
 *   node scripts/migrate-sessions.mjs --sessions <目录> [选项]
 *
 * 选项:
 *   --sessions <目录>    会话根目录（~/.pi/agent/sessions 或某个桶目录）
 *   --write              真正执行迁移（默认 dry-run）
 *   --backup-dir <目录>  备份目录（默认 <sessions 目录>.pre-upstream-backup-<时间戳>/，
 *                        保持相对路径；dry-run 不会创建）
 *   --only <glob>        只处理相对路径匹配该 glob 的文件（支持 * ** ?）
 *   --json <输出文件>    机器可读报告输出到该文件（报告不含任何消息内容）
 *   --verbose            打印每个文件（默认只打印有问题的文件）
 *   --help               打印帮助
 *
 * 文件布局约定：只处理 <root>/<文件>.jsonl 和 <root>/<桶目录>/<文件>.jsonl；
 * 更深层（如 <桶>/data/<session>/<ext>/…）是 extension 数据，跳过。
 * 跳过符号链接、非 .jsonl 文件。侧车文件是 <sessionId>.migration.json（非 .jsonl）。
 *
 * 已修的问题（--write 时做最小改动，消息条目逐字节不变）:
 *   1. 首个可解析行不是会话头：把文件中的会话头挪到第一行；
 *      没有头则合成一个最小 v3 头（id=文件名 stem，cwd 尽量从同桶兄弟文件/
 *      桶目录名推定，推定不出则省略并在报告中标注）。
 *   2. 末尾是 fork 的 leaf_pointer：移除末尾连续的 leaf_pointer 条目，
 *      让最后一个真实条目成为叶子；被移除的叶子目标（leafId）记进侧车文件
 *      <sessionId>.migration.json，供 app 以后做"回到原位置/从这里 fork"。
 *      叶子目标不是最后一个真实条目时报告"分支位置会变"。
 *   3. 末尾是 delegate_info：从会话文件末尾移走，内容原样存进同一个侧车文件
 *      （委派记录不是对话树的一部分）。中间的 delegate_info 只报告不动。
 *   4. 其它类型（system_event、deletion、custom:* 等）一律不动，只在报告里
 *      计数并标注上游会忽略/保留。
 *
 * 只报告不改的问题:
 *   - v1 格式（上游打开时自己迁移并改写文件）
 *   - 重复的非头条目 id（上游 get_tree 会重复挂子树，需人工判断）
 *   - 存储的 cwd 已不存在（可 mkdir 恢复，或让上游用"继续/fork"方式打开）
 *   - 解析不了的行（截断 / 非 JSON，上游会跳过这些行）
 *   - 空文件（0 字节，上游打开时会自己建新会话头）
 *
 * 安全设计:
 *   - 逐文件流式处理（支持 100MB+ 会话），单文件失败不影响其它文件
 *   - 原子写：临时文件 → 校验（整文件 sha256 + 逐行可解析 + 条目数守恒 +
 *     消息条目 sha256 逐字节不变）→ rename 覆盖
 *   - 幂等：对已迁移文件再跑一次报告 clean，零改动
 *   - 绝不跟随符号链接；除 --json 报告外绝不写 sessions 目录之外的东西
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// 上游 1.6.1 已知条目类型。不在集合里的类型上游不进上下文
// （sessionEntryToContextMessages 返回空），但仍占据树节点和叶子位置。
// ---------------------------------------------------------------------------
const UPSTREAM_KNOWN_TYPES = new Set([
  "session",
  "message",
  "model_change",
  "thinking_level_change",
  "usage",
  "compaction",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
  "context_edit",
]);

const FORK_ONLY_DISPOSITION = {
  leaf_pointer: "fork 叶子指针；末尾的移除，中间的只报告",
  delegate_info: "fork 委派记录；末尾的移到侧车文件，中间的只报告",
  system_event: "上游会忽略（fork 会纳入上下文）——语义有损，但不影响打开",
  deletion: "上游会忽略（fork 删除墓碑）——若在叶子位置，被删内容可能重新可见，建议人工检查",
  segment_summary: "上游会忽略（fork 分段摘要）——语义有损，但不影响打开",
};

const SPECIAL_TAIL_TYPES = new Set(["leaf_pointer", "delegate_info"]);
const MAX_RAW_CAPTURE = 4 * 1024 * 1024; // 头行/special 行捕获上限（字节）

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    sessions: null,
    write: false,
    backupDir: null,
    only: null,
    json: null,
    verbose: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === "--sessions") out.sessions = path.resolve(next());
    else if (a === "--write") out.write = true;
    else if (a === "--backup-dir") out.backupDir = path.resolve(next());
    else if (a === "--only") out.only = next();
    else if (a === "--json") out.json = path.resolve(next());
    else if (a === "--verbose") out.verbose = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function printHelp() {
  console.log(`migrate-sessions — 把 fork 旧会话整理成上游原装 pi 能打开的格式

用法:
  node scripts/migrate-sessions.mjs --sessions <目录> [--write] [--backup-dir <目录>]
      [--only <glob>] [--json <输出文件>] [--verbose]

默认 dry-run：只读、只报告。--write 前先完整备份（字节数 + sha256 校验）。
详见脚本头部注释。`);
}

// ---------------------------------------------------------------------------
// glob -> regex（支持 ** * ?，匹配相对路径）
// ---------------------------------------------------------------------------
function globToRegex(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

// ---------------------------------------------------------------------------
// 文件收集：depth 1（root 直接放 .jsonl）+ depth 2（root/<桶>/<文件>.jsonl）
// 不递归更深；跳过符号链接；只收普通 .jsonl 文件。
// ---------------------------------------------------------------------------
function collectFiles(root) {
  const files = [];
  const stats = { skippedSymlinks: 0, skippedNonJsonl: 0, skippedDeep: 0 };
  let rootEntries;
  try {
    rootEntries = readdirSync(root);
  } catch (error) {
    throw new Error(`cannot read sessions dir ${root}: ${error?.message ?? error}`);
  }
  for (const name of rootEntries.sort()) {
    const p = path.join(root, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      stats.skippedSymlinks++;
      continue;
    }
    if (st.isDirectory()) {
      let bucketEntries;
      try {
        bucketEntries = readdirSync(p);
      } catch {
        continue;
      }
      for (const bname of bucketEntries.sort()) {
        const bp = path.join(p, bname);
        let bst;
        try {
          bst = lstatSync(bp);
        } catch {
          continue;
        }
        if (bst.isSymbolicLink()) {
          stats.skippedSymlinks++;
          continue;
        }
        if (bst.isDirectory()) {
          stats.skippedDeep++;
          continue;
        }
        if (bst.isFile() && bname.endsWith(".jsonl")) {
          files.push({ abs: bp, rel: `${name}/${bname}`, bucket: name });
        } else {
          stats.skippedNonJsonl++;
        }
      }
    } else if (st.isFile() && name.endsWith(".jsonl")) {
      files.push({ abs: p, rel: name, bucket: null });
    } else {
      stats.skippedNonJsonl++;
    }
  }
  return { files, stats };
}

// ---------------------------------------------------------------------------
// 流式逐行读取（支持超长行；不把整个文件读进内存）。
// onLine 收到原始 Buffer（不含 \n；行尾 \r 保留原样）。
// 返回整文件 sha256（字节级）。
// ---------------------------------------------------------------------------
async function forEachLine(file, onLine) {
  const hash = createHash("sha256");
  let carry = [];
  let carryLen = 0;

  await pipeline(createReadStream(file, { highWaterMark: 1 << 20 }), async function* (source) {
    for await (const chunk of source) {
      hash.update(chunk);
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 0x0a) {
          carry.push(chunk.subarray(start, i));
          const line = carry.length === 1 ? carry[0] : Buffer.concat(carry, carryLen + (i - start));
          carry = [];
          carryLen = 0;
          await onLine(line);
          start = i + 1;
        }
      }
      if (start < chunk.length) {
        carry.push(chunk.subarray(start));
        carryLen += chunk.length - start;
      }
    }
    if (carry.length) {
      await onLine(Buffer.concat(carry, carryLen));
    }
  });
  return hash.digest("hex");
}

function rawToText(rawLine) {
  return rawLine.toString("utf8").replace(/\r$/, "");
}

async function readLastByte(file) {
  const size = statSync(file).size;
  if (size === 0) return null;
  return new Promise((resolve) => {
    const stream = createReadStream(file, { start: size - 1, end: size - 1 });
    stream.on("data", (chunk) => resolve(chunk[0]));
    stream.on("error", () => resolve(null));
  });
}

// ---------------------------------------------------------------------------
// 桶目录名 -> cwd（启发式）。fork/upstream 的编码是单向的
// （`--` + path.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-") + `--`），
// `-` 既可能是分隔符也可能是原字符，无法无损解码。
// 优先用同目录兄弟会话文件头里的 cwd（准确），失败再启发式解码。
// ---------------------------------------------------------------------------
function heuristicDecodeBucketDir(bucketName) {
  if (!bucketName) return null;
  let inner = bucketName.replace(/^--/, "").replace(/--$/, "");
  if (!inner) return null;
  if (inner.startsWith("-")) inner = `/${inner.slice(1)}`;
  return existsSync(inner) ? inner : null;
}

/** 读文件第一个可解析行的 session 头 cwd（最多扫 1MB）。 */
function sniffHeaderCwd(file) {
  let fd = -1;
  try {
    fd = openSync(file, "r");
    const size = Math.min(fstatSync(fd).size, 1 << 20);
    const buf = Buffer.allocUnsafe(size);
    const bytesRead = readSync(fd, buf, 0, size, null);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const nl = text.indexOf("\n");
    const firstLine = nl === -1 ? text : text.slice(0, nl);
    let entry;
    try {
      entry = JSON.parse(firstLine);
    } catch {
      return null;
    }
    if (entry?.type === "session" && typeof entry.cwd === "string" && entry.cwd) return entry.cwd;
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== -1) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function sniffSiblingCwd(dir, selfName) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  let checked = 0;
  const cwds = new Map();
  for (const name of entries) {
    if (!name.endsWith(".jsonl") || name === selfName) continue;
    const p = path.join(dir, name);
    try {
      const st = lstatSync(p);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    const header = sniffHeaderCwd(p);
    checked++;
    if (header) {
      cwds.set(header, (cwds.get(header) ?? 0) + 1);
    }
    if (checked >= 8) break;
  }
  let best = null;
  let bestCount = 0;
  for (const [cwd, count] of cwds) {
    if (count > bestCount) {
      best = cwd;
      bestCount = count;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// pass 1：分析单文件（流式）。不保留任何消息内容，只保留元数据与
// 少量待移动行的原文（会话头 / 末尾 special 条目，各不超过 4MB）。
// ---------------------------------------------------------------------------
async function analyzeFile(file) {
  const state = {
    bytes: statSync(file).size,
    sha256: null,
    rawLineCount: 0,
    blankLineCount: 0,
    parseableCount: 0,
    unparsableCount: 0,
    entryCount: 0, // 非会话头可解析条目
    headerCount: 0,
    headers: [], // {parseableIdx, rawLineNo, id, version, cwd, raw, rawBytes}
    firstParseableType: null,
    firstParseableIdx: -1,
    firstTimestamp: null,
    typeCounts: {},
    unknownTypeCounts: {},
    duplicateIds: 0,
    duplicateIdSamples: [],
    leafPointerTotal: 0,
    delegateInfoTotal: 0,
    messageCount: 0,
    unparsableSampleLine: null,
    specialRun: [], // 末尾连续 {leaf_pointer|delegate_info}
    lastReal: null, // 最后一个非 session/special 条目 {parseableIdx, id, type}
    seenIds: new Set(),
    messageSha: createHash("sha256"),
  };

  state.sha256 = await forEachLine(file, async (raw) => {
    state.rawLineCount++;
    const text = rawToText(raw);
    if (!text.trim()) {
      state.blankLineCount++;
      return;
    }
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      state.unparsableCount++;
      if (state.unparsableSampleLine === null) state.unparsableSampleLine = state.rawLineCount;
      state.specialRun.length = 0; // 保守：不可解析行打断尾部连续段（宁可少修不误删）
      return;
    }
    state.parseableCount++;
    const t = typeof entry?.type === "string" ? entry.type : "(missing)";
    if (state.firstParseableType === null) {
      state.firstParseableType = t;
      state.firstParseableIdx = state.parseableCount - 1;
      if (typeof entry?.timestamp === "string") state.firstTimestamp = entry.timestamp;
    }
    if (t === "session") {
      state.headerCount++;
      if (state.headers.length < 10) {
        state.headers.push({
          parseableIdx: state.parseableCount - 1,
          rawLineNo: state.rawLineCount,
          id: typeof entry.id === "string" ? entry.id : null,
          version: typeof entry.version === "number" ? entry.version : 1,
          cwd: typeof entry.cwd === "string" ? entry.cwd : null,
          raw: raw.length <= MAX_RAW_CAPTURE ? text : null,
          rawBytes: raw.length,
        });
      }
      state.specialRun.length = 0;
      return;
    }
    state.entryCount++;
    state.typeCounts[t] = (state.typeCounts[t] ?? 0) + 1;
    if (!UPSTREAM_KNOWN_TYPES.has(t)) {
      state.unknownTypeCounts[t] = (state.unknownTypeCounts[t] ?? 0) + 1;
    }
    if (typeof entry.id === "string") {
      if (state.seenIds.has(entry.id)) {
        state.duplicateIds++;
        if (state.duplicateIdSamples.length < 5 && !state.duplicateIdSamples.includes(entry.id)) {
          state.duplicateIdSamples.push(entry.id);
        }
      } else {
        state.seenIds.add(entry.id);
      }
    }
    if (t === "message") {
      state.messageCount++;
      state.messageSha.update(raw);
      state.messageSha.update("\n");
    }
    if (t === "leaf_pointer") state.leafPointerTotal++;
    if (t === "delegate_info") state.delegateInfoTotal++;
    if (SPECIAL_TAIL_TYPES.has(t)) {
      state.specialRun.push({
        parseableIdx: state.parseableCount - 1,
        rawLineNo: state.rawLineCount,
        type: t,
        id: typeof entry.id === "string" ? entry.id : null,
        leafId: typeof entry.leafId === "string" ? entry.leafId : null,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
        raw: raw.length <= MAX_RAW_CAPTURE ? text : null,
        rawBytes: raw.length,
      });
    } else {
      state.specialRun.length = 0;
      state.lastReal = {
        parseableIdx: state.parseableCount - 1,
        id: typeof entry.id === "string" ? entry.id : null,
        type: t,
      };
    }
  });

  state.trailingSpecials = state.specialRun.slice();
  delete state.specialRun;
  return state;
}

// ---------------------------------------------------------------------------
// pass 1 之后：计划 + 问题清单
// ---------------------------------------------------------------------------
function planFile(state, ctx) {
  const issues = [];
  const actions = [];
  let needsWrite = false;

  const primaryHeader = state.headers[0] ?? null;
  const headerNotFirst = state.parseableCount > 0 && state.firstParseableType !== "session";

  // ---- 空文件 / 空白文件 ----
  if (state.bytes === 0) {
    issues.push({ code: "empty-file", detail: "0 字节；上游打开时会自己建新会话头，不需要迁移" });
  } else if (state.parseableCount === 0) {
    issues.push({
      code: "no-parseable-entries",
      detail: `只有空行/不可解析行（共 ${state.rawLineCount} 行）；上游会拒绝打开`,
    });
  }

  // ---- 会话头 ----
  let moveHeader = null; // {raw, rawLineNo, id, parseableIdx}
  let synthesizedHeader = null;
  if (state.bytes === 0) {
    // 空文件不动
  } else if (state.parseableCount === 0) {
    // 全是空行/不可解析行：合成最小头让它能打开（原文都在备份里）
    synthesizedHeader = buildSyntheticHeader(ctx, state);
    actions.push({
      code: "synthesize-header",
      detail: `合成最小 v3 头 id=${synthesizedHeader.id}${synthesizedHeader.cwd ? ` cwd=${synthesizedHeader.cwd}` : "（cwd 无法推定，已省略）"}`,
    });
    needsWrite = true;
  } else if (primaryHeader === null) {
    issues.push({
      code: "no-session-header",
      detail: "文件里没有会话头；上游会拒绝加载（not a valid pi session）",
    });
    synthesizedHeader = buildSyntheticHeader(ctx, state);
    actions.push({
      code: "synthesize-header",
      detail: `合成最小 v3 头 id=${synthesizedHeader.id}${synthesizedHeader.cwd ? ` cwd=${synthesizedHeader.cwd}` : "（cwd 无法推定，已省略）"}（原首行内容保留在备份里）`,
    });
    needsWrite = true;
  } else if (headerNotFirst) {
    issues.push({
      code: "first-line-not-header",
      detail: `首个可解析行是 ${state.firstParseableType}，会话头在第 ${primaryHeader.rawLineNo} 行；上游会拒绝加载`,
    });
    if (primaryHeader.raw === null) {
      issues.push({
        code: "header-too-large",
        detail: `会话头行 ${primaryHeader.rawBytes} 字节，超过捕获上限，本次不修`,
      });
    } else {
      moveHeader = primaryHeader;
      actions.push({ code: "move-header-to-front", detail: "把会话头挪到第一行" });
      needsWrite = true;
    }
  }
  if (state.parseableCount > 0 && state.headerCount > 1) {
    issues.push({
      code: "multiple-session-headers",
      detail: `${state.headerCount} 条会话头；上游只认第一条，其余条目被跳过（只报告不动）`,
    });
  }
  if (primaryHeader && primaryHeader.version < 3) {
    issues.push({
      code: "v1-format",
      detail: `header version=${primaryHeader.version}；上游打开时会自动迁移并改写文件（建议打开前备份；本次不改）`,
    });
  }
  if (primaryHeader) {
    if (primaryHeader.cwd === null) {
      issues.push({
        code: "cwd-absent",
        detail: "会话头没有 cwd 字段；上游会用进程 cwd 兜底（不改）",
      });
    } else if (!existsSync(primaryHeader.cwd)) {
      issues.push({
        code: "cwd-missing",
        detail: `存储的 cwd 已不存在；可 mkdir 恢复，或让上游用"继续/fork"方式打开（不改）`,
      });
    }
  }

  // ---- 末尾 special 条目（leaf_pointer / delegate_info）----
  const tailRemovals = [];
  if (state.parseableCount > 0 && state.trailingSpecials.length > 0) {
    const lp = state.trailingSpecials.filter((s) => s.type === "leaf_pointer");
    const di = state.trailingSpecials.filter((s) => s.type === "delegate_info");
    if (lp.length > 0) {
      issues.push({
        code: "trailing-leaf-pointer",
        detail: `${lp.length} 条末尾 leaf_pointer；上游把它当叶子且 parentId=null，读出来上下文为空`,
      });
    }
    if (di.length > 0) {
      issues.push({
        code: "trailing-delegate-info",
        detail: `${di.length} 条末尾 delegate_info；上游叶子变 undefined，读出来上下文为空`,
      });
    }
    let capturable = true;
    for (const s of state.trailingSpecials) {
      if (s.raw === null) {
        issues.push({
          code: "special-too-large",
          detail: `末尾 ${s.type} 行 ${s.rawBytes} 字节超过捕获上限，本次不修`,
        });
        capturable = false;
        break;
      }
    }
    if (capturable) {
      tailRemovals.push(...state.trailingSpecials);
      needsWrite = true;
      if (lp.length > 0) actions.push({ code: "remove-trailing-leaf-pointer", count: lp.length });
      if (di.length > 0)
        actions.push({ code: "move-trailing-delegate-info-to-sidecar", count: di.length });
    }
  }
  const tailLp = tailRemovals.filter((s) => s.type === "leaf_pointer").length;
  const tailDi = tailRemovals.filter((s) => s.type === "delegate_info").length;
  const middleLeafPointers = state.leafPointerTotal - tailLp;
  const middleDelegateInfo = state.delegateInfoTotal - tailDi;
  if (middleLeafPointers > 0) {
    issues.push({
      code: "middle-leaf-pointer",
      detail: `${middleLeafPointers} 条中间 leaf_pointer；上游会把它们当孤儿根（只报告不动）`,
    });
  }
  if (middleDelegateInfo > 0) {
    issues.push({
      code: "middle-delegate-info",
      detail: `${middleDelegateInfo} 条中间 delegate_info（委派记录不是对话树的一部分，只报告不动）`,
    });
  }

  // ---- 修复后的叶子（模拟保留序列）----
  // 保留序列 = [header] + 全部可解析条目 − {moveHeader 原位置} − tailRemovals
  let postLeaf = null;
  if (state.parseableCount > 0) {
    const tailSet = new Set(tailRemovals.map((s) => s.parseableIdx));
    const headerRemovedIdx = moveHeader ? moveHeader.parseableIdx : -1;
    let lastKept = null;
    for (let i = state.parseableCount - 1; i >= 0; i--) {
      if (tailSet.has(i) || i === headerRemovedIdx) continue;
      lastKept = i;
      break;
    }
    if (lastKept !== null && state.lastReal && lastKept === state.lastReal.parseableIdx) {
      postLeaf = { id: state.lastReal.id, type: state.lastReal.type };
    }
    if (postLeaf && SPECIAL_TAIL_TYPES.has(postLeaf.type)) {
      issues.push({
        code: "leaf-still-special",
        detail: `修复后叶子仍是 ${postLeaf.type}（尾部存在夹层的 special 条目），本次不修，需要人工处理`,
      });
      tailRemovals.length = 0;
      actions.length = 0;
      moveHeader = null;
      synthesizedHeader = null;
      needsWrite = false;
    } else if (postLeaf && postLeaf.type === "session") {
      issues.push({
        code: "post-leaf-is-header",
        detail:
          "修复后最后一个条目是会话头；上游会跳过它，实际叶子再往前一条（打开不受影响，只报告）",
      });
    }
  }

  // ---- 分支位置变化 ----
  const lpTail = tailRemovals.filter((s) => s.type === "leaf_pointer");
  const removedLeafTarget = lpTail.length > 0 ? lpTail[lpTail.length - 1].leafId : null;
  let branchPositionChanged = false;
  if (lpTail.length > 0) {
    const postLeafId = postLeaf ? postLeaf.id : null;
    branchPositionChanged = removedLeafTarget !== postLeafId;
    if (branchPositionChanged) {
      issues.push({
        code: "branch-position-changes",
        detail:
          removedLeafTarget === null
            ? "fork 记录的叶子位置是 root；迁移后可见分支变为最后一条真实条目所在分支（原位置已记进侧车文件）"
            : 'fork 记录的叶子目标不是修复后的末条目；迁移后可见分支位置会变（原位置已记进侧车文件，可"回到原位置/从这里 fork"）',
      });
    }
  }

  // ---- 只报告项 ----
  if (state.duplicateIds > 0) {
    issues.push({
      code: "duplicate-entry-ids",
      detail: `${state.duplicateIds} 个重复的非头条目 id${state.duplicateIdSamples.length ? `（如 ${state.duplicateIdSamples.slice(0, 3).join(", ")}）` : ""}；上游 get_tree 会重复挂子树，需人工判断（不改）`,
    });
  }
  if (state.unparsableCount > 0) {
    issues.push({
      code: "unparsable-lines",
      detail: `${state.unparsableCount} 行解析不了（截断/非 JSON，首处第 ${state.unparsableSampleLine} 行）；上游会跳过这些行（不改）`,
    });
  }
  for (const [t, n] of Object.entries(state.unknownTypeCounts)) {
    if (SPECIAL_TAIL_TYPES.has(t)) continue;
    issues.push({
      code: "fork-only-type",
      detail: `${t} ×${n}：${FORK_ONLY_DISPOSITION[t] ?? "上游会忽略（未知类型）——不进上下文，只计数不改"}`,
    });
  }

  return {
    issues,
    actions,
    needsWrite,
    moveHeader,
    synthesizedHeader,
    tailRemovals,
    removedLeafTarget,
    branchPositionChanged,
    postLeaf,
  };
}

function buildSyntheticHeader(ctx, state) {
  const header = {
    type: "session",
    version: 3,
    id: ctx.sessionIdStem,
    timestamp: state.firstTimestamp ?? statSync(ctx.abs).mtime.toISOString(),
  };
  const cwd =
    sniffSiblingCwd(path.dirname(ctx.abs), path.basename(ctx.abs)) ??
    heuristicDecodeBucketDir(ctx.bucketName ?? "");
  if (cwd) header.cwd = cwd;
  return header;
}

// ---------------------------------------------------------------------------
// --write：备份（字节数 + sha256 校验）
// ---------------------------------------------------------------------------
async function sha256File(file) {
  const hash = createHash("sha256");
  let size = 0;
  const stream = createReadStream(file, { highWaterMark: 1 << 20 });
  for await (const chunk of stream) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha: hash.digest("hex"), size };
}

async function copyWithHash(src, dest) {
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    createReadStream(src, { highWaterMark: 1 << 20 }),
    async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(dest, { flags: "wx" }), // wx：绝不覆盖已存在的备份
  );
  return { sha: hash.digest("hex"), size };
}

// ---------------------------------------------------------------------------
// --write：原子迁移单个文件
// 顺序：备份（校验）→ 写临时文件 → 校验临时文件 → rename 覆盖 → 侧车文件
// 返回 { backupPath, sidecarPath, sidecarError, verify }
// ---------------------------------------------------------------------------
async function migrateFile(abs, state, plan, backupDir, ctx, counter) {
  const dir = path.dirname(abs);
  const base = path.basename(abs);

  // 1) 备份（保持相对路径），wx 模式绝不覆盖已有备份
  const backupPath = path.join(backupDir, ctx.rel);
  mkdirSync(path.dirname(backupPath), { recursive: true });
  const backup = await copyWithHash(abs, backupPath);
  if (backup.size !== state.bytes) {
    throw new Error(
      `backup size mismatch: original ${state.bytes} bytes, backup ${backup.size} bytes — aborting this file`,
    );
  }
  if (backup.sha !== state.sha256) {
    throw new Error("backup sha256 mismatch — aborting this file");
  }

  // 2) 写临时文件（同目录，保证 rename 原子性）
  const tmpPath = path.join(dir, `.${base}.migrate-tmp-${process.pid}-${counter}`);
  const skipRawLines = new Set();
  if (plan.moveHeader) skipRawLines.add(plan.moveHeader.rawLineNo);
  for (const s of plan.tailRemovals) skipRawLines.add(s.rawLineNo);

  const headerLine =
    plan.synthesizedHeader !== null
      ? `${JSON.stringify(plan.synthesizedHeader)}\n`
      : plan.moveHeader
        ? `${plan.moveHeader.raw}\n`
        : null;

  const writeSha = createHash("sha256");
  let rawLineNo = 0;
  try {
    await pipeline(
      createReadStream(abs, { highWaterMark: 1 << 20 }),
      async function* (source) {
        let carry = [];
        let carryLen = 0;
        let headerWritten = false;
        const writeOut = function* (buf) {
          writeSha.update(buf);
          yield buf;
        };
        for await (const chunk of source) {
          let start = 0;
          for (let i = 0; i < chunk.length; i++) {
            if (chunk[i] === 0x0a) {
              carry.push(chunk.subarray(start, i));
              const line =
                carry.length === 1 ? carry[0] : Buffer.concat(carry, carryLen + (i - start));
              carry = [];
              carryLen = 0;
              rawLineNo++;
              if (!headerWritten && headerLine !== null) {
                yield* writeOut(Buffer.from(headerLine, "utf8"));
                headerWritten = true;
              }
              if (!skipRawLines.has(rawLineNo)) {
                yield* writeOut(Buffer.concat([line, Buffer.from("\n")]));
              }
              start = i + 1;
            }
          }
          if (start < chunk.length) {
            carry.push(chunk.subarray(start));
            carryLen += chunk.length - start;
          }
        }
        if (carry.length) {
          rawLineNo++;
          if (!headerWritten && headerLine !== null) {
            yield* writeOut(Buffer.from(headerLine, "utf8"));
            headerWritten = true;
          }
          if (!skipRawLines.has(rawLineNo)) {
            yield* writeOut(Buffer.concat([...carry, Buffer.from("\n")]));
          }
        }
        if (!headerWritten && headerLine !== null) {
          yield* writeOut(Buffer.from(headerLine, "utf8"));
        }
      },
      createWriteStream(tmpPath, { flags: "wx" }),
    );
  } catch (error) {
    // 只有我们创建的临时文件才清理；打开阶段 EEXIST 时文件不是我们的，绝不能删
    if (error?.code !== "EEXIST") {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
    }
    throw error;
  }
  const writtenSha = writeSha.digest("hex");

  // 3) 校验临时文件：整文件 sha、逐行可解析、条目数守恒、消息条目逐字节不变
  const verify = await verifyTempFile(tmpPath, state, plan);
  if (!verify.ok) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw new Error(`temp file verification failed: ${verify.errors.join("; ")}`);
  }
  const onDisk = await sha256File(tmpPath);
  if (onDisk.sha !== writtenSha || onDisk.size !== verify.bytes) {
    throw new Error(`temp file sha mismatch (intended ${writtenSha}, on disk ${onDisk.sha})`);
  }

  // 4) rename 覆盖原文件（同目录 → 原子）
  renameSync(tmpPath, abs);

  // 5) 侧车文件（仅当确实移除了 leaf_pointer / delegate_info）
  let sidecarPath = null;
  let sidecarError = null;
  if (plan.tailRemovals.length > 0) {
    try {
      sidecarPath = await writeSidecar(ctx, state, plan);
    } catch (error) {
      sidecarError = `${error?.message ?? error}`;
    }
  }

  return { backupPath, sidecarPath, sidecarError, verify };
}

async function verifyTempFile(tmpPath, state, plan) {
  const errors = [];
  const v = {
    ok: false,
    bytes: 0,
    rawLines: 0,
    unparsableCount: 0,
    headerCount: 0,
    entryCount: 0,
    messageCount: 0,
  };
  const messageSha = createHash("sha256");

  // 保留行数 = 原行数 − 尾部移除 − 头原位置 + （新写的头行：合成 或 移动到首）
  const wroteHeaderLine = plan.synthesizedHeader !== null || plan.moveHeader !== null;
  const expectedRawLines =
    state.rawLineCount -
    plan.tailRemovals.length -
    (plan.moveHeader ? 1 : 0) +
    (wroteHeaderLine ? 1 : 0);
  const expectedEntry = state.entryCount - plan.tailRemovals.length;
  const expectedMessage = state.messageCount;
  const expectedMessageSha = state.messageSha.digest("hex");
  const expectedUnparsable = state.unparsableCount;

  await forEachLine(tmpPath, async (raw) => {
    v.rawLines++;
    v.bytes += raw.length + 1;
    const text = rawToText(raw);
    if (!text.trim()) return;
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      v.unparsableCount++;
      return;
    }
    const t = typeof entry?.type === "string" ? entry.type : "(missing)";
    if (t === "session") {
      v.headerCount++;
      return;
    }
    v.entryCount++;
    if (t === "message") {
      v.messageCount++;
      messageSha.update(raw);
      messageSha.update("\n");
    }
  });

  if (v.rawLines !== expectedRawLines)
    errors.push(`raw line count ${v.rawLines} != expected ${expectedRawLines}`);
  if (v.headerCount !== 1) errors.push(`header count ${v.headerCount} != expected 1`);
  if (v.entryCount !== expectedEntry)
    errors.push(`entry count ${v.entryCount} != expected ${expectedEntry}`);
  if (v.messageCount !== expectedMessage) {
    errors.push(`message count ${v.messageCount} != expected ${expectedMessage}`);
  }
  if (v.messageCount > 0 && messageSha.digest("hex") !== expectedMessageSha) {
    errors.push("message entry bytes changed");
  }
  if (v.unparsableCount !== expectedUnparsable) {
    errors.push(`unparsable count ${v.unparsableCount} != expected ${expectedUnparsable}`);
  }
  if (v.headerCount < 1) {
    errors.push("no session header in output");
  } else {
    const head = await firstParseableType(tmpPath);
    if (head !== "session") errors.push(`first parseable line is ${head}, expected session header`);
  }
  v.ok = errors.length === 0;
  v.errors = errors;
  return v;
}

async function firstParseableType(file) {
  let found = null;
  await forEachLine(file, async (raw) => {
    if (found !== null) return;
    const text = rawToText(raw);
    if (!text.trim()) return;
    try {
      const entry = JSON.parse(text);
      found = typeof entry?.type === "string" ? entry.type : "(missing)";
    } catch {
      found = "(unparsable)";
    }
  });
  return found;
}

async function writeSidecar(ctx, state, plan) {
  const sessionId =
    (plan.synthesizedHeader ? plan.synthesizedHeader.id : null) ??
    plan.moveHeader?.id ??
    state.headers[0]?.id ??
    ctx.sessionIdStem;
  const sidecarPath = path.join(path.dirname(ctx.abs), `${sessionId}.migration.json`);
  if (existsSync(sidecarPath)) {
    // 已有侧车文件（例如上次中断的运行）：绝不覆盖，保留原内容
    return { path: sidecarPath, keptExisting: true };
  }
  const payload = {
    migrationTool: "scripts/migrate-sessions.mjs",
    migratedAt: new Date().toISOString(),
    sessionFile: path.basename(ctx.abs),
    sessionId,
    originalSha256: state.sha256,
    removedLeafPointers: plan.tailRemovals
      .filter((s) => s.type === "leaf_pointer")
      .map((s) => ({ leafId: s.leafId, timestamp: s.timestamp, rawLine: s.raw })),
    movedDelegateInfo: plan.tailRemovals
      .filter((s) => s.type === "delegate_info")
      .map((s) => ({ rawLine: s.raw })),
    branchPositionChanged: plan.branchPositionChanged,
    // 语义：removedLeafPointers 最后一条的 leafId 是用户当时停留的位置。
    // app 可以用它做"回到原位置"（branch 到该 entry）或"从这里 fork"。
  };
  const tmp = `${sidecarPath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx" });
  renameSync(tmp, sidecarPath);
  return { path: sidecarPath, keptExisting: false };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.sessions) throw new Error("--sessions <目录> is required");
  const rootStat = statSync(args.sessions);
  if (!rootStat.isDirectory()) throw new Error(`--sessions is not a directory: ${args.sessions}`);

  const globRe = args.only ? globToRegex(args.only) : null;

  const { files, stats } = collectFiles(args.sessions);
  const filtered = globRe ? files.filter((f) => globRe.test(f.rel)) : files;

  const backupDir = args.write
    ? (args.backupDir ?? `${args.sessions.replace(/\/$/, "")}.pre-upstream-backup-${Date.now()}`)
    : null;
  if (args.write) {
    mkdirSync(backupDir, { recursive: true }); // 无法创建时在这里抛错，拒绝写入
  }

  const summary = {
    mode: args.write ? "write" : "dry-run",
    sessionsDir: args.sessions,
    backupDir,
    totalFiles: filtered.length,
    totalBytes: 0,
    clean: 0,
    withIssues: 0,
    wouldFix: 0,
    fixed: 0,
    failed: 0,
    issueCounts: {},
    actionCounts: {},
    skipped: stats,
  };
  const fileReports = [];
  const failedFiles = [];

  let counter = 0;
  for (const f of filtered) {
    counter++;
    let state;
    try {
      state = await analyzeFile(f.abs);
    } catch (error) {
      summary.failed++;
      failedFiles.push({
        rel: f.rel,
        error: `${error?.name ?? "Error"}: ${error?.message ?? error}`,
      });
      continue;
    }
    summary.totalBytes += state.bytes;
    const ctx = {
      abs: f.abs,
      rel: f.rel,
      bucketName: f.bucket,
      sessionIdStem: path.basename(f.abs).replace(/\.jsonl$/, ""),
    };
    const plan = planFile(state, ctx);

    const report = {
      rel: f.rel,
      bytes: state.bytes,
      issues: plan.issues.map((i) => ({ code: i.code, detail: i.detail })),
      actions: plan.actions.map((a) => ({
        code: a.code,
        count: a.count ?? null,
        detail: a.detail ?? null,
      })),
      written: false,
      backupPath: null,
      sidecarPath: null,
      branchPositionChanged: plan.branchPositionChanged,
    };

    const clean = plan.issues.length === 0;
    if (clean) summary.clean++;
    else summary.withIssues++;

    for (const i of plan.issues)
      summary.issueCounts[i.code] = (summary.issueCounts[i.code] ?? 0) + 1;
    for (const a of plan.actions) {
      const key = a.count != null ? `${a.code}(${a.count})` : a.code;
      summary.actionCounts[key] = (summary.actionCounts[key] ?? 0) + 1;
    }

    if (plan.needsWrite) {
      summary.wouldFix++;
      if (args.write) {
        try {
          const res = await migrateFile(f.abs, state, plan, backupDir, ctx, counter);
          report.written = true;
          report.backupPath = res.backupPath;
          if (res.sidecarPath) {
            report.sidecarPath = res.sidecarPath.path;
            if (res.sidecarPath.keptExisting) report.sidecarKeptExisting = true;
          }
          if (res.sidecarError) report.sidecarError = res.sidecarError;
          summary.fixed++;
        } catch (error) {
          summary.failed++;
          const msg = `${error?.message ?? error}`;
          failedFiles.push({ rel: f.rel, error: msg });
          report.error = msg;
        }
      }
    }

    fileReports.push(report);
    const interesting = !clean || args.verbose || report.error;
    if (interesting) {
      const flag = report.error
        ? "ERROR"
        : clean
          ? "clean"
          : plan.needsWrite
            ? args.write
              ? "FIXED"
              : "would-fix"
            : "report-only";
      console.log(`${flag.padEnd(10)} ${f.rel} ${(state.bytes / 1024).toFixed(1)}KB`);
      for (const i of plan.issues) console.log(`             ! ${i.code}: ${i.detail}`);
      for (const a of plan.actions) {
        console.log(
          `             > ${a.code}${a.count != null ? ` x${a.count}` : ""}${a.detail ? `: ${a.detail}` : ""}`,
        );
      }
      if (report.error) console.log(`             ! error: ${report.error}`);
    }
  }

  // 汇总输出
  console.log("\n=== 汇总 ===");
  console.log(`模式            : ${summary.mode}`);
  console.log(
    `扫描文件        : ${summary.totalFiles}（${(summary.totalBytes / 1024 / 1024).toFixed(1)} MB）`,
  );
  console.log(`干净            : ${summary.clean}`);
  console.log(`有问题          : ${summary.withIssues}`);
  console.log(
    `${args.write ? "已迁移" : "可迁移"}        : ${args.write ? summary.fixed : summary.wouldFix}`,
  );
  console.log(`失败            : ${summary.failed}`);
  console.log(
    `跳过            : 符号链接 ${stats.skippedSymlinks} / 非 jsonl ${stats.skippedNonJsonl} / 更深层 ${stats.skippedDeep}`,
  );
  if (Object.keys(summary.issueCounts).length) {
    console.log("问题分布:");
    for (const [k, v] of Object.entries(summary.issueCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(28)} ${v}`);
    }
  }
  if (Object.keys(summary.actionCounts).length) {
    console.log(`${args.write ? "已执行动作" : "计划动作"}:`);
    for (const [k, v] of Object.entries(summary.actionCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${k.padEnd(44)} ${v}`);
    }
  }
  if (args.write) console.log(`备份目录        : ${backupDir}`);
  if (failedFiles.length) {
    console.log("失败清单:");
    for (const f of failedFiles) console.log(`  ${f.rel}: ${f.error}`);
  }

  if (args.json) {
    const reportJson = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: `${os.platform()} ${os.release()}`,
      loadavg: os.loadavg(),
      ...summary,
      files: fileReports,
      failedFiles,
    };
    writeFileSync(args.json, `${JSON.stringify(reportJson, null, 2)}\n`);
    console.log(`\nJSON 报告: ${args.json}`);
  }
}

// CLI 入口守卫：被测试 import 时不自动跑 main（导出内部函数供确定性单测用）
export { analyzeFile, planFile, migrateFile, verifyTempFile, globToRegex };

const invokedAsCli =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsCli) {
  main().catch((error) => {
    console.error(`migrate-sessions failed: ${error?.stack ?? error}`);
    process.exit(1);
  });
}
