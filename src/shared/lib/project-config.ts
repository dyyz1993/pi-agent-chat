import { readFile, writeFile, mkdir, readdir, copyFile } from "fs/promises";
import { existsSync, statSync } from "fs";
import { homedir } from "os";
import { join, dirname, basename, resolve } from "path";
import { createHash } from "crypto";
import { createLogger } from "./logger";
import { PI_APP_CONFIG_DIR } from "./app-paths";
import type {
  RecentProject,
  ConfiguredPath,
  ProjectRuntime,
  RemoteProjectRecord,
  RemoteProjectRef,
  RemoteResourceSyncConfig,
  RemoteSyncResourceType,
  SshRuntimeKind,
  SshProfile,
} from "../modules/project";

const log = createLogger("config");

/**
 * 配置根目录。通过 PI_APP_CONFIG_DIR 环境变量可覆盖，
 * 主要用于 worktree 场景下多实例隔离。
 * 主仓库默认 ~/.pi/chat，worktree 可设为独立路径。
 */
const CONFIG_DIR = resolve(PI_APP_CONFIG_DIR);
const CONFIG_PATH = join(CONFIG_DIR, "config.json");
const BACKUP_PATH = join(CONFIG_DIR, "config.json.bak");

log.info("App config: " + CONFIG_PATH);

const MIN_VALID_SIZE = 2;

export interface PersistedTab {
  id: string;
  name: string;
  path: string;
  runtime?: ProjectRuntime;
  remote?: RemoteProjectRef;
}

export interface FavoriteFolder {
  path: string;
  name: string;
  addedAt: number;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  mtime?: number;
}

/** Fast/Pro/Max 档位 → "provider/modelId" 映射。 */
export interface TierModelMapping {
  fast?: string;
  pro?: string;
  max?: string;
}

/**
 * 单个会话的档位覆盖。models 允许为空对象（表示"只记录选中档位，映射跟随全局默认"）；
 * 条目只在用户真正改过档位的会话上出现（见 src/shared/agent/tier-model-store.ts）。
 */
export interface SessionTierConfigEntry {
  models: TierModelMapping;
  selectedTier?: string;
}

const TIER_MAPPING_KEYS = ["fast", "pro", "max"] as const;

function parseTierModelMapping(raw: unknown): TierModelMapping | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Partial<Record<(typeof TIER_MAPPING_KEYS)[number], unknown>>;
  const mapping: TierModelMapping = {};
  for (const key of TIER_MAPPING_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) mapping[key] = value.trim();
  }
  return mapping;
}

interface ProjectConfig {
  recentProjects: RecentProject[];
  activeProject: string | null;
  configuredPaths: ConfiguredPath[];
  openTabs: PersistedTab[];
  activeTabId: string | null;
  pinnedSessionIds: string[];
  favoriteFolders: FavoriteFolder[];
  disabledSkills: string[];
  /** per-project disabled plugin paths */
  disabledPlugins: Record<string, string[]>;
  /** app-level agent favorites (global) */
  agentFavorites: string[];
  /** app-level model favorites (global) */
  modelFavorites: string[];
  /** app-level local preview proxy preference shared by all browser clients */
  localProxyEnabled?: boolean;
  /** reusable SSH connection profiles for opening remote projects */
  sshProfiles: SshProfile[];
  /** remote project metadata keyed by local shadow project path */
  remoteProjects: RemoteProjectRecord[];
  /** 默认项目目录（快速创建项目时使用） */
  defaultProjectDir?: string;
  /** 推送通知偏好（缺省视为开启） */
  notificationSettings?: {
    agentEndPushEnabled?: boolean;
    immersiveOpen?: boolean;
    presenceSuppress?: boolean;
  };
  /**
   * Fast/Pro/Max 全局默认档位映射（upstream 后端的档位真相在 app 层，见
   * src/shared/agent/tier-model-store.ts）。键缺省 = 尚未初始化，
   * 允许从 fork 时代的 <agentDir>/settings.json 一次性导入。
   */
  tierModels?: TierModelMapping;
  /** 按会话的档位覆盖与选中档位，只有用户真正改过档位的会话才有条目 */
  sessionTierConfigs?: Record<string, SessionTierConfigEntry>;
  /** 默认空间的根目录（没选项目时新会话落的地方，按日期分目录）；缺省 ~/pi-space */
  defaultSpaceDir?: string;
}

