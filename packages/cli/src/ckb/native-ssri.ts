import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import koffi from "koffi";
import { CliError } from "../util.js";

function nativeLibNames(): string[] {
  switch (process.platform) {
    case "darwin":
      return ["libssri_ckb_vm.dylib"];
    case "win32":
      return ["ssri_ckb_vm.dll"];
    default:
      return ["libssri_ckb_vm.so"];
  }
}

/** Candidate locations for the in-process CKB-VM cdylib. */
export function nativeSsriLibCandidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const names = nativeLibNames();
  const dirs = [
    join(here, "native"),
    join(here, "..", "native"),
    join(here, "..", "..", "native"),
    join(here, "..", "..", "..", "ssri-ckb-vm", "target", "release"),
    join(here, "..", "..", "..", "ssri-ckb-vm", "target", "debug"),
  ];
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of names) {
      out.push(join(dir, name));
    }
  }
  return out;
}

export function resolveNativeSsriLib(): string | undefined {
  return nativeSsriLibCandidates().find((p) => existsSync(p));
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
  const libPath = resolveNativeSsriLib();
  if (!libPath) {
    throw new CliError(
      "embedded CKB-VM library not found (packages/cli/native). Build @ckb-cid/ssri-ckb-vm.",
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
