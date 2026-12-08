import { describe, expect, it } from "vitest";
import {
  CID_VERSION,
  createCidArgs,
  decodeCidArgs,
  encodeCidArgs,
  encodeScript,
  hexToBytes,
  SCRIPT_HASH_TYPE,
  TYPE_ID_CODE_HASH,
} from "../src/index.js";

/** Golden vectors from serde_molecule (CKBCID protocol layout). */
const GOLDEN = {
  script:
    "39000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304",
  lockArgs:
    "0000000000000000000000000000000000000000000000000000000000000042c9000000100000001100000048000000003700000010000000300000003100000011111111111111111111111111111111111111111111111111111111111111110102000000aabb810000000800000075000000750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000",
};

describe("@ckb-cid/intention encode", () => {
  it("matches serde_molecule Script table encoding", () => {
    const script = {
      codeHash: new Uint8Array(32).fill(0xab),
      hashType: SCRIPT_HASH_TYPE.type,
      args: Uint8Array.from([0x01, 0x02, 0x03, 0x04]),
    };
    const hex = Buffer.from(encodeScript(script)).toString("hex");
    expect(hex).toBe(GOLDEN.script);
  });

  it("encodes lock args for documented blindbox fixture", () => {
    const processTypeHash = new Uint8Array(32);
    processTypeHash[31] = 0x42;

    // Blindbox payload bytes (plugin output) embedded as CidEntry.payload.data
    const blindboxPayload = hexToBytes(
      "0x750000000c0000004500000039000000100000003000000031000000abababababababababababababababababababababababababababababababab010400000001020304300000000c0000002c000000cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd07000000",
    );

    const args = createCidArgs({
      processTypeHash,
      userLock: {
        codeHash: new Uint8Array(32).fill(0x11),
        hashType: SCRIPT_HASH_TYPE.type,
        args: Uint8Array.from([0xaa, 0xbb]),
      },
      payloadData: blindboxPayload,
    });

    expect(args.entry.version).toBe(CID_VERSION);
    const encoded = encodeCidArgs(args);
    expect(Buffer.from(encoded).toString("hex")).toBe(GOLDEN.lockArgs);

    const decoded = decodeCidArgs(encoded);
    expect(decoded.processTypeHash).toEqual(processTypeHash);
    expect(decoded.entry.version).toBe(0);
    expect(decoded.entry.userLock.hashType).toBe(1);
    expect(Array.from(decoded.entry.userLock.args)).toEqual([0xaa, 0xbb]);
    expect(decoded.entry.payload.data).toEqual(blindboxPayload);
  });

  it("exposes TYPE_ID code hash as 25 zeros + ASCII TYPE_ID", () => {
    const ascii = Buffer.from(TYPE_ID_CODE_HASH.slice(25)).toString("ascii");
    expect(ascii).toBe("TYPE_ID");
    expect(TYPE_ID_CODE_HASH[24]).toBe(0);
  });
});
