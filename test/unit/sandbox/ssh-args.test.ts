import { describe, expect, it } from "vitest";
import { buildScpArgs, buildSshArgs, shQuote, shRemotePath } from "../../../src/sandbox/ssh-args";

describe("ssh command argument helpers", () => {
  it("quotes shell arguments safely", () => {
    expect(shQuote("/tmp/project with spaces")).toBe("'/tmp/project with spaces'");
    expect(shQuote("it's-ok")).toBe("'it'\\''s-ok'");
    expect(shRemotePath("~/project")).toBe('"${HOME}/project"');
  });

  it("builds non-interactive ssh args from ssh config profile", () => {
    expect(
      buildSshArgs({
        target: "xyz",
        port: 2222,
        keyPath: "/tmp/id",
        extra: ["-N"],
      }),
    ).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=2",
      "-i",
      "/tmp/id",
      "-p",
      "2222",
      "-N",
      "xyz",
    ]);
  });

  it("builds scp args without requiring explicit port or key", () => {
    expect(
      buildScpArgs({
        target: "xyz",
        localPath: "/tmp/runtime.tgz",
        remotePath: "~/.pi/agent/remote-runtime/child/runtime.tgz",
      }),
    ).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "/tmp/runtime.tgz",
      "xyz:~/.pi/agent/remote-runtime/child/runtime.tgz",
    ]);
  });
});
