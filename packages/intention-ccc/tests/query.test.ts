import { describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import {
  findIntentionsByProcess,
  findIntentionsByUser,
  getIntention,
  isTimeoutReached,
  isValidOutputIndex,
  classifySettlementHop,
} from "../src/query.js";
import type { CidConfig, IntentionCell } from "../src/types.js";
import {
  FIXTURE_PROCESS_STATE_OUT_POINT,
  isProcessStateOutPoint,
  mockLiveProcessState,
} from "./reclaim-fixture.js";

// Mock config
const mockConfig: CidConfig = {
  cidLock: {
    codeHash: "0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326",
    hashType: "type",
  },
  cidLockDep: {
    outPoint: {
      txHash: "0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb",
      index: 0,
    },
    depType: "code",
  },
  processStateOutPoint: FIXTURE_PROCESS_STATE_OUT_POINT,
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
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "42".repeat(32);
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10);
    
    expect(result).toEqual([]);
  });

  it("respects limit parameter", async () => {
    let cellCount = 0;
    const cells = Array.from({ length: 100 }, (_, i) => createMockCell(i));
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        // Yield more cells than limit
        for (const cell of cells) {
          cellCount++;
          yield cell;
        }
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive(outPoint: { txHash: string; index: number | bigint }) {
        return cells.find(
          (c) =>
            c.outPoint.txHash === outPoint.txHash &&
            Number(c.outPoint.index) === Number(outPoint.index),
        );
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "42".repeat(32);
    const limit = 5;
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, limit);
    
    // Should stop after limit cells
    expect(result.length).toBeLessThanOrEqual(limit);
  });

  it("reports pending when the creating tx is still uncommitted (CCC send cache)", async () => {
    const cell = createMockCell(1);
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction(txHash: string) {
        expect(txHash).toBe(cell.outPoint.txHash);
        return {
          status: "sent",
          transaction: ccc.Transaction.from({}),
        };
      },
      async getCellLive() {
        throw new Error("pending discoveries must not require getCellLive");
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10);
    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("pending");
  });

  it("reports live when the creating tx is committed", async () => {
    const cell = createMockCell(2);
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
        };
      },
      async getCellLive() {
        return cell;
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    const result = await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10);
    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("live");
  });

  it("omits cached cells that getCellLive shows are no longer live", async () => {
    // CCC findCells yields the client cache first; a spent Intention can still appear there.
    const cell = createMockCell(6);
    let liveChecks = 0;
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive(outPoint: { txHash: string }) {
        liveChecks++;
        expect(outPoint.txHash).toBe(cell.outPoint.txHash);
        return undefined; // spent / missing on node
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    expect(
      await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10),
    ).toEqual([]);
    expect(liveChecks).toBe(1);

    const userLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    liveChecks = 0;
    expect(await findIntentionsByUser(mockClient, mockConfig, userLock, 10)).toEqual(
      [],
    );
    expect(liveChecks).toBe(1);
  });

  it("propagates getCellLive RPC errors instead of treating them as spent", async () => {
    const cell = createMockCell(7);
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive() {
        throw new Error("RPC connection failed");
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    await expect(
      findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10),
    ).rejects.toThrow("RPC connection failed");
  });

  it("uses raw RPC status without a third NoCache lookup when cached status is sent", async () => {
    // Avoid getTransactionNoCache after raw: a concurrent reject there previously
    // made discovery report live while getIntention returned null (or both pending
    // when the third reply had a null body).
    const cell = createMockCell(8);
    const cachedSent = {
      status: "sent" as const,
      transaction: ccc.Transaction.from({
        outputs: [
          {
            lock: cell.cellOutput.lock,
            capacity: cell.cellOutput.capacity,
          },
        ],
        outputsData: [cell.outputData ?? "0x"],
      }),
    };
    let noCacheCalls = 0;
    const mockClient = {
      addressPrefix: "ckt",
      requestor: {
        async request() {
          return {
            transaction: { version: "0x0" },
            tx_status: { status: "committed" },
          };
        },
      },
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return cachedSent;
      },
      async getTransactionNoCache() {
        noCacheCalls++;
        // Would disagree with raw if consulted — must not be used
        return {
          status: "rejected",
          transaction: cachedSent.transaction,
          reason: "Verification(Unknown)",
        };
      },
      async getCellLive() {
        return cell;
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    const discovered = await findIntentionsByProcess(
      mockClient,
      mockConfig,
      processTypeHash,
      10,
    );
    expect(noCacheCalls).toBe(0);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.status).toBe("live");

    noCacheCalls = 0;
    const intention = await getIntention(
      mockClient,
      mockConfig,
      cell.outPoint.txHash,
      0,
    );
    expect(noCacheCalls).toBe(0);
    expect(intention).not.toBeNull();
    expect(intention!.status).toBe("live");
  });

  it("keeps discovery and getIntention aligned when raw flips from committed-shaped to rejected", async () => {
    const cell = createMockCell(9);
    const cachedSent = {
      status: "sent" as const,
      transaction: ccc.Transaction.from({
        outputs: [
          {
            lock: cell.cellOutput.lock,
            capacity: cell.cellOutput.capacity,
          },
        ],
        outputsData: [cell.outputData ?? "0x"],
      }),
    };
    let rawPhase: "committed" | "rejected" = "committed";
    const mockClient = {
      addressPrefix: "ckt",
      requestor: {
        async request() {
          if (rawPhase === "committed") {
            return {
              transaction: { version: "0x0" },
              tx_status: { status: "committed" },
            };
          }
          return {
            transaction: null,
            tx_status: { status: "rejected", reason: "Resolve(OutOfOrder)" },
          };
        },
      },
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return cachedSent;
      },
      async getTransactionNoCache() {
        throw new Error("must not call getTransactionNoCache after raw re-check");
      },
      async getCellLive() {
        // Rejected creating txs are not live on the node
        if (rawPhase === "rejected") return undefined;
        return cell;
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    // First lookup: raw committed → live / live
    expect(
      (await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10))[0]
        ?.status,
    ).toBe("live");
    expect(
      (await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0))?.status,
    ).toBe("live");

    // Status changed between callers: raw now rejected → both omit / null
    rawPhase = "rejected";
    expect(
      await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10),
    ).toEqual([]);
    expect(
      await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0),
    ).toBeNull();
  });

  it("omits cells whose creating tx was rejected (matches getIntention null)", async () => {
    const cell = createMockCell(3);
    let getTxCalls = 0;
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction(txHash: string) {
        getTxCalls++;
        expect(txHash).toBe(cell.outPoint.txHash);
        return {
          status: "rejected",
          transaction: ccc.Transaction.from({}),
        };
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    const discovered = await findIntentionsByProcess(
      mockClient,
      mockConfig,
      processTypeHash,
      10,
    );
    expect(getTxCalls).toBe(1);
    expect(discovered).toEqual([]);

    // Same outpoint: getIntention returns null for rejected creating txs
    const getClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null;
      },
      async getTransaction() {
        return {
          status: "rejected",
          transaction: {
            getOutput() {
              return {
                cellOutput: cell.cellOutput,
                outputData: cell.outputData,
              };
            },
          },
        };
      },
    } as unknown as ccc.Client;
    expect(
      await getIntention(getClient, mockConfig, cell.outPoint.txHash, 0),
    ).toBeNull();
  });

  it("omits rejected creating txs when RPC returns a null transaction body (CCC sent-cache fallback)", async () => {
    // CKB get_transaction for rejected often has transaction: null. CCC 1.24.0 then
    // treats the reply as not found and falls back to a cached "sent" record.
    const cell = createMockCell(4);
    const cachedSent = {
      status: "sent" as const,
      transaction: ccc.Transaction.from({
        outputs: [
          {
            lock: cell.cellOutput.lock,
            capacity: cell.cellOutput.capacity,
          },
        ],
        outputsData: [cell.outputData ?? "0x"],
      }),
    };
    let rawStatusCalls = 0;
    const mockClient = {
      addressPrefix: "ckt",
      // Public ClientJsonRpc surface — not a private CCC internal
      requestor: {
        async request(method: string, params: unknown[]) {
          expect(method).toBe("get_transaction");
          expect(params[0]).toBe(cell.outPoint.txHash);
          rawStatusCalls++;
          return {
            transaction: null,
            tx_status: { status: "rejected", reason: "Resolve(OutOfOrder)" },
          };
        },
      },
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return cachedSent;
      },
      async getTransactionNoCache() {
        return undefined;
      },
      async getCellLive() {
        return null;
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    expect(
      await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10),
    ).toEqual([]);
    expect(rawStatusCalls).toBeGreaterThan(0);

    rawStatusCalls = 0;
    expect(
      await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0),
    ).toBeNull();
    expect(rawStatusCalls).toBeGreaterThan(0);
  });

  it.each([
    ["pending", "rejected"],
    ["pending", "unknown"],
    ["proposed", "rejected"],
    ["proposed", "unknown"],
    ["committed", "rejected"],
    ["committed", "unknown"],
  ] as const)(
    "omits cells when cached %s is hiding raw null-body %s",
    async (cachedStatus, rawStatus) => {
      // CCC caches successful pending/proposed replies; a later reject/unknown with
      // transaction: null is dropped and the stale cache would otherwise look pending.
      const cell = createMockCell(
        10 +
          (cachedStatus === "pending"
            ? 0
            : cachedStatus === "proposed"
              ? 1
              : 2),
      );
      const cached = {
        status: cachedStatus,
        transaction: ccc.Transaction.from({
          outputs: [
            {
              lock: cell.cellOutput.lock,
              capacity: cell.cellOutput.capacity,
            },
          ],
          outputsData: [cell.outputData ?? "0x"],
        }),
      };
      let rawCalls = 0;
      let noCacheCalls = 0;
      const mockClient = {
        addressPrefix: "ckt",
        requestor: {
          async request(method: string) {
            expect(method).toBe("get_transaction");
            rawCalls++;
            return {
              transaction: null,
              tx_status: { status: rawStatus },
            };
          },
        },
        async *findCells() {
          yield cell;
        },
        async getTransaction() {
          return cached;
        },
        async getTransactionNoCache() {
          noCacheCalls++;
          return undefined;
        },
        async getCellLive() {
          // Rejected / unknown creating txs are not live; discovery should skip
          // before getCellLive when status resolves to non-collectable.
          return undefined;
        },
      } as unknown as ccc.Client;

      const processTypeHash = "0x" + "00".repeat(31) + "42";
      expect(
        await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 10),
      ).toEqual([]);
      expect(
        await findIntentionsByUser(
          mockClient,
          mockConfig,
          ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0xaabb",
          }),
          10,
        ),
      ).toEqual([]);
      expect(
        await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0),
      ).toBeNull();
      expect(rawCalls).toBeGreaterThan(0);
      expect(noCacheCalls).toBe(0);
    },
  );

  it("returns null (not IntentionStatus unknown) when cached committed hides raw unknown", async () => {
    const cell = createMockCell(20);
    const cachedCommitted = {
      status: "committed" as const,
      transaction: ccc.Transaction.from({
        outputs: [
          {
            lock: cell.cellOutput.lock,
            capacity: cell.cellOutput.capacity,
          },
        ],
        outputsData: [cell.outputData ?? "0x"],
      }),
    };
    const mockClient = {
      addressPrefix: "ckt",
      requestor: {
        async request() {
          return {
            transaction: null,
            tx_status: { status: "unknown" },
          };
        },
      },
      async getCellLive() {
        return undefined;
      },
      async getTransaction() {
        return cachedCommitted;
      },
      async *findCells() {
        yield cell;
      },
      async *findTransactions() {
        // Must not classify as IntentionStatus "unknown" via spend search
        throw new Error("must not search spends for a creating tx the node reports unknown");
      },
    } as unknown as ccc.Client;

    expect(
      await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0),
    ).toBeNull();
    expect(
      await findIntentionsByProcess(
        mockClient,
        mockConfig,
        "0x" + "00".repeat(31) + "42",
        10,
      ),
    ).toEqual([]);
  });

  it("returns live when the creating tx commits after the first getCellLive miss", async () => {
    // Race: live miss while still pending, then creating status becomes committed
    // and the output is live — must not classify as IntentionStatus "unknown".
    const cell = createMockCell(21);
    let liveChecks = 0;
    const mockClient = {
      addressPrefix: "ckt",
      requestor: {
        async request() {
          return {
            transaction: { version: "0x0" },
            tx_status: { status: "committed" },
          };
        },
      },
      async getCellLive() {
        liveChecks++;
        if (liveChecks === 1) {
          return undefined; // initial miss (tx not committed yet / indexer lag)
        }
        return cell; // committed during lookup
      },
      async getTransaction() {
        return {
          status: "pending",
          transaction: ccc.Transaction.from({
            outputs: [
              {
                lock: cell.cellOutput.lock,
                capacity: cell.cellOutput.capacity,
              },
            ],
            outputsData: [cell.outputData ?? "0x"],
          }),
        };
      },
      async *findTransactions() {
        throw new Error("must not search spends when the cell became live");
      },
      async *findCells() {
        yield cell;
      },
    } as unknown as ccc.Client;

    const intention = await getIntention(
      mockClient,
      mockConfig,
      cell.outPoint.txHash,
      0,
    );
    expect(intention).not.toBeNull();
    expect(intention!.status).toBe("live");
    expect(liveChecks).toBeGreaterThanOrEqual(2);

    // Discovery re-checks liveness after status resolution (always live here)
    const discoveryClient = {
      ...mockClient,
      async getCellLive() {
        return cell;
      },
    } as unknown as ccc.Client;
    const discovered = await findIntentionsByProcess(
      discoveryClient,
      mockConfig,
      "0x" + "00".repeat(31) + "42",
      10,
    );
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.status).toBe("live");
  });

  it("does not call getCellLive for other users' cells in findIntentionsByUser", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const otherLockArgs = encodeCidArgs(
      createCidArgs({
        processTypeHash,
        userLock: {
          codeHash: new Uint8Array(32).fill(0x22),
          hashType: 1 as const,
          args: new Uint8Array([0x99]),
        },
        payloadData: new Uint8Array([1]),
      }),
    );
    const mineLockArgs = encodeCidArgs(
      createCidArgs({
        processTypeHash,
        userLock: {
          codeHash: new Uint8Array(32).fill(0x11),
          hashType: 1 as const,
          args: new Uint8Array([0xaa, 0xbb]),
        },
        payloadData: new Uint8Array([2]),
      }),
    );
    const otherCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e1".repeat(32), index: 0 },
      cellOutput: {
        capacity: 100_000_000_000n,
        lock: ccc.Script.from({
          codeHash: mockConfig.cidLock.codeHash,
          hashType: mockConfig.cidLock.hashType,
          args: ccc.hexFrom(otherLockArgs),
        }),
      },
      outputData: "0x",
    });
    const mineCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "e2".repeat(32), index: 0 },
      cellOutput: {
        capacity: 100_000_000_000n,
        lock: ccc.Script.from({
          codeHash: mockConfig.cidLock.codeHash,
          hashType: mockConfig.cidLock.hashType,
          args: ccc.hexFrom(mineLockArgs),
        }),
      },
      outputData: "0x",
    });

    let liveChecks = 0;
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield otherCell;
        yield mineCell;
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive(outPoint: { txHash: string }) {
        liveChecks++;
        // Must only be asked about the target user's cell
        expect(outPoint.txHash).toBe(mineCell.outPoint.txHash);
        return mineCell;
      },
    } as unknown as ccc.Client;

    const targetUserLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    const results = await findIntentionsByUser(
      mockClient,
      mockConfig,
      targetUserLock,
      10,
    );
    expect(results).toHaveLength(1);
    expect(results[0]!.outPoint.txHash).toBe(mineCell.outPoint.txHash);
    expect(liveChecks).toBe(1);
  });

  it("returns an empty array when limit is 0 and rejects invalid limits", async () => {
    const cell = createMockCell(5);
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
    } as unknown as ccc.Client;

    const processTypeHash = "0x" + "00".repeat(31) + "42";
    expect(
      await findIntentionsByProcess(mockClient, mockConfig, processTypeHash, 0),
    ).toEqual([]);
    await expect(
      findIntentionsByProcess(mockClient, mockConfig, processTypeHash, -1),
    ).rejects.toThrow(/nonnegative integer/);

    const userLock = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });
    expect(await findIntentionsByUser(mockClient, mockConfig, userLock, 0)).toEqual(
      [],
    );
    await expect(
      findIntentionsByUser(mockClient, mockConfig, userLock, -1),
    ).rejects.toThrow(/nonnegative integer/);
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
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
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

  it("reports pending for uncommitted creating txs found via discovery", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLockBytes = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const lockArgsBytes = encodeCidArgs(
      createCidArgs({
        processTypeHash,
        userLock: userLockBytes,
        payloadData: new Uint8Array([1, 2, 3]),
      }),
    );
    const cell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "cd".repeat(32), index: 0 },
      cellOutput: {
        capacity: 100_000_000_000n,
        lock: ccc.Script.from({
          codeHash: mockConfig.cidLock.codeHash,
          hashType: mockConfig.cidLock.hashType,
          args: ccc.hexFrom(lockArgsBytes),
        }),
      },
      outputData: "0x",
    });
    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield cell;
      },
      async getTransaction() {
        return { status: "pending", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive() {
        throw new Error("pending discoveries must not require getCellLive");
      },
    } as unknown as ccc.Client;

    const userLock = ccc.Script.from({
      codeHash: ccc.hexFrom(userLockBytes.codeHash),
      hashType: "type",
      args: ccc.hexFrom(userLockBytes.args),
    });
    const result = await findIntentionsByUser(mockClient, mockConfig, userLock, 10);
    expect(result).toHaveLength(1);
    expect(result[0]!.status).toBe("pending");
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
    
    const result = await getIntention(mockClient, mockConfig, "0x" + "aa".repeat(32), 0);
    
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
    
    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("pending");
    expect(result!.payload).toEqual(payload);
  });

  it("returns unknown when committed but no spending transaction found (indexer lag)", async () => {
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
        return null; // Not live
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
        return null;
      },
      async *findTransactions() {
        // Return empty - no spending transaction found
        return;
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    
    expect(result).not.toBeNull();
    // Returns "unknown" when no spending tx found (could be indexer lag)
    expect(result!.status).toBe("unknown");
    expect(result!.payload).toEqual(payload);
  });

  it("throws error when indexer lookup fails (network error)", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const payload = new Uint8Array([13, 14, 15]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const txHash = "0x" + "dd".repeat(32);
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
        return null; // Not live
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
      async *findTransactions() {
        // Simulate indexer error
        throw new Error("Indexer connection failed");
      },
    } as unknown as ccc.Client;
    
    // Error should propagate, not return "unknown" or null
    await expect(getIntention(mockClient, mockConfig, txHash, 0)).rejects.toThrow("Indexer connection failed");
  });

  it("throws error when cell has malformed CID args", async () => {
    const txHash = "0x" + "ee".repeat(32);
    
    // Cell with CID lock but malformed args (not valid molecule encoding)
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
            args: "0xdeadbeef", // Malformed args (not valid CID molecule)
          }),
        },
      ],
      outputsData: ["0x"],
      witnesses: [],
    });
    
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        // Return a proper ccc.Cell, not a wrapper
        return ccc.Cell.from({
          cellOutput: mockTx.outputs[0],
          outputData: "0x",
          outPoint: { txHash, index: 0n },
        });
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return {
            status: "committed",
            transaction: mockTx,
            blockNumber: 1000n,
          };
        }
        return null;
      },
    } as unknown as ccc.Client;
    
    // Error should propagate (malformed CID args), not return null
    await expect(getIntention(mockClient, mockConfig, txHash, 0)).rejects.toThrow();
  });

  it("throws error when isTimeoutReached RPC fails", async () => {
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
        throw new Error("RPC connection failed");
      },
    } as unknown as ccc.Client;

    // Error should propagate, not return false
    await expect(isTimeoutReached(mockClient, mockIntention, mockConfig)).rejects.toThrow("RPC connection failed");
  });

  it("returns false for isTimeoutReached when cached committed is raw unknown after reorg", async () => {
    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "d1".repeat(32),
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
      requestor: {
        async request() {
          return {
            transaction: null,
            tx_status: { status: "unknown" },
          };
        },
      },
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
          blockNumber: 1000n,
        };
      },
      async getTipHeader() {
        return { number: 20_000n };
      },
    } as unknown as ccc.Client;

    expect(await isTimeoutReached(mockClient, mockIntention, mockConfig)).toBe(false);
  });

  it.each([
    null,
    { transaction: {}, tx_status: { status: "committed" } },
  ])("does not use cached timeout height after an inconclusive raw reply (%j)", async (raw) => {
    const getTipHeader = vi.fn(async () => ({ number: 20_000n }));
    const client = {
      requestor: { request: async () => raw },
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
          blockNumber: 1000n,
        };
      },
      getTipHeader,
    } as unknown as ccc.Client;
    const intention = { outPoint: { txHash: "0x" + "ab".repeat(32), index: 0 } } as IntentionCell;

    await expect(isTimeoutReached(client, intention, mockConfig)).resolves.toBe(false);
    expect(getTipHeader).not.toHaveBeenCalled();
  });

  it("uses raw block_number for isTimeoutReached pack height when still committed", async () => {
    const mockIntention: IntentionCell = {
      cell: {} as ccc.Cell,
      outPoint: {
        txHash: "0x" + "d2".repeat(32),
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
      requestor: {
        async request() {
          return {
            transaction: { version: "0x0" },
            tx_status: { status: "committed", block_number: "0x2ee0" }, // 12000
          };
        },
      },
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
          blockNumber: 1000n, // stale cached height
        };
      },
      async getTipHeader() {
        return { number: 12_000n + 10_800n };
      },
      async getCellLive(outPoint: { txHash: string; index: number | bigint }) {
        if (isProcessStateOutPoint(outPoint)) {
          return mockLiveProcessState(mockIntention.processTypeHash);
        }
        return undefined;
      },
    } as unknown as ccc.Client;

    // With raw pack=12000 and tip=22800, timeout is exactly reached
    expect(await isTimeoutReached(mockClient, mockIntention, mockConfig)).toBe(true);
  });

  it("requires processStateOutPoint for CKB timeout checks", async () => {
    const mockIntention = {
      outPoint: { txHash: "0x" + "d2".repeat(32), index: 0 },
      processTypeHash: "0x" + "42".repeat(32),
    } as IntentionCell;
    const mockClient = {
      async getTransaction() {
        return {
          status: "committed",
          transaction: ccc.Transaction.from({}),
          blockNumber: 1000n,
        };
      },
      async getTipHeader() {
        return { number: 20_000n };
      },
    } as unknown as ccc.Client;
    const { processStateOutPoint: _, ...withoutState } = mockConfig;
    await expect(
      isTimeoutReached(mockClient, mockIntention, withoutState),
    ).rejects.toThrow("processStateOutPoint");
  });

  it.each([255, 3] as const)(
    "treats embedded User Lock hash_type byte %s as malformed CID args",
    async (badHashType) => {
      const processTypeHash = new Uint8Array(32);
      processTypeHash[31] = 0x42;
      const cidArgs = createCidArgs({
        processTypeHash,
        userLock: {
          codeHash: new Uint8Array(32).fill(0x11),
          hashType: 1,
          args: new Uint8Array([0xaa, 0xbb]),
        },
        payloadData: new Uint8Array([1, 2, 3, 4]),
      });
      cidArgs.entry.userLock.hashType = badHashType as 0 | 1 | 2 | 4;
      const lockArgsBytes = encodeCidArgs(cidArgs);
      const cell = ccc.Cell.from({
        outPoint: {
          txHash: "0x" + badHashType.toString(16).padStart(64, "0"),
          index: 0,
        },
        cellOutput: {
          capacity: 100_000_000_000n,
          lock: ccc.Script.from({
            codeHash: mockConfig.cidLock.codeHash,
            hashType: mockConfig.cidLock.hashType,
            args: "0x" + Buffer.from(lockArgsBytes).toString("hex"),
          }),
        },
        outputData: "0x",
      });

      const mockClient = {
        addressPrefix: "ckt",
        async getCellLive() {
          return cell;
        },
        async *findCells() {
          yield cell;
        },
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({
              outputs: [
                {
                  lock: cell.cellOutput.lock,
                  capacity: cell.cellOutput.capacity,
                },
              ],
              outputsData: ["0x"],
            }),
            blockNumber: 1000n,
          };
        },
      } as unknown as ccc.Client;

      await expect(
        getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0),
      ).rejects.toThrow(/hash_type byte/i);

      expect(
        await findIntentionsByProcess(
          mockClient,
          mockConfig,
          "0x" + "00".repeat(31) + "42",
          10,
        ),
      ).toEqual([]);

      expect(
        await findIntentionsByUser(
          mockClient,
          mockConfig,
          ccc.Script.from({
            codeHash: "0x" + "11".repeat(32),
            hashType: "type",
            args: "0xaabb",
          }),
          10,
        ),
      ).toEqual([]);
    },
  );

  it("still decodes embedded User Lock hash_type data2 (byte 4) on read", async () => {
    const processTypeHash = new Uint8Array(32);
    processTypeHash[31] = 0x42;
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock: {
        codeHash: new Uint8Array(32).fill(0x11),
        hashType: 4,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payloadData: new Uint8Array([1, 2, 3, 4]),
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    const cell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "d4".repeat(32), index: 0 },
      cellOutput: {
        capacity: 100_000_000_000n,
        lock: ccc.Script.from({
          codeHash: mockConfig.cidLock.codeHash,
          hashType: mockConfig.cidLock.hashType,
          args: "0x" + Buffer.from(lockArgsBytes).toString("hex"),
        }),
      },
      outputData: "0x",
    });

    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return cell;
      },
    } as unknown as ccc.Client;

    const intention = await getIntention(mockClient, mockConfig, cell.outPoint.txHash, 0);
    expect(intention).not.toBeNull();
    expect(intention!.userLock.hashType).toBe(4);
  });

  it("throws error when classifySettlementHop input cell lookup fails", async () => {
    const txHash = "0x" + "bb".repeat(32);
    const mockTx = ccc.Transaction.from({
      version: 0,
      inputs: [
        {
          previousOutput: { txHash: "0x" + "11".repeat(32), index: 0n },
          since: 0n,
        },
      ],
      outputs: [],
      outputsData: [],
    });

    const mockClient = {
      addressPrefix: "ckt",
      async getCell() {
        throw new Error("Network error fetching cell");
      },
    } as unknown as ccc.Client;

    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const processTypeHash = new Uint8Array(32).fill(0x42);

    // Error should propagate, not return "unknown"
    await expect(classifySettlementHop(mockClient, mockTx, userLock, processTypeHash))
      .rejects.toThrow("Network error fetching cell");
  });

  it("skips cells with unsupported hashType in findIntentionsByUser", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    // Create a cell with unsupported hashType (3 is not supported)
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 3, // Unsupported
      args: new Uint8Array([0xaa, 0xbb]),
    };
    
    const cidArgs = createCidArgs({
      processTypeHash: new Uint8Array(32).fill(0x42),
      userLock,
      payloadData: new Uint8Array([1, 2, 3]),
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const mockCell = ccc.Cell.from({
      cellOutput: {
        capacity: 100_00000000n,
        lock: ccc.Script.from({
          codeHash: mockConfig.cidLock.codeHash,
          hashType: mockConfig.cidLock.hashType,
          args: ccc.hexFrom(lockArgsBytes),
        }),
      },
      outputData: "0x",
      outPoint: { txHash: "0x" + "aa".repeat(32), index: 0n },
    });

    const mockClient = {
      addressPrefix: "ckt",
      async *findCells() {
        yield mockCell;
      },
      async getTransaction() {
        return { status: "committed", transaction: ccc.Transaction.from({}) };
      },
      async getCellLive() {
        return mockCell;
      },
    } as unknown as ccc.Client;

    const targetUserLock = ccc.Script.from({
      codeHash: ccc.hexFrom(userLock.codeHash),
      hashType: "type",
      args: ccc.hexFrom(userLock.args),
    });

    // Should skip the cell with unsupported hashType, not throw
    const results = await findIntentionsByUser(mockClient, mockConfig, targetUserLock);
    expect(results).toEqual([]);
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
    
    const result = await getIntention(mockClient, mockConfig, "0x" + "dd".repeat(32), 0);
    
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
    
    const result = await getIntention(mockClient, mockConfig, "0x" + "ee".repeat(32), 99);
    
    expect(result).toBeNull();
  });

  it("returns null for indexes that CCC OutPoint serialization rejects", async () => {
    const txHash = "0x" + "ab".repeat(32);
    // Real CCC throws: non-integers → RangeError; 2**32 → struct.index overflow
    const cccThrows = [0.5, 1.5, Number.NaN, 2 ** 32, Number.POSITIVE_INFINITY];
    for (const index of cccThrows) {
      expect(isValidOutputIndex(index)).toBe(false);
      expect(() => ccc.OutPoint.from({ txHash, index }).toBytes()).toThrow();
    }
    // Negative integers serialize as u32 wrap in CCC, but are still invalid indexes
    expect(isValidOutputIndex(-1)).toBe(false);
    expect(() => ccc.OutPoint.from({ txHash, index: -1 }).toBytes()).not.toThrow();

    // A client that would throw if getCellLive were reached with a bad index
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive(outPoint: { txHash: string; index: number }) {
        // Real CCC path: OutPoint serialization throws before RPC for bad indexes
        ccc.OutPoint.from(outPoint).toBytes();
        throw new Error("should not reach RPC for invalid indexes");
      },
      async getTransaction() {
        throw new Error("should not query transaction for invalid indexes");
      },
    } as unknown as ccc.Client;

    for (const index of [...cccThrows, -1]) {
      await expect(getIntention(mockClient, mockConfig, txHash, index)).resolves.toBeNull();
    }

    // Valid u32 boundary still passes the gate (client may then return null/miss)
    expect(isValidOutputIndex(0xffffffff)).toBe(true);
    expect(() =>
      ccc.OutPoint.from({ txHash, index: 0xffffffff }).toBytes(),
    ).not.toThrow();
    await expect(getIntention(mockClient, mockConfig, txHash, 0xffffffff)).rejects.toThrow(
      /should not reach RPC/,
    );
  });

  it("still propagates real RPC errors for valid indexes", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        throw new Error("RPC connection failed");
      },
    } as unknown as ccc.Client;

    await expect(
      getIntention(mockClient, mockConfig, "0x" + "cd".repeat(32), 0),
    ).rejects.toThrow("RPC connection failed");
  });

  it("returns null for a live non-CID lock (e.g. secp wallet cell)", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive(outPoint: { txHash: string; index: number }) {
        return ccc.Cell.from({
          outPoint,
          cellOutput: {
            capacity: 100_00000000n,
            lock: ccc.Script.from({
              codeHash: "0x" + "9b".repeat(32),
              hashType: "type",
              args: "0x" + "ab".repeat(20),
            }),
          },
          outputData: "0x",
        });
      },
    } as unknown as ccc.Client;

    const result = await getIntention(mockClient, mockConfig, "0x" + "11".repeat(32), 0);
    expect(result).toBeNull();
  });

  it("returns null for a pending/spent non-CID lock even if args look CID-shaped", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    const cidArgs = createCidArgs({
      processTypeHash: new Uint8Array(32).fill(0x42),
      userLock: {
        codeHash: new Uint8Array(32).fill(0x11),
        hashType: 1 as const,
        args: new Uint8Array([0xaa, 0xbb]),
      },
      payloadData: new Uint8Array([1, 2, 3]),
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    const txHash = "0x" + "22".repeat(32);

    const mockTx = ccc.Transaction.from({
      outputs: [
        {
          capacity: 100_00000000n,
          lock: ccc.Script.from({
            // Foreign lock with CID-shaped args
            codeHash: "0x" + "99".repeat(32),
            hashType: "type",
            args: ccc.hexFrom(lockArgsBytes),
          }),
        },
      ],
      outputsData: ["0x"],
    });

    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive() {
        return null;
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return { status: "pending", transaction: mockTx };
        }
        return null;
      },
    } as unknown as ccc.Client;

    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    expect(result).toBeNull();
  });

  it("throws for a CID lock with malformed args (not null)", async () => {
    const mockClient = {
      addressPrefix: "ckt",
      async getCellLive(outPoint: { txHash: string; index: number }) {
        return ccc.Cell.from({
          outPoint,
          cellOutput: {
            capacity: 100_00000000n,
            lock: ccc.Script.from({
              codeHash: mockConfig.cidLock.codeHash,
              hashType: mockConfig.cidLock.hashType,
              args: "0xdeadbeef",
            }),
          },
          outputData: "0x",
        });
      },
    } as unknown as ccc.Client;

    await expect(
      getIntention(mockClient, mockConfig, "0x" + "33".repeat(32), 0),
    ).rejects.toThrow();
  });

  it("returns pending Intention when transaction status is sent", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x42);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xaa, 0xbb]),
    };
    const payload = new Uint8Array([10, 11, 12]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const txHash = "0x" + "ff".repeat(32);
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
        return null; // Not indexed yet
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return {
            status: "sent", // Just sent, not yet in pool
            transaction: mockTx,
          };
        }
        return null;
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("pending");
    expect(result!.payload).toEqual(payload);
  });

  it("returns spent Intention with settlement hop when spending transaction is found", async () => {
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
    
    const processTypeHash = new Uint8Array(32).fill(0x99);
    const userLock = {
      codeHash: new Uint8Array(32).fill(0x11),
      hashType: 1 as const,
      args: new Uint8Array([0xcc, 0xdd]),
    };
    const payload = new Uint8Array([20, 21, 22]);
    
    const cidArgs = createCidArgs({
      processTypeHash,
      userLock,
      payloadData: payload,
    });
    const lockArgsBytes = encodeCidArgs(cidArgs);
    
    const txHash = "0x" + "aa".repeat(32);
    const spendingTxHash = "0x" + "bb".repeat(32);
    
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: ccc.hexFrom(lockArgsBytes),
    });
    
    const mockTx = ccc.Transaction.from({
      version: 0,
      cellDeps: [],
      headerDeps: [],
      inputs: [],
      outputs: [
        {
          capacity: 100_00000000n,
          lock: intentionLock,
        },
      ],
      outputsData: ["0x"],
      witnesses: [],
    });
    
    // Mock spending transaction (refund - no process pair)
    const userLockScript = ccc.Script.from({
      codeHash: ccc.hexFrom(userLock.codeHash),
      hashType: "type",
      args: ccc.hexFrom(userLock.args),
    });
    
    const spendingTx = ccc.Transaction.from({
      version: 0,
      cellDeps: [],
      headerDeps: [],
      inputs: [
        {
          previousOutput: { txHash, index: 0n }, // Only the Intention cell as input
          since: 0n,
        },
      ],
      outputs: [
        {
          capacity: 100_00000000n,
          lock: userLockScript, // Refund to user lock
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
            status: "committed",
            transaction: mockTx,
          };
        } else if (hash === spendingTxHash) {
          return {
            status: "committed",
            transaction: spendingTx,
            blockNumber: 2000n,
          };
        }
        return null;
      },
      async getCell(outPoint: any) {
        // Return Intention cell from creating transaction (even though spent)
        if (outPoint.txHash === txHash && Number(outPoint.index) === 0) {
          return ccc.Cell.from({
            outPoint,
            cellOutput: {
              capacity: 100_00000000n,
              lock: intentionLock,
            },
            outputData: "0x",
          });
        }
        // Return a mock cell for the user input (second input)
        return ccc.Cell.from({
          outPoint,
          cellOutput: {
            capacity: 50_00000000n,
            lock: userLockScript,
          },
          outputData: "0x",
        });
      },
      async *findTransactions(key: any) {
        // Return spending transaction when searching for the Intention lock
        if (key.script && key.scriptType === "lock" && key.scriptSearchMode === "exact") {
          // Check if searching for the intention lock
          const searchScript = ccc.Script.from(key.script);
          if (searchScript.args === intentionLock.args) {
            yield {
              txHash: spendingTxHash,
              blockNumber: 2000n,
              txIndex: 1,
              ioIndex: 0,
              ioType: "input",
            };
          }
        }
      },
    } as unknown as ccc.Client;
    
    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    
    expect(result).not.toBeNull();
    expect(result!.status).toBe("spent");
    expect(result!.payload).toEqual(payload);
    expect(result!.spentTxHash).toBe(spendingTxHash);
    // Should be digest_incompatible (no process pair, refund to user)
    expect(result!.settlementHop).toBe("digest_incompatible");
  });

  it("does not report spent when the spender is only cached committed but raw unknown (reorg)", async () => {
    // Indexer still lists the spend; CCC cache holds committed spender body; node
    // reports unknown with null body — must not return stale spentTxHash.
    const { createCidArgs, encodeCidArgs } = await import("@ckb-cid/intention");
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
    const intentionLock = ccc.Script.from({
      codeHash: mockConfig.cidLock.codeHash,
      hashType: mockConfig.cidLock.hashType,
      args: "0x" + Buffer.from(lockArgsBytes).toString("hex"),
    });
    const userLockScript = ccc.Script.from({
      codeHash: "0x" + "11".repeat(32),
      hashType: "type",
      args: "0xaabb",
    });

    const txHash = "0x" + "c1".repeat(32);
    const spendingTxHash = "0x" + "c2".repeat(32);

    const creatingTx = ccc.Transaction.from({
      outputs: [
        {
          capacity: 100_00000000n,
          lock: intentionLock,
        },
      ],
      outputsData: ["0x"],
    });

    const spendingTx = ccc.Transaction.from({
      inputs: [
        {
          previousOutput: { txHash, index: 0n },
          since: 0n,
        },
      ],
      outputs: [
        {
          capacity: 100_00000000n,
          lock: userLockScript,
        },
      ],
      outputsData: ["0x"],
    });

    let liveChecks = 0;
    const mockClient = {
      addressPrefix: "ckt",
      requestor: {
        async request(_method: string, params: unknown[]) {
          const hash = params[0] as string;
          if (hash === spendingTxHash) {
            return {
              transaction: null,
              tx_status: { status: "unknown" },
            };
          }
          // Creating tx still committed on the node
          return {
            transaction: { version: "0x0" },
            tx_status: { status: "committed" },
          };
        },
      },
      async getCellLive() {
        liveChecks++;
        // After reorg the Intention may be live again on a later check
        if (liveChecks >= 3) {
          return ccc.Cell.from({
            outPoint: { txHash, index: 0 },
            cellOutput: {
              capacity: 100_00000000n,
              lock: intentionLock,
            },
            outputData: "0x",
          });
        }
        return undefined;
      },
      async getTransaction(hash: string) {
        if (hash === txHash) {
          return {
            status: "committed",
            transaction: creatingTx,
          };
        }
        if (hash === spendingTxHash) {
          // Stale CCC cache: still looks committed
          return {
            status: "committed",
            transaction: spendingTx,
            blockNumber: 2000n,
          };
        }
        return null;
      },
      async *findTransactions(key: {
        script?: ccc.ScriptLike;
        scriptType?: string;
        scriptSearchMode?: string;
      }) {
        if (key.script && key.scriptType === "lock" && key.scriptSearchMode === "exact") {
          const searchScript = ccc.Script.from(key.script);
          if (searchScript.args === intentionLock.args) {
            yield {
              txHash: spendingTxHash,
              blockNumber: 2000n,
              txIndex: 1,
              ioIndex: 0,
              ioType: "input",
            };
          }
        }
      },
    } as unknown as ccc.Client;

    const result = await getIntention(mockClient, mockConfig, txHash, 0);
    expect(result).not.toBeNull();
    expect(result!.status).not.toBe("spent");
    expect(result!.spentTxHash).toBeUndefined();
    // Live again after reorg, or unknown if still not live — never stale spent
    expect(["live", "unknown"]).toContain(result!.status);
  });
});

function createMockCell(index: number): ccc.Cell {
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
