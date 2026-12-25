import { beforeEach, describe, expect, it, vi } from "vitest";
import { ccc } from "@ckb-ccc/core";
import { createCidArgs, encodeCidArgs } from "@ckb-cid/intention";
import { reclaimTimeout, estimateTimeoutReclaimFee } from "../src/timeout.js";
import type { CidConfig, IntentionCell } from "../src/types.js";
import { encodeXUdtAmountRaw, fromCkbScript, occupiedCapacity, toCkbScript } from "../src/utils.js";
import {
  FIXTURE_PROCESS_STATE_OUT_POINT,
  isProcessStateOutPoint,
  knownXUdtInfo,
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

/** Shared helpers for reclaimTimeout mocks that need User Lock fee inputs. */
function userLockScriptFrom(intention: IntentionCell): ccc.Script {
  return ccc.Script.from({
    codeHash: intention.userLock.codeHash,
    hashType: intention.userLock.hashType === 0
      ? "data"
      : intention.userLock.hashType === 2
        ? "data1"
        : intention.userLock.hashType === 4
          ? "data2"
          : "type",
    args: ccc.hexFrom(intention.userLock.args),
  });
}

function makeUserLockCapacityCell(intention: IntentionCell): ccc.Cell {
  const lock = userLockScriptFrom(intention);
  return ccc.Cell.from({
    outPoint: { txHash: "0x" + "55".repeat(32), index: 0 },
    cellOutput: { capacity: 200_000_000_000n, lock },
    outputData: "0x",
  });
}

function intentionCellFrom(intention: IntentionCell): ccc.Cell {
  // Real CID args so reclaim live-redecode (decodeIntentionCell) succeeds.
  const args = encodeCidArgs(
    createCidArgs({
      processTypeHash: ccc.bytesFrom(intention.processTypeHash),
      userLock: toCkbScript(fromCkbScript(intention.userLock)),
      payloadData: intention.payload,
    }),
  );
  return ccc.Cell.from({
    outPoint: {
      txHash: intention.outPoint.txHash,
      index: intention.outPoint.index,
    },
    cellOutput: {
      capacity: intention.capacity,
      lock: ccc.Script.from({
        codeHash: mockConfig.cidLock.codeHash,
        hashType: mockConfig.cidLock.hashType,
        args: ccc.hexFrom(args),
      }),
      type: intention.xUdt?.typeScript,
    },
    outputData: intention.xUdt
      ? intention.cell?.outputData ??
        ccc.hexFrom(encodeXUdtAmountRaw(intention.xUdt.amount))
      : "0x",
  });
}

function attachReclaimCellMocks(
  client: Record<string, unknown>,
  intention: IntentionCell,
  opts?: {
    userLockCells?: ccc.Cell[];
    extraCells?: ccc.Cell[];
    spentOutPoints?: Set<string>;
    intentionLive?: boolean;
  },
) {
  const userLock = userLockScriptFrom(intention);
  const cells = opts?.userLockCells ?? [makeUserLockCapacityCell(intention)];
  const extra = opts?.extraCells ?? [];
  const allFeeCells = [...cells, ...extra];
  const spent = opts?.spentOutPoints ?? new Set<string>();
  const intentionLive = opts?.intentionLive ?? true;
  const outKey = (txHash: string, index: number | bigint) =>
    `${txHash}#${Number(index)}`;
  const intentionOnChain = intentionCellFrom(intention);
  client.getCell = async (outPoint: { txHash: string; index: number | bigint }) => {
    const index = Number(outPoint.index);
    if (
      outPoint.txHash === intention.outPoint.txHash &&
      index === intention.outPoint.index
    ) {
      return intentionOnChain;
    }
    const hit = allFeeCells.find(
      (c) => c.outPoint.txHash === outPoint.txHash && Number(c.outPoint.index) === index,
    );
    if (hit) return hit;
    throw new Error(`Cell not found: ${outPoint.txHash}#${index}`);
  };
  client.getCellLive = async (outPoint: { txHash: string; index: number | bigint }) => {
    if (spent.has(outKey(outPoint.txHash, outPoint.index))) {
      return undefined;
    }
    if (isProcessStateOutPoint(outPoint)) {
      return mockLiveProcessState(intention.processTypeHash);
    }
    const index = Number(outPoint.index);
    if (
      outPoint.txHash === intention.outPoint.txHash &&
      index === intention.outPoint.index
    ) {
      return intentionLive ? intentionOnChain : undefined;
    }
    const hit = allFeeCells.find(
      (c) => c.outPoint.txHash === outPoint.txHash && Number(c.outPoint.index) === index,
    );
    return hit;
  };
  client.findCellsByLock = async function* (
    lock: ccc.ScriptLike,
    _type?: unknown,
    _withData?: boolean,
  ) {
    const target = ccc.Script.from(lock);
    if (target.hash() !== userLock.hash()) return;
    for (const cell of cells) {
      yield cell;
    }
  };
  // reclaimTimeout prefers getHeaderByNumberNoCache for pack headers
  if (
    typeof client.getHeaderByNumber === "function" &&
    typeof client.getHeaderByNumberNoCache !== "function"
  ) {
    client.getHeaderByNumberNoCache = client.getHeaderByNumber;
  }
  return client;
}

describe("reclaimTimeout header deps", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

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

    const mockClient = attachReclaimCellMocks(
      {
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
        async getHeaderByNumberNoCache(height: bigint) {
          if (height === packHeight) {
            return {
              number: packHeight,
              hash: "0x" + "aa".repeat(32),
            } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getKnownScript() {
          return {
            cellDeps: [],
          };
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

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

  it("rejects timeout before the Process timeout_blocks", async () => {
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

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({}),
            blockNumber: packHeight,
          };
        },
        async getTipHeader() {
          return {
            number: judgeHeight,
          };
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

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

  it("requires processStateOutPoint for CKB timeout reclaim", async () => {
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
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({}),
            blockNumber: 1000n,
          };
        },
        async getTipHeader() {
          return { number: 12000n, hash: "0x" + "ff".repeat(32) };
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;
    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
    } as unknown as ccc.Signer;
    const { processStateOutPoint: _, ...withoutState } = mockConfig;
    await expect(
      reclaimTimeout(mockSigner, withoutState, mockIntention),
    ).rejects.toThrow("processStateOutPoint");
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

    const mockClient = attachReclaimCellMocks(
      {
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
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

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

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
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

  it("fails clearly when fee inputs would come only from another lock", async () => {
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

    // No live cells at the exact User Lock (only ACP/other locks available to the signer)
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      { userLockCells: [] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(/exact embedded (User )?Lock|AnyoneCanPay/i);
  });

  it.each([
    ["zero-amount xUDT", /zero-amount xUDT/],
    ["data2 embedded User Lock", /data2 embedded User Lock/],
    ["CKB at occupied capacity", /must exceed its occupied capacity/],
  ] as const)("rejects %s before estimating fees or sending a reclaim", async (kind, error) => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const zeroAmountData = ccc.hexFrom(new Uint8Array(16)); // 16 zero bytes

    const mockIntention: IntentionCell = {
      cell: ccc.Cell.from({
        outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
        cellOutput: {
          capacity: 250_00000000n,
          lock: ccc.Script.from({
            codeHash: mockConfig.cidLock.codeHash,
            hashType: mockConfig.cidLock.hashType,
            args: "0x" + "42".repeat(40),
          }),
          type: ccc.Script.from({
            codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
            hashType: "data1",
            args: "0x1234",
          }),
        },
        outputData: zeroAmountData,
      }),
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
      capacity: 250_00000000n,
      xUdt: {
        typeScript: ccc.Script.from({
          codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
          hashType: "data1",
          args: "0x1234",
        }),
        amount: 0n, // Decoded from chain; create path would reject this
      },
      status: "live",
    };

    if (kind !== "zero-amount xUDT") {
      mockIntention.xUdt = undefined;
    }
    if (kind === "data2 embedded User Lock") {
      mockIntention.userLock.hashType = 4;
    }
    if (kind === "CKB at occupied capacity") {
      mockIntention.capacity = occupiedCapacity(
        intentionCellFrom(mockIntention).cellOutput.lock, undefined, 0,
      );
    }

    const sendTransaction = vi.fn();
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
      sendTransaction,
    } as unknown as ccc.Signer;

    await expect(
      estimateTimeoutReclaimFee(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(error);
    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(error);
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("fails clearly when the only exact User Lock cells are typed (xUDT)", async () => {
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

    const userLock = userLockScriptFrom(mockIntention);
    const typedOnly = ccc.Cell.from({
      outPoint: { txHash: "0x" + "77".repeat(32), index: 0 },
      cellOutput: {
        capacity: 200_000_000_000n,
        lock: userLock,
        type: ccc.Script.from({
          codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
          hashType: "data1",
          args: "0x" + "55".repeat(32),
        }),
      },
      outputData: ccc.hexFrom(new Uint8Array(16).fill(1)),
    });

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      { userLockCells: [typedOnly] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(/live capacity cell locked by the Intention's User Lock/i);
  });

  it("skips a spent cached User Lock fee cell and selects a live replacement", async () => {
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

    const userLock = userLockScriptFrom(mockIntention);
    const spentCached = ccc.Cell.from({
      outPoint: { txHash: "0x" + "71".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const liveReplacement = ccc.Cell.from({
      outPoint: { txHash: "0x" + "72".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      {
        userLockCells: [spentCached, liveReplacement],
        spentOutPoints: new Set([`${spentCached.outPoint.txHash}#0`]),
      },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });

    expect(capturedTx).toBeDefined();
    const feeInput = capturedTx!.inputs.find(
      (input) =>
        input.previousOutput.txHash === liveReplacement.outPoint.txHash,
    );
    expect(feeInput).toBeDefined();
    expect(
      capturedTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentCached.outPoint.txHash,
      ),
    ).toBe(false);
  });

  it("does not splice witnesses when removing a spent User Lock input", async () => {
    // Lock-group witnesses sit at the first input of that lock. Removing a spent
    // UL that was the group head must not delete that witness slot by index.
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

    const userLock = userLockScriptFrom(mockIntention);
    const spentExisting = ccc.Cell.from({
      outPoint: { txHash: "0x" + "76".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const liveTyped = ccc.Cell.from({
      outPoint: { txHash: "0x" + "77".repeat(32), index: 0 },
      cellOutput: {
        capacity: 200_000_000_000n,
        lock: userLock,
        type: ccc.Script.from({
          codeHash: "0x" + "dd".repeat(32),
          hashType: "type",
          args: "0x01",
        }),
      },
      outputData: "0x",
    });
    const livePure = ccc.Cell.from({
      outPoint: { txHash: "0x" + "78".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      {
        userLockCells: [livePure],
        extraCells: [spentExisting, liveTyped],
        spentOutPoints: new Set([`${spentExisting.outPoint.txHash}#0`]),
      },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    const lockGroupWitness = "0x22";
    const realFrom = ccc.Transaction.from.bind(ccc.Transaction);
    vi.spyOn(ccc.Transaction, "from").mockImplementation((like: ccc.TransactionLike) => {
      const tx = realFrom(like);
      const likeObj = like as { inputs?: unknown[]; outputs?: unknown[] };
      if (likeObj?.inputs?.length === 1 && likeObj?.outputs?.length === 1) {
        // inputs: [Intention, spent UL, live typed UL]
        // witnesses: group witness at first UL (index 1)
        tx.addInput(spentExisting);
        tx.addInput(liveTyped);
        tx.witnesses = ["0x11", lockGroupWitness, "0x"];
      }
      return tx;
    });
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });

    expect(capturedTx).toBeDefined();
    expect(
      capturedTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentExisting.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      capturedTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveTyped.outPoint.txHash,
      ),
    ).toBe(true);
    // Remaining same-lock input must keep the lock-group witness (not shifted/deleted)
    expect(capturedTx!.witnesses[1]).toBe(lockGroupWitness);
  });

  it("removes a spent embedded User Lock input before adding a live replacement", async () => {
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

    const userLock = userLockScriptFrom(mockIntention);
    const spentExisting = ccc.Cell.from({
      outPoint: { txHash: "0x" + "73".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const liveReplacement = ccc.Cell.from({
      outPoint: { txHash: "0x" + "74".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      {
        userLockCells: [liveReplacement],
        extraCells: [spentExisting],
        spentOutPoints: new Set([`${spentExisting.outPoint.txHash}#0`]),
      },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    // Pre-seed a spent User Lock input into the skeleton (latent path).
    const realFrom = ccc.Transaction.from.bind(ccc.Transaction);
    vi.spyOn(ccc.Transaction, "from").mockImplementation((like: ccc.TransactionLike) => {
      const tx = realFrom(like);
      const likeObj = like as { inputs?: unknown[]; outputs?: unknown[] };
      if (likeObj?.inputs?.length === 1 && likeObj?.outputs?.length === 1) {
        tx.addInput(spentExisting);
      }
      return tx;
    });
    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });

    expect(capturedTx).toBeDefined();
    expect(
      capturedTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentExisting.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      capturedTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveReplacement.outPoint.txHash,
      ),
    ).toBe(true);
  });

  it("rejects reclaim when the Intention outpoint is no longer live", async () => {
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

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
      },
      mockIntention,
      { intentionLive: false },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
    } as unknown as ccc.Signer;

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(/no longer live/i);
    await expect(
      estimateTimeoutReclaimFee(mockSigner, mockConfig, mockIntention, 1000n),
    ).rejects.toThrow(/no longer live/i);
  });

  it("propagates getCellLive RPC errors when confirming the Intention is live", async () => {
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
      async getCellLive() {
        throw new Error("RPC get_live_cell failed for Intention");
      },
    } as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLockScriptFrom(mockIntention) };
      },
    } as unknown as ccc.Signer;

    await expect(
      estimateTimeoutReclaimFee(mockSigner, mockConfig, mockIntention, 1000n),
    ).rejects.toThrow(/RPC get_live_cell failed for Intention/);
  });

  it("fails clearly when the only untyped User Lock cell has non-empty output data", async () => {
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

    const userLock = userLockScriptFrom(mockIntention);
    const dataBearing = ccc.Cell.from({
      outPoint: { txHash: "0x" + "78".repeat(32), index: 0 },
      cellOutput: {
        capacity: 200_000_000_000n,
        lock: userLock,
      },
      // Untyped but holds application data — must not be spent for reclaim fee
      outputData: ccc.hexFrom(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    });

    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      mockIntention,
      { userLockCells: [dataBearing] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();

    await expect(
      reclaimTimeout(mockSigner, mockConfig, mockIntention),
    ).rejects.toThrow(/live capacity cell locked by the Intention's User Lock/i);
  });
});

describe("estimateTimeoutReclaimFee", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function makeIntention(opts: {
    userLockArgs: Uint8Array;
    payload?: Uint8Array;
    xUdtArgs?: string;
  }): IntentionCell {
    return {
      cell: {} as ccc.Cell,
      outPoint: { txHash: "0x" + "aa".repeat(32), index: 0 },
      processTypeHash: "0x" + "42".repeat(32),
      userLock: {
        codeHash: "0x" + "11".repeat(32),
        hashType: 1,
        args: opts.userLockArgs,
      },
      payload: opts.payload ?? new Uint8Array([1, 2, 3, 4]),
      capacity: 300_000_000_000n,
      xUdt: opts.xUdtArgs
        ? {
            typeScript: ccc.Script.from({
              codeHash: "0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95",
              hashType: "data1",
              args: opts.xUdtArgs,
            }),
            amount: 1000n,
          }
        : undefined,
      status: "live",
    };
  }

  const dep = (txHash: string, depType: "code" | "depGroup" = "depGroup") => ({
    cellDep: { outPoint: { txHash, index: 0 }, depType },
  });

  function makeFundingSigner(
    intention: IntentionCell,
    opts?: {
      feeRate?: bigint;
      cellCapacities?: bigint[];
      feeCells?: ccc.Cell[];
      /** Extra cells known to getCell/getCellLive but not User Lock findCellsByLock */
      extraCells?: ccc.Cell[];
      /** Cells yielded by signer.findCells (fee completion). Defaults to feeCells. */
      findCellsYield?: ccc.Cell[];
      spentOutPoints?: Set<string>;
      extraClient?: Record<string, unknown>;
    },
  ) {
    const userLock = userLockScriptFrom(intention);
    const caps = opts?.cellCapacities ?? [10_000_000_000_000n];
    const feeCells =
      opts?.feeCells ??
      caps.map((capacity, i) =>
        ccc.Cell.from({
          outPoint: { txHash: "0x" + (0xa0 + i).toString(16).padStart(2, "0").repeat(32), index: 0 },
          cellOutput: { capacity, lock: userLock },
          outputData: "0x",
        }),
      );
    const findYield = opts?.findCellsYield ?? feeCells;

    const getFeeRate = vi.fn(async () => opts?.feeRate ?? 1000n);

    const clientBase: Record<string, unknown> = {
      addressPrefix: "ckt",
      getFeeRate,
      async getKnownScript(script: ccc.KnownScript) {
        if (script === ccc.KnownScript.Secp256k1Blake160) {
          return { cellDeps: [dep("0x" + "71".repeat(32))] };
        }
        if (script === ccc.KnownScript.XUdt) {
          return knownXUdtInfo("data1");
        }
        if (script === ccc.KnownScript.AnyoneCanPay) {
          return {
            codeHash: "0x" + "ac".repeat(32),
            hashType: "type",
            cellDeps: [dep("0x" + "73".repeat(32))],
          };
        }
        return { cellDeps: [] };
      },
      async getCellDeps(...infos: unknown[]) {
        return infos.flat().map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
      },
      ...(opts?.extraClient ?? {}),
    };

    const client = attachReclaimCellMocks(clientBase, intention, {
      userLockCells: feeCells,
      extraCells: opts?.extraCells,
      spentOutPoints: opts?.spentOutPoints,
    }) as unknown as ccc.Client;

    const signer = {
      client,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async getAddressObjs() {
        return [{ script: userLock }];
      },
      async *findCells() {
        for (const cell of findYield) yield cell;
      },
      async prepareTransaction(txLike: ccc.TransactionLike) {
        const tx = ccc.Transaction.from(txLike);
        await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.Secp256k1Blake160);
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        const idx = await tx.findInputIndexByLock(userLock, client);
        if (idx !== undefined) {
          tx.setWitnessArgs(
            idx,
            ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
          );
        }
        return tx;
      },
    } as unknown as ccc.Signer;

    return { signer, client, getFeeRate, feeCells };
  }

  function reclaimHeaderMocks(packHeight = 1000n, judgeHeight = 12000n) {
    const headerByNumber = async (height: bigint) =>
      ({
        number: height,
        hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
      }) as ccc.ClientBlockHeader;
    return {
      async getTransaction() {
        return {
          transaction: ccc.Transaction.from({}),
          status: "committed" as const,
          blockNumber: packHeight,
        };
      },
      async getTipHeader() {
        return {
          number: judgeHeight,
          hash: "0x" + "ff".repeat(32),
        } as ccc.ClientBlockHeader;
      },
      getHeaderByNumber: headerByNumber,
      getHeaderByNumberNoCache: headerByNumber,
    };
  }

  it("does not depend on payload size (payload is not part of the reclaim tx)", async () => {
    const a = makeIntention({ userLockArgs: new Uint8Array(20), payload: new Uint8Array(4) });
    const b = makeIntention({ userLockArgs: new Uint8Array(20), payload: new Uint8Array(400) });
    expect(await estimateTimeoutReclaimFee(makeFundingSigner(a).signer, mockConfig, a, 1000n)).toBe(
      await estimateTimeoutReclaimFee(makeFundingSigner(b).signer, mockConfig, b, 1000n),
    );
  });

  it("scales with fee rate and uses the client fee rate when omitted", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const base = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention, { feeRate: 1000n }).signer,
      mockConfig,
      intention,
      1000n,
    );
    const doubled = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention, { feeRate: 1000n }).signer,
      mockConfig,
      intention,
      2000n,
    );
    expect(doubled).toBeGreaterThanOrEqual(base);
    const { signer, getFeeRate } = makeFundingSigner(intention, { feeRate: 3000n });
    const fromClient = await estimateTimeoutReclaimFee(signer, mockConfig, intention);
    expect(getFeeRate).toHaveBeenCalled();
    expect(fromClient).toBeGreaterThanOrEqual(base);
  });

  it("includes extraCellDeps in the estimated fee", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const base = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention).signer,
      mockConfig,
      intention,
      1000n,
    );
    const withDep = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention).signer,
      mockConfig,
      intention,
      1000n,
      [{ outPoint: { txHash: "0x" + "99".repeat(32), index: 0 }, depType: "code" }],
    );
    expect(withDep).toBeGreaterThanOrEqual(base);
  });

  it("matches the fee of the transaction reclaimTimeout builds (without broadcasting)", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(28) });

    const { signer, client, feeCells } = makeFundingSigner(intention, {
      feeRate: 1000n,
      extraClient: {
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
      },
    });

    const estimate = await estimateTimeoutReclaimFee(signer, mockConfig, intention, 1000n);

    let builtTx: ccc.Transaction | undefined;
    const reclaimSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    await reclaimTimeout(reclaimSigner, mockConfig, intention, { feeRate: 1000n });

    expect(builtTx).toBeDefined();
    const actualFee = await builtTx!.getFee(client);
    expect(estimate).toBe(actualFee);
    expect(feeCells.length).toBeGreaterThan(0);
    expect(estimate).toBeGreaterThan(0n);
  });

  it("skips spent cached fee cells so estimate matches the reclaim that uses the live replacement", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const spentCached = ccc.Cell.from({
      outPoint: { txHash: "0x" + "81".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const liveReplacement = ccc.Cell.from({
      outPoint: { txHash: "0x" + "82".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    const { signer, client } = makeFundingSigner(intention, {
      feeRate: 1000n,
      feeCells: [spentCached, liveReplacement],
      spentOutPoints: new Set([`${spentCached.outPoint.txHash}#0`]),
      extraClient: {
        async getTransaction() {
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
          return {
            number: height,
            hash: height === packHeight ? "0x" + "aa".repeat(32) : "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
      },
    });

    const estimate = await estimateTimeoutReclaimFee(signer, mockConfig, intention, 1000n);

    let builtTx: ccc.Transaction | undefined;
    const reclaimSigner = {
      ...signer,
      client,
      async sendTransaction(txLike: ccc.TransactionLike) {
        builtTx = ccc.Transaction.from(txLike);
        return "0x" + "bb".repeat(32);
      },
    } as unknown as ccc.Signer;

    await reclaimTimeout(reclaimSigner, mockConfig, intention, { feeRate: 1000n });

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentCached.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveReplacement.outPoint.txHash,
      ),
    ).toBe(true);
    expect(estimate).toBe(await builtTx!.getFee(client));
  });

  it("keeps private-field getters working on a custom Signer through the live-cell wrapper", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    const baseClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getFeeRate() {
          return 1000n;
        },
        async getKnownScript(script: ccc.KnownScript) {
          if (script === ccc.KnownScript.Secp256k1Blake160) {
            return { cellDeps: [dep("0x" + "71".repeat(32))] };
          }
          return { cellDeps: [] };
        },
        async getCellDeps(...infos: unknown[]) {
          return infos
            .flat()
            .map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
        },
        ...reclaimHeaderMocks(packHeight, judgeHeight),
      },
      intention,
      { userLockCells: [feeCell] },
    );

    class SignerWithPrivateProvider {
      #provider: { client: ccc.Client; label: string };
      constructor(client: ccc.Client) {
        this.#provider = { client, label: "custom-ckb" };
      }
      get client() {
        return this.#provider.client;
      }
      get label() {
        return this.#provider.label;
      }
      async getRecommendedAddressObj() {
        return { script: userLock };
      }
      async getAddressObjs() {
        return [{ script: userLock }];
      }
      async *findCells() {
        yield feeCell;
      }
      async prepareTransaction(txLike: ccc.TransactionLike) {
        const tx = ccc.Transaction.from(txLike);
        await tx.addCellDepsOfKnownScripts(
          this.client,
          ccc.KnownScript.Secp256k1Blake160,
        );
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        const idx = await tx.findInputIndexByLock(userLock, this.client);
        if (idx !== undefined) {
          tx.setWitnessArgs(
            idx,
            ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
          );
        }
        return tx;
      }
      async sendTransaction(_txLike: ccc.TransactionLike) {
        expect(this.label).toBe("custom-ckb");
        return "0x" + "bb".repeat(32);
      }
    }

    const signer = new SignerWithPrivateProvider(
      baseClient as unknown as ccc.Client,
    ) as unknown as ccc.Signer;

    await expect(
      estimateTimeoutReclaimFee(signer, mockConfig, intention, 1000n),
    ).resolves.toBeGreaterThan(0n);

    await expect(
      reclaimTimeout(signer, mockConfig, intention, { feeRate: 1000n }),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });
  });

  it("binds getter-returned prepareTransaction to the original signer for reclaim fees", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    const baseClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getFeeRate() {
          return 1000n;
        },
        async getKnownScript(script: ccc.KnownScript) {
          if (script === ccc.KnownScript.Secp256k1Blake160) {
            return { cellDeps: [dep("0x" + "71".repeat(32))] };
          }
          return { cellDeps: [] };
        },
        async getCellDeps(...infos: unknown[]) {
          return infos
            .flat()
            .map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
        },
        ...reclaimHeaderMocks(packHeight, judgeHeight),
      },
      intention,
      { userLockCells: [feeCell] },
    );

    class SignerWithGetterPrepare {
      #tag = "reclaim-getter";
      constructor(public client: ccc.Client) {}
      get prepareTransaction() {
        return this.doPrepare;
      }
      async doPrepare(txLike: ccc.TransactionLike) {
        expect(this.#tag).toBe("reclaim-getter");
        const tx = ccc.Transaction.from(txLike);
        await tx.addCellDepsOfKnownScripts(
          this.client,
          ccc.KnownScript.Secp256k1Blake160,
        );
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        const idx = await tx.findInputIndexByLock(userLock, this.client);
        if (idx !== undefined) {
          tx.setWitnessArgs(
            idx,
            ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
          );
        }
        return tx;
      }
      async getRecommendedAddressObj() {
        return { script: userLock };
      }
      async getAddressObjs() {
        return [{ script: userLock }];
      }
      async *findCells() {
        yield feeCell;
      }
      async sendTransaction(_txLike: ccc.TransactionLike) {
        return "0x" + "bb".repeat(32);
      }
    }

    const signer = new SignerWithGetterPrepare(
      baseClient as unknown as ccc.Client,
    ) as unknown as ccc.Signer;

    await expect(
      estimateTimeoutReclaimFee(signer, mockConfig, intention, 1000n),
    ).resolves.toBeGreaterThan(0n);
    await expect(
      reclaimTimeout(signer, mockConfig, intention, { feeRate: 1000n }),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });
  });

  it("works when the original signer's findCells / prepareTransaction are non-writable", async () => {
    // A Proxy that substitutes findCells throws on non-writable non-configurable
    // own data properties; the delegating wrapper must not.
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "a2".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    const baseClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        async getFeeRate() {
          return 1000n;
        },
        async getKnownScript(script: ccc.KnownScript) {
          if (script === ccc.KnownScript.Secp256k1Blake160) {
            return { cellDeps: [dep("0x" + "71".repeat(32))] };
          }
          return { cellDeps: [] };
        },
        async getCellDeps(...infos: unknown[]) {
          return infos
            .flat()
            .map((i) => ccc.CellDep.from((i as { cellDep: ccc.CellDepLike }).cellDep));
        },
        ...reclaimHeaderMocks(packHeight, judgeHeight),
      },
      intention,
      { userLockCells: [feeCell] },
    );

    const signer = {
      client: baseClient as unknown as ccc.Client,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async getAddressObjs() {
        return [{ script: userLock }];
      },
      async *findCells() {
        yield feeCell;
      },
      async prepareTransaction(txLike: ccc.TransactionLike) {
        const tx = ccc.Transaction.from(txLike);
        await tx.addCellDepsOfKnownScripts(
          this.client,
          ccc.KnownScript.Secp256k1Blake160,
        );
        while (tx.witnesses.length < tx.inputs.length) tx.witnesses.push("0x");
        const idx = await tx.findInputIndexByLock(userLock, this.client);
        if (idx !== undefined) {
          tx.setWitnessArgs(
            idx,
            ccc.WitnessArgs.from({ lock: ccc.hexFrom(new Uint8Array(65)) }),
          );
        }
        return tx;
      },
      async sendTransaction() {
        return "0x" + "bb".repeat(32);
      },
    };

    for (const key of ["findCells", "prepareTransaction", "getRecommendedAddressObj"] as const) {
      Object.defineProperty(signer, key, {
        value: signer[key],
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }

    const frozenSigner = signer as unknown as ccc.Signer;

    await expect(
      estimateTimeoutReclaimFee(frozenSigner, mockConfig, intention, 1000n),
    ).resolves.toBeGreaterThan(0n);
    await expect(
      reclaimTimeout(frozenSigner, mockConfig, intention, { feeRate: 1000n }),
    ).resolves.toEqual({ txHash: "0x" + "bb".repeat(32) });
  });

  it("uses raw confirming block_hash for pack header when height-keyed cache is stale", async () => {
    // CCC caches headers by height: A was fetched at 1000, then a reorg
    // reconfirmed the creating tx in replacement block B at the same height.
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const orphanedHashA = "0x" + "aa".repeat(32);
    const confirmingHashB = "0x" + "bb".repeat(32);
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        requestor: {
          async request() {
            return {
              transaction: { version: "0x0" },
              tx_status: {
                status: "committed",
                block_number: "0x3e8", // 1000
                block_hash: confirmingHashB,
              },
            };
          },
        },
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({}),
            blockNumber: packHeight,
            blockHash: orphanedHashA, // stale / irrelevant once raw hash is used
          };
        },
        async getTipHeader() {
          return {
            number: judgeHeight,
            hash: "0x" + "ff".repeat(32),
          } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumber(height: bigint) {
          // Height-keyed cache still returns orphaned A
          if (height === packHeight) {
            return { number: packHeight, hash: orphanedHashA } as ccc.ClientBlockHeader;
          }
          return { number: height, hash: "0x" + "ff".repeat(32) } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumberNoCache(height: bigint) {
          if (height === packHeight) {
            return { number: packHeight, hash: confirmingHashB } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      intention,
      { userLockCells: [feeCell] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "dd".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await reclaimTimeout(mockSigner, mockConfig, intention, { feeRate: 1000n });

    expect(capturedTx).toBeDefined();
    expect(capturedTx!.headerDeps[0]).toBe(confirmingHashB);
    expect(capturedTx!.headerDeps[0]).not.toBe(orphanedHashA);
    expect(capturedTx!.headerDeps[1]).toBe("0x" + "ff".repeat(32));
  });

  it("uses NoCache pack header when raw committed reply has height but no block_hash", async () => {
    // Cached CCC blockHash is orphaned A; raw has block_number only. Must not
    // trust the cached hash — reclaim should load confirming B via NoCache.
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const orphanedHashA = "0x" + "aa".repeat(32);
    const confirmingHashB = "0x" + "bb".repeat(32);
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        requestor: {
          async request() {
            return {
              transaction: { version: "0x0" },
              tx_status: {
                status: "committed",
                block_number: "0x3e8", // 1000
                // no block_hash
              },
            };
          },
        },
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({}),
            blockNumber: packHeight,
            blockHash: orphanedHashA,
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
            return { number: packHeight, hash: orphanedHashA } as ccc.ClientBlockHeader;
          }
          return { number: height, hash: "0x" + "ff".repeat(32) } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumberNoCache(height: bigint) {
          if (height === packHeight) {
            return { number: packHeight, hash: confirmingHashB } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      intention,
      { userLockCells: [feeCell] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "dd".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await reclaimTimeout(mockSigner, mockConfig, intention, { feeRate: 1000n });

    expect(capturedTx).toBeDefined();
    expect(capturedTx!.headerDeps[0]).toBe(confirmingHashB);
    expect(capturedTx!.headerDeps[0]).not.toBe(orphanedHashA);
  });

  it("uses NoCache pack header when client has no requestor and cached blockHash is stale", async () => {
    const packHeight = 1000n;
    const judgeHeight = 12000n;
    const orphanedHashA = "0x" + "aa".repeat(32);
    const confirmingHashB = "0x" + "bb".repeat(32);
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "c1".repeat(32), index: 0 },
      cellOutput: { capacity: 10_000_000_000_000n, lock: userLock },
      outputData: "0x",
    });

    let capturedTx: ccc.Transaction | undefined;
    const mockClient = attachReclaimCellMocks(
      {
        addressPrefix: "ckt",
        // no requestor
        async getTransaction() {
          return {
            status: "committed",
            transaction: ccc.Transaction.from({}),
            blockNumber: packHeight,
            blockHash: orphanedHashA,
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
            return { number: packHeight, hash: orphanedHashA } as ccc.ClientBlockHeader;
          }
          return { number: height, hash: "0x" + "ff".repeat(32) } as ccc.ClientBlockHeader;
        },
        async getHeaderByNumberNoCache(height: bigint) {
          if (height === packHeight) {
            return { number: packHeight, hash: confirmingHashB } as ccc.ClientBlockHeader;
          }
          return undefined;
        },
        async getKnownScript() {
          return { cellDeps: [] };
        },
        async getCellDeps() {
          return [];
        },
      },
      intention,
      { userLockCells: [feeCell] },
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
      async sendTransaction(txLike: ccc.TransactionLike) {
        capturedTx = ccc.Transaction.from(txLike);
        return "0x" + "dd".repeat(32);
      },
    } as unknown as ccc.Signer;

    vi.spyOn(ccc.Transaction.prototype, "addCellDepsOfKnownScripts").mockResolvedValue();
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0n);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false]);

    await reclaimTimeout(mockSigner, mockConfig, intention, { feeRate: 1000n });

    expect(capturedTx).toBeDefined();
    expect(capturedTx!.headerDeps[0]).toBe(confirmingHashB);
    expect(capturedTx!.headerDeps[0]).not.toBe(orphanedHashA);
  });

  it("fails reclaimTimeout when cached committed creating tx is raw unknown", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const mockClient = attachReclaimCellMocks(
      {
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
          return { number: 20_000n, hash: "0x" + "ff".repeat(32) };
        },
      },
      intention,
    ) as unknown as ccc.Client;

    const mockSigner = {
      client: mockClient,
      async getRecommendedAddressObj() {
        return { script: userLock };
      },
    } as unknown as ccc.Signer;

    await expect(
      reclaimTimeout(mockSigner, mockConfig, intention),
    ).rejects.toThrow(/not committed/i);
  });

  it("propagates getCellLive RPC errors when selecting a fee input", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const feeCell = ccc.Cell.from({
      outPoint: { txHash: "0x" + "83".repeat(32), index: 0 },
      cellOutput: { capacity: 200_000_000_000n, lock: userLock },
      outputData: "0x",
    });
    const { signer, client } = makeFundingSigner(intention, {
      feeCells: [feeCell],
    });
    // Override after attachReclaimCellMocks so the live-check path is what throws
    (client as { getCellLive: unknown }).getCellLive = async () => {
      throw new Error("RPC get_live_cell failed");
    };

    await expect(
      estimateTimeoutReclaimFee(signer, mockConfig, intention, 1000n),
    ).rejects.toThrow(/RPC get_live_cell failed/);
  });

  it("succeeds when fee capacity is fragmented across multiple cells", async () => {
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const frag = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention, {
        cellCapacities: [80_000_000_000n, 80_000_000_000n, 80_000_000_000n, 80_000_000_000n],
      }).signer,
      mockConfig,
      intention,
      1000n,
    );
    const single = await estimateTimeoutReclaimFee(
      makeFundingSigner(intention, { cellCapacities: [10_000_000_000_000n] }).signer,
      mockConfig,
      intention,
      1000n,
    );
    // Both paths produce a positive fee; fragmented wallets are not rejected
    expect(frag).toBeGreaterThan(0n);
    expect(single).toBeGreaterThan(0n);
    // More inputs enlarge the tx, so the fragmented quote is not below the single-input quote
    expect(frag).toBeGreaterThanOrEqual(single);
  });

  it("skips a spent cached User Lock when fee completion needs more than a small live cell", async () => {
    // Repro: live 61 CKB User Lock + spent 2000 CKB User Lock in CCC cache first.
    // Without liveness filtering, completeFeeBy adds the spent cell.
    const highFeeRate = 10_000_000_000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const liveSmall = ccc.Cell.from({
      outPoint: { txHash: "0x" + "91".repeat(32), index: 0 },
      cellOutput: { capacity: 61_0000_0000n, lock: userLock },
      outputData: "0x",
    });
    const spentLarge = ccc.Cell.from({
      outPoint: { txHash: "0x" + "92".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock: userLock },
      outputData: "0x",
    });
    const liveLarge = ccc.Cell.from({
      outPoint: { txHash: "0x" + "93".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock: userLock },
      outputData: "0x",
    });

    const { signer, client } = makeFundingSigner(intention, {
      feeRate: highFeeRate,
      feeCells: [liveSmall, liveLarge],
      findCellsYield: [spentLarge, liveSmall, liveLarge],
      extraCells: [spentLarge],
      spentOutPoints: new Set([`${spentLarge.outPoint.txHash}#0`]),
      extraClient: reclaimHeaderMocks(),
    });

    const estimate = await estimateTimeoutReclaimFee(
      signer,
      mockConfig,
      intention,
      highFeeRate,
    );

    let builtTx: ccc.Transaction | undefined;
    await reclaimTimeout(
      {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "bb".repeat(32);
        },
      } as unknown as ccc.Signer,
      mockConfig,
      intention,
      { feeRate: highFeeRate },
    );

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentLarge.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveLarge.outPoint.txHash,
      ),
    ).toBe(true);
    expect(estimate).toBe(await builtTx!.getFee(client));
  });

  it("skips a spent cached AnyoneCanPay cell when fee completion needs more capacity", async () => {
    const highFeeRate = 10_000_000_000n;
    const intention = makeIntention({ userLockArgs: new Uint8Array(20) });
    const userLock = userLockScriptFrom(intention);
    const acpLock = ccc.Script.from({
      codeHash: "0x" + "ac".repeat(32),
      hashType: "type",
      args: ccc.hexFrom(intention.userLock.args),
    });
    const liveSmall = ccc.Cell.from({
      outPoint: { txHash: "0x" + "94".repeat(32), index: 0 },
      cellOutput: { capacity: 62_0000_0000n, lock: userLock },
      outputData: "0x",
    });
    const spentAcp = ccc.Cell.from({
      outPoint: { txHash: "0x" + "95".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock: acpLock },
      outputData: "0x",
    });
    const liveLarge = ccc.Cell.from({
      outPoint: { txHash: "0x" + "96".repeat(32), index: 0 },
      cellOutput: { capacity: 2000_0000_0000n, lock: userLock },
      outputData: "0x",
    });

    const { signer, client } = makeFundingSigner(intention, {
      feeRate: highFeeRate,
      feeCells: [liveSmall, liveLarge],
      findCellsYield: [spentAcp, liveSmall, liveLarge],
      extraCells: [spentAcp],
      spentOutPoints: new Set([`${spentAcp.outPoint.txHash}#0`]),
      extraClient: reclaimHeaderMocks(),
    });

    const estimate = await estimateTimeoutReclaimFee(
      signer,
      mockConfig,
      intention,
      highFeeRate,
    );

    let builtTx: ccc.Transaction | undefined;
    await reclaimTimeout(
      {
        ...signer,
        client,
        async sendTransaction(txLike: ccc.TransactionLike) {
          builtTx = ccc.Transaction.from(txLike);
          return "0x" + "bb".repeat(32);
        },
      } as unknown as ccc.Signer,
      mockConfig,
      intention,
      { feeRate: highFeeRate },
    );

    expect(builtTx).toBeDefined();
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === spentAcp.outPoint.txHash,
      ),
    ).toBe(false);
    expect(
      builtTx!.inputs.some(
        (input) => input.previousOutput.txHash === liveLarge.outPoint.txHash,
      ),
    ).toBe(true);
    expect(estimate).toBe(await builtTx!.getFee(client));
  });
});
