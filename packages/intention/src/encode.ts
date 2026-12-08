import { assertByte32, bytesToHex } from "./hex.js";
import {
  assembleFixVecBytes,
  assembleTable,
  disassembleFixVecBytes,
  disassembleTable,
  encodeByte,
} from "./molecule.js";
import { decodeScript, encodeScript } from "./script.js";
import {
  CID_VERSION,
  PROCESS_TYPE_HASH_LEN,
  type CidArgs,
  type CidEntry,
  type CkbScript,
  type Payload,
} from "./types.js";

export function encodePayload(payload: Payload): Uint8Array {
  return assembleTable([assembleFixVecBytes(payload.data)]);
}

export function decodePayload(bytes: Uint8Array): Payload {
  const fields = disassembleTable(bytes);
  if (fields.length !== 1) {
    throw new Error(`Payload table expected 1 field, got ${fields.length}`);
  }
  return { data: disassembleFixVecBytes(fields[0]!) };
}

export function encodeCidEntry(entry: CidEntry): Uint8Array {
  return assembleTable([
    encodeByte(entry.version),
    encodeScript(entry.userLock),
    encodePayload(entry.payload),
  ]);
}

export function decodeCidEntry(bytes: Uint8Array): CidEntry {
  const fields = disassembleTable(bytes);
  if (fields.length !== 3) {
    throw new Error(`CidEntry table expected 3 fields, got ${fields.length}`);
  }
  const versionField = fields[0]!;
  if (versionField.length !== 1) {
    throw new Error("CidEntry.version must be 1 byte");
  }
  return {
    version: versionField[0]!,
    userLock: decodeScript(fields[1]!),
    payload: decodePayload(fields[2]!),
  };
}

/**
 * Encode CID lock args:
 * `process_type_hash[32] || molecule_table(CidEntry { version, user_lock, payload })`
 *
 * `process_type_hash` is the Process state cell TYPE_ID script hash.
 */
export function encodeCidArgs(args: CidArgs): Uint8Array {
  assertByte32(args.processTypeHash, "process_type_hash");
  const body = encodeCidEntry(args.entry);
  const out = new Uint8Array(PROCESS_TYPE_HASH_LEN + body.length);
  out.set(args.processTypeHash, 0);
  out.set(body, PROCESS_TYPE_HASH_LEN);
  return out;
}

export function decodeCidArgs(bytes: Uint8Array): CidArgs {
  if (bytes.length < PROCESS_TYPE_HASH_LEN) {
    throw new Error("CID lock args too short");
  }
  const processTypeHash = bytes.subarray(0, PROCESS_TYPE_HASH_LEN);
  const entry = decodeCidEntry(bytes.subarray(PROCESS_TYPE_HASH_LEN));
  if (entry.version !== CID_VERSION) {
    throw new Error(`unsupported CID version: ${entry.version}`);
  }
  return {
    processTypeHash: new Uint8Array(processTypeHash),
    entry,
  };
}

export function createCidArgs(input: {
  processTypeHash: Uint8Array;
  userLock: CkbScript;
  /** Opaque plugin payload bytes (already molecule-encoded by the plugin). */
  payloadData: Uint8Array;
  version?: number;
}): CidArgs {
  assertByte32(input.processTypeHash, "process_type_hash");
  return {
    processTypeHash: input.processTypeHash,
    entry: {
      version: input.version ?? CID_VERSION,
      userLock: input.userLock,
      payload: { data: input.payloadData },
    },
  };
}

export function encodeCidArgsHex(args: CidArgs): string {
  return bytesToHex(encodeCidArgs(args));
}