function emptyConfig(): ProjectConfig {
  return {
    recentProjects: [],
    activeProject: null,
    configuredPaths: [],
    openTabs: [],
    activeTabId: null,
    pinnedSessionIds: [],
    favoriteFolders: [],
    disabledSkills: [],
    disabledPlugins: {},
    agentFavorites: [],
    modelFavorites: [],
    sshProfiles: [],
    remoteProjects: [],
  };
}

const REMOTE_RESOURCE_TYPES = new Set<RemoteSyncResourceType>(["skills", "agents", "rules"]);

function normalizeRemoteResourceSyncConfig(
  input?: RemoteResourceSyncConfig,
): RemoteResourceSyncConfig | undefined {
  if (!input) return undefined;
  const normalized: RemoteResourceSyncConfig = {
    enabled: input.enabled !== false,
  };
  if (Array.isArray(input.resourceTypes)) {
    normalized.resourceTypes = input.resourceTypes.filter((type) =>
      REMOTE_RESOURCE_TYPES.has(type),
    );
  }
  return normalized;
}

function parseConfig(raw: string): ProjectConfig {
  const parsed = JSON.parse(raw) as Partial<ProjectConfig>;
  return {
    recentProjects: parsed.recentProjects ?? [],
    activeProject: parsed.activeProject ?? null,
    configuredPaths: parsed.configuredPaths ?? [],
    openTabs: parsed.openTabs ?? [],
    activeTabId: parsed.activeTabId ?? null,
    pinnedSessionIds: parsed.pinnedSessionIds ?? [],
    favoriteFolders: parsed.favoriteFolders ?? [],
    disabledSkills: parsed.disabledSkills ?? [],
    disabledPlugins: parsed.disabledPlugins ?? {},
    agentFavorites: parsed.agentFavorites ?? [],
    modelFavorites: parsed.modelFavorites ?? [],
    localProxyEnabled:
      typeof parsed.localProxyEnabled === "boolean" ? parsed.localProxyEnabled : undefined,
    sshProfiles: parsed.sshProfiles ?? [],
    remoteProjects: parsed.remoteProjects ?? [],
    defaultProjectDir:
      typeof parsed.defaultProjectDir === "string" ? parsed.defaultProjectDir : undefined,
    defaultSpaceDir:
      typeof parsed.defaultSpaceDir === "string" ? parsed.defaultSpaceDir : undefined,
    tierModels: parseTierModelMapping(parsed.tierModels),
    sessionTierConfigs: parsed.sessionTierConfigs ?? {},
  };
}

/**
 * Check if a config looks like it has real user data (not just empty defaults).
 * Used to detect potentially corrupted loads.
 */
function hasUserData(config: ProjectConfig): boolean {
  return (
    config.recentProjects.length > 0 ||
    config.pinnedSessionIds.length > 0 ||
    config.favoriteFolders.length > 0 ||
    config.agentFavorites.length > 0 ||
    config.modelFavorites.length > 0 ||
    config.agentFavorites.length > 0 ||
    typeof config.localProxyEnabled === "boolean" ||
    typeof config.defaultSpaceDir === "string" ||
    config.disabledSkills.length > 0 ||
    (config.disabledPlugins && Object.keys(config.disabledPlugins).length > 0) ||
    config.sshProfiles.length > 0 ||
    config.remoteProjects.length > 0 ||
    config.openTabs.length > 0 ||
    config.configuredPaths.length > 0 ||
    Boolean(config.tierModels && Object.keys(config.tierModels).length > 0) ||
    Boolean(config.sessionTierConfigs && Object.keys(config.sessionTierConfigs).length > 0)
  );
}

