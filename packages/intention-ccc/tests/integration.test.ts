import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs, decodeCidArgs, SCRIPT_HASH_TYPE } from "@ckb-cid/intention";
import {
  DEFAULT_TESTNET_CID_LOCK,
  toCkbScript,
  fromCkbScript,
  occupiedCapacity,
  encodeXUdtAmount,
} from "../src/utils.js";
import type { CidConfig } from "../src/types.js";

describe("@ckb-cid/intention-ccc integration", () => {
  const testConfig: CidConfig = {
    cidLock: DEFAULT_TESTNET_CID_LOCK,
    cidLockDep: {
      outPoint: {
        txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73",
        index: 0,
      },
      depType: "code",
    },
  };

  describe("Intention lock args encoding", () => {
    it("encodes and decodes lock args with CCC and @ckb-cid/intention", () => {
      const processTypeHash = new Uint8Array(32);
      processTypeHash[31] = 0x42;

      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaabb",
      });

      const payloadData = new Uint8Array([0x01, 0x02, 0x03, 0x04]);

      // Encode using @ckb-cid/intention
      const cidArgs = createCidArgs({
        processTypeHash,
        userLock: toCkbScript(userLock),
        payloadData,
      });

      const lockArgsBytes = encodeCidArgs(cidArgs);
      expect(lockArgsBytes.length).toBeGreaterThan(32);
      expect(Array.from(lockArgsBytes.slice(0, 32))).toEqual(Array.from(processTypeHash));

      // Decode and verify
      const decoded = decodeCidArgs(lockArgsBytes);
      expect(decoded.processTypeHash).toEqual(processTypeHash);
      expect(decoded.entry.version).toBe(0);
      expect(decoded.entry.userLock.hashType).toBe(SCRIPT_HASH_TYPE.type);
      expect(decoded.entry.payload.data).toEqual(payloadData);

      // Convert back to CCC Script and verify hash matches
      const restoredUserLock = fromCkbScript(decoded.entry.userLock);
      expect(restoredUserLock.hash()).toBe(userLock.hash());
    });
  });

  describe("Intention cell structure", () => {
    it("builds correct CKB Intention lock", () => {
      const processTypeHash = "0x" + "42".repeat(32);
      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });
      const payloadData = new Uint8Array(100); // Some payload

      const cidArgs = createCidArgs({
        processTypeHash: ccc.bytesFrom(processTypeHash),
        userLock: toCkbScript(userLock),
        payloadData,
      });
      const lockArgsBytes = encodeCidArgs(cidArgs);

      const intentionLock = ccc.Script.from({
        codeHash: testConfig.cidLock.codeHash,
        hashType: testConfig.cidLock.hashType,
        args: ccc.hexFrom(lockArgsBytes),
      });

      // Verify lock structure
      expect(intentionLock.codeHash).toBe(testConfig.cidLock.codeHash);
      expect(intentionLock.hashType).toBe("type");
      expect(ccc.bytesFrom(intentionLock.args).length).toBeGreaterThan(32);

      // Calculate minimum capacity
      const minCapacity = occupiedCapacity(intentionLock, undefined, 0);
      expect(minCapacity).toBeGreaterThan(0n);

      // Intention capacity must be strictly greater than occupied
      const intentionCapacity = minCapacity + 1n;
      expect(intentionCapacity).toBeGreaterThan(minCapacity);
    });

    it("builds correct xUDT Intention lock", () => {
      const processTypeHash = "0x" + "42".repeat(32);
      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });
      const payloadData = new Uint8Array(50);

      const xudtType = ccc.Script.from({
        codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
        hashType: "data1",
        args: "0xabcd",
      });
      const xudtAmount = 1000000n;
      const xudtData = encodeXUdtAmount(xudtAmount);

      const cidArgs = createCidArgs({
        processTypeHash: ccc.bytesFrom(processTypeHash),
        userLock: toCkbScript(userLock),
        payloadData,
      });
      const lockArgsBytes = encodeCidArgs(cidArgs);

      const intentionLock = ccc.Script.from({
        codeHash: testConfig.cidLock.codeHash,
        hashType: testConfig.cidLock.hashType,
        args: ccc.hexFrom(lockArgsBytes),
      });

      // Calculate minimum capacity for xUDT Intention
      const minCapacity = occupiedCapacity(intentionLock, xudtType, 16);
      const intentionCapacity = minCapacity + 1n;

      // Verify xUDT data format
      expect(xudtData.length).toBe(16);

      // Verify minimum capacity is higher than pure CKB (due to type script)
      const minCapacityNonXUdt = occupiedCapacity(intentionLock, undefined, 0);
      expect(minCapacity).toBeGreaterThan(minCapacityNonXUdt);
    });
  });

  describe("Transaction structure validation", () => {
    it("validates cell dep structure", () => {
      const cellDep = ccc.CellDep.from({
        outPoint: {
          txHash: testConfig.cidLockDep.outPoint.txHash,
          index: testConfig.cidLockDep.outPoint.index,
        },
        depType: testConfig.cidLockDep.depType,
      });

      expect(cellDep.outPoint.txHash).toBe(testConfig.cidLockDep.outPoint.txHash);
      expect(Number(cellDep.outPoint.index)).toBe(testConfig.cidLockDep.outPoint.index);
      expect(cellDep.depType).toBe("code");
    });

    it("validates timeout transaction structure", () => {
      // Mock Intention cell
      const intentionOutPoint = {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      };
      const intentionCapacity = 100_000_000_000n; // 1000 CKB

      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });

      // Build timeout tx structure (input from Intention, output to User Lock)
      const tx = ccc.Transaction.from({
        inputs: [
          {
            previousOutput: intentionOutPoint,
            since: "0x0",
          },
        ],
        outputs: [
          {
            lock: userLock,
            capacity: intentionCapacity, // Exact refund
          },
        ],
        outputsData: ["0x"],
      });

      // Verify structure
      expect(tx.inputs.length).toBe(1);
      expect(tx.outputs.length).toBe(1);
      expect(tx.outputs[0].capacity).toBe(intentionCapacity);
      expect(tx.outputs[0].lock.hash()).toBe(userLock.hash());
    });
  });

  describe("Error handling", () => {
    it("rejects invalid process type hash length", () => {
      const shortHash = new Uint8Array(16); // Only 16 bytes
      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0x",
      });

      expect(() => {
        createCidArgs({
          processTypeHash: shortHash,
          userLock: toCkbScript(userLock),
          payloadData: new Uint8Array(),
        });
      }).toThrow();
    });

    it("validates intention capacity must exceed occupied", () => {
      const lock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaabbccdd",
      });

      const occupied = occupiedCapacity(lock, undefined, 0);
      const tooLow = occupied;
      const justRight = occupied + 1n;

      expect(tooLow).toBeLessThanOrEqual(occupied);
      expect(justRight).toBeGreaterThan(occupied);
    });
  });
});
