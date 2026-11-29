#!/usr/bin/env node
/**
 * fake `ssh` — the simulated transport for the remote-agent-child integration test
 * (test/integration/remote/upstream-remote-child-live.test.ts puts it first on PATH).
 *
 * It never opens a network connection to any host. The "remote" side is this same
 * machine with an isolated environment: HOME comes from FAKE_SSH_REMOTE_HOME, the
 * fake bin dir stays first on PATH (so an `ssh` started by the "remote" CLI lands
 * here too) and PI_TEST_FAKE_REMOTE=1 is injected so tests can tell the two sides
 * apart. Three invocation shapes are recognised:
 *
 *   1. launch      ssh [options] -R 127.0.0.1:<port>:127.0.0.1:<port> <target> '<shell> [flags] -c <command>'
 *                  Like real ssh, everything after <target> is joined with spaces and
 *                  handed to a shell for word splitting (never executed at this point).
 *                  Starts a local TCP listener on the -R port that forwards to
 *                  FAKE_SSH_BRIDGE_TARGET (the app-side bridge listener) — the stand-in
 *                  for ssh's reverse tunnel — then runs <command> with inherited stdio.
 *   2. one shot    ssh [options] <target> "<shell> '<command>'"
 *                  Runs the trailing shell string (the session mirror's `cat <file>`).
 *   3. command     ssh [options] <host> -- <command>
 *                  Runs <command> (the remote-ssh extension's tool routing).
 *
 * Exit codes: the child's own; 96 for an invocation shape this shim does not
 * understand; 97 when FAKE_SSH_REMOTE_HOME is missing.
 */
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const net = require("node:net");

const argv = process.argv.slice(2);
const remoteHome = process.env.FAKE_SSH_REMOTE_HOME;
if (!remoteHome) {
  console.error("fake-ssh: FAKE_SSH_REMOTE_HOME is not set (this shim must only be used by tests)");
  process.exit(97);
}

function remoteEnvironment() {
  const env = { ...process.env, HOME: remoteHome, PI_TEST_FAKE_REMOTE: "1" };
  const binDir = process.env.FAKE_SSH_BIN_DIR;
  if (binDir) env.PATH = `${binDir}:${process.env.PATH ?? ""}`;
  return env;
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Options that take a separate value; everything else that starts with "-" is a flag. */
const OPTIONS_WITH_VALUE = new Set(["-o", "-i", "-p", "-R", "-l", "-F", "-J"]);

/**
 * Split the argv before the target into options (keeping each option's value) and
 * collect everything from the target on as operands: `<shell> [flags] -c <command>`
 * in the launch form, or the trailing shell string in the one-shot form.
 */
function splitArgv(args) {
  const options = [];
  const operands = [];
  let reverseSpec = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const isOption = operands.length === 0 && arg.startsWith("-") && arg.length > 1;
    if (!isOption) {
      operands.push(arg);
      continue;
    }
    if (!OPTIONS_WITH_VALUE.has(arg)) {
      options.push(arg);
      continue;
    }
    const value = args[i + 1];
    if (value === undefined) break;
    options.push(arg, value);
    if (arg === "-R") reverseSpec = value;
    i += 1;
  }
  return { options, operands, reverseSpec };
}

function runWithInheritedStdio(command, args) {
  const child = spawn(command, args, { env: remoteEnvironment(), stdio: "inherit" });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (err) => {
    console.error(`fake-ssh: ${command} failed to start: ${err.message}`);
    process.exit(96);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code === null ? 1 : code);
  });
}

