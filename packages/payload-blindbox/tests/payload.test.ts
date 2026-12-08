import { createCidArgs, encodeCidArgs, SCRIPT_HASH_TYPE } from "@ckb-cid/intention";
import { describe, expect, it } from "vitest";
import {
  decodeBlindboxPayload,
  encodeBlindboxPayload,
  type BlindboxPayload,
} from "../src/index.js";

const GOLDEN_PAYLOAD =
  "750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000";

const GOLDEN_LOCK_ARGS =
  "0000000000000000000000000000000000000000000000000000000000000042c9000000100000001100000048000000003700000010000000300000003100000011111111111111111111111111111111111111111111111111111111111111110102000000aabb810000000800000075000000750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000";

function fixturePayload(): BlindboxPayload {
  return {
    beneficiary: {
      codeHash: new Uint8Array(32).fill(0xab),
      hashType: SCRIPT_HASH_TYPE.type,
      args: Uint8Array.from([0x01, 0x02, 0x03, 0x04]),
    },
    boxOutPoint: {
      txHash: new Uint8Array(32).fill(0xcd),
      index: 7,
    },
  };
}

describe("@ckb-cid/payload-blindbox", () => {
  it("matches serde_molecule BlindboxPayload encoding", () => {
    const encoded = encodeBlindboxPayload(fixturePayload());
    expect(Buffer.from(encoded).toString("hex")).toBe(GOLDEN_PAYLOAD);
  });

  it("round-trips beneficiary and box OutPoint fields", () => {
    const original = fixturePayload();
    const decoded = decodeBlindboxPayload(encodeBlindboxPayload(original));
    expect(decoded.beneficiary.hashType).toBe(original.beneficiary.hashType);
    expect(Array.from(decoded.beneficiary.args)).toEqual([1, 2, 3, 4]);
    expect(Array.from(decoded.beneficiary.codeHash)).toEqual(Array.from(original.beneficiary.codeHash));
    expect(decoded.boxOutPoint.index).toBe(7);
    expect(Array.from(decoded.boxOutPoint.txHash)).toEqual(Array.from(original.boxOutPoint.txHash));
  });

  it("produces documented CID lock-args when composed with @ckb-cid/intention", () => {
    const processTypeHash = new Uint8Array(32);
    processTypeHash[31] = 0x42;
    const payloadData = encodeBlindboxPayload(fixturePayload());
    const lockArgs = encodeCidArgs(
      createCidArgs({
        processTypeHash,
        userLock: {
          codeHash: new Uint8Array(32).fill(0x11),
          hashType: SCRIPT_HASH_TYPE.type,
          args: Uint8Array.from([0xaa, 0xbb]),
        },
        payloadData,
      }),
    );
    expect(Buffer.from(lockArgs).toString("hex")).toBe(GOLDEN_LOCK_ARGS);
  });
});
