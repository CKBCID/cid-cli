import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

export function resolveEmbeddedCinnabarBin(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  return nativeCinnabarCandidates(platform, arch).find((p) => fs.existsSync(p));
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
    if (!fs.existsSync(override)) {
      throw new CliError(
        `${CINNABAR_BIN_ENV} is set to ${override}, but that file does not exist`,
      );
    }
    return ensureExecutable(override);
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

/** pnpm pack can drop the executable bit; restore it before spawning. */
export function ensureExecutable(path: string): string {
  if (process.platform === "win32") {
    return path;
  }
  const mode = fs.statSync(path).mode;
  if ((mode & 0o111) !== 0) {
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

function cacheRoots(): string[] {
  return [
    join(homedir(), ".cid", "cache", "cinnabar"),
    join(tmpdir(), "cid-cinnabar-cache"),
  ];
}

function cachedExecutableMatches(cached: string, source: string, size: number, sha256: string): boolean {
  if (!fs.existsSync(cached)) {
    return false;
  }
  const st = fs.statSync(cached);
  if (!st.isFile() || st.size !== size || (st.mode & 0o111) === 0) {
    return false;
  }
  return sha256File(cached) === sha256 && sha256File(source) === sha256;
}

/**
 * Copy a non-executable packaged binary into a user-writable cache and mark it
 * 0755. Used when the install tree is root-owned or read-only.
 */
function stageExecutableCopy(source: string): string {
  const bytes = fs.readFileSync(source);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const name = basename(source) || nativeCinnabarFileName();
  let lastError: unknown;
  for (const root of cacheRoots()) {
    const dir = join(root, sha256);
    const dest = join(dir, name);
    try {
      if (cachedExecutableMatches(dest, source, bytes.length, sha256)) {
        return dest;
      }
      fs.mkdirSync(dir, { recursive: true });
      const tmp = join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, bytes);
      chmodSyncImpl(tmp, 0o755);
      fs.renameSync(tmp, dest);
      chmodSyncImpl(dest, 0o755);
      return dest;
    } catch (err) {
      lastError = err;
    }
  }
  throw new CliError(
    `ckb-cinnabar at ${source} is not executable and could not be staged to a writable cache: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}
