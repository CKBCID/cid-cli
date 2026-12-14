/**
 * Platforms with embedded CKB-VM artifacts expected under
 * `packages/cli/native/<platform>-<arch>/` in a published CLI layout.
 *
 * Keep in sync with `packages/cli/native/SUPPORTED.md`.
 */
export const SUPPORTED_NATIVE_PLATFORMS = ["linux-x64", "darwin-arm64"] as const;

export type SupportedNativePlatform = (typeof SUPPORTED_NATIVE_PLATFORMS)[number];

export function isSupportedNativePlatform(key: string): key is SupportedNativePlatform {
  return (SUPPORTED_NATIVE_PLATFORMS as readonly string[]).includes(key);
}
