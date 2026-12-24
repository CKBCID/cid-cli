import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../util.js";
import {
  isSupportedNativePlatform,
  nativePlatformKey,
  SUPPORTED_NATIVE_PLATFORMS,
} from "./native-platforms.js";

export const CINNABAR_BIN_ENV = "CID_CINNABAR_BIN";

type ChmodSyncFn = (path: fs.PathLike, mode: fs.Mode) => void;

let chmodSyncImpl: ChmodSyncFn = (path, mode) => {
  fs.chmodSync(path, mode);
};

/** Test hook for EPERM/EACCES/EROFS fallback coverage. */
export function setCinnabarChmodSyncForTests(fn: ChmodSyncFn | undefined): void {
  chmodSyncImpl = fn ?? ((path, mode) => fs.chmodSync(path, mode));
}

export function nativeCinnabarFileName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "ckb-cinnabar.exe" : "ckb-cinnabar";
}

/** Candidate locations for the embedded ckb-cinnabar executable. */
export function nativeCinnabarCandidates(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const key = nativePlatformKey(platform, arch);
  const name = nativeCinnabarFileName(platform);
  const dirs = [
    join(here, "native", key),
    join(here, "..", "native", key),
    join(here, "..", "..", "native", key),
    join(here, "..", "..", "..", "cinnabar-bin", ".cache", "ckb-cinnabar", "target", "release"),
    join(here, "..", "..", "..", "cinnabar-bin", ".cache", "ckb-cinnabar", "target", "debug"),
  ];
  return dirs.map((dir) => join(dir, name));
}

