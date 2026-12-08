/**
 * Spore blindbox Intention payload plugin.
 *
 * Matches CKBCID/cid-spore-blindbox `BlindboxPayload`:
 * molecule_table({ beneficiary: Script, box_out_point: BoxOutPoint })
 *
 * Note: `BoxOutPoint` is a molecule **table** (serde_molecule default), not the
 * blockchain.mol OutPoint **struct**.
 */

import {
  assembleTable,
  bytesToHex,
  decodeScript,
  disassembleTable,
  encodeByte32,
  encodeScript,
  encodeU32,
  hexToBytes,
  readU32Le,
  scriptFromJson,
  scriptToJson,
  type CkbScript,
  type ScriptJson,
} from "@ckb-cid/intention";

export const PLUGIN_ID = "blindbox" as const;

export interface BoxOutPoint {
  txHash: Uint8Array;
  index: number;
}

export interface BlindboxPayload {
  beneficiary: CkbScript;
  boxOutPoint: BoxOutPoint;
}

export interface BoxOutPointJson {
  tx_hash?: string;
  txHash?: string;
  index: number | string;
}

export interface BlindboxPayloadJson {
  beneficiary: ScriptJson;
  box_out_point?: BoxOutPointJson;
  boxOutPoint?: BoxOutPointJson;
}

export function encodeBoxOutPoint(op: BoxOutPoint): Uint8Array {
  if (op.txHash.length !== 32) {
    throw new Error("box_out_point.tx_hash must be 32 bytes");
  }
  if (!Number.isInteger(op.index) || op.index < 0 || op.index > 0xffffffff) {
    throw new Error(`box_out_point.index out of range: ${op.index}`);
  }
  return assembleTable([encodeByte32(op.txHash), encodeU32(op.index)]);
}

export function decodeBoxOutPoint(bytes: Uint8Array): BoxOutPoint {
  const fields = disassembleTable(bytes);
  if (fields.length !== 2) {
    throw new Error(`BoxOutPoint table expected 2 fields, got ${fields.length}`);
  }
  const txHash = fields[0]!;
  const indexField = fields[1]!;
  if (txHash.length !== 32) {
    throw new Error("BoxOutPoint.tx_hash must be 32 bytes");
  }
  if (indexField.length !== 4) {
    throw new Error("BoxOutPoint.index must be 4 bytes");
  }
  return {
    txHash: new Uint8Array(txHash),
    index: readU32Le(indexField, 0),
  };
}

/** Encode BlindboxPayload as molecule table bytes for CidEntry.payload.data. */
export function encodeBlindboxPayload(payload: BlindboxPayload): Uint8Array {
  return assembleTable([encodeScript(payload.beneficiary), encodeBoxOutPoint(payload.boxOutPoint)]);
}

export function decodeBlindboxPayload(bytes: Uint8Array): BlindboxPayload {
  const fields = disassembleTable(bytes);
  if (fields.length !== 2) {
    throw new Error(`BlindboxPayload table expected 2 fields, got ${fields.length}`);
  }
  return {
    beneficiary: decodeScript(fields[0]!),
    boxOutPoint: decodeBoxOutPoint(fields[1]!),
  };
}

function parseIndex(value: number | string): number {
  if (typeof value === "number") {
    return value;
  }
  if (value.startsWith("0x") || value.startsWith("0X")) {
    return Number.parseInt(value.slice(2), 16);
  }
  return Number.parseInt(value, 10);
}

export function blindboxPayloadFromJson(json: BlindboxPayloadJson): BlindboxPayload {
  const opJson = json.box_out_point ?? json.boxOutPoint;
  if (!opJson) {
    throw new Error("blindbox payload requires box_out_point");
  }
  const txHashHex = opJson.tx_hash ?? opJson.txHash;
  if (!txHashHex) {
    throw new Error("box_out_point requires tx_hash");
  }
  const txHash = hexToBytes(txHashHex);
  if (txHash.length !== 32) {
    throw new Error("box_out_point.tx_hash must be 32 bytes");
  }
  return {
    beneficiary: scriptFromJson(json.beneficiary),
    boxOutPoint: {
      txHash,
      index: parseIndex(opJson.index),
    },
  };
}

export function blindboxPayloadToJson(payload: BlindboxPayload): {
  beneficiary: ReturnType<typeof scriptToJson>;
  box_out_point: { tx_hash: string; index: number };
} {
  return {
    beneficiary: scriptToJson(payload.beneficiary),
    box_out_point: {
      tx_hash: bytesToHex(payload.boxOutPoint.txHash),
      index: payload.boxOutPoint.index,
    },
  };
}

export function encodeBlindboxPayloadHex(payload: BlindboxPayload): string {
  return bytesToHex(encodeBlindboxPayload(payload));
}
