import { describe, expect, it } from "vitest";
import type { Cell, CellDep, HexString, Script } from "@ckb-lumos/base";
import { blockchain } from "@ckb-lumos/base";
import { key } from "@ckb-lumos/hd";
import { initializeConfig, predefined } from "@ckb-lumos/config-manager";
import { hexToBytes } from "@ckb-cid/intention";
import {
  buildSignedIntentionSkeleton,
  signIntentionSkeleton,
} from "../src/ckb/intention-tx.js";

initializeConfig(predefined.AGGRON4);

const PRIVKEY = ("0x" + "11".repeat(32)) as HexString;
const pub = key.privateToPublic(PRIVKEY);
const args = key.publicKeyToBlake160(pub);
const secp = predefined.AGGRON4.SCRIPTS.SECP256K1_BLAKE160!;

const userLock: Script = {
  codeHash: secp.CODE_HASH,
  hashType: secp.HASH_TYPE,
  args,
};

const intentionLock: Script = {
  codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
  hashType: "type",
  args: "0x" + "ab".repeat(80),
};

function fundingCell(capacity: bigint, index: string): Cell {
  return {
    cellOutput: {
      capacity: `0x${capacity.toString(16)}`,
      lock: userLock,
    },
    data: "0x",
    outPoint: {
      txHash: "0x" + "22".repeat(32),
      index,
    },
  };
}

const cellDeps: CellDep[] = [
  {
    outPoint: { txHash: secp.TX_HASH, index: secp.INDEX },
    depType: secp.DEP_TYPE,
  },
];

describe("secp256k1 sighash-all signing", () => {
  it("signs the sighash-all message, not the raw transaction hash", () => {
    const inputs = [fundingCell(1_000_00000000n, "0x0")];
    const intentionCapacity = 200_00000000n;
    const fee = 100000n;
    const changeCapacity = 1_000_00000000n - intentionCapacity - fee;

    const { skeleton, message, rawTxHash } = buildSignedIntentionSkeleton({
      inputs,
      intentionLock,
      intentionCapacity,
      changeLock: userLock,
      changeCapacity,
      cellDeps,
    });

    expect(message).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(rawTxHash).toMatch(/^0x[0-9a-fA-F]{64}$/);
    expect(message).not.toBe(rawTxHash);

    const tx = signIntentionSkeleton(skeleton, PRIVKEY);
    const packed = blockchain.WitnessArgs.unpack(hexToBytes(tx.witnesses[0]!));
    expect(packed.lock).toBeDefined();
    const sig = packed.lock as HexString;
    expect(sig.length).toBe(2 + 65 * 2);

    // Signing the raw tx hash alone (previous bug) yields a different signature.
    const wrongSig = key.signRecoverable(rawTxHash, PRIVKEY);
    expect(sig).not.toBe(wrongSig);

    // Correct message signature matches what we sealed into the witness.
    expect(sig).toBe(key.signRecoverable(message, PRIVKEY));
    expect(key.publicKeyToBlake160(pub)).toBe(args);
  });

  it("prepares a WitnessArgs lock placeholder before hashing", () => {
    const inputs = [fundingCell(1_000_00000000n, "0x0")];
    const { message, rawTxHash, skeleton } = buildSignedIntentionSkeleton({
      inputs,
      intentionLock,
      intentionCapacity: 200_00000000n,
      changeLock: userLock,
      changeCapacity: 799_99900000n,
      cellDeps,
    });

    expect(message).not.toBe(rawTxHash);
    expect(skeleton.get("signingEntries").size).toBe(1);
    const witness0 = skeleton.get("witnesses").get(0)!;
    const args0 = blockchain.WitnessArgs.unpack(hexToBytes(witness0));
    expect(args0.lock).toBe("0x" + "00".repeat(65));
  });
});
