/** CID args version encoded in CidEntry.version (protocol dual-write). */
export const CID_VERSION = 0 as const;

/** Process Type Hash prefix length (blake2b script hash). */
export const PROCESS_TYPE_HASH_LEN = 32 as const;

/** Built-in TYPE_ID code hash: 25 zero bytes + ASCII "TYPE_ID" (no NUL). */
export const TYPE_ID_CODE_HASH = Uint8Array.from([
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x54, 0x59, 0x50, 0x45, 0x5f, 0x49, 0x44,
]);

export const SCRIPT_HASH_TYPE = {
  data: 0,
  type: 1,
  data1: 2,
  data2: 4,
} as const;

export type ScriptHashTypeName = keyof typeof SCRIPT_HASH_TYPE;
export type ScriptHashTypeByte = (typeof SCRIPT_HASH_TYPE)[ScriptHashTypeName];

export interface CkbScript {
  codeHash: Uint8Array;
  hashType: ScriptHashTypeByte;
  args: Uint8Array;
}

/** Opaque intention payload bytes. CID core does not interpret these. */
export interface Payload {
  data: Uint8Array;
}

export interface CidEntry {
  version: number;
  userLock: CkbScript;
  payload: Payload;
}

export interface CidArgs {
  /** Process state cell TYPE_ID script hash (instance identity). */
  processTypeHash: Uint8Array;
  entry: CidEntry;
}

export type CodecError =
  | { kind: "too_short" }
  | { kind: "decode"; message: string }
  | { kind: "encode"; message: string }
  | { kind: "version"; version: number };

export function isTypeIdScript(codeHash: Uint8Array, hashType: number): boolean {
  if (hashType !== SCRIPT_HASH_TYPE.type || codeHash.length !== 32) {
    return false;
  }
  for (let i = 0; i < 32; i += 1) {
    if (codeHash[i] !== TYPE_ID_CODE_HASH[i]) {
      return false;
    }
  }
  return true;
}
