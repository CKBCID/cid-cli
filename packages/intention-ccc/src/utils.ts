import { ccc } from "@ckb-ccc/core";
import { hexToBytes } from "@ckb-cid/intention";
import type { CidLockConfig } from "./types.js";

/**
 * Default testnet CID lock configuration (Type ID reference).
 * code_hash = 0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326
 */
export const DEFAULT_TESTNET_CID_LOCK: CidLockConfig = {
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
  hashType: "type",
};

/**
 * Convert hex string to CCC Hex type.
 * Accepts a leading `0x` / `0X` or a bare hex payload. Always emits lowercase
 * `0x` — CCC 1.24 rejects an uppercase `0X` prefix.
 */
export function toCccHex(hex: string): ccc.Hex {
  const body = hex.replace(/^0x/i, "");
  return ccc.hexFrom(`0x${body}`);
}

/**
 * Convert CCC Script to intention package CkbScript.
 */
export function toCkbScript(script: ccc.ScriptLike): {
  codeHash: Uint8Array;
  hashType: 0 | 1 | 2 | 4;
  args: Uint8Array;
} {
  const s = ccc.Script.from(script);
  let hashType: 0 | 1 | 2 | 4;
  if (s.hashType === "type") {
    hashType = 1;
  } else if (s.hashType === "data") {
    hashType = 0;
  } else if (s.hashType === "data1") {
    hashType = 2;
  } else if (s.hashType === "data2") {
    hashType = 4;
  } else {
    throw new Error(`Unknown hashType: ${s.hashType}`);
  }
  return {
    codeHash: hexToBytes(s.codeHash),
    hashType,
    args: ccc.bytesFrom(s.args),
  };
}

/**
 * Embedded User Lock hash_type bytes accepted when decoding CID args.
 * Molecule decode may leave an arbitrary byte; only these map to CKB script
 * hash types. Byte 4 (`data2`) is valid on read; sendIntention still rejects it.
 */
export const VALID_EMBEDDED_USER_LOCK_HASH_TYPES = new Set([0, 1, 2, 4]);

/**
 * Throw if `hashType` is not a known embedded User Lock hash-type byte.
 * Used so getIntention / discovery / reclaim agree on malformed CID args.
 */
export function assertValidEmbeddedUserLockHashType(hashType: number): void {
  if (!VALID_EMBEDDED_USER_LOCK_HASH_TYPES.has(hashType)) {
    throw new Error(
      `Invalid embedded User Lock hash_type byte: ${hashType} (expected 0/1/2/4 for data/type/data1/data2)`,
    );
  }
}

/**
 * Convert intention package CkbScript to CCC Script.
 */
export function fromCkbScript(script: {
  codeHash: Uint8Array | string;
  hashType: number;
  args: Uint8Array | string;
}): ccc.Script {
  const codeHash =
    typeof script.codeHash === "string" ? script.codeHash : ccc.hexFrom(script.codeHash);
  const args = typeof script.args === "string" ? script.args : ccc.hexFrom(script.args);

  assertValidEmbeddedUserLockHashType(script.hashType);

  let hashType: "data" | "type" | "data1" | "data2";
  if (script.hashType === 0) {
    hashType = "data";
  } else if (script.hashType === 1) {
    hashType = "type";
  } else if (script.hashType === 2) {
    hashType = "data1";
  } else {
    // 4 — validated above
    hashType = "data2";
  }

  return ccc.Script.from({
    codeHash,
    hashType,
    args,
  });
}

/**
 * Calculate occupied capacity for a cell in shannons using CCC's occupiedSize.
 * CKB cell occupied bytes: 8 (capacity field) + lock.occupiedSize + (type?.occupiedSize ?? 0) + data.length
 * Script.occupiedSize = 33 + args.length (not 1+32+4+args as that counts the length field twice)
 * Returns shannons (bytes * 10^8), matching CCC's fixedPointFrom conversion.
 */
export function occupiedCapacity(
  lock: ccc.ScriptLike,
  type: ccc.ScriptLike | undefined,
  dataBytes: number,
): bigint {
  const lockScript = ccc.Script.from(lock);
  const typeScript = type ? ccc.Script.from(type) : undefined;
  
  // Use CCC's occupiedSize: 33 + args.length per script
  const lockSize = lockScript.occupiedSize;
  const typeSize = typeScript ? typeScript.occupiedSize : 0;
  
  const occupiedBytes = 8 + lockSize + typeSize + dataBytes;
  
  // Convert bytes to shannons (1 byte = 10^8 shannons = 1 CKB)
  return ccc.fixedPointFrom(occupiedBytes);
}

/**
 * Standard xUDT code hash (data1).
 */
export const XUDT_CODE_HASH = "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95";

/** TYPE_ID script hash of the CKB testnet xUDT code Cell. */
export const XUDT_TESTNET_TYPE_HASH = "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb";

/** Match CID's deployment identities. Individual token policy belongs to the Process. */
export function isStandardXUdt(typeScript: ccc.ScriptLike): boolean {
  const script = ccc.Script.from(typeScript);
  const code = script.codeHash.toLowerCase();
  return (
    (script.hashType === "data1" && code === XUDT_CODE_HASH) ||
    (script.hashType === "type" && code === XUDT_TESTNET_TYPE_HASH)
  );
}

function knownXUdtMatchesToken(
  known: { codeHash: string; hashType: string },
  script: ccc.Script,
): boolean {
  return (
    known.codeHash.toLowerCase() === script.codeHash.toLowerCase() &&
    known.hashType === script.hashType
  );
}

