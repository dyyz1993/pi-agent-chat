/**
 * @vitest-environment node
 *
 * CLI 参数解析（cli/lib/args.mjs）：零依赖，形状贴近上游 pi 的 print 模式。
 */
import { describe, expect, it } from "vitest";

import { ArgError, parseArgs } from "../../../cli/lib/args.mjs";

describe("parseArgs", () => {
  it("one-shot prompt via -p / --prompt / --print / positional", () => {
    expect(parseArgs(["-p", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["--prompt", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["--print", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["hello world"]).prompt).toBe("hello world");
    expect(parseArgs(["--json", "hello"]).prompt).toBe("hello");
  });

  it("prompt keeps whitespace-only text as-is and positional after -- is preserved", () => {
    expect(parseArgs(["-p", "  "]).prompt).toBe("  ");
    const parsed = parseArgs(["-p", "do it", "--", "--not-a-flag", "x"]);
    expect(parsed.prompt).toBe("do it");
    expect(parsed.positional).toEqual(["--not-a-flag", "x"]);
  });

  it("value flags: session / project / cwd / model / url / max-turns", () => {
    const parsed = parseArgs([
      "-p",
      "x",
      "--session",
      "abc",
      "--project",
      "/tmp/p",
      "--model",
      "prov/id",
      "--url",
      "ws://h:1",
      "--max-turns",
      "5",
    ]);
    expect(parsed).toMatchObject({
      session: "abc",
      project: "/tmp/p",
      model: "prov/id",
      url: "ws://h:1",
      maxTurns: 5,
    });
    expect(parseArgs(["--cwd", "/x"]).project).toBe("/x");
  });

  it("--resume without a value selects a session interactively; with a value it is an alias of --session", () => {
    expect(parseArgs(["--resume"]).resume).toBe(true);
    expect(parseArgs(["--resume"]).session).toBeNull();
    expect(parseArgs(["--resume", "sid"]).resume).toBe("sid");
    expect(parseArgs(["--resume", "sid"]).session).toBe("sid");
    // --resume 后面紧跟另一个选项：不能把选项名当成值
    expect(parseArgs(["--resume", "--json"]).resume).toBe(true);
  });

  it("boolean flags and --flag=value form", () => {
    expect(parseArgs(["--json", "--thinking", "--quiet"])).toMatchObject({
      json: true,
      thinking: true,
      quiet: true,
    });
    expect(parseArgs(["--json=false"]).json).toBe(false);
    expect(parseArgs(["--session=abc"]).session).toBe("abc");
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-v"]).version).toBe(true);
  });

  it("unknown long flags are collected, not thrown", () => {
    const parsed = parseArgs(["--nope", "--also-unknown=1"]);
    expect(parsed.unknown).toEqual(["--nope", "--also-unknown=1"]);
  });

  it("a value flag without a value is an error", () => {
    expect(() => parseArgs(["-p"])).toThrow(ArgError);
    expect(() => parseArgs(["--session"])).toThrow(/需要一个值/);
  });

  it("defaults", () => {
    expect(parseArgs([])).toEqual({
      prompt: null,
      session: null,
      resume: false,
      project: null,
      model: null,
      url: null,
      json: false,
      help: false,
      version: false,
      thinking: false,
      quiet: false,
      positional: [],
      unknown: [],
      maxTurns: undefined,
    });
  });
});
