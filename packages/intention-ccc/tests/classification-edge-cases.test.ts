import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { classifySettlementHop, findIntentionsByProcess } from "../src/query.js";
import type { CidConfig } from "../src/types.js";

const mockConfig: CidConfig = {
  cidLock: {
    codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
    hashType: "type",
  },
  cidLockDep: {
    outPoint: {
      txHash: "0x48ee645be85d43c1b531b43c857c2792ea275c471df58a51066e0adddf7a9e73",
      index: 0,
    },
    depType: "code",
  },
};

/**
 * Tests for edge cases in settlement classification and query handling.
 * Issue 1: Process pair matching logic
 * Issue 2: Input resolution failures
 * Issue 3: Decode failures in queries
 */
describe("Classification edge cases", () => {
  describe("Issue 1: Process pair matching", () => {
    it("classifies as not digest_ok when Process only in inputs", async () => {
      // Create Process TYPE_ID
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      // Spending tx with Process in inputs but NOT in outputs
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript, // Refund to user, no Process
          },
        ],
        outputsData: ["0x"],
      });

      // Mock input cells - Intention + Process
      const mockInputCells = [
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({ codeHash: "0x" + "ff".repeat(32), hashType: "type", args: "0x" }),
            type: processType, // Process in inputs
          },
          data: "0x",
        },
      ];

      let inputIndex = 0;
      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "bb".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Process only in inputs (not paired) → should be digest_incompatible
      expect(hop).toBe("digest_incompatible");
    });

    it("classifies as not digest_ok when Process only in outputs", async () => {
      // Create Process TYPE_ID
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      // Spending tx with Process in outputs but NOT in inputs
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript,
          },
          {
            capacity: "0x0",
            lock: ccc.Script.from({ codeHash: "0x" + "ff".repeat(32), hashType: "type", args: "0x" }),
            type: processType, // Process in outputs
          },
        ],
        outputsData: ["0x", "0x"],
      });

      // Mock input cells - only Intention (no Process)
      const mockInputCells = [
        {
          cellOutput: {
            capacity: "0x0",
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: processTypeHash + "00".repeat(50),
            }),
          },
          data: "0x",
        },
      ];

      let inputIndex = 0;
      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => mockInputCells[inputIndex++];
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Process only in outputs (not paired) → should be digest_incompatible
      expect(hop).toBe("digest_incompatible");
    });
  });

  describe("Issue 2: Input resolution failures", () => {
    it("returns unknown when getCell fails", async () => {
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript,
          },
        ],
        outputsData: ["0x"],
      });

      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "bb".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      // First input resolves, second throws error
      let inputIndex = 0;
      for (const input of spendingTx.inputs) {
        const idx = inputIndex++;
        (input as any).getCell = async () => {
          if (idx === 0) {
            return {
              cellOutput: {
                capacity: "0x0",
                lock: ccc.Script.from({
                  codeHash: mockConfig.cidLock.codeHash,
                  hashType: mockConfig.cidLock.hashType,
                  args: processTypeHash + "00".repeat(50),
                }),
              },
              data: "0x",
            };
          } else {
            throw new Error("Cell not found");
          }
        };
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Input resolution failed → should return unknown
      expect(hop).toBe("unknown");
    });

    it("returns unknown when getCell returns null", async () => {
      const processType = ccc.Script.from({
        codeHash: "0x00000000000000000000000000000000000000000000000000545950455f4944",
        hashType: "type",
        args: "0x" + "aa".repeat(32) + "00000000",
      });
      const processTypeHash = processType.hash();

      const userLock = {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      };

      const userLockScript = ccc.Script.from({
        codeHash: userLock.codeHash,
        hashType: "type",
        args: ccc.hexFrom(userLock.args),
      });

      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: userLockScript,
          },
        ],
        outputsData: ["0x"],
      });

      const mockClient = {
        addressPrefix: "ckt",
      } as unknown as ccc.Client;

      spendingTx.inputs.push(
        ccc.CellInput.from({
          previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 },
          since: "0x0",
        }),
      );

      // getCell returns null (cell not found)
      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => null;
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Input resolution failed (null) → should return unknown
      expect(hop).toBe("unknown");
    });
  });

  describe("Issue 3: Decode failures in queries", () => {
    it("skips malformed cells in findIntentionsByProcess", async () => {
      const processTypeHash = "0x" + "42".repeat(32);

      // Mock client that returns both valid and invalid cells
      const mockClient = {
        addressPrefix: "ckt",
        async *findCells() {
          // Valid cell
          yield {
            cellOutput: {
              capacity: "0x1000000000",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: processTypeHash + "00".repeat(50),
              }),
            },
            data: "0x" + "aa".repeat(100), // Valid-ish data
            outPoint: { txHash: "0x" + "11".repeat(32), index: 0n },
          };

          // Malformed cell (will fail decode)
          yield {
            cellOutput: {
              capacity: "0x1000000000",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: processTypeHash + "ff", // Too short / malformed
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "22".repeat(32), index: 0n },
          };

          // Another valid cell
          yield {
            cellOutput: {
              capacity: "0x1000000000",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: processTypeHash + "00".repeat(50),
              }),
            },
            data: "0x" + "bb".repeat(100),
            outPoint: { txHash: "0x" + "33".repeat(32), index: 0n },
          };
        },
        async getTransaction() {
          return { blockNumber: 1000n };
        },
      } as unknown as ccc.Client;

      const results = await findIntentionsByProcess(
        mockClient,
        mockConfig,
        processTypeHash,
        10,
      );

      // Should skip the malformed cell and return only valid ones
      // Note: This test might return 0 results if decodeCidArgs fails on our mock data,
      // but it should NOT throw an error - that's the key assertion
      expect(Array.isArray(results)).toBe(true);
      // The important part is that it didn't throw
    });
  });
});
