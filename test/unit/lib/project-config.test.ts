import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { mkdir, writeFile, readFile, rm, mkdtemp } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

// 一次性的配置目录。这个文件原先把 `join(homedir(), ".pi", "chat")` 当"临时目录"：
// 每跑一遍都用测试数据覆盖用户真实的 ~/.pi/chat/config.json，afterEach 再把原文写
// 回去——中途被杀，用户的最近项目 / 打开的 tab 就没了；跑的期间真实 dev server 读到的
// 也是测试数据。模块在 import 时读 PI_APP_CONFIG_DIR（app-paths），所以环境变量要在
// 第一次 import 之前指到这个目录。
const TEST_CONFIG_DIR = await mkdtemp(join(tmpdir(), "pi-project-config-test-"));
const PREVIOUS_APP_CONFIG_DIR = process.env.PI_APP_CONFIG_DIR;
process.env.PI_APP_CONFIG_DIR = TEST_CONFIG_DIR;
const TEST_CONFIG_PATH = join(TEST_CONFIG_DIR, "config.json");

beforeEach(async () => {
  // 写入干净的测试配置
  await mkdir(TEST_CONFIG_DIR, { recursive: true });
  await writeFile(TEST_CONFIG_PATH, JSON.stringify({ disabledPlugins: {} }, null, 2), "utf-8");
});

afterEach(async () => {
  await rm(TEST_CONFIG_DIR, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(TEST_CONFIG_DIR, { recursive: true, force: true });
  if (PREVIOUS_APP_CONFIG_DIR === undefined) delete process.env.PI_APP_CONFIG_DIR;
  else process.env.PI_APP_CONFIG_DIR = PREVIOUS_APP_CONFIG_DIR;
});

describe("listDisabledPlugins", () => {
  it("returns empty array for project with no disabled plugins", async () => {
    // 需要 dynamic import 以确保每次用最新的模块状态
    const { listDisabledPlugins } = await import("../../../src/shared/lib/project-config");
    const result = await listDisabledPlugins("/project/unknown");
    expect(result).toEqual([]);
  });

  it("returns disabled plugins for a specific project", async () => {
    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify({
        disabledPlugins: {
          "/project/a": ["/plugins/test/index.ts"],
          "/project/b": ["/plugins/other/index.ts"],
        },
      }),
      "utf-8",
    );

    const { listDisabledPlugins } = await import("../../../src/shared/lib/project-config");
    const resultA = await listDisabledPlugins("/project/a");
    expect(resultA).toEqual(["/plugins/test/index.ts"]);

    const resultB = await listDisabledPlugins("/project/b");
    expect(resultB).toEqual(["/plugins/other/index.ts"]);

    const resultC = await listDisabledPlugins("/project/c");
    expect(resultC).toEqual([]);
  });
});