/** Stand-in for `ssh -R`: listen on the "remote" loopback port, forward to the app side. */
function startReverseForward(spec) {
  const [bindAddress = "127.0.0.1", listenPort, targetAddress = "127.0.0.1", targetPort] =
    spec.split(":");
  const port = Number(listenPort);
  if (!Number.isInteger(port) || port <= 0) {
    console.error(`fake-ssh: unsupported -R spec "${spec}"`);
    process.exit(96);
  }
  const forwardTo = process.env.FAKE_SSH_BRIDGE_TARGET ?? `${targetAddress}:${targetPort ?? port}`;
  const separator = forwardTo.lastIndexOf(":");
  const forwardHost = forwardTo.slice(0, separator) || "127.0.0.1";
  const forwardPort = Number(forwardTo.slice(separator + 1));
  const server = net.createServer((socket) => {
    const upstream = net.connect(forwardPort, forwardHost);
    socket.pipe(upstream);
    upstream.pipe(socket);
    const shut = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", shut);
    upstream.on("error", shut);
  });
  server.on("error", (err) => {
    console.error(`fake-ssh: reverse forward on ${bindAddress}:${port} failed: ${err.message}`);
    process.exit(96);
  });
  server.listen(port, bindAddress);
  process.on("exit", () => server.close());
  return server;
}

function main() {
  // Optional trace of every invocation (set FAKE_SSH_LOG to a file path when debugging).
  if (process.env.FAKE_SSH_LOG) {
    try {
      require("node:fs").appendFileSync(
        process.env.FAKE_SSH_LOG,
        `${new Date().toISOString()} pid=${process.pid} ssh ${argv.join(" ")}\n`,
      );
    } catch {
      // tracing is best effort
    }
  }

  // 3. ssh [options] <host> -- <command>
  const dashDash = argv.indexOf("--");
  if (dashDash !== -1 && dashDash + 1 < argv.length) {
    runWithInheritedStdio("/bin/sh", ["-c", argv.slice(dashDash + 1).join(" ")]);
    return;
  }

  const { operands, reverseSpec } = splitArgv(argv);

  // 1. launch form: a -R spec plus "<target> '<shell> [flags] -c <command>'"
  if (reverseSpec !== null) {
    // 真 ssh 把 target 之后的参数用空格拼成一条字符串，交给远端用户的登录 shell 解析。
    // 这里照做：拼接后用真实 shell 切词（不执行），拿到 shell / flags / 启动脚本。
    // 以前这里假设 argv 是 <shell> [flags] -c <command> 四段分开的——真 ssh 做不到，
    // 所以 2026-11-29 之前启动脚本自带的单引号在真实主机上会把命令截断而测试发现不了。
    const joined = operands.slice(1).join(" ");
    const parsed = spawnSync("/bin/sh", ["-c", `printf '%s\\0' ${joined}`], { encoding: "utf8" });
    const words = parsed.status === 0 ? parsed.stdout.split("\0").slice(0, -1) : [];
    const commandIndex = words.indexOf("-c");
    if (words.length < 2 || commandIndex === -1 || commandIndex + 1 >= words.length) {
      console.error("fake-ssh: launch form without a -c command");
      process.exit(96);
    }
    const shell = words[0];
    const shellArgs = words.slice(1, commandIndex + 1);
    // The launch shell is usually a *login* shell ("sh -lc"): on macOS its profile
    // runs path_helper, which puts /usr/bin back in front of PATH, so an `ssh` the
    // remote CLI starts would be the real one. Re-assert the fake bin dir inside the
    // command itself (after the profile has run) to keep nested ssh on this shim.
    const pathPrefix = process.env.FAKE_SSH_BIN_DIR
      ? `export PATH=${shellQuote(process.env.FAKE_SSH_BIN_DIR)}:"$PATH"; `
      : "";
    startReverseForward(reverseSpec);
    runWithInheritedStdio(shell, [...shellArgs, pathPrefix + words[words.length - 1]]);
    return;
  }

  // 2. one-shot form: the trailing operand is "<shell> '<command>'"
  if (operands.length >= 2) {
    runWithInheritedStdio("/bin/sh", ["-c", operands[operands.length - 1]]);
    return;
  }

  console.error(`fake-ssh: unsupported invocation: ssh ${argv.join(" ")}`);
  process.exit(96);
}

main();
