import { bytesToHex, hexToBytes } from "@ckb-cid/intention";
import { CliError } from "../util.js";

const HASH_TYPE_BYTE: Record<string, number> = {
  data: 0,
  type: 1,
  data1: 2,
  data2: 4,
};

/** `cid_code_hash[32] || cid_hash_type[1] || instance_salt[0..]`. */
export function encodeProcessLockArgs(input: {
  cidCodeHash: string;
  cidHashType: string | number;
  instanceSalt: Uint8Array;
}): string {
  const code = hexToBytes(input.cidCodeHash);
  if (code.length !== 32) {
    throw new CliError("cidLock.codeHash must be 32 bytes");
  }
  const ht =
    typeof input.cidHashType === "number"
      ? input.cidHashType
      : HASH_TYPE_BYTE[input.cidHashType];
  if (ht === undefined || ![0, 1, 2, 4].includes(ht)) {
    throw new CliError(`unsupported CID hash_type: ${String(input.cidHashType)}`);
  }
  const out = new Uint8Array(33 + input.instanceSalt.length);
  out.set(code, 0);
  out[32] = ht;
  out.set(input.instanceSalt, 33);
  return bytesToHex(out);
}

