import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { findIntentionsByProcess, findIntentionsByUser, getIntention } from "../src/query.js";
import type { CidConfig } from "../src/types.js";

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

describe("findIntentionsByProcess search mode", () => {
  it("uses prefix search mode", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells(key: any) {
        // Verify that prefix search mode is used
        expect(key.scriptSearchMode).toBe("prefix");
        expect(key.scriptType).toBe("lock");
        
        // Return empty to end iteration
        return;
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "42".repeat(32);
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10);
    
    expect(result).toEqual([]);
  });

  it("respects limit parameter", async () => {
    let cellCount = 0;
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        // Yield more cells than limit
        for (let i = 0; i < 100; i++) {
          cellCount++;
          yield createMockCell(i);
        }
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "42".repeat(32);
    const limit = 5;
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, limit);
    
    // Should stop after limit cells
    expect(result.length).toBeLessThanOrEqual(limit);
  });
});

describe("findIntentionsByUser search mode", () => {
  it("uses prefix search mode", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells(key: any) {
        // Verify prefix search with empty args
        expect(key.scriptSearchMode).toBe("prefix");
        expect(key.script.args).toBe("0x");
        return;
      },
    } as unknown as ccc.Client;

    const userLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });

    const result = await findIntentionsByUser(mockClient, mockConfig, userLock, 10);
    expect(result).toEqual([]);
  });
});

describe("getIntention status detection", () => {
  it("returns live Intention when cell is live", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const payload = new Uint8Array([1, 2, 3]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive(outPoint: any, withData: boolean) {
        return ccc.Cell.from({
          outPoint,
          cellOutput: {
            capacity: 100_00000000n,
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: ccc.hexFrom(lockArgsBytes),
            }),
          },
          outputData: "0x",
        });
      },
      async getTransaction() {
        return { blockNumber: 1000n };
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, "0x" + "aa".repeat(32), 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("live");
    expect(result!.payload).toEqual(payload);
  });

  it("returns pending Intention when transaction is pending", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const payload = new Uint8Array([4, 5, 6]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const txHash = "0x" + "bb".repeat(32);
    const mockTx = ccc.Transaction.from({
      version: 0,
      cellDeps: [],
      headerDeps: [],
      inputs: [],
      outputs: [
        {
          capacity: 100_00000000n,
          lock: ccc.Script.from({
            codeHash: mockConfig.cidLock.codeHash,
            hashType: mockConfig.cidLock.hashType,
            args: ccc.hexFrom(lockArgsBytes),
          }),
        },
      ],
      outputsData: ["0x"],
      witnesses: [],
    });
    
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null; // Not live yet
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return {
            status: "pending", // Transaction is pending
            transaction: mockTx,
          };
        }
        return null;
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, txHash, 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("pending");
    expect(result!.payload).toEqual(payload);
  });

  it("returns spent Intention with settlement hop when committed but not live", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const payload = new Uint8Array([7, 8, 9]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const txHash = "0x" + "cc".repeat(32);
    const mockTx = ccc.Transaction.from({
      version: 0,
      cellDeps: [],
      headerDeps: [],
      inputs: [],
      outputs: [
        {
          capacity: 100_00000000n,
          lock: ccc.Script.from({
            codeHash: mockConfig.cidLock.codeHash,
            hashType: mockConfig.cidLock.hashType,
            args: ccc.hexFrom(lockArgsBytes),
          }),
        },
      ],
      outputsData: ["0x"],
      witnesses: [],
    });
    
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null; // Not live (spent)
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return {
            status: "committed", // Transaction is committed
            transaction: mockTx,
          };
        }
        return null;
      },
      async getCell() {
        // Return null to simulate spent cell
        return null;
      },
      async *findTransactions() {
        // Return empty - no spending transaction found in this simplified mock
        return;
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, txHash, 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("spent");
    expect(result!.payload).toEqual(payload);
    // settlementHop should be "unknown" since we can't find spending tx in mock
    expect(result!.settlementHop).toBe("unknown");
  });

  it("returns null when transaction not found", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null;
      },
      async getTransaction() {
        return null; // Transaction doesn't exist
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, "0x" + "dd".repeat(32), 0);
    
    expect(result).toBeNull();
  });

  it("returns null when output index is invalid", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null;
      },
      async getTransaction() {
        return {
          status: "committed",
          transaction: {
            getOutput(index: number) {
              return null; // Invalid index
            },
            outputs: [],
            outputsData: [],
          },
        };
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, "0x" + "ee".repeat(32), 99);
    
    expect(result).toBeNull();
  });
});

function createMockCell(index: number): ccc.Cell {
  // Import needed to create valid CID args
  const { createCidArgs, encodeCidArgs } = require("@ckb-cid/intention");
  
  const processTypeHash = new Uint8Array(32);
  processTypeHash[31] = 0x42;
  
  const userLock = {
    codeHash: new Uint8Array(32).fill(0x11),
    hashType: 1 as const,
    args: new Uint8Array([0xaa, 0xbb]),
  };
  
  const payload = new Uint8Array([1, 2, 3, 4]);
  
  const cidArgs = createCidArgs({
    processTypeHash,
    userLock,
    payloadData: payload,
  });
  
  const lockArgsBytes = encodeCidArgs(cidArgs);
  
  return ccc.Cell.from({
    outPoint: {
      txHash: "0x" + index.toString(16).padStart(64, "0"),
      index: 0,
    },
    cellOutput: {
      capacity: 100_000_000_000n,
      lock: ccc.Script.from({
        codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
        hashType: "type",
        args: "0x" + Buffer.from(lockArgsBytes).toString("hex"),
      }),
    },
    outputData: "0x",
  });
}
