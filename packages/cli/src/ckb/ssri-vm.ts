import { readFileSync } from "node:fs";
import { utils } from "@ckb-lumos/base";
import { bytesToHex, hexToBytes } from "@ckb-cid/intention";
import { runEmbeddedCkbVm } from "./native-ssri.js";

/**
 * In-process SSRI CKB-VM host, matching `cid-process-executor`:
 * - `vm_version` syscall returns `u64::MAX` (SSRI mode)
 * - `argv[0]` is hex of the first 8 bytes of CKB blake2b(method path)
 * - stdin is the method payload (`instance_salt` for `Process.init_state`)
 * - stdout is the method return (state cell data only)
 *
 * Production always uses the embedded CKB-VM cdylib. Tests may inject a runner.
 */
export const SSRI_VM_VERSION = 2n ** 64n - 1n;
export const PROCESS_INIT_STATE = "Process.init_state";

export interface SsriRunRequest {
  elf: Uint8Array;
  method: string;
  stdin: Uint8Array;
}

export type SsriRunner = (req: SsriRunRequest) => Promise<Uint8Array> | Uint8Array;

let injectedRunner: SsriRunner | undefined;

export function setSsriRunner(runner: SsriRunner | undefined): void {
  injectedRunner = runner;
}

/** argv[0] as expected by cinnabar `ssri_methods!` / cid-process-executor. */
export function ssriMethodArgv0(methodPath: string): string {
  const hash = utils.ckbHash(new TextEncoder().encode(methodPath));
  return hash.slice(2, 18).toLowerCase();
}

export async function executeSsriMethod(req: SsriRunRequest): Promise<Uint8Array> {
  if (injectedRunner) {
    return injectedRunner(req);
  }
  return runEmbeddedCkbVm(req);
}

export async function executeProcessInitState(
  elf: Uint8Array,
  instanceSalt: Uint8Array,
): Promise<Uint8Array> {
  return executeSsriMethod({
    elf,
    method: PROCESS_INIT_STATE,
    stdin: instanceSalt,
  });
}

export function loadElfBytes(path: string): Uint8Array {
  return new Uint8Array(readFileSync(path));
}

export function hexData(bytes: Uint8Array): string {
  return bytesToHex(bytes);
}

export function saltBytes(hexOrRaw: string | Uint8Array): Uint8Array {
  if (typeof hexOrRaw !== "string") {
    return hexOrRaw;
  }
  const trimmed = hexOrRaw.trim();
  if (!trimmed) {
    return new Uint8Array();
  }
  if (trimmed.startsWith("0x") || trimmed.startsWith("0X") || /^[0-9a-fA-F]+$/.test(trimmed)) {
    const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed : `0x${trimmed}`;
    return hexToBytes(hex);
  }
  return new TextEncoder().encode(trimmed);
}

export function randomSalt(bytes = 16): Uint8Array {
  const out = new Uint8Array(bytes);
  crypto.getRandomValues(out);
  return out;
}