/**
 * True when a live code cell can execute `script`.
 * Data1 matches the cell data hash; TYPE_ID matches the cell's type script hash.
 * The official testnet xUDT cell satisfies both identities.
 */
export function xUdtCellSatisfiesScript(
  cell: { outputData?: ccc.HexLike; cellOutput?: { type?: ccc.ScriptLike | null } },
  typeScript: ccc.ScriptLike,
): boolean {
  const script = ccc.Script.from(typeScript);
  if (script.hashType === "data1") {
    return ccc.hashCkb(cell.outputData ?? "0x").toLowerCase() === script.codeHash.toLowerCase();
  }
  if (script.hashType === "type") {
    const type = cell.cellOutput?.type;
    if (!type) {
      return false;
    }
    return ccc.Script.from(type).hash().toLowerCase() === script.codeHash.toLowerCase();
  }
  return false;
}

function xUdtDepMismatchError(
  script: ccc.Script,
  known: { codeHash: string; hashType: string },
): Error {
  return new Error(
    `xUDT type script ${script.codeHash} (${script.hashType}) is not satisfied by this client's XUdt deployment ${known.codeHash} (${known.hashType})`,
  );
}

/**
 * Attach the xUDT code dep for `typeScript`.
 *
 * CCC `KnownScript.XUdt` is network-specific: public testnet clients expose the
 * TYPE_ID deployment, while public mainnet clients expose Data1. The official
 * testnet xUDT code cell satisfies both identities, so Data1 tokens remain
 * valid on a public testnet client. Resolve the client's XUdt cell deps and
 * require each live code cell to satisfy the token script. Reject tokens whose
 * identity is not satisfied by that deployment (for example testnet TYPE_ID
 * xUDT on a mainnet Data1-only cell).
 */
export async function addMatchingXUdtCellDep(
  tx: ccc.Transaction,
  client: ccc.Client,
  typeScript: ccc.ScriptLike,
): Promise<void> {
  const script = ccc.Script.from(typeScript);
  if (!isStandardXUdt(script)) {
    throw new Error(
      `xUDT Intention must use official xUDT code hash ${XUDT_CODE_HASH} with hash_type data1 or testnet ${XUDT_TESTNET_TYPE_HASH} with hash_type type`,
    );
  }
  const known = await client.getKnownScript(ccc.KnownScript.XUdt);
  if (knownXUdtMatchesToken(known, script)) {
    await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
    return;
  }

  const resolved = await client.getCellDeps(known.cellDeps);
  if (resolved.length === 0) {
    throw xUdtDepMismatchError(script, known);
  }
  for (const dep of resolved) {
    if (dep.depType !== "code") {
      throw xUdtDepMismatchError(script, known);
    }
    const cell = await client.getCellLive(dep.outPoint, true);
    if (!cell || !xUdtCellSatisfiesScript(cell, script)) {
      throw xUdtDepMismatchError(script, known);
    }
  }
  tx.addCellDeps(...resolved);
}

/**
 * Minimum nonzero xUDT amount accepted when creating or encoding Intention amounts.
 */
export const XUDT_AMOUNT_MIN = 1n;

/**
 * Maximum xUDT amount (unsigned 128-bit).
 */
export const XUDT_AMOUNT_MAX = (1n << 128n) - 1n;

/**
 * Assert an xUDT amount is in the unsigned 128-bit nonzero range [1, 2^128 - 1].
 */
export function assertXUdtAmount(amount: bigint): void {
  if (amount < XUDT_AMOUNT_MIN || amount > XUDT_AMOUNT_MAX) {
    throw new Error(
      `xUDT amount out of range: must satisfy ${XUDT_AMOUNT_MIN} <= amount <= 2^128-1, got ${amount}`,
    );
  }
}

/**
 * Decode xUDT amount from cell data (16-byte little-endian u128).
 */
export function decodeXUdtAmount(data: Uint8Array): bigint {
  if (data.length < 16) {
    throw new Error(`xUDT data too short: ${data.length} bytes`);
  }
  let amount = 0n;
  for (let i = 0; i < 16; i++) {
    amount |= BigInt(data[i]) << BigInt(i * 8);
  }
  return amount;
}

/**
 * Encode an unsigned 128-bit amount (including 0) to 16-byte little-endian u128.
 * Rejects negatives and values that would wrap past 2^128 - 1.
 * For creating new Intentions prefer {@link encodeXUdtAmount} (nonzero).
 */
export function encodeXUdtAmountRaw(amount: bigint): Uint8Array {
  if (amount < 0n || amount > XUDT_AMOUNT_MAX) {
    throw new Error(
      `xUDT amount out of range: must satisfy 0 <= amount <= 2^128-1, got ${amount}`,
    );
  }
  const data = new Uint8Array(16);
  let remaining = amount;
  for (let i = 0; i < 16; i++) {
    data[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return data;
}

/**
 * Encode xUDT amount to 16-byte little-endian u128 for creating Intentions.
 * Requires `1 <= amount <= 2^128 - 1` (rejects 0, negatives, and values that would wrap).
 */
export function encodeXUdtAmount(amount: bigint): Uint8Array {
  assertXUdtAmount(amount);
  return encodeXUdtAmountRaw(amount);
}

/**
 * Protocol constants.
 */
export const MAX_REFUND_FEE = 1_000_000n; // 0.01 CKB in shannons
