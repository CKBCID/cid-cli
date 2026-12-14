import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import koffi from "koffi";
import { CliError } from "../util.js";
import {
  isSupportedNativePlatform,
  SUPPORTED_NATIVE_PLATFORMS,
} from "./native-platforms.js";

export { isSupportedNativePlatform, SUPPORTED_NATIVE_PLATFORMS };

/** npm / Node platform key used under `packages/cli/native/<platform>/`. */
export function nativePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

export function nativeLibFileName(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "libssri_ckb_vm.dylib";
    case "win32":
      return "ssri_ckb_vm.dll";
    default:
      return "libssri_ckb_vm.so";
  }
}

/** Candidate locations for the in-process CKB-VM cdylib (platform-specific first). */
export function nativeSsriLibCandidates(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const key = nativePlatformKey(platform, arch);
  const name = nativeLibFileName(platform);
  const dirs = [
    join(here, "native", key),
    join(here, "..", "native", key),
    join(here, "..", "..", "native", key),
    // Legacy flat layout (same-host build only) — keep as last resort.
    join(here, "native"),
    join(here, "..", "native"),
    join(here, "..", "..", "native"),
    join(here, "..", "..", "..", "ssri-ckb-vm", "target", "release"),
    join(here, "..", "..", "..", "ssri-ckb-vm", "target", "debug"),
  ];
  return dirs.map((dir) => join(dir, name));
}

export function resolveNativeSsriLib(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  return nativeSsriLibCandidates(platform, arch).find((p) => existsSync(p));
}

type SsriCall = (
  elf: Buffer,
  elfLen: number,
  method: string,
  stdin: Buffer,
  stdinLen: number,
  out: Buffer,
  outLen: bigint[],
  err: Buffer,
  errLen: number,
) => number;

let cached: { path: string; call: SsriCall } | undefined;

function loadSsriCall(): SsriCall {
  const key = nativePlatformKey();
  const libPath = resolveNativeSsriLib();
  if (!libPath) {
    const supported = SUPPORTED_NATIVE_PLATFORMS.join(", ");
    const hint = isSupportedNativePlatform(key)
      ? `This platform is supported (${supported}); the published layout is missing native/${key}/${nativeLibFileName()}.`
      : `Supported platforms: ${supported}. Rebuild on a supported host or ship a matching native/${key}/ artifact.`;
    throw new CliError(
      `embedded CKB-VM library not found for ${key} (expected packages/cli/native/${key}/${nativeLibFileName()}). ${hint}`,
    );
  }
  if (cached?.path === libPath) {
    return cached.call;
  }
  const lib = koffi.load(libPath);
  const call = lib.func("cid_ssri_call", "int", [
    "uint8_t *",
    "size_t",
    "str",
    "uint8_t *",
    "size_t",
    "uint8_t *",
    koffi.inout(koffi.pointer("size_t")),
    "char *",
    "size_t",
  ]) as SsriCall;
  cached = { path: libPath, call };
  return call;
}

/** Execute an SSRI method in-process with CKB-VM (stdin → guest, stdout → return). */
export function runEmbeddedCkbVm(opts: {
  elf: Uint8Array;
  method: string;
  stdin: Uint8Array;
}): Uint8Array {
  const cidSsriCall = loadSsriCall();
  const elf = Buffer.from(opts.elf);
  const stdin = Buffer.from(opts.stdin);
  const cap = Math.max(64 * 1024, stdin.length * 4, 1024);
  const out = Buffer.alloc(cap);
  const err = Buffer.alloc(4096);
  const outLen = [BigInt(cap)];
  const rc = cidSsriCall(
    elf,
    elf.length,
    opts.method,
    stdin,
    stdin.length,
    out,
    outLen,
    err,
    err.length,
  );
  if (rc !== 0) {
    const end = err.indexOf(0);
    const message = err.subarray(0, end === -1 ? err.length : end).toString("utf8");
    throw new CliError(`embedded CKB-VM failed for ${opts.method}: ${message || `rc=${rc}`}`);
  }
  const n = Number(outLen[0] ?? 0);
  return new Uint8Array(out.subarray(0, n));
}