describe("listRecentProjects", () => {
  it("filters orphan SSH shadow projects without remote metadata", async () => {
    const orphanLocalPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-orphan");

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          recentProjects: [
            {
              path: orphanLocalPath,
              name: "ssh-orphan",
              lastOpened: 100,
              pinned: false,
              sessionCount: 0,
            },
            {
              path: "/Users/xuyingzhou/Project/local",
              name: "local",
              lastOpened: 90,
              pinned: false,
              sessionCount: 1,
            },
          ],
          remoteProjects: [],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { listRecentProjects } = await import("../../../src/shared/lib/project-config");
    const projects = await listRecentProjects();

    expect(projects.map((project) => project.path)).toEqual(["/Users/xuyingzhou/Project/local"]);
  });

  it("hydrates legacy SSH recent projects from remote project records", async () => {
    const localPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-legacy");

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          recentProjects: [
            {
              path: localPath,
              name: "ssh-legacy",
              lastOpened: 100,
              pinned: false,
              sessionCount: 2,
            },
          ],
          remoteProjects: [
            {
              id: "remote-legacy",
              runtime: "ssh",
              profileId: "ssh-profile",
              host: "xyz-mac",
              remotePath: "/Users/xyz/pi-agent-remote-smoke",
              localPath,
              name: "pi-agent-remote-smoke",
              createdAt: 90,
              lastOpened: 100,
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { listRecentProjects } = await import("../../../src/shared/lib/project-config");
    const [project] = await listRecentProjects();

    expect(project).toMatchObject({
      path: localPath,
      name: "pi-agent-remote-smoke",
      runtime: "ssh",
      remote: {
        runtime: "ssh",
        host: "xyz-mac",
        remotePath: "/Users/xyz/pi-agent-remote-smoke",
        localPath,
      },
    });
  });
});

describe("openRemoteProject runtime kind", () => {
  it("defaults new SSH projects to standard remote-agent-child", async () => {
    const { openRemoteProject } = await import("../../../src/shared/lib/project-config");

    const opened = await openRemoteProject({
      host: "xyz-mac",
      remotePath: "/tmp/pi-agent-standard",
      projectName: "pi-agent-standard",
    });

    expect(opened.remote.sshRuntimeKind).toBe("remote-agent-child");
    expect(opened.tab.remote?.sshRuntimeKind).toBe("remote-agent-child");
  });

  it("persists explicit quick sandbox SSH projects", async () => {
    const { getRemoteProjectByLocalPath, openRemoteProject } =
      await import("../../../src/shared/lib/project-config");

    const opened = await openRemoteProject({
      host: "xyz-mac",
      remotePath: "/tmp/pi-agent-quick",
      projectName: "pi-agent-quick",
      sshRuntimeKind: "ssh-command",
    });
    const stored = await getRemoteProjectByLocalPath(opened.remote.localPath);

    expect(opened.remote.sshRuntimeKind).toBe("ssh-command");
    expect(stored).toMatchObject({
      sshRuntimeKind: "ssh-command",
    });
  });

  it("persists per-project remote resource sync selection", async () => {
    const { getRemoteProjectByLocalPath, openRemoteProject } =
      await import("../../../src/shared/lib/project-config");

    const opened = await openRemoteProject({
      host: "xyz-mac",
      remotePath: "/tmp/pi-agent-resource-sync",
      projectName: "pi-agent-resource-sync",
      sshRuntimeKind: "remote-agent-child",
      remoteResourceSync: {
        enabled: true,
        resourceTypes: ["skills", "rules"],
      },
    });
    const stored = await getRemoteProjectByLocalPath(opened.remote.localPath);

    expect(opened.remote.remoteResourceSync).toEqual({
      enabled: true,
      resourceTypes: ["skills", "rules"],
    });
    expect(opened.tab.remote?.remoteResourceSync).toEqual({
      enabled: true,
      resourceTypes: ["skills", "rules"],
    });
    expect(stored?.remoteResourceSync).toEqual({
      enabled: true,
      resourceTypes: ["skills", "rules"],
    });
  });
});

describe("getRemoteProjectByPath", () => {
  it("finds SSH remote projects by local shadow path, remote path, and remote child path", async () => {
    const localPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-path-lookup");
    const remotePath = "/Users/xyz/Projects/demo1";

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          remoteProjects: [
            {
              id: "remote-path-lookup",
              runtime: "ssh",
              sshRuntimeKind: "remote-agent-child",
              profileId: "ssh-profile",
              host: "xyz-mac",
              remotePath,
              localPath,
              name: "demo1",
              createdAt: 90,
              lastOpened: 100,
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { getRemoteProjectByPath } = await import("../../../src/shared/lib/project-config");

    await expect(getRemoteProjectByPath(localPath)).resolves.toMatchObject({
      id: "remote-path-lookup",
    });
    await expect(getRemoteProjectByPath(remotePath)).resolves.toMatchObject({
      id: "remote-path-lookup",
    });
    await expect(getRemoteProjectByPath(`${remotePath}/pi-agent-app`)).resolves.toMatchObject({
      id: "remote-path-lookup",
    });
  });
});

describe("restoreOpenTabs", () => {
  it("SSH tab survives when remoteProjects entry is missing", async () => {
    // 模拟 SSH Tab 但 remoteProjects 数组为空（记录丢失）
    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify({
        openTabs: [
          {
            id: "remote-ssh-1",
            name: "我的服务器",
            path: join(TEST_CONFIG_DIR, "remote-projects", "ssh-my-server"),
            runtime: "ssh",
          },
        ],
      }),
      "utf-8",
    );

    const { restoreOpenTabs } = await import("../../../src/shared/lib/project-config");
    const result = await restoreOpenTabs();

    // SSH Tab 不应该被静默丢弃
    expect(result.tabs).toHaveLength(1);
    expect(result.tabs[0].path).toContain("ssh-my-server");
    expect(result.tabs[0].name).toBe("我的服务器");
  });

  it("hydrates legacy SSH tabs from remote project records", async () => {
    const localPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-legacy-tab");

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          openTabs: [
            {
              id: `proj-${localPath.replace(/\//g, "-")}`,
              name: "ssh-legacy-tab",
              path: localPath,
            },
          ],
          activeTabId: `proj-${localPath.replace(/\//g, "-")}`,
          remoteProjects: [
            {
              id: "remote-legacy-tab",
              runtime: "ssh",
              sshRuntimeKind: "remote-agent-child",
              profileId: "ssh-profile",
              host: "xyz-mac",
              remotePath: "/Users/xyz/Projects/44444",
              localPath,
              name: "44444",
              createdAt: 90,
              lastOpened: 100,
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { restoreOpenTabs } = await import("../../../src/shared/lib/project-config");
    const restored = await restoreOpenTabs();

    expect(restored).toMatchObject({
      activeTabId: "remote-remote-legacy-tab",
      tabs: [
        {
          id: "remote-remote-legacy-tab",
          name: "44444",
          path: localPath,
          runtime: "ssh",
          remote: {
            runtime: "ssh",
            sshRuntimeKind: "remote-agent-child",
            host: "xyz-mac",
            remotePath: "/Users/xyz/Projects/44444",
            localPath,
          },
        },
      ],
    });
  });

  it("preserves orphan SSH tabs even without remote metadata", async () => {
    const orphanLocalPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-orphan-tab");

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          openTabs: [
            {
              id: "orphan",
              name: "orphan",
              path: orphanLocalPath,
            },
            {
              id: "local",
              name: "local",
              path: "/Users/xuyingzhou/Project/local",
            },
          ],
          activeTabId: "orphan",
          remoteProjects: [],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { restoreOpenTabs } = await import("../../../src/shared/lib/project-config");
    const restored = await restoreOpenTabs();

    // SSH orphan Tab 不应被静默丢弃 (#42)
    expect(restored.tabs).toHaveLength(2);
    expect(restored.tabs.map((t: { id: string }) => t.id)).toContain("orphan");
    expect(restored.tabs.map((t: { id: string }) => t.id)).toContain("local");
  });
});

describe("syncOpenTabs", () => {
  it("hydrates SSH shadow tabs before persisting them", async () => {
    const localPath = join(TEST_CONFIG_DIR, "remote-projects", "ssh-sync-tab");
    const legacyTabId = `proj-${localPath.replace(/\//g, "-")}`;

    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify(
        {
          remoteProjects: [
            {
              id: "remote-sync-tab",
              runtime: "ssh",
              sshRuntimeKind: "remote-agent-child",
              profileId: "ssh-profile",
              host: "xyz-mac",
              remotePath: "/Users/xyz/Projects/44444",
              localPath,
              name: "44444",
              createdAt: 90,
              lastOpened: 100,
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );

    const { restoreOpenTabs, syncOpenTabs } =
      await import("../../../src/shared/lib/project-config");
    await syncOpenTabs([{ id: legacyTabId, name: "44444", path: localPath }], legacyTabId);

    const restored = await restoreOpenTabs();
    expect(restored).toMatchObject({
      activeTabId: "remote-remote-sync-tab",
      tabs: [
        {
          id: "remote-remote-sync-tab",
          runtime: "ssh",
          remote: {
            remotePath: "/Users/xyz/Projects/44444",
            sshRuntimeKind: "remote-agent-child",
          },
        },
      ],
    });
  });
});

describe("setDisabledPlugin", () => {
  it("adds a plugin to disabled list", async () => {
    const { setDisabledPlugin } = await import("../../../src/shared/lib/project-config");
    const result = await setDisabledPlugin("/project/a", "/plugins/test/index.ts", true);
    expect(result).toEqual(["/plugins/test/index.ts"]);
  });

  it("removes a plugin from disabled list", async () => {
    await writeFile(
      TEST_CONFIG_PATH,
      JSON.stringify({
        disabledPlugins: {
          "/project/a": ["/plugins/test/index.ts", "/plugins/other/index.ts"],
        },
      }),
      "utf-8",
    );

    const { setDisabledPlugin } = await import("../../../src/shared/lib/project-config");
    const result = await setDisabledPlugin("/project/a", "/plugins/test/index.ts", false);
    expect(result).toEqual(["/plugins/other/index.ts"]);
  });

  it("does not duplicate entries when disabling same plugin twice", async () => {
    const { setDisabledPlugin } = await import("../../../src/shared/lib/project-config");
    await setDisabledPlugin("/project/a", "/plugins/test/index.ts", true);
    const result = await setDisabledPlugin("/project/a", "/plugins/test/index.ts", true);
    expect(result).toEqual(["/plugins/test/index.ts"]);
  });

  it("persists across calls", async () => {
    const { setDisabledPlugin, listDisabledPlugins } =
      await import("../../../src/shared/lib/project-config");

    await setDisabledPlugin("/project/a", "/plugins/x/index.ts", true);
    await setDisabledPlugin("/project/a", "/plugins/y/index.ts", true);

    const result = await listDisabledPlugins("/project/a");
    expect(result).toEqual(["/plugins/x/index.ts", "/plugins/y/index.ts"]);
  });

  it("handles different projects independently", async () => {
    const { setDisabledPlugin, listDisabledPlugins } =
      await import("../../../src/shared/lib/project-config");

    await setDisabledPlugin("/project/a", "/plugins/shared/index.ts", true);
    await setDisabledPlugin("/project/b", "/plugins/shared/index.ts", false);

    const resultA = await listDisabledPlugins("/project/a");
    const resultB = await listDisabledPlugins("/project/b");

    expect(resultA).toEqual(["/plugins/shared/index.ts"]);
    expect(resultB).toEqual([]);
  });
});

describe("local proxy preference", () => {
  it("persists explicit true and false values", async () => {
    const { getLocalProxyPreference, setLocalProxyPreference } =
      await import("../../../src/shared/lib/project-config");

    await setLocalProxyPreference(true);
    expect(await getLocalProxyPreference()).toBe(true);

    await setLocalProxyPreference(false);
    expect(await getLocalProxyPreference()).toBe(false);

    const raw = JSON.parse(await readFile(TEST_CONFIG_PATH, "utf-8"));
    expect(raw.localProxyEnabled).toBe(false);
  });
});

describe("load() and the backup", () => {
  it("removing the last SSH profile stays removed — the pre-delete backup must not be restored", async () => {
    // 2026-12-02 实测：删掉唯一一台机器后再读，config.json 里已经没有"用户数据"，
    // 老逻辑把这当成损坏、拿删之前自动留的 config.json.bak 盖回去 → 机器"复活"
    const { upsertSshProfile, removeSshProfile, listSshProfiles } = await import(
      "../../../src/shared/lib/project-config"
    );
    const created = await upsertSshProfile({ name: "box", host: "box" });
    expect((await listSshProfiles()).map((p) => p.id)).toEqual([created.id]);

    await removeSshProfile(created.id);
    expect(await listSshProfiles()).toEqual([]);
    expect(JSON.parse(await readFile(TEST_CONFIG_PATH, "utf-8")).sshProfiles).toEqual([]);
  });

  it("still restores from the backup when the main file is unreadable", async () => {
    const { upsertSshProfile, listSshProfiles } = await import("../../../src/shared/lib/project-config");
    const created = await upsertSshProfile({ name: "box", host: "box" });
    // 再写一次（改名）：备份 = 这次写入之前的快照（里面有 "box"）；然后把主文件截断成半截 JSON
    await upsertSshProfile({ id: created.id, name: "box2", host: "box" });
    await writeFile(TEST_CONFIG_PATH, '{"recentProjects": [', "utf-8");

    const after = await listSshProfiles();
    expect(after.map((p) => p.id)).toEqual([created.id]);
    expect(after[0].name).toBe("box");
    // 损坏的主文件被备份修回来了
    expect(JSON.parse(await readFile(TEST_CONFIG_PATH, "utf-8")).sshProfiles).toHaveLength(1);
  });
});
