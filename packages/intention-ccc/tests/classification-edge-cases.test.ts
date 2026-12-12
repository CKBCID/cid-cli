import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { classifySettlementHop, findIntentionsByProcess, findIntentionsByUser } from "../src/query.js";
import type { CidConfig } from "../src/types.js";

// Helper to create valid CID lock args using @ckb-cid/intention encoder
async function createValidCidArgs(
  processTypeHash: string,
  userLockArgs: string,
  payloadData: Uint8Array,
): Promise<Uint8Array> {
  const { encodeCidArgs } = await import("@ckb-cid/intention");
  return encodeCidArgs({
    processTypeHash: new Uint8Array(ccc.bytesFrom(processTypeHash)),
    entry: {
      version: 0,
      userLock: {
        codeHash: new Uint8Array(ccc.bytesFrom("0x" + "11".repeat(32))),
        hashType: 1,
        args: new Uint8Array(ccc.bytesFrom(userLockArgs)),
      },
      payload: { data: payloadData }, // Payload is { data: Uint8Array }
    },
  });
}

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
    it("throws error when getCell fails (network error)", async () => {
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

      // Input resolution error should propagate (not return "unknown")
      await expect(
        classifySettlementHop(mockClient, spendingTx, userLock, processTypeHash)
      ).rejects.toThrow("Cell not found");
    });

    it("returns unknown when spending tx matches none of the three hop patterns", async () => {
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

      const otherLockScript = ccc.Script.from({
        codeHash: "0x" + "22".repeat(32),
        hashType: "type",
        args: "0xccdd",
      });

      // Create a spending tx that doesn't match any pattern:
      // - No Process pair (not digest_ok)
      // - User Lock NOT in outputs (not digest_incompatible or timeout_burn)
      const spendingTx = ccc.Transaction.from({
        inputs: [],
        outputs: [
          {
            capacity: "0x0",
            lock: otherLockScript, // Different lock, not user lock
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

      // Mock getCell to return a cell with neither user lock nor process type
      for (const input of spendingTx.inputs) {
        (input as any).getCell = async () => ({
          cellOutput: {
            capacity: "0x0",
            lock: otherLockScript,
          },
          data: "0x",
        });
      }

      const hop = await classifySettlementHop(
        mockClient,
        spendingTx,
        userLock,
        processTypeHash,
      );

      // Matches none of digest_ok/digest_incompatible/timeout_burn → fallback "unknown"
      expect(hop).toBe("unknown");
    });
  });

  describe("Issue 3: Decode failures in queries", () => {
    it("findIntentionsByProcess skips malformed cells and returns valid ones", async () => {
      const processTypeHash = "0x" + "42".repeat(32);

      // Create valid CID lock args
      const validArgs1 = await createValidCidArgs(
        processTypeHash,
        "0xaa",
        new Uint8Array([0x01, 0x02, 0x03]),
      );
      const validArgs2 = await createValidCidArgs(
        processTypeHash,
        "0xbb",
        new Uint8Array([0x04, 0x05, 0x06]),
      );
      const validArgs3 = await createValidCidArgs(
        processTypeHash,
        "0xcc",
        new Uint8Array([0x07, 0x08, 0x09]),
      );

      let cellsScanned = 0;
      const mockClient = {
        addressPrefix: "ckt",
        async *findCells() {
          // Valid cell 1
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs1),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "11".repeat(32), index: 0n },
          };

          // Malformed cell (too short)
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: processTypeHash + "ff", // 33 bytes, no valid CID entry
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "22".repeat(32), index: 0n },
          };

          // Valid cell 2
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs2),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "33".repeat(32), index: 0n },
          };

          // Malformed cell (invalid molecule)
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: processTypeHash + "ffff" + "00".repeat(50), // Invalid molecule
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "44".repeat(32), index: 0n },
          };

          // Valid cell 3
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs3),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "55".repeat(32), index: 0n },
          };
        },
        async getTransaction() {
          return { status: "committed", blockNumber: 1000n };
        },
        async getCellLive() {
          // Bare confirmation: outpoint is still live (decode uses findCells cell)
          return { live: true };
        },
      } as unknown as ccc.Client;

      const results = await findIntentionsByProcess(
        mockClient,
        mockConfig,
        processTypeHash,
        10,
      );

      // Should have scanned 5 cells (3 valid, 2 malformed)
      expect(cellsScanned).toBe(5);

      // Should return 3 valid cells, skipping 2 malformed
      expect(results.length).toBe(3);
      expect(results[0].processTypeHash).toBe(processTypeHash);
      expect(results[0].payload).toEqual(new Uint8Array([0x01, 0x02, 0x03]));
      expect(results[1].payload).toEqual(new Uint8Array([0x04, 0x05, 0x06]));
      expect(results[2].payload).toEqual(new Uint8Array([0x07, 0x08, 0x09]));
    });

    it("findIntentionsByUser skips malformed cells and returns valid ones", async () => {
      const processTypeHash = "0x" + "42".repeat(32);
      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaa",
      });

      // Create valid CID lock args for different processes
      const validArgs1 = await createValidCidArgs(
        processTypeHash,
        "0xaa",
        new Uint8Array([0x01, 0x02]),
      );
      const validArgs2 = await createValidCidArgs(
        "0x" + "99".repeat(32), // Different process
        "0xaa",
        new Uint8Array([0x03, 0x04]),
      );

      let cellsScanned = 0;
      const mockClient = {
        addressPrefix: "ckt",
        async *findCells() {
          // Valid cell 1
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs1),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "11".repeat(32), index: 0n },
          };

          // Malformed cell
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: "0x" + "11".repeat(32) + "ff", // Malformed
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "22".repeat(32), index: 0n },
          };

          // Valid cell 2
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs2),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "33".repeat(32), index: 0n },
          };
        },
        async getTransaction() {
          return { status: "committed", blockNumber: 1000n };
        },
        async getCellLive() {
          // Bare confirmation: outpoint is still live (decode uses findCells cell)
          return { live: true };
        },
      } as unknown as ccc.Client;

      const results = await findIntentionsByUser(
        mockClient,
        mockConfig,
        userLock,
        10,
      );

      // Should have scanned 3 cells (2 valid, 1 malformed)
      expect(cellsScanned).toBe(3);

      // Should return 2 valid cells, skipping malformed
      expect(results.length).toBe(2);
      expect(results[0].processTypeHash).toBe(processTypeHash);
      expect(results[0].payload).toEqual(new Uint8Array([0x01, 0x02]));
      expect(results[1].processTypeHash).toBe("0x" + "99".repeat(32));
      expect(results[1].payload).toEqual(new Uint8Array([0x03, 0x04]));
    });

    it("findIntentionsByProcess limit bounds results with malformed cells interleaved", async () => {
      const processTypeHash = "0x" + "42".repeat(32);

      // Create 4 valid CID lock args
      const validArgs = await Promise.all([
        createValidCidArgs(processTypeHash, "0x01", new Uint8Array([0x01])),
        createValidCidArgs(processTypeHash, "0x02", new Uint8Array([0x02])),
        createValidCidArgs(processTypeHash, "0x03", new Uint8Array([0x03])),
        createValidCidArgs(processTypeHash, "0x04", new Uint8Array([0x04])),
      ]);

      let cellsScanned = 0;
      const mockClient = {
        addressPrefix: "ckt",
        async *findCells() {
          // Pattern: valid, malformed, valid, malformed, valid, malformed, valid
          for (let i = 0; i < 4; i++) {
            // Valid cell
            cellsScanned++;
            yield {
              cellOutput: {
                capacity: "0x3b9aca00",
                lock: ccc.Script.from({
                  codeHash: mockConfig.cidLock.codeHash,
                  hashType: mockConfig.cidLock.hashType,
                  args: ccc.hexFrom(validArgs[i]),
                }),
              },
              data: "0x",
              outPoint: { txHash: "0x" + (i * 2).toString(16).padStart(2, "0").repeat(32), index: 0n },
            };

            // Malformed cell
            if (i < 3) {
              cellsScanned++;
              yield {
                cellOutput: {
                  capacity: "0x3b9aca00",
                  lock: ccc.Script.from({
                    codeHash: mockConfig.cidLock.codeHash,
                    hashType: mockConfig.cidLock.hashType,
                    args: processTypeHash + "ff", // Malformed
                  }),
                },
                data: "0x",
                outPoint: { txHash: "0x" + (i * 2 + 1).toString(16).padStart(2, "0").repeat(32), index: 0n },
              };
            }
          }
        },
        async getTransaction() {
          return { status: "committed", blockNumber: 1000n };
        },
        async getCellLive() {
          // Bare confirmation: outpoint is still live (decode uses findCells cell)
          return { live: true };
        },
      } as unknown as ccc.Client;

      // Request limit of 2 valid results
      const results = await findIntentionsByProcess(
        mockClient,
        mockConfig,
        processTypeHash,
        2,
      );

      // Should stop after getting 2 valid results
      // Pattern: valid1, malformed, valid2, [stop]
      // So scanned = 3 cells (2 valid + 1 malformed)
      expect(cellsScanned).toBe(3);
      expect(results.length).toBe(2);
      expect(results[0].payload).toEqual(new Uint8Array([0x01]));
      expect(results[1].payload).toEqual(new Uint8Array([0x02]));
    });

    it("findIntentionsByUser limit bounds results with malformed cells interleaved", async () => {
      const userLock = ccc.Script.from({
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        args: "0xaa",
      });

      // Create 3 valid CID lock args
      const validArgs = await Promise.all([
        createValidCidArgs("0x" + "11".repeat(32), "0xaa", new Uint8Array([0x11])),
        createValidCidArgs("0x" + "22".repeat(32), "0xaa", new Uint8Array([0x22])),
        createValidCidArgs("0x" + "33".repeat(32), "0xaa", new Uint8Array([0x33])),
      ]);

      let cellsScanned = 0;
      const mockClient = {
        addressPrefix: "ckt",
        async *findCells() {
          // Pattern: malformed, valid, valid, malformed, valid
          // Malformed
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: "0x" + "ff".repeat(33), // Malformed
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "00".repeat(32), index: 0n },
          };

          // Valid 1
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs[0]),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "11".repeat(32), index: 0n },
          };

          // Valid 2
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs[1]),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "22".repeat(32), index: 0n },
          };

          // Malformed
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: "0x" + "ff".repeat(33), // Malformed
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "33".repeat(32), index: 0n },
          };

          // Valid 3
          cellsScanned++;
          yield {
            cellOutput: {
              capacity: "0x3b9aca00",
              lock: ccc.Script.from({
                codeHash: mockConfig.cidLock.codeHash,
                hashType: mockConfig.cidLock.hashType,
                args: ccc.hexFrom(validArgs[2]),
              }),
            },
            data: "0x",
            outPoint: { txHash: "0x" + "44".repeat(32), index: 0n },
          };
        },
        async getTransaction() {
          return { status: "committed", blockNumber: 1000n };
        },
        async getCellLive() {
          // Bare confirmation: outpoint is still live (decode uses findCells cell)
          return { live: true };
        },
      } as unknown as ccc.Client;

      // Request limit of 2 valid results
      const results = await findIntentionsByUser(
        mockClient,
        mockConfig,
        userLock,
        2,
      );

      // Should stop after getting 2 valid results
      // Pattern: malformed, valid1, valid2, [stop]
      // So scanned = 3 cells (1 malformed + 2 valid)
      expect(cellsScanned).toBe(3);
      expect(results.length).toBe(2);
      expect(results[0].payload).toEqual(new Uint8Array([0x11]));
      expect(results[1].payload).toEqual(new Uint8Array([0x22]));
    });
  });
});
