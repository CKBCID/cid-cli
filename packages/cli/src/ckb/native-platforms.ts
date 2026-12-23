/**
 * Platforms with embedded CKB-VM and ckb-cinnabar artifacts expected under
 * `packages/cli/native/<platform>-<arch>/` in a published CLI layout.
 *
 * Keep in sync with `packages/cli/native/SUPPORTED.md`.
 */
export const SUPPORTED_NATIVE_PLATFORMS = ["linux-x64", "darwin-arm64"] as const;

export type SupportedNativePlatform = (typeof SUPPORTED_NATIVE_PLATFORMS)[number];

export function isSupportedNativePlatform(key: string): key is SupportedNativePlatform {
  return (SUPPORTED_NATIVE_PLATFORMS as readonly string[]).includes(key);
}

/** npm / Node platform key used under `packages/cli/native/<platform>/`. */
export function nativePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}
