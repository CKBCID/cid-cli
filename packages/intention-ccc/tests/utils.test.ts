import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import {
  toCccHex,
  toCkbScript,
  fromCkbScript,
  occupiedCapacity,
  isStandardXUdt,
  decodeXUdtAmount,
  encodeXUdtAmount,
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
  });

  describe("occupiedCapacity", () => {
    it("calculates capacity for empty-data cell using CCC occupiedSize", () => {
      const lock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaabb",
      });

      const capacity = occupiedCapacity(lock, undefined, 0);
      // 8 (capacity field) + lock.occupiedSize (33 + 2) = 8 + 35 = 43
      expect(capacity).toBe(43n);
    });

    it("calculates capacity for xUDT cell using CCC occupiedSize", () => {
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
      // 8 + lock.occupiedSize (33+0) + type.occupiedSize (33+4) + 16 = 8 + 33 + 37 + 16 = 94
      expect(capacity).toBe(94n);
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

    it("decodes zero amount", () => {
      const zero = encodeXUdtAmount(0n);
      expect(Array.from(zero)).toEqual(Array(16).fill(0));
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
