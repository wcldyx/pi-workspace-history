import type {
  CustomEntry,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import {
  access,
  appendFile,
  chmod,
  lstat,
  mkdir,
  opendir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
  rm as fsRm,
  readdir,
} from "node:fs/promises";
import type { Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import ignore, { type Ignore } from "ignore";
import { homedir } from "node:os";
import path from "node:path";

const SNAPSHOT_TYPE = "workspace-history.snapshot";
const SNAPSHOT_RETENTION_REF_PREFIX = "refs/wh/s";
const ACTIVE_SESSION_LEASE_FILE = "active-session.json";

const DEFAULT_MAX_SESSIONS_PER_WORKSPACE = 3;
const DEFAULT_MAX_WORKSPACES = 10;
const DEFAULT_MAX_SCAN_FILES = 20_000;
const DEFAULT_MAX_SCAN_DIRS = 3_000;
const DEFAULT_MAX_SCAN_MS = 5_000;
const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const SHADOW_REPO_LOCK_WAIT_MS = 5_000;
const RESTORE_FILE_LOCK_RETRY_DELAYS_MS = [100, 250, 500] as const;
const WORKSPACE_HISTORY_LOG_ENV = "PI_WORKSPACE_HISTORY_LOG";
const MULTI_REPO_SCAN_MAX_DIRS = 256;
const MULTI_REPO_SCAN_MAX_MS = 250;
const MULTI_REPO_SCAN_BATCH_SIZE = 16;
const MULTI_REPO_SCAN_CACHE_MS = 30_000;
const MAX_CHANGED_PATHS_TO_STAGE = 1_000;
const DEFAULT_MAX_UNTRACKED_FILE_SIZE_MB = 10;
const STATUS_KEY = "workspace-history";
const USER_COMMAND_ACTIONS = new Set(["undo", "redo", "checkpoint", "diff"]);
const DIFF_MAX_PATCH_LINES = 5_000;
const PROJECT_MARKER_FILES = [
  ".git",
  ".jj",
  "package.json",
  "pnpm-workspace.yaml",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "tsconfig.json",
];

type SnapshotKind = "baseline" | "before" | "after" | "manual";
type WorkspaceComparison = "clean" | "dirty" | "missing";
type NavigationMode = "conversationAndWorkspace" | "conversationOnly";
type MultiRepoScanOutcome = "not-container" | "container" | "time-limit" | "directory-limit" | "error";

const NAVIGATION_MODE_OPTIONS = [
  "Conversation and workspace",
  "Conversation only (keep current files)",
] as const;

interface WorkspaceSnapshot {
  v: 1;
  kind: SnapshotKind;
  commit: string;
  turnId?: string;
  promptText?: string;
  userEntryId?: string;
  assistantEntryId?: string;
  beforeSnapshotId?: string;
  resultLeafId?: string;
  label?: string;
  createdAt: string;
}

interface TurnSnapshotRecord {
  turnId: string;
  promptText?: string;
  userEntryId: string;
  assistantEntryId: string;
  beforeCommit: string;
  afterCommit: string;
  createdAt: string;
  navigationSnapshots?: NodeSnapshotAnchor[];
}

interface NodeSnapshotAnchor {
  entryId: string;
  commit: string;
  position: "before" | "after";
}

interface TurnSnapshotState {
  version: 1;
  turns: TurnSnapshotRecord[];
}

interface RedoItem {
  targetId: string;
  navigationMode?: NavigationMode;
  createdAt: string;
}

interface RedoState {
  sessionId: string;
  stack: RedoItem[];
}

interface PendingWorkspaceAnchor {
  commit: string;
  label: string;
  oldLeafId: string | null;
  targetId: string;
}

interface PendingRecoveryState {
  version: 1;
  commit: string;
  workspaceTree: string;
  createdAt: string;
}

interface MultiRepoContainerCache {
  cwd: string;
  rootMtimeMs: number;
  checkedAt: number;
  isContainer: boolean;
}

interface BeforeSnapshotGate {
  promise: Promise<void>;
  error?: unknown;
  reported?: boolean;
}

interface RuntimeState {
  warnedNestedRepositories?: Set<string>;
  pendingTurnId?: string;
  pendingBeforeCommit?: string;
  pendingPromptText?: string;
  pendingOriginalUserEntryId?: string;
  pendingOperationStartLeafId?: string | null;
  pendingNavigationSnapshots?: NodeSnapshotAnchor[];
  pendingAnchoredEntryIds?: Set<string>;
  pendingLastTurnCommit?: string;
  pendingLastAssistantEntryId?: string;
  internalNavigation?: "undo" | "redo";
  internalNavigationFailureReported?: boolean;
  navigationMode?: NavigationMode;
  pendingWorkspaceAnchor?: PendingWorkspaceAnchor;
  pendingRecovery?: PendingRecoveryState;
  pendingRecoveryPromise?: Promise<void>;
  cachedSettings?: WorkspaceHistorySettings;
  cachedPaths?: WorkspaceStoragePaths;
  cleanupPromise?: Promise<void>;
  reusableRepoUpdatePromise?: Promise<void>;
  lastCleanupAt?: number;
  lastKnownShadowHead?: string;
  // Paths from the latest `git status` against HEAD; only these can differ
  // between the shadow index and the workspace while HEAD is unchanged.
  lastStatusChanges?: { head: string; paths: string[] };
  // New files above maxUntrackedFileSizeMB; treated like ignored paths.
  oversizedPaths?: Set<string>;
  lastSnapshotFailure?: { at: string; message: string };
  // True from a failed snapshot until the next operation is captured.
  snapshotFailing?: boolean;
  initialSnapshotCommit?: string;
  warmedBaselineCommit?: string;
  pendingBeforeSnapshotPrompt?: string;
  baselineWarmupTimer?: ReturnType<typeof setTimeout>;
  baselineWarmupPromise?: Promise<void>;
  baselineWarmupGeneration?: number;
  baselineWarmupInProgress?: boolean;
  cachedGitignoreSource?: string;
  cachedSnapshotIgnoreMatcher?: Ignore;
  cachedHardExcludeMatcher?: Ignore;
  cachedExcludeSource?: string;
  snapshotWritePromise?: Promise<unknown>;
  beforeSnapshotPromise?: Promise<void>;
  beforeSnapshotGate?: BeforeSnapshotGate;
  turnSnapshots?: TurnSnapshotState;
  disabledNoticeReason?: string;
  lastIndexPruneIgnoreSource?: string;
  lastExcludedWorkspacePaths?: string[];
  initializationNoticeShown?: boolean;
  invalidShadowRepoNoticeShown?: boolean;
  invalidShadowRepoRecoveryPending?: boolean;
  reusableRepoFailureNoticeShown?: boolean;
  validatedShadowGitDir?: string;
  warnedMissingSnapshotCommits?: Set<string>;
  sessionLeaseOwnerId?: string;
  multiRepoContainerCache?: MultiRepoContainerCache;
}

interface NavigationPrecheckResult {
  currentLeafId?: string;
  currentSnapshot?: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot>;
}

interface WorkspaceHistorySettings {
  enabled: boolean | "auto";
  allowHomeDirectory: boolean;
  requireProjectMarker: boolean;
  storageDir: string;
  maxSessionsPerWorkspace: number;
  maxWorkspaces: number;
  maxScanFiles: number;
  maxScanDirs: number;
  maxScanMs: number;
  gitTimeoutMs: number;
  showStatus: boolean;
  maxUntrackedFileSizeMB: number;
}

interface WorkspaceHistoryAvailability {
  enabled: boolean;
  reason?: string;
  unsafeStorageDir?: boolean;
  // Skipped for an expected reason (not a project, or turned off), so no warning unless a command is used.
  quiet?: boolean;
}

interface WorkspaceStoragePaths {
  storageDir: string;
  workspaceHash: string;
  workspaceRoot: string;
  sessionsRoot: string;
  reusableGitDir: string;
  sessionRoot: string;
  shadowGitDir: string;
  redoFile: string;
  recoveryFile: string;
  turnSnapshotsFile: string;
  sessionLeaseFile: string;
  workspaceMetaFile: string;
  sessionMetaFile: string;
  logFile: string;
}

interface WorkspaceMeta {
  version: 1;
  workspaceHash: string;
  cwd: string;
  realpath: string;
  createdAt: string;
  lastUsedAt: string;
}

interface SessionMeta {
  version: 1;
  sessionId: string;
  createdAt: string;
  lastUsedAt: string;
}

interface SessionLease {
  version: 1;
  sessionId: string;
  ownerId: string;
  processId: number;
  createdAt: string;
}

const DEFAULT_EXCLUDES = [
  ".git",
  ".jj",
  ".pi/workspace-history",
  "node_modules",
  "dist",
  "build",
  ".cache",
  ".next",
  ".turbo",
  "coverage",
  ".env",
  ".env.*",
];

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForShadowRepoIndexLock(ctx: ExtensionContext, state?: RuntimeState): Promise<boolean> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const lockPath = path.join(paths.shadowGitDir, "index.lock");

  for (const startedAt = Date.now(); Date.now() - startedAt < SHADOW_REPO_LOCK_WAIT_MS;) {
    if (!await exists(lockPath)) {
      return true;
    }

    await sleep(100);
  }

  return !await exists(lockPath);
}

function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent");
}

function expandHome(filePath: string): string {
  if (filePath === "~") {
    return homedir();
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(homedir(), filePath.slice(2));
  }
  return filePath;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function deepMerge(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, overrideValue] of Object.entries(overrides)) {
    const baseValue = result[key];
    if (
      overrideValue &&
      typeof overrideValue === "object" &&
      !Array.isArray(overrideValue) &&
      baseValue &&
      typeof baseValue === "object" &&
      !Array.isArray(baseValue)
    ) {
      result[key] = deepMerge(baseValue as Record<string, unknown>, overrideValue as Record<string, unknown>);
    } else {
      result[key] = overrideValue;
    }
  }
  return result;
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function normalizeTimeoutMs(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 100 ? Math.floor(value) : fallback;
}

