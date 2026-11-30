/**
 * 参数解析：零依赖。形状刻意贴近上游 pi 的 print 模式，方便迁移习惯。
 *
 *   node cli/pi-chat.mjs -p "任务"                      一次性：新会话跑完退出
 *   node cli/pi-chat.mjs -p "..." --session <id>        指定会话
 *   node cli/pi-chat.mjs -p "..." --resume              交互挑会话（非 TTY 时无效）
 *   node cli/pi-chat.mjs -p "..." --project <path>      指定项目（默认 cwd）
 *   node cli/pi-chat.mjs -p "..." --json                机器可读输出（JSON 行）
 *   node cli/pi-chat.mjs                                 REPL
 */

const BOOLEAN_FLAGS = new Set(["json", "help", "version", "thinking", "no-color", "quiet"]);
const VALUE_FLAGS = new Map([
  ["-p", "prompt"],
  ["--prompt", "prompt"],
  ["--print", "prompt"],
  ["--session", "session"],
  ["--resume", "resume"],
  ["--project", "project"],
  ["--cwd", "project"],
  ["--model", "model"],
  ["--url", "url"],
  ["--max-turns", "maxTurns"],
]);

export function parseArgs(argv) {
  const out = {
    prompt: null,
    session: null,
    /** --resume 不带值 = 交互挑会话；带值 = 等同 --session */
    resume: false,
    project: null,
    model: null,
    url: null,
    json: false,
    help: false,
    version: false,
    thinking: false,
    quiet: false,
    /** 位置参数：第一个非选项 token 若没有 -p 也当 prompt */
    positional: [],
    unknown: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") {
      out.positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-h" || a === "--help") {
      out.help = true;
      continue;
    }
    if (a === "-v" || a === "--version") {
      out.version = true;
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      const key = VALUE_FLAGS.get(a);
      const next = argv[i + 1];
      // --resume 不带值 = 交互挑会话
      if (a === "--resume" && (next === undefined || next.startsWith("-"))) {
        out.resume = true;
        continue;
      }
      if (next === undefined) throw new ArgError(`${a} 需要一个值`);
      out[key] = next;
      // --resume <id> 是 --session <id> 的别名
      if (key === "resume") out.session = next;
      i += 1;
      continue;
    }
    if (a.startsWith("--") && a.includes("=")) {
      const [flag, ...rest] = a.slice(2).split("=");
      const value = rest.join("=");
      const mapped = VALUE_FLAGS.get(`--${flag}`);
      if (mapped) {
        out[mapped] = value;
      } else if (BOOLEAN_FLAGS.has(flag)) {
        out[camel(flag)] = value !== "false";
      } else {
        out.unknown.push(a);
      }
      continue;
    }
    if (a.startsWith("--") && !a.startsWith("---")) {
      const flag = a.slice(2);
      if (BOOLEAN_FLAGS.has(flag)) {
        out[camel(flag)] = true;
      } else {
        out.unknown.push(a);
      }
      continue;
    }
    // 位置参数：第一个当 prompt（如果没有 -p），其余留在 positional
    out.positional.push(a);
  }
  if (out.prompt === null && out.positional.length > 0) out.prompt = out.positional.shift();
  if (typeof out.maxTurns === "string") out.maxTurns = Number(out.maxTurns);
  return out;
}

function camel(flag) {
  return flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

export class ArgError extends Error {}

export const HELP = `pi-chat —— 在终端跟 pi-agent-chat 对话（连 app server，和网页端同一个大脑、同一份会话、同一套扩展）

用法:
  node cli/pi-chat.mjs                       进入交互 REPL（当前目录就是项目）
  node cli/pi-chat.mjs -p "<任务>"           一次性：跑完打印回答就退出
  node cli/pi-chat.mjs -p "..." --session <id>   在指定会话里继续（id 可只写前缀）
  node cli/pi-chat.mjs --resume              列出最近的会话挑一个继续
  node cli/pi-chat.mjs -p "..." --json       机器可读：stdout 每行一个 JSON 事件，最后一行是结果

选项:
  -p, --prompt <text>        一次性模式的任务文本（第一个位置参数也算）
  --session <id>             用指定会话
  --resume [id]              不带值：交互挑会话（需要终端）；带值：等同 --session
  --project, --cwd <path>    项目目录（默认当前目录）
  --model <provider/id>      指定模型（省略用会话 / 全局默认）
  --url <ws://host:port>     app server 地址（或 env PI_CHAT_URL，默认 ws://127.0.0.1:3100）
  --json                     输出 JSON 行（stdout 不是终端时自动开启）
  --quiet                    只输出最终回答（一次性模式）
  --thinking                 显示 thinking（默认折叠）
  --max-turns <n>            工具轮次上限：助手超过 n 轮还在调工具就停止
  -h, --help                 本帮助
  -v, --version              版本

REPL 命令（/ 开头，/help 看全）:
  /sessions /switch <id> /new /model [查询] /compact [说明] /stop /status
  /review /approve <path|all> /reject <path|all> /resume [continue] /todo /quit
  回答进行中直接输入 = 插话（steer）；Ctrl-C 停止本轮；Ctrl-D 退出

交互请求（权限 / 提问 / 确认 / 输入）:
  终端里原样列出，按提示回答一行；c 回车 = 取消。stdin 不是终端时从 stdin 读下一行作为答案
  （--json 下先输出一行 ui_request 事件，stdin 结束 = 取消）。

鉴权:
  env PI_CHAT_TOKEN = app server 的 AUTH_TOKEN（多用户部署时子 token 只能看到自己的会话）。
  token 只从环境读，不打印、不落盘。
  env PI_CHAT_URL = server 地址；PI_CHAT_RUN_TIMEOUT = 等收尾的上限毫秒数（默认 600000）；
  PI_CHAT_DEBUG=1 打印调试信息和错误栈。

退出码:
  0 完成 · 1 运行没正常收尾（中止 / 出错 / 截断）· 2 用法错误 · 3 连不上 / 鉴权失败 / 断线重连失败 · 4 等收尾超时
`;
