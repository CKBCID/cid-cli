import { describe, expect, it } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { findIntentionsByProcess, findIntentionsByUser } from "../src/query.js";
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