function normalizeEnabled(value: unknown): boolean | "auto" {
  return value === true || value === false ? value : "auto";
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasProjectMarker(cwd: string): Promise<boolean> {
  let current = await realpath(cwd).catch(() => path.resolve(cwd));
  for (;;) {
    for (const marker of PROJECT_MARKER_FILES) {
      if (await pathExists(path.join(current, marker))) {
        return true;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

async function isInsideJujutsuMetadata(cwd: string): Promise<boolean> {
  let current = await realpath(cwd).catch(() => path.resolve(cwd));
  for (;;) {
    if (normalizePathForComparison(path.basename(current)) === normalizePathForComparison(".jj")) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

async function countRepositoryRoots(directoryPaths: string[], deadline: number): Promise<number | undefined> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return undefined;
  }

  try {
    const markers = await withTimeout(
      Promise.all(directoryPaths.map(async (directoryPath) => {
        const [hasGit, hasJujutsu] = await Promise.all([
          pathExists(path.join(directoryPath, ".git")),
          pathExists(path.join(directoryPath, ".jj")),
        ]);
        return hasGit || hasJujutsu;
      })),
      remainingMs,
      "multi-repo marker scan",
    );
    return markers.filter(Boolean).length;
  } catch {
    return undefined;
  }
}

async function isMultiRepoContainer(
  ctx: ExtensionContext,
  cwd: string,
  state?: RuntimeState,
): Promise<boolean> {
  const normalizedCwd = normalizePathForComparison(cwd);
  const rootStat = await stat(cwd).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    return false;
  }

  const now = Date.now();
  const cached = state?.multiRepoContainerCache;
  if (
    cached &&
    cached.cwd === normalizedCwd &&
    cached.rootMtimeMs === rootStat.mtimeMs &&
    now - cached.checkedAt < MULTI_REPO_SCAN_CACHE_MS
  ) {
    return cached.isContainer;
  }

  const startedAt = now;
  const deadline = startedAt + MULTI_REPO_SCAN_MAX_MS;
  const pendingDirectories: string[] = [];
  let checkedDirs = 0;
  let repoCount = 0;
  let outcome: MultiRepoScanOutcome = "not-container";

  const openPromise = opendir(cwd);
  const directory = await withTimeout(
    openPromise,
    Math.max(1, deadline - Date.now()),
    "multi-repo directory open",
  ).catch(() => undefined);
  if (!directory) {
    outcome = Date.now() >= deadline ? "time-limit" : "error";
    void openPromise.then((lateDirectory) => lateDirectory.close()).catch(() => undefined);
  }

  try {
    for await (const entry of directory ?? []) {
      if (Date.now() >= deadline) {
        outcome = "time-limit";
        break;
      }
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      if (checkedDirs >= MULTI_REPO_SCAN_MAX_DIRS) {
        outcome = "directory-limit";
        break;
      }

      checkedDirs++;
      pendingDirectories.push(path.join(cwd, entry.name));
      if (pendingDirectories.length < MULTI_REPO_SCAN_BATCH_SIZE) {
        continue;
      }

      const found = await countRepositoryRoots(pendingDirectories, deadline);
      pendingDirectories.length = 0;
      if (found === undefined) {
        outcome = "time-limit";
        break;
      }
      repoCount += found;
      if (repoCount >= 2) {
        outcome = "container";
        break;
      }
    }

    if (outcome === "not-container" && pendingDirectories.length > 0) {
      const found = await countRepositoryRoots(pendingDirectories, deadline);
      if (found === undefined) {
        outcome = "time-limit";
      } else {
        repoCount += found;
        if (repoCount >= 2) {
          outcome = "container";
        }
      }
    }
  } catch {
    outcome = "error";
  }

  const isContainer = outcome === "container";
  if (state) {
    state.multiRepoContainerCache = {
      cwd: normalizedCwd,
      rootMtimeMs: rootStat.mtimeMs,
      checkedAt: Date.now(),
      isContainer,
    };
  }
  await logLine(
    ctx,
    `multi-repo scan done ${elapsedMs(startedAt)}ms outcome=${outcome} checkedDirs=${checkedDirs} repoCount=${repoCount}`,
    state,
  ).catch(() => undefined);
  return isContainer;
}

function normalizePathForComparison(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrDescendantPath(parentPath: string, candidatePath: string): boolean {
  const relativePath = path.relative(
    normalizePathForComparison(parentPath),
    normalizePathForComparison(candidatePath),
  );
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

async function resolvePotentialRealpath(filePath: string): Promise<string> {
  const suffix: string[] = [];
  let current = path.resolve(filePath);
  for (;;) {
    const resolved = await realpath(current).catch(() => undefined);
    if (resolved) {
      return path.join(resolved, ...suffix.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(filePath);
    }
    suffix.push(path.basename(current));
    current = parent;
  }
}

async function isStorageDirInsideWorkspace(ctx: ExtensionContext, storageDir: string): Promise<boolean> {
  const workspaceRealpath = await resolvePotentialRealpath(ctx.cwd);
  const storageRealpath = await resolvePotentialRealpath(storageDir);
  return isSameOrDescendantPath(workspaceRealpath, storageRealpath);
}

async function readSettingsFile(settingsPath: string): Promise<Record<string, unknown>> {
  try {
    return parseJsonObject(await readFile(settingsPath, "utf8"));
  } catch {
    return {};
  }
}

async function loadWorkspaceHistorySettings(ctx: ExtensionContext): Promise<WorkspaceHistorySettings> {
  const globalSettingsPath = path.join(getAgentDir(), "settings.json");
  const projectSettingsPath = path.join(ctx.cwd, ".pi", "settings.json");
  // Pi 1.x skips project settings for folders the user did not trust; so do
  // we. Pi 0.x has no project trust and always reads them.
  const isProjectTrusted = (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted?.() ?? true;
  const merged = deepMerge(
    await readSettingsFile(globalSettingsPath),
    isProjectTrusted ? await readSettingsFile(projectSettingsPath) : {},
  );
  const raw = merged.workspaceHistory;
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  const storageDirValue = typeof config.storageDir === "string" && config.storageDir.trim().length > 0
    ? config.storageDir.trim()
    : path.join(getAgentDir(), "state", "workspace-history");

  const storageDir = path.resolve(expandHome(storageDirValue));

  return {
    enabled: normalizeEnabled(config.enabled),
    allowHomeDirectory: config.allowHomeDirectory === true,
    requireProjectMarker: config.requireProjectMarker !== false,
    storageDir,
    maxSessionsPerWorkspace: normalizePositiveInteger(config.maxSessionsPerWorkspace, DEFAULT_MAX_SESSIONS_PER_WORKSPACE),
    maxWorkspaces: normalizePositiveInteger(config.maxWorkspaces, DEFAULT_MAX_WORKSPACES),
    maxScanFiles: normalizePositiveInteger(config.maxScanFiles, DEFAULT_MAX_SCAN_FILES),
    maxScanDirs: normalizePositiveInteger(config.maxScanDirs, DEFAULT_MAX_SCAN_DIRS),
    maxScanMs: normalizeTimeoutMs(config.maxScanMs, DEFAULT_MAX_SCAN_MS),
    gitTimeoutMs: normalizeTimeoutMs(config.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS),
    showStatus: config.showStatus !== false,
    maxUntrackedFileSizeMB: typeof config.maxUntrackedFileSizeMB === "number" && Number.isFinite(config.maxUntrackedFileSizeMB) && config.maxUntrackedFileSizeMB >= 0
      ? config.maxUntrackedFileSizeMB
      : DEFAULT_MAX_UNTRACKED_FILE_SIZE_MB,
  };
}

async function evaluateWorkspaceHistoryAvailability(ctx: ExtensionContext, state?: RuntimeState): Promise<WorkspaceHistoryAvailability> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  let availability: WorkspaceHistoryAvailability;

  if (settings.enabled === false) {
    availability = { enabled: false, reason: "disabled by configuration", quiet: true };
  } else if (await isInsideJujutsuMetadata(ctx.cwd)) {
    availability = { enabled: false, reason: "current directory is inside Jujutsu metadata" };
  } else if (settings.enabled === true) {
    availability = { enabled: true };
  } else {
    const resolvedCwd = await realpath(ctx.cwd).catch(() => path.resolve(ctx.cwd));
    const normalizedCwd = path.normalize(resolvedCwd);
    const home = path.normalize(homedir());
    const root = path.normalize(path.parse(normalizedCwd).root);

    if (!settings.allowHomeDirectory && normalizedCwd === home) {
      availability = { enabled: false, reason: "current directory is the user home folder", quiet: true };
    } else if (normalizedCwd === root) {
      availability = { enabled: false, reason: "current directory is a filesystem root", quiet: true };
    } else if (settings.requireProjectMarker && !(await hasProjectMarker(resolvedCwd))) {
      availability = { enabled: false, reason: "no project marker found", quiet: true };
    } else if (settings.requireProjectMarker && !(await pathExists(path.join(resolvedCwd, ".git"))) && !(await pathExists(path.join(resolvedCwd, ".jj"))) && (await isMultiRepoContainer(ctx, resolvedCwd, state))) {
      availability = { enabled: false, reason: "workspace is a multi-repo container without a root repository" };
    } else {
      availability = { enabled: true };
    }
  }

  // Only report the storage location when history would otherwise run here, so a directory that is
  // skipped anyway (such as the home folder, which contains the default storageDir) gets its real reason.
  if (availability.enabled && await isStorageDirInsideWorkspace(ctx, settings.storageDir)) {
    availability = {
      enabled: false,
      reason: `workspaceHistory.storageDir must be outside the workspace (${settings.storageDir})`,
      unsafeStorageDir: true,
    };
  }

  return availability;
}

async function getWorkspaceHistorySettings(ctx: ExtensionContext, state?: RuntimeState): Promise<WorkspaceHistorySettings> {
  if (state?.cachedSettings) {
    return state.cachedSettings;
  }
  const settings = await loadWorkspaceHistorySettings(ctx);
  if (state) {
    state.cachedSettings = settings;
  }
  return settings;
}

async function buildWorkspaceStoragePaths(ctx: ExtensionContext, settings: WorkspaceHistorySettings): Promise<WorkspaceStoragePaths> {
  const resolvedRealpath = await realpath(ctx.cwd).catch(() => path.resolve(ctx.cwd));
  const normalizedRealpath = path.normalize(resolvedRealpath);
  const workspaceHash = createHash("sha256").update(normalizedRealpath).digest("hex").slice(0, 24);
  const workspaceRoot = path.join(settings.storageDir, "workspaces", workspaceHash);
  const sessionId = ctx.sessionManager.getSessionId();
  const sessionRoot = path.join(workspaceRoot, "sessions", sessionId);

  return {
    storageDir: settings.storageDir,
    workspaceHash,
    workspaceRoot,
    sessionsRoot: path.join(workspaceRoot, "sessions"),
    reusableGitDir: path.join(workspaceRoot, "repo.git"),
    sessionRoot,
    shadowGitDir: path.join(sessionRoot, "repo.git"),
    redoFile: path.join(sessionRoot, "redo.json"),
    recoveryFile: path.join(sessionRoot, "pending-recovery.json"),
    turnSnapshotsFile: path.join(sessionRoot, "turn-snapshots.json"),
    sessionLeaseFile: path.join(sessionRoot, ACTIVE_SESSION_LEASE_FILE),
    workspaceMetaFile: path.join(workspaceRoot, "meta.json"),
    sessionMetaFile: path.join(sessionRoot, "meta.json"),
    logFile: path.join(settings.storageDir, "logs", "timemachine.log"),
  };
}

async function getWorkspaceStoragePaths(ctx: ExtensionContext, state?: RuntimeState): Promise<WorkspaceStoragePaths> {
  if (state?.cachedPaths) {
    return state.cachedPaths;
  }
  const settings = await getWorkspaceHistorySettings(ctx, state);
  const paths = await buildWorkspaceStoragePaths(ctx, settings);
  if (state) {
    state.cachedPaths = paths;
  }
  return paths;
}

async function ensureStorageDirs(ctx: ExtensionContext, state?: RuntimeState): Promise<WorkspaceStoragePaths> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  if (await isStorageDirInsideWorkspace(ctx, paths.storageDir)) {
    throw new Error(`workspaceHistory.storageDir must be outside the workspace (${paths.storageDir})`);
  }
  await mkdir(path.dirname(paths.logFile), { recursive: true });
  await mkdir(paths.sessionRoot, { recursive: true });
  return paths;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeJsonFileAtomically(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryFile = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporaryFile, filePath);
  } finally {
    await unlink(temporaryFile).catch(() => undefined);
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

async function getGitTimeoutMs(ctx: ExtensionContext, state?: RuntimeState): Promise<number> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  return settings.gitTimeoutMs;
}

const PENDING_GIT_KEY = Symbol.for("pi-workspace-history.pending-git");
const sharedGitState = globalThis as typeof globalThis & { [PENDING_GIT_KEY]?: Map<string, Set<Promise<unknown>>> };
const pendingGitCommands = sharedGitState[PENDING_GIT_KEY] ??= new Map();

async function getGitWorkspaceKey(ctx: ExtensionContext): Promise<string> {
  const cwd = path.normalize(await realpath(ctx.cwd));
  return process.platform === "win32" ? cwd.toLowerCase() : cwd;
}

async function assertNoPendingGit(ctx: ExtensionContext): Promise<string> {
  const workspaceKey = await getGitWorkspaceKey(ctx);
  if (pendingGitCommands.has(workspaceKey)) {
    throw new Error("A previously timed-out Git command is still running for this workspace. New Git operations are blocked until it finishes; do not remove index.lock.");
  }
  return workspaceKey;
}

async function runGitCommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  args: string[],
  state?: RuntimeState,
): Promise<Awaited<ReturnType<ExtensionAPI["exec"]>>> {
  const timeout = await getGitTimeoutMs(ctx, state);
  // Keep ownership across extension reloads. Do not terminate only the wrapper
  // process on Windows: Git's descendants can still hold and write the index.
  const workspaceKey = await assertNoPendingGit(ctx);
  const operation = pi.exec("git", args, { cwd: ctx.cwd });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const operations = pendingGitCommands.get(workspaceKey) ?? new Set<Promise<unknown>>();
      operations.add(operation);
      pendingGitCommands.set(workspaceKey, operations);
      void operation.finally(() => {
        operations.delete(operation);
        if (operations.size === 0 && pendingGitCommands.get(workspaceKey) === operations) pendingGitCommands.delete(workspaceKey);
      }).catch(() => undefined);
      reject(new Error(`git ${summarizeGitArgs(args)} timed out after ${timeout}ms. Git is still being tracked; new operations are blocked until it exits. Do not remove index.lock. For large workspaces, increase workspaceHistory.gitTimeoutMs.`));
    }, timeout);
  });
  try {
    return await Promise.race([operation, expired]);
  } catch (error) {
    if (args.includes("checkout-index") || args.includes("clean")) {
      // A restore must finish touching files before its rollback can begin.
      await operation.catch(() => undefined);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getScanBudget(ctx: ExtensionContext, state?: RuntimeState): Promise<{ maxFiles: number; maxDirs: number; maxMs: number }> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  return {
    maxFiles: settings.maxScanFiles,
    maxDirs: settings.maxScanDirs,
    maxMs: settings.maxScanMs,
  };
}

async function touchWorkspaceAndSessionMeta(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  const now = new Date().toISOString();
  const resolvedRealpath = await realpath(ctx.cwd).catch(() => path.resolve(ctx.cwd));

  const workspaceMeta = (await readJsonFile<WorkspaceMeta>(paths.workspaceMetaFile)) ?? {
    version: 1 as const,
    workspaceHash: paths.workspaceHash,
    cwd: ctx.cwd,
    realpath: resolvedRealpath,
    createdAt: now,
    lastUsedAt: now,
  };
  workspaceMeta.cwd = ctx.cwd;
  workspaceMeta.realpath = resolvedRealpath;
  workspaceMeta.lastUsedAt = now;
  await writeJsonFile(paths.workspaceMetaFile, workspaceMeta);

  const sessionMeta = (await readJsonFile<SessionMeta>(paths.sessionMetaFile)) ?? {
    version: 1 as const,
    sessionId: ctx.sessionManager.getSessionId(),
    createdAt: now,
    lastUsedAt: now,
  };
  sessionMeta.lastUsedAt = now;
  await writeJsonFile(paths.sessionMetaFile, sessionMeta);
}

async function listSubdirectories(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function isBareShadowGitDir(pi: ExtensionAPI, ctx: ExtensionContext, gitDir: string, state?: RuntimeState): Promise<boolean> {
  const result = await runGitCommand(pi, ctx, ["--git-dir", gitDir, "rev-parse", "--is-bare-repository"], state);
  return result.code === 0 && result.stdout.trim() === "true";
}

async function isReusableShadowGitDir(pi: ExtensionAPI, ctx: ExtensionContext, gitDir: string, state?: RuntimeState): Promise<boolean> {
  if (!await isBareShadowGitDir(pi, ctx, gitDir, state)) {
    return false;
  }
  const result = await runGitCommand(pi, ctx, ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], state);
  return result.code === 0;
}

function clearShadowRepoRuntimeCaches(state?: RuntimeState): void {
  if (!state) {
    return;
  }
  state.validatedShadowGitDir = undefined;
  state.lastKnownShadowHead = undefined;
  state.initialSnapshotCommit = undefined;
  state.warmedBaselineCommit = undefined;
  state.cachedExcludeSource = undefined;
  state.lastIndexPruneIgnoreSource = undefined;
  state.lastExcludedWorkspacePaths = undefined;
  state.warnedMissingSnapshotCommits = undefined;
}

async function quarantineInvalidShadowGitDir(ctx: ExtensionContext, gitDir: string, state?: RuntimeState): Promise<string> {
  const quarantineDir = `${gitDir}.invalid-${Date.now()}-${randomUUID()}`;
  try {
    await rename(gitDir, quarantineDir);
  } catch (error) {
    throw new Error(`Unable to preserve invalid shadow repository at ${gitDir}: ${String(error)}`, { cause: error });
  }
  await logLine(ctx, `quarantine invalid repo from=${gitDir} to=${quarantineDir}`, state);
  return quarantineDir;
}

function isSameFilesystemPath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

// Session repos cloned with `--shared` borrow objects from the workspace repo
// through `objects/info/alternates`. Point them at the quarantined copy so
// moving the workspace repo aside does not break their history.
async function relinkSharedShadowRepos(
  ctx: ExtensionContext,
  sessionsRoot: string,
  fromGitDir: string,
  toGitDir: string,
  state?: RuntimeState,
): Promise<void> {
  const fromObjectsDir = path.join(fromGitDir, "objects");
  const toObjectsDir = path.join(toGitDir, "objects").split(path.sep).join("/");
  for (const sessionId of await listSubdirectories(sessionsRoot)) {
    const objectsDir = path.join(sessionsRoot, sessionId, "repo.git", "objects");
    const alternatesFile = path.join(objectsDir, "info", "alternates");
    try {
      let content: string;
      try {
        content = await readFile(alternatesFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
      let changed = false;
      const lines = content.split(/\r?\n/).map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || !isSameFilesystemPath(path.resolve(objectsDir, trimmed), fromObjectsDir)) {
          return line;
        }
        changed = true;
        return toObjectsDir;
      });
      if (!changed) {
        continue;
      }
      const temporaryFile = `${alternatesFile}.${process.pid}-${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryFile, lines.join("\n"), "utf8");
        await rename(temporaryFile, alternatesFile);
      } finally {
        await unlink(temporaryFile).catch(() => undefined);
      }
      await logLine(ctx, `relink shared repo alternates=${alternatesFile} to=${toObjectsDir}`, state);
    } catch (error) {
      await logLine(ctx, `relink shared repo failed alternates=${alternatesFile} error=${String(error)}`, state, true);
    }
  }
}

async function quarantineInvalidReusableShadowGitDir(ctx: ExtensionContext, paths: WorkspaceStoragePaths, state?: RuntimeState): Promise<void> {
  const quarantineDir = await quarantineInvalidShadowGitDir(ctx, paths.reusableGitDir, state);
  await relinkSharedShadowRepos(ctx, paths.sessionsRoot, paths.reusableGitDir, quarantineDir, state);
}

function notifyInvalidShadowRepoRecovery(ctx: ExtensionContext, state: RuntimeState | undefined, recoveredInCurrentCall: boolean): void {
  if (!recoveredInCurrentCall && !state?.invalidShadowRepoRecoveryPending) {
    return;
  }
  if (!state?.invalidShadowRepoNoticeShown) {
    ctx.ui.notify(
      "Workspace history found a missing or invalid snapshot repository and rebuilt it. Older snapshots from this session may be unavailable.",
      "warning",
    );
  }
  if (state) {
    state.invalidShadowRepoNoticeShown = true;
    state.invalidShadowRepoRecoveryPending = false;
  }
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidMetaTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function isValidSessionMeta(value: unknown, sessionId: string): value is SessionMeta {
  return isJsonRecord(value)
    && value.version === 1
    && value.sessionId === sessionId
    && isValidMetaTimestamp(value.createdAt)
    && isValidMetaTimestamp(value.lastUsedAt);
}

function isValidSessionLease(value: unknown, sessionId: string): value is SessionLease {
  return isJsonRecord(value)
    && value.version === 1
    && value.sessionId === sessionId
    && typeof value.ownerId === "string"
    && value.ownerId.length > 0
    && typeof value.processId === "number"
    && Number.isInteger(value.processId)
    && value.processId > 0
    && isValidMetaTimestamp(value.createdAt);
}

function isProcessRunning(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireSessionLease(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  const ownerId = randomUUID();
  await writeJsonFileAtomically(paths.sessionLeaseFile, {
    version: 1,
    sessionId: ctx.sessionManager.getSessionId(),
    ownerId,
    processId: process.pid,
    createdAt: new Date().toISOString(),
  } satisfies SessionLease);
  if (state) {
    state.sessionLeaseOwnerId = ownerId;
  }
}

async function releaseSessionLease(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const ownerId = state?.sessionLeaseOwnerId;
  if (!ownerId) {
    return;
  }
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const lease = await readJsonFile<unknown>(paths.sessionLeaseFile);
  if (isValidSessionLease(lease, ctx.sessionManager.getSessionId()) && lease.ownerId === ownerId) {
    await unlink(paths.sessionLeaseFile).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    });
  }
  state.sessionLeaseOwnerId = undefined;
}

async function hasActiveSessionLease(sessionRoot: string, sessionId: string): Promise<boolean> {
  const lease = await readJsonFile<unknown>(path.join(sessionRoot, ACTIVE_SESSION_LEASE_FILE));
  return isValidSessionLease(lease, sessionId) && isProcessRunning(lease.processId);
}

async function hasActiveWorkspaceSession(workspaceRoot: string): Promise<boolean> {
  const sessionsRoot = path.join(workspaceRoot, "sessions");
  const sessionIds = await listSubdirectories(sessionsRoot);
  const activeLeases = await Promise.all(sessionIds.map((sessionId) => {
    return hasActiveSessionLease(path.join(sessionsRoot, sessionId), sessionId);
  }));
  return activeLeases.some(Boolean);
}

function isValidWorkspaceMeta(value: unknown, workspaceHash: string): value is WorkspaceMeta {
  return isJsonRecord(value)
    && value.version === 1
    && value.workspaceHash === workspaceHash
    && typeof value.cwd === "string"
    && value.cwd.length > 0
    && typeof value.realpath === "string"
    && value.realpath.length > 0
    && isValidMetaTimestamp(value.createdAt)
    && isValidMetaTimestamp(value.lastUsedAt);
}

interface ReusableShadowGitDir {
  gitDir: string;
  shared: boolean;
}

// Yields reusable repos best first. Validation is lightweight, so a candidate
// can still fail to clone; callers move on to the next one.
async function* iterateReusableShadowGitDirs(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): AsyncGenerator<ReusableShadowGitDir> {
  const paths = await ensureStorageDirs(ctx, state);
  const currentSessionId = ctx.sessionManager.getSessionId();
  if (await exists(paths.reusableGitDir) && !await exists(path.join(paths.reusableGitDir, "index.lock"))) {
    if (await isReusableShadowGitDir(pi, ctx, paths.reusableGitDir, state)) {
      await logLine(ctx, `reuse workspace repo candidate gitDir=${paths.reusableGitDir}`, state);
      yield { gitDir: paths.reusableGitDir, shared: true };
    } else {
      await quarantineInvalidReusableShadowGitDir(ctx, paths, state);
    }
  }

  const sessionIds = await listSubdirectories(paths.sessionsRoot);
  const candidates = await Promise.all(sessionIds
    .filter((sessionId) => sessionId !== currentSessionId)
    .map(async (sessionId) => {
      const sessionRoot = path.join(paths.sessionsRoot, sessionId);
      const gitDir = path.join(sessionRoot, "repo.git");
      const meta = await readJsonFile<SessionMeta>(path.join(sessionRoot, "meta.json"));
      return {
        gitDir,
        lastUsedAt: meta?.lastUsedAt ?? meta?.createdAt ?? "",
      };
    }));

  for (const candidate of candidates.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))) {
    if (!await exists(candidate.gitDir) || await exists(path.join(candidate.gitDir, "index.lock"))) {
      continue;
    }
    if (!await isReusableShadowGitDir(pi, ctx, candidate.gitDir, state)) {
      await logLine(ctx, `skip invalid session repo candidate gitDir=${candidate.gitDir}`, state);
      continue;
    }
    await logLine(ctx, `reuse session repo candidate gitDir=${candidate.gitDir}`, state);
    yield { gitDir: candidate.gitDir, shared: false };
  }

  await logLine(ctx, `reuse repo unavailable workspaceGitDir=${paths.reusableGitDir} sessionCandidates=${candidates.length}`, state);
}

async function updateReusableShadowRepo(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  if (!await exists(paths.shadowGitDir) || await exists(path.join(paths.shadowGitDir, "index.lock"))) {
    return;
  }

  if (await exists(paths.reusableGitDir) && !await isReusableShadowGitDir(pi, ctx, paths.reusableGitDir, state)) {
    await quarantineInvalidReusableShadowGitDir(ctx, paths, state);
  }

  if (!await exists(paths.reusableGitDir)) {
    await execGit(pi, ctx, ["clone", "--template=", "--bare", "--single-branch", "--no-tags", "--no-local", paths.shadowGitDir, paths.reusableGitDir]);
    await logLine(ctx, `update reusable repo cloned from=${paths.shadowGitDir} to=${paths.reusableGitDir}`, state);
    return;
  }

  const reusableHeadRef = await execGit(pi, ctx, ["--git-dir", paths.reusableGitDir, "symbolic-ref", "HEAD"]);
  // Session repos borrow objects from this repo, including ones the forced
  // update makes unreachable here, so the automatic gc after fetch must not prune.
  await execGit(pi, ctx, ["-c", "gc.pruneExpire=never", "--git-dir", paths.reusableGitDir, "fetch", "--no-tags", paths.shadowGitDir, `+HEAD:${reusableHeadRef}`]);
  await logLine(ctx, `update reusable repo fetched from=${paths.shadowGitDir} to=${paths.reusableGitDir}`, state);
}

function scheduleReusableShadowRepoUpdate(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): void {
  if (!state || state.reusableRepoUpdatePromise) {
    return;
  }
  state.reusableRepoUpdatePromise = Promise.resolve().then(async () => {
    await updateReusableShadowRepo(pi, ctx, state);
  }).catch((error) => {
    void logLine(ctx, `update reusable repo failed error=${String(error)}`, state).catch(() => undefined);
    if (!state.reusableRepoFailureNoticeShown) {
      try {
        ctx.ui.notify(
          `Workspace history could not refresh its reusable snapshot repository: ${String(error)} Session snapshots remain available.`,
          "warning",
        );
      } catch {
        // The originating extension context may have been replaced before this background update settled.
      }
      state.reusableRepoFailureNoticeShown = true;
    }
  }).finally(() => {
    state.reusableRepoUpdatePromise = undefined;
  });
}

async function cleanupWorkspaceHistory(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const settings = await getWorkspaceHistorySettings(ctx, state);
  const paths = await ensureStorageDirs(ctx, state);
  const currentSessionId = ctx.sessionManager.getSessionId();

  const sessionIds = await listSubdirectories(paths.sessionsRoot);
  const sessionRecords = (await Promise.all(sessionIds.map(async (sessionId) => {
    const sessionRoot = path.join(paths.sessionsRoot, sessionId);
    const meta = await readJsonFile<unknown>(path.join(sessionRoot, "meta.json"));
    return isValidSessionMeta(meta, sessionId)
      ? {
        sessionId,
        sessionRoot,
        lastUsedAt: meta.lastUsedAt,
        active: sessionId === currentSessionId || await hasActiveSessionLease(sessionRoot, sessionId),
      }
      : undefined;
  }))).filter((record): record is NonNullable<typeof record> => record !== undefined);

  const activeSessionCount = sessionRecords.filter((record) => record.active).length;
  const removableSessions = sessionRecords
    .filter((record) => !record.active)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));

  const inactiveSessionCapacity = Math.max(0, settings.maxSessionsPerWorkspace - activeSessionCount);
  for (const record of removableSessions.slice(inactiveSessionCapacity)) {
    try {
      if (await hasActiveSessionLease(record.sessionRoot, record.sessionId)) {
        await logLine(ctx, `cleanup session skipped after lease recheck sessionId=${record.sessionId}`, state);
        continue;
      }
      await fsRm(record.sessionRoot, { recursive: true, force: true });
    } catch (error) {
      await logLine(
        ctx,
        `cleanup session failed sessionId=${record.sessionId} path=${record.sessionRoot} error=${String(error)}`,
        state,
        true,
      ).catch(() => undefined);
    }
  }

  const workspacesRoot = path.join(paths.storageDir, "workspaces");
  const workspaceIds = await listSubdirectories(workspacesRoot);
  const workspaceRecords = (await Promise.all(workspaceIds.map(async (workspaceId) => {
    const workspaceRoot = path.join(workspacesRoot, workspaceId);
    const meta = await readJsonFile<unknown>(path.join(workspaceRoot, "meta.json"));
    return isValidWorkspaceMeta(meta, workspaceId)
      ? {
        workspaceId,
        workspaceRoot,
        lastUsedAt: meta.lastUsedAt,
        active: workspaceId === paths.workspaceHash || await hasActiveWorkspaceSession(workspaceRoot),
      }
      : undefined;
  }))).filter((record): record is NonNullable<typeof record> => record !== undefined);

  const activeWorkspaceCount = workspaceRecords.filter((record) => record.active).length;
  const removableWorkspaces = workspaceRecords
    .filter((record) => !record.active)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));

  const inactiveWorkspaceCapacity = Math.max(0, settings.maxWorkspaces - activeWorkspaceCount);
  for (const record of removableWorkspaces.slice(inactiveWorkspaceCapacity)) {
    try {
      if (await hasActiveWorkspaceSession(record.workspaceRoot)) {
        await logLine(ctx, `cleanup workspace skipped after lease recheck workspaceId=${record.workspaceId}`, state);
        continue;
      }
      await fsRm(record.workspaceRoot, { recursive: true, force: true });
    } catch (error) {
      await logLine(
        ctx,
        `cleanup workspace failed workspaceId=${record.workspaceId} path=${record.workspaceRoot} error=${String(error)}`,
        state,
        true,
      ).catch(() => undefined);
    }
  }
}

function normalizeSnapshotPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isWindowsReservedSnapshotPath(relativePath: string): boolean {
  const normalized = normalizeSnapshotPath(relativePath);
  return normalized
    .split("/")
    .some((segment) => {
      const trimmed = segment.trim().replace(/[. ]+$/g, "");
      const base = trimmed.split(".", 1)[0]?.toLowerCase() ?? "";
      return WINDOWS_RESERVED_BASENAMES.has(base);
    });
}

function getWindowsReservedIgnorePatterns(): string[] {
  const patterns: string[] = [];
  for (const base of WINDOWS_RESERVED_BASENAMES) {
    patterns.push(base, `${base}.*`);
  }
  return patterns;
}

async function getSnapshotIgnoreMatcher(ctx: ExtensionContext, state?: RuntimeState): Promise<Ignore> {
  const gitignorePath = path.join(ctx.cwd, ".gitignore");
  const gitignoreSource = await readFile(gitignorePath, "utf8").catch(() => "");

  if (state?.cachedSnapshotIgnoreMatcher && state.cachedGitignoreSource === gitignoreSource) {
    return state.cachedSnapshotIgnoreMatcher;
  }

  const matcher = ignore();
  if (gitignoreSource.trim().length > 0) {
    matcher.add(gitignoreSource);
  }

  if (state) {
    state.cachedGitignoreSource = gitignoreSource;
    state.cachedSnapshotIgnoreMatcher = matcher;
  }

  return matcher;
}

function getHardExcludeMatcher(state?: RuntimeState): Ignore {
  if (state?.cachedHardExcludeMatcher) {
    return state.cachedHardExcludeMatcher;
  }
  const matcher = ignore().add(DEFAULT_EXCLUDES);
  if (state) {
    state.cachedHardExcludeMatcher = matcher;
  }
  return matcher;
}

// Reads the ignore rules once, so callers can test many paths without rereading .gitignore.
async function createSnapshotPathExcluder(
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<(relativePath: string) => boolean> {
  const matcher = await getSnapshotIgnoreMatcher(ctx, state);
  const hardMatcher = getHardExcludeMatcher(state);
  return (relativePath) => {
    const normalizedPath = normalizeSnapshotPath(relativePath);
    return isWindowsReservedSnapshotPath(normalizedPath) || hardMatcher.ignores(normalizedPath)
      || state?.oversizedPaths?.has(normalizedPath) === true || matcher.ignores(normalizedPath);
  };
}

async function filterSnapshotPaths(
  ctx: ExtensionContext,
  relativePaths: string[],
  state?: RuntimeState,
): Promise<string[]> {
  const matcher = await getSnapshotIgnoreMatcher(ctx, state);
  const hardMatcher = getHardExcludeMatcher(state);
  const included = relativePaths.filter(relativePath => {
    const normalized = normalizeSnapshotPath(relativePath);
    return !isWindowsReservedSnapshotPath(normalized)
      && !hardMatcher.ignores(normalized) && !matcher.ignores(normalized)
      && !state?.oversizedPaths?.has(normalized);
  });
  const repositories = await findNestedRepositoryBoundaries(ctx, included, state);
  return included.filter(relativePath => {
    const normalized = normalizeSnapshotPath(relativePath).replace(/\/$/, "");
    return !repositories.some(repo => normalized === repo || normalized.startsWith(repo + "/"));
  });
}

async function findNestedRepositoryBoundaries(
  ctx: ExtensionContext,
  candidates: string[],
  state?: RuntimeState,
): Promise<string[]> {
  // Ancestor directories and Git's untracked directory entries ("dir/") are
  // probed directly. Other entries are usually files, so read each parent
  // directory once and probe only entries that turn out to be directories;
  // probing every file is slow on network and WSL-mounted filesystems.
  const directories = new Set<string>();
  const leaves = new Set<string>();
  for (const candidate of candidates) {
    const normalized = normalizeSnapshotPath(candidate);
    let relative = normalized.replace(/\/$/, "");
    if (!relative || relative === ".") continue;
    (normalized.endsWith("/") ? directories : leaves).add(relative);
    for (let parent = path.posix.dirname(relative); parent !== "." && parent !== relative; parent = path.posix.dirname(parent)) {
      directories.add(parent);
      relative = parent;
    }
  }
  const leavesByParent = new Map<string, string[]>();
  for (const leaf of leaves) {
    if (directories.has(leaf)) continue;
    const parent = path.posix.dirname(leaf);
    const siblings = leavesByParent.get(parent);
    if (siblings) siblings.push(leaf);
    else leavesByParent.set(parent, [leaf]);
  }
  const probes = new Set(directories);
  const parents = [...leavesByParent.keys()];
  for (let offset = 0; offset < parents.length; offset += 32) {
    await Promise.all(parents.slice(offset, offset + 32).map(async parent => {
      const children = leavesByParent.get(parent) ?? [];
      let entries: Map<string, Dirent>;
      try {
        const dirents = await readdir(parent === "." ? ctx.cwd : path.join(ctx.cwd, parent), { withFileTypes: true });
        entries = new Map(dirents.map(entry => [entry.name, entry]));
      } catch {
        for (const child of children) probes.add(child);
        return;
      }
      for (const child of children) {
        const entry = entries.get(path.posix.basename(child));
        if (!entry || entry.isDirectory() || entry.isSymbolicLink()) probes.add(child);
      }
    }));
  }
  const repositories: string[] = [];
  const paths = [...probes];
  for (let offset = 0; offset < paths.length; offset += 32) {
    await Promise.all(paths.slice(offset, offset + 32).map(async relative => {
      try {
        await access(path.join(ctx.cwd, relative, ".git"));
        repositories.push(relative);
      } catch (error) {
        // Windows app execution aliases and unreadable entries report EACCES/EPERM;
        // Git cannot treat them as repositories either.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") throw error;
      }
    }));
  }
  const roots = repositories.filter(repo => !repositories.some(parent => repo !== parent && repo.startsWith(parent + "/"))).sort();
  for (const repo of roots) {
    if (!state?.warnedNestedRepositories?.has(repo)) {
      ctx.ui.notify(`Nested Git repository "${repo}" is not included in workspace snapshots or undo/redo. Open that repository directly to manage its file history.`, "warning");
      if (state) (state.warnedNestedRepositories ??= new Set()).add(repo);
    }
  }
  return roots;
}

async function findNestedRepositories(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<string[]> {
  // Git handles nested .gitignore files and reports untracked repositories as
  // directory entries. Inspect only these paths and tracked paths' ancestors.
  // `-t` tags untracked entries with "?", which also feeds the large-file check.
  const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "ls-files", "-t", "--cached", "--others", "--exclude-standard", "-z", "--", "."), state);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || "git ls-files failed");
  const records = parseNullSeparatedPaths(result.stdout);
  await markOversizedUntrackedPaths(ctx, records.filter(record => record.startsWith("? ")).map(record => record.slice(2)), state);
  return findNestedRepositoryBoundaries(ctx, records.map(record => record.slice(2)), state);
}

class ScanBudgetExceededError extends Error {}

async function listExcludedWorkspacePaths(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<string[]> {
  const nestedRepositories = new Set(await findNestedRepositories(pi, ctx, state));
  try {
    return await walkExcludedWorkspacePaths(ctx, nestedRepositories, state);
  } catch (error) {
    if (!(error instanceof ScanBudgetExceededError)) {
      throw error;
    }
    // Large workspaces: ask Git instead of walking every file in Node.
    await logLine(ctx, `excluded path walk stopped (${error.message}); listing with git`, state);
    return listExcludedWorkspacePathsWithGit(pi, ctx, nestedRepositories, state);
  }
}

// The same paths as the walk: what Git's ignore rules skip, plus untracked
// files that only this extension excludes (hard excludes cannot be negated
// by a .gitignore, and oversized files), plus nested repositories.
async function listExcludedWorkspacePathsWithGit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  nestedRepositories: Set<string>,
  state?: RuntimeState,
): Promise<string[]> {
  const ignoredResult = await runGitCommand(
    pi,
    ctx,
    await gitArgs(ctx, state, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--", "."),
    state,
  );
  if (ignoredResult.code !== 0) throw new Error(ignoredResult.stderr || ignoredResult.stdout || "git ls-files failed");
  const untrackedResult = await runGitCommand(
    pi,
    ctx,
    await gitArgs(ctx, state, "ls-files", "-z", "--others", "--exclude-standard", "--", "."),
    state,
  );
  if (untrackedResult.code !== 0) throw new Error(untrackedResult.stderr || untrackedResult.stdout || "git ls-files failed");

  const ignored = parseNullSeparatedPaths(ignoredResult.stdout).map((entry) => entry.replace(/\/$/, ""));
  const untracked = parseNullSeparatedPaths(untrackedResult.stdout);
  const included = new Set(await filterSnapshotPaths(ctx, untracked, state));
  const excludedUntracked = untracked.filter((entry) => !included.has(entry));
  return [...new Set([...nestedRepositories, ...ignored, ...excludedUntracked])];
}

async function walkExcludedWorkspacePaths(
  ctx: ExtensionContext,
  nestedRepositories: Set<string>,
  state?: RuntimeState,
): Promise<string[]> {
  const budget = await getScanBudget(ctx, state);
  const isExcluded = await createSnapshotPathExcluder(ctx, state);
  const startedAt = Date.now();
  let scannedFiles = 0;
  let scannedDirs = 0;
  const excludedPaths: string[] = [];

  function checkBudget(relativePath: string): void {
    if (Date.now() - startedAt > budget.maxMs) {
      throw new ScanBudgetExceededError(`workspace scan exceeded ${budget.maxMs}ms while scanning ${relativePath || "."}`);
    }
    if (scannedFiles > budget.maxFiles) {
      throw new ScanBudgetExceededError(`workspace scan exceeded ${budget.maxFiles} files`);
    }
    if (scannedDirs > budget.maxDirs) {
      throw new ScanBudgetExceededError(`workspace scan exceeded ${budget.maxDirs} directories`);
    }
  }

  async function walk(relativeDir = ""): Promise<void> {
    scannedDirs += 1;
    checkBudget(relativeDir);
    const absoluteDir = relativeDir.length > 0 ? path.join(ctx.cwd, relativeDir) : ctx.cwd;
    const entries = await readdir(absoluteDir, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      const relativePath = relativeDir.length > 0 ? path.join(relativeDir, entry.name) : entry.name;
      if (!entry.isDirectory()) {
        scannedFiles += 1;
      }
      checkBudget(relativePath);
      if (nestedRepositories.has(normalizeSnapshotPath(relativePath)) || isExcluded(relativePath)) {
        excludedPaths.push(relativePath);
        continue;
      }

      if (entry.isDirectory()) {
        await walk(relativePath);
      }
    }
  }

  await walk();
  return excludedPaths;
}

function parseNullSeparatedPaths(raw: string): string[] {
  return raw
    .split("\0")
    .filter((line) => line.length > 0);
}

async function logLine(
  ctx: ExtensionContext,
  line: string,
  state?: RuntimeState,
  required = false,
): Promise<void> {
  if (!required && !isWorkspaceHistoryLoggingEnabled()) {
    return;
  }

  const settings = await getWorkspaceHistorySettings(ctx, state);
  if (await isStorageDirInsideWorkspace(ctx, settings.storageDir)) {
    return;
  }

  const paths = await ensureStorageDirs(ctx, state);
  await appendFile(paths.logFile, `[${new Date().toISOString()}] ${line}\n`, "utf8");
}

function elapsedMs(startedAt: number): number {
  return Date.now() - startedAt;
}

function isWorkspaceHistoryLoggingEnabled(): boolean {
  const value = process.env[WORKSPACE_HISTORY_LOG_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function summarizeGitArgs(args: string[]): string {
  const gitDirIndex = args.indexOf("--git-dir");
  const workTreeIndex = args.indexOf("--work-tree");
  if (gitDirIndex >= 0 && workTreeIndex >= 0) {
    return [
      ...args.slice(0, gitDirIndex),
      "--git-dir",
      "<shadowGitDir>",
      "--work-tree",
      "<workspace>",
      ...args.slice(workTreeIndex + 2),
    ].join(" ");
  }
  return args.join(" ");
}

async function syncShadowRepoExclude(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  const gitignoreSource = await readFile(path.join(ctx.cwd, ".gitignore"), "utf8").catch(() => "");
  const excludePath = path.join(paths.shadowGitDir, "info", "exclude");
  const excludeSource = [
    gitignoreSource.trim().length > 0 ? gitignoreSource.trimEnd() : "",
    ...DEFAULT_EXCLUDES.map(normalizeSnapshotPath),
    ...getWindowsReservedIgnorePatterns(),
    ...[...(state?.oversizedPaths ?? [])].sort().map(toLiteralIgnorePattern),
  ]
    .filter((part) => part.length > 0)
    .join("\n");

  if (state?.cachedExcludeSource === excludeSource) {
    return;
  }

  await mkdir(path.dirname(excludePath), { recursive: true });
  await writeFile(excludePath, `${excludeSource}\n`, "utf8");
  if (state) {
    state.cachedExcludeSource = excludeSource;
  }
}

// Matches exactly one workspace-relative path in a gitignore-style file.
function toLiteralIgnorePattern(relativePath: string): string {
  return "/" + normalizeSnapshotPath(relativePath).replace(/[\\*?[\]!#]/g, character => `\\${character}`).replace(/ $/, "\\ ");
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

// New files above the size limit are kept out of snapshots like ignored
// paths, so undo/redo neither stores nor deletes them. Already managed files
// are never affected.
async function markOversizedUntrackedPaths(
  ctx: ExtensionContext,
  untrackedPaths: string[],
  state?: RuntimeState,
): Promise<void> {
  const limitMB = (await getWorkspaceHistorySettings(ctx, state)).maxUntrackedFileSizeMB;
  if (limitMB <= 0 || untrackedPaths.length === 0) {
    return;
  }
  const limitBytes = limitMB * 1024 * 1024;
  const found: Array<{ path: string; size: number }> = [];
  const candidates = untrackedPaths
    .map(relativePath => normalizeSnapshotPath(relativePath))
    .filter(relativePath => !relativePath.endsWith("/") && !state?.oversizedPaths?.has(relativePath));
  for (let offset = 0; offset < candidates.length; offset += 32) {
    await Promise.all(candidates.slice(offset, offset + 32).map(async relativePath => {
      const info = await lstat(path.join(ctx.cwd, relativePath)).catch(() => undefined);
      if (info?.isFile() && info.size > limitBytes) {
        found.push({ path: relativePath, size: info.size });
      }
    }));
  }
  if (found.length === 0) {
    return;
  }
  if (state) {
    state.oversizedPaths ??= new Set();
  }
  for (const item of found.sort((left, right) => left.path.localeCompare(right.path))) {
    state?.oversizedPaths?.add(item.path);
    ctx.ui.notify(
      `Large file "${item.path}" (${formatMegabytes(item.size)}) is not included in workspace snapshots or undo/redo. New files above ${limitMB} MB are skipped; change workspaceHistory.maxUntrackedFileSizeMB to adjust.`,
      "warning",
    );
  }
  await logLine(ctx, `oversized untracked paths ${found.map(item => `${item.path}=${item.size}`).join(" ")}`, state);
  await syncShadowRepoExclude(ctx, state);
}

function parsePorcelainUntrackedPaths(raw: string): string[] {
  const records = raw.split("\0").filter((record) => record.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string;
    if (record.startsWith("?? ")) {
      paths.push(record.slice(3));
    } else if (record[0] === "R" || record[0] === "C") {
      index += 1;
    }
  }
  return paths;
}

function parsePorcelainStatusPaths(raw: string): string[] {
  const records = raw.split("\0").filter((record) => record.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string;
    const status = record.slice(0, 2);
    paths.push(record.slice(3));
    if (status[0] === "R" || status[0] === "C") {
      const sourcePath = records[index + 1];
      if (sourcePath) {
        paths.push(sourcePath);
        index += 1;
      }
    }
  }
  return paths;
}

function getGitRestoreFileOperationFailureDetail(value: unknown): string | undefined {
  return String(value).match(
    /(?:(?:error|warning|fatal):\s*)?(?:unable to unlink(?: old)?|failed to remove|could not reset index file)[^\r\n;]*/i,
  )?.[0]?.trim();
}

async function execGit(pi: ExtensionAPI, ctx: ExtensionContext, args: string[]): Promise<string> {
  await assertNoPendingGit(ctx);
  const state = undefined;
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const usesShadowGitDir = args.includes("--git-dir") && args.includes(paths.shadowGitDir);
  const startedAt = Date.now();
  const runGit = () => runGitCommand(pi, ctx, args, state);
  if (usesShadowGitDir) {
    await logLine(ctx, `git start ${summarizeGitArgs(args)}`, state);
    if (!await waitForShadowRepoIndexLock(ctx, state)) {
      throw new Error(`Shadow Git index.lock is still present at ${path.join(paths.shadowGitDir, "index.lock")}. It was not removed because its owner may still be running. Wait for Git to finish; only remove the lock after verifying that no process is using this repository.`);
    }
  }
  const result = await runGit();
  const successfulRestoreFailure = result.code === 0
    ? getGitRestoreFileOperationFailureDetail(result.stderr)
    : undefined;
  if (result.code !== 0 || successfulRestoreFailure) {
    const output = result.stderr || result.stdout;
    if (result.code !== 0 && usesShadowGitDir && output.includes("index.lock") && await waitForShadowRepoIndexLock(ctx, state)) {
      const retry = await runGit();
      const retryRestoreFailure = retry.code === 0
        ? getGitRestoreFileOperationFailureDetail(retry.stderr)
        : undefined;
      if (retry.code === 0 && !retryRestoreFailure) {
        await logLine(ctx, `git ok retry ${elapsedMs(startedAt)}ms ${summarizeGitArgs(args)}`, state).catch(() => undefined);
        return retry.stdout.trim();
      }
      throw new Error(`git ${args.join(" ")} failed after waiting for index.lock: ${retry.stderr || retry.stdout}`);
    }
    const failureReason = successfulRestoreFailure ? "reported an incomplete workspace update" : "failed";
    throw new Error(`git ${args.join(" ")} ${failureReason}: ${output}`);
  }
  if (usesShadowGitDir) {
    await logLine(ctx, `git ok ${elapsedMs(startedAt)}ms ${summarizeGitArgs(args)}`, state).catch(() => undefined);
  }
  return result.stdout.trim();
}

function gitArgsForShadowGitDir(ctx: ExtensionContext, gitDir: string, ...args: string[]): string[] {
  return [
    "-c",
    "i18n.logOutputEncoding=utf-8",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.filemode=false",
    "-c",
    "core.quotepath=false",
    "--git-dir",
    gitDir,
    "--work-tree",
    ctx.cwd,
    ...args,
  ];
}

async function gitArgs(ctx: ExtensionContext, state: RuntimeState | undefined, ...args: string[]): Promise<string[]> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  return gitArgsForShadowGitDir(ctx, paths.shadowGitDir, ...args);
}

async function gitCommitArgs(ctx: ExtensionContext, state: RuntimeState | undefined, ...args: string[]): Promise<string[]> {
  return [
    "-c",
    "user.name=workspace-history",
    "-c",
    "user.email=workspace-history@local",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    ...(await gitArgs(ctx, state, ...args)),
  ];
}

async function runSerializedSnapshotWrite<T>(state: RuntimeState | undefined, operation: () => Promise<T>): Promise<T> {
  if (!state) {
    return operation();
  }

  const previous = state.snapshotWritePromise ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  state.snapshotWritePromise = next;

  try {
    return await next;
  } finally {
    if (state.snapshotWritePromise === next) {
      state.snapshotWritePromise = undefined;
    }
  }
}

async function removeExcludedPathsFromShadowIndex(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  excludedPaths: string[],
  state?: RuntimeState,
): Promise<void> {
  if (excludedPaths.length === 0) {
    return;
  }

  const paths = await getWorkspaceStoragePaths(ctx, state);
  const pathspecFile = path.join(paths.sessionRoot, `exclude-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  try {
    await writeFile(pathspecFile, Buffer.from(excludedPaths.join("\0") + "\0", "utf8"));
    await execGit(pi, ctx, [
      ...(await gitArgs(ctx, state, "rm", "-r", "--cached", "--ignore-unmatch", "--pathspec-from-file", pathspecFile, "--pathspec-file-nul")),
    ]);
  } finally {
    await unlink(pathspecFile).catch(() => undefined);
  }
}

async function pruneShadowIndexForIgnoreChanges(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const startedAt = Date.now();
  const gitignoreSource = await readFile(path.join(ctx.cwd, ".gitignore"), "utf8").catch(() => "");
  const trackedOutput = await execGit(pi, ctx, await gitArgs(ctx, state, "ls-files", "-z"));
  const trackedPaths = parseNullSeparatedPaths(trackedOutput);
  const includedPaths = new Set(await filterSnapshotPaths(ctx, trackedPaths, state));
  const excludedPaths = trackedPaths.filter((relativePath) => !includedPaths.has(relativePath));
  await logLine(ctx, `prune ignored paths checked ${elapsedMs(startedAt)}ms count=${excludedPaths.length}`, state);
  await removeExcludedPathsFromShadowIndex(pi, ctx, excludedPaths, state);
  if (state) {
    state.lastIndexPruneIgnoreSource = gitignoreSource;
  }
  await logLine(ctx, `prune ignored paths done ${elapsedMs(startedAt)}ms count=${excludedPaths.length}`, state);
}


// Stages only paths that `git status` reported, so `git add` does not stat the
// whole workspace again. Returns false when the caller must stage everything.
async function stageChangedSnapshotPaths(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  changedPaths: string[],
  state?: RuntimeState,
): Promise<boolean> {
  if (changedPaths.length > MAX_CHANGED_PATHS_TO_STAGE) {
    return false;
  }
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const pathspecFile = path.join(paths.sessionRoot, `changed-${randomUUID()}.txt`);
  try {
    const pathspecs = changedPaths.map(changedPath => `:(top,literal)${normalizeSnapshotPath(changedPath).replace(/\/$/, "")}`);
    await writeFile(pathspecFile, pathspecs.join("\0") + "\0");
    const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "add", "-A", "--pathspec-from-file", pathspecFile, "--pathspec-file-nul"), state);
    if (result.code !== 0) {
      // A path may have vanished since `git status`; rescan the workspace.
      await logLine(ctx, `stage changed paths failed count=${changedPaths.length} error=${result.stderr || result.stdout}`, state);
      return false;
    }
    return true;
  } finally {
    await unlink(pathspecFile).catch(() => undefined);
  }
}

async function stageSnapshotFiles(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState, changedPaths?: string[]): Promise<void> {
  const startedAt = Date.now();
  await logLine(ctx, `stage snapshot start changed=${changedPaths?.length ?? "all"}`, state);
  if (changedPaths && await stageChangedSnapshotPaths(pi, ctx, changedPaths, state)) {
    await logLine(ctx, `stage snapshot git-add changed done ${elapsedMs(startedAt)}ms`, state);
    await pruneShadowIndexForIgnoreChanges(pi, ctx, state);
    await logLine(ctx, `stage snapshot done ${elapsedMs(startedAt)}ms`, state);
    return;
  }
  // A full add can write tens of thousands of blobs. As loose objects that
  // costs about 4 ms per file on Windows (20,000 files: ~85 s); a threshold of
  // one byte streams every blob into a single pack instead (~2 s). The setting
  // is only for this add: Git treats files above it as binary in diffs.
  const bulkCheckin = ["-c", "core.bigFileThreshold=1"];
  const nestedRepositories = await findNestedRepositories(pi, ctx, state);
  if (nestedRepositories.length === 0) {
    await execGit(pi, ctx, [...bulkCheckin, ...await gitArgs(ctx, state, "add", "-A", "--", ".")]);
  } else {
    const paths = await getWorkspaceStoragePaths(ctx, state);
    const pathspecFile = path.join(paths.sessionRoot, `nested-${randomUUID()}.txt`);
    try {
      await writeFile(pathspecFile, [".", ...nestedRepositories.map(repo => `:(top,literal,exclude)${repo}`)].join("\0") + "\0");
      await execGit(pi, ctx, [...bulkCheckin, ...await gitArgs(ctx, state, "add", "-A", "--pathspec-from-file", pathspecFile, "--pathspec-file-nul")]);
    } finally {
      await unlink(pathspecFile).catch(() => undefined);
    }
  }
  await logLine(ctx, `stage snapshot git-add done ${elapsedMs(startedAt)}ms`, state);
  await pruneShadowIndexForIgnoreChanges(pi, ctx, state);
  await logLine(ctx, `stage snapshot done ${elapsedMs(startedAt)}ms`, state);
}

async function listWorkspaceChanges(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<string[]> {
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(ctx, state, "listWorkspaceChanges");
  await ensureShadowRepo(pi, ctx, state);

  const statusResult = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."), state);
  if (statusResult.code !== 0) {
    throw new Error(statusResult.stderr || statusResult.stdout || "git status failed");
  }

  await markOversizedUntrackedPaths(ctx, parsePorcelainUntrackedPaths(statusResult.stdout), state);
  const changedPaths = await filterSnapshotPaths(ctx, parsePorcelainStatusPaths(statusResult.stdout), state);
  await logLine(ctx, `workspace changes check done ${elapsedMs(startedAt)}ms changed=${changedPaths.length}`, state);
  return changedPaths;
}

async function hasWorkspaceChanges(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<boolean> {
  return (await listWorkspaceChanges(pi, ctx, state)).length > 0;
}

async function getHeadCommit(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<string | undefined> {
  await assertWorkspaceHistoryEnabled(ctx, state, "getHeadCommit");
  await ensureShadowRepo(pi, ctx, state);
  const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "rev-parse", "--verify", "HEAD"), state);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

async function buildShadowGitDir(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  targetGitDir: string,
  reusableGitDir: ReusableShadowGitDir | undefined,
  state?: RuntimeState,
): Promise<void> {
  const buildGitDir = path.join(path.dirname(targetGitDir), `.wh-${randomUUID().slice(0, 8)}`);
  try {
    if (reusableGitDir) {
      await execGit(pi, ctx, [
        "clone",
        "--template=",
        ...(reusableGitDir.shared ? ["--shared"] : ["--no-local"]),
        "--bare",
        "--single-branch",
        "--no-tags",
        reusableGitDir.gitDir,
        buildGitDir,
      ]);
      await execGit(pi, ctx, gitArgsForShadowGitDir(ctx, buildGitDir, "read-tree", "HEAD"));
    } else {
      // No template: sample hooks add nothing to a private snapshot repository,
      // lengthen its deepest paths, and a user's init.templateDir must not apply.
      await execGit(pi, ctx, ["init", "--bare", "--template=", buildGitDir]);
    }
    if (!await isBareShadowGitDir(pi, ctx, buildGitDir, state)) {
      throw new Error(`Git did not create a valid bare repository at ${buildGitDir}.`);
    }
    await rename(buildGitDir, targetGitDir);
  } catch (error) {
    if (reusableGitDir) {
      // The caller falls back to another source; nothing in this clone is unique.
      await fsRm(buildGitDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`Unable to clone shadow repository from ${reusableGitDir.gitDir}: ${String(error)}`, { cause: error });
    }
    throw new Error(
      `Unable to rebuild shadow repository at ${targetGitDir}: ${String(error)} Any partial repository remains at ${buildGitDir}.`,
      { cause: error },
    );
  }
}

async function ensureShadowRepo(pi: ExtensionAPI, ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  await assertNoPendingGit(ctx);
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(ctx, state, "ensureShadowRepo");
  const paths = await ensureStorageDirs(ctx, state);
  if (state?.validatedShadowGitDir === paths.shadowGitDir) {
    if (await exists(path.join(paths.shadowGitDir, "HEAD"))) {
      await syncShadowRepoExclude(ctx, state);
      notifyInvalidShadowRepoRecovery(ctx, state, false);
      await logLine(ctx, `ensure shadow repo cached done ${elapsedMs(startedAt)}ms`, state);
      return;
    }
    clearShadowRepoRuntimeCaches(state);
    state.invalidShadowRepoRecoveryPending = true;
    await logLine(ctx, `ensure shadow repo cached path missing gitDir=${paths.shadowGitDir}`, state, true);
  }

  let rebuiltInvalidRepo = false;
  if (await exists(paths.shadowGitDir)) {
    if (await isBareShadowGitDir(pi, ctx, paths.shadowGitDir, state)) {
      if (state) {
        state.validatedShadowGitDir = paths.shadowGitDir;
      }
      await syncShadowRepoExclude(ctx, state);
      notifyInvalidShadowRepoRecovery(ctx, state, false);
      await logLine(ctx, `ensure shadow repo existing done ${elapsedMs(startedAt)}ms`, state);
      return;
    }
    await quarantineInvalidShadowGitDir(ctx, paths.shadowGitDir, state);
    clearShadowRepoRuntimeCaches(state);
    if (state) {
      state.invalidShadowRepoRecoveryPending = true;
    }
    rebuiltInvalidRepo = true;
  }

  let reusableGitDir: ReusableShadowGitDir | undefined;
  for await (const candidate of iterateReusableShadowGitDirs(pi, ctx, state)) {
    try {
      await buildShadowGitDir(pi, ctx, paths.shadowGitDir, candidate, state);
      reusableGitDir = candidate;
      break;
    } catch (error) {
      await logLine(ctx, `clone repo candidate failed from=${candidate.gitDir} error=${String(error)}`, state, true);
    }
  }
  if (!reusableGitDir) {
    await buildShadowGitDir(pi, ctx, paths.shadowGitDir, undefined, state);
  }
  if (reusableGitDir) {
    await logLine(ctx, `clone repo session=${ctx.sessionManager.getSessionId()} shared=${String(reusableGitDir.shared)} from=${reusableGitDir.gitDir} gitDir=${paths.shadowGitDir}`, state);
  } else {
    await logLine(ctx, `init repo session=${ctx.sessionManager.getSessionId()} gitDir=${paths.shadowGitDir}`, state);
  }
  if (state) {
    state.validatedShadowGitDir = paths.shadowGitDir;
  }
  await syncShadowRepoExclude(ctx, state);
  notifyInvalidShadowRepoRecovery(ctx, state, rebuiltInvalidRepo);
  await logLine(ctx, `ensure shadow repo created done ${elapsedMs(startedAt)}ms`, state);
}

function isValidSnapshotCommit(commit: string): boolean {
  return /^[0-9a-f]{40,64}$/i.test(commit);
}

function getSnapshotRetentionRef(commit: string): string {
  if (!isValidSnapshotCommit(commit)) {
    throw new Error(`invalid snapshot commit: ${commit}`);
  }
  return `${SNAPSHOT_RETENTION_REF_PREFIX}/${commit.toLowerCase()}`;
}

async function isSnapshotCommitAvailable(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<boolean> {
  await ensureShadowRepo(pi, ctx, state);
  const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`), state);
  if (result.code === 0) {
    return true;
  }
  if (result.code === 1) {
    return false;
  }
  throw new Error(result.stderr || result.stdout || "git rev-parse snapshot commit failed");
}

async function retainSnapshotCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<void> {
  await execGit(pi, ctx, await gitArgs(ctx, state, "update-ref", getSnapshotRetentionRef(commit), commit));
}

async function warnMissingSnapshotCommit(
  ctx: ExtensionContext,
  commit: string,
  source: string,
  state?: RuntimeState,
): Promise<void> {
  if (!state) {
    await logLine(ctx, `snapshot commit missing source=${source} commit=${commit}`, state);
    return;
  }
  state.warnedMissingSnapshotCommits ??= new Set<string>();
  if (state.warnedMissingSnapshotCommits.has(commit)) {
    return;
  }
  state.warnedMissingSnapshotCommits.add(commit);
  await logLine(ctx, `snapshot commit missing source=${source} commit=${commit}`, state);
  ctx.ui.notify(
    "A previous workspace snapshot is unavailable. Workspace history will continue from the current state.",
    "warning",
  );
}

// Equivalent to `git commit --allow-empty` for the staged shadow index, but
// without the index refresh that stats every workspace file again.
async function commitShadowIndex(pi: ExtensionAPI, ctx: ExtensionContext, message: string, state?: RuntimeState): Promise<string> {
  const tree = await execGit(pi, ctx, await gitArgs(ctx, state, "write-tree"));
  const head = await getHeadCommit(pi, ctx, state);
  const commit = await execGit(pi, ctx, await gitCommitArgs(ctx, state, "commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message));
  await execGit(pi, ctx, await gitArgs(ctx, state, "update-ref", "HEAD", commit, ...(head ? [head] : [])));
  // `git commit` ran automatic housekeeping; keep loose objects bounded.
  await execGit(pi, ctx, await gitArgs(ctx, state, "gc", "--auto", "--quiet"));
  return commit;
}

async function createSnapshotCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  label: string,
  state?: RuntimeState,
  assumeDirty = false,
): Promise<string> {
  return runSerializedSnapshotWrite(state, async () => {
    const startedAt = Date.now();
    await logLine(ctx, `snapshot commit start label=${label} assumeDirty=${String(assumeDirty)}`, state);
    await assertWorkspaceHistoryEnabled(ctx, state, "createSnapshotCommit");
    await ensureShadowRepo(pi, ctx, state);
    let changedPaths: string[] | undefined;
    const statusChanges = state?.lastStatusChanges;
    if (state) {
      state.lastStatusChanges = undefined;
    }
    if (assumeDirty && statusChanges && statusChanges.head === await getHeadCommit(pi, ctx, state)) {
      changedPaths = statusChanges.paths;
    }
    if (!assumeDirty) {
      const currentHead = state?.lastKnownShadowHead ?? await getHeadCommit(pi, ctx, state);
      if (state && currentHead) {
        state.lastKnownShadowHead = currentHead;
      }
      if (currentHead) {
        changedPaths = await listWorkspaceChanges(pi, ctx, state);
      }
      if (currentHead && changedPaths?.length === 0) {
        await retainSnapshotCommit(pi, ctx, currentHead, state);
        await touchWorkspaceAndSessionMeta(ctx, state);
        scheduleCleanup(ctx, state);
        await logLine(ctx, `snapshot commit reused label=${label} commit=${currentHead} ${elapsedMs(startedAt)}ms`, state);
        return currentHead;
      }
    }
    await stageSnapshotFiles(pi, ctx, state, changedPaths);
    const commit = await commitShadowIndex(pi, ctx, `[workspace-history] ${label}`, state);
    await retainSnapshotCommit(pi, ctx, commit, state);
    await touchWorkspaceAndSessionMeta(ctx, state);
    if (!label.startsWith("after ")) {
      scheduleReusableShadowRepoUpdate(pi, ctx, state);
    }
    scheduleCleanup(ctx, state);
    if (state) {
      state.lastKnownShadowHead = commit;
    }
    await logLine(ctx, `snapshot commit created label=${label} commit=${commit} ${elapsedMs(startedAt)}ms`, state);
    return commit;
  });
}

// The shadow repository runs with core.filemode=false, so snapshots do not
// record the executable bit and checkout-index rewrites restored files as
// 0644. On POSIX systems, files that are executable before a restore stay
// executable after it.
async function listExecutablePathsToRestore(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<Map<string, number>> {
  const executable = new Map<string, number>();
  if (process.platform === "win32") {
    return executable;
  }
  const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "diff", "--no-renames", "--name-only", "-z", commit, "--"), state);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || "git diff failed");
  const paths = parseNullSeparatedPaths(result.stdout);
  for (let offset = 0; offset < paths.length; offset += 32) {
    await Promise.all(paths.slice(offset, offset + 32).map(async (relativePath) => {
      const info = await lstat(path.join(ctx.cwd, relativePath)).catch(() => undefined);
      if (info?.isFile() && (info.mode & 0o111) !== 0) {
        executable.set(relativePath, info.mode & 0o7777);
      }
    }));
  }
  return executable;
}

async function reapplyExecutableBits(ctx: ExtensionContext, executable: Map<string, number>, state?: RuntimeState): Promise<void> {
  for (const [relativePath, mode] of executable) {
    const target = path.join(ctx.cwd, relativePath);
    const info = await lstat(target).catch(() => undefined);
    if (info?.isFile() && (info.mode & 0o7777) !== mode) {
      await chmod(target, mode).catch(async (error) => {
        await logLine(ctx, `restore chmod failed path=${relativePath} error=${String(error)}`, state).catch(() => undefined);
      });
    }
  }
}

async function restoreSnapshotCommit(pi: ExtensionAPI, ctx: ExtensionContext, commit: string, state?: RuntimeState): Promise<string> {
  await assertWorkspaceHistoryEnabled(ctx, state, "restoreSnapshotCommit");
  await ensureShadowRepo(pi, ctx, state);
  const protectedPaths = await listExcludedWorkspacePaths(pi, ctx, state);

  const executablePaths = await listExecutablePathsToRestore(pi, ctx, commit, state);

  await execGit(pi, ctx, await gitArgs(ctx, state, "reset", "--mixed", "--no-refresh", commit));
  await pruneShadowIndexForIgnoreChanges(pi, ctx, state);
  await execGit(pi, ctx, await gitArgs(ctx, state, "checkout-index", "-a", "-f"));
  await reapplyExecutableBits(ctx, executablePaths, state);
  await execGit(
    pi,
    ctx,
    await gitArgs(
      ctx,
      state,
      "clean",
      "-fd",
      ...protectedPaths.flatMap((relativePath) => ["-e", normalizeSnapshotPath(relativePath)]),
      "--",
      ".",
    ),
  );

  const targetTree = await execGit(pi, ctx, await gitArgs(ctx, state, "rev-parse", `${commit}^{tree}`));
  const filteredTree = await execGit(pi, ctx, await gitArgs(ctx, state, "write-tree"));
  let restoredCommit = commit;
  if (filteredTree !== targetTree) {
    await execGit(
      pi,
      ctx,
      await gitCommitArgs(ctx, state, "commit", "--allow-empty", "-m", `[workspace-history] filtered restore ${commit}`),
    );
    restoredCommit = await execGit(pi, ctx, await gitArgs(ctx, state, "rev-parse", "HEAD"));
    await retainSnapshotCommit(pi, ctx, restoredCommit, state);
  }
  if (state) {
    state.lastKnownShadowHead = restoredCommit;
    state.lastStatusChanges = undefined;
    state.lastExcludedWorkspacePaths = protectedPaths;
  }
  return restoredCommit;
}

function isTransientWindowsRestoreError(error: unknown): boolean {
  return process.platform === "win32" && getGitRestoreFileOperationFailureDetail(error) !== undefined;
}

async function restoreSnapshotCommitWithRetry(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await restoreSnapshotCommit(pi, ctx, commit, state);
    } catch (error) {
      const delayMs = RESTORE_FILE_LOCK_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || !isTransientWindowsRestoreError(error)) {
        throw error;
      }
      await logLine(
        ctx,
        `restore retry commit=${commit} attempt=${attempt + 2} delayMs=${delayMs} error=${String(error)}`,
        state,
      ).catch(() => undefined);
      await sleep(delayMs);
    }
  }
}

async function realignShadowRepoAfterFailedRollback(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<void> {
  await execGit(pi, ctx, await gitArgs(ctx, state, "reset", "--mixed", "--no-refresh", commit));
  if (state) {
    state.lastKnownShadowHead = commit;
    state.lastStatusChanges = undefined;
  }
}

async function captureManagedWorkspaceTree(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<string> {
  try {
    await stageSnapshotFiles(pi, ctx, state);
    return await execGit(pi, ctx, await gitArgs(ctx, state, "write-tree"));
  } finally {
    await realignShadowRepoAfterFailedRollback(pi, ctx, commit, state);
  }
}

function isPendingRecoveryState(value: unknown): value is PendingRecoveryState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<PendingRecoveryState>;
  return candidate.version === 1 &&
    typeof candidate.commit === "string" &&
    isValidSnapshotCommit(candidate.commit) &&
    typeof candidate.workspaceTree === "string" &&
    isValidSnapshotCommit(candidate.workspaceTree) &&
    typeof candidate.createdAt === "string";
}

async function readPendingRecoveryState(ctx: ExtensionContext, state?: RuntimeState): Promise<PendingRecoveryState | undefined> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  const recovery = await readJsonFile<unknown>(paths.recoveryFile);
  return isPendingRecoveryState(recovery) ? recovery : undefined;
}

async function writePendingRecoveryState(
  ctx: ExtensionContext,
  recovery: PendingRecoveryState,
  state?: RuntimeState,
): Promise<void> {
  if (state) {
    state.pendingRecovery = recovery;
  }
  const paths = await ensureStorageDirs(ctx, state);
  await writeJsonFile(paths.recoveryFile, recovery);
}

async function clearPendingRecoveryState(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  try {
    await unlink(paths.recoveryFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  if (state) {
    state.pendingRecovery = undefined;
  }
}

async function restoreSnapshotCommitSafely(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  targetCommit: string,
  state?: RuntimeState,
): Promise<string> {
  await assertWorkspaceHistoryEnabled(ctx, state, "restoreSnapshotCommitSafely");
  const rollbackCommit = await createSnapshotCommit(pi, ctx, `rollback ${randomUUID()}`, state);

  try {
    const restoredCommit = await restoreSnapshotCommitWithRetry(pi, ctx, targetCommit, state);
    await touchWorkspaceAndSessionMeta(ctx, state);
    scheduleCleanup(ctx, state);
    return restoredCommit;
  } catch (error) {
    // Reset/prune can also time out before checkout. Settle all outstanding Git
    // work before attempting rollback or recording a recovery snapshot.
    const workspaceKey = await getGitWorkspaceKey(ctx);
    while (pendingGitCommands.has(workspaceKey)) {
      await Promise.allSettled([...(pendingGitCommands.get(workspaceKey) ?? [])]);
    }
    try {
      await restoreSnapshotCommitWithRetry(pi, ctx, rollbackCommit, state);
    } catch (rollbackError) {
      try {
        await realignShadowRepoAfterFailedRollback(pi, ctx, rollbackCommit, state);
      } catch (realignError) {
        throw new Error(
          `restore failed: ${String(error)}; rollback failed: ${String(rollbackError)}; shadow realignment failed: ${String(realignError)}`,
        );
      }
      try {
        const recovery: PendingRecoveryState = {
          version: 1,
          commit: rollbackCommit,
          workspaceTree: await captureManagedWorkspaceTree(pi, ctx, rollbackCommit, state),
          createdAt: new Date().toISOString(),
        };
        await writePendingRecoveryState(ctx, recovery, state);
      } catch (recoveryStateError) {
        throw new Error(
          `restore failed: ${String(error)}; rollback failed: ${String(rollbackError)}; recovery state failed: ${String(recoveryStateError)}`,
        );
      }
      throw new Error(
        `restore failed: ${String(error)}; rollback failed: ${String(rollbackError)}`,
      );
    }
    throw error;
  }
}

function getRestoreFailureNotification(error: unknown): string {
  const detail = getGitRestoreFileOperationFailureDetail(error);
  if (!detail) {
    return "Workspace restore failed. Tree navigation cancelled.";
  }
  return `Workspace restore failed. Tree navigation cancelled. Git: ${detail}. Close any program using this file, then retry.`;
}

class PendingRecoveryWorkspaceChangedError extends Error {
  constructor() {
    super("workspace changed after an incomplete restore");
    this.name = "PendingRecoveryWorkspaceChangedError";
  }
}

async function recoverPendingWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
): Promise<void> {
  const recovery = state?.pendingRecovery;
  if (!recovery) {
    return;
  }
  if (state.pendingRecoveryPromise) {
    await state.pendingRecoveryPromise;
    return;
  }

  const recoveryPromise = (async () => {
    await logLine(ctx, `pending workspace recovery start commit=${recovery.commit}`, state);
    const currentTree = await captureManagedWorkspaceTree(pi, ctx, recovery.commit, state);
    if (currentTree !== recovery.workspaceTree) {
      throw new PendingRecoveryWorkspaceChangedError();
    }
    await restoreSnapshotCommitWithRetry(pi, ctx, recovery.commit, state);
    await clearPendingRecoveryState(ctx, state);
    await touchWorkspaceAndSessionMeta(ctx, state);
    scheduleCleanup(ctx, state);
    await logLine(ctx, `pending workspace recovery done commit=${recovery.commit}`, state);
  })();
  state.pendingRecoveryPromise = recoveryPromise;
  try {
    await recoveryPromise;
  } finally {
    if (state.pendingRecoveryPromise === recoveryPromise) {
      state.pendingRecoveryPromise = undefined;
    }
  }
}

async function tryRecoverPendingWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
  action: string,
  preserveChangedWorkspace = false,
): Promise<boolean> {
  try {
    await recoverPendingWorkspace(pi, ctx, state);
    return true;
  } catch (error) {
    await logLine(ctx, `pending workspace recovery failed action=${action} error=${String(error)}`, state).catch(() => undefined);
    if (error instanceof PendingRecoveryWorkspaceChangedError) {
      if (preserveChangedWorkspace) {
        try {
          await clearPendingRecoveryState(ctx, state);
          await logLine(ctx, `pending workspace recovery preserved by checkpoint action=${action}`, state);
          return true;
        } catch (clearError) {
          await logLine(ctx, `pending workspace recovery clear failed action=${action} error=${String(clearError)}`, state).catch(() => undefined);
        }
      }
      ctx.ui.notify(
        "The workspace changed after an incomplete restore. Run /checkpoint to preserve those changes before switching.",
        "error",
      );
      return false;
    }
    const detail = getGitRestoreFileOperationFailureDetail(error);
    const message = detail
      ? `Workspace recovery failed. ${action} cancelled. Git: ${detail}. Close any program using this file, then retry.`
      : `Workspace recovery failed. ${action} cancelled.`;
    ctx.ui.notify(message, "error");
    return false;
  }
}

async function readRedoState(ctx: ExtensionContext, state?: RuntimeState): Promise<RedoState | undefined> {
  const paths = await getWorkspaceStoragePaths(ctx, state);
  return readJsonFile<RedoState>(paths.redoFile);
}

async function writeRedoState(ctx: ExtensionContext, redoState: RedoState, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  await writeFile(paths.redoFile, `${JSON.stringify(redoState, null, 2)}\n`, "utf8");
}

export function rebuildTurnSnapshotsFromLegacyEntries(ctx: ExtensionContext): TurnSnapshotState {
  const turns: TurnSnapshotRecord[] = [];
  for (const entry of getSnapshotEntries(ctx)) {
    if (!hasSnapshotData(entry) || entry.data.kind !== "after") {
      continue;
    }

    const userEntryId = entry.data.userEntryId;
    const assistantEntryId = entry.data.assistantEntryId ?? entry.data.resultLeafId;
    const beforeCommit = getSnapshotCommit(findSnapshotById(ctx, entry.data.beforeSnapshotId));
    if (!userEntryId || !assistantEntryId || !beforeCommit) {
      continue;
    }

    turns.push({
      turnId: entry.data.turnId ?? entry.id,
      promptText: entry.data.promptText,
      userEntryId,
      assistantEntryId,
      beforeCommit,
      afterCommit: entry.data.commit,
      createdAt: entry.data.createdAt,
    });
  }

  turns.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { version: 1, turns };
}

async function readTurnSnapshotState(ctx: ExtensionContext, state?: RuntimeState): Promise<TurnSnapshotState> {
  if (state?.turnSnapshots) {
    return state.turnSnapshots;
  }

  const paths = await getWorkspaceStoragePaths(ctx, state);
  const fromFile = await readJsonFile<TurnSnapshotState>(paths.turnSnapshotsFile);
  let snapshots = fromFile;
  if (!snapshots) {
    snapshots = rebuildTurnSnapshotsFromLegacyEntries(ctx);
    if (snapshots.turns.length > 0 && !await exists(paths.turnSnapshotsFile)) {
      await writeJsonFile(paths.turnSnapshotsFile, snapshots);
    }
  }
  const normalized = snapshots.turns.length > 0 ? snapshots : {
    version: 1 as const,
    turns: [],
  };

  if (state) {
    state.turnSnapshots = normalized;
  }

  return normalized;
}

async function writeTurnSnapshotState(ctx: ExtensionContext, snapshots: TurnSnapshotState, state?: RuntimeState): Promise<void> {
  const paths = await ensureStorageDirs(ctx, state);
  await writeJsonFile(paths.turnSnapshotsFile, snapshots);
  if (state) {
    state.turnSnapshots = snapshots;
  }
}

async function clearRedoStack(ctx: ExtensionContext, state?: RuntimeState): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  await writeRedoState(ctx, {
    sessionId,
    stack: [],
  }, state);
}

async function pushRedoTarget(
  ctx: ExtensionContext,
  targetId: string,
  navigationMode: NavigationMode,
  state?: RuntimeState,
): Promise<void> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = (await readRedoState(ctx, state)) ?? { sessionId, stack: [] };
  const next: RedoState = {
    sessionId,
    stack: [
      ...(redoState.sessionId === sessionId ? redoState.stack : []),
      { targetId, navigationMode, createdAt: new Date().toISOString() },
    ],
  };
  await writeRedoState(ctx, next, state);
}

async function popRedoTarget(ctx: ExtensionContext, state?: RuntimeState): Promise<RedoItem | undefined> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = await readRedoState(ctx, state);
  if (!redoState || redoState.sessionId !== sessionId || redoState.stack.length === 0) {
    return undefined;
  }

  const stack = [...redoState.stack];
  const item = stack.pop();
  await writeRedoState(ctx, { sessionId, stack }, state);
  return item;
}

async function peekRedoTarget(ctx: ExtensionContext, state?: RuntimeState): Promise<RedoItem | undefined> {
  const sessionId = ctx.sessionManager.getSessionId();
  const redoState = await readRedoState(ctx, state);
  if (!redoState || redoState.sessionId !== sessionId || redoState.stack.length === 0) {
    return undefined;
  }
  return redoState.stack[redoState.stack.length - 1];
}

function getEntries(ctx: ExtensionContext): SessionEntry[] {
  return ctx.sessionManager.getEntries();
}

function getTurnSnapshots(state: RuntimeState | undefined): TurnSnapshotRecord[] {
  return state?.turnSnapshots?.turns ?? [];
}

function isSnapshotEntry(entry: SessionEntry | undefined): entry is CustomEntry<WorkspaceSnapshot> {
  return entry?.type === "custom" && entry.customType === SNAPSHOT_TYPE;
}

function hasSnapshotData(entry: CustomEntry<WorkspaceSnapshot> | undefined): entry is CustomEntry<WorkspaceSnapshot> & { data: WorkspaceSnapshot } {
  return !!entry?.data;
}

function isUserMessageEntry(entry: SessionEntry | undefined): entry is SessionMessageEntry {
  return entry?.type === "message" && entry.message.role === "user";
}

function getTreeNavigationResultLeafId(
  ctx: ExtensionContext,
  targetId: string,
): string | null | undefined {
  const target = ctx.sessionManager.getEntry(targetId);
  if (!target) {
    return undefined;
  }
  if (isUserMessageEntry(target) || target.type === "custom_message") {
    return target.parentId;
  }
  return target.id;
}

function hasBaselineSnapshotEntry(ctx: ExtensionContext): boolean {
  return getSnapshotEntries(ctx).some((entry) => hasSnapshotData(entry) && entry.data.kind === "baseline");
}

function getSnapshotEntries(ctx: ExtensionContext): Array<CustomEntry<WorkspaceSnapshot>> {
  return getEntries(ctx).filter(isSnapshotEntry);
}

function getReferencedSnapshotCommits(ctx: ExtensionContext, state?: RuntimeState): string[] {
  const commits = new Set<string>();
  for (const turn of getTurnSnapshots(state)) {
    commits.add(turn.beforeCommit);
    commits.add(turn.afterCommit);
    for (const anchor of turn.navigationSnapshots ?? []) {
      commits.add(anchor.commit);
    }
  }
  for (const entry of getSnapshotEntries(ctx)) {
    if (hasSnapshotData(entry)) {
      commits.add(entry.data.commit);
    }
  }
  if (state?.pendingRecovery) {
    commits.add(state.pendingRecovery.commit);
  }
  return [...commits].filter(isValidSnapshotCommit);
}

async function reconcileSnapshotRetentionRefs(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
): Promise<void> {
  const referencedCommits = getReferencedSnapshotCommits(ctx, state);
  if (referencedCommits.length === 0) {
    return;
  }

  await ensureShadowRepo(pi, ctx, state);
  const refsResult = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "for-each-ref", "--format=%(refname)", SNAPSHOT_RETENTION_REF_PREFIX), state);
  if (refsResult.code !== 0) {
    throw new Error(refsResult.stderr || refsResult.stdout || "git for-each-ref snapshot retention failed");
  }

  const retainedRefs = new Set(refsResult.stdout.split(/\r?\n/).filter((ref) => ref.length > 0));
  let retainedCount = 0;
  let missingCount = 0;
  for (const commit of referencedCommits) {
    if (retainedRefs.has(getSnapshotRetentionRef(commit))) {
      continue;
    }
    if (!await isSnapshotCommitAvailable(pi, ctx, commit, state)) {
      missingCount += 1;
      await logLine(ctx, `snapshot retention migration skipped missing commit=${commit}`, state);
      continue;
    }
    await retainSnapshotCommit(pi, ctx, commit, state);
    retainedCount += 1;
  }
  await logLine(
    ctx,
    `snapshot retention reconciled referenced=${referencedCommits.length} retained=${retainedCount} missing=${missingCount}`,
    state,
  );
}

function extractUserText(entry: SessionEntry | undefined): string | undefined {
  if (!isUserMessageEntry(entry)) {
    return undefined;
  }

  const message = entry.message;
  if (message.role !== "user") {
    return undefined;
  }

  const content = message.content;
  if (typeof content === "string") {
    return content;
  }

  return content
    .filter(
      (item: (typeof content)[number]): item is Extract<(typeof content)[number], { type: "text" }> => item.type === "text",
    )
    .map((item: Extract<(typeof content)[number], { type: "text" }>) => item.text)
    .join("");
}

function isAssistantTurnMessage(message: unknown): message is { role: string; content: unknown[] } {
  return !!message && typeof message === "object" && "role" in message && (message as { role?: unknown }).role === "assistant";
}

function getResolvedSnapshotData(
  snapshot: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot> | undefined,
): WorkspaceSnapshot | undefined {
  if (!snapshot) {
    return undefined;
  }
  if ("type" in snapshot) {
    return isSnapshotEntry(snapshot) && hasSnapshotData(snapshot) ? snapshot.data : undefined;
  }
  return snapshot;
}

function findLatestUserMessageOnBranch(ctx: ExtensionContext): SessionMessageEntry | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (isUserMessageEntry(entry)) {
      return entry;
    }
  }
  return undefined;
}

function findSnapshotById(ctx: ExtensionContext, snapshotId: string | undefined): CustomEntry<WorkspaceSnapshot> | undefined {
  if (!snapshotId) {
    return undefined;
  }

  const entry = ctx.sessionManager.getEntry(snapshotId);
  return isSnapshotEntry(entry) ? entry : undefined;
}

function getSnapshotCommit(entry: CustomEntry<WorkspaceSnapshot> | undefined): string | undefined {
  return hasSnapshotData(entry) ? entry.data.commit : undefined;
}

function findLastAfterSnapshot(ctx: ExtensionContext, state?: RuntimeState): WorkspaceSnapshot | undefined {
  let currentId = ctx.sessionManager.getLeafId();
  while (currentId) {
    const entry = ctx.sessionManager.getEntry(currentId);
    if (!entry) {
      return undefined;
    }

    const resolved = findAfterSnapshotForMessageAnchor(ctx, entry, state);
    if (resolved) {
      return resolved;
    }

    currentId = entry.parentId ?? null;
  }

  // An operation that was undone or left by /tree is no longer on this
  // branch; offering it again would undo the same operation twice.
  const branchIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
  const turn = getTurnSnapshots(state).filter((entry) => branchIds.has(entry.userEntryId)).at(-1);
  return turn ? {
    v: 1,
    kind: "after",
    commit: turn.afterCommit,
    turnId: turn.turnId,
    promptText: turn.promptText,
    userEntryId: turn.userEntryId,
    assistantEntryId: turn.assistantEntryId,
    createdAt: turn.createdAt,
  } : undefined;
}

function isSlashCommandPrompt(promptText: string | undefined): boolean {
  return typeof promptText === "string" && promptText.trimStart().startsWith("/");
}

function findUndoTargetAfterSnapshot(ctx: ExtensionContext, state?: RuntimeState): WorkspaceSnapshot | undefined {
  const currentLeafId = ctx.sessionManager.getLeafId();
  if (currentLeafId) {
    const currentEntry = ctx.sessionManager.getEntry(currentLeafId);
    if (currentEntry && !isSnapshotEntry(currentEntry)) {
      const resolved = findAfterSnapshotForMessageAnchor(ctx, currentEntry, state);
      if (resolved) {
        return resolved;
      }
    }
  }

  return findLastAfterSnapshot(ctx, state);
}

function findAfterSnapshotOnCurrentBranch(ctx: ExtensionContext, state?: RuntimeState): WorkspaceSnapshot | undefined {
  let currentId = ctx.sessionManager.getLeafId();
  while (currentId) {
    const entry = ctx.sessionManager.getEntry(currentId);
    if (!entry) {
      return undefined;
    }

    if (!isSnapshotEntry(entry)) {
      const resolved = findAfterSnapshotForMessageAnchor(ctx, entry, state);
      if (resolved) {
        return resolved;
      }
    }

    currentId = entry.parentId ?? null;
  }

  return undefined;
}

function findTurnSnapshotByAssistantEntryId(assistantEntryId: string, state?: RuntimeState): TurnSnapshotRecord | undefined {
  return getTurnSnapshots(state).find((entry) => entry.assistantEntryId === assistantEntryId);
}

function findTurnSnapshotByUserEntryId(userEntryId: string, state?: RuntimeState): TurnSnapshotRecord | undefined {
  return getTurnSnapshots(state).find((entry) => entry.userEntryId === userEntryId);
}

function isAssistantMessageEntry(entry: SessionEntry | undefined): entry is SessionMessageEntry {
  return entry?.type === "message" && entry.message.role === "assistant";
}

function isMessageEntry(entry: SessionEntry | undefined): entry is SessionMessageEntry {
  return entry?.type === "message";
}

function findNavigationSnapshotForEntry(entryId: string, state?: RuntimeState): WorkspaceSnapshot | undefined {
  const turns = getTurnSnapshots(state);
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex] as TurnSnapshotRecord;
    const anchors = turn.navigationSnapshots ?? [];
    let anchor: NodeSnapshotAnchor | undefined;
    for (let anchorIndex = anchors.length - 1; anchorIndex >= 0; anchorIndex -= 1) {
      if (anchors[anchorIndex]?.entryId === entryId) {
        anchor = anchors[anchorIndex];
        break;
      }
    }
    if (!anchor) {
      continue;
    }
    return {
      v: 1,
      kind: anchor.position,
      commit: anchor.commit,
      turnId: turn.turnId,
      promptText: turn.promptText,
      userEntryId: turn.userEntryId,
      assistantEntryId: turn.assistantEntryId,
      createdAt: turn.createdAt,
    };
  }
  return undefined;
}

function findAfterSnapshotForMessageAnchor(
  ctx: ExtensionContext,
  entry: SessionEntry | undefined,
  state?: RuntimeState,
): WorkspaceSnapshot | undefined {
  if (!entry || entry.type !== "message") {
    return undefined;
  }
  // Earlier versions anchored Pi 1.x's pre-prompt system entry to the
  // operation that followed it.
  const role: string = (entry as SessionMessageEntry).message.role;
  if (role === "system") {
    return undefined;
  }

  const anchoredSnapshot = findNavigationSnapshotForEntry(entry.id, state);
  if (anchoredSnapshot) {
    return anchoredSnapshot;
  }

  const messageEntry = entry as SessionMessageEntry & { id: string; message: { role: string } };

  if (messageEntry.message.role === "user") {
    const turn = findTurnSnapshotByUserEntryId(messageEntry.id, state);
    return turn ? {
      v: 1,
      kind: "after",
      commit: turn.afterCommit,
      turnId: turn.turnId,
      promptText: turn.promptText,
      userEntryId: turn.userEntryId,
      assistantEntryId: turn.assistantEntryId,
      createdAt: turn.createdAt,
    } : undefined;
  }

  if (messageEntry.message.role === "assistant") {
    const turn = findTurnSnapshotByAssistantEntryId(messageEntry.id, state);
    return turn ? {
      v: 1,
      kind: "after",
      commit: turn.afterCommit,
      turnId: turn.turnId,
      promptText: turn.promptText,
      userEntryId: turn.userEntryId,
      assistantEntryId: turn.assistantEntryId,
      createdAt: turn.createdAt,
    } : undefined;
  }

  return undefined;
}

function findBeforeSnapshotForUserEntry(userEntryId: string, state?: RuntimeState): WorkspaceSnapshot | undefined {
  const anchoredSnapshot = findNavigationSnapshotForEntry(userEntryId, state);
  if (anchoredSnapshot) {
    return anchoredSnapshot;
  }
  const turn = findTurnSnapshotByUserEntryId(userEntryId, state);
  return turn ? {
    v: 1,
    kind: "before",
    commit: turn.beforeCommit,
    turnId: turn.turnId,
    promptText: turn.promptText,
    userEntryId: turn.userEntryId,
    assistantEntryId: turn.assistantEntryId,
    createdAt: turn.createdAt,
  } : undefined;
}

function findInheritedSnapshotForMetadataTarget(
  ctx: ExtensionContext,
  startId: string | null | undefined,
  state?: RuntimeState,
): WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot> | undefined {
  let currentId = startId ?? null;
  while (currentId) {
    const entry: SessionEntry | undefined = ctx.sessionManager.getEntry(currentId);
    if (!entry) {
      return undefined;
    }
    if (isSnapshotEntry(entry)) {
      return entry;
    }
    const anchoredSnapshot = findNavigationSnapshotForEntry(entry.id, state);
    if (anchoredSnapshot) {
      return anchoredSnapshot;
    }
    if (entry.type === "message") {
      if (entry.message.role !== "assistant") {
        return undefined;
      }
      const turn = findTurnSnapshotByAssistantEntryId(entry.id, state);
      return turn ? {
        v: 1,
        kind: "after",
        commit: turn.afterCommit,
        turnId: turn.turnId,
        promptText: turn.promptText,
        userEntryId: turn.userEntryId,
        assistantEntryId: turn.assistantEntryId,
        createdAt: turn.createdAt,
      } : undefined;
    }
    currentId = entry.parentId;
  }
  return undefined;
}

function resolveSnapshotForTreeTarget(
  ctx: ExtensionContext,
  targetId: string,
  state?: RuntimeState,
): WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot> | undefined {
  const target = ctx.sessionManager.getEntry(targetId);
  if (!target) {
    return undefined;
  }

  if (isSnapshotEntry(target)) {
    return target;
  }

  // A system entry carries no workspace state of its own; see
  // findAfterSnapshotForMessageAnchor for why its anchors are ignored.
  if (target.type === "message" && (target.message as { role: string }).role === "system") {
    return findInheritedSnapshotForMetadataTarget(ctx, target.parentId, state);
  }

  const anchoredSnapshot = findNavigationSnapshotForEntry(target.id, state);
  if (anchoredSnapshot) {
    return anchoredSnapshot;
  }

  if (target.type === "message") {
    if (target.message.role === "user") {
      return findBeforeSnapshotForUserEntry(target.id, state);
    }
    return findAfterSnapshotForMessageAnchor(ctx, target, state);
  }

  return findInheritedSnapshotForMetadataTarget(ctx, target.parentId, state);
}

async function ensureBaselineSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  state?: RuntimeState,
  commitOverride?: string,
): Promise<void> {
  const existing = getSnapshotEntries(ctx).find((entry) => hasSnapshotData(entry) && entry.data.kind === "baseline");
  if (existing) {
    return;
  }

  const commit = commitOverride ?? await createSnapshotCommit(pi, ctx, "baseline", state);
  pi.appendEntry<WorkspaceSnapshot>(SNAPSHOT_TYPE, {
    v: 1,
    kind: "baseline",
    commit,
    createdAt: new Date().toISOString(),
  });
  const snapshotId = ctx.sessionManager.getLeafId();
  await logLine(ctx, `create baseline snapshot entry=${snapshotId} commit=${commit} leaf=${snapshotId}`, state);
}

async function isWorkspaceDirtyAgainstCommit(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commit: string,
  state?: RuntimeState,
): Promise<WorkspaceComparison> {
  const startedAt = Date.now();
  await assertWorkspaceHistoryEnabled(ctx, state, "isWorkspaceDirtyAgainstCommit");
  await ensureShadowRepo(pi, ctx, state);

  const headCommit = state?.lastKnownShadowHead === commit
    ? state.lastKnownShadowHead
    : await getHeadCommit(pi, ctx, state);
  if (state && headCommit) {
    state.lastKnownShadowHead = headCommit;
  }
  if (headCommit === commit) {
    const changedPaths = await listWorkspaceChanges(pi, ctx, state);
    const changed = changedPaths.length > 0;
    if (state) {
      state.lastStatusChanges = { head: commit, paths: changedPaths };
    }
    await logLine(ctx, `dirty against commit via status ${elapsedMs(startedAt)}ms commit=${commit} changed=${String(changed)}`, state);
    return changed ? "dirty" : "clean";
  }

  const diffResult = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", commit, "--", "."), state);

  if (diffResult.code !== 0) {
    if (!await isSnapshotCommitAvailable(pi, ctx, commit, state)) {
      await logLine(ctx, `dirty against commit missing ${elapsedMs(startedAt)}ms commit=${commit}`, state);
      return "missing";
    }
    throw new Error(diffResult.stderr || diffResult.stdout || "git diff failed");
  }

  const untrackedResult = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "ls-files", "--others", "--exclude-standard", "-z", "--", "."), state);

  if (untrackedResult.code !== 0) {
    throw new Error(untrackedResult.stderr || untrackedResult.stdout || "git ls-files failed");
  }

  await markOversizedUntrackedPaths(ctx, parseNullSeparatedPaths(untrackedResult.stdout), state);
  const changed = (await filterSnapshotPaths(ctx, [
    ...parseNullSeparatedPaths(diffResult.stdout),
    ...parseNullSeparatedPaths(untrackedResult.stdout),
  ], state)).length > 0;
  await logLine(ctx, `dirty against commit via diff ${elapsedMs(startedAt)}ms commit=${commit} changed=${String(changed)}`, state);
  return changed ? "dirty" : "clean";
}

async function isWorkspaceDirtyAgainstSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  snapshot: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot> | undefined,
  state?: RuntimeState,
): Promise<WorkspaceComparison> {
  const snapshotData = getResolvedSnapshotData(snapshot);
  if (!snapshotData) {
    return "clean";
  }
  return isWorkspaceDirtyAgainstCommit(pi, ctx, snapshotData.commit, state);
}

function getNavigationBlockMessage(comparison: WorkspaceComparison): string | undefined {
  if (comparison === "missing") {
    return "The current history node's workspace snapshot is unavailable. Run /checkpoint before switching.";
  }
  if (comparison === "dirty") {
    return "The workspace has unsnapshotted changes. Run /checkpoint first, or clean them up before switching.";
  }
  return undefined;
}

async function restoreResolvedSnapshot(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  source: string,
  targetId: string,
  snapshot: WorkspaceSnapshot | CustomEntry<WorkspaceSnapshot>,
  state?: RuntimeState,
): Promise<string> {
  const snapshotData = getResolvedSnapshotData(snapshot);
  if (!snapshotData) {
    throw new Error("snapshot data missing");
  }

  const restoredCommit = await restoreSnapshotCommitSafely(pi, ctx, snapshotData.commit, state);
  await logLine(
    ctx,
    `restore source=${source} target=${targetId} kind=${snapshotData.kind} commit=${snapshotData.commit} restoredCommit=${restoredCommit} ok`,
    state,
  );
  return restoredCommit;
}

const CLEANUP_INTERVAL_MS = 60_000;
const BASELINE_WARMUP_DELAY_MS = 5_000;

function scheduleCleanup(ctx: ExtensionContext, state?: RuntimeState): void {
  if (!state) {
    return;
  }
  const now = Date.now();
  if (state.cleanupPromise || (state.lastCleanupAt && now - state.lastCleanupAt < CLEANUP_INTERVAL_MS)) {
    return;
  }
  state.lastCleanupAt = now;
  state.cleanupPromise = cleanupWorkspaceHistory(ctx, state)
    .catch(async (error) => {
      await logLine(ctx, `cleanup failed error=${String(error)}`, state, true).catch(() => undefined);
    })
    .finally(() => {
      state.cleanupPromise = undefined;
    });
}

async function ensureNoUnsnapshottedChanges(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  source: string,
  state?: RuntimeState,
): Promise<NavigationPrecheckResult | undefined> {
  const action = `${source.slice(0, 1).toUpperCase()}${source.slice(1)}`;
  if (!await tryRecoverPendingWorkspace(pi, ctx, state, action)) {
    return undefined;
  }

  const currentLeafId = ctx.sessionManager.getLeafId() ?? undefined;
  const currentSnapshot = currentLeafId ? resolveSnapshotForTreeTarget(ctx, currentLeafId, state) : undefined;

  try {
    const comparison = await isWorkspaceDirtyAgainstSnapshot(pi, ctx, currentSnapshot, state);
    const blockMessage = getNavigationBlockMessage(comparison);
    if (blockMessage) {
      await logLine(ctx, `${source} blocked: ${comparison} currentLeaf=${currentLeafId}`, state);
      ctx.ui.notify(blockMessage, "error");
      return undefined;
    }
  } catch (error) {
    await logLine(ctx, `${source} dirty-check failed currentLeaf=${currentLeafId} error=${String(error)}`, state);
    ctx.ui.notify("Workspace dirty check failed. Navigation cancelled.", "error");
    return undefined;
  }

  return { currentLeafId, currentSnapshot };
}

type TreeWorkspaceComparison = "identical" | "different" | "dirty" | "unknown";

async function compareTreeWorkspace(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  targetId: string,
  state: RuntimeState,
): Promise<TreeWorkspaceComparison> {
  const currentId = ctx.sessionManager.getLeafId();
  const current = getResolvedSnapshotData(currentId ? resolveSnapshotForTreeTarget(ctx, currentId, state) : undefined);
  const target = getResolvedSnapshotData(resolveSnapshotForTreeTarget(ctx, targetId, state));
  if (!current || !target) {
    return "unknown";
  }
  try {
    if (!await isSnapshotCommitAvailable(pi, ctx, current.commit, state)
      || !await isSnapshotCommitAvailable(pi, ctx, target.commit, state)) {
      return "unknown";
    }
    const comparison = await isWorkspaceDirtyAgainstCommit(pi, ctx, current.commit, state);
    if (comparison !== "clean") {
      return comparison === "dirty" ? "dirty" : "unknown";
    }
    const changedPaths = current.commit === target.commit ? [] : parseNullSeparatedPaths(await execGit(
      pi,
      ctx,
      await gitArgs(ctx, state, "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", current.commit, target.commit, "--", "."),
    ));
    return (await filterSnapshotPaths(ctx, changedPaths, state)).length === 0 ? "identical" : "different";
  } catch (error) {
    await logLine(ctx, `tree workspace comparison unavailable target=${targetId} error=${String(error)}`, state);
    return "unknown";
  }
}

async function selectNavigationMode(
  ctx: ExtensionContext,
  title: string,
  signal?: AbortSignal,
): Promise<NavigationMode | undefined> {
  if (!ctx.hasUI) {
    return "conversationAndWorkspace";
  }

  const choice = await ctx.ui.select(title, [...NAVIGATION_MODE_OPTIONS], { signal });
  if (choice === NAVIGATION_MODE_OPTIONS[0]) {
    return "conversationAndWorkspace";
  }
  if (choice === NAVIGATION_MODE_OPTIONS[1]) {
    return "conversationOnly";
  }
  return undefined;
}

async function ensureWorkspaceHistoryAvailable(
  ctx: ExtensionContext,
  state: RuntimeState,
  action: string,
): Promise<boolean> {
  const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
  if (availability.enabled) {
    state.disabledNoticeReason = undefined;
    return true;
  }

  // Directories that are clearly not projects are skipped quietly; the footer and /history-status show it.
  // Explain when the user runs one of our commands, and once for a skip the user would not expect.
  const requestedByUser = USER_COMMAND_ACTIONS.has(action);
  if (requestedByUser || (!availability.quiet && state.disabledNoticeReason !== availability.reason)) {
    const message = availability.unsafeStorageDir
      ? `Workspace history is disabled: ${availability.reason}. Move storageDir to a directory outside the workspace, then reload Pi.`
      : `Workspace history is disabled for this directory: ${availability.reason ?? "unknown reason"}. Open pi inside a project directory or set workspaceHistory.enabled to true.`;
    ctx.ui.notify(message, "warning");
    state.disabledNoticeReason = availability.reason;
  }
  await logLine(ctx, `${action} blocked: ${availability.reason ?? "disabled"}`, state);
  return false;
}

async function assertWorkspaceHistoryEnabled(
  ctx: ExtensionContext,
  state: RuntimeState | undefined,
  action: string,
): Promise<void> {
  const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
  if (!availability.enabled) {
    throw new Error(`${action} is unavailable: ${availability.reason ?? "disabled"}`);
  }
}

interface OperationFileChange {
  path: string;
  status: string;
  added?: number;
  removed?: number;
}

interface OperationChanges {
  files: OperationFileChange[];
  patch: string[];
  truncated: boolean;
}

async function listOperationChanges(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  fromCommit: string,
  toCommit: string,
  state?: RuntimeState,
): Promise<OperationChanges> {
  const diffOptions = ["--no-renames", "--no-ext-diff", "--no-textconv", fromCommit, toCommit, "--", "."];
  const run = async (...args: string[]) => {
    const result = await runGitCommand(pi, ctx, await gitArgs(ctx, state, "diff", ...args), state);
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || "git diff failed");
    return result.stdout;
  };
  const statusRecords = parseNullSeparatedPaths(await run("--name-status", "-z", ...diffOptions));
  const files: OperationFileChange[] = [];
  const byPath = new Map<string, OperationFileChange>();
  for (let index = 0; index + 1 < statusRecords.length; index += 2) {
    const file = { status: (statusRecords[index] as string).slice(0, 1), path: statusRecords[index + 1] as string };
    files.push(file);
    byPath.set(file.path, file);
  }
  for (const record of parseNullSeparatedPaths(await run("--numstat", "-z", ...diffOptions))) {
    const [added, removed, filePath] = record.split("\t");
    const file = filePath === undefined ? undefined : byPath.get(filePath);
    if (file && added !== "-") {
      file.added = Number(added);
      file.removed = Number(removed);
    }
  }
  const patch = files.length === 0 ? [] : (await run("--no-color", ...diffOptions)).split(/\r?\n/);
  const truncated = patch.length > DIFF_MAX_PATCH_LINES;
  return { files, patch: truncated ? patch.slice(0, DIFF_MAX_PATCH_LINES) : patch, truncated };
}

function formatOperationChangeSummary(changes: OperationChanges): string {
  const added = changes.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = changes.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return `${changes.files.length} file${changes.files.length === 1 ? "" : "s"} changed, +${added} -${removed}`;
}

function formatOperationFileLine(file: OperationFileChange): string {
  const counts = file.added === undefined ? "binary" : `+${file.added} -${file.removed ?? 0}`;
  return `${file.status} ${file.path}  ${counts}`;
}

type OperationPatchSection = { kind: "header"; line: string } | { kind: "hunks"; text: string };

// Rewrites each file's hunks into the numbered format of Pi's edit-tool diff
// ("+12 text", "-12 text", " 12 text", and "   ..." between hunks).
function splitPatchForPiDiff(patch: string[]): OperationPatchSection[] {
  const sections: OperationPatchSection[] = [];
  let entries: Array<{ sign: string; line: number; content: string } | undefined> = [];
  const flush = () => {
    if (entries.length === 0) return;
    const width = String(Math.max(...entries.map(entry => entry?.line ?? 0))).length;
    sections.push({
      kind: "hunks",
      text: entries
        .map(entry => entry ? `${entry.sign}${String(entry.line).padStart(width)} ${entry.content}` : ` ${"".padStart(width)} ...`)
        .join("\n"),
    });
    entries = [];
  };
  let index = 0;
  while (index < patch.length) {
    const line = patch[index] as string;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    index++;
    if (!hunk) {
      flush();
      sections.push({ kind: "header", line });
      continue;
    }
    if (entries.length > 0) entries.push(undefined);
    let oldLine = Number(hunk[1]);
    let newLine = Number(hunk[3]);
    let oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
    let newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
    // Counting the hunk's lines keeps removed lines such as "--- x" in the hunk.
    while (index < patch.length && (oldRemaining > 0 || newRemaining > 0 || (patch[index] as string).startsWith("\\"))) {
      const body = patch[index] as string;
      if (body.startsWith("+")) {
        entries.push({ sign: "+", line: newLine++, content: body.slice(1) });
        newRemaining--;
      } else if (body.startsWith("-")) {
        entries.push({ sign: "-", line: oldLine++, content: body.slice(1) });
        oldRemaining--;
      } else if (body.startsWith(" ")) {
        entries.push({ sign: " ", line: oldLine++, content: body.slice(1) });
        newLine++;
        oldRemaining--;
        newRemaining--;
      } else if (!body.startsWith("\\")) {
        break;
      }
      index++;
    }
  }
  flush();
  return sections;
}

// Terminal text helpers. Hosts expose different pi-tui packages (omp provides none of the
// upstream one), so the diff viewer measures, cuts and wraps rows itself.
const TERMINAL_RESET = "\x1b[0m";
const TERMINAL_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_P^X][^\x07\x1b]*(?:\x07|\x1b\\))/y;
const TERMINAL_SEQUENCE_ALL = new RegExp(TERMINAL_SEQUENCE.source, "g");
const WIDE_CELL = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u;
const ZERO_WIDTH_CELL = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Mark}]+$/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface TerminalToken {
  text: string;
  width: number;
  sequence: boolean;
}

function tokenizeTerminalText(text: string): TerminalToken[] {
  const tokens: TerminalToken[] = [];
  let plain = "";
  const flush = () => {
    for (const { segment } of graphemeSegmenter.segment(plain)) {
      const width = segment === "\t" ? 3 : ZERO_WIDTH_CELL.test(segment) ? 0 : WIDE_CELL.test(segment) ? 2 : 1;
      tokens.push({ text: segment, width, sequence: false });
    }
    plain = "";
  };
  let index = 0;
  while (index < text.length) {
    if (text.charCodeAt(index) === 0x1b) {
      TERMINAL_SEQUENCE.lastIndex = index;
      const match = TERMINAL_SEQUENCE.exec(text);
      if (match) {
        flush();
        tokens.push({ text: match[0], width: 0, sequence: true });
        index += match[0].length;
        continue;
      }
    }
    const char = String.fromCodePoint(text.codePointAt(index) as number);
    plain += char;
    index += char.length;
  }
  flush();
  return tokens;
}

function truncateToWidth(text: string, maxWidth: number, ellipsis = "..."): string {
  if (maxWidth <= 0) return "";
  const tokens = tokenizeTerminalText(text);
  if (tokens.reduce((total, token) => total + token.width, 0) <= maxWidth) return text;
  if (ellipsis.length >= maxWidth) return ellipsis.slice(0, maxWidth);
  const limit = maxWidth - ellipsis.length;
  let kept = "";
  let width = 0;
  for (const token of tokens) {
    if (!token.sequence && width + token.width > limit) break;
    kept += token.text;
    width += token.width;
  }
  return `${kept}${TERMINAL_RESET}${ellipsis}${TERMINAL_RESET}`;
}

// Breaks at spaces and splits words longer than a row. Styles that are open at a break are
// closed there and opened again on the next row.
function wrapTextWithAnsi(text: string, width: number): string[] {
  const tokens = tokenizeTerminalText(text);
  if (tokens.reduce((total, token) => total + token.width, 0) <= width) return [text];
  const rows: string[] = [];
  let active: string[] = [];
  let row = "";
  let rowWidth = 0;
  let rowEnd: string[] = [];
  let pending = "";
  let pendingWidth = 0;
  const track = (sequence: string, styles: string[]): string[] => {
    const sgr = /^\x1b\[([0-9;:]*)m$/.exec(sequence);
    if (!sgr) return styles;
    return sgr[1] === "" || sgr[1] === "0" ? [] : [...styles, sequence];
  };
  const closeRow = (styles: string[]) => {
    rows.push(styles.length > 0 ? row + TERMINAL_RESET : row);
  };
  const runs: { text: string; width: number; space: boolean; wide: boolean; tokens: TerminalToken[] }[] = [];
  for (const token of tokens) {
    const space = !token.sequence && token.text.trim() === "";
    const last = runs[runs.length - 1];
    // Every wide character may end a row, because such text has no spaces between words.
    const wide = !token.sequence && token.width === 2;
    if (last && !wide && !last.wide && (token.sequence || last.space === space)) {
      last.text += token.text;
      last.width += token.width;
      last.tokens.push(token);
    } else {
      runs.push({ text: token.text, width: token.width, space, wide, tokens: [token] });
    }
  }
  for (const run of runs) {
    const before = active;
    for (const token of run.tokens) if (token.sequence) active = track(token.text, active);
    if (run.space) {
      pending += run.text;
      pendingWidth += run.width;
      continue;
    }
    if (rowWidth + pendingWidth + run.width <= width) {
      row += pending + run.text;
      rowWidth += pendingWidth + run.width;
      rowEnd = active;
      pending = "";
      pendingWidth = 0;
      continue;
    }
    if (rowWidth > 0) closeRow(rowEnd);
    row = before.join("");
    rowWidth = 0;
    pending = "";
    pendingWidth = 0;
    let styles = before;
    for (const token of run.tokens) {
      if (token.sequence) {
        styles = track(token.text, styles);
        row += token.text;
      } else {
        if (rowWidth + token.width > width && rowWidth > 0) {
          closeRow(styles);
          row = styles.join("");
          rowWidth = 0;
        }
        row += token.text;
        rowWidth += token.width;
      }
    }
    rowEnd = active;
  }
  if (row !== "" || rows.length === 0) rows.push(row);
  return rows;
}

// Raw terminal input for the keys the diff viewer uses: legacy sequences and the kitty
// protocol's CSI-u and modified forms. Modified keys and key releases do not match.
function terminalKeyName(data: string): "escape" | "enter" | "up" | "down" | "pageUp" | "pageDown" | "home" | "end" | undefined {
  if (data === "\x1b") return "escape";
  if (data === "\r" || data === "\n") return "enter";
  const legacy = /^\x1b[[O]([ABHF])$/.exec(data);
  const csi = legacy ? undefined : /^\x1b\[(\d+)(?::\d+)*(?:;(\d+)(?::(\d+))?)?([A-Za-z~])$/.exec(data);
  let code = "";
  let final = "";
  if (legacy) {
    final = legacy[1] as string;
  } else if (csi) {
    const modifiers = Number(csi[2] ?? 1) - 1;
    if ((modifiers & ~(64 | 128)) !== 0 || csi[3] === "3") return undefined;
    code = csi[1] as string;
    final = csi[4] as string;
  } else {
    return undefined;
  }
  switch (final) {
    case "A": return "up";
    case "B": return "down";
    case "H": return "home";
    case "F": return "end";
    case "~": return ({ "1": "home", "7": "home", "4": "end", "8": "end", "5": "pageUp", "6": "pageDown" } as const)[code as "1"];
    case "u": return code === "27" ? "escape" : code === "13" || code === "57414" ? "enter" : undefined;
    default: return undefined;
  }
}

async function showOperationChanges(ctx: ExtensionCommandContext, title: string, changes: OperationChanges): Promise<void> {
  const header = [title, formatOperationChangeSummary(changes), ...changes.files.map(formatOperationFileLine)];
  if (ctx.mode !== "tui") {
    ctx.ui.notify(header.join("\n"), "info");
    return;
  }
  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    const styleLine = (line: string) => {
      if (line.startsWith("diff --git")) return theme.bold(line);
      if (line.startsWith("+++") || line.startsWith("---")) return theme.fg("muted", line);
      if (line.startsWith("+")) return theme.fg("success", line);
      if (line.startsWith("-")) return theme.fg("error", line);
      if (line.startsWith("@@")) return theme.fg("accent", line);
      return line;
    };
    let patchLines: string[];
    try {
      // Pi's edit-tool renderer adds line numbers and highlights the changed
      // words. Hosts that do not export it get whole-line colors.
      const renderDiff = (piCodingAgent as { renderDiff?: unknown }).renderDiff;
      if (typeof renderDiff !== "function") throw new Error("renderDiff is unavailable");
      // With line numbers, the blob hashes and ---/+++ file names add nothing.
      patchLines = splitPatchForPiDiff(changes.patch)
        .filter(section => section.kind === "hunks" || !/^(?:index |--- |\+\+\+ )/.test(section.line))
        .flatMap(section => section.kind === "header" ? [styleLine(section.line)] : String(renderDiff(section.text)).split("\n"));
    } catch {
      patchLines = changes.patch.map(styleLine);
    }
    const body = [
      ...header.slice(2).map(line => theme.fg("muted", line)),
      "",
      ...patchLines,
      ...(changes.truncated ? [theme.fg("warning", `… diff truncated after ${DIFF_MAX_PATCH_LINES} lines`)] : []),
    ];
    // Long lines wrap instead of being cut off, because the changed part of a
    // line may be past the terminal width. Continuation rows line up with the
    // text after the line number.
    const wrapBodyLine = (line: string, width: number): string[] => {
      const numbered = /^[-+ ]\s*\d+ /.exec(line.replace(TERMINAL_SEQUENCE_ALL, ""));
      const indent = Math.min(numbered ? numbered[0].length : 2, Math.floor(width / 2));
      const [first = "", ...rest] = wrapTextWithAnsi(line, Math.max(1, width - indent));
      return [first, ...rest.map(row => " ".repeat(indent) + row)];
    };
    let rows: string[] = body;
    let rowsWidth = -1;
    let offset = 0;
    // omp's host has no tui.terminal; it reports the size through ui.size().
    const terminalRows = (): number => {
      const sized = tui as unknown as { size?: () => { rows: number } };
      return typeof sized.size === "function" ? sized.size().rows : tui.terminal.rows;
    };
    const pageSize = () => Math.max(5, terminalRows() - 8);
    const scrollTo = (next: number) => {
      offset = Math.max(0, Math.min(next, Math.max(0, rows.length - pageSize())));
      tui.requestRender();
    };
    return {
      render(width: number): string[] {
        if (rowsWidth !== width) {
          rows = body.flatMap(line => wrapBodyLine(line, Math.max(1, width - 1)));
          rowsWidth = width;
          offset = Math.max(0, Math.min(offset, rows.length - pageSize()));
        }
        const lines = [
          theme.fg("accent", "─".repeat(width)),
          truncateToWidth(` ${theme.bold(header[0] ?? "")}  ${theme.fg("muted", header[1] ?? "")}`, width),
          ...rows.slice(offset, offset + pageSize()).map(line => truncateToWidth(` ${line}`, width)),
          theme.fg("dim", truncateToWidth(` ↑↓ scroll • Space/b page • Esc close  (${Math.min(rows.length, offset + pageSize())}/${rows.length})`, width)),
          theme.fg("accent", "─".repeat(width)),
        ];
        return lines;
      },
      handleInput(data: string): void {
        const key = terminalKeyName(data);
        if (key === "escape" || key === "enter" || data === "q") done();
        else if (key === "up" || data === "k") scrollTo(offset - 1);
        else if (key === "down" || data === "j") scrollTo(offset + 1);
        else if (key === "pageUp" || data === "b") scrollTo(offset - pageSize());
        else if (key === "pageDown" || data === " ") scrollTo(offset + pageSize());
        else if (key === "home" || data === "g") scrollTo(0);
        else if (key === "end" || data === "G") scrollTo(rows.length);
      },
      invalidate(): void {},
    };
  });
}

export default function workspaceHistoryExtension(pi: ExtensionAPI) {
  const states = new Map<string, RuntimeState>();

  function getState(ctx: ExtensionContext): RuntimeState {
    const sessionId = ctx.sessionManager.getSessionId();
    let state = states.get(sessionId);
    if (!state) {
      state = {};
      states.set(sessionId, state);
    }
    return state;
  }

  function cancelBaselineWarmup(state: RuntimeState): void {
    if (state.baselineWarmupTimer) {
      clearTimeout(state.baselineWarmupTimer);
      state.baselineWarmupTimer = undefined;
    }
    state.baselineWarmupGeneration = (state.baselineWarmupGeneration ?? 0) + 1;
  }

  function scheduleBaselineWarmup(ctx: ExtensionContext, state: RuntimeState): void {
    if (
      state.baselineWarmupTimer ||
      state.baselineWarmupPromise ||
      state.warmedBaselineCommit ||
      getSnapshotEntries(ctx).some((entry) => hasSnapshotData(entry) && entry.data.kind === "baseline")
    ) {
      return;
    }

    const generation = (state.baselineWarmupGeneration ?? 0) + 1;
    state.baselineWarmupGeneration = generation;
    state.baselineWarmupTimer = setTimeout(() => {
      state.baselineWarmupTimer = undefined;
      state.baselineWarmupPromise = (async () => {
        const startedAt = Date.now();
        state.baselineWarmupInProgress = true;
        await logLine(ctx, `warm baseline start generation=${generation}`, state).catch(() => undefined);
        try {
          if (
            state.baselineWarmupGeneration !== generation ||
            state.pendingTurnId ||
            state.pendingPromptText ||
            getSnapshotEntries(ctx).some((entry) => hasSnapshotData(entry) && entry.data.kind === "baseline")
          ) {
            return;
          }

          const commit = await createSnapshotCommit(pi, ctx, "baseline warmup", state);
          if (
            state.baselineWarmupGeneration !== generation ||
            state.pendingTurnId ||
            state.pendingPromptText ||
            getSnapshotEntries(ctx).some((entry) => hasSnapshotData(entry) && entry.data.kind === "baseline")
          ) {
            return;
          }

          state.warmedBaselineCommit = commit;
          await logLine(ctx, `warm baseline commit=${commit}`, state);
        } catch (error) {
          await logLine(ctx, `warm baseline failed error=${String(error)}`, state).catch(() => undefined);
        } finally {
          state.baselineWarmupInProgress = false;
          await logLine(ctx, `warm baseline end generation=${generation} ${elapsedMs(startedAt)}ms`, state).catch(() => undefined);
          if (state.baselineWarmupPromise) {
            state.baselineWarmupPromise = undefined;
          }
        }
      })();
    }, BASELINE_WARMUP_DELAY_MS);
  }

  async function ensureBeforeSnapshotForTurn(
    ctx: ExtensionContext,
    state: RuntimeState,
    promptText?: string,
  ): Promise<void> {
    if (isSlashCommandPrompt(promptText)) {
      return;
    }

    if (state.pendingTurnId || state.pendingBeforeCommit) {
      return;
    }

    if (state.beforeSnapshotPromise && state.pendingBeforeSnapshotPrompt === promptText) {
      await state.beforeSnapshotPromise;
      return;
    }

    // The prompt may be appended while the snapshot runs, so record where
    // this operation starts now rather than when the snapshot finishes.
    const operationStartLeafId = ctx.sessionManager.getLeafId();
    const beforeSnapshotPromise = (async () => {
      if (!await tryRecoverPendingWorkspace(pi, ctx, state, "New turn")) {
        throw new Error("workspace recovery is incomplete");
      }

      const startedAt = Date.now();
      cancelBaselineWarmup(state);
      await clearRedoStack(ctx, state);

      const turnId = randomUUID();
      const hasBaseline = hasBaselineSnapshotEntry(ctx);
      const isFirstSnapshot = !hasBaseline;
      let commit: string;

      if (isFirstSnapshot) {
        await logLine(ctx, `before snapshot start turn=${turnId} first=true prompt=${String(promptText ?? "")}`, state);
        if (!state.warmedBaselineCommit && !state.initializationNoticeShown) {
          ctx.ui.notify("Initializing workspace history for this project. The first prompt may take a moment.", "info");
          state.initializationNoticeShown = true;
        }
        if (state.baselineWarmupPromise) {
          ctx.ui.notify("Workspace history is finishing its initial snapshot. Your prompt will continue shortly.", "info");
          await state.baselineWarmupPromise;
        }
        const warmedCommit = state.warmedBaselineCommit;
        const warmedComparison = warmedCommit
          ? await isWorkspaceDirtyAgainstCommit(pi, ctx, warmedCommit, state)
          : undefined;
        if (warmedCommit && warmedComparison === "clean") {
          commit = warmedCommit;
        } else {
          if (warmedCommit) {
            if (warmedComparison === "missing") {
              await warnMissingSnapshotCommit(ctx, warmedCommit, "warm-baseline", state);
            }
            await logLine(ctx, `discard warm baseline commit=${warmedCommit} reason=${warmedComparison ?? "unavailable"}`, state);
          }
          commit = await createSnapshotCommit(pi, ctx, `before ${turnId}`, state);
        }
        state.initialSnapshotCommit = commit;
        state.warmedBaselineCommit = undefined;
        state.baselineWarmupGeneration = undefined;
        await ensureBaselineSnapshot(pi, ctx, state, commit);
      } else {
        await logLine(ctx, `before snapshot start turn=${turnId} first=false prompt=${String(promptText ?? "")}`, state);
        const previousAfter = findAfterSnapshotOnCurrentBranch(ctx, state);
        if (previousAfter) {
          const comparison = await isWorkspaceDirtyAgainstCommit(pi, ctx, previousAfter.commit, state);
          if (comparison === "clean") {
            commit = previousAfter.commit;
            await logLine(ctx, `reuse previous after commit for before snapshot turn=${turnId} commit=${commit}`, state);
          } else {
            if (comparison === "missing") {
              await warnMissingSnapshotCommit(ctx, previousAfter.commit, "before-turn", state);
            }
            commit = await createSnapshotCommit(pi, ctx, `before ${turnId}`, state, true);
          }
        } else {
          commit = await createSnapshotCommit(pi, ctx, `before ${turnId}`, state);
        }
      }

      state.pendingTurnId = turnId;
      state.pendingBeforeCommit = commit;
      // The first snapshot blocks the prompt and appends the baseline entry,
      // which must not become part of this operation.
      state.pendingOperationStartLeafId = isFirstSnapshot ? ctx.sessionManager.getLeafId() : operationStartLeafId;
      state.pendingOriginalUserEntryId = undefined;
      state.pendingNavigationSnapshots = [];
      state.pendingAnchoredEntryIds = new Set<string>();
      state.pendingLastTurnCommit = undefined;
      state.pendingLastAssistantEntryId = undefined;

      await logLine(
        ctx,
        `create before snapshot turn=${turnId} commit=${commit} leaf=${operationStartLeafId} ${elapsedMs(startedAt)}ms`,
        state,
      );
    })();

    state.beforeSnapshotPromise = beforeSnapshotPromise;
    state.pendingBeforeSnapshotPrompt = promptText;

    try {
      await beforeSnapshotPromise;
    } finally {
      if (state.beforeSnapshotPromise === beforeSnapshotPromise) {
        state.beforeSnapshotPromise = undefined;
        state.pendingBeforeSnapshotPrompt = undefined;
      }
    }
  }

  // The prompt is sent while the before snapshot is still being taken. Tool
  // calls and turn bookkeeping wait for it, so the agent cannot change the
  // workspace before the snapshot has captured it.
  function startBeforeSnapshotForTurn(ctx: ExtensionContext, state: RuntimeState, promptText?: string): void {
    const gate: BeforeSnapshotGate = { promise: Promise.resolve() };
    gate.promise = ensureBeforeSnapshotForTurn(ctx, state, promptText).catch(async (error: unknown) => {
      gate.error = error;
      await recordSnapshotFailure(ctx, state, error);
      await logLine(ctx, `before snapshot failed error=${String(error)}`, state).catch(() => undefined);
    });
    state.beforeSnapshotGate = gate;
  }

  // Errors are reported once, through a handler that does not block tools,
  // matching how a failed before_agent_start handler was reported.
  async function waitForBeforeSnapshot(state: RuntimeState, reportError = false): Promise<void> {
    const gate = state.beforeSnapshotGate;
    if (!gate) {
      return;
    }
    await gate.promise;
    if (reportError && gate.error !== undefined && !gate.reported) {
      gate.reported = true;
      throw gate.error;
    }
  }

  // A neutral "active" marker; a count would read like remaining undo steps.
  async function updateStatusIndicator(ctx: ExtensionContext, state: RuntimeState): Promise<void> {
    const settings = await getWorkspaceHistorySettings(ctx, state);
    const text = state.snapshotFailing ? "⟲ history: snapshot failed, see /history-status" : "⟲ history";
    ctx.ui.setStatus(STATUS_KEY, settings.showStatus ? text : undefined);
  }

  async function recordSnapshotFailure(ctx: ExtensionContext, state: RuntimeState, error: unknown): Promise<void> {
    state.lastSnapshotFailure = { at: new Date().toISOString(), message: String(error) };
    state.snapshotFailing = true;
    await updateStatusIndicator(ctx, state).catch(() => undefined);
  }

  function clearPendingAgentOperation(state: RuntimeState): void {
    state.pendingTurnId = undefined;
    state.pendingBeforeCommit = undefined;
    state.pendingPromptText = undefined;
    state.pendingOriginalUserEntryId = undefined;
    state.pendingOperationStartLeafId = undefined;
    state.pendingNavigationSnapshots = undefined;
    state.pendingAnchoredEntryIds = undefined;
    state.pendingLastTurnCommit = undefined;
    state.pendingLastAssistantEntryId = undefined;
  }

  function getPendingOperationBranchEntries(ctx: ExtensionContext, state: RuntimeState): SessionEntry[] {
    const branch = ctx.sessionManager.getBranch();
    const startId = state.pendingOperationStartLeafId;
    if (!startId) {
      return branch;
    }
    const startIndex = branch.findIndex((entry) => entry.id === startId);
    return startIndex >= 0 ? branch.slice(startIndex + 1) : branch;
  }

  function anchorPendingOperationEntry(
    state: RuntimeState,
    entryId: string,
    commit: string,
    position: "before" | "after",
  ): void {
    const anchors = state.pendingNavigationSnapshots ?? [];
    const anchoredEntryIds = state.pendingAnchoredEntryIds ?? new Set(anchors.map((anchor) => anchor.entryId));
    if (anchoredEntryIds.has(entryId)) {
      return;
    }
    anchors.push({ entryId, commit, position });
    anchoredEntryIds.add(entryId);
    state.pendingNavigationSnapshots = anchors;
    state.pendingAnchoredEntryIds = anchoredEntryIds;
  }

  async function capturePendingAgentOperation(
    ctx: ExtensionContext,
    state: RuntimeState,
    source: "turn_end" | "agent_settled",
  ): Promise<void> {
    if (!state.pendingTurnId || !state.pendingBeforeCommit) {
      return;
    }

    const operationEntries = getPendingOperationBranchEntries(ctx, state);
    const originalUserEntry = state.pendingOriginalUserEntryId
      ? ctx.sessionManager.getEntry(state.pendingOriginalUserEntryId)
      : operationEntries.find(isUserMessageEntry);
    if (!isUserMessageEntry(originalUserEntry)) {
      await logLine(ctx, `skip operation snapshot: no original user entry turn=${state.pendingTurnId} source=${source}`, state);
      return;
    }
    state.pendingOriginalUserEntryId = originalUserEntry.id;

    const assistantEntries = operationEntries.filter(isAssistantMessageEntry);
    const latestAssistant = assistantEntries[assistantEntries.length - 1];
    if (!latestAssistant && !state.pendingLastAssistantEntryId) {
      await logLine(ctx, `skip operation snapshot: no assistant entry turn=${state.pendingTurnId} source=${source}`, state);
      return;
    }
    if (latestAssistant) {
      state.pendingLastAssistantEntryId = latestAssistant.id;
    }

    const previousCommit = state.pendingLastTurnCommit ?? state.pendingBeforeCommit;
    let commit = previousCommit;
    const comparison = await isWorkspaceDirtyAgainstCommit(pi, ctx, previousCommit, state);
    if (comparison !== "clean") {
      if (comparison === "missing") {
        await warnMissingSnapshotCommit(ctx, previousCommit, source, state);
      }
      commit = await createSnapshotCommit(pi, ctx, `after ${state.pendingTurnId}`, state, true);
    }

    // Pi 1.x records a system entry just before the prompt. Entries ahead of
    // the prompt belong to the state before this operation, not after it.
    const firstOperationIndex = Math.max(0, operationEntries.findIndex((entry) => entry.id === originalUserEntry.id));
    for (const entry of operationEntries.slice(firstOperationIndex)) {
      const isOriginalUser = entry.id === originalUserEntry.id;
      const isQueuedUser = isUserMessageEntry(entry) && !isOriginalUser;
      anchorPendingOperationEntry(
        state,
        entry.id,
        isOriginalUser ? state.pendingBeforeCommit : isQueuedUser ? previousCommit : commit,
        isOriginalUser || isQueuedUser ? "before" : "after",
      );
    }
    state.pendingLastTurnCommit = commit;
    const anchors = state.pendingNavigationSnapshots ?? [];

    const snapshots = await readTurnSnapshotState(ctx, state);
    const existingIndex = snapshots.turns.findIndex((entry) => entry.turnId === state.pendingTurnId);
    const existing = existingIndex >= 0 ? snapshots.turns[existingIndex] : undefined;
    const record: TurnSnapshotRecord = {
      turnId: state.pendingTurnId,
      promptText: state.pendingPromptText,
      userEntryId: originalUserEntry.id,
      assistantEntryId: state.pendingLastAssistantEntryId as string,
      beforeCommit: state.pendingBeforeCommit,
      afterCommit: commit,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      navigationSnapshots: [...anchors],
    };
    if (existingIndex >= 0) {
      snapshots.turns[existingIndex] = record;
    } else {
      snapshots.turns.push(record);
    }
    await writeTurnSnapshotState(ctx, snapshots, state);
    if (state.snapshotFailing) {
      state.snapshotFailing = false;
      await updateStatusIndicator(ctx, state);
    }
    await logLine(
      ctx,
      `capture operation snapshot source=${source} turn=${record.turnId} userEntry=${record.userEntryId} assistantEntry=${record.assistantEntryId} beforeCommit=${record.beforeCommit} afterCommit=${record.afterCommit} anchors=${anchors.length}`,
      state,
    );
  }

  pi.on("session_start", async (_event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    await logLine(ctx, `session_start begin session=${ctx.sessionManager.getSessionId()}`, state).catch(() => undefined);
    state.pendingTurnId = undefined;
    state.pendingBeforeCommit = undefined;
    state.pendingPromptText = undefined;
    state.pendingOriginalUserEntryId = undefined;
    state.pendingOperationStartLeafId = undefined;
    state.pendingNavigationSnapshots = undefined;
    state.pendingAnchoredEntryIds = undefined;
    state.pendingLastTurnCommit = undefined;
    state.pendingLastAssistantEntryId = undefined;
    state.pendingBeforeSnapshotPrompt = undefined;
    state.internalNavigation = undefined;
    state.internalNavigationFailureReported = undefined;
    state.navigationMode = undefined;
    state.pendingWorkspaceAnchor = undefined;
    state.pendingRecovery = undefined;
    state.pendingRecoveryPromise = undefined;
    state.initialSnapshotCommit = undefined;
    state.warmedBaselineCommit = undefined;
    state.baselineWarmupTimer = undefined;
    state.baselineWarmupPromise = undefined;
    state.baselineWarmupGeneration = undefined;
    state.baselineWarmupInProgress = false;
    state.snapshotWritePromise = undefined;
    state.beforeSnapshotPromise = undefined;
    state.beforeSnapshotGate = undefined;
    state.reusableRepoUpdatePromise = undefined;
    state.disabledNoticeReason = undefined;
    state.initializationNoticeShown = false;
    state.invalidShadowRepoNoticeShown = false;
    state.invalidShadowRepoRecoveryPending = false;
    state.reusableRepoFailureNoticeShown = false;
    state.validatedShadowGitDir = undefined;
    state.warnedMissingSnapshotCommits = undefined;
    state.sessionLeaseOwnerId = undefined;
    state.multiRepoContainerCache = undefined;

    if (!await ensureWorkspaceHistoryAvailable(ctx, state, "session_start")) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    await updateStatusIndicator(ctx, state);
    await getWorkspaceStoragePaths(ctx, state);
    await acquireSessionLease(ctx, state);
    state.pendingRecovery = await readPendingRecoveryState(ctx, state);
    if (state.pendingRecovery) {
      await logLine(ctx, `pending workspace recovery loaded commit=${state.pendingRecovery.commit}`, state);
    }
    await touchWorkspaceAndSessionMeta(ctx, state);
    await readTurnSnapshotState(ctx, state);
    await reconcileSnapshotRetentionRefs(pi, ctx, state);
    scheduleCleanup(ctx, state);
    scheduleBaselineWarmup(ctx, state);
    await logLine(ctx, `session_start done ${elapsedMs(startedAt)}ms session=${ctx.sessionManager.getSessionId()}`, state);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const state = getState(ctx);
    cancelBaselineWarmup(state);
    await waitForBeforeSnapshot(state);
    await state.reusableRepoUpdatePromise?.catch(() => undefined);
    await releaseSessionLease(ctx, state);
  });

  pi.on("input", async (event, ctx) => {
    const state = getState(ctx);
    if (event.source === "extension" || isSlashCommandPrompt(event.text)) {
      return { action: "continue" };
    }
    if (!await ensureWorkspaceHistoryAvailable(ctx, state, "input")) {
      return { action: "continue" };
    }
    if (event.streamingBehavior) {
      await logLine(ctx, `queued input kept in current operation behavior=${event.streamingBehavior}`, state);
      return { action: "continue" };
    }
    state.pendingPromptText = event.text;
    void ensureBeforeSnapshotForTurn(ctx, state, event.text).catch((error) => {
      void logLine(ctx, `input before snapshot failed error=${String(error)}`, state).catch(() => undefined);
    });
    await logLine(ctx, "input before snapshot scheduled", state);
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    await logLine(ctx, "before_agent_start begin", state).catch(() => undefined);
    if (!await ensureWorkspaceHistoryAvailable(ctx, state, "before_agent_start")) {
      return;
    }
    // Pi 1.4 also starts runs from an extension's custom message, which has no prompt.
    const prompt = "prompt" in event ? event.prompt : undefined;
    if (!state.pendingTurnId && !state.pendingBeforeCommit) {
      state.pendingPromptText = prompt;
    }
    startBeforeSnapshotForTurn(ctx, state, prompt);
    if (!hasBaselineSnapshotEntry(ctx)) {
      // The baseline entry must precede the prompt in the session, so the
      // first snapshot still holds the prompt back.
      await waitForBeforeSnapshot(state, true);
    }
    await logLine(ctx, `before_agent_start done ${elapsedMs(startedAt)}ms`, state);
  });

  pi.on("turn_start", async (_event, ctx) => {
    const startedAt = Date.now();
    const state = getState(ctx);
    await logLine(ctx, "turn_start begin", state).catch(() => undefined);
    if (!await ensureWorkspaceHistoryAvailable(ctx, state, "turn_start")) {
      return;
    }
    if (isSlashCommandPrompt(state.pendingPromptText)) {
      return;
    }
    if (state.beforeSnapshotGate?.error !== undefined) {
      // A later turn would capture the agent's own edits as the "before" state.
      await logLine(ctx, "turn_start skipped before snapshot retry after failure", state);
      return;
    }
    startBeforeSnapshotForTurn(ctx, state, state.pendingPromptText);
    await logLine(ctx, `turn_start done ${elapsedMs(startedAt)}ms`, state);
  });

  pi.on("tool_call", async (_event, ctx) => {
    await waitForBeforeSnapshot(getState(ctx));
  });

  pi.on("turn_end", async (event, ctx) => {
    const state = getState(ctx);
    await waitForBeforeSnapshot(state, true);
    try {
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "turn_end")) {
        clearPendingAgentOperation(state);
        return;
      }
      if (!state.pendingTurnId || !state.pendingBeforeCommit) {
        return;
      }

      if (!isAssistantTurnMessage(event.message)) {
        await logLine(ctx, `skip after snapshot: turn_end message role=${String((event.message as { role?: unknown })?.role ?? "unknown")}`, state);
        return;
      }
      await capturePendingAgentOperation(ctx, state, "turn_end");
    } catch (error) {
      await recordSnapshotFailure(ctx, state, error);
      await logLine(ctx, `after snapshot failed error=${String(error)}`, state);
      throw error;
    }
  });

  pi.on("session_compact", async (event, ctx) => {
    const state = getState(ctx);
    await waitForBeforeSnapshot(state);
    if (!state.pendingTurnId || !state.pendingBeforeCommit) {
      return;
    }
    try {
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "session_compact")) {
        return;
      }
      const commit = state.pendingLastTurnCommit ?? state.pendingBeforeCommit;
      anchorPendingOperationEntry(state, event.compactionEntry.id, commit, "after");

      const snapshots = await readTurnSnapshotState(ctx, state);
      const existing = snapshots.turns.find((turn) => turn.turnId === state.pendingTurnId);
      if (existing) {
        existing.navigationSnapshots = [...(state.pendingNavigationSnapshots ?? [])];
        await writeTurnSnapshotState(ctx, snapshots, state);
      }
      await logLine(
        ctx,
        `capture compaction anchor turn=${state.pendingTurnId} entry=${event.compactionEntry.id} commit=${commit}`,
        state,
      );
    } catch (error) {
      await logLine(ctx, `compaction anchor failed error=${String(error)}`, state);
      throw error;
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    const state = getState(ctx);
    if (state.pendingTurnId || state.pendingBeforeCommit) {
      await logLine(
        ctx,
        `agent_end kept pending operation turn=${state.pendingTurnId} beforeCommit=${state.pendingBeforeCommit}`,
        state,
      );
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    const state = getState(ctx);
    try {
      await waitForBeforeSnapshot(state, true);
      if (await ensureWorkspaceHistoryAvailable(ctx, state, "agent_settled")) {
        await capturePendingAgentOperation(ctx, state, "agent_settled");
      }
    } finally {
      clearPendingAgentOperation(state);
      state.beforeSnapshotGate = undefined;
    }
  });

  pi.on("session_before_tree", async (event, ctx) => {
    const state = getState(ctx);
    const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
    if (!availability.enabled) {
      await logLine(ctx, `session_before_tree skipped: ${availability.reason ?? "disabled"}`, state);
      return undefined;
    }
    if (state.pendingWorkspaceAnchor) {
      await logLine(
        ctx,
        `discard stale workspace anchor target=${state.pendingWorkspaceAnchor.targetId} commit=${state.pendingWorkspaceAnchor.commit}`,
        state,
      );
      state.pendingWorkspaceAnchor = undefined;
    }
    await logLine(
      ctx,
      `session_before_tree target=${event.preparation.targetId} oldLeaf=${event.preparation.oldLeafId} summarize=${String(event.preparation.userWantsSummary)} source=${state.internalNavigation ?? "tree"}`,
      state,
    );
    const cancelNavigation = (message: string) => {
      if (state.internalNavigation) {
        state.internalNavigationFailureReported = true;
      }
      ctx.ui.notify(message, "error");
      return { cancel: true as const };
    };

    let navigationMode = state.navigationMode;
    if (!navigationMode) {
      const canCompare = ctx.hasUI && !state.internalNavigation && !event.preparation.userWantsSummary
        && !state.pendingRecovery && !state.pendingRecoveryPromise && !state.pendingTurnId;
      const comparison = canCompare
        ? await compareTreeWorkspace(pi, ctx, event.preparation.targetId, state)
        : undefined;
      if (canCompare && event.signal.aborted) {
        return { cancel: true };
      }
      if (comparison === "identical") {
        // Keep files in place even if an external edit arrives after comparison.
        // The existing conversation-only path captures and anchors that state.
        navigationMode = "conversationOnly";
        await logLine(ctx, `tree navigation skips choice: managed files identical target=${event.preparation.targetId}`, state);
      } else {
        const title = comparison === "different"
          ? "Tree navigation — target files differ"
          : comparison === "dirty"
            ? "Tree navigation — current files have unsnapshotted changes"
            : comparison === "unknown"
              ? "Tree navigation — file changes could not be determined"
              : "Tree navigation";
        navigationMode = await selectNavigationMode(ctx, title, event.signal);
      }
    }
    if (!navigationMode) {
      await logLine(ctx, "session_before_tree cancelled: no navigation mode selected", state);
      return { cancel: true };
    }

    if (
      event.preparation.userWantsSummary &&
      !state.internalNavigation &&
      navigationMode === "conversationAndWorkspace"
    ) {
      return cancelNavigation(
        "Tree navigation with a summary cannot safely restore workspace files. Choose conversation only or disable the summary.",
      );
    }

    if (
      event.preparation.userWantsSummary &&
      navigationMode === "conversationOnly" &&
      state.pendingRecovery
    ) {
      return cancelNavigation(
        "Workspace recovery is pending. Retry without a branch summary, or run /checkpoint to preserve later edits first.",
      );
    }

    const action = state.internalNavigation === "undo"
      ? "Undo"
      : state.internalNavigation === "redo"
        ? "Redo"
        : "Tree navigation";
    if (!await tryRecoverPendingWorkspace(
      pi,
      ctx,
      state,
      action,
      navigationMode === "conversationOnly",
    )) {
      if (state.internalNavigation) {
        state.internalNavigationFailureReported = true;
      }
      return { cancel: true };
    }

    if (navigationMode === "conversationOnly") {
      try {
        const commit = await createSnapshotCommit(
          pi,
          ctx,
          "conversation-only navigation",
          state,
        );
        state.pendingWorkspaceAnchor = {
          commit,
          label: "conversation-only navigation",
          oldLeafId: event.preparation.oldLeafId,
          targetId: event.preparation.targetId,
        };
        await logLine(
          ctx,
          `preserve workspace for conversation-only navigation target=${event.preparation.targetId} commit=${commit}`,
          state,
        );
        return undefined;
      } catch (error) {
        await logLine(ctx, `preserve conversation-only workspace failed error=${String(error)}`, state);
        return cancelNavigation("Could not preserve the current workspace. Navigation cancelled.");
      }
    }

    const currentLeafId = ctx.sessionManager.getLeafId();
    const currentSnapshot = currentLeafId ? resolveSnapshotForTreeTarget(ctx, currentLeafId, state) : undefined;

    try {
      const comparison = await isWorkspaceDirtyAgainstSnapshot(pi, ctx, currentSnapshot, state);
      const blockMessage = getNavigationBlockMessage(comparison);
      if (blockMessage) {
        return cancelNavigation(blockMessage);
      }
    } catch (error) {
      await logLine(ctx, `dirty-check failed target=${event.preparation.targetId} error=${String(error)}`, state);
      return cancelNavigation("Workspace dirty check failed. Tree navigation cancelled.");
    }

    const snapshot = resolveSnapshotForTreeTarget(ctx, event.preparation.targetId, state);
    const snapshotData = getResolvedSnapshotData(snapshot);
    if (!snapshotData) {
      return cancelNavigation("This history node has no workspace snapshot. Cannot restore precisely.");
    }

    try {
      if (!await isSnapshotCommitAvailable(pi, ctx, snapshotData.commit, state)) {
        await logLine(
          ctx,
          `restore unavailable source=${state.internalNavigation ?? "tree"} target=${event.preparation.targetId} commit=${snapshotData.commit}`,
          state,
        );
        return cancelNavigation("This history node's workspace snapshot is no longer available. Navigation cancelled.");
      }
      const restoredCommit = await restoreResolvedSnapshot(
        pi,
        ctx,
        state.internalNavigation ?? "tree",
        event.preparation.targetId,
        snapshotData,
        state,
      );
      const resultLeafId = getTreeNavigationResultLeafId(ctx, event.preparation.targetId);
      const resultSnapshot = resultLeafId
        ? resolveSnapshotForTreeTarget(ctx, resultLeafId, state)
        : undefined;
      const resultSnapshotData = getResolvedSnapshotData(resultSnapshot);
      if (resultSnapshotData?.commit !== restoredCommit) {
        state.pendingWorkspaceAnchor = {
          commit: restoredCommit,
          label: "restored workspace navigation",
          oldLeafId: event.preparation.oldLeafId,
          targetId: event.preparation.targetId,
        };
        await logLine(
          ctx,
          `preserve divergent restored workspace target=${event.preparation.targetId} resultLeaf=${String(resultLeafId)} commit=${restoredCommit}`,
          state,
        );
      }
    } catch (error) {
      await logLine(
        ctx,
        `restore source=${state.internalNavigation ?? "tree"} target=${event.preparation.targetId} kind=${snapshotData.kind} commit=${snapshotData.commit} error=${String(error)}`,
        state,
      );
      return cancelNavigation(getRestoreFailureNotification(error));
    }

    return undefined;
  });

  pi.on("session_tree", async (event, ctx) => {
    const state = getState(ctx);
    const pendingAnchor = state.pendingWorkspaceAnchor;
    state.pendingWorkspaceAnchor = undefined;
    if (!await ensureWorkspaceHistoryAvailable(ctx, state, "session_tree")) {
      return;
    }
    if (pendingAnchor && pendingAnchor.oldLeafId === event.oldLeafId) {
      const commit = pendingAnchor.commit;
      pi.appendEntry<WorkspaceSnapshot>(SNAPSHOT_TYPE, {
        v: 1,
        kind: "manual",
        commit,
        label: pendingAnchor.label,
        createdAt: new Date().toISOString(),
      });
      await logLine(
        ctx,
        `anchor workspace target=${pendingAnchor.targetId} commit=${commit} label=${pendingAnchor.label}`,
        state,
      );
    } else if (pendingAnchor) {
      await logLine(
        ctx,
        `skip stale workspace anchor target=${pendingAnchor.targetId} commit=${pendingAnchor.commit}`,
        state,
      );
    }
    if (state.internalNavigation) {
      return;
    }
    await clearRedoStack(ctx, state);
  });

  pi.registerCommand("undo", {
    description: "Undo last agent turn with optional workspace restore",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const state = getState(ctx);
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "undo")) {
        return;
      }
      const after = findUndoTargetAfterSnapshot(ctx, state);
      if (!after?.userEntryId) {
        await logLine(ctx, "undo no-op: no after snapshot", state);
        ctx.ui.notify("Nothing to undo.", "info");
        return;
      }
      const navigationMode = await selectNavigationMode(ctx, "Undo");
      if (!navigationMode) {
        return;
      }
      const precheck = navigationMode === "conversationAndWorkspace"
        ? await ensureNoUnsnapshottedChanges(pi, ctx, "undo", state)
        : { currentLeafId: ctx.sessionManager.getLeafId() ?? undefined };
      if (!precheck) {
        return;
      }

      await logLine(
        ctx,
        `undo start currentLeaf=${ctx.sessionManager.getLeafId()} userEntry=${after.userEntryId} beforeCommit=${findBeforeSnapshotForUserEntry(after.userEntryId, state)?.commit}`,
        state,
      );

      state.internalNavigation = "undo";
      state.internalNavigationFailureReported = false;
      state.navigationMode = navigationMode;
      try {
        const result = await ctx.navigateTree(after.userEntryId, { summarize: false });
        await logLine(ctx, `undo navigate result cancelled=${String(result.cancelled)}`, state);
        if (result.cancelled) {
          if (!state.internalNavigationFailureReported) {
            ctx.ui.notify("Undo cancelled.", "error");
          }
          return;
        }

        if (precheck.currentLeafId) {
          await pushRedoTarget(ctx, precheck.currentLeafId, navigationMode, state);
        }

        const userText = extractUserText(ctx.sessionManager.getEntry(after.userEntryId));
        if (userText) {
          ctx.ui.setEditorText(userText);
        }

        ctx.ui.notify(
          navigationMode === "conversationOnly"
            ? "Undo complete. Conversation rewound; current files kept."
            : "Undo complete. Workspace restored to before that turn.",
          "info",
        );
      } finally {
        state.internalNavigation = undefined;
        state.internalNavigationFailureReported = undefined;
        state.navigationMode = undefined;
        state.pendingWorkspaceAnchor = undefined;
      }
    },
  });

  pi.registerCommand("redo", {
    description: "Redo previously undone navigation",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const state = getState(ctx);
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "redo")) {
        return;
      }
      const redo = await peekRedoTarget(ctx, state);
      if (!redo) {
        await logLine(ctx, "redo no-op: empty stack", state);
        ctx.ui.notify("Nothing to redo.", "info");
        return;
      }
      const navigationMode = redo.navigationMode ?? "conversationAndWorkspace";
      if (
        navigationMode === "conversationAndWorkspace" &&
        !await ensureNoUnsnapshottedChanges(pi, ctx, "redo", state)
      ) {
        return;
      }

      await logLine(
        ctx,
        `redo start currentLeaf=${ctx.sessionManager.getLeafId()} target=${redo.targetId} mode=${navigationMode}`,
        state,
      );

      state.internalNavigation = "redo";
      state.internalNavigationFailureReported = false;
      state.navigationMode = navigationMode;
      try {
        const result = await ctx.navigateTree(redo.targetId, { summarize: false });
        await logLine(ctx, `redo navigate result cancelled=${String(result.cancelled)}`, state);
        if (result.cancelled) {
          if (!state.internalNavigationFailureReported) {
            ctx.ui.notify("Redo cancelled.", "error");
          }
          return;
        }

        await popRedoTarget(ctx, state);

        ctx.ui.notify(
          navigationMode === "conversationOnly"
            ? "Redo complete. Conversation restored; current files kept."
            : "Redo complete. Workspace restored.",
          "info",
        );
      } finally {
        state.internalNavigation = undefined;
        state.internalNavigationFailureReported = undefined;
        state.navigationMode = undefined;
        state.pendingWorkspaceAnchor = undefined;
      }
    },
  });

  pi.registerCommand("checkpoint", {
    description: "Save current workspace state as a manual time-machine checkpoint",
    handler: async (args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();

      const state = getState(ctx);
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "checkpoint")) {
        return;
      }
      if (!await tryRecoverPendingWorkspace(pi, ctx, state, "Checkpoint", true)) {
        return;
      }
      await ensureShadowRepo(pi, ctx, state);
      const label = args.trim() || "manual checkpoint";
      const commit = await createSnapshotCommit(pi, ctx, label, state);

      pi.appendEntry<WorkspaceSnapshot>(SNAPSHOT_TYPE, {
        v: 1,
        kind: "manual",
        commit,
        label,
        createdAt: new Date().toISOString(),
      });

      await clearRedoStack(ctx, state);
      await logLine(ctx, `create manual snapshot entry=${ctx.sessionManager.getLeafId()} label=${label} commit=${commit}`, state);
      ctx.ui.notify(`Checkpoint saved: ${label}`, "info");
    },
  });

  pi.registerCommand("diff", {
    description: "Show the file changes made by the latest agent operation (/diff 2 for the one before)",
    handler: async (args, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle();
      const state = getState(ctx);
      if (!await ensureWorkspaceHistoryAvailable(ctx, state, "diff")) {
        return;
      }
      const requested = args.trim() === "" ? 1 : Number(args.trim());
      if (!Number.isInteger(requested) || requested < 1) {
        ctx.ui.notify("Usage: /diff [n] — n counts agent operations back from the latest, starting at 1.", "warning");
        return;
      }
      const branchIds = new Set(ctx.sessionManager.getBranch().map(entry => entry.id));
      // Operations that only talked have nothing to show, so they are not counted.
      const turns = (await readTurnSnapshotState(ctx, state)).turns
        .filter(turn => branchIds.has(turn.userEntryId) && turn.beforeCommit !== turn.afterCommit);
      const turn = turns[turns.length - requested];
      if (!turn) {
        ctx.ui.notify(
          turns.length === 0
            ? "No agent operation with file history on this branch yet."
            : `Only ${turns.length} agent operation${turns.length === 1 ? "" : "s"} changed files on this branch.`,
          "info",
        );
        return;
      }
      await ensureShadowRepo(pi, ctx, state);
      for (const commit of [turn.beforeCommit, turn.afterCommit]) {
        if (!await isSnapshotCommitAvailable(pi, ctx, commit, state)) {
          ctx.ui.notify("The snapshots for that operation are no longer available.", "warning");
          return;
        }
      }
      const changes = await listOperationChanges(pi, ctx, turn.beforeCommit, turn.afterCommit, state);
      const prompt = (turn.promptText ?? "").replace(/\s+/g, " ").trim();
      const title = prompt ? `Changes from "${prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt}"` : "Changes from agent operation";
      if (changes.files.length === 0) {
        ctx.ui.notify(`${title}: no files changed.`, "info");
        return;
      }
      await showOperationChanges(ctx, title, changes);
    },
  });

  pi.registerCommand("history-status", {
    description: "Show whether workspace history is active, where it is stored, and recent problems",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      const state = getState(ctx);
      const availability = await evaluateWorkspaceHistoryAvailability(ctx, state);
      const settings = await getWorkspaceHistorySettings(ctx, state);
      const lines = [`Workspace history: ${availability.enabled ? "active" : `inactive (${availability.reason ?? "disabled"})`}`];
      if (availability.enabled) {
        const paths = await getWorkspaceStoragePaths(ctx, state);
        const branchIds = new Set(ctx.sessionManager.getBranch().map(entry => entry.id));
        const turns = (await readTurnSnapshotState(ctx, state)).turns;
        lines.push(
          `Storage: ${paths.sessionRoot}`,
          `Agent operations with file history: ${turns.filter(turn => branchIds.has(turn.userEntryId)).length} on this branch, ${turns.length} in this session`,
          `Redo available: ${(await readRedoState(ctx, state))?.stack.length ?? 0}`,
        );
        if (state.oversizedPaths?.size) {
          lines.push(`Skipped large files: ${[...state.oversizedPaths].sort().join(", ")}`);
        }
        lines.push(state.lastSnapshotFailure
          ? `Last snapshot failure: ${state.lastSnapshotFailure.at} ${state.lastSnapshotFailure.message}`
          : "Last snapshot failure: none");
      }
      lines.push(`Settings: storageDir=${settings.storageDir}, maxUntrackedFileSizeMB=${settings.maxUntrackedFileSizeMB}, showStatus=${String(settings.showStatus)}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
