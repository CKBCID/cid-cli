import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import {
  toCccHex,
  toCkbScript,
  fromCkbScript,
  occupiedCapacity,
  isStandardXUdt,
  xUdtCellSatisfiesScript,
  decodeXUdtAmount,
  encodeXUdtAmount,
  encodeXUdtAmountRaw,
  XUDT_CODE_HASH,
  DEFAULT_TESTNET_CID_LOCK,
} from "../src/utils.js";
import { SCRIPT_HASH_TYPE } from "@ckb-cid/intention";

describe("@ckb-cid/intention-ccc utils", () => {
  describe("toCccHex", () => {
    it("converts hex string with 0x prefix", () => {
      const hex = toCccHex("0xabcd");
      expect(hex).toBe("0xabcd");
    });

    it("converts hex string without 0x prefix", () => {
      const hex = toCccHex("abcd");
      expect(hex).toBe("0xabcd");
    });

    it("normalizes an uppercase 0X prefix for CCC hexFrom", () => {
      const body = "42".repeat(32);
      expect(toCccHex(`0X${body}`)).toBe(`0x${body}`);
      expect(toCccHex(`0x${body}`)).toBe(`0x${body}`);
    });
  });

  describe("script conversion", () => {
    it("converts CCC Script to CkbScript", () => {
      const cccScript = ccc.Script.from({
        codeHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
        hashType: "type",
        args: "0xaabb",
      });

      const ckbScript = toCkbScript(cccScript);
      expect(ckbScript.hashType).toBe(SCRIPT_HASH_TYPE.type);
      expect(Array.from(ckbScript.codeHash)).toEqual(Array(32).fill(0x11));
      expect(Array.from(ckbScript.args)).toEqual([0xaa, 0xbb]);
    });

    it("converts CkbScript to CCC Script", () => {
      const ckbScript = {
        codeHash: new Uint8Array(32).fill(0x22),
        hashType: SCRIPT_HASH_TYPE.type,
        args: new Uint8Array([0xcc, 0xdd]),
      };

      const cccScript = fromCkbScript(ckbScript);
      expect(cccScript.hashType).toBe("type");
      expect(cccScript.codeHash).toBe("0x2222222222222222222222222222222222222222222222222222222222222222");
      expect(cccScript.args).toBe("0xccdd");
    });

    it("roundtrips CCC Script through CkbScript", () => {
      const original = ccc.Script.from({
        codeHash: "0xabababababababababababababababababababababababababababababababab",
        hashType: "data1",
        args: "0x01020304",
      });

      const ckb = toCkbScript(original);
      const restored = fromCkbScript(ckb);
      expect(restored.hash()).toBe(original.hash());
    });

    it("supports data2 hashType (4)", () => {
      const cccScript = ccc.Script.from({
        codeHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
        hashType: "data2",
        args: "0xaabb",
      });

      const ckbScript = toCkbScript(cccScript);
      expect(ckbScript.hashType).toBe(4);

      const restored = fromCkbScript(ckbScript);
      expect(restored.hashType).toBe("data2");
      expect(restored.hash()).toBe(cccScript.hash());
    });

    it("converts all hashTypes correctly both directions", () => {
      const hashTypes: Array<["data" | "type" | "data1" | "data2", 0 | 1 | 2 | 4]> = [
        ["data", 0],
        ["type", 1],
        ["data1", 2],
        ["data2", 4],
      ];

      for (const [cccType, numericType] of hashTypes) {
        const cccScript = ccc.Script.from({
          codeHash: "0x" + "ff".repeat(32),
          hashType: cccType,
          args: "0x1234",
        });

        const ckbScript = toCkbScript(cccScript);
        expect(ckbScript.hashType).toBe(numericType);

        const restored = fromCkbScript(ckbScript);
        expect(restored.hashType).toBe(cccType);
        expect(restored.hash()).toBe(cccScript.hash());
      }
    });
  });

  describe("occupiedCapacity", () => {
    it("returns shannons, not bytes - empty-data cell", () => {
      const lock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaabb",
      });

      const capacity = occupiedCapacity(lock, undefined, 0);
      // 8 (capacity field) + lock.occupiedSize (33 + 2) = 43 bytes
      // 43 bytes * 10^8 = 4300000000 shannons = 43 CKB
      expect(capacity).toBe(4300000000n);
      
      // Verify it matches CCC's own conversion
      const occupiedBytes = 8 + 33 + 2;
      expect(capacity).toBe(ccc.fixedPointFrom(occupiedBytes));
    });

    it("returns shannons, not bytes - xUDT cell", () => {
      const lock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });

      const typeScript = ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0xaabbccdd",
      });

      const capacity = occupiedCapacity(lock, typeScript, 16);
      // 8 + lock.occupiedSize (33+0) + type.occupiedSize (33+4) + 16 = 94 bytes
      // 94 bytes * 10^8 = 9400000000 shannons = 94 CKB
      expect(capacity).toBe(9400000000n);
      
      // Verify it matches CCC's own conversion
      const occupiedBytes = 8 + 33 + 37 + 16;
      expect(capacity).toBe(ccc.fixedPointFrom(occupiedBytes));
    });

    it("realistic Intention cell capacity", () => {
      // Typical Intention lock args: 32 bytes process type hash + ~50 bytes CID entry
      const intentionLock = ccc.Script.from({
        codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
        hashType: "type",
        args: "0x" + "42".repeat(32) + "00".repeat(50),
      });

      const payloadBytes = 100;
      const capacity = occupiedCapacity(intentionLock, undefined, payloadBytes);
      
      // 8 + (33 + 82) + 100 = 223 bytes
      // 223 * 10^8 = 22300000000 shannons = 223 CKB
      expect(capacity).toBe(22300000000n);
      expect(capacity).toBeGreaterThan(100_00000000n); // > 100 CKB
      expect(capacity).toBeLessThan(300_00000000n); // < 300 CKB
    });
  });

  describe("xUDT helpers", () => {
    it("identifies standard xUDT script", () => {
      const xudtScript = ccc.Script.from({
        codeHash: XUDT_CODE_HASH,
        hashType: "data1",
        args: "0x1234",
      });
      expect(isStandardXUdt(xudtScript)).toBe(true);
    });

    it("requires the exact testnet xUDT Type deployment", () => {
      const codeHash = "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb";
      const args = "0x" + "aa".repeat(32);
      expect(isStandardXUdt({ codeHash, hashType: "type", args })).toBe(true);
      for (const hashType of ["data", "data1", "data2"] as const) {
        expect(isStandardXUdt({ codeHash, hashType, args })).toBe(false);
      }
      expect(isStandardXUdt({ codeHash: XUDT_CODE_HASH, hashType: "type", args })).toBe(false);
    });

    it("matches Data1 by cell data hash and TYPE_ID by type script hash", () => {
      const data1 = { codeHash: XUDT_CODE_HASH, hashType: "data1" as const, args: "0x1234" };
      const typeId = {
        codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
        hashType: "type" as const,
        args: "0x1234",
      };
      expect(xUdtCellSatisfiesScript({ outputData: "0x" }, data1)).toBe(false);
      expect(
        xUdtCellSatisfiesScript(
          { outputData: "0x", cellOutput: { type: null } },
          typeId,
        ),
      ).toBe(false);
    });

    it("rejects non-xUDT script", () => {
      const otherScript = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });
      expect(isStandardXUdt(otherScript)).toBe(false);
    });

    it("encodes and decodes xUDT amount", () => {
      const amount = 123456789012345678901234567890n;
      const encoded = encodeXUdtAmount(amount);
      expect(encoded.length).toBe(16);
      const decoded = decodeXUdtAmount(encoded);
      expect(decoded).toBe(amount);
    });

    it("encodes max u128 amount", () => {
      const max = (1n << 128n) - 1n;
      const encoded = encodeXUdtAmount(max);
      expect(decodeXUdtAmount(encoded)).toBe(max);
    });

    it("rejects zero, negative, and overflowing amounts on encode (create path)", () => {
      expect(() => encodeXUdtAmount(0n)).toThrow("xUDT amount out of range");
      expect(() => encodeXUdtAmount(-1n)).toThrow("xUDT amount out of range");
      expect(() => encodeXUdtAmount((1n << 128n) + 1n)).toThrow("xUDT amount out of range");
      expect(() => encodeXUdtAmount(1n << 128n)).toThrow("xUDT amount out of range");
    });

    it("encodeXUdtAmountRaw allows zero but still rejects negatives and overflow", () => {
      const zero = encodeXUdtAmountRaw(0n);
      expect(Array.from(zero)).toEqual(Array(16).fill(0));
      expect(decodeXUdtAmount(zero)).toBe(0n);
      expect(() => encodeXUdtAmountRaw(-1n)).toThrow("xUDT amount out of range");
      expect(() => encodeXUdtAmountRaw(1n << 128n)).toThrow("xUDT amount out of range");
    });

    it("decodes zero amount from on-chain data without encoding", () => {
      const zero = new Uint8Array(16);
      expect(decodeXUdtAmount(zero)).toBe(0n);
    });

    it("throws on short xUDT data", () => {
      expect(() => decodeXUdtAmount(new Uint8Array(8))).toThrow("xUDT data too short");
    });
  });

  describe("constants", () => {
    it("exports testnet CID lock config", () => {
      expect(DEFAULT_TESTNET_CID_LOCK.codeHash).toBe(
        "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
      );
      expect(DEFAULT_TESTNET_CID_LOCK.hashType).toBe("type");
    });
  });
});
