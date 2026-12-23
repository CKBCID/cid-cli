import { chmodSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../util.js";
import {
  isSupportedNativePlatform,
  nativePlatformKey,
  SUPPORTED_NATIVE_PLATFORMS,
} from "./native-platforms.js";

export const CINNABAR_BIN_ENV = "CID_CINNABAR_BIN";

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
  return nativeCinnabarCandidates(platform, arch).find((p) => existsSync(p));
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
    if (!existsSync(override)) {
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
function ensureExecutable(path: string): string {
  if (process.platform === "win32") {
    return path;
  }
  const mode = statSync(path).mode;
  if ((mode & 0o111) !== 0) {
    return path;
  }
  try {
    chmodSync(path, mode | 0o755);
  } catch (err) {
    throw new CliError(
      `ckb-cinnabar at ${path} is not executable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return path;
}
