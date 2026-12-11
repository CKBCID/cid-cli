import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { reclaimTimeout } from "../src/timeout.js";
import type { CidConfig, IntentionCell } from "../src/types.js";

// Mock config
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

describe("reclaimTimeout header deps", () => {
  it("adds both pack and judge header deps", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n; // 11000 blocks later (> 10800 timeout)

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const mockClient = {
      addressPrefix: "ckt",
      async getTransaction(txHash: string) {
        return {
          transaction: ccc.Transaction.from({}),
          status: "committed",
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return {
          number: judgeHeight,
          hash: "0x" + "ff".repeat(32),
        } as ccc.ClientBlockHeader;
      },
      async getHeaderByNumber(height: bigint) {
        if (height === packHeight) {
          return {
            number: packHeight,
            hash: "0x" + "aa".repeat(32),
          } as ccc.ClientBlockHeader;
        } else if (height === judgeHeight) {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        }
        return undefined;
      },
      async getKnownScript() {
        return {
          cellDeps: [],
        };
      },
    } as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0xaabb",
          }),
        };
      },
      async sendTransaction(tx: ccc.Transaction) {
        // Verify that both headers are added
        expect(tx.headerDeps.length).toBe(2);
        expect(tx.headerDeps[0]).toBe("0x" + "aa".repeat(32)); // Pack header
        expect(tx.headerDeps[1]).toBe("0x" + "ff".repeat(32)); // Judge header
        
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    // Mock transaction completion methods
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue();

    const result = await reclaimTimeout(mockSigner, mockConfig, mockIntention);
    expect(result.txHash).toBe("0x" + "bb".repeat(32));
  });

  it("rejects timeout before TIMEOUT_BLOCKS", async () => {
    const packHeight = 1000n;
    const judgeHeight = 11000n; // Only 10000 blocks (< 10800 required)

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const mockClient = {
      addressPrefix: "ckt",
      async getTransaction() {
        return {
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return {
          number: judgeHeight,
        };
      },
    } as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0xaabb",
          }),
        };
      },
    } as unknown as ccc.Signer;

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow("Timeout not reached");
  });

  it("includes extraCellDeps in transaction", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;

    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "aa".repeat(32),
        index: 0,
      },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payload: new Uint8Array([1, 2, 3, 4]),
      capacity: 100_000_000_000n,
      status: "live",
    };

    const customCellDep = {
      outPoint: {
        txHash: "0x" + "99".repeat(32),
        index: 5,
      },
      depType: "code" as const,
    };

    let capturedTx: ccc.Transaction | undefined;

    const mockClient = {
      addressPrefix: "ckt",
      async getTransaction(txHash: string) {
        return {
          transaction: ccc.Transaction.from({}),
          status: "committed",
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return {
          number: judgeHeight,
          hash: "0x" + "ff".repeat(32),
        } as ccc.ClientBlockHeader;
      },
      async getHeaderByNumber(height: bigint) {
        if (height === packHeight) {
          return {
            number: packHeight,
            hash: "0x" + "aa".repeat(32),
          } as ccc.ClientBlockHeader;
        } else if (height === judgeHeight) {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        }
        return undefined;
      },
      async getCellLive() {
        return {
          cellOutput: {
            capacity: mockIntention.capacity,
            lock: ccc.Script.from({
              codeHash: "0x" + "11".repeat(32),
              hashType: "type",
              args: "0xaabb",
            }),
          },
          outputData: "0x",
        };
      },
    } as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return {
          script: ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0xaabb",
          }),
        };
      },
      async sendTransaction(tx: ccc.Transaction) {
        capturedTx = tx;
        return "0x" + "aa".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue(0n);

    await reclaimTimeout(mockSigner, mockConfig, mockIntention, {
      extraCellDeps: [customCellDep],
    });

    expect(capturedTx).toBeDefined();
    expect(capturedTx!.cellDeps.length).toBeGreaterThan(0);
    
    // Check that custom cell dep is included
    const hasCustomDep = capturedTx!.cellDeps.some(
      (dep) =>
        dep.outPoint.txHash === customCellDep.outPoint.txHash &&
        Number(dep.outPoint.index) === customCellDep.outPoint.index
    );
    expect(hasCustomDep).toBe(true);
  });
});