function requireRegularFile(path: string, label: string): void {
  let st: fs.Stats;
  try {
    st = fs.statSync(path);
  } catch (err) {
    throw new CliError(
      `${label} ${path} could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!st.isFile()) {
    throw new CliError(`${label} ${path} is not a regular file`);
  }
}

export function resolveEmbeddedCinnabarBin(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  for (const candidate of nativeCinnabarCandidates(platform, arch)) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    requireRegularFile(candidate, "embedded ckb-cinnabar");
    return candidate;
  }
  return undefined;
}

/**
 * Resolve the ckb-cinnabar executable used by deploy/migrate.
 * `CID_CINNABAR_BIN` overrides the embedded binary for development and tests.
 */
export function resolveCinnabarBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const override = env[CINNABAR_BIN_ENV]?.trim();
  if (override) {
    const overridePath = resolve(override);
    if (!fs.existsSync(overridePath)) {
      throw new CliError(
        `${CINNABAR_BIN_ENV} is set to ${override}, but that file does not exist`,
      );
    }
    requireRegularFile(overridePath, CINNABAR_BIN_ENV);
    return ensureExecutable(overridePath);
  }
  const embedded = resolveEmbeddedCinnabarBin(platform, arch);
  if (embedded) {
    return ensureExecutable(embedded);
  }
  const key = nativePlatformKey(platform, arch);
  const supported = SUPPORTED_NATIVE_PLATFORMS.join(", ");
  const hint = isSupportedNativePlatform(key)
    ? `This platform is supported (${supported}); the published layout is missing native/${key}/${nativeCinnabarFileName(platform)}.`
    : `Supported platforms: ${supported}. Rebuild on a supported host or ship a matching native/${key}/ artifact.`;
  throw new CliError(
    `embedded ckb-cinnabar not found for ${key} (expected packages/cli/native/${key}/${nativeCinnabarFileName(platform)}). ${hint}`,
  );
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function canExecute(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function ownerCanExecute(path: string, mode: number): boolean {
  return (mode & 0o100) !== 0 && canExecute(path);
}

/** pnpm pack can drop the executable bit; restore it before spawning. */
export function ensureExecutable(path: string): string {
  if (process.platform === "win32") {
    return path;
  }
  requireRegularFile(path, "ckb-cinnabar");
  const mode = fs.statSync(path).mode;
  if (ownerCanExecute(path, mode)) {
    return path;
  }
  try {
    chmodSyncImpl(path, mode | 0o755);
    return path;
  } catch (err) {
    if (!isPermissionError(err)) {
      throw new CliError(
        `ckb-cinnabar at ${path} is not executable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return stageExecutableCopy(path);
  }
}

function isPermissionError(err: unknown): boolean {
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return code === "EPERM" || code === "EACCES" || code === "EROFS";
}

function sha256File(path: string): string {
  return createHash("sha256").update(fs.readFileSync(path)).digest("hex");
}

function cacheRootSpecs(): { label: string; components: string[] }[] {
  const home = homedir();
  const tmp = tmpdir();
  return [
    {
      label: "home cinnabar cache",
      components: [home, join(home, ".cid"), join(home, ".cid", "cache"), join(home, ".cid", "cache", "cinnabar")],
    },
    {
      label: "tmp cinnabar cache",
      components: [tmp, join(tmp, "cid-cinnabar-cache")],
    },
  ];
}

function describeUnsafeDir(path: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(path);
  } catch (err) {
    return `${path} could not be inspected: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return `${path} is not a real directory`;
  }
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) {
    return `${path} is not owned by the current user`;
  }
  if ((st.mode & 0o022) !== 0) {
    return `${path} is writable by group or others`;
  }
  return undefined;
}

function ensureSafeCacheTree(components: string[]): string {
  for (const dir of components) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    const unsafe = describeUnsafeDir(dir);
    if (unsafe) {
      throw new CliError(`refusing unsafe cinnabar cache directory: ${unsafe}`);
    }
  }
  return components[components.length - 1]!;
}

function cachedFileIsTrusted(cached: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(cached);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return false;
  }
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) {
    return false;
  }
  return ownerCanExecute(cached, st.mode);
}

function cachedExecutableMatches(cached: string, source: string, size: number, sha256: string): boolean {
  if (!cachedFileIsTrusted(cached)) {
    return false;
  }
  const st = fs.lstatSync(cached);
  if (st.size !== size) {
    return false;
  }
  return sha256File(cached) === sha256 && sha256File(source) === sha256;
}

function cleanupTemp(tmp: string | undefined): void {
  if (!tmp) return;
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    // Best-effort cleanup of a failed staging attempt.
  }
}

/**
 * Copy a non-executable packaged binary into a user-writable cache and mark it
 * 0755. Used when the install tree is root-owned or read-only.
 */
function stageExecutableCopy(source: string): string {
  const bytes = fs.readFileSync(source);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = basename(source) || nativeCinnabarFileName();
  const errors: string[] = [];
  for (const spec of cacheRootSpecs()) {
    let tmp: string | undefined;
    try {
      const root = ensureSafeCacheTree(spec.components);
      const dir = join(root, sha256);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { mode: 0o700 });
      }
      const unsafeDir = describeUnsafeDir(dir);
      if (unsafeDir) {
        throw new CliError(`refusing unsafe cinnabar cache directory: ${unsafeDir}`);
      }
      const dest = join(dir, name);
      if (cachedExecutableMatches(dest, source, bytes.length, sha256)) {
        return dest;
      }
      tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, bytes, { mode: 0o600 });
      chmodSyncImpl(tmp, 0o755);
      fs.renameSync(tmp, dest);
      tmp = undefined;
      chmodSyncImpl(dest, 0o755);
      if (sha256File(dest) !== sha256) {
        throw new CliError(`staged ckb-cinnabar at ${dest} failed SHA-256 verification`);
      }
      if (!cachedFileIsTrusted(dest)) {
        throw new CliError(`staged ckb-cinnabar at ${dest} is not a trusted executable`);
      }
      return dest;
    } catch (err) {
      errors.push(
        `${spec.label}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      cleanupTemp(tmp);
    }
  }
  throw new CliError(
    `ckb-cinnabar at ${source} is not executable and could not be staged to a writable cache: ${errors.join("; ")}`,
  );
}