function stableId(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function normalizeSshArgs(sshArgs?: string[]): string[] | undefined {
  const normalized = (sshArgs ?? []).map((arg) => arg.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeShell(shell?: string): string | undefined {
  const trimmed = shell?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeSshRuntimeKind(kind?: string): SshRuntimeKind {
  return kind === "ssh-command" ? "ssh-command" : "remote-agent-child";
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function normalizeHost(host: string): string {
  return host.trim();
}

function normalizeRemotePath(remotePath: string): string {
  const trimmed = remotePath.trim();
  return trimmed.replace(/\/+$/, "") || "/";
}

function getRemoteProjectLocalPath(host: string, remotePath: string): string {
  const key = stableId(`${normalizeHost(host)}\n${normalizeRemotePath(remotePath)}`);
  return join(CONFIG_DIR, "remote-projects", `ssh-${key}`);
}

function makeProfileId(host: string, sshArgs?: string[], shell?: string): string {
  return `ssh-${stableId(`${normalizeHost(host)}\n${(sshArgs ?? []).join("\u0000")}\n${shell ?? ""}`)}`;
}

function upsertSshProfileInConfig(
  config: ProjectConfig,
  input: { id?: string; name?: string; host: string; sshArgs?: string[]; shell?: string },
): SshProfile {
  const host = normalizeHost(input.host);
  const sshArgs = normalizeSshArgs(input.sshArgs);
  const shell = normalizeShell(input.shell);
  const id = input.id ?? makeProfileId(host, sshArgs, shell);
  const now = Date.now();
  const existing = config.sshProfiles.find((profile) => profile.id === id);
  const inputName = firstNonEmpty(input.name);
  if (existing) {
    existing.name = firstNonEmpty(inputName, existing.name, host);
    existing.host = host;
    existing.sshArgs = sshArgs;
    existing.shell = shell;
    existing.updatedAt = now;
    return existing;
  }
  const profile: SshProfile = {
    id,
    name: firstNonEmpty(inputName, host),
    host,
    sshArgs,
    shell,
    createdAt: now,
    updatedAt: now,
  };
  config.sshProfiles.unshift(profile);
  return profile;
}

async function tryReadFile(filePath: string): Promise<ProjectConfig | null> {
  try {
    if (!existsSync(filePath)) return null;
    const stat = statSync(filePath);
    if (stat.size < MIN_VALID_SIZE) return null;
    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    // `{}` / 非对象：写了一半的残骸，和解析失败同等对待（我们自己写的永远是带全部键的对象）
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
      return null;
    }
    return parseConfig(raw);
  } catch {
    return null;
  }
}

/**
 * Load config with backup-based protection:
 * 1. Try reading the main config file
 * 2. If it is unreadable / corrupt, try the backup
 * 3. Only return empty defaults if both are unavailable
 *
 * 主文件能解析就是真相——**哪怕里面没有用户数据**：用户删掉最后一台机器 / 最后一个项目之后的空配置
 * 是合法状态。以前这里是"没有用户数据就回备份"，于是删掉唯一一台 SSH 机器后再读，删之前自动留的
 * config.json.bak 把它盖了回来（2026-12-02 实测：设置里删机器 → 刷新又回来了）。
 *
 * IMPORTANT: When loading from backup, we do NOT write back to main —
 * that's the caller's responsibility (via loadAndSave).
 */
async function load(): Promise<ProjectConfig> {
  // Step 1: Try main config
  const mainConfig = await tryReadFile(CONFIG_PATH);
  if (mainConfig) {
    return mainConfig;
  }

  // Step 2: Main is missing / truncated / corrupt — try backup
  const backupConfig = await tryReadFile(BACKUP_PATH);
  if (backupConfig && hasUserData(backupConfig)) {
    log.warn("Main config unreadable/corrupted, restored from backup");
    // Restore: copy backup to main so subsequent reads work
    try {
      await copyFile(BACKUP_PATH, CONFIG_PATH);
      log.info("Backup restored to main config");
    } catch (err) {
      log.error("Failed to restore backup to main:", { error: String(err) });
    }
    return backupConfig;
  }

  // Step 3: Neither file readable — first run or both truly gone
  log.info("No config or backup found, starting fresh");
  return emptyConfig();
}

// Serial queue for load→modify→save operations to prevent concurrent write races
// Key invariant: each call creates a "gate" promise immediately (for the NEXT caller to wait on),
// THEN waits for the PREVIOUS gate, so concurrent calls properly serialize.
let saveQueue: Promise<void> = Promise.resolve();

async function loadAndSave<T>(patcher: (config: ProjectConfig) => T): Promise<T> {
  // 1. Capture the current gate (the previous operation's completion promise)
  const prevGate = saveQueue;

  // 2. Immediately create a new gate for the NEXT caller and set it
  //    This is atomic — no concurrent caller can slip past this point.
  let openGate!: () => void;
  saveQueue = new Promise<void>((resolve) => {
    openGate = resolve;
  });

  // 3. Now wait for the PREVIOUS operation to finish (might resolve immediately if none pending)
  await prevGate.catch(() => {});

  // 4. Do the actual work
  try {
    let config: ProjectConfig;

    try {
      config = await load();
    } catch (err) {
      log.error("Failed to load config, aborting write to prevent data loss:", {
        error: String(err),
      });
      throw err;
    }

    const result = patcher(config);

    // Write protection: backup current file BEFORE overwriting
    const dir = dirname(CONFIG_PATH);
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }

    // Backup existing file before write (only if it has content)
    if (existsSync(CONFIG_PATH)) {
      try {
        await copyFile(CONFIG_PATH, BACKUP_PATH);
      } catch (err) {
        // Backup failure is non-fatal but log it
        log.warn("Failed to create backup before write:", { error: String(err) });
      }
    }

    await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
    return result;
  } finally {
    // 5. Open the gate so the NEXT caller can proceed
    openGate();
  }
}

export async function listRecentProjects(): Promise<RecentProject[]> {
  const config = await load();
  return hydrateRecentProjects(config);
}

function hydrateRecentProjects(config: ProjectConfig): RecentProject[] {
  const remoteByLocalPath = new Map(
    config.remoteProjects.map((remote) => [remote.localPath, remote]),
  );

  return config.recentProjects.flatMap((project) => {
    const remoteRecord = remoteByLocalPath.get(project.path);
    const remote = project.remote ?? remoteRecord;
    if (!remote) {
      return isRemoteProjectLocalPath(project.path) ? [] : [project];
    }

    const wasLegacyRemote = project.runtime !== "ssh" || !project.remote;
    return [
      {
        ...project,
        name: wasLegacyRemote && remoteRecord ? remoteRecord.name : project.name,
        runtime: "ssh",
        remote,
      },
    ];
  });
}

function hydrateTabs(config: ProjectConfig, tabs: PersistedTab[]): PersistedTab[] {
  const remoteByLocalPath = new Map(
    config.remoteProjects.map((remote) => [remote.localPath, remote]),
  );

  return tabs.flatMap((tab) => {
    const remoteRecord = remoteByLocalPath.get(tab.path);
    const remote = tab.remote ?? remoteRecord;
    if (!remote) {
      // 对于 SSH 远程项目的 Tab，如果 remote 记录丢失，保留 Tab 而不是静默丢弃
      // 避免用户在刷新/重连后 Tab 消失 (#42)
      if (isRemoteProjectLocalPath(tab.path)) {
        log.warn("hydrateTabs: SSH tab missing remote record, keeping tab", {
          path: tab.path,
          name: tab.name,
        });
      }
      return [tab];
    }

    const wasLegacyRemote = tab.runtime !== "ssh" || !tab.remote;
    return [
      {
        ...tab,
        id: tab.id.startsWith("proj-") && remoteRecord ? `remote-${remoteRecord.id}` : tab.id,
        name: wasLegacyRemote && remoteRecord ? remoteRecord.name : tab.name,
        runtime: "ssh",
        remote,
      },
    ];
  });
}

function hydrateOpenTabs(config: ProjectConfig): PersistedTab[] {
  return hydrateTabs(config, config.openTabs);
}

function isRemoteProjectLocalPath(projectPath: string): boolean {
  return projectPath.startsWith(join(CONFIG_DIR, "remote-projects", "ssh-"));
}

export async function addRecentProject(
  projectPath: string,
  name: string,
  sessionCount: number,
  options?: { runtime?: ProjectRuntime; remote?: RemoteProjectRef },
): Promise<RecentProject> {
  return loadAndSave((config) => {
    const existing = config.recentProjects.find((p) => p.path === projectPath);
    if (existing) {
      existing.lastOpened = Date.now();
      existing.sessionCount = sessionCount;
      existing.runtime = options?.runtime;
      existing.remote = options?.remote;
    } else {
      config.recentProjects.unshift({
        path: projectPath,
        name,
        lastOpened: Date.now(),
        pinned: false,
        sessionCount,
        runtime: options?.runtime,
        remote: options?.remote,
      });
    }
    config.activeProject = projectPath;
    return existing ?? config.recentProjects[0];
  });
}

export async function listSshProfiles(): Promise<SshProfile[]> {
  const config = await load();
  return config.sshProfiles;
}

export async function getSshProfile(profileId: string): Promise<SshProfile | null> {
  const config = await load();
  return config.sshProfiles.find((profile) => profile.id === profileId) ?? null;
}

export async function upsertSshProfile(input: {
  id?: string;
  name?: string;
  host: string;
  sshArgs?: string[];
  shell?: string;
}): Promise<SshProfile> {
  return loadAndSave((config) => upsertSshProfileInConfig(config, input));
}

export async function removeSshProfile(profileId: string): Promise<void> {
  return loadAndSave((config) => {
    config.sshProfiles = config.sshProfiles.filter((profile) => profile.id !== profileId);
  });
}

export async function openRemoteProject(input: {
  profileId?: string;
  name?: string;
  projectName?: string;
  profileName?: string;
  host: string;
  remotePath: string;
  sshRuntimeKind?: SshRuntimeKind;
  remoteResourceSync?: RemoteResourceSyncConfig;
  sshArgs?: string[];
  shell?: string;
}): Promise<{ profile: SshProfile; remote: RemoteProjectRecord; tab: PersistedTab }> {
  const host = normalizeHost(input.host);
  const remotePath = normalizeRemotePath(input.remotePath);
  if (!host) throw new Error("SSH host is required");
  if (!remotePath) throw new Error("Remote path is required");

  const localPath = getRemoteProjectLocalPath(host, remotePath);
  await mkdir(localPath, { recursive: true });

  return loadAndSave((config) => {
    const profile = upsertSshProfileInConfig(config, {
      id: input.profileId,
      name: firstNonEmpty(input.profileName, input.name, host),
      host,
      sshArgs: input.sshArgs,
      shell: input.shell,
    });
    const now = Date.now();
    const projectName = firstNonEmpty(
      input.projectName,
      input.name,
      basename(remotePath),
      remotePath,
    );
    const remoteRef: RemoteProjectRef = {
      runtime: "ssh",
      sshRuntimeKind: normalizeSshRuntimeKind(input.sshRuntimeKind),
      profileId: profile.id,
      host: profile.host,
      remotePath,
      localPath,
      sshArgs: profile.sshArgs,
      shell: profile.shell,
      remoteResourceSync: normalizeRemoteResourceSyncConfig(input.remoteResourceSync),
    };
    const existing = config.remoteProjects.find((project) => project.localPath === localPath);
    const remote: RemoteProjectRecord =
      existing ??
      ({
        ...remoteRef,
        id: `remote-${stableId(`${host}\n${remotePath}`)}`,
        name: projectName,
        createdAt: now,
        lastOpened: now,
      } satisfies RemoteProjectRecord);
    remote.name = projectName;
    remote.profileId = profile.id;
    remote.host = profile.host;
    remote.remotePath = remotePath;
    remote.sshRuntimeKind = normalizeSshRuntimeKind(input.sshRuntimeKind);
    remote.localPath = localPath;
    remote.sshArgs = profile.sshArgs;
    remote.shell = profile.shell;
    remote.remoteResourceSync = normalizeRemoteResourceSyncConfig(input.remoteResourceSync);
    remote.lastOpened = now;
    if (!existing) {
      config.remoteProjects.unshift(remote);
    }

    const tab: PersistedTab = {
      id: `remote-${remote.id}`,
      name: projectName,
      path: localPath,
      runtime: "ssh",
      remote,
    };
    return { profile, remote, tab };
  });
}

export async function getRemoteProjectByLocalPath(
  localPath: string,
): Promise<RemoteProjectRecord | null> {
  const config = await load();
  return config.remoteProjects.find((project) => project.localPath === localPath) ?? null;
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function isSameOrChildPath(basePath: string, candidatePath: string): boolean {
  const base = stripTrailingSlash(basePath);
  const candidate = stripTrailingSlash(candidatePath);
  return candidate === base || candidate.startsWith(`${base}/`);
}

export async function getRemoteProjectByPath(
  projectPath: string,
): Promise<RemoteProjectRecord | null> {
  const config = await load();
  const resolvedProjectPath = resolve(projectPath);
  return (
    config.remoteProjects.find(
      (project) =>
        isSameOrChildPath(resolve(project.localPath), resolvedProjectPath) ||
        isSameOrChildPath(project.remotePath, projectPath),
    ) ?? null
  );
}

export async function listRemoteProjects(): Promise<RemoteProjectRecord[]> {
  const config = await load();
  return [...config.remoteProjects];
}

export async function removeRecentProject(projectPath: string): Promise<void> {
  return loadAndSave((config) => {
    config.recentProjects = config.recentProjects.filter((p) => p.path !== projectPath);
    if (config.activeProject === projectPath) {
      config.activeProject = config.recentProjects[0]?.path ?? null;
    }
  });
}

export async function listConfiguredPaths(): Promise<ConfiguredPath[]> {
  const config = await load();
  if (config.configuredPaths.length === 0) {
    return [
      { path: homedir(), name: "主目录", type: "home" },
      { path: join(homedir(), "Documents"), name: "文档", type: "documents" },
    ];
  }
  return config.configuredPaths;
}

export async function addConfiguredPath(path: string, name?: string): Promise<void> {
  return loadAndSave((config) => {
    if (!config.configuredPaths.find((p) => p.path === path)) {
      config.configuredPaths.push({
        path,
        name: name ?? basename(path),
        type: "custom",
      });
    }
  });
}

export async function removeConfiguredPath(path: string): Promise<void> {
  return loadAndSave((config) => {
    config.configuredPaths = config.configuredPaths.filter((p) => p.path !== path);
  });
}

export async function syncOpenTabs(
  tabs: PersistedTab[],
  activeTabId: string | null,
): Promise<void> {
  return loadAndSave((config) => {
    const activePath = tabs.find((tab) => tab.id === activeTabId)?.path;
    const hydratedTabs = hydrateTabs(config, tabs);
    const hydratedActiveId = hydratedTabs.some((tab) => tab.id === activeTabId)
      ? activeTabId
      : activePath
        ? (hydratedTabs.find((tab) => tab.path === activePath)?.id ?? null)
        : null;
    config.openTabs = hydratedTabs;
    config.activeTabId = hydratedActiveId ?? hydratedTabs[0]?.id ?? null;
  });
}

export async function restoreOpenTabs(): Promise<{
  tabs: PersistedTab[];
  activeTabId: string | null;
}> {
  const config = await load();
  const tabs = hydrateOpenTabs(config);
  const activeTabId = tabs.some((tab) => tab.id === config.activeTabId)
    ? config.activeTabId
    : (tabs[0]?.id ?? null);
  return { tabs, activeTabId };
}

export async function pinSession(sessionId: string): Promise<string[]> {
  return loadAndSave((config) => {
    if (!config.pinnedSessionIds.includes(sessionId)) {
      config.pinnedSessionIds.push(sessionId);
    }
    return config.pinnedSessionIds;
  });
}

export async function unpinSession(sessionId: string): Promise<string[]> {
  return loadAndSave((config) => {
    config.pinnedSessionIds = config.pinnedSessionIds.filter((id) => id !== sessionId);
    return config.pinnedSessionIds;
  });
}

export async function listPinnedSessionIds(): Promise<string[]> {
  const config = await load();
  return config.pinnedSessionIds;
}

export async function listFavoriteFolders(): Promise<FavoriteFolder[]> {
  const config = await load();
  return config.favoriteFolders;
}

export async function toggleFavoriteFolder(
  folderPath: string,
): Promise<{ added: boolean; favorites: FavoriteFolder[] }> {
  return loadAndSave((config) => {
    const idx = config.favoriteFolders.findIndex((f) => f.path === folderPath);
    if (idx >= 0) {
      config.favoriteFolders.splice(idx, 1);
      return { added: false, favorites: config.favoriteFolders };
    }
    const fav: FavoriteFolder = {
      path: folderPath,
      name: basename(folderPath),
      addedAt: Date.now(),
    };
    config.favoriteFolders.push(fav);
    return { added: true, favorites: config.favoriteFolders };
  });
}

export async function removeFavoriteFolder(folderPath: string): Promise<void> {
  return loadAndSave((config) => {
    config.favoriteFolders = config.favoriteFolders.filter((f) => f.path !== folderPath);
  });
}

export async function createDirectory(
  parentPath: string,
  folderName: string,
): Promise<{ ok: boolean; path: string; error?: string }> {
  const safeName = folderName.trim().replace(/[/\\]/g, "");
  if (!safeName) {
    return { ok: false, path: "", error: "Invalid folder name" };
  }
  const fullPath = join(parentPath, safeName);
  if (existsSync(fullPath)) {
    return { ok: false, path: fullPath, error: "Folder already exists" };
  }
  try {
    await mkdir(fullPath, { recursive: true });
    return { ok: true, path: fullPath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    return { ok: false, path: "", error: msg };
  }
}

export async function toggleProjectPin(projectPath: string): Promise<boolean> {
  return loadAndSave((config) => {
    const project = config.recentProjects.find((p) => p.path === projectPath);
    if (project) {
      project.pinned = !project.pinned;
      return project.pinned;
    }
    return false;
  });
}

export async function listDirectory(
  dirPath: string,
  searchQuery?: string,
  sortBy?: "name" | "mtime",
): Promise<DirectoryEntry[]> {
  if (!existsSync(dirPath)) return [];
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    let results: DirectoryEntry[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory()) continue;
      const fullPath = join(dirPath, entry.name);
      let mtime: number | undefined;
      try {
        mtime = statSync(fullPath).mtimeMs;
      } catch {
        /* permission denied or other stat error */
      }
      results.push({ name: entry.name, path: fullPath, isDirectory: true, mtime });
    }
    const effectiveSort = sortBy ?? "mtime";
    if (effectiveSort === "mtime") {
      results.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
    } else {
      results.sort((a, b) => a.name.localeCompare(b.name));
    }
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      results = results.filter((e) => e.name.toLowerCase().includes(q));
    }
    return results;
  } catch (e) {
    log.warn("Failed to list directory", { dirPath, error: String(e) });
    return [];
  }
}

export async function listDisabledSkills(): Promise<string[]> {
  const config = await load();
  return config.disabledSkills;
}

export async function setDisabledSkill(skillName: string, disabled: boolean): Promise<string[]> {
  return loadAndSave((config) => {
    if (disabled) {
      if (!config.disabledSkills.includes(skillName)) {
        config.disabledSkills.push(skillName);
      }
    } else {
      config.disabledSkills = config.disabledSkills.filter((n) => n !== skillName);
    }
    return config.disabledSkills;
  });
}

export async function listDisabledPlugins(projectPath: string): Promise<string[]> {
  const config = await load();
  return config.disabledPlugins[projectPath] ?? [];
}

export async function setDisabledPlugin(
  projectPath: string,
  pluginPath: string,
  disabled: boolean,
): Promise<string[]> {
  return loadAndSave((config) => {
    if (!config.disabledPlugins[projectPath]) {
      config.disabledPlugins[projectPath] = [];
    }
    const list = config.disabledPlugins[projectPath];
    if (disabled) {
      if (!list.includes(pluginPath)) {
        list.push(pluginPath);
      }
    } else {
      config.disabledPlugins[projectPath] = list.filter((p) => p !== pluginPath);
    }
    return config.disabledPlugins[projectPath];
  });
}

export async function getLocalProxyPreference(): Promise<boolean> {
  const config = await load();
  return config.localProxyEnabled === true;
}

export async function setLocalProxyPreference(enabled: boolean): Promise<boolean> {
  return loadAndSave((config) => {
    config.localProxyEnabled = enabled;
    return config.localProxyEnabled;
  });
}

/**
 * 读取"快速创建项目"使用的默认目录。
 * 用户首次使用快速创建时若未配置，前端会引导选择并写入。
 */
export async function getDefaultProjectDir(): Promise<string | null> {
  const config = await load();
  const dir = config.defaultProjectDir?.trim();
  return dir && dir.length > 0 ? dir : null;
}

/**
 * 持久化默认项目目录。dir 为空字符串则视为清除。
 */
export async function setDefaultProjectDir(dir: string): Promise<boolean> {
  return loadAndSave((config) => {
    const trimmed = dir?.trim() ?? "";
    config.defaultProjectDir = trimmed.length > 0 ? trimmed : undefined;
    return true;
  });
}

/** 默认空间根目录（空 = 用 ~/pi-space）。只存字符串，解析在 lib/default-space.ts。 */
export async function getDefaultSpaceDir(): Promise<string | null> {
  const config = await load();
  const dir = config.defaultSpaceDir?.trim();
  return dir && dir.length > 0 ? dir : null;
}

/** 持久化默认空间根目录；空字符串视为回到缺省。 */
export async function setDefaultSpaceDir(dir: string): Promise<boolean> {
  return loadAndSave((config) => {
    const trimmed = dir?.trim() ?? "";
    config.defaultSpaceDir = trimmed.length > 0 ? trimmed : undefined;
    return true;
  });
}

export async function getModelFavorites(): Promise<string[]> {
  const config = await load();
  return config.modelFavorites;
}

export async function getAgentFavorites(): Promise<string[]> {
  const config = await load();
  return config.agentFavorites;
}

export async function toggleAgentFavorite(
  agentName: string,
): Promise<{ added: boolean; favorites: string[] }> {
  return loadAndSave((config) => {
    const list = config.agentFavorites;
    const idx = list.indexOf(agentName);
    if (idx >= 0) {
      list.splice(idx, 1);
      return { added: false, favorites: list };
    }
    list.push(agentName);
    return { added: true, favorites: list };
  });
}

export async function toggleModelFavorite(
  modelKey: string,
): Promise<{ added: boolean; favorites: string[] }> {
  return loadAndSave((config) => {
    const list = config.modelFavorites;
    const idx = list.indexOf(modelKey);
    if (idx >= 0) {
      list.splice(idx, 1);
      return { added: false, favorites: list };
    }
    list.push(modelKey);
    return { added: true, favorites: list };
  });
}

export interface NotificationSettings {
  agentEndPushEnabled: boolean;
  /** 推送打开时是否用 Drel immersive（全屏）容器模式，缺省开 */
  immersiveOpen: boolean;
  /** 在 Drel 内打开页面时静默（不推）；缺省开——用户在 APP 里直接看得见；桌面浏览器不受影响 */
  presenceSuppress: boolean;
}

const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  agentEndPushEnabled: true,
  immersiveOpen: true,
  presenceSuppress: true,
};

export async function getNotificationSettings(): Promise<NotificationSettings> {
  const config = await load();
  return {
    agentEndPushEnabled: config.notificationSettings?.agentEndPushEnabled !== false,
    immersiveOpen: config.notificationSettings?.immersiveOpen !== false,
    presenceSuppress: config.notificationSettings?.presenceSuppress !== false,
  };
}

export async function setNotificationSetting<K extends keyof NotificationSettings>(
  key: K,
  value: NotificationSettings[K],
): Promise<NotificationSettings> {
  return loadAndSave((config) => {
    const merged: NotificationSettings = {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      agentEndPushEnabled: config.notificationSettings?.agentEndPushEnabled !== false,
      immersiveOpen: config.notificationSettings?.immersiveOpen !== false,
      presenceSuppress: config.notificationSettings?.presenceSuppress !== false,
      [key]: value,
    };
    config.notificationSettings = merged;
    return merged;
  });
}

// ---------------------------------------------------------------------------
// 模型档位（Fast/Pro/Max）状态。业务语义（导入、播种、覆盖优先级）在
// src/shared/agent/tier-model-store.ts；这里只提供经串行队列的键读写。
// ---------------------------------------------------------------------------

/** 全局默认档位映射；undefined = 配置里还没有这个键（允许一次性导入）。 */
export async function getTierModelDefaults(): Promise<TierModelMapping | undefined> {
  const config = await load();
  return config.tierModels ? { ...config.tierModels } : undefined;
}

export async function setTierModelDefaults(models: TierModelMapping): Promise<void> {
  return loadAndSave((config) => {
    config.tierModels = { ...models };
  });
}

export async function getSessionTierConfig(
  sessionId: string,
): Promise<SessionTierConfigEntry | null> {
  const config = await load();
  const entry = config.sessionTierConfigs?.[sessionId];
  return entry ? { models: { ...entry.models }, selectedTier: entry.selectedTier } : null;
}

/**
 * 按 sessionId 原子更新会话档位覆盖（串行队列内 read-modify-write）。
 * updater 返回 null 表示删除条目。
 */
export async function updateSessionTierConfig(
  sessionId: string,
  update: (existing: SessionTierConfigEntry | null) => SessionTierConfigEntry | null,
): Promise<SessionTierConfigEntry | null> {
  return loadAndSave((config) => {
    config.sessionTierConfigs ??= {};
    const next = update(config.sessionTierConfigs[sessionId] ?? null);
    if (next === null) {
      delete config.sessionTierConfigs[sessionId];
      return null;
    }
    const stored: SessionTierConfigEntry = {
      models: { ...next.models },
      ...(next.selectedTier !== undefined ? { selectedTier: next.selectedTier } : {}),
    };
    config.sessionTierConfigs[sessionId] = stored;
    return { ...stored };
  });
}
