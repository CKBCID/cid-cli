import { bytesToHex, hexToBytes } from "./hex.js";
import {
  assembleFixVecBytes,
  assembleTable,
  disassembleFixVecBytes,
  disassembleTable,
  encodeByte,
  encodeByte32,
} from "./molecule.js";
import type { CkbScript, ScriptHashTypeByte, ScriptHashTypeName } from "./types.js";
import { SCRIPT_HASH_TYPE } from "./types.js";

export function encodeScript(script: CkbScript): Uint8Array {
  return assembleTable([
    encodeByte32(script.codeHash),
    encodeByte(script.hashType),
    assembleFixVecBytes(script.args),
  ]);
}

export function decodeScript(bytes: Uint8Array): CkbScript {
  const fields = disassembleTable(bytes);
  if (fields.length !== 3) {
    throw new Error(`Script table expected 3 fields, got ${fields.length}`);
  }
  const codeHash = fields[0]!;
  const hashTypeField = fields[1]!;
  const argsField = fields[2]!;
  if (codeHash.length !== 32) {
    throw new Error("Script.code_hash must be 32 bytes");
  }
  if (hashTypeField.length !== 1) {
    throw new Error("Script.hash_type must be 1 byte");
  }
  return {
    codeHash: new Uint8Array(codeHash),
    hashType: hashTypeField[0]! as ScriptHashTypeByte,
    args: disassembleFixVecBytes(argsField),
  };
}

export function parseHashType(input: string | number): ScriptHashTypeByte {
  if (typeof input === "number") {
    if (
      input === SCRIPT_HASH_TYPE.data ||
      input === SCRIPT_HASH_TYPE.type ||
      input === SCRIPT_HASH_TYPE.data1 ||
      input === SCRIPT_HASH_TYPE.data2
    ) {
      return input;
    }
    throw new Error(`unsupported hash_type byte: ${input}`);
  }
  const key = input.toLowerCase() as ScriptHashTypeName;
  if (key in SCRIPT_HASH_TYPE) {
    return SCRIPT_HASH_TYPE[key];
  }
  if (/^\d+$/.test(input)) {
    return parseHashType(Number(input));
  }
  throw new Error(`unsupported hash_type: ${input}`);
}

export function hashTypeName(byte: ScriptHashTypeByte): ScriptHashTypeName {
  switch (byte) {
    case 0:
      return "data";
    case 1:
      return "type";
    case 2:
      return "data1";
    case 4:
      return "data2";
    default:
      throw new Error(`unknown hash_type byte: ${byte}`);
  }
}

export interface ScriptJson {
  code_hash?: string;
  codeHash?: string;
  hash_type?: string | number;
  hashType?: string | number;
  args: string;
}

export function scriptFromJson(json: ScriptJson): CkbScript {
  const codeHashHex = json.code_hash ?? json.codeHash;
  if (!codeHashHex) {
    throw new Error("script requires code_hash");
  }
  const hashTypeRaw = json.hash_type ?? json.hashType;
  if (hashTypeRaw === undefined) {
    throw new Error("script requires hash_type");
  }
  const codeHash = hexToBytes(codeHashHex);
  if (codeHash.length !== 32) {
    throw new Error("script code_hash must be 32 bytes");
  }
  return {
    codeHash,
    hashType: parseHashType(hashTypeRaw),
    args: hexToBytes(json.args ?? "0x"),
  };
}

export function scriptToJson(script: CkbScript): {
  code_hash: string;
  hash_type: ScriptHashTypeName;
  args: string;
} {
  return {
    code_hash: bytesToHex(script.codeHash),
    hash_type: hashTypeName(script.hashType),
    args: bytesToHex(script.args),
  };
}
